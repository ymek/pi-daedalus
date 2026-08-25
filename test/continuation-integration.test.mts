import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  createOrReadGoal,
  readGoalSnapshot,
  updateGoalFields,
} from "../extensions/goal/state.ts";
import {
  activeGoalForSession,
  activateLiveSessionCapability,
  authenticatesLiveSessionCapability,
  GOAL_WORKSPACE_BOUND_EVENT,
  goalSessionStatePath,
  liveSessionCapability,
  liveSessionIdentity,
  retireLiveSessionCapability,
} from "../extensions/shared/continuation.ts";

type EventHandler = (...args: unknown[]) => unknown;
type HandlerMap = Record<string, EventHandler[]>;
type Command = { handler: (args: string, ctx: unknown) => Promise<void> };

const CONTROLLER_ENTRY = "elite-engineering-controller-state";

test("live session identity follows the manager object, not its durable id", () => {
  const managerA = {
    getSessionFile: () => "/tmp/shared-durable-session.jsonl",
    getSessionId: () => "shared-durable-session",
  };
  const managerB = {
    getSessionFile: () => "/tmp/shared-durable-session.jsonl",
    getSessionId: () => "shared-durable-session",
  };
  const firstA = liveSessionIdentity({ sessionManager: managerA } as never);
  const freshWrapperA = liveSessionIdentity({ sessionManager: managerA } as never);
  const firstB = liveSessionIdentity({ sessionManager: managerB } as never);

  assert.equal(firstA, freshWrapperA);
  assert.notEqual(firstA, firstB);
  const capabilityA = liveSessionCapability({ sessionManager: managerA } as never);
  assert.equal(
    capabilityA,
    liveSessionCapability({ sessionManager: managerA } as never),
  );
  assert.equal(authenticatesLiveSessionCapability(firstA, capabilityA), true);
  assert.equal(authenticatesLiveSessionCapability(firstB, capabilityA), false);
  retireLiveSessionCapability({ sessionManager: managerA } as never);
  assert.equal(authenticatesLiveSessionCapability(firstA, capabilityA), false);
  const renewedCapabilityA = activateLiveSessionCapability({
    sessionManager: managerA,
  } as never);
  assert.notEqual(renewedCapabilityA, capabilityA);
  assert.equal(
    authenticatesLiveSessionCapability(firstA, renewedCapabilityA),
    true,
  );
});

function eventBus() {
  const handlers = new Map<string, Set<(value: unknown) => void>>();
  const emitted: Array<{ name: string; value: unknown }> = [];
  return {
    emitted,
    on(name: string, handler: (value: unknown) => void) {
      const current = handlers.get(name) ?? new Set<(value: unknown) => void>();
      current.add(handler);
      handlers.set(name, current);
      return () => current.delete(handler);
    },
    emit(name: string, value: unknown) {
      emitted.push({ name, value });
      for (const handler of handlers.get(name) ?? []) handler(value);
    },
  };
}

function activeGoalState(conversationId: string): string {
  return [
    "---",
    "status: active",
    "iteration: 1",
    "max_iterations: 6",
    "stall_count: 0",
    `conversation_id: ${JSON.stringify(conversationId)}`,
    "last_verdict: not_yet",
    "last_reason: verification pending",
    "---",
    "",
    "# Goal",
    "",
    "## Original request",
    "",
    "Finish the integration contract.",
    "",
    "## Condition",
    "",
    "Integration checks pass.",
    "",
    "## Verification",
    "",
    "npm test",
    "",
  ].join("\n");
}

test("only the matching session reads its active goal", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-goal-owner-test-"));
  const sessionA = "/tmp/session-a.jsonl";
  const goalPath = goalSessionStatePath(cwd, sessionA);
  await mkdir(dirname(goalPath), { recursive: true });
  try {
    await writeFile(goalPath, activeGoalState(sessionA), "utf8");
    assert.ok(activeGoalForSession(cwd, sessionA));
    assert.equal(activeGoalForSession(cwd, "/tmp/session-b.jsonl"), undefined);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

async function repository(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "pi-continuation-test-"));
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "tests@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "Tests"], { cwd });
  await writeFile(join(cwd, "tracked.txt"), "baseline\n");
  execFileSync("git", ["add", "tracked.txt"], { cwd });
  execFileSync("git", ["commit", "-qm", "baseline"], { cwd });
  return cwd;
}

