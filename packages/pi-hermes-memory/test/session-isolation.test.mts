import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { setupBackgroundReview } from "../src/handlers/background-review.ts";
import { setupCorrectionDetector } from "../src/handlers/correction-detector.ts";
import { setupSessionFlush } from "../src/handlers/session-flush.ts";
import { cancelSessionLiveIndex, scheduleLiveSessionIndex } from "../src/handlers/session-live-index.ts";
import { applyReviewOperations, runDirectMemoryCompletion } from "../src/handlers/review-memory-ops.ts";
import { registerSkillsCommand } from "../src/handlers/skills-command.ts";
import { registerConsolidateCommand } from "../src/handlers/auto-consolidate.ts";
import { MemoryStore } from "../src/store/memory-store.ts";
import { SkillStore } from "../src/store/skill-store.ts";
import { registerMemoryTool } from "../src/tools/memory-tool.ts";
import { registerSkillTool } from "../src/tools/skill-tool.ts";
import * as projectContextModule from "../src/project-context.ts";
import { hermesSessionKey } from "../src/session-identity.ts";
import * as sessionIdentityModule from "../src/session-identity.ts";
import { acquireMarkdownMutationLock } from "../src/store/markdown-mutation-lock.ts";

type Handler = (event: any, ctx: any) => Promise<unknown> | unknown;

function createPiHarness() {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const sentMessages: any[] = [];
  return {
    pi: {
      on(name: string, handler: Handler) {
        const list = handlers.get(name) ?? [];
        list.push(handler);
        handlers.set(name, list);
      },
      registerTool(tool: any) {
        tools.set(tool.name, tool);
      },
      registerCommand(name: string, command: any) {
        commands.set(name, command);
      },
      sendMessage(message: any) {
        sentMessages.push(message);
      },
    } as any,
    handlers,
    tools,
    commands,
    sentMessages,
  };
}

function context(id: string, cwd: string, branch: any[] = []) {
  return {
    cwd,
    model: {},
    modelRegistry: {},
    signal: new AbortController().signal,
    sessionManager: {
      getSessionId: () => id,
      getSessionFile: () => `/sessions/${id}.jsonl`,
      getBranch: () => branch,
    },
    ui: { notify() {} },
  } as any;
}

function memoryConfig(overrides: Record<string, unknown>) {
  return {
    memoryMode: "policy-only",
    memoryCharLimit: 10000,
    userCharLimit: 10000,
    projectCharLimit: 10000,
    reviewEnabled: false,
    reviewTransport: "direct",
    nudgeInterval: 10,
    nudgeToolCalls: 15,
    reviewRecentMessages: 20,
    flushOnCompact: false,
    flushOnShutdown: false,
    flushMinTurns: 3,
    flushRecentMessages: 20,
    memoryOverflowStrategy: "reject",
    autoConsolidate: false,
    correctionDetection: false,
    failureInjectionEnabled: false,
    failureInjectionMaxAgeDays: 7,
    failureInjectionMaxEntries: 5,
    consolidationTimeoutMs: 1000,
    autoConsolidationWarnOnFailure: false,
    standingInstructionsEnabled: false,
    projectsMemoryDir: "projects-memory",
    sessionSearch: { variant: "anchors" },
    ...overrides,
  } as any;
}

test("project context module exposes a session-generation registry", () => {
  assert.equal(typeof (projectContextModule as any).SessionProjectRegistry, "function");
});

test("Hermes shutdown ordering retires leases and drains correction work before the trusted flush", async () => {
  const source = await readFile(new URL("../src/index.ts", import.meta.url), "utf8");
  const retire = source.indexOf('pi.on("session_shutdown", (_event, ctx) => {\n    const retired = projectContexts.shutdown(ctx);');
  const background = source.indexOf("setupBackgroundReview(pi");
  const correction = source.indexOf("setupCorrectionDetector(pi");
  const flush = source.indexOf("setupSessionFlush(");

  assert.ok(retire >= 0);
  assert.ok(retire < background);
  assert.ok(background < correction);
  assert.ok(correction < flush);
});

test("fallback session identity is stable per live object and never aliases by cwd", () => {
  const firstManager = {};
  const secondManager = {};
  const first = { cwd: "/same/workspace", sessionManager: firstManager } as any;
  const second = { cwd: "/same/workspace", sessionManager: secondManager } as any;
  assert.equal(hermesSessionKey(first), hermesSessionKey(first));
  assert.notEqual(hermesSessionKey(first), hermesSessionKey(second));

  const malformed = { cwd: "/same/workspace", sessionManager: null } as any;
  assert.equal(hermesSessionKey(malformed), hermesSessionKey(malformed));
  assert.notEqual(hermesSessionKey(malformed), hermesSessionKey(first));
});

test("fallback identity remains stable if an older manager exposes a durable id later", () => {
  let durableId: string | null = null;
  const manager = { getSessionId: () => durableId };
  const ctx = { cwd: "/workspace", sessionManager: manager } as any;
  const fallback = hermesSessionKey(ctx);
  durableId = "now-durable";
  assert.equal(hermesSessionKey(ctx), fallback);
});

test("live session identity separates managers that expose the same durable file", () => {
  const sharedFile = "/sessions/shared.jsonl";
  const managerA = { getSessionFile: () => sharedFile, getSessionId: () => "shared" };
  const managerB = { getSessionFile: () => sharedFile, getSessionId: () => "shared" };
  const a = { cwd: "/workspace", sessionManager: managerA } as any;
  const wrappedA = { cwd: "/other-wrapper", sessionManager: managerA } as any;
  const b = { cwd: "/workspace", sessionManager: managerB } as any;

  assert.equal(hermesSessionKey(a), hermesSessionKey(wrappedA));
  assert.notEqual(hermesSessionKey(a), hermesSessionKey(b));
  assert.equal(typeof (sessionIdentityModule as any).hermesDurableSessionIdentity, "function");
  assert.equal((sessionIdentityModule as any).hermesDurableSessionIdentity(a), `file:${sharedFile}`);
  assert.equal(
    (sessionIdentityModule as any).hermesDurableSessionIdentity(a),
    (sessionIdentityModule as any).hermesDurableSessionIdentity(b),
  );
});

test("same-workspace sessions receive distinct live project generations", async () => {
  let creations = 0;
  const registry = new projectContextModule.SessionProjectRegistry<number>(async (ctx) => ({
    projectRoot: ctx.cwd,
    projectName: "shared",
    projectMemoryDir: join(ctx.cwd, "memory"),
    store: ++creations,
  }));
  const a = context("same-workspace-a", "/workspace/shared");
  const b = context("same-workspace-b", "/workspace/shared");
  a.sessionManager.getSessionFile = () => "/sessions/shared-live.jsonl";
  b.sessionManager.getSessionFile = () => "/sessions/shared-live.jsonl";
  const [activeA, activeB] = await Promise.all([registry.start(a), registry.start(b)]);
  assert.notEqual(activeA?.sessionKey, activeB?.sessionKey);
  assert.equal((activeA as any)?.durableSessionIdentity, "file:/sessions/shared-live.jsonl");
  assert.equal((activeA as any)?.durableSessionIdentity, (activeB as any)?.durableSessionIdentity);
  assert.notEqual(activeA?.store, activeB?.store);
  registry.shutdown(a);
  assert.equal(registry.current(a), null);
  assert.equal(registry.current(b)?.store, activeB?.store);
});

test("one live manager owns independent canonical workspace contexts and shutdown closes all of them", async () => {
  let releaseA!: () => void;
  const pausedA = new Promise<void>((resolve) => { releaseA = resolve; });
  const initialized: string[] = [];
  const registry = new projectContextModule.SessionProjectRegistry<string, string>(async (ctx) => {
    initialized.push(ctx.cwd);
    if (ctx.cwd === "/workspace/a") await pausedA;
    return {
      projectRoot: ctx.cwd,
      projectName: ctx.cwd.endsWith("/a") ? "project-a" : "project-b",
      projectMemoryDir: join(ctx.cwd, "memory"),
      store: `memory:${ctx.cwd}`,
      skills: `skills:${ctx.cwd}`,
    };
  });
  const a = context("workspace-switch", "/workspace/a");
  const b = { ...a, cwd: "/workspace/b" } as any;
  const other = context("other-manager", "/workspace/other");

  const pendingA = registry.start(a);
  try {
    const pendingB = registry.ensure(b);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(initialized, ["/workspace/a", "/workspace/b"]);
    const activeB = await pendingB;
    assert.equal(activeB?.store, "memory:/workspace/b");
    assert.equal(activeB?.skills, "skills:/workspace/b");

    releaseA();
    const activeA = await pendingA;
    assert.equal(activeA?.store, "memory:/workspace/a");
    assert.equal(activeA?.skills, "skills:/workspace/a");
    assert.equal(registry.current(a), activeA);
    assert.equal(registry.current(b), activeB);
    assert.equal(registry.isLive(activeA!), true);
    assert.equal(registry.isLive(activeB!), true);

    const activeOther = await registry.start(other);
    registry.shutdown(b);
    assert.equal(registry.current(a), null);
    assert.equal(registry.current(b), null);
    assert.equal(registry.isLive(activeA!), false);
    assert.equal(registry.isLive(activeB!), false);
    assert.equal(registry.current(other), activeOther);
  } finally {
    releaseA?.();
    await pendingA.catch(() => null);
  }
});

test("project activation publishes by session generation and discards late work", async () => {
  let releaseA!: () => void;
  const aPaused = new Promise<void>((resolve) => { releaseA = resolve; });
  const registry = new projectContextModule.SessionProjectRegistry<string, string>(
    async (ctx, identity) => {
      if (ctx.sessionManager.getSessionId?.() === "session-a") await aPaused;
      return {
        projectRoot: ctx.cwd,
        projectName: identity.sessionKey.endsWith("a.jsonl") ? "project-a" : "project-b",
        projectMemoryDir: join(ctx.cwd, "memory"),
        store: `store:${ctx.cwd}`,
        skills: `skills:${ctx.cwd}`,
      };
    },
  );
  const a = context("session-a", "/workspace/a");
  const b = context("session-b", "/workspace/b");

  const pendingA = registry.start(a);
  const loadedB = await registry.start(b);
  assert.equal(loadedB?.store, "store:/workspace/b");
  releaseA();
  const loadedA = await pendingA;
  assert.equal(loadedA?.store, "store:/workspace/a");
  assert.equal(registry.current(a)?.store, "store:/workspace/a");
  assert.equal(registry.current(b)?.store, "store:/workspace/b");

  let releaseLate!: () => void;
  const latePause = new Promise<void>((resolve) => { releaseLate = resolve; });
  const lateRegistry = new projectContextModule.SessionProjectRegistry<string>(async (ctx) => {
    await latePause;
    return {
      projectRoot: ctx.cwd,
      projectName: "late-a",
      projectMemoryDir: join(ctx.cwd, "memory"),
      store: "late-store",
    };
  });
  const late = lateRegistry.start(a);
  lateRegistry.shutdown(a);
  releaseLate();
  assert.equal(await late, null);
  assert.equal(lateRegistry.current(a), null);
});

test("failed project activation is retryable for the same live session", async () => {
  let attempts = 0;
  const registry = new projectContextModule.SessionProjectRegistry<string>(async (ctx) => {
    attempts += 1;
    if (attempts === 1) throw new Error("transient load failure");
    return {
      projectRoot: ctx.cwd,
      projectName: "retry-project",
      projectMemoryDir: join(ctx.cwd, "memory"),
      store: "retry-store",
    };
  });
  const ctx = context("retry-session", "/workspace/retry");
  await assert.rejects(registry.start(ctx), /transient load failure/);
  const recovered = await registry.ensure(ctx);
  assert.equal(recovered?.store, "retry-store");
  assert.equal(attempts, 2);
});

test("registry shutdown releases live and generation metadata without reviving old leases", async () => {
  const registry = new projectContextModule.SessionProjectRegistry<number>(async (ctx) => ({
    projectRoot: ctx.cwd,
    projectName: "churn",
    projectMemoryDir: ctx.cwd,
    store: 1,
  }));
  const oldLeases: any[] = [];
  for (let index = 0; index < 100; index++) {
    const ctx = context(`churn-${index}`, `/workspace/churn-${index}`);
    const lease = await registry.start(ctx);
    assert.ok(lease);
    oldLeases.push(lease);
    registry.shutdown(ctx);
  }

  assert.equal((registry as any).sessions.size, 0);
  assert.equal((registry as any).generations.size, 0);
  assert.equal((registry as any).managerContexts.size, 0);
  assert.equal(oldLeases.every((lease) => !registry.isLive(lease)), true);
});

