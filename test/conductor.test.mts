import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import conductorExtension, {
  selectConductorTools,
} from "../extensions/conductor/index.ts";
import {
  readGoalChecklist,
  readGoalSnapshot,
  goalChecklistPath,
  writeNewGoal,
} from "../extensions/goal/state.ts";
import { withFileLock } from "../extensions/shared/file-lock.ts";
import {
  GOAL_WORKSPACE_BOUND_EVENT,
  liveSessionCapability,
  liveSessionIdentity,
} from "../extensions/shared/continuation.ts";
import { readTaskLedger } from "../extensions/shared/task-manager.ts";

type Handler = (...args: any[]) => any;

const CONDUCTOR_SESSION = "/tmp/conductor-session.jsonl";

function harness() {
  const commands: Record<string, { handler: Handler }> = {};
  const tools: Record<string, { execute: Handler }> = {};
  const handlers: Record<string, Handler> = {};
  const events: Record<string, Handler> = {};
  const messages: Array<{ content: string; options: Record<string, unknown> }> = [];
  const entries: Array<{ type: string; data: unknown }> = [];
  const emitted: Array<{ name: string; value: unknown }> = [];
  const activeTools: string[][] = [];
  const userMessages: string[] = [];
  conductorExtension({
    registerCommand(name: string, command: { handler: Handler }) {
      commands[name] = command;
    },
    registerTool(tool: { name: string; execute: Handler }) {
      tools[tool.name] = tool;
    },
    getAllTools() {
      return [
        "read",
        "bash",
        "edit",
        "write",
        "goal_gate",
        "skill",
        "ask_user_question",
        "subagent",
        "subagent_supervisor",
        ...Object.keys(tools),
      ].map((name) => ({ name }));
    },
    setActiveTools(names: string[]) {
      activeTools.push([...names]);
    },
    on(name: string, handler: Handler) {
      handlers[name] = handler;
    },
    appendEntry(type: string, data: unknown) {
      entries.push({ type, data });
    },
    events: {
      on(name: string, handler: Handler) {
        events[name] = handler;
        return () => delete events[name];
      },
      emit(name: string, value: unknown) {
        emitted.push({ name, value });
        events[name]?.(value);
      },
    },
    sendMessage(message: { content: string }, options: Record<string, unknown>) {
      messages.push({ content: message.content, options });
    },
    sendUserMessage(message: string) {
      userMessages.push(message);
    },
  } as never);
  return {
    commands,
    tools,
    handlers,
    events,
    messages,
    entries,
    emitted,
    activeTools,
    userMessages,
  };
}

function context(cwd: string, sessionFile = CONDUCTOR_SESSION) {
  const statuses = new Map<string, string>();
  const widgets = new Map<string, unknown>();
  const notices: string[] = [];
  const editor: string[] = [];
  return {
    ctx: {
      cwd,
      isIdle: () => true,
      sessionManager: {
        getEntries: () => [],
        getSessionFile: () => sessionFile,
        getSessionId: () => sessionFile,
      },
      ui: {
        notify(message: string) {
          notices.push(message);
        },
        setStatus(key: string, value: string | undefined) {
          if (value === undefined) statuses.delete(key);
          else statuses.set(key, value);
        },
        setWidget(key: string, value: unknown) {
          if (value === undefined) widgets.delete(key);
          else widgets.set(key, value);
        },
        setEditorText(value: string) {
          editor.push(value);
        },
      },
    },
    statuses,
    widgets,
    notices,
    editor,
  };
}

test("Conductor selects a bounded task-specific tool surface", () => {
  const available = [
    "conductor",
    "read",
    "bash",
    "edit",
    "write",
    "goal_gate",
    "skill",
    "subagent",
    "subagent_supervisor",
    "web_search",
    "memory_search",
  ];
  const audit = selectConductorTools(available, "Read-only audit of this code");
  assert.ok(audit.includes("conductor"));
  assert.ok(audit.includes("read"));
  assert.ok(audit.includes("subagent"));
  assert.equal(audit.includes("edit"), false);
  assert.equal(audit.includes("write"), false);
  const implementation = selectConductorTools(
    available,
    "Fix and test the current web implementation",
  );
  assert.ok(implementation.includes("edit"));
  assert.ok(implementation.includes("write"));
  assert.ok(implementation.includes("web_search"));
  assert.equal(implementation.includes("memory_search"), false);
});