test("goal_start exposes a same-turn workspace binding to Conductor before session persistence", async () => {
  const stamp = `${Date.now()}-same-turn-binding`;
  const goalModule = await import(
    `../extensions/goal/index.ts?integration=${stamp}`
  );
  const conductorModule = await import(
    `../extensions/conductor/index.ts?integration=${stamp}`
  );
  const workspace = await repository();
  const outside = await mkdtemp(join(tmpdir(), "pi-binding-outside-"));
  const sessionFile = `/tmp/pi-binding-${stamp}.jsonl`;
  const tools: Record<string, { execute: (...args: any[]) => unknown }> = {};
  const pendingEntries: Array<{ customType: string; data: unknown }> = [];
  const events = eventBus();
  const api = {
    registerCommand() {},
    registerShortcut() {},
    registerTool(tool: { name: string; execute: (...args: any[]) => unknown }) {
      tools[tool.name] = tool;
    },
    on() {},
    appendEntry(customType: string, data: unknown) {
      pendingEntries.push({ customType, data });
    },
    events,
    sendMessage() {},
    sendUserMessage() {},
    setSessionName() {},
  };
  goalModule.default(api as never);
  conductorModule.default(api as never);
  const ctx = {
    cwd: outside,
    isIdle: () => true,
    sessionManager: {
      // Pi does not expose appendEntry writes to another extension's
      // getEntries() view until the current assistant turn is committed.
      getEntries: () => [],
      getSessionFile: () => sessionFile,
      getSessionId: () => "same-turn-binding-session",
      getLeafId: () => "same-turn-binding-leaf",
    },
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
    },
  };

  try {
    await tools.goal_start.execute(
      "same-turn-goal",
      {
        directive: "Create an authenticated same-turn goal",
        requestId: "same-turn-request",
        workspace,
      },
      undefined,
      undefined,
      ctx,
    );
    const bindingEvent = events.emitted.find(
      (event) => event.name === GOAL_WORKSPACE_BOUND_EVENT,
    )?.value as { sessionId?: string; liveSessionId?: string } | undefined;
    assert.equal(bindingEvent?.sessionId, sessionFile);
    assert.equal(bindingEvent?.liveSessionId, liveSessionIdentity(ctx as never));
    assert.equal(
      pendingEntries.some(
        (entry) => entry.customType === "goal-workspace-binding",
      ),
      true,
    );
    const status = (await tools.conductor.execute(
      "same-turn-conductor",
      { action: "status" },
      undefined,
      undefined,
      ctx,
    )) as { content: Array<{ text: string }> };
    assert.match(status.content[0]?.text ?? "", /goal:intake\/active/);
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});

test("Conductor restores the latest persisted workspace binding after reload", async () => {
  const stamp = `${Date.now()}-reload-binding`;
  const conductorModule = await import(
    `../extensions/conductor/index.ts?integration=${stamp}`
  );
  const workspace = await repository();
  const outside = await mkdtemp(join(tmpdir(), "pi-reload-binding-outside-"));
  const sessionFile = `/tmp/pi-reload-binding-${stamp}.jsonl`;
  const requestId = "reload-binding-request";
  const tools: Record<string, { execute: (...args: any[]) => unknown }> = {};
  const persistedEntries = [
    {
      type: "custom",
      customType: "goal-workspace-binding",
      data: {
        version: 1,
        sessionId: sessionFile,
        workspace,
        requestId,
      },
    },
  ];
  const api = {
    registerCommand() {},
    registerTool(tool: { name: string; execute: (...args: any[]) => unknown }) {
      tools[tool.name] = tool;
    },
    on() {},
    appendEntry() {},
    events: {
      on() {
        return () => undefined;
      },
    },
    sendMessage() {},
  };
  conductorModule.default(api as never);
  const ctx = {
    cwd: outside,
    sessionManager: {
      getEntries: () => persistedEntries,
      getSessionFile: () => sessionFile,
      getSessionId: () => "reload-binding-session",
    },
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
    },
  };

  try {
    await createOrReadGoal(
      workspace,
      "Restore an authenticated goal after reload",
      sessionFile,
      { requestId, workspaceRoot: workspace },
    );
    const status = (await tools.conductor.execute(
      "reload-conductor",
      { action: "status" },
      undefined,
      undefined,
      ctx,
    )) as { content: Array<{ text: string }> };
    assert.match(status.content[0]?.text ?? "", /goal:intake\/active/);
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});