test("memory tools resolve the invoking session's immutable project store", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-session-tools-"));
  const projectA = new MemoryStore({
    ...memoryConfig({}),
    memoryDir: join(root, "project-a"),
  });
  const projectB = new MemoryStore({
    ...memoryConfig({}),
    memoryDir: join(root, "project-b"),
  });
  const globalStore = new MemoryStore({
    ...memoryConfig({}),
    memoryDir: join(root, "global"),
  });

  try {
    await Promise.all([
      projectA.loadFromDisk(),
      projectB.loadFromDisk(),
      globalStore.loadFromDisk(),
    ]);
    const h = createPiHarness();
    const stores = new Map([["session-a", projectA], ["session-b", projectB]]);
    const names = new Map([["session-a", "project-a"], ["session-b", "project-b"]]);
    const sessionId = (ctx: any) => ctx?.sessionManager?.getSessionId?.();
    registerMemoryTool(
      h.pi,
      globalStore,
      (ctx?: any) => stores.get(sessionId(ctx)) ?? null,
      null,
      (ctx?: any) => names.get(sessionId(ctx)) ?? null,
    );

    const tool = h.tools.get("memory_add");
    const a = context("session-a", join(root, "work-a"));
    const b = context("session-b", join(root, "work-b"));
    const [resultA, resultB] = await Promise.all([
      tool.execute("same-call", { target: "project", content: "A only" }, undefined, undefined, a),
      tool.execute("same-call", { target: "project", content: "B only" }, undefined, undefined, b),
    ]);

    assert.equal(resultA.details.success, true);
    assert.equal(resultB.details.success, true);
    assert.deepEqual(projectA.getMemoryEntries(), ["A only"]);
    assert.deepEqual(projectB.getMemoryEntries(), ["B only"]);
    assert.doesNotMatch(await readFile(join(root, "project-a", "MEMORY.md"), "utf8"), /B only/);
    assert.doesNotMatch(await readFile(join(root, "project-b", "MEMORY.md"), "utf8"), /A only/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("session flush turn thresholds are independent", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-session-flush-"));
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir: root });
  await store.loadFromDisk();
  const h = createPiHarness();
  const directCalls: string[] = [];
  setupSessionFlush(
    h.pi,
    store,
    null,
    memoryConfig({ flushOnShutdown: true, flushMinTurns: 2 }),
    null,
    null,
    {
      runDirectMemoryCompletion: async (ctx: any) => {
        directCalls.push(ctx.sessionManager.getSessionId());
        return { ok: true, appliedCount: 0 } as any;
      },
    },
  );

  try {
    const a = context("session-a", join(root, "a"));
    const b = context("session-b", join(root, "b"));
    a.sessionManager.getSessionFile = () => join(root, "shared-session.jsonl");
    b.sessionManager.getSessionFile = () => join(root, "shared-session.jsonl");
    const messageEnd = h.handlers.get("message_end")![0];
    const shutdown = h.handlers.get("session_shutdown")![0];
    await messageEnd({ message: { role: "user", content: "a" } }, a);
    await messageEnd({ message: { role: "user", content: "b" } }, b);
    await shutdown({}, a);
    assert.deepEqual(directCalls, []);

    await messageEnd({ message: { role: "user", content: "b2" } }, b);
    await shutdown({}, b);
    assert.deepEqual(directCalls, ["session-b"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("background review counters and in-progress work are independent", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-session-review-"));
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir: root });
  await store.loadFromDisk();
  const h = createPiHarness();
  const directCalls: string[] = [];
  setupBackgroundReview(
    h.pi,
    store,
    null,
    memoryConfig({ reviewEnabled: true, nudgeInterval: 1, nudgeToolCalls: 99 }),
    {
      deps: {
        runDirectReview: async (ctx: any) => {
          directCalls.push(ctx.sessionManager?.getSessionId?.() ?? "unknown");
          return { ok: true, appliedCount: 0 } as any;
        },
      },
    },
  );

  try {
    const branch = [
      { type: "message", message: { role: "user", content: "one" } },
      { type: "message", message: { role: "assistant", content: "two" } },
      { type: "message", message: { role: "user", content: "three" } },
      { type: "message", message: { role: "assistant", content: "four" } },
    ];
    const a = context("session-a", join(root, "a"), branch);
    const b = context("session-b", join(root, "b"), branch);
    a.sessionManager.getSessionFile = () => join(root, "shared-review.jsonl");
    b.sessionManager.getSessionFile = () => join(root, "shared-review.jsonl");
    const messageEnd = h.handlers.get("message_end")![0];
    const turnEnd = h.handlers.get("turn_end")![0];
    await messageEnd({ message: { role: "user", content: "a" } }, a);
    await messageEnd({ message: { role: "user", content: "b" } }, b);
    await messageEnd({ message: { role: "user", content: "b2" } }, b);
    await turnEnd({ message: { role: "assistant", content: [] } }, a);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(directCalls, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("shutting down A leaves B's review runtime live", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-session-review-shutdown-"));
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir: root });
  await store.loadFromDisk();
  const h = createPiHarness();
  const directCalls: string[] = [];
  setupBackgroundReview(
    h.pi,
    store,
    null,
    memoryConfig({ reviewEnabled: true, nudgeInterval: 1, nudgeToolCalls: 99 }),
    {
      deps: {
        runDirectReview: async (ctx: any) => {
          directCalls.push(ctx.sessionManager.getSessionId());
          return { ok: true, appliedCount: 0 } as any;
        },
      },
    },
  );

  try {
    const branch = [
      { type: "message", message: { role: "user", content: "one" } },
      { type: "message", message: { role: "assistant", content: "two" } },
      { type: "message", message: { role: "user", content: "three" } },
      { type: "message", message: { role: "assistant", content: "four" } },
    ];
    const a = context("session-a", join(root, "a"), branch);
    const b = context("session-b", join(root, "b"), branch);
    a.sessionManager.getSessionFile = () => join(root, "shared-review-shutdown.jsonl");
    b.sessionManager.getSessionFile = () => join(root, "shared-review-shutdown.jsonl");
    const messageEnd = h.handlers.get("message_end")![0];
    const turnEnd = h.handlers.get("turn_end")![0];
    const shutdown = h.handlers.get("session_shutdown")![0];
    await messageEnd({ message: { role: "user", content: "a" } }, a);
    await messageEnd({ message: { role: "user", content: "b1" } }, b);
    await messageEnd({ message: { role: "user", content: "b2" } }, b);
    await messageEnd({ message: { role: "user", content: "b3" } }, b);
    await shutdown({}, a);
    await turnEnd({ message: { role: "assistant", content: [] } }, b);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(directCalls, ["session-b"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("session shutdown aborts and drains its own deferred review", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-session-review-drain-"));
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir: root });
  await store.loadFromDisk();
  const h = createPiHarness();
  let releaseReview!: () => void;
  const reviewPaused = new Promise<void>((resolve) => { releaseReview = resolve; });
  setupBackgroundReview(
    h.pi,
    store,
    null,
    memoryConfig({ reviewEnabled: true, nudgeInterval: 1, nudgeToolCalls: 99 }),
    {
      deps: {
        runDirectReview: async () => {
          await reviewPaused;
          return { ok: false, appliedCount: 0, fallbackReason: "empty" } as any;
        },
        execChildPrompt: async () => ({ code: 0, stdout: "nothing to save" }) as any,
      },
    },
  );

  try {
    const branch = [
      { type: "message", message: { role: "user", content: "one" } },
      { type: "message", message: { role: "assistant", content: "two" } },
      { type: "message", message: { role: "user", content: "three" } },
      { type: "message", message: { role: "assistant", content: "four" } },
    ];
    const a = context("session-a-drain", join(root, "a"), branch);
    const messageEnd = h.handlers.get("message_end")![0];
    const turnEnd = h.handlers.get("turn_end")![0];
    const shutdown = h.handlers.get("session_shutdown")![0];
    await messageEnd({ message: { role: "user", content: "one" } }, a);
    await messageEnd({ message: { role: "user", content: "two" } }, a);
    await messageEnd({ message: { role: "user", content: "three" } }, a);
    await turnEnd({ message: { role: "assistant", content: [] } }, a);
    let shutdownSettled = false;
    const shutdownWork = Promise.resolve(shutdown({}, a)).then(() => { shutdownSettled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownSettled, false);
    releaseReview();
    await shutdownWork;
    assert.equal(shutdownSettled, true);
  } finally {
    releaseReview?.();
    await rm(root, { recursive: true, force: true });
  }
});

test("late review operations are discarded after their session generation ends", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-session-late-review-"));
  const project = new MemoryStore({ ...memoryConfig({}), memoryDir: root });
  await project.loadFromDisk();
  try {
    const result = await applyReviewOperations(
      project,
      project,
      [{ action: "add", target: "project", content: "must not persist" }],
      null,
      "project-a",
      { isLive: () => false },
    );
    assert.equal(result.appliedCount, 0);
    assert.deepEqual(project.getMemoryEntries(), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memory-consolidate cannot commit after its captured session lease closes", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-consolidate-command-fence-"));
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir: join(root, "global-memory") });
  await store.loadFromDisk();
  const seeded = await store.add("memory", "entry that stale consolidation must preserve");
  assert.equal(seeded.success, true);

  let live = true;
  let releaseCompletion!: () => void;
  let reportCompletion!: () => void;
  const completionGate = new Promise<void>((resolve) => { releaseCompletion = resolve; });
  const completionStarted = new Promise<void>((resolve) => { reportCompletion = resolve; });
  const lease = { sessionKey: "consolidate-command", generation: 1, token: {} };
  const h = createPiHarness();
  registerConsolidateCommand(
    h.pi,
    store,
    1000,
    null,
    null,
    memoryConfig({ reviewTransport: "direct" }),
    null,
    {
      runDirectMemoryCompletion: async (_ctx: any, activeStore: MemoryStore, _project: any, options: any) => {
        reportCompletion();
        await completionGate;
        const result = await activeStore.remove(
          "memory",
          "entry that stale consolidation must preserve",
          { isLive: options.isLive },
        );
        return result.success
          ? { ok: true, appliedCount: 1 }
          : { ok: false, appliedCount: 0, fallbackReason: "aborted", error: result.error };
      },
    },
    () => lease,
    () => live,
  );

  const ctx = context(lease.sessionKey, "/workspace");
  const pending = h.commands.get("memory-consolidate").handler("", ctx);
  try {
    await completionStarted;
    live = false;
    releaseCompletion();
    await pending;

    const reloaded = new MemoryStore({ ...memoryConfig({}), memoryDir: join(root, "global-memory") });
    await reloaded.loadFromDisk();
    assert.deepEqual(reloaded.getMemoryEntries(), ["entry that stale consolidation must preserve"]);
  } finally {
    live = false;
    releaseCompletion();
    await rm(root, { recursive: true, force: true });
  }
});

test("memory-consolidate does not reload a captured store after its completed direct commit closes the lease", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-consolidate-reload-fence-"));
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir: join(root, "global-memory") });
  await store.loadFromDisk();
  assert.equal((await store.add("memory", "committed before closure")).success, true);
  let staleReloads = 0;
  const loadFromDisk = store.loadFromDisk.bind(store);
  (store as any).loadFromDisk = async () => {
    staleReloads += 1;
    return loadFromDisk();
  };
  let live = true;
  const lease = { sessionKey: "consolidate-reload", generation: 1, token: {} };
  const h = createPiHarness();
  registerConsolidateCommand(
    h.pi,
    store,
    1000,
    null,
    null,
    memoryConfig({ reviewTransport: "direct" }),
    null,
    {
      runDirectMemoryCompletion: async (_ctx: any, activeStore: MemoryStore, _project: any, options: any) => {
        const result = await activeStore.remove("memory", "committed before closure", { isLive: options.isLive });
        live = false;
        return result.success
          ? { ok: true, appliedCount: 1 }
          : { ok: false, appliedCount: 0, fallbackReason: "provider_error", error: result.error };
      },
    },
    () => lease,
    () => live,
  );

  try {
    await h.commands.get("memory-consolidate").handler("", context(lease.sessionKey, "/workspace"));
    assert.equal(staleReloads, 0);
    assert.deepEqual(store.getMemoryEntries(), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memory-consolidate never starts an unfenced subprocess fallback for a captured lease", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-consolidate-subprocess-fence-"));
  const previousLockDir = process.env.PI_HERMES_CONSOLIDATION_LOCK_DIR;
  process.env.PI_HERMES_CONSOLIDATION_LOCK_DIR = join(root, "locks");
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir: join(root, "global-memory") });
  await store.loadFromDisk();
  assert.equal((await store.add("memory", "subprocess must not mutate this entry")).success, true);
  let live = true;
  let execCalls = 0;
  const lease = { sessionKey: "consolidate-subprocess", generation: 1, token: {} };
  const h = createPiHarness();
  (h.pi as any).exec = async () => {
    execCalls += 1;
    live = false;
    await store.remove("memory", "subprocess must not mutate this entry");
    return { code: 0 };
  };
  registerConsolidateCommand(
    h.pi,
    store,
    1000,
    null,
    null,
    memoryConfig({ reviewTransport: "direct" }),
    null,
    {
      runDirectMemoryCompletion: async () => ({
        ok: false,
        appliedCount: 0,
        fallbackReason: "provider_error",
        error: "force fallback",
      }),
    },
    () => lease,
    () => live,
  );

  try {
    await h.commands.get("memory-consolidate").handler("", context(lease.sessionKey, "/workspace"));
    assert.equal(execCalls, 0);
    const reloaded = new MemoryStore({ ...memoryConfig({}), memoryDir: join(root, "global-memory") });
    await reloaded.loadFromDisk();
    assert.deepEqual(reloaded.getMemoryEntries(), ["subprocess must not mutate this entry"]);
  } finally {
    if (previousLockDir === undefined) delete process.env.PI_HERMES_CONSOLIDATION_LOCK_DIR;
    else process.env.PI_HERMES_CONSOLIDATION_LOCK_DIR = previousLockDir;
    await rm(root, { recursive: true, force: true });
  }
});