test("Conductor reports an unavailable durable binding and refuses fallback mutation", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "conductor-invalid-binding-"));
  try {
    const h = harness();
    const c = context(cwd);
    c.ctx.sessionManager.getEntries = () => [
      {
        type: "custom",
        customType: "goal-workspace-binding",
        data: {
          version: 1,
          sessionId: CONDUCTOR_SESSION,
          workspace: join(cwd, "missing-repository"),
          requestId: "missing-goal",
        },
      },
    ];
    const status = (await h.tools.conductor.execute(
      "invalid-binding-status",
      { action: "status" },
      undefined,
      undefined,
      c.ctx,
    )) as { content: Array<{ text: string }> };
    assert.match(status.content[0]?.text ?? "", /unavailable.*binding|binding.*unavailable/i);
    await assert.doesNotReject(h.commands.conductor.handler("status", c.ctx));
    assert.match(c.notices.at(-1) ?? "", /unavailable.*binding|binding.*unavailable/i);
    await assert.rejects(
      h.tools.conductor.execute(
        "invalid-binding-route",
        { action: "route", text: "Must not use the ambient directory" },
        undefined,
        undefined,
        c.ctx,
      ),
      /unavailable.*binding|binding.*unavailable/i,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("two managers sharing a durable session keep independent native lanes through shutdown", async () => {
  const cwdA = await mkdtemp(join(tmpdir(), "conductor-manager-a-"));
  const cwdB = await mkdtemp(join(tmpdir(), "conductor-manager-b-"));
  const sharedSession = "/tmp/conductor-shared-session.jsonl";
  try {
    execFileSync("git", ["init"], { cwd: cwdA, stdio: "ignore" });
    const rootA = await realpath(cwdA);
    await writeNewGoal(cwdA, "Session A lane", sharedSession, {
      requestId: "request-a",
      workspaceRoot: rootA,
    });
    await writeNewGoal(cwdB, "Session B lane", sharedSession);
    const h = harness();
    const a = context(cwdA, sharedSession);
    const b = context(cwdB, sharedSession);
    const freshB = { ...b.ctx, sessionManager: b.ctx.sessionManager };
    const addA = await h.tools.conductor.execute(
      "add-a",
      { action: "add_task", text: "A work", allowedPaths: ["src/a.ts"] },
      undefined,
      undefined,
      a.ctx,
    );
    const addB = await h.tools.conductor.execute(
      "add-b",
      { action: "add_task", text: "B work", allowedPaths: ["src/b.ts"] },
      undefined,
      undefined,
      freshB,
    );
    assert.equal(h.messages.length, 0);
    assert.deepEqual(
      (await readGoalChecklist(cwdB, sharedSession)).items.map((item) => item.text),
      ["B work"],
    );
    assert.match(
      (await readGoalSnapshot(cwdB, sharedSession)).fields.last_reason ?? "",
      /task-.* captured for the next safe parent boundary/,
    );
    await h.tools.conductor.execute(
      "start-a",
      {
        action: "lane_event",
        taskId: addA.details.taskId,
        eventKey: "start-a",
        eventType: "started",
        nativeRunId: "run-a",
        agent: "writer-a",
        authority: "write",
      },
      undefined,
      undefined,
      a.ctx,
    );
    await h.tools.conductor.execute(
      "start-b",
      {
        action: "lane_event",
        taskId: addB.details.taskId,
        eventKey: "start-b",
        eventType: "started",
        nativeRunId: "run-b",
        agent: "writer-b",
        authority: "write",
      },
      undefined,
      undefined,
      freshB,
    );

    await h.handlers.session_start({}, a.ctx);
    await h.handlers.session_start({}, freshB);
    h.events[GOAL_WORKSPACE_BOUND_EVENT]?.({
      version: 1,
      sessionId: sharedSession,
      liveSessionId: liveSessionIdentity(freshB as never),
      liveSessionCapability: liveSessionCapability(a.ctx as never),
      workspace: rootA,
      requestId: "request-a",
    });
    await h.commands.conductor.handler("clear", a.ctx);
    await h.handlers.session_shutdown({}, a.ctx);

    assert.equal(typeof h.events["subagent:async-complete"], "function");
    await h.events["subagent:async-complete"]({ runId: "run-b", ok: true });
    assert.equal(
      (await readGoalChecklist(cwdB, sharedSession)).lanes[0]?.state,
      "terminal",
    );
    assert.equal((await readGoalSnapshot(cwdB, sharedSession)).status, "active");
    assert.equal(h.activeTools.length, 0);
  } finally {
    await rm(cwdA, { recursive: true, force: true });
    await rm(cwdB, { recursive: true, force: true });
  }
});

test("duplicate native run IDs fail closed until an event authenticates one session", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "conductor-run-collision-"));
  const sessionA = "/tmp/conductor-collision-a.jsonl";
  const sessionB = "/tmp/conductor-collision-b.jsonl";
  try {
    await writeNewGoal(cwd, "Collision A", sessionA);
    await writeNewGoal(cwd, "Collision B", sessionB);
    const h = harness();
    const a = context(cwd, sessionA);
    const b = context(cwd, sessionB);
    for (const [id, owner] of [
      ["collision-a", a],
      ["collision-b", b],
    ] as const) {
      const add = await h.tools.conductor.execute(
        `add-${id}`,
        { action: "add_task", text: id, allowedPaths: ["src/**"] },
        undefined,
        undefined,
        owner.ctx,
      );
      await h.tools.conductor.execute(
        `start-${id}`,
        {
          action: "lane_event",
          taskId: add.details.taskId,
          eventKey: `start-${id}`,
          eventType: "started",
          nativeRunId: "shared-native-run",
          agent: "writer",
          authority: "write",
        },
        undefined,
        undefined,
        owner.ctx,
      );
      await h.handlers.session_start({}, owner.ctx);
    }

    await h.events["subagent:async-complete"]({
      runId: "shared-native-run",
      ok: true,
    });
    assert.equal(
      (await readGoalChecklist(cwd, sessionA)).lanes[0]?.state,
      "running",
    );
    assert.equal(
      (await readGoalChecklist(cwd, sessionB)).lanes[0]?.state,
      "running",
    );
    assert.equal(
      h.emitted.some((event) => {
        const receipt = event.value as { runIds?: string[] };
        return receipt.runIds?.includes("shared-native-run");
      }),
      false,
    );

    await h.events["subagent:control-event"]({
      sessionId: sessionB,
      event: { runId: "shared-native-run", type: "needs_attention" },
    });
    assert.equal(
      (await readGoalChecklist(cwd, sessionA)).lanes[0]?.state,
      "running",
    );
    assert.equal(
      (await readGoalChecklist(cwd, sessionB)).lanes[0]?.state,
      "attention",
    );

    await h.handlers.session_shutdown({}, a.ctx);
    await h.events["subagent:async-complete"]({
      sessionId: sessionB,
      runId: "shared-native-run",
      ok: true,
    });
    const completedB = (await readGoalChecklist(cwd, sessionB)).lanes[0];
    assert.equal(completedB?.state, "terminal");
    assert.equal(completedB?.nativeReceiptStatus, "complete");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workspace rebind then shutdown purges every old session scope", async () => {
  const cwdA = await mkdtemp(join(tmpdir(), "conductor-rebind-old-"));
  const reboundA = await mkdtemp(join(tmpdir(), "conductor-rebind-new-"));
  const cwdB = await mkdtemp(join(tmpdir(), "conductor-rebind-b-"));
  const sessionA = "/tmp/conductor-rebind-a.jsonl";
  const sessionB = "/tmp/conductor-rebind-b.jsonl";
  try {
    await writeNewGoal(cwdA, "Rebound A", sessionA);
    await writeNewGoal(cwdB, "Stable B", sessionB);
    const h = harness();
    const a = context(cwdA, sessionA);
    const b = context(cwdB, sessionB);
    for (const [owner, runId] of [[a, "rebound-a-run"], [b, "stable-b-run"]] as const) {
      const added = await h.tools.conductor.execute(
        `add-${runId}`,
        { action: "add_task", text: runId, allowedPaths: ["src/**"] },
        undefined,
        undefined,
        owner.ctx,
      );
      await h.tools.conductor.execute(
        `start-${runId}`,
        {
          action: "lane_event",
          taskId: added.details.taskId,
          eventKey: `start-${runId}`,
          eventType: "started",
          nativeRunId: runId,
          agent: "writer",
          authority: "write",
        },
        undefined,
        undefined,
        owner.ctx,
      );
      await h.handlers.session_start({}, owner.ctx);
    }

    h.events[GOAL_WORKSPACE_BOUND_EVENT]({
      version: 1,
      sessionId: sessionA,
      workspace: reboundA,
      requestId: "rebind-a",
    });
    await h.handlers.session_shutdown({}, a.ctx);
    await h.events["subagent:async-complete"]({
      sessionId: sessionA,
      runId: "rebound-a-run",
      ok: true,
    });
    assert.equal(
      (await readGoalChecklist(cwdA, sessionA)).lanes[0]?.state,
      "running",
    );

    await h.events["subagent:async-complete"]({
      sessionId: sessionB,
      runId: "stable-b-run",
      ok: true,
    });
    assert.equal(
      (await readGoalChecklist(cwdB, sessionB)).lanes[0]?.nativeReceiptStatus,
      "complete",
    );
  } finally {
    await rm(cwdA, { recursive: true, force: true });
    await rm(reboundA, { recursive: true, force: true });
    await rm(cwdB, { recursive: true, force: true });
  }
});