test("Conductor-routed goals keep independent same-turn workspaces across two live sessions", async () => {
  const stamp = `${Date.now()}-routed-multi-session-binding`;
  const goalModule = await import(
    `../extensions/goal/index.ts?integration=${stamp}`
  );
  const conductorModule = await import(
    `../extensions/conductor/index.ts?integration=${stamp}`
  );
  const workspaceA = await repository();
  const workspaceB = await repository();
  const outside = await mkdtemp(join(tmpdir(), "pi-routed-binding-outside-"));
  const tools: Record<string, { execute: (...args: any[]) => unknown }> = {};
  const events = eventBus();
  const kickoffs: string[] = [];
  const api = {
    registerCommand() {},
    registerShortcut() {},
    registerTool(tool: { name: string; execute: (...args: any[]) => unknown }) {
      tools[tool.name] = tool;
    },
    on() {},
    appendEntry() {},
    events,
    getAllTools: () => Object.keys(tools).map((name) => ({ name })),
    sendMessage() {},
    sendUserMessage(message: string) {
      kickoffs.push(message);
    },
    setSessionName() {},
  };
  goalModule.default(api as never);
  conductorModule.default(api as never);
  const makeContext = (cwd: string, label: string) => ({
    cwd,
    isIdle: () => true,
    sessionManager: {
      getEntries: () => [],
      getSessionFile: () => `/tmp/pi-routed-${stamp}-${label}.jsonl`,
      getSessionId: () => `routed-${label}`,
      getLeafId: () => `routed-${label}-leaf`,
    },
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
    },
  });
  const ctxA = makeContext(workspaceA, "a");
  const ctxB = makeContext(workspaceB, "b");

  try {
    await tools.conductor.execute(
      "route-a",
      { action: "route", text: "Implement session A work" },
      undefined,
      undefined,
      ctxA,
    );
    await tools.conductor.execute(
      "route-b",
      { action: "route", text: "Implement session B work" },
      undefined,
      undefined,
      ctxB,
    );
    assert.equal(kickoffs.length, 2);
    assert.match(kickoffs[0] ?? "", /\/goal started/);
    assert.match(kickoffs[1] ?? "", /\/goal started/);

    ctxA.cwd = outside;
    ctxB.cwd = outside;
    const contract = {
      condition: "The routed session keeps its own goal.",
      verification: "Read the session-owned goal state.",
      constraints: "Do not cross session or workspace boundaries.",
      boundaries: "Only the routed repository is in scope.",
      blockedStop: "Stop if the durable binding cannot be authenticated.",
    };
    await tools.goal_gate.execute(
      "gate-a",
      { action: "contract_ready", summary: "A ready", contract },
      undefined,
      undefined,
      ctxA,
    );
    await tools.goal_gate.execute(
      "gate-b",
      { action: "contract_ready", summary: "B ready", contract },
      undefined,
      undefined,
      ctxB,
    );

    assert.equal(
      (await readGoalSnapshot(workspaceA, ctxA.sessionManager.getSessionFile())).phase,
      "research",
    );
    assert.equal(
      (await readGoalSnapshot(workspaceB, ctxB.sessionManager.getSessionFile())).phase,
      "research",
    );
    const statusA = (await tools.conductor.execute(
      "status-a",
      { action: "status" },
      undefined,
      undefined,
      ctxA,
    )) as { content: Array<{ text: string }> };
    const statusB = (await tools.conductor.execute(
      "status-b",
      { action: "status" },
      undefined,
      undefined,
      ctxB,
    )) as { content: Array<{ text: string }> };
    assert.match(statusA.content[0]?.text ?? "", /goal:research\/active/);
    assert.match(statusB.content[0]?.text ?? "", /goal:research\/active/);
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(workspaceA, { recursive: true, force: true });
    await rm(workspaceB, { recursive: true, force: true });
  }
});