test("mutation waiting on a held lock cannot commit after its session fence closes", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-session-commit-fence-"));
  const memoryDir = join(root, "project");
  const project = new MemoryStore({ ...memoryConfig({}), memoryDir });
  await project.loadFromDisk();
  const storagePath = await project.getStorageIdentity("memory");
  const blocker = await acquireMarkdownMutationLock(storagePath);
  let live = true;
  try {
    const pending = project.add("memory", "stale A write", undefined, { isLive: () => live } as any);
    await new Promise((resolve) => setTimeout(resolve, 20));
    live = false;
    blocker.release();
    const result = await pending;
    assert.equal(result.success, false);
    assert.deepEqual(project.getMemoryEntries(), []);
    await assert.rejects(readFile(join(memoryDir, "MEMORY.md"), "utf8"));
  } finally {
    live = false;
    try { blocker.release(); } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test("memory mutation fails closed when its pinned storage directory is replaced", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-memory-root-replacement-"));
  const memoryDir = join(root, "memory");
  const displacedMemoryDir = join(root, "displaced-memory");
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir });
  await store.loadFromDisk();

  try {
    await rename(memoryDir, displacedMemoryDir);
    await mkdir(memoryDir);
    await writeFile(join(memoryDir, "replacement-marker.txt"), "replacement\n");

    const result = await store.add("memory", "must stay with the pinned storage root");

    assert.equal(result.success, false);
    assert.match(result.error ?? "", /storage|directory|root|changed|replaced|detached/i);
    await assert.rejects(readFile(join(memoryDir, "MEMORY.md"), "utf8"));
    await assert.rejects(readFile(join(displacedMemoryDir, "MEMORY.md"), "utf8"));
    assert.equal(await readFile(join(memoryDir, "replacement-marker.txt"), "utf8"), "replacement\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memory mutation fails closed when an ancestor of its pinned storage directory is replaced", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-memory-ancestor-replacement-"));
  const activeAncestor = join(root, "active");
  const displacedAncestor = join(root, "displaced-active");
  const memoryDir = join(activeAncestor, "memory");
  const replacementMemoryDir = join(activeAncestor, "memory");
  const displacedMemoryDir = join(displacedAncestor, "memory");
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir });
  await store.loadFromDisk();

  try {
    await rename(activeAncestor, displacedAncestor);
    await mkdir(replacementMemoryDir, { recursive: true });
    await writeFile(join(replacementMemoryDir, "replacement-marker.txt"), "replacement\n");

    const result = await store.add("memory", "must not follow a replaced ancestor");

    assert.equal(result.success, false);
    assert.match(result.error ?? "", /storage|directory|root|changed|replaced|detached/i);
    await assert.rejects(readFile(join(replacementMemoryDir, "MEMORY.md"), "utf8"));
    await assert.rejects(readFile(join(displacedMemoryDir, "MEMORY.md"), "utf8"));
    assert.equal(await readFile(join(replacementMemoryDir, "replacement-marker.txt"), "utf8"), "replacement\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memory mutation detects storage replacement during post-publish maintenance without touching the replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-memory-postpublish-replacement-"));
  const memoryDir = join(root, "memory");
  const displacedMemoryDir = join(root, "displaced-memory");
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir });
  await store.loadFromDisk();
  const runMemoryDirfdCommit = (store as any).runMemoryDirfdCommit.bind(store);
  (store as any).runMemoryDirfdCommit = async (...args: any[]) => {
    const committed = await runMemoryDirfdCommit(...args);
    await rename(memoryDir, displacedMemoryDir);
    await mkdir(memoryDir);
    await writeFile(join(memoryDir, "replacement-marker.txt"), "replacement\n");
    return committed;
  };

  try {
    const result = await store.add("memory", "published only to the pinned inode before detachment");

    assert.equal(result.success, false);
    assert.match(result.error ?? "", /storage|directory|root|changed|replaced|detached/i);
    assert.match(await readFile(join(displacedMemoryDir, "MEMORY.md"), "utf8"), /pinned inode/);
    await assert.rejects(readFile(join(memoryDir, "MEMORY.md"), "utf8"));
    assert.equal(await readFile(join(memoryDir, "replacement-marker.txt"), "utf8"), "replacement\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memory staging stays on its retained directory when the root swaps after final validation", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-memory-dirfd-stage-race-"));
  const memoryDir = join(root, "memory");
  const displacedMemoryDir = join(root, "displaced-memory");
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir });
  await store.loadFromDisk();
  const openPinnedStorageRoot = (store as any).openPinnedStorageRoot.bind(store);
  (store as any).openPinnedStorageRoot = async (...args: any[]) => {
    const retained = await openPinnedStorageRoot(...args);
    await rename(memoryDir, displacedMemoryDir);
    await mkdir(memoryDir);
    await writeFile(join(memoryDir, "replacement-marker.txt"), "replacement\n");
    return retained;
  };

  try {
    const result = await store.add("memory", "staging must remain on the retained inode");

    assert.equal(result.success, false);
    assert.deepEqual(await readdir(memoryDir), ["replacement-marker.txt"]);
    assert.equal(await readFile(join(memoryDir, "replacement-marker.txt"), "utf8"), "replacement\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("anchored memory helper rechecks the lease immediately before its commit process starts", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-memory-dirfd-lease-race-"));
  const memoryDir = join(root, "memory");
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir });
  await store.loadFromDisk();
  const runMemoryDirfdCommit = (store as any).runMemoryDirfdCommit.bind(store);
  let releaseHelper!: () => void;
  let reportHelper!: () => void;
  const helperGate = new Promise<void>((resolve) => { releaseHelper = resolve; });
  const helperEntered = new Promise<void>((resolve) => { reportHelper = resolve; });
  (store as any).runMemoryDirfdCommit = async (...args: any[]) => {
    reportHelper();
    await helperGate;
    return runMemoryDirfdCommit(...args);
  };
  let live = true;

  try {
    const pending = store.add("memory", "must not outlive its helper lease", undefined, { isLive: () => live });
    await helperEntered;
    live = false;
    releaseHelper();
    const result = await pending;

    assert.equal(result.success, false);
    await assert.rejects(readFile(join(memoryDir, "MEMORY.md"), "utf8"));
  } finally {
    live = false;
    releaseHelper();
    await rm(root, { recursive: true, force: true });
  }
});

