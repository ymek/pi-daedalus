import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import conductorExtension from "../extensions/conductor/index.ts";
import {
  readGoalChecklist,
  writeNewGoal,
} from "../extensions/goal/state.ts";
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
  conductorExtension({
    registerCommand(name: string, command: { handler: Handler }) {
      commands[name] = command;
    },
    registerTool(tool: { name: string; execute: Handler }) {
      tools[tool.name] = tool;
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
        events[name]?.(value);
      },
    },
    sendMessage(message: { content: string }, options: Record<string, unknown>) {
      messages.push({ content: message.content, options });
    },
  } as never);
  return { commands, tools, handlers, events, messages, entries };
}

function context(cwd: string, sessionFile = CONDUCTOR_SESSION) {
  const statuses = new Map<string, string>();
  const widgets = new Map<string, unknown>();
  const notices: string[] = [];
  return {
    ctx: {
      cwd,
      sessionManager: {
        getEntries: () => [],
        getSessionFile: () => sessionFile,
      },
      ui: {
        notify(message: string) {
          notices.push(message);
        },
        setStatus(key: string, value: string) {
          statuses.set(key, value);
        },
        setWidget(key: string, value: unknown) {
          widgets.set(key, value);
        },
      },
    },
    statuses,
    widgets,
    notices,
  };
}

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
    assert.match(h.messages[0]?.content ?? "", /next safe parent boundary/);
    assert.match(c.statuses.get("conductor") ?? "", /must:1/);
    await h.commands.conductor.handler("open", c.ctx);
    assert.match(c.notices.at(-1) ?? "", /subagents-fleet/);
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
    await h.handlers.session_start({}, c.ctx);
    await h.events["subagent:async-complete"]({ runId: "run-1", ok: false });
    checklist = await readGoalChecklist(cwd, CONDUCTOR_SESSION);
    assert.equal(checklist.lanes[0]?.state, "failed");
    assert.equal(
      h.entries.some((entry) =>
        (entry.data as { runIds?: string[] }).runIds?.includes("run-1"),
      ),
      true,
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
    await h.events["subagent:async-complete"]({ runId: "success-run", ok: true });
    const checklist = await readGoalChecklist(cwd, CONDUCTOR_SESSION);
    assert.equal(checklist.lanes[0]?.state, "terminal");
    assert.equal(
      h.entries.some((entry) => {
        const data = entry.data as { status?: string; runIds?: string[] };
        return data.status === "complete" && data.runIds?.includes("success-run");
      }),
      true,
    );
    assert.equal(
      h.entries.some((entry) => {
        const data = entry.data as { summary?: string; tone?: string };
        return (
          entry.type === "pi-developer-orchestration-activity" &&
          data.tone === "success" &&
          /reviewer.*completed.*success-run/i.test(data.summary ?? "")
        );
      }),
      true,
    );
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

    assert.match(second.statuses.get("conductor") ?? "", /lanes:0/);
    assert.match(second.statuses.get("conductor") ?? "", /attention:0/);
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
    assert.match(foreign.statuses.get("conductor") ?? "", /lanes:0/);
    assert.match(foreign.statuses.get("conductor") ?? "", /attention:0/);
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
    await h.handlers.session_shutdown({});
    assert.equal(Object.keys(h.events).length, 0);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