test("active goal blocks a second controller and owns continuation", async () => {
  const goalModule = await import(
    `../extensions/goal/index.ts?integration=${Date.now()}-a`
  );
  const controllerModule = await import(
    `../extensions/engineering-controller/index.ts?integration=${Date.now()}-a`
  );

  const cwd = await repository();
  const integrationSession = "/tmp/integration-session.jsonl";
  const goalPath = goalSessionStatePath(cwd, integrationSession);
  await mkdir(dirname(goalPath), { recursive: true });
  await writeFile(goalPath, activeGoalState(integrationSession), "utf8");

  let leaf = "leaf-1";
  const handlers: HandlerMap = {};
  const commands: Record<string, Command> = {};
  const entries: Array<{ type: string; customType?: string; data?: unknown }> =
    [];
  const messages: string[] = [];
  const sent: Array<{ message: string; options: Record<string, unknown> }> = [];
  const notices: string[] = [];
  const bus = eventBus();

  const piApi = {
    registerCommand(name: string, command: Command) {
      commands[name] = command;
    },
    registerShortcut() {},
    registerTool() {},
    on(name: string, handler: EventHandler) {
      (handlers[name] ??= []).push(handler);
    },
    appendEntry(type: string, data: unknown) {
      entries.push({
        type: "custom",
        customType: type,
        data: structuredClone(data),
      });
    },
    sendMessage(message: { content: string }) {
      messages.push(message.content);
    },
    sendUserMessage(message: string, options: Record<string, unknown> = {}) {
      sent.push({ message, options });
    },
    events: bus,
    setSessionName() {},
  };
  goalModule.default(piApi);
  controllerModule.default(piApi);
  const emit = async (name: string, ...args: unknown[]) => {
    for (const handler of handlers[name] ?? []) await handler(...args);
  };

  const makeCtx = () => ({
    cwd,
    hasUI: true,
    isIdle: () => true,
    sessionManager: {
      getEntries: () => entries,
      getLeafId: () => leaf,
      getSessionFile: () => "/tmp/integration-session.jsonl",
      getSessionId: () => "integration-session-id",
    },
    ui: {
      confirm: async () => false,
      notify: (message: string) => notices.push(message),
      setStatus() {},
    },
  });

  try {
    const ctx = makeCtx();
    await commands.engineer.handler("--mode=direct Integration task", ctx);
    const controllerStarts = () =>
      sent.filter((item) => item.options.deliverAs !== "followUp").length;
    assert.equal(controllerStarts(), 0);
    assert.match(notices.join("\n"), /active \/goal owns/);
    const followUps = () =>
      sent.filter((item) => item.options.deliverAs === "followUp").length;

    // First settled leaf: the goal queues the only follow-up.
    await emit("agent_settled", {}, ctx);
    assert.equal(followUps(), 1);
    assert.equal(controllerStarts(), 0);

    assert.equal(
      entries.some((entry) => entry.customType === CONTROLLER_ENTRY),
      false,
    );

    // Duplicate delivery of the same leaf must not queue or advance anything.
    await emit("agent_settled", {}, ctx);
    assert.equal(followUps(), 1);
    const fieldsAfterDuplicate = goalModule.parseGoalFrontmatter(
      await readFile(goalPath, "utf8"),
    );
    assert.equal(fieldsAfterDuplicate.iteration, "2");
    assert.equal(fieldsAfterDuplicate.last_continuation_leaf, leaf);

    // A genuinely new leaf without measurable gate/evidence progress pauses
    // continuation without queuing another model turn or terminalizing work.
    leaf = "leaf-2";
    await emit("agent_settled", {}, ctx);
    assert.equal(followUps(), 1);
    assert.equal(controllerStarts(), 0);

    leaf = "leaf-3";
    await emit("agent_settled", {}, ctx);
    assert.equal(followUps(), 1);
    assert.equal(controllerStarts(), 0);
    assert.equal(
      goalModule.parseGoalFrontmatter(await readFile(goalPath, "utf8")).status,
      "active",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("reload replays of an already-continued leaf stay idempotent", async () => {
  const stamp = `${Date.now()}-b`;
  const goalModule = await import(
    `../extensions/goal/index.ts?integration=${stamp}`
  );
  const controllerModule = await import(
    `../extensions/engineering-controller/index.ts?integration=${stamp}`
  );

  const cwd = await repository();
  const reloadSession = "/tmp/reload-session.jsonl";
  const goalPath = goalSessionStatePath(cwd, reloadSession);
  await mkdir(dirname(goalPath), { recursive: true });
  await writeFile(goalPath, activeGoalState(reloadSession), "utf8");

  const persistedEntries: Array<{
    type: string;
    customType?: string;
    data?: unknown;
  }> = [];

  const buildHarness = () => {
    const handlers: HandlerMap = {};
    const commands: Record<string, Command> = {};
    const entries = persistedEntries;
    const messages: string[] = [];
    const sent: Array<{ message: string; options: Record<string, unknown> }> =
      [];
    const bus = eventBus();
    const piApi = {
      registerCommand(name: string, command: Command) {
        commands[name] = command;
      },
      registerShortcut() {},
      registerTool() {},
      on(name: string, handler: EventHandler) {
        (handlers[name] ??= []).push(handler);
      },
      appendEntry(type: string, data: unknown) {
        entries.push({
          type: "custom",
          customType: type,
          data: structuredClone(data),
        });
      },
      sendMessage(message: { content: string }) {
        messages.push(message.content);
      },
      sendUserMessage(message: string, options: Record<string, unknown> = {}) {
        sent.push({ message, options });
      },
      events: bus,
      setSessionName() {},
    };
    const emit = async (name: string, ...args: unknown[]) => {
      for (const handler of handlers[name] ?? []) await handler(...args);
    };
    return {
      goalBind: () => goalModule.default(piApi),
      controllerBind: () => controllerModule.default(piApi),
      handlers,
      emit,
      commands,
      entries,
      messages,
      sent,
    };
  };

  const first = buildHarness();
  first.goalBind();
  first.controllerBind();
  let currentLeaf = "leaf-r1";
  const liveSessionManager = {
    getEntries: () => persistedEntries,
    getLeafId: () => currentLeaf,
    getSessionFile: () => "/tmp/reload-session.jsonl",
    getSessionId: () => "reload-session-id",
  };
  const ctxFor = (leafId: string) => {
    currentLeaf = leafId;
    return {
      cwd,
      hasUI: true,
      isIdle: () => true,
      sessionManager: liveSessionManager,
      ui: {
        confirm: async () => false,
        notify: () => {},
        setStatus() {},
      },
    };
  };

  try {
    await first.emit("agent_settled", {}, ctxFor("leaf-r1"));
    const followUpsIn = (h: ReturnType<typeof buildHarness>) =>
      h.sent.filter((item) => item.options.deliverAs === "followUp").length;
    assert.equal(followUpsIn(first), 1);

    // Simulate extension reload: fresh instances restore from durable state.
    const second = buildHarness();
    second.goalBind();
    second.controllerBind();
    await second.emit("session_start", { reason: "resume" }, ctxFor("leaf-r1"));
    await second.emit("agent_settled", {}, ctxFor("leaf-r1"));
    assert.equal(followUpsIn(second), 0);

    // A genuinely progressed next leaf continues normally after reload.
    const resumed = await readGoalSnapshot(cwd, reloadSession);
    await updateGoalFields(
      cwd,
      resumed.revision,
      { last_gate: "contract_ready" },
      reloadSession,
    );
    await second.emit("agent_settled", {}, ctxFor("leaf-r2"));
    assert.equal(followUpsIn(second), 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