test("memory helper receipt loss reports disk-truth success from the anchored publish", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-memory-dirfd-receipt-loss-"));
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir: join(root, "memory") });
  await store.loadFromDisk();
  const runMemoryDirfdCommit = (store as any).runMemoryDirfdCommit.bind(store);
  (store as any).runMemoryDirfdCommit = async (...args: any[]) => {
    await runMemoryDirfdCommit(...args);
    throw new Error("injected lost helper receipt");
  };

  try {
    const result = await store.add("memory", "committed despite lost helper receipt");
    assert.equal(result.success, true);
    assert.match(await readFile(join(root, "memory", "MEMORY.md"), "utf8"), /lost helper receipt/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("anchored memory helper preserves active recovery retention and retires overflow", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-memory-dirfd-retention-"));
  const memoryDir = join(root, "memory");
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir });
  await store.loadFromDisk();
  for (let index = 0; index < 35; index++) {
    const suffix = index.toString(16).padStart(12, "0");
    await writeFile(
      join(memoryDir, `.MEMORY.md.recovery-${Date.now() - index}-00000000-0000-4000-8000-${suffix}`),
      `recovery ${index}\n`,
    );
  }

  try {
    assert.equal((await store.add("memory", "trigger anchored retention")).success, true);
    const names = await readdir(memoryDir);
    assert.equal(names.filter((name) => name.includes(".recovery-")).length, 31);
    assert.equal(names.filter((name) => name.includes(".retired-")).length, 4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("anchored memory verification accepts configured files larger than 16 MiB", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-memory-dirfd-large-file-"));
  const memoryDir = join(root, "memory");
  await mkdir(memoryDir);
  const largeEntry = "x".repeat(16 * 1024 * 1024 + 1024);
  await writeFile(join(memoryDir, "MEMORY.md"), largeEntry);
  const store = new MemoryStore({
    ...memoryConfig({ memoryCharLimit: 20 * 1024 * 1024 }),
    memoryDir,
  });
  await store.loadFromDisk();

  try {
    const result = await store.add("memory", "large files remain supported");
    assert.equal(result.success, true);
    assert.match(await readFile(join(memoryDir, "MEMORY.md"), "utf8"), /large files remain supported/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memory mutations committed before fence closure report disk-truth success", async (t) => {
  for (const action of ["add", "replace", "remove"] as const) {
    await t.test(action, async () => {
      const root = await mkdtemp(join(tmpdir(), `pi-hermes-memory-${action}-postcommit-`));
      const memoryDir = join(root, "memory");
      const store = new MemoryStore({ ...memoryConfig({}), memoryDir });
      await store.loadFromDisk();
      try {
        if (action !== "add") {
          const seeded = await store.add("memory", "original entry");
          assert.equal(seeded.success, true);
        }
        let live = true;
        store.setMutationObserver(async () => {
          live = false;
          return null;
        });
        const fence = { isLive: () => live };
        const result = action === "add"
          ? await store.add("memory", "committed entry", undefined, fence)
          : action === "replace"
            ? await store.replace("memory", "original entry", "replacement entry", fence)
            : await store.remove("memory", "original entry", fence);

        const reloaded = new MemoryStore({ ...memoryConfig({}), memoryDir });
        await reloaded.loadFromDisk();
        assert.equal(result.success, true);
        assert.deepEqual(
          reloaded.getMemoryEntries(),
          action === "add"
            ? ["committed entry"]
            : action === "replace"
              ? ["replacement entry"]
              : [],
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

test("memory post-publish maintenance faults cannot reverse a committed add", async (t) => {
  const maintenanceHelpers = [
    "applyPublishedFileMode",
    "readPublishedFileState",
    "verifyPublishedFileState",
    "runPostCommitPrune",
  ] as const;
  for (const helper of maintenanceHelpers) {
    await t.test(helper, async () => {
      const root = await mkdtemp(join(tmpdir(), `pi-hermes-memory-${helper}-fault-`));
      const memoryDir = join(root, "memory");
      const store = new MemoryStore({ ...memoryConfig({}), memoryDir });
      await store.loadFromDisk();
      try {
        assert.equal(typeof (store as any)[helper], "function");
        (store as any)[helper] = async () => {
          throw new Error(`injected ${helper} failure`);
        };
        const result = await store.add("memory", `committed despite ${helper}`);
        const committed = await readFile(join(memoryDir, "MEMORY.md"), "utf8");
        assert.equal(result.success, true);
        assert.match(committed, new RegExp(`committed despite ${helper}`));
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

test("memory tool discards A after shutdown while B keeps its project runtime", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-session-tool-fence-"));
  const projectA = new MemoryStore({ ...memoryConfig({}), memoryDir: join(root, "project-a") });
  const projectB = new MemoryStore({ ...memoryConfig({}), memoryDir: join(root, "project-b") });
  const globalStore = new MemoryStore({ ...memoryConfig({}), memoryDir: join(root, "global") });
  await Promise.all([projectA.loadFromDisk(), projectB.loadFromDisk(), globalStore.loadFromDisk()]);

  const h = createPiHarness();
  const stores = new Map([["tool-fence-a", projectA], ["tool-fence-b", projectB]]);
  const names = new Map([["tool-fence-a", "project-a"], ["tool-fence-b", "project-b"]]);
  const live = new Map([["tool-fence-a", true], ["tool-fence-b", true]]);
  const sessionId = (ctx: any) => ctx?.sessionManager?.getSessionId?.();
  registerMemoryTool(
    h.pi,
    globalStore,
    (ctx?: any) => stores.get(sessionId(ctx)) ?? null,
    null,
    (ctx?: any) => names.get(sessionId(ctx)) ?? null,
    (ctx?: any) => ({ sessionKey: sessionId(ctx), generation: 1, token: ctx }),
    (lease: any) => live.get(lease.sessionKey) === true,
  );

  let aPublications = 0;
  projectA.setMutationObserver(async () => {
    aPublications += 1;
    return null;
  });
  const a = context("tool-fence-a", join(root, "workspace-a"));
  const b = context("tool-fence-b", join(root, "workspace-b"));
  const tool = h.tools.get("memory_add");
  const blocker = await acquireMarkdownMutationLock(await projectA.getStorageIdentity("memory"));
  try {
    const pendingA = tool.execute(
      "late-a",
      { target: "project", content: "must be discarded" },
      undefined,
      undefined,
      a,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    live.set("tool-fence-a", false);
    blocker.release();

    const resultA = await pendingA;
    assert.equal(resultA.details.success, false);
    assert.deepEqual(projectA.getMemoryEntries(), []);
    assert.equal(aPublications, 0);

    const resultB = await tool.execute(
      "live-b",
      { target: "project", content: "B remains searchable" },
      undefined,
      undefined,
      b,
    );
    assert.equal(resultB.details.success, true);
    assert.deepEqual(projectB.getMemoryEntries(), ["B remains searchable"]);
  } finally {
    live.set("tool-fence-a", false);
    try { blocker.release(); } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test("old memory tool lease cannot borrow a same-key rebound generation", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-same-key-memory-fence-"));
  const oldStore = new MemoryStore({ ...memoryConfig({}), memoryDir: join(root, "old-project") });
  const newStore = new MemoryStore({ ...memoryConfig({}), memoryDir: join(root, "new-project") });
  const globalStore = new MemoryStore({ ...memoryConfig({}), memoryDir: join(root, "global") });
  await Promise.all([oldStore.loadFromDisk(), newStore.loadFromDisk(), globalStore.loadFromDisk()]);
  let starts = 0;
  const registry = new projectContextModule.SessionProjectRegistry<MemoryStore>(async (ctx) => ({
    projectRoot: ctx.cwd,
    projectName: starts++ === 0 ? "old-project" : "new-project",
    projectMemoryDir: ctx.cwd,
    store: starts === 1 ? oldStore : newStore,
  }));
  const oldCtx = context("same-key-memory", join(root, "workspace"));
  const reboundCtx = context("same-key-memory", join(root, "workspace"));
  reboundCtx.sessionManager = oldCtx.sessionManager;
  await registry.start(oldCtx);

  const h = createPiHarness();
  registerMemoryTool(
    h.pi,
    globalStore,
    (ctx?: any) => ctx ? registry.current(ctx)?.store ?? null : null,
    null,
    (ctx?: any) => ctx ? registry.current(ctx)?.projectName ?? null : null,
    (ctx?: any) => ctx ? registry.current(ctx) : null,
    (lease: any) => registry.isLive(lease),
  );
  const tool = h.tools.get("memory_add");
  const blocker = await acquireMarkdownMutationLock(await oldStore.getStorageIdentity("memory"));
  try {
    const staleWrite = tool.execute(
      "old-generation",
      { target: "project", content: "old generation must not write" },
      undefined,
      undefined,
      oldCtx,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    registry.shutdown(oldCtx);
    await registry.start(reboundCtx);
    blocker.release();

    const staleResult = await staleWrite;
    assert.equal(staleResult.details.success, false);
    assert.deepEqual(oldStore.getMemoryEntries(), []);

    const liveResult = await tool.execute(
      "new-generation",
      { target: "project", content: "new generation remains live" },
      undefined,
      undefined,
      reboundCtx,
    );
    assert.equal(liveResult.details.success, true);
    assert.deepEqual(newStore.getMemoryEntries(), ["new generation remains live"]);
  } finally {
    try { blocker.release(); } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test("skill create waiting on its file lock cannot commit after its fence closes", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-lock-fence-"));
  const projectSkillsDir = join(root, "project-skills");
  const store = new SkillStore({
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir,
    projectName: "project-a",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  await store.ensureDiscoveredRoots();
  const filePath = join(projectSkillsDir, "held-skill", "SKILL.md");
  let releaseLock!: () => void;
  let reportLockEntered!: () => void;
  const lockGate = new Promise<void>((resolve) => { releaseLock = resolve; });
  const lockEntered = new Promise<void>((resolve) => { reportLockEntered = resolve; });
  (store as any).withAnchoredMutationLock = async (
    _handle: unknown,
    _name: string,
    _fence: unknown,
    operation: () => Promise<unknown>,
  ) => {
    reportLockEntered();
    await lockGate;
    return operation();
  };
  let live = true;
  try {
    const pending = store.create(
      "held-skill",
      "A held skill",
      "## Procedure\n1. Do the work.",
      "project",
      { isLive: () => live } as any,
    );
    await lockEntered;
    live = false;
    releaseLock();

    const result = await pending;
    assert.equal(result.success, false);
    await assert.rejects(readFile(filePath, "utf8"));
  } finally {
    live = false;
    releaseLock();
    await rm(root, { recursive: true, force: true });
  }
});

test("memory-skills move and delete callbacks cannot commit after their captured lease closes", async (t) => {
  for (const action of ["move", "delete"] as const) {
    await t.test(action, async () => {
      let live = true;
      let committed = false;
      let releaseCommit!: () => void;
      let reportCommitBoundary!: () => void;
      const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve; });
      const atCommitBoundary = new Promise<void>((resolve) => { reportCommitBoundary = resolve; });
      const skill = {
        skillId: "project:project-a:fenced-skill",
        scope: "project",
        fileName: "SKILL.md",
        path: "/project/skills/fenced-skill/SKILL.md",
        projectName: "project-a",
        name: "fenced-skill",
        displayName: "Fenced Skill",
        description: "A skill used to exercise the command lease fence.",
        created: "2026-08-25",
        updated: "2026-08-25",
      };
      const store = {
        getProjectName: () => "project-a",
        loadIndex: async () => [skill],
        move: async (_skillId: string, targetScope: string, fence?: { isLive?: () => boolean }) => {
          reportCommitBoundary();
          await commitGate;
          if (!fence?.isLive || fence.isLive()) committed = true;
          return committed
            ? { success: true, skillId: `global:fenced-skill`, scope: targetScope }
            : { success: false, error: "Session context is no longer live." };
        },
        delete: async (_skillId: string, fence?: { isLive?: () => boolean }) => {
          reportCommitBoundary();
          await commitGate;
          if (!fence?.isLive || fence.isLive()) committed = true;
          return committed
            ? { success: true, skillId: skill.skillId, scope: skill.scope }
            : { success: false, error: "Session context is no longer live." };
        },
      };
      const lease = { sessionKey: `skills-command-${action}`, generation: 1, token: {} };
      const h = createPiHarness();
      registerSkillsCommand(
        h.pi,
        () => store as any,
        () => lease,
        () => live,
      );
      let modal: any;
      const ctx = context(lease.sessionKey, "/workspace");
      ctx.mode = "tui";
      ctx.ui = {
        notify() {},
        async custom(factory: any) {
          modal = factory({ requestRender() {} }, {}, {}, () => {});
        },
      };
      await h.commands.get("memory-skills").handler("", ctx);

      const pending = action === "move"
        ? modal.callbacks.moveSelected("global", [skill.skillId])
        : modal.callbacks.deleteSelected([skill.skillId]);
      await atCommitBoundary;
      live = false;
      releaseCommit();
      const result = await pending;

      assert.equal(committed, false);
      assert.deepEqual(result.retainSelectedSkillIds, [skill.skillId]);
      assert.match(result.summaryLines.join("\n"), /no longer live|cancel/i);
    });
  }
});

test("memory-skills non-TUI output stays session-targeted and is discarded after lease closure", async () => {
  let live = true;
  let releaseLoad!: () => void;
  let reportLoad!: () => void;
  const loadGate = new Promise<void>((resolve) => { releaseLoad = resolve; });
  const loadStarted = new Promise<void>((resolve) => { reportLoad = resolve; });
  const store = {
    getProjectName: () => "project-a",
    loadIndex: async () => {
      reportLoad();
      await loadGate;
      return [];
    },
  };
  const lease = { sessionKey: "skills-output-fence", generation: 1, token: {} };
  const h = createPiHarness();
  registerSkillsCommand(h.pi, () => store as any, () => lease, () => live);
  const notices: string[] = [];
  const ctx = context(lease.sessionKey, "/workspace");
  ctx.mode = "json";
  ctx.ui = { notify(message: string) { notices.push(message); } };

  const pending = h.commands.get("memory-skills").handler("", ctx);
  await loadStarted;
  live = false;
  releaseLoad();
  await pending;

  assert.deepEqual(h.sentMessages, []);
  assert.equal(notices.some((message) => /no longer live|cancel/i.test(message)), true);
  assert.equal(notices.some((message) => /Managed skills/i.test(message)), false);
});

test("memory-skills does not reload or notify fallback after a stale TUI rejection", async () => {
  let live = true;
  let loads = 0;
  const store = {
    getProjectName: () => "project-a",
    loadIndex: async () => {
      loads += 1;
      return [];
    },
  };
  const lease = { sessionKey: "skills-tui-fallback-fence", generation: 1, token: {} };
  const h = createPiHarness();
  registerSkillsCommand(h.pi, () => store as any, () => lease, () => live);
  const notices: string[] = [];
  const ctx = context(lease.sessionKey, "/workspace");
  ctx.mode = "tui";
  ctx.ui = {
    notify(message: string) { notices.push(message); },
    async custom() {
      live = false;
      throw new Error("extension ctx is stale");
    },
  };

  await h.commands.get("memory-skills").handler("", ctx);

  assert.equal(loads, 1);
  assert.deepEqual(notices, []);
});

test("independent skill stores serialize through the pinned coordinator descriptor", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-dirfd-lock-"));
  const options = {
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: join(root, "project-skills"),
    projectName: "project-a",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  };
  const first = new SkillStore(options);
  const second = new SkillStore(options);
  await Promise.all([first.ensureDiscoveredRoots(), second.ensureDiscoveredRoots()]);
  let releaseFirst!: () => void;
  let reportFirstCommit!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const firstAtCommit = new Promise<void>((resolve) => { reportFirstCommit = resolve; });
  (first as any).beforePathMutation = async (kind: string) => {
    if (kind === "create-publish") {
      reportFirstCommit();
      await firstGate;
    }
  };
  let secondSettled = false;
  try {
    const firstCreate = first.create(
      "first-locked-skill",
      "First locked skill",
      "## Procedure\n1. Hold the descriptor lock.",
      "project",
    );
    await firstAtCommit;
    const secondCreate = second.create(
      "second-locked-skill",
      "Second locked skill",
      "## Procedure\n1. Wait for the descriptor lock.",
      "project",
    ).finally(() => { secondSettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(secondSettled, false);
    releaseFirst();
    const [firstResult, secondResult] = await Promise.all([firstCreate, secondCreate]);
    assert.equal(firstResult.success, true);
    assert.equal(secondResult.success, true);
  } finally {
    releaseFirst();
    await rm(root, { recursive: true, force: true });
  }
});

test("old skill tool lease cannot write or report success after same-key rebound", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-same-key-skill-fence-"));
  const projectSkillsDir = join(root, "project-skills");
  const skillOptions = {
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir,
    projectName: "shared-project",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  };
  const oldSkills = new SkillStore(skillOptions);
  const newSkills = new SkillStore(skillOptions);
  await Promise.all([oldSkills.ensureDiscoveredRoots(), newSkills.ensureDiscoveredRoots()]);

  let releaseOld!: () => void;
  let signalOldStarted!: () => void;
  const oldPaused = new Promise<void>((resolve) => { releaseOld = resolve; });
  const oldStarted = new Promise<void>((resolve) => { signalOldStarted = resolve; });
  const oldCreate = oldSkills.create.bind(oldSkills);
  (oldSkills as any).create = async (...args: any[]) => {
    signalOldStarted();
    await oldPaused;
    return oldCreate(...args);
  };

  let starts = 0;
  const registry = new projectContextModule.SessionProjectRegistry<MemoryStore, SkillStore>(async (ctx) => ({
    projectRoot: ctx.cwd,
    projectName: "shared-project",
    projectMemoryDir: ctx.cwd,
    store: null,
    skills: starts++ === 0 ? oldSkills : newSkills,
  }));
  const oldCtx = context("same-key-skill", join(root, "workspace"));
  const reboundCtx = context("same-key-skill", join(root, "workspace"));
  reboundCtx.sessionManager = oldCtx.sessionManager;
  await registry.start(oldCtx);
  const h = createPiHarness();
  registerSkillTool(
    h.pi,
    (ctx?: any) => ctx ? registry.current(ctx)?.skills ?? null : null,
    (ctx?: any) => ctx ? registry.current(ctx) : null,
    (lease: any) => registry.isLive(lease),
  );
  const tool = h.tools.get("skill_manage");
  try {
    const staleCreate = tool.execute(
      "old-skill-generation",
      {
        action: "create",
        name: "rebound-skill",
        description: "Must belong only to the live generation",
        scope: "project",
        content: "## Procedure\n1. Use the live generation.",
      },
      undefined,
      undefined,
      oldCtx,
    );
    await oldStarted;
    registry.shutdown(oldCtx);
    await registry.start(reboundCtx);
    releaseOld();

    const staleResult = await staleCreate;
    assert.equal(staleResult.details.success, false);
    await assert.rejects(readFile(join(projectSkillsDir, "rebound-skill", "SKILL.md"), "utf8"));

    const liveResult = await tool.execute(
      "new-skill-generation",
      {
        action: "create",
        name: "rebound-skill",
        description: "Must belong only to the live generation",
        scope: "project",
        content: "## Procedure\n1. Use the live generation.",
      },
      undefined,
      undefined,
      reboundCtx,
    );
    assert.equal(liveResult.details.success, true);
    assert.match(await readFile(join(projectSkillsDir, "rebound-skill", "SKILL.md"), "utf8"), /live generation/);
  } finally {
    releaseOld?.();
    await rm(root, { recursive: true, force: true });
  }
});

test("closed skill fence blocks patch edit delete and move commits", async (t) => {
  for (const action of ["patch", "edit", "delete", "move"] as const) {
    await t.test(action, async () => {
      const root = await mkdtemp(join(tmpdir(), `pi-hermes-skill-${action}-fence-`));
      const projectSkillsDir = join(root, "project-skills");
      const globalSkillsDir = join(root, "global-skills");
      const store = new SkillStore({
        globalSkillsDir,
        piGlobalSkillsDir: join(root, "pi-global-skills"),
        projectSkillsDir,
        projectName: "project-a",
        legacySkillsDir: join(root, "legacy-skills"),
        migrationSentinelPath: join(root, ".migration"),
      });
      await store.ensureDiscoveredRoots();
      try {
        const created = await store.create(
          "fenced-skill",
          "Original description",
          "## Procedure\n1. Original step.",
          "project",
        );
        assert.equal(created.success, true);
        const skillId = created.skillId!;
        const filePath = created.path!;
        const before = await readFile(filePath, "utf8");
        const closedFence = { isLive: () => false } as any;
        const result = action === "patch"
          ? await store.patch(skillId, "Procedure", "1. Stale patch.", closedFence)
          : action === "edit"
            ? await store.edit(skillId, "Stale description", "## Procedure\n1. Stale edit.", closedFence)
            : action === "delete"
              ? await store.delete(skillId, closedFence)
              : await store.move(skillId, "global", closedFence);

        assert.equal(result.success, false);
        assert.equal(await readFile(filePath, "utf8"), before);
        if (action === "move") {
          await assert.rejects(readFile(join(globalSkillsDir, "fenced-skill", "SKILL.md"), "utf8"));
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

test("skill mutations committed before fence closure report disk-truth success", async (t) => {
  for (const action of ["create", "patch", "edit", "delete", "move"] as const) {
    await t.test(action, async () => {
      const root = await mkdtemp(join(tmpdir(), `pi-hermes-skill-${action}-postcommit-`));
      const projectSkillsDir = join(root, "project-skills");
      const globalSkillsDir = join(root, "global-skills");
      const store = new SkillStore({
        globalSkillsDir,
        piGlobalSkillsDir: join(root, "pi-global-skills"),
        projectSkillsDir,
        projectName: "project-a",
        legacySkillsDir: join(root, "legacy-skills"),
        migrationSentinelPath: join(root, ".migration"),
      });
      await store.ensureDiscoveredRoots();
      let live = true;
      try {
        let skillId = "";
        let sourcePath = join(projectSkillsDir, "postcommit-skill", "SKILL.md");
        if (action !== "create") {
          const seeded = await store.create(
            "postcommit-skill",
            "Original description",
            "## Procedure\n1. Original step.",
            "project",
          );
          assert.equal(seeded.success, true);
          skillId = seeded.skillId!;
          sourcePath = seeded.path!;
        }

        if (action === "create" || action === "patch" || action === "edit") {
          const atomicWrite = (store as any).atomicWrite.bind(store);
          (store as any).atomicWrite = async (...args: any[]) => {
            await atomicWrite(...args);
            live = false;
          };
        } else if (action === "delete") {
          const deleteUnlocked = (store as any).deleteUnlocked.bind(store);
          (store as any).deleteUnlocked = async (...args: any[]) => {
            const result = await deleteUnlocked(...args);
            live = false;
            return result;
          };
        } else {
          const moveUnlocked = (store as any).moveUnlocked.bind(store);
          (store as any).moveUnlocked = async (...args: any[]) => {
            const result = await moveUnlocked(...args);
            live = false;
            return result;
          };
        }

        const fence = { isLive: () => live };
        const result = action === "create"
          ? await store.create(
              "postcommit-skill",
              "Created description",
              "## Procedure\n1. Created step.",
              "project",
              fence,
            )
          : action === "patch"
            ? await store.patch(skillId, "Procedure", "1. Patched step.", fence)
            : action === "edit"
              ? await store.edit(skillId, "Edited description", "## Procedure\n1. Edited step.", fence)
              : action === "delete"
                ? await store.delete(skillId, fence)
                : await store.move(skillId, "global", fence);

        assert.equal(result.success, true);
        if (action === "delete" || action === "move") {
          await assert.rejects(readFile(sourcePath, "utf8"));
        }
        const committedPath = action === "move"
          ? join(globalSkillsDir, "postcommit-skill", "SKILL.md")
          : sourcePath;
        if (action !== "delete") {
          const committed = await readFile(committedPath, "utf8");
          if (action === "create") assert.match(committed, /Created step/);
          if (action === "patch") assert.match(committed, /Patched step/);
          if (action === "edit") assert.match(committed, /Edited step/);
          if (action === "move") assert.match(committed, /Original step/);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

test("skill post-publish verification failure cannot reverse a committed create", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-post-rename-mode-"));
  const projectSkillsDir = join(root, "project-skills");
  const store = new SkillStore({
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir,
    projectName: "project-a",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  await store.ensureDiscoveredRoots();
  try {
    assert.equal(typeof (store as any).assertPublishedSnapshot, "function");
    (store as any).assertPublishedSnapshot = async () => {
      throw new Error("injected post-publish verification failure");
    };
    const result = await store.create(
      "post-rename-skill",
      "Committed skill",
      "## Procedure\n1. Remains committed.",
      "project",
    );
    assert.equal(result.success, true);
    assert.match(
      await readFile(join(projectSkillsDir, "post-rename-skill", "SKILL.md"), "utf8"),
      /Remains committed/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill lease-disposal faults cannot reverse committed mutation results", async (t) => {
  for (const action of ["patch", "delete", "move"] as const) {
    await t.test(action, async () => {
      const root = await mkdtemp(join(tmpdir(), `pi-hermes-skill-${action}-lease-disposal-`));
      const globalSkillsDir = join(root, "global-skills");
      const projectSkillsDir = join(root, "project-skills");
      const store = new SkillStore({
        globalSkillsDir,
        piGlobalSkillsDir: join(root, "pi-global-skills"),
        projectSkillsDir,
        projectName: "project-a",
        legacySkillsDir: join(root, "legacy-skills"),
        migrationSentinelPath: join(root, ".migration"),
      });
      await store.ensureDiscoveredRoots();
      try {
        const created = await store.create(
          `dispose-${action}`,
          `Dispose ${action}`,
          "## Procedure\n1. Original step.",
          "project",
        );
        assert.equal(created.success, true);
        const disposePathLease = (store as any).disposePathLease.bind(store);
        (store as any).disposePathLease = async (...args: any[]) => {
          await disposePathLease(...args);
          throw new Error("injected lease disposal failure");
        };

        const result = action === "patch"
          ? await store.patch(created.skillId!, "Procedure", "1. Committed patch.")
          : action === "delete"
            ? await store.delete(created.skillId!)
            : await store.move(created.skillId!, "global");

        assert.equal(result.success, true);
        if (action === "patch") {
          assert.match(await readFile(created.path!, "utf8"), /Committed patch/);
        } else {
          await assert.rejects(readFile(created.path!, "utf8"));
        }
        if (action === "move") {
          assert.match(await readFile(join(globalSkillsDir, "dispose-move", "SKILL.md"), "utf8"), /Original step/);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

test("skill patch refuses to overwrite an external edit made after its read", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-patch-cas-"));
  const store = new SkillStore({
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: join(root, "project-skills"),
    projectName: "project-a",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  await store.ensureDiscoveredRoots();
  try {
    const created = await store.create(
      "cas-patch",
      "Patch CAS",
      "## Procedure\n1. Original step.",
      "project",
    );
    assert.equal(created.success, true);
    const external = "---\nname: cas-patch\ndescription: External edit\nversion: 99\n---\n\n## Procedure\n1. External step.\n";
    let injected = false;
    (store as any).beforePathMutation = async (kind: string) => {
      if (!injected && kind === "replace-source") {
        injected = true;
        await writeFile(created.path!, external);
      }
    };

    const result = await store.patch(created.skillId!, "Procedure", "1. Local patch.");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /changed|conflict/i);
    assert.equal(await readFile(created.path!, "utf8"), external);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill edit refuses to overwrite an external edit at its replace commit point", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-edit-cas-"));
  const store = new SkillStore({
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: join(root, "project-skills"),
    projectName: "project-a",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  await store.ensureDiscoveredRoots();
  try {
    const created = await store.create(
      "cas-edit",
      "Edit CAS",
      "## Procedure\n1. Original step.",
      "project",
    );
    assert.equal(created.success, true);
    const external = "---\nname: cas-edit\ndescription: External edit\nversion: 99\n---\n\n## Procedure\n1. External step.\n";
    let injected = false;
    (store as any).beforePathMutation = async (kind: string) => {
      if (!injected && kind === "replace-source") {
        injected = true;
        await writeFile(created.path!, external);
      }
    };

    const result = await store.edit(created.skillId!, "Local edit", "## Procedure\n1. Local step.");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /changed|conflict/i);
    assert.equal(await readFile(created.path!, "utf8"), external);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill patch preserves quarantined bytes if its validated parent becomes a symlink", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-patch-symlink-race-"));
  const projectSkillsDir = join(root, "project-skills");
  const outsideDir = join(root, "outside");
  const store = new SkillStore({
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir,
    projectName: "project-a",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  await store.ensureDiscoveredRoots();
  try {
    await mkdir(outsideDir, { recursive: true });
    const created = await store.create(
      "cas-patch-symlink-race",
      "Patch symlink commit safety",
      "## Procedure\n1. Original step.",
      "project",
    );
    assert.equal(created.success, true);
    const sourceDir = join(projectSkillsDir, "cas-patch-symlink-race");
    const displacedSourceDir = join(projectSkillsDir, ".displaced-cas-patch-symlink-race");
    let injected = false;
    (store as any).beforePathMutation = async (kind: string) => {
      if (!injected && kind === "replace-publish") {
        injected = true;
        await rename(sourceDir, displacedSourceDir);
        await symlink(outsideDir, sourceDir);
      }
    };

    const result = await store.patch(created.skillId!, "Procedure", "1. Local patch.");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /changed|conflict|disappeared|safe|symlink/i);
    await assert.rejects(readFile(join(outsideDir, "SKILL.md"), "utf8"));
    const transactions = (await readdir(displacedSourceDir)).filter((name) => name.startsWith(".pi-hermes-transaction-"));
    assert.equal(transactions.length, 1);
    assert.match(transactions[0], /-original$/);
    assert.match(await readFile(join(displacedSourceDir, transactions[0]), "utf8"), /Original step/);
    assert.match(await readFile(join(displacedSourceDir, "SKILL.md"), "utf8"), /Original step/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill patch rollback never displaces a newer target that appears after source quarantine", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-patch-rollback-cas-"));
  const projectSkillsDir = join(root, "project-skills");
  const store = new SkillStore({
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir,
    projectName: "project-a",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  await store.ensureDiscoveredRoots();
  try {
    const created = await store.create(
      "cas-patch-rollback",
      "Patch rollback CAS",
      "## Procedure\n1. Original step.",
      "project",
    );
    assert.equal(created.success, true);
    const newer = "---\nname: cas-patch-rollback\ndescription: Newer target\n---\n\n## Procedure\n1. Newer step.\n";
    let injected = false;
    (store as any).beforePathMutation = async (kind: string) => {
      if (!injected && kind === "replace-publish") {
        injected = true;
        await writeFile(created.path!, newer);
      }
    };

    const result = await store.patch(created.skillId!, "Procedure", "1. Local patch.");

    assert.equal(result.success, false);
    assert.match(result.error ?? "", /restoration|recovery|conflict/i);
    assert.equal(await readFile(created.path!, "utf8"), newer);
    const recovery = (await readdir(join(projectSkillsDir, "cas-patch-rollback")))
      .filter((name) => name.startsWith(".pi-hermes-transaction-") && name.endsWith("-original"));
    assert.equal(recovery.length, 1);
    assert.match(await readFile(join(projectSkillsDir, "cas-patch-rollback", recovery[0]), "utf8"), /Original step/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill delete refuses to unlink an external edit made after its read", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-delete-cas-"));
  const store = new SkillStore({
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: join(root, "project-skills"),
    projectName: "project-a",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  await store.ensureDiscoveredRoots();
  try {
    const created = await store.create(
      "cas-delete",
      "Delete CAS",
      "## Procedure\n1. Original step.",
      "project",
    );
    assert.equal(created.success, true);
    const external = "---\nname: cas-delete\ndescription: External edit\nversion: 99\n---\n\n## Procedure\n1. External step.\n";
    let injected = false;
    (store as any).beforePathMutation = async (kind: string) => {
      if (!injected && kind === "delete-source") {
        injected = true;
        await writeFile(created.path!, external);
      }
    };

    const result = await store.delete(created.skillId!);
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /changed|conflict/i);
    assert.equal(await readFile(created.path!, "utf8"), external);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill move preserves an externally edited source", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-move-source-cas-"));
  const globalSkillsDir = join(root, "global-skills");
  const store = new SkillStore({
    globalSkillsDir,
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: join(root, "project-skills"),
    projectName: "project-a",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  await store.ensureDiscoveredRoots();
  try {
    const created = await store.create(
      "cas-move-source",
      "Move source CAS",
      "## Procedure\n1. Original step.",
      "project",
    );
    assert.equal(created.success, true);
    const external = "---\nname: cas-move-source\ndescription: External edit\nversion: 99\n---\n\n## Procedure\n1. External step.\n";
    let injected = false;
    (store as any).beforePathMutation = async (kind: string) => {
      if (!injected && kind === "move-source") {
        injected = true;
        await writeFile(created.path!, external);
      }
    };

    const result = await store.move(created.skillId!, "global");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /changed|conflict/i);
    assert.equal(await readFile(created.path!, "utf8"), external);
    await assert.rejects(readFile(join(globalSkillsDir, "cas-move-source", "SKILL.md"), "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill move never overwrites a destination created and changed after its decision", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-move-destination-cas-"));
  const globalSkillsDir = join(root, "global-skills");
  const store = new SkillStore({
    globalSkillsDir,
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: join(root, "project-skills"),
    projectName: "project-a",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  await store.ensureDiscoveredRoots();
  try {
    const created = await store.create(
      "cas-move-destination",
      "Move destination CAS",
      "## Procedure\n1. Original step.",
      "project",
    );
    assert.equal(created.success, true);
    const destination = join(globalSkillsDir, "cas-move-destination", "SKILL.md");
    const external = "---\nname: cas-move-destination\ndescription: Newer destination\nversion: 100\n---\n\n## Procedure\n1. Newer destination step.\n";
    let injected = false;
    (store as any).beforePathMutation = async (kind: string) => {
      if (!injected && kind === "move-publish") {
        injected = true;
        await mkdir(join(globalSkillsDir, "cas-move-destination"), { recursive: true });
        await writeFile(destination, "destination created during move\n");
        await writeFile(destination, external);
      }
    };

    const sourceBefore = await readFile(created.path!, "utf8");
    const result = await store.move(created.skillId!, "global");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /changed|conflict|exists|appeared/i);
    assert.equal(await readFile(created.path!, "utf8"), sourceBefore);
    assert.equal(await readFile(destination, "utf8"), external);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill move refuses a destination directory redirected outside its scope", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-move-symlink-"));
  const globalSkillsDir = join(root, "global-skills");
  const outsideDir = join(root, "outside");
  const store = new SkillStore({
    globalSkillsDir,
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: join(root, "project-skills"),
    projectName: "project-a",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  await store.ensureDiscoveredRoots();
  try {
    await mkdir(outsideDir, { recursive: true });
    const created = await store.create(
      "cas-move-symlink",
      "Move symlink safety",
      "## Procedure\n1. Original step.",
      "project",
    );
    assert.equal(created.success, true);
    const findSimilar = (store as any).findSimilarGlobalSkillIds.bind(store);
    let injected = false;
    (store as any).findSimilarGlobalSkillIds = async (...args: any[]) => {
      const result = await findSimilar(...args);
      if (!injected) {
        injected = true;
        await symlink(outsideDir, join(globalSkillsDir, "cas-move-symlink"));
      }
      return result;
    };

    const sourceBefore = await readFile(created.path!, "utf8");
    const result = await store.move(created.skillId!, "global");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /outside|safely resolved|symlink/i);
    assert.equal(await readFile(created.path!, "utf8"), sourceBefore);
    await assert.rejects(readFile(join(outsideDir, "SKILL.md"), "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill move rolls back if the validated destination parent becomes a symlink at commit", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-move-symlink-race-"));
  const globalSkillsDir = join(root, "global-skills");
  const outsideDir = join(root, "outside");
  const store = new SkillStore({
    globalSkillsDir,
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: join(root, "project-skills"),
    projectName: "project-a",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  await store.ensureDiscoveredRoots();
  try {
    await mkdir(outsideDir, { recursive: true });
    const created = await store.create(
      "cas-move-symlink-race",
      "Move symlink commit safety",
      "## Procedure\n1. Original step.",
      "project",
    );
    assert.equal(created.success, true);
    const destinationDir = join(globalSkillsDir, "cas-move-symlink-race");
    const destination = join(destinationDir, "SKILL.md");
    const displacedDestinationDir = join(globalSkillsDir, ".displaced-cas-move-symlink-race");
    let injected = false;
    (store as any).beforePathMutation = async (kind: string) => {
      if (!injected && kind === "move-publish") {
        injected = true;
        await rename(destinationDir, displacedDestinationDir);
        await symlink(outsideDir, destinationDir);
      }
    };

    const sourceBefore = await readFile(created.path!, "utf8");
    const result = await store.move(created.skillId!, "global");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /outside|scope|symlink|safe/i);
    assert.equal(await readFile(created.path!, "utf8"), sourceBefore);
    await assert.rejects(readFile(join(outsideDir, "SKILL.md"), "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const action of ["patch", "edit", "delete", "move"] as const) {
  for (const swappedAncestor of ["scope-root", "source-parent"] as const) {
    test(`skill ${action} leaves outside bytes and paths untouched when its ${swappedAncestor} is swapped after final validation`, async () => {
      const root = await mkdtemp(join(tmpdir(), `pi-hermes-skill-${action}-${swappedAncestor}-`));
      const globalSkillsDir = join(root, "global-skills");
      const projectSkillsDir = join(root, "project-skills");
      const slug = `guarded-${action}-${swappedAncestor}`;
      const sourceDir = join(projectSkillsDir, slug);
      const outsideDir = join(root, "outside");
      const outsideSkillDir = swappedAncestor === "scope-root" ? join(outsideDir, slug) : outsideDir;
      const outsideSkillPath = join(outsideSkillDir, "SKILL.md");
      const displacedPath = swappedAncestor === "scope-root"
        ? join(root, ".displaced-project-skills")
        : join(projectSkillsDir, `.displaced-${slug}`);
      const replacedPath = swappedAncestor === "scope-root" ? projectSkillsDir : sourceDir;
      const store = new SkillStore({
        globalSkillsDir,
        piGlobalSkillsDir: join(root, "pi-global-skills"),
        projectSkillsDir,
        projectName: "project-a",
        legacySkillsDir: join(root, "legacy-skills"),
        migrationSentinelPath: join(root, ".migration"),
      });
      await store.ensureDiscoveredRoots();
      try {
        await mkdir(outsideSkillDir, { recursive: true });
        const outside = `outside-${action}-${swappedAncestor}\n`;
        await writeFile(outsideSkillPath, outside);
        const outsideEntries = await readdir(outsideSkillDir);
        const outsideStat = await lstat(outsideSkillPath, { bigint: true });
        const created = await store.create(
          slug,
          `Guarded ${action} ancestor mutation`,
          "## Procedure\n1. Original step.",
          "project",
        );
        assert.equal(created.success, true);
        const sourceBefore = await readFile(created.path!, "utf8");
        const mutationKind = action === "patch" || action === "edit"
          ? "replace-source"
          : `${action}-source`;
        let injected = false;
        (store as any).beforePathMutation = async (kind: string) => {
          if (injected || kind !== mutationKind) return;
          injected = true;
          await rename(replacedPath, displacedPath);
          await symlink(swappedAncestor === "scope-root" ? outsideDir : outsideSkillDir, replacedPath);
        };

        const result = action === "patch"
          ? await store.patch(created.skillId!, "Procedure", "1. Local patch.")
          : action === "edit"
            ? await store.edit(created.skillId!, "Local edit", "## Procedure\n1. Local edit.")
            : action === "delete"
              ? await store.delete(created.skillId!)
              : await store.move(created.skillId!, "global");

        assert.equal(injected, true);
        assert.equal(result.success, false);
        assert.match(result.error ?? "", /changed|conflict|safe|ancestor|scope|transaction/i);
        assert.equal((await lstat(replacedPath)).isSymbolicLink(), true);
        assert.equal(await readFile(outsideSkillPath, "utf8"), outside);
        assert.deepEqual(await readdir(outsideSkillDir), outsideEntries);
        const outsideAfter = await lstat(outsideSkillPath, { bigint: true });
        assert.equal(outsideAfter.dev, outsideStat.dev);
        assert.equal(outsideAfter.ino, outsideStat.ino);
        const displacedSource = swappedAncestor === "scope-root"
          ? join(displacedPath, slug, "SKILL.md")
          : join(displacedPath, "SKILL.md");
        assert.equal(await readFile(displacedSource, "utf8"), sourceBefore);
        if (action === "move") {
          const destinationAfter = await readFile(join(globalSkillsDir, slug, "SKILL.md"), "utf8")
            .then((value) => value, () => null);
          assert.equal(destinationAfter, null, "failed move must roll back its published destination");
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
}

for (const swappedAncestor of ["scope-root", "source-parent"] as const) {
  test(`skill create leaves outside bytes and paths untouched when its ${swappedAncestor} is swapped at commit`, async () => {
    const root = await mkdtemp(join(tmpdir(), `pi-hermes-skill-create-${swappedAncestor}-`));
    const projectSkillsDir = join(root, "project-skills");
    const slug = `guarded-create-${swappedAncestor}`;
    const sourceDir = join(projectSkillsDir, slug);
    const outsideDir = join(root, "outside");
    const outsideSkillDir = swappedAncestor === "scope-root" ? join(outsideDir, slug) : outsideDir;
    const outsideSkillPath = join(outsideSkillDir, "SKILL.md");
    const replacedPath = swappedAncestor === "scope-root" ? projectSkillsDir : sourceDir;
    const displacedPath = swappedAncestor === "scope-root"
      ? join(root, ".displaced-project-skills")
      : join(projectSkillsDir, `.displaced-${slug}`);
    const store = new SkillStore({
      globalSkillsDir: join(root, "global-skills"),
      piGlobalSkillsDir: join(root, "pi-global-skills"),
      projectSkillsDir,
      projectName: "project-a",
      legacySkillsDir: join(root, "legacy-skills"),
      migrationSentinelPath: join(root, ".migration"),
    });
    await store.ensureDiscoveredRoots();
    try {
      await mkdir(outsideSkillDir, { recursive: true });
      const outside = `outside-create-${swappedAncestor}\n`;
      await writeFile(outsideSkillPath, outside);
      const outsideEntries = await readdir(outsideSkillDir);
      const outsideStat = await lstat(outsideSkillPath, { bigint: true });
      const mutationKind = swappedAncestor === "scope-root" ? "create-parent" : "create-publish";
      let injected = false;
      (store as any).beforePathMutation = async (kind: string) => {
        if (injected || kind !== mutationKind) return;
        injected = true;
        await rename(replacedPath, displacedPath);
        await symlink(swappedAncestor === "scope-root" ? outsideDir : outsideSkillDir, replacedPath);
      };

      const result = await store.create(
        slug,
        "Guarded create ancestor mutation",
        "## Procedure\n1. Local create.",
        "project",
      );

      assert.equal(injected, true);
      assert.equal(result.success, false);
      assert.match(result.error ?? "", /changed|conflict|safe|ancestor|root/i);
      assert.equal((await lstat(replacedPath)).isSymbolicLink(), true);
      assert.equal(await readFile(outsideSkillPath, "utf8"), outside);
      assert.deepEqual(await readdir(outsideSkillDir), outsideEntries);
      const outsideAfter = await lstat(outsideSkillPath, { bigint: true });
      assert.equal(outsideAfter.dev, outsideStat.dev);
      assert.equal(outsideAfter.ino, outsideStat.ino);
      if (swappedAncestor === "scope-root") {
        await assert.rejects(readFile(join(displacedPath, slug, "SKILL.md"), "utf8"));
      } else {
        await assert.rejects(readFile(join(displacedPath, "SKILL.md"), "utf8"));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("skill mutation rejects an ordinary scope-root replacement captured before its per-operation lease", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-prelease-root-swap-"));
  const projectSkillsDir = join(root, "project-skills");
  const displacedRoot = join(root, ".displaced-project-skills");
  const slug = "prelease-root-swap";
  const store = new SkillStore({
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir,
    projectName: "project-a",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  await store.ensureDiscoveredRoots();
  try {
    const created = await store.create(
      slug,
      "Pre-lease root identity",
      "## Procedure\n1. Original step.",
      "project",
    );
    assert.equal(created.success, true);
    const original = await readFile(created.path!, "utf8");
    await rename(projectSkillsDir, displacedRoot);
    const replacementSkill = join(projectSkillsDir, slug, "SKILL.md");
    await mkdir(join(projectSkillsDir, slug), { recursive: true });
    const replacement = "---\nname: prelease-root-swap\ndescription: Outside replacement\n---\n\n## Procedure\n1. Outside step.\n";
    await writeFile(replacementSkill, replacement);

    const result = await store.patch(created.skillId!, "Procedure", "1. Local patch.");

    assert.equal(result.success, false);
    assert.match(result.error ?? "", /root|trusted|changed|conflict/i);
    assert.equal(await readFile(replacementSkill, "utf8"), replacement);
    assert.equal(await readFile(join(displacedRoot, slug, "SKILL.md"), "utf8"), original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill scope-root initialization rejects a symlink instead of adopting its target", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-root-bootstrap-"));
  const outsideDir = join(root, "outside");
  const globalSkillsDir = join(root, "global-skills");
  await mkdir(outsideDir);
  await writeFile(join(outsideDir, "outside.txt"), "outside\n");
  await symlink(outsideDir, globalSkillsDir);
  const store = new SkillStore({
    globalSkillsDir,
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: null,
    projectName: null,
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  try {
    await assert.rejects(store.ensureDiscoveredRoots(), /unsafe|symlink|ancestor/i);
    assert.equal((await lstat(globalSkillsDir)).isSymbolicLink(), true);
    assert.equal(await readFile(join(outsideDir, "outside.txt"), "utf8"), "outside\n");
    assert.deepEqual(await readdir(outsideDir), ["outside.txt"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill scope-root initialization rejects an untrusted symlink anywhere in its ancestor chain", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-ancestor-bootstrap-"));
  const outsideDir = join(root, "outside-parent");
  const linkedParent = join(root, "linked-parent");
  await mkdir(outsideDir);
  await writeFile(join(outsideDir, "outside.txt"), "outside\n");
  await symlink(outsideDir, linkedParent);
  const store = new SkillStore({
    globalSkillsDir: join(linkedParent, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: null,
    projectName: null,
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  try {
    await assert.rejects(store.ensureDiscoveredRoots(), /untrusted|symlink|ancestor|anchored/i);
    assert.equal((await lstat(linkedParent)).isSymbolicLink(), true);
    assert.equal(await readFile(join(outsideDir, "outside.txt"), "utf8"), "outside\n");
    assert.deepEqual(await readdir(outsideDir), ["outside.txt"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill scope-root initialization never adopts a replacement after anchored bootstrap", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-bootstrap-root-swap-"));
  const globalSkillsDir = join(root, "global-skills");
  const displacedRoot = join(root, ".displaced-global-skills");
  const outsideDir = join(root, "outside");
  await mkdir(outsideDir);
  await writeFile(join(outsideDir, "outside.txt"), "outside\n");
  const store = new SkillStore({
    globalSkillsDir,
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: null,
    projectName: null,
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  const runHelper = (store as any).runDirfdHelper.bind(store);
  let injected = false;
  (store as any).runDirfdHelper = async (operation: string, ...args: any[]) => {
    const output = await runHelper(operation, ...args);
    if (!injected && operation === "bootstrap") {
      injected = true;
      await rename(globalSkillsDir, displacedRoot);
      await symlink(outsideDir, globalSkillsDir);
    }
    return output;
  };
  try {
    await assert.rejects(store.ensureDiscoveredRoots(), /changed|unsafe|ancestor|root/i);
    assert.equal(injected, true);
    assert.equal((await lstat(globalSkillsDir)).isSymbolicLink(), true);
    assert.deepEqual(await readdir(outsideDir), ["outside.txt"]);
    assert.equal(await readFile(join(outsideDir, "outside.txt"), "utf8"), "outside\n");
    assert.deepEqual(await readdir(displacedRoot), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill mutation rejects replacement of its anchored cooperative lock runtime", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-lock-root-swap-"));
  const projectSkillsDir = join(root, "project-skills");
  const store = new SkillStore({
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir,
    projectName: "project-a",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  await store.ensureDiscoveredRoots();
  const lockIdentity = (store as any).mutationLockPath(projectSkillsDir) as string;
  const runtimePath = dirname(dirname(lockIdentity));
  const displacedRuntime = `${runtimePath}.displaced`;
  const outsideDir = join(root, "outside-lock-root");
  await mkdir(outsideDir);
  await writeFile(join(outsideDir, "outside.txt"), "outside\n");
  await rename(runtimePath, displacedRuntime);
  await symlink(outsideDir, runtimePath);
  try {
    const result = await store.create(
      "lock-root-swap",
      "Lock root swap",
      "## Procedure\n1. Do not publish through a replaced lock runtime.",
      "project",
    );
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /lock root|changed|trusted|conflict|unsafe|ancestor/i);
    assert.equal((await lstat(runtimePath)).isSymbolicLink(), true);
    assert.deepEqual(await readdir(outsideDir), ["outside.txt"]);
    await assert.rejects(readFile(join(projectSkillsDir, "lock-root-swap", "SKILL.md"), "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill helper receipt loss is reconciled from pinned directory state", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-helper-receipt-"));
  const globalSkillsDir = join(root, "global-skills");
  const projectSkillsDir = join(root, "project-skills");
  const store = new SkillStore({
    globalSkillsDir,
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir,
    projectName: "project-a",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  await store.ensureDiscoveredRoots();
  const runHelper = (store as any).runDirfdHelper.bind(store);
  let failAfter: string | null = null;
  (store as any).runDirfdHelper = async (operation: string, ...args: any[]) => {
    const result = await runHelper(operation, ...args);
    if (failAfter === operation) {
      failAfter = null;
      throw new Error(`injected lost ${operation} receipt`);
    }
    return result;
  };
  try {
    failAfter = "write";
    const stagedCreate = await store.create(
      "receipt-stage",
      "Stage receipt recovery",
      "## Procedure\n1. Stage survives.",
      "project",
    );
    assert.equal(stagedCreate.success, true);

    failAfter = "link_checked";
    const publishCreate = await store.create(
      "receipt-publish",
      "Publish receipt recovery",
      "## Procedure\n1. Publish survives.",
      "project",
    );
    assert.equal(publishCreate.success, true);

    const patchBase = await store.create(
      "receipt-patch",
      "Patch receipt recovery",
      "## Procedure\n1. Original.",
      "project",
    );
    failAfter = "link_checked";
    const patched = await store.patch(patchBase.skillId!, "Procedure", "1. Patched.");
    assert.equal(patched.success, true);
    assert.match(await readFile(patchBase.path!, "utf8"), /Patched/);

    const deleteBase = await store.create(
      "receipt-delete",
      "Delete receipt recovery",
      "## Procedure\n1. Delete me.",
      "project",
    );
    failAfter = "rename_checked";
    const deleted = await store.delete(deleteBase.skillId!);
    assert.equal(deleted.success, true);
    await assert.rejects(readFile(deleteBase.path!, "utf8"));

    const moveBase = await store.create(
      "receipt-move",
      "Move receipt recovery",
      "## Procedure\n1. Move me.",
      "project",
    );
    failAfter = "link_checked";
    const moved = await store.move(moveBase.skillId!, "global");
    assert.equal(moved.success, true);
    await assert.rejects(readFile(moveBase.path!, "utf8"));
    assert.match(await readFile(join(globalSkillsDir, "receipt-move", "SKILL.md"), "utf8"), /Move me/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill commit reports a detached scope without mutating its replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-skill-commit-detach-"));
  const projectSkillsDir = join(root, "project-skills");
  const displacedRoot = join(root, ".displaced-project-skills");
  const store = new SkillStore({
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir,
    projectName: "project-a",
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  await store.ensureDiscoveredRoots();
  const runHelper = (store as any).runDirfdHelper.bind(store);
  let injected = false;
  (store as any).runDirfdHelper = async (operation: string, ...args: any[]) => {
    const result = await runHelper(operation, ...args);
    if (!injected && operation === "link_checked") {
      injected = true;
      await rename(projectSkillsDir, displacedRoot);
      await mkdir(projectSkillsDir);
      await writeFile(join(projectSkillsDir, "replacement.txt"), "replacement\n");
    }
    return result;
  };
  try {
    const created = await store.create(
      "detached-create",
      "Detached create",
      "## Procedure\n1. Commit only to the pinned tree.",
      "project",
    );
    assert.equal(created.success, false);
    assert.match(created.error ?? "", /committed|detached|rollback/i);
    assert.deepEqual(await readdir(projectSkillsDir), ["replacement.txt"]);
    assert.equal(await readFile(join(projectSkillsDir, "replacement.txt"), "utf8"), "replacement\n");
    assert.match(await readFile(join(displacedRoot, "detached-create", "SKILL.md"), "utf8"), /pinned tree/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("flat migration preserves a source whose existing normalized target differs", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-flat-migration-cas-"));
  const globalSkillsDir = join(root, "global-skills");
  const store = new SkillStore({
    globalSkillsDir,
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: null,
    projectName: null,
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  });
  await store.ensureDiscoveredRoots();
  const sourcePath = join(globalSkillsDir, "flat-source.md");
  const source = "---\nname: flat-source\ndescription: Source A\n---\n\n## Procedure\n1. Source A.\n";
  const targetPath = join(globalSkillsDir, "flat-source", "SKILL.md");
  const target = "---\nname: flat-source\ndescription: Target B\n---\n\n## Procedure\n1. Target B.\n";
  await writeFile(sourcePath, source);
  await mkdir(join(globalSkillsDir, "flat-source"));
  await writeFile(targetPath, target);
  try {
    const migrated = await store.migrateLegacySkills();
    assert.ok(migrated.warnings.some((warning) => /differs|preserved|retry/i.test(warning)));
    assert.equal(await readFile(sourcePath, "utf8"), source);
    assert.equal(await readFile(targetPath, "utf8"), target);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy migration withholds its sentinel when the source changes during publication", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-legacy-migration-cas-"));
  const legacySkillsDir = join(root, "legacy-skills");
  const sentinelPath = join(root, ".migration");
  const store = new SkillStore({
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: null,
    projectName: null,
    legacySkillsDir,
    migrationSentinelPath: sentinelPath,
  });
  await mkdir(legacySkillsDir);
  const sourcePath = join(legacySkillsDir, "legacy-race.md");
  const sourceA = "---\nname: legacy-race\ndescription: Source A\n---\n\n## Procedure\n1. Source A.\n";
  const sourceB = "---\nname: legacy-race\ndescription: Source B\n---\n\n## Procedure\n1. Source B.\n";
  await writeFile(sourcePath, sourceA);
  let injected = false;
  (store as any).beforePathMutation = async (kind: string) => {
    if (!injected && kind === "create-publish") {
      injected = true;
      await writeFile(sourcePath, sourceB);
    }
  };
  try {
    const migrated = await store.migrateLegacySkills();
    assert.equal(injected, true);
    assert.ok(migrated.warnings.some((warning) => /changed|preserved|retry/i.test(warning)));
    assert.equal(await readFile(sourcePath, "utf8"), sourceB);
    await assert.rejects(readFile(sentinelPath, "utf8"));
    assert.match(
      await readFile(join(root, "global-skills", "legacy-race", "SKILL.md"), "utf8"),
      /Source A/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy migration revalidates its source before accepting an equivalent existing target", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-legacy-existing-target-cas-"));
  const legacySkillsDir = join(root, "legacy-skills");
  const globalSkillsDir = join(root, "global-skills");
  const sentinelPath = join(root, ".migration");
  const store = new SkillStore({
    globalSkillsDir,
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: null,
    projectName: null,
    legacySkillsDir,
    migrationSentinelPath: sentinelPath,
  });
  await mkdir(legacySkillsDir);
  const sourcePath = join(legacySkillsDir, "legacy-existing.md");
  const targetPath = join(globalSkillsDir, "legacy-existing", "SKILL.md");
  const sourceA = "---\nname: legacy-existing\ndescription: Source A\n---\n\n## Procedure\n1. Source A.\n";
  const sourceB = "---\nname: legacy-existing\ndescription: Source B\n---\n\n## Procedure\n1. Source B.\n";
  await writeFile(sourcePath, sourceA);
  try {
    const first = await store.migrateLegacySkills();
    assert.equal(first.migrated, 1);
    const targetA = await readFile(targetPath, "utf8");
    await rm(sentinelPath);

    const captureSnapshot = (store as any).captureSkillFileSnapshot.bind(store);
    let injected = false;
    (store as any).captureSkillFileSnapshot = async (filePath: string) => {
      const captured = await captureSnapshot(filePath);
      if (!injected && filePath === targetPath) {
        injected = true;
        await writeFile(sourcePath, sourceB);
      }
      return captured;
    };

    const retried = await store.migrateLegacySkills();
    assert.equal(injected, true);
    assert.ok(retried.warnings.some((warning) => /changed|preserved|retry/i.test(warning)));
    assert.equal(await readFile(sourcePath, "utf8"), sourceB);
    assert.equal(await readFile(targetPath, "utf8"), targetA);
    await assert.rejects(readFile(sentinelPath, "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy migration withholds its sentinel when the completed scan cannot be revalidated", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-legacy-scan-revalidate-"));
  const legacySkillsDir = join(root, "legacy-skills");
  const sentinelPath = join(root, ".migration");
  const store = new SkillStore({
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: null,
    projectName: null,
    legacySkillsDir,
    migrationSentinelPath: sentinelPath,
  });
  await mkdir(legacySkillsDir);
  let injected = false;
  (store as any).beforePathMutation = async (kind: string) => {
    if (!injected && kind === "migration-sentinel-publish") {
      injected = true;
      await writeFile(
        join(legacySkillsDir, "arrived-late.md"),
        "---\nname: arrived-late\ndescription: Late source\n---\n\n## Procedure\n1. Retry it.\n",
      );
    }
  };
  try {
    const migrated = await store.migrateLegacySkills();
    assert.equal(injected, true);
    assert.ok(migrated.warnings.some((warning) => /changed|sentinel|retry/i.test(warning)));
    await assert.rejects(readFile(sentinelPath, "utf8"));
    assert.match(await readFile(join(legacySkillsDir, "arrived-late.md"), "utf8"), /Late source/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy migration never publishes its sentinel when scan completion aborts", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-legacy-scan-abort-"));
  const sentinelPath = join(root, ".migration");
  const store = new SkillStore({
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: null,
    projectName: null,
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: sentinelPath,
  });
  await mkdir(join(root, "legacy-skills"));
  (store as any).beforePathMutation = async (kind: string) => {
    if (kind === "migration-scan-revalidate") throw new Error("injected scan failure");
  };
  try {
    await assert.rejects(store.migrateLegacySkills(), /injected scan failure/);
    await assert.rejects(readFile(sentinelPath, "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy migration revalidates source bytes immediately before sentinel publication", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-legacy-content-revalidate-"));
  const legacySkillsDir = join(root, "legacy-skills");
  const sentinelPath = join(root, ".migration");
  const sourcePath = join(legacySkillsDir, "content-race.md");
  const sourceA = "---\nname: content-race\ndescription: Source A\n---\n\n## Procedure\n1. Source A.\n";
  const sourceB = "---\nname: content-race\ndescription: Source B\n---\n\n## Procedure\n1. Source B.\n";
  const store = new SkillStore({
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: null,
    projectName: null,
    legacySkillsDir,
    migrationSentinelPath: sentinelPath,
  });
  await mkdir(legacySkillsDir);
  await writeFile(sourcePath, sourceA);
  let injected = false;
  (store as any).beforePathMutation = async (kind: string) => {
    if (!injected && kind === "migration-sentinel-publish") {
      injected = true;
      await writeFile(sourcePath, sourceB);
    }
  };
  try {
    const migrated = await store.migrateLegacySkills();
    assert.equal(injected, true);
    assert.ok(migrated.warnings.some((warning) => /changed|preserved|retry/i.test(warning)));
    assert.equal(await readFile(sourcePath, "utf8"), sourceB);
    await assert.rejects(readFile(sentinelPath, "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an existing migration sentinel never suppresses newer legacy source bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-legacy-sentinel-rescan-"));
  const legacySkillsDir = join(root, "legacy-skills");
  const sentinelPath = join(root, ".migration");
  const sourcePath = join(legacySkillsDir, "sentinel-rescan.md");
  const sourceA = "---\nname: sentinel-rescan\ndescription: Source A\n---\n\n## Procedure\n1. Source A.\n";
  const sourceB = "---\nname: sentinel-rescan\ndescription: Source B\n---\n\n## Procedure\n1. Source B.\n";
  const store = new SkillStore({
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: null,
    projectName: null,
    legacySkillsDir,
    migrationSentinelPath: sentinelPath,
  });
  await mkdir(legacySkillsDir);
  await writeFile(sourcePath, sourceA);
  try {
    const first = await store.migrateLegacySkills();
    assert.equal(first.migrated, 1);
    assert.equal(Number.isNaN(Date.parse((await readFile(sentinelPath, "utf8")).trim())), false);
    await writeFile(sourcePath, sourceB);

    const second = await store.migrateLegacySkills();
    assert.ok(second.warnings.some((warning) => /differs|preserved|retry/i.test(warning)));
    assert.equal(await readFile(sourcePath, "utf8"), sourceB);
    assert.match(
      await readFile(join(root, "global-skills", "sentinel-rescan", "SKILL.md"), "utf8"),
      /Source A/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy migration treats a concurrently published verified sentinel as idempotent", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-legacy-sentinel-concurrent-"));
  const options = {
    globalSkillsDir: join(root, "global-skills"),
    piGlobalSkillsDir: join(root, "pi-global-skills"),
    projectSkillsDir: null,
    projectName: null,
    legacySkillsDir: join(root, "legacy-skills"),
    migrationSentinelPath: join(root, ".migration"),
  };
  const stores = [new SkillStore(options), new SkillStore(options)];
  let arrivals = 0;
  let releaseBarrier!: () => void;
  const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
  for (const store of stores) {
    const createSnapshot = (store as any).createFileIfSnapshot.bind(store);
    (store as any).createFileIfSnapshot = async (filePath: string, ...args: any[]) => {
      if (filePath === options.migrationSentinelPath) {
        arrivals++;
        if (arrivals === stores.length) releaseBarrier();
        await barrier;
      }
      return createSnapshot(filePath, ...args);
    };
  }
  try {
    const results = await Promise.all(stores.map((store) => store.migrateLegacySkills()));
    assert.equal(arrivals, 2);
    assert.deepEqual(results.map((result) => result.warnings), [[], []]);
    assert.equal(Number.isNaN(Date.parse((await readFile(options.migrationSentinelPath, "utf8")).trim())), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("non-atomic review mutation cannot write after its session ends while waiting", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-review-fence-"));
  const project = new MemoryStore({ ...memoryConfig({}), memoryDir: join(root, "project") });
  await project.loadFromDisk();
  const blocker = await acquireMarkdownMutationLock(await project.getStorageIdentity("memory"));
  let live = true;
  try {
    const pending = applyReviewOperations(
      project,
      project,
      [{ action: "add", target: "project", content: "late review write" }],
      null,
      "project-a",
      { isLive: () => live },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    live = false;
    blocker.release();

    const result = await pending;
    assert.equal(result.appliedCount, 0);
    assert.deepEqual(project.getMemoryEntries(), []);
  } finally {
    live = false;
    try { blocker.release(); } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test("atomic review plan obeys abort after lock wait and preserves prior memory", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-atomic-review-fence-"));
  const project = new MemoryStore({ ...memoryConfig({}), memoryDir: join(root, "project") });
  await project.loadFromDisk();
  await project.add("memory", "A deliberately long original project memory entry");
  const blocker = await acquireMarkdownMutationLock(await project.getStorageIdentity("memory"));
  const controller = new AbortController();
  try {
    const pending = applyReviewOperations(
      project,
      project,
      [{
        action: "replace",
        target: "project",
        old_text: "A deliberately long original project memory entry",
        content: "A short entry",
      }],
      null,
      "project-a",
      {
        requireAtomicShrink: true,
        expectedTarget: "project",
        signal: controller.signal,
      } as any,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    blocker.release();

    const result = await pending;
    assert.equal(result.appliedCount, 0);
    assert.deepEqual(project.getMemoryEntries(), ["A deliberately long original project memory entry"]);
  } finally {
    controller.abort();
    try { blocker.release(); } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test("direct review honors a signal that was aborted before completion starts", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-pre-aborted-review-"));
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir: join(root, "global") });
  await store.loadFromDisk();
  const controller = new AbortController();
  controller.abort();
  let completionCalls = 0;
  try {
    const result = await runDirectMemoryCompletion(
      {
        model: { provider: "test", id: "test-model", reasoning: false } as any,
        modelRegistry: {
          getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }),
          getAll: () => [],
        } as any,
      },
      store,
      null,
      {
        userPrompt: "review",
        systemPrompt: "review",
        config: memoryConfig({}),
        signal: controller.signal,
      },
      null,
      null,
      {
        completeSimple: async () => {
          completionCalls += 1;
          return {
            stopReason: "stop",
            content: [{
              type: "text",
              text: JSON.stringify({ operations: [{ action: "add", target: "memory", content: "late" }] }),
            }],
          } as any;
        },
      },
    );
    assert.equal(result.fallbackReason, "aborted");
    assert.equal(completionCalls, 0);
    assert.deepEqual(store.getMemoryEntries(), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("correction counters and in-flight work stay isolated by session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-correction-isolation-"));
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir: root });
  await store.loadFromDisk();
  const h = createPiHarness();
  const calls: string[] = [];
  const releases = new Map<string, () => void>();
  setupCorrectionDetector(
    h.pi,
    store,
    null,
    memoryConfig({ correctionDetection: true, reviewTransport: "direct" }),
    null,
    null,
    {
      runDirectMemoryCompletion: async (ctx: any) => {
        const id = ctx.sessionManager.getSessionId();
        calls.push(id);
        await new Promise<void>((resolve) => releases.set(id, resolve));
        return { ok: true, appliedCount: 0 } as any;
      },
    },
  );
  try {
    const branch = [
      { type: "message", message: { role: "user", content: "No, use the correct tool" } },
      { type: "message", message: { role: "assistant", content: "Understood" } },
    ];
    const a = context("correction-a", join(root, "a"), branch);
    const b = context("correction-b", join(root, "b"), branch);
    a.sessionManager.getSessionFile = () => join(root, "shared-correction.jsonl");
    b.sessionManager.getSessionFile = () => join(root, "shared-correction.jsonl");
    const messageEnd = h.handlers.get("message_end")![0];
    const turnEnd = h.handlers.get("turn_end")![0];
    const shutdown = h.handlers.get("session_shutdown")![0];
    await messageEnd({ message: { role: "user", content: "No, use the correct tool" } }, a);
    await messageEnd({ message: { role: "user", content: "No, use the correct tool" } }, b);
    const workA = Promise.resolve(turnEnd({}, a));
    const workB = Promise.resolve(turnEnd({}, b));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(new Set(calls), new Set(["correction-a", "correction-b"]));

    let shutdownASettled = false;
    const shutdownA = Promise.resolve(shutdown({}, a)).then(() => { shutdownASettled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownASettled, false);
    releases.get("correction-a")!();
    await Promise.all([workA, shutdownA]);
    assert.equal(shutdownASettled, true);
    releases.get("correction-b")!();
    await workB;
  } finally {
    for (const release of releases.values()) release();
    await rm(root, { recursive: true, force: true });
  }
});

test("correction failure write is discarded when shutdown wins its lock wait", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-correction-write-fence-"));
  const store = new MemoryStore({ ...memoryConfig({}), memoryDir: join(root, "global") });
  await store.loadFromDisk();
  const h = createPiHarness();
  setupCorrectionDetector(
    h.pi,
    store,
    null,
    memoryConfig({ correctionDetection: true, reviewTransport: "direct" }),
    null,
    null,
    {
      runDirectMemoryCompletion: async () => ({ ok: true, appliedCount: 0 } as any),
    },
  );
  const branch = [
    { type: "message", message: { role: "user", content: "No, use the correct tool" } },
    { type: "message", message: { role: "assistant", content: "Understood" } },
  ];
  const a = context("correction-write-a", join(root, "workspace-a"), branch);
  const blocker = await acquireMarkdownMutationLock(await store.getStorageIdentity("failure"));
  try {
    const messageEnd = h.handlers.get("message_end")![0];
    const turnEnd = h.handlers.get("turn_end")![0];
    const shutdown = h.handlers.get("session_shutdown")![0];
    await messageEnd({ message: { role: "user", content: "No, use the correct tool" } }, a);
    const correctionWork = Promise.resolve(turnEnd({}, a));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const shutdownWork = Promise.resolve(shutdown({}, a));
    await new Promise((resolve) => setImmediate(resolve));
    blocker.release();
    await Promise.all([correctionWork, shutdownWork]);

    assert.deepEqual(store.getAllFailureEntries(), []);
  } finally {
    try { blocker.release(); } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test("live indexing permits independent sessions to schedule concurrently", () => {
  const callbacks: Array<() => void> = [];
  const dbManager = {
    withCorruptionRecovery<T>(operation: () => T): T {
      return operation();
    },
  } as any;
  const options = {
    setTimeoutFn(callback: () => void) {
      callbacks.push(callback);
      return callbacks.length;
    },
    indexLiveSessionFn() {},
  };

  assert.equal(scheduleLiveSessionIndex(dbManager, { getSessionId: () => "a", getSessionFile: () => "/sessions/shared-live.jsonl" } as any, options), true);
  assert.equal(scheduleLiveSessionIndex(dbManager, { getSessionId: () => "b", getSessionFile: () => "/sessions/shared-live.jsonl" } as any, options), true);
  assert.equal(callbacks.length, 2);
  callbacks.forEach((callback) => callback());
});

test("cancelling A's live index leaves B's pending index intact", () => {
  const callbacks = new Map<number, () => void>();
  const cleared: number[] = [];
  let sequence = 0;
  const dbManager = { withCorruptionRecovery<T>(operation: () => T): T { return operation(); } } as any;
  const options = {
    setTimeoutFn(callback: () => void) {
      sequence += 1;
      callbacks.set(sequence, callback);
      return sequence;
    },
    clearTimeoutFn(handle: unknown) {
      cleared.push(handle as number);
      callbacks.delete(handle as number);
    },
    indexLiveSessionFn() {},
  };
  const sessionA = { getSessionId: () => "cancel-a", getSessionFile: () => "/sessions/shared-cancel.jsonl" } as any;
  const sessionB = { getSessionId: () => "cancel-b", getSessionFile: () => "/sessions/shared-cancel.jsonl" } as any;
  assert.equal(scheduleLiveSessionIndex(dbManager, sessionA, options), true);
  assert.equal(scheduleLiveSessionIndex(dbManager, sessionB, options), true);
  cancelSessionLiveIndex(sessionA);
  assert.deepEqual(cleared, [1]);
  assert.equal(callbacks.has(2), true);
  assert.equal(scheduleLiveSessionIndex(dbManager, sessionB, options), false);
  callbacks.get(2)!();
});

test("session shutdown never closes the shared Hermes database manager", async () => {
  const source = await readFile(
    new URL("../src/index.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /session_shutdown[\s\S]*?dbManager\.close\(\)/);
  assert.doesNotMatch(source, /require\("node:fs"\)/);
});