test("nested workflow children keep their own terminal status", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "conductor-nested-results-"));
  try {
    await writeNewGoal(cwd, "Nested workflow", CONDUCTOR_SESSION);
    const h = harness();
    const c = context(cwd);
    for (const [task, run] of [
      ["parent-task", "parent-run"],
      ["review-task", "review-run"],
    ] as const) {
      const added = await h.tools.conductor.execute(
        `add-${task}`,
        { action: "add_task", text: task, allowedPaths: ["src/**"] },
        undefined,
        undefined,
        c.ctx,
      );
      await h.tools.conductor.execute(
        `start-${task}`,
        {
          action: "lane_event",
          taskId: added.details.taskId,
          eventKey: `start-${run}`,
          eventType: "started",
          nativeRunId: run,
          agent: run === "review-run" ? "reviewer" : "writer",
          authority: run === "review-run" ? "read-only" : "write",
        },
        undefined,
        undefined,
        c.ctx,
      );
    }
    await h.handlers.session_start({}, c.ctx);
    await h.events["subagent:async-complete"]({
      sessionId: CONDUCTOR_SESSION,
      runId: "parent-run",
      ok: true,
      results: [
        {
          runId: "review-run",
          status: "failed",
          error: "review found a defect",
        },
      ],
    });
    const lanes = (await readGoalChecklist(cwd, CONDUCTOR_SESSION)).lanes;
    assert.equal(lanes.find((lane) => lane.nativeRunId === "parent-run")?.nativeReceiptStatus, "complete");
    assert.equal(lanes.find((lane) => lane.nativeRunId === "review-run")?.nativeReceiptStatus, "failed");
    assert.notEqual(lanes.find((lane) => lane.nativeRunId === "review-run")?.state, "terminal");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("nested terminal identity cannot spoof ownership without top-level authentication", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "conductor-nested-identity-spoof-"));
  const sessionA = "/tmp/conductor-nested-identity-a.jsonl";
  const sessionB = "/tmp/conductor-nested-identity-b.jsonl";
  try {
    await writeNewGoal(cwd, "Nested identity A", sessionA);
    await writeNewGoal(cwd, "Nested identity B", sessionB);
    const h = harness();
    const a = context(cwd, sessionA);
    const b = context(cwd, sessionB);
    for (const [owner, label] of [
      [a, "A"],
      [b, "B"],
    ] as const) {
      const added = await h.tools.conductor.execute(
        `add-nested-${label}`,
        {
          action: "add_task",
          text: `nested-${label}`,
          allowedPaths: ["src/**"],
        },
        undefined,
        undefined,
        owner.ctx,
      );
      await h.tools.conductor.execute(
        `start-nested-${label}`,
        {
          action: "lane_event",
          taskId: added.details.taskId,
          eventKey: `start-nested-${label}`,
          eventType: "started",
          nativeRunId: "nested-shared-run",
          agent: "nested-agent",
          authority: "read-only",
        },
        undefined,
        undefined,
        owner.ctx,
      );
      await h.handlers.session_start({}, owner.ctx);
    }

    await h.events["subagent:async-complete"]({
      runId: "unrelated-parent",
      state: "complete",
      results: [
        {
          runId: "nested-shared-run",
          state: "complete",
          sessionId: sessionB,
          workspace: cwd,
        },
      ],
    });

    assert.equal(
      (await readGoalChecklist(cwd, sessionA)).lanes[0]?.state,
      "running",
    );
    assert.equal(
      (await readGoalChecklist(cwd, sessionB)).lanes[0]?.state,
      "running",
    );
    assert.equal(
      h.emitted.some((event) => {
        const receipt = event.value as { runIds?: string[] };
        return receipt.runIds?.includes("nested-shared-run");
      }),
      false,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Conductor activity never uses ambient appendEntry across concurrent sessions", async () => {
  const cwdA = await mkdtemp(join(tmpdir(), "conductor-activity-a-"));
  const cwdB = await mkdtemp(join(tmpdir(), "conductor-activity-b-"));
  const sessionA = "/tmp/conductor-activity-a.jsonl";
  const sessionB = "/tmp/conductor-activity-b.jsonl";
  try {
    await writeNewGoal(cwdA, "Activity A", sessionA);
    await writeNewGoal(cwdB, "Activity B", sessionB);
    const h = harness();
    const a = context(cwdA, sessionA);
    const b = context(cwdB, sessionB);
    for (const owner of [a, b]) {
      const added = await h.tools.conductor.execute(
        `add-activity-${owner === a ? "a" : "b"}`,
        {
          action: "add_task",
          text: `activity-${owner === a ? "a" : "b"}`,
          allowedPaths: ["src/**"],
        },
        undefined,
        undefined,
        owner.ctx,
      );
      await h.tools.conductor.execute(
        `start-activity-${owner === a ? "a" : "b"}`,
        {
          action: "lane_event",
          taskId: added.details.taskId,
          eventKey: `start-activity-${owner === a ? "a" : "b"}`,
          eventType: "started",
          nativeRunId: `activity-run-${owner === a ? "a" : "b"}`,
          agent: "activity-agent",
          authority: "read-only",
        },
        undefined,
        undefined,
        owner.ctx,
      );
    }

    assert.equal(
      h.entries.some(
        (entry) => entry.type === "pi-developer-orchestration-activity",
      ),
      false,
    );
  } finally {
    await rm(cwdA, { recursive: true, force: true });
    await rm(cwdB, { recursive: true, force: true });
  }
});

test("nested child terminal receipts require explicit terminal outcomes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "conductor-nested-tristate-"));
  try {
    await writeNewGoal(cwd, "Nested tri-state", CONDUCTOR_SESSION);
    const h = harness();
    const c = context(cwd);
    const states = [
      ["nested-queued", "queued"],
      ["nested-running", "running"],
      ["nested-unknown", "unknown"],
      ["nested-detached", "detached"],
      ["nested-paused", "paused"],
      ["nested-stopped", "stopped"],
      ["nested-failed", "failed"],
      ["nested-success", "complete"],
    ] as const;
    for (const [runId] of [["nested-parent"], ...states.map(([runId]) => [runId])] as const) {
      const added = await h.tools.conductor.execute(
        `add-${runId}`,
        { action: "add_task", text: runId, allowedPaths: ["src/**"] },
        undefined,
        undefined,
        c.ctx,
      );
      await h.tools.conductor.execute(
        `start-${runId}`,
        {
          action: "lane_event",
          taskId: added.details.taskId,
          eventKey: `start-${runId}`,
          eventType: "started",
          nativeRunId: runId,
          agent: "nested-agent",
          authority: "read-only",
        },
        undefined,
        undefined,
        c.ctx,
      );
    }
    await h.handlers.session_start({}, c.ctx);
    await h.events["subagent:async-complete"]({
      sessionId: CONDUCTOR_SESSION,
      runId: "nested-parent",
      state: "complete",
      nestedChildren: states.map(([id, state]) => ({
        id,
        parentRunId: "nested-parent",
        depth: 1,
        path: [{ runId: "nested-parent" }],
        state,
        ...(id === "nested-unknown" ? { error: false } : {}),
      })),
    });

    const lanes = (await readGoalChecklist(cwd, CONDUCTOR_SESSION)).lanes;
    const lane = (runId: string) =>
      lanes.find((candidate) => candidate.nativeRunId === runId);
    assert.equal(lane("nested-parent")?.nativeReceiptStatus, "complete");
    for (const runId of ["nested-queued", "nested-running", "nested-unknown"]) {
      assert.equal(lane(runId)?.state, "running");
      assert.equal(lane(runId)?.nativeReceiptStatus, undefined);
    }
    for (const runId of [
      "nested-detached",
      "nested-paused",
      "nested-stopped",
      "nested-failed",
    ]) {
      assert.equal(lane(runId)?.state, "failed");
      assert.equal(lane(runId)?.nativeReceiptStatus, "failed");
    }
    assert.equal(lane("nested-success")?.state, "terminal");
    assert.equal(lane("nested-success")?.nativeReceiptStatus, "complete");
    assert.equal(
      h.emitted.some((event) => {
        const receipt = event.value as { status?: string; runIds?: string[] };
        return receipt.status === "complete" && receipt.runIds?.includes("nested-running");
      }),
      false,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("native completion retries checklist CAS contention and records one receipt", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "conductor-checklist-cas-"));
  try {
    await writeNewGoal(cwd, "CAS completion", CONDUCTOR_SESSION);
    const h = harness();
    const c = context(cwd);
    const added = await h.tools.conductor.execute(
      "add-cas",
      { action: "add_task", text: "CAS task", allowedPaths: ["src/**"] },
      undefined,
      undefined,
      c.ctx,
    );
    await h.tools.conductor.execute(
      "start-cas",
      {
        action: "lane_event",
        taskId: added.details.taskId,
        eventKey: "start-cas",
        eventType: "started",
        nativeRunId: "cas-run",
        agent: "writer",
        authority: "write",
      },
      undefined,
      undefined,
      c.ctx,
    );
    await h.handlers.session_start({}, c.ctx);

    const checklistPath = goalChecklistPath(cwd, CONDUCTOR_SESSION);
    const lockPath = join(dirname(checklistPath), ".runtime.lock");
    let completion!: Promise<void>;
    await withFileLock(lockPath, async () => {
      completion = h.events["subagent:async-complete"]({
        sessionId: CONDUCTOR_SESSION,
        runId: "cas-run",
        ok: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 75));
      const competing = JSON.parse(await readFile(checklistPath, "utf8")) as {
        revision: number;
        [key: string]: unknown;
      };
      competing.revision += 1;
      await writeFile(checklistPath, `${JSON.stringify(competing, null, 2)}\n`);
    });
    await completion;

    const lane = (await readGoalChecklist(cwd, CONDUCTOR_SESSION)).lanes[0];
    assert.equal(lane?.nativeReceiptStatus, "complete");
    assert.equal(
      h.emitted.filter((event) => {
        const receipt = event.value as { status?: string; runIds?: string[] };
        return receipt.status === "complete" && receipt.runIds?.includes("cas-run");
      }).length,
      1,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Conductor is the quiet front door and clear preserves queued work", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "conductor-front-door-"));
  try {
    const h = harness();
    const c = context(cwd);
    await h.handlers.session_start({}, c.ctx);
    assert.equal(h.activeTools.length, 0);
    assert.match(c.statuses.get("conductor") ?? "", /Conductor idle/);
    await h.commands.conductor.handler("status", c.ctx);
    assert.match(c.notices.at(-1) ?? "", /^Conductor idle/);
    const notices = c.notices.length;
    await h.commands.conductor.handler("add missing paths", c.ctx);
    assert.equal(c.notices.length, notices + 1);
    assert.match(c.notices.at(-1) ?? "", /requires --paths/);
    await h.commands.conductor.handler("fleet", c.ctx);
    assert.equal(c.editor.at(-1), "/subagents-fleet");

    await h.tools.conductor.execute(
      "queued-before-route",
      {
        action: "queue_enqueue",
        requestId: "queued-before-route",
        queueMode: "task",
        text: "Preserve this queued task",
      },
      undefined,
      undefined,
      c.ctx,
    );
    await h.commands.conductor.handler("Implement a routed smoke task", c.ctx);
    assert.equal(h.activeTools.length, 0);
    assert.equal((await readGoalSnapshot(cwd, CONDUCTOR_SESSION)).status, "active");
    assert.equal(h.userMessages.length, 1);

    await h.commands.conductor.handler("clear", c.ctx);
    assert.equal((await readGoalSnapshot(cwd, CONDUCTOR_SESSION)).status, "cleared");
    assert.equal(h.activeTools.length, 0);
    assert.equal((await readTaskLedger(cwd, CONDUCTOR_SESSION)).items.length, 1);
    assert.equal(c.statuses.has("conductor"), false);
    assert.equal(c.widgets.has("conductor"), false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Conductor appends mid-flight tasks without replacing native control", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "conductor-"));
  try {
    await writeNewGoal(cwd, "Coordinate active work", CONDUCTOR_SESSION);
    const h = harness();
    const c = context(cwd);
    await h.commands.conductor.handler(
      "add --paths=src/**,test/** Verify the deployment contract",
      c.ctx,
    );
    const checklist = await readGoalChecklist(cwd, CONDUCTOR_SESSION);
    assert.equal(checklist.items.length, 1);
    assert.equal(checklist.items[0]?.priority, "MUST");
    assert.equal(checklist.items[0]?.source, "user");
    assert.equal(h.messages.length, 0);
    assert.match(
      (await readGoalSnapshot(cwd, CONDUCTOR_SESSION)).fields.last_reason ?? "",
      /task-.* captured for the next safe parent boundary/,
    );
    assert.match(c.statuses.get("conductor") ?? "", /must:1/);
    await h.commands.conductor.handler("open", c.ctx);
    assert.match(c.notices.at(-1) ?? "", /goal:intake\/active/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Conductor projects and mutates the durable task ledger without an active goal", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "conductor-ledger-"));
  try {
    const h = harness();
    const c = context(cwd);
    await h.tools.conductor.execute(
      "add-ledger",
      {
        action: "add_task",
        text: "Implement ledger task",
        allowedPaths: ["src/**"],
      },
      undefined,
      undefined,
      c.ctx,
    );
    await h.tools.conductor.execute(
      "queue-message",
      {
        action: "queue_enqueue",
        requestId: "conductor-follow-up",
        queueMode: "follow-up",
        text: "Continue after current work",
      },
      undefined,
      undefined,
      c.ctx,
    );
    const listed = await h.tools.conductor.execute(
      "list-ledger",
      { action: "queue_list" },
      undefined,
      undefined,
      c.ctx,
    );
    assert.equal(listed.details.ledger.items.length, 2);
    const ledger = await readTaskLedger(cwd, CONDUCTOR_SESSION);
    assert.deepEqual(
      ledger.items.map((item) => item.mode).sort(),
      ["follow-up", "task"],
    );
    assert.match(c.statuses.get("conductor") ?? "", /must:1/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Conductor keeps two sessions' goals and ledgers independent in one workspace", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "conductor-session-isolation-"));
  const secondSession = "/tmp/conductor-second-session.jsonl";
  try {
    await writeNewGoal(cwd, "First session goal", CONDUCTOR_SESSION);
    await writeNewGoal(cwd, "Second session goal", secondSession);
    const h = harness();
    const first = context(cwd, CONDUCTOR_SESSION);
    const second = context(cwd, secondSession);

    await h.tools.conductor.execute(
      "first-ledger",
      { action: "queue_enqueue", requestId: "same-request", queueMode: "task", text: "First task" },
      undefined,
      undefined,
      first.ctx,
    );
    await h.tools.conductor.execute(
      "second-ledger",
      { action: "queue_enqueue", requestId: "same-request", queueMode: "task", text: "Second task" },
      undefined,
      undefined,
      second.ctx,
    );

    assert.equal((await readTaskLedger(cwd, CONDUCTOR_SESSION)).items[0]?.payload.summary, "First task");
    assert.equal((await readTaskLedger(cwd, secondSession)).items[0]?.payload.summary, "Second task");
    assert.equal((await readGoalChecklist(cwd, CONDUCTOR_SESSION)).items.length, 0);
    assert.equal((await readGoalChecklist(cwd, secondSession)).items.length, 0);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Conductor lane_event cannot mint canonical native receipts", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "conductor-lane-"));
  try {
    await writeNewGoal(cwd, "Track one native lane", CONDUCTOR_SESSION);
    const h = harness();
    const c = context(cwd);
    const add = await h.tools.conductor.execute(
      "add",
      { action: "add_task", text: "Implement lane", allowedPaths: ["src/**"] },
      undefined,
      undefined,
      c.ctx,
    );
    const task = add.details.taskId;
    await h.tools.conductor.execute(
      "lane",
      {
        action: "lane_event",
        taskId: task,
        eventKey: "native-start",
        eventType: "started",
        nativeRunId: "run-1",
        agent: "software-implementer",
        authority: "writer",
        leaseId: "lease-1",
        worktree: "/tmp/lane",
      },
      undefined,
      undefined,
      c.ctx,
    );
    let checklist = await readGoalChecklist(cwd, CONDUCTOR_SESSION);
    assert.equal(checklist.lanes[0]?.nativeRunId, "run-1");
    assert.equal(checklist.lanes[0]?.leaseId, "lease-1");
    await assert.rejects(
      h.tools.conductor.execute(
        "lane-forged-terminal",
        {
          action: "lane_event",
          taskId: task,
          eventKey: "native-forged-terminal",
          eventType: "terminal",
          nativeRunId: "invented-run",
          agent: "software-implementer",
          authority: "writer",
          releaseLease: true,
        },
        undefined,
        undefined,
        c.ctx,
      ),
      /match|started|native run/i,
    );
    await h.tools.conductor.execute(
      "lane-terminal",
      {
        action: "lane_event",
        taskId: task,
        eventKey: "native-terminal",
        eventType: "terminal",
        nativeRunId: "run-1",
        agent: "software-implementer",
        failureClass: "runtime",
        authority: "writer",
        releaseLease: true,
      },
      undefined,
      undefined,
      c.ctx,
    );
    assert.equal(
      h.entries.some((entry) => {
        const data = entry.data as { status?: string; runIds?: string[] };
        return data.status === "complete" && data.runIds?.includes("run-1");
      }),
      false,
    );
    assert.equal(
      h.entries.some((entry) => {
        const data = entry.data as {
          kind?: string;
          tone?: string;
          summary?: string;
        };
        return (
          entry.type === "pi-developer-orchestration-activity" &&
          data.kind === "notification" &&
          data.tone === "error" &&
          /terminal failure.*runtime/i.test(data.summary ?? "")
        );
      }),
      false,
    );
    await h.handlers.session_start({}, c.ctx);
    await h.events["subagent:async-complete"]({ runId: "run-1", ok: false });
    checklist = await readGoalChecklist(cwd, CONDUCTOR_SESSION);
    assert.equal(checklist.lanes[0]?.state, "terminal");
    assert.equal(checklist.lanes[0]?.failureClass, "runtime");
    assert.equal(
      h.entries.some((entry) =>
        (entry.data as { runIds?: string[] }).runIds?.includes("run-1"),
      ),
      false,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a failed native lane cannot later mint a complete terminal receipt", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "conductor-failed-terminal-"));
  try {
    await writeNewGoal(cwd, "Reject failed terminal completion", CONDUCTOR_SESSION);
    const h = harness();
    const c = context(cwd);
    const add = await h.tools.conductor.execute(
      "add-failed",
      { action: "add_task", text: "Fail lane", allowedPaths: ["src/**"] },
      undefined,
      undefined,
      c.ctx,
    );
    await h.tools.conductor.execute(
      "start-failed",
      {
        action: "lane_event",
        taskId: add.details.taskId,
        eventKey: "failed-start",
        eventType: "started",
        nativeRunId: "failed-run",
        agent: "software-implementer",
        authority: "writer",
        leaseId: "failed-lease",
        retryCap: 1,
      },
      undefined,
      undefined,
      c.ctx,
    );
    await h.tools.conductor.execute(
      "fail-lane",
      {
        action: "lane_event",
        taskId: add.details.taskId,
        eventKey: "failed-event",
        eventType: "failed",
        nativeRunId: "failed-run",
        agent: "software-implementer",
        authority: "writer",
      },
      undefined,
      undefined,
      c.ctx,
    );
    await h.tools.conductor.execute(
      "retry-after-failure",
      {
        action: "lane_event",
        taskId: add.details.taskId,
        eventKey: "failed-retry-planned",
        eventType: "retry-planned",
        nativeRunId: "failed-run",
        agent: "software-implementer",
        authority: "writer",
        recovery: "resume",
      },
      undefined,
      undefined,
      c.ctx,
    );
    const exhausted = await readGoalChecklist(cwd, CONDUCTOR_SESSION);
    assert.equal(exhausted.lanes[0]?.state, "terminal");
    assert.equal(
      exhausted.lanes[0]?.failureClass,
      "retry-cap-exhausted",
    );
    assert.equal(
      h.entries.some((entry) => {
        const data = entry.data as { tone?: string; summary?: string };
        return (
          entry.type === "pi-developer-orchestration-activity" &&
          data.tone === "error" &&
          /terminal failure.*retry-cap-exhausted/i.test(data.summary ?? "")
        );
      }),
      false,
    );
    await assert.rejects(
      h.tools.conductor.execute(
        "terminal-after-failure",
        {
          action: "lane_event",
          taskId: add.details.taskId,
          eventKey: "failed-terminal",
          eventType: "terminal",
          nativeRunId: "failed-run",
          agent: "software-implementer",
          authority: "writer",
        },
        undefined,
        undefined,
        c.ctx,
      ),
      /failed|terminal/i,
    );
    assert.equal(
      h.entries.some((entry) => {
        const data = entry.data as { status?: string; runIds?: string[] };
        return data.status === "complete" && data.runIds?.includes("failed-run");
      }),
      false,
    );
    assert.match(c.statuses.get("conductor") ?? "", /attention:1/);
    const restarted = harness();
    const restartedContext = context(cwd);
    await restarted.handlers.session_start({}, restartedContext.ctx);
    assert.match(
      restartedContext.statuses.get("conductor") ?? "",
      /attention:1/,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("native async success completes the matching running lane", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "conductor-native-success-"));
  try {
    await writeNewGoal(cwd, "Record native success", CONDUCTOR_SESSION);
    const h = harness();
    const c = context(cwd);
    const add = await h.tools.conductor.execute(
      "add-success",
      { action: "add_task", text: "Succeed lane", allowedPaths: ["src/**"] },
      undefined,
      undefined,
      c.ctx,
    );
    await h.tools.conductor.execute(
      "start-success",
      {
        action: "lane_event",
        taskId: add.details.taskId,
        eventKey: "success-start",
        eventType: "started",
        nativeRunId: "success-run",
        agent: "reviewer",
        authority: "read-only",
      },
      undefined,
      undefined,
      c.ctx,
    );
    await h.handlers.session_start({}, c.ctx);
    await h.events["subagent:async-started"]({ runId: "success-run" });
    assert.equal(
      (await readGoalChecklist(cwd, CONDUCTOR_SESSION)).lanes[0]?.state,
      "running",
    );
    await h.events["subagent:async-complete"]({ runId: "success-run", ok: true });
    const checklist = await readGoalChecklist(cwd, CONDUCTOR_SESSION);
    assert.equal(checklist.lanes[0]?.state, "terminal");
    assert.equal(checklist.lanes[0]?.nativeReceiptStatus, "complete");
    assert.deepEqual(
      h.emitted
        .map((entry) => entry.value as { status?: string; runIds?: string[] })
        .filter((entry) => entry.runIds?.includes("success-run"))
        .map((entry) => entry.status),
      ["started", "complete"],
    );
    assert.equal(
      h.entries.some((entry) =>
        (entry.data as { runIds?: string[] }).runIds?.includes("success-run"),
      ),
      false,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("native attention is counted once and clears after durable recovery planning", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "conductor-attention-recovery-"));
  try {
    await writeNewGoal(cwd, "Recover native attention", CONDUCTOR_SESSION);
    const h = harness();
    const c = context(cwd);
    const add = await h.tools.conductor.execute(
      "add-attention",
      {
        action: "add_task",
        text: "Recover lane",
        allowedPaths: ["src/**"],
      },
      undefined,
      undefined,
      c.ctx,
    );
    await h.tools.conductor.execute(
      "start-attention",
      {
        action: "lane_event",
        taskId: add.details.taskId,
        eventKey: "attention-start",
        eventType: "started",
        nativeRunId: "attention-run",
        agent: "reviewer",
        authority: "read-only",
      },
      undefined,
      undefined,
      c.ctx,
    );
    await h.handlers.session_start({}, c.ctx);
    const event = {
      runId: "attention-run",
      event: { runId: "attention-run", type: "needs_attention" },
    };
    await h.events["subagent:control-event"](event);
    await h.events["subagent:control-event"](event);
    assert.match(c.statuses.get("conductor") ?? "", /attention:1/);
    assert.equal(
      c.notices.filter((notice) => /native attention/i.test(notice)).length,
      1,
    );

    await h.tools.conductor.execute(
      "plan-attention-recovery",
      {
        action: "lane_event",
        taskId: add.details.taskId,
        eventKey: "attention-recovery",
        eventType: "retry-planned",
        nativeRunId: "attention-run",
        agent: "reviewer",
        authority: "read-only",
        recovery: "resume",
      },
      undefined,
      undefined,
      c.ctx,
    );
    assert.match(c.statuses.get("conductor") ?? "", /attention:0/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("same-session repository switches clear transient Conductor state", async () => {
  const firstCwd = await mkdtemp(join(tmpdir(), "conductor-switch-first-"));
  const secondCwd = await mkdtemp(join(tmpdir(), "conductor-switch-second-"));
  try {
    await writeNewGoal(firstCwd, "First repository", CONDUCTOR_SESSION);
    const h = harness();
    const first = context(firstCwd);
    const second = context(secondCwd);

    await h.handlers.session_start({}, first.ctx);
    const pendingEvent = h.events["subagent:async-started"]({ id: "first-run" });
    const pendingSwitch = h.handlers.session_start({}, second.ctx);
    await Promise.all([pendingEvent, pendingSwitch]);

    assert.match(second.statuses.get("conductor") ?? "", /Conductor idle/);
    const entriesAfterSwitch = h.entries.length;
    const messagesAfterSwitch = h.messages.length;

    await h.events["subagent:async-complete"]({ runId: "second-run", ok: false });
    assert.equal(h.entries.length, entriesAfterSwitch);
    assert.equal(h.messages.length, messagesAfterSwitch);
  } finally {
    await rm(firstCwd, { recursive: true, force: true });
    await rm(secondCwd, { recursive: true, force: true });
  }
});

test("foreign sessions cannot record native Conductor state", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "conductor-foreign-"));
  try {
    await writeNewGoal(cwd, "Owned elsewhere", CONDUCTOR_SESSION);
    const h = harness();
    const foreign = context(cwd, "/tmp/foreign-conductor-session.jsonl");
    await h.handlers.session_start({}, foreign.ctx);
    await h.events["subagent:async-started"]({ id: "foreign-run" });
    await h.events["subagent:async-complete"]({ runId: "foreign-run", ok: false });
    await h.events["subagent:control-event"]({ runId: "foreign-attention" });

    assert.equal(h.entries.length, 0);
    assert.equal(h.messages.length, 0);
    assert.match(foreign.statuses.get("conductor") ?? "", /Conductor idle/);
    assert.equal((await readGoalChecklist(cwd, CONDUCTOR_SESSION)).lanes.length, 0);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("unmatched native lifecycle events never wake or pollute the owned goal", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "conductor-events-"));
  try {
    await writeNewGoal(cwd, "Recover one lane", CONDUCTOR_SESSION);
    const h = harness();
    const c = context(cwd);
    await h.handlers.session_start({}, c.ctx);
    await h.events["subagent:async-started"]({ id: "run-life" });
    assert.match(c.statuses.get("conductor") ?? "", /lanes:0/);
    await h.events["subagent:async-complete"]({ runId: "run-life", ok: true });
    await h.events["subagent:async-complete"]({ runId: "run-fail", ok: false });
    await h.events["subagent:async-complete"]({ runId: "run-fail", ok: false });
    await h.events["subagent:control-event"]({ runId: "run-attention" });
    await h.events["subagent:control-event"]({ runId: "run-attention" });
    await h.events["subagent:control-event"]({
      runId: "run-long",
      event: { type: "active_long_running" },
    });
    await h.events["subagent:foreground-complete"]({
      id: "run-stop:0",
      runId: "run-stop",
      success: false,
      state: "stopped",
      exitCode: 1,
    });
    assert.equal(h.messages.filter((item) => /failed owned lane/.test(item.content)).length, 0);
    assert.equal(h.messages.filter((item) => /native attention/.test(item.content)).length, 0);
    assert.match(c.statuses.get("conductor") ?? "", /lanes:0/);
    assert.match(c.statuses.get("conductor") ?? "", /attention:0/);
    const stoppedReceipts = h.entries
      .map((entry) => entry.data as { status?: string; runIds?: string[] })
      .filter((entry) => entry.runIds?.includes("run-stop"));
    assert.deepEqual(stoppedReceipts.map((entry) => entry.status), []);
    // Unmatched lifecycle payloads are status/attention-only and never create
    // a durable native receipt.
    assert.equal(h.entries.length, 0);
    await h.handlers.session_shutdown({}, c.ctx);
    assert.equal(Object.keys(h.events).length, 5);
    await h.handlers.session_start({}, c.ctx);
    assert.equal(Object.keys(h.events).length, 5);
    await h.handlers.session_shutdown({}, c.ctx);
    assert.equal(Object.keys(h.events).length, 5);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
