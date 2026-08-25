import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const PARENT_MODELS = [
  "openai-codex/gpt-5.6-terra",
  "openai-codex/gpt-5.6-sol",
];

type HandlerMap = Record<string, (...args: unknown[]) => unknown>;

async function importRouter(stamp: string) {
  return import(
    `../extensions/subagent-model-randomizer/index.ts?auto=${stamp}`
  );
}

function harness(module: {
  default: (pi: unknown) => void;
  PARENT_POOL?: unknown;
}) {
  const handlers: HandlerMap = {};
  const commands: Record<
    string,
    { handler: (args: string, ctx: unknown) => Promise<void> | void }
  > = {};
  const shortcuts: Record<
    string,
    { description?: string; handler: (ctx: unknown) => Promise<void> | void }
  > = {};
  const statuses = new Map<string, string | undefined>();
  const notices: Array<{ message: string; kind?: string }> = [];
  const setModelCalls: string[] = [];
  const thinkingCalls: string[] = [];
  let deferredSelection:
    | {
        gate: Promise<void>;
        release: () => void;
        started: () => void;
        markCalled: () => void;
      }
    | undefined;
  const registry = {
    available: new Set<string>(PARENT_MODELS),
    authenticated: new Set<string>(PARENT_MODELS),
  };
  let currentModel: string | undefined;
  const pi = {
    registerCommand(name: string, options: (typeof commands)[string]) {
      commands[name] = options;
    },
    registerShortcut(shortcut: string, options: (typeof shortcuts)[string]) {
      shortcuts[shortcut] = options;
    },
    on(name: string, handler: HandlerMap[string]) {
      handlers[name] = handler;
    },
    async setModel(model: { provider: string; id: string }) {
      const id = `${model.provider}/${model.id}`;
      setModelCalls.push(id);
      const pending = deferredSelection;
      if (pending) {
        deferredSelection = undefined;
        pending.markCalled();
        pending.started();
        await pending.gate;
      }
      currentModel = id;
      return true;
    },
    setThinkingLevel(level: string) {
      thinkingCalls.push(level);
    },
  };
  const ctx = {
    cwd: "/tmp/model-auto",
    hasUI: true,
    isIdle: () => true,
    get model() {
      return currentModel
        ? {
            provider: currentModel.split("/")[0],
            id: currentModel.split("/").slice(1).join("/"),
          }
        : undefined;
    },
    modelRegistry: {
      getAvailable: () =>
        [...registry.available].map((id) => ({
          provider: id.split("/")[0],
          id: id.split("/").slice(1).join("/"),
        })),
      hasConfiguredAuth: (model: { provider: string; id: string }) =>
        registry.authenticated.has(model.provider) ||
        registry.authenticated.has(`${model.provider}/${model.id}`) ||
        [...registry.authenticated].some((entry) =>
          entry.startsWith(`${model.provider}/`),
        ),
    },
    sessionManager: {
      getEntries: () => [],
      getLeafId: () => "leaf-auto",
      getSessionFile: () => "/tmp/auto.jsonl",
      getSessionId: () => "auto-session",
    },
    ui: {
      notify(message: string, kind?: string) {
        notices.push({ message, kind });
      },
      setStatus(key: string, value: string | undefined) {
        statuses.set(key, value);
      },
    },
  };
  module.default(pi);
  return {
    commands,
    shortcuts,
    handlers,
    statuses,
    notices,
    setModelCalls,
    thinkingCalls,
    ctx,
    registry,
    getCurrentModel: () => currentModel,
    deferNextSelection() {
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const called = new Promise<void>((resolve) => {
        started = resolve;
      });
      let wasCalled = false;
      deferredSelection = {
        gate,
        release,
        started,
        markCalled: () => {
          wasCalled = true;
        },
      };
      return { called, release, wasCalled: () => wasCalled };
    },
  };
}

function sessionContext(
  base: ReturnType<typeof harness>["ctx"],
  sessionFile: string,
) {
  const sessionStatuses = new Map<string, string | undefined>();
  return {
    ...base,
    sessionStatuses,
    sessionManager: {
      getEntries: () => [],
      getLeafId: () => `${sessionFile}:leaf`,
      getSessionFile: () => sessionFile,
      getSessionId: () => sessionFile,
    },
    ui: {
      ...base.ui,
      setStatus(key: string, value: string | undefined) {
        sessionStatuses.set(key, value);
      },
    },
  };
}

test("parent auto mode selects every pool model exactly once per bag cycle", async () => {
  const module = await importRouter(`bag-${Date.now()}`);
  assert.ok(module.PARENT_POOL, "router must export the parent pool");
  assert.deepEqual([...module.PARENT_POOL.models], PARENT_MODELS);
  const bag = module.createShuffledBag(PARENT_MODELS);
  const drawn: string[] = [];
  for (let cycle = 0; cycle < 50; cycle += 1) {
    const window: string[] = [];
    for (let index = 0; index < PARENT_MODELS.length; index += 1) {
      const model = bag.next();
      assert.ok(model);
      window.push(model);
      drawn.push(model);
    }
    assert.deepEqual(
      [...window].sort(),
      [...PARENT_MODELS].sort(),
      `cycle ${cycle} lost the permutation invariant`,
    );
  }
  assert.equal(drawn.length, 50 * PARENT_MODELS.length);
});

test("shuffled bag keeps long-run distribution balanced", async () => {
  const counts = new Map<string, number>(PARENT_MODELS.map((m) => [m, 0]));
  const bagModule = await importRouter(`dist-${Date.now()}`);
  const bag = bagModule.createShuffledBag(PARENT_MODELS);
  for (let index = 0; index < 1000 * PARENT_MODELS.length; index += 1) {
    const model = bag.next();
    assert.ok(model);
    counts.set(model, (counts.get(model) ?? 0) + 1);
  }
  for (const count of counts.values()) assert.equal(count, 1000);
});

test("automatic parent selection remains available across another session's start and shutdown", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-model-ambient-race-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const module = await importRouter(`ambient-race-${Date.now()}`);
    const h = harness(module);
    const ctxA = sessionContext(h.ctx, "/tmp/model-ambient-a.jsonl");
    const ctxB = sessionContext(h.ctx, "/tmp/model-ambient-b.jsonl");

    await h.handlers.session_start({ type: "session_start" }, ctxA);
    await h.commands["model-auto"].handler("on", ctxA);
    await h.handlers.session_start({ type: "session_start" }, ctxB);
    await h.handlers.session_shutdown({ type: "session_shutdown" }, ctxB);
    await h.handlers.after_provider_response(
      { type: "after_provider_response", status: 429, headers: {} },
      ctxA,
    );
    await h.handlers.turn_start({ type: "turn_start", turnIndex: 2 }, ctxA);

    assert.equal(h.setModelCalls.length, 3);
    assert.equal(h.thinkingCalls.length, 3);
    assert.ok(h.setModelCalls.every((model) => PARENT_MODELS.includes(model)));
    assert.match(ctxA.sessionStatuses.get("model-auto") ?? "", /auto|failover/i);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test("auto command selects only authenticated available models", async () => {
  const module = await importRouter(`filter-${Date.now()}`);
  process.env.PI_CODING_AGENT_DIR = await mkdtemp(
    join(tmpdir(), "pi-model-auto-"),
  );
  const h = harness(module);
  try {
    h.registry.available.delete("openai-codex/gpt-5.6-sol");
    await h.commands["model-auto"].handler("on", h.ctx);
    assert.deepEqual(h.setModelCalls, ["openai-codex/gpt-5.6-terra"]);
    assert.deepEqual(h.thinkingCalls, ["medium"]);
    assert.match(h.statuses.get("model-auto") ?? "", /gpt-5\.6-terra/);

    // Explicit user choice disables auto mode.
    await h.handlers.model_select(
      {
        type: "model_select",
        model: { provider: "kimi-coding", id: "kimi-for-coding" },
        previousModel: undefined,
        source: "set",
      },
      h.ctx,
    );
    const prefs = JSON.parse(
      await readFile(
        join(
          process.env.PI_CODING_AGENT_DIR!,
          "engineering-stack-preferences.json",
        ),
        "utf8",
      ),
    );
    assert.equal(prefs.modelAuto, false);
  } finally {
    await rm(process.env.PI_CODING_AGENT_DIR!, {
      recursive: true,
      force: true,
    });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test("exhausted pools keep auto off instead of leaving the configured pool", async () => {
  const module = await importRouter(`empty-${Date.now()}`);
  process.env.PI_CODING_AGENT_DIR = await mkdtemp(
    join(tmpdir(), "pi-model-auto-"),
  );
  const h = harness(module);
  try {
    h.registry.available.clear();
    await h.commands["model-auto"].handler("on", h.ctx);
    assert.equal(h.setModelCalls.length, 0);
    const prefs = JSON.parse(
      await readFile(
        join(
          process.env.PI_CODING_AGENT_DIR!,
          "engineering-stack-preferences.json",
        ),
        "utf8",
      ),
    );
    assert.equal(prefs.modelAuto, false);
    assert.match(h.notices.at(-1)?.message ?? "", /no available|unavailable/i);
  } finally {
    await rm(process.env.PI_CODING_AGENT_DIR!, {
      recursive: true,
      force: true,
    });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test("subagent child sessions keep the orchestrator-assigned model", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-model-child-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_SUBAGENT_CHILD = "1";
  await writeFile(
    join(agentDir, "engineering-stack-preferences.json"),
    JSON.stringify({ approvalMode: "manual", modelAuto: true }),
  );
  try {
    const module = await importRouter(`child-${Date.now()}`);
    const h = harness(module);
    await h.handlers.session_start({ type: "session_start" }, h.ctx);
    assert.equal(h.setModelCalls.length, 0);
    assert.match(h.statuses.get("model-auto") ?? "", /PARENT-ONLY/);
    await h.commands["model-auto"].handler("on", h.ctx);
    assert.equal(h.setModelCalls.length, 0);
    assert.match(h.notices.at(-1)?.message ?? "", /orchestrator-assigned/);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
    delete process.env.PI_CODING_AGENT_DIR;
    delete process.env.PI_SUBAGENT_CHILD;
  }
});

test("provider failures quarantine a model and select failover", async () => {
  const module = await importRouter(`quarantine-${Date.now()}`);
  process.env.PI_CODING_AGENT_DIR = await mkdtemp(
    join(tmpdir(), "pi-model-auto-"),
  );
  const h = harness(module);
  try {
    await h.handlers.session_start({ type: "session_start" }, h.ctx);
    await h.handlers.model_select(
      {
        type: "model_select",
        model: { provider: "openai-codex", id: "gpt-5.6-terra" },
        previousModel: undefined,
        source: "set",
      },
      h.ctx,
    );
    await h.commands["model-auto"].handler("on", h.ctx);
    assert.equal(h.setModelCalls.length, 1);
    await h.handlers.after_provider_response(
      { type: "after_provider_response", status: 429, headers: {} },
      h.ctx,
    );
    await h.handlers.turn_start({ type: "turn_start", turnIndex: 2 }, h.ctx);
    assert.equal(h.setModelCalls.length, 2);
    assert.match(h.notices.at(-1)?.message ?? "", /failover selected/i);
  } finally {
    await rm(process.env.PI_CODING_AGENT_DIR!, {
      recursive: true,
      force: true,
    });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test("failover cools the model that was actually selected", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-model-actual-cooldown-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const module = await importRouter(`actual-cooldown-${Date.now()}`);
    const h = harness(module);
    await h.handlers.session_start({ type: "session_start" }, h.ctx);
    await h.handlers.model_select(
      {
        type: "model_select",
        model: { provider: "openai-codex", id: "gpt-5.6-terra" },
        previousModel: undefined,
        source: "set",
      },
      h.ctx,
    );
    h.registry.available.delete("openai-codex/gpt-5.6-terra");
    await h.commands["model-auto"].handler("on", h.ctx);
    await h.handlers.after_provider_response(
      { type: "after_provider_response", status: 429, headers: {} },
      h.ctx,
    );

    const preferences = JSON.parse(
      await readFile(join(agentDir, "engineering-stack-preferences.json"), "utf8"),
    ) as { modelCooldowns: Record<string, unknown> };
    assert.ok(preferences.modelCooldowns["personal:openai-codex/gpt-5.6-sol"]);
    assert.equal(preferences.modelCooldowns["personal:openai-codex/gpt-5.6-terra"], undefined);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test("one model router keeps automatic selection live after the other manager shuts down", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-model-session-isolation-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const module = await importRouter(`session-isolation-${Date.now()}`);
    const h = harness(module);
    const sharedSession = "/tmp/model-session-shared.jsonl";
    const ctxA = sessionContext(h.ctx, sharedSession);
    const ctxB = sessionContext(h.ctx, sharedSession);
    const freshCtxB = { ...ctxB, sessionManager: ctxB.sessionManager };
    await h.handlers.session_start({ type: "session_start" }, ctxA);
    await h.handlers.session_start({ type: "session_start" }, ctxB);
    await h.handlers.model_select(
      {
        type: "model_select",
        model: { provider: "openai-codex", id: "gpt-5.6-terra" },
        previousModel: undefined,
        source: "set",
      },
      ctxA,
    );
    await h.handlers.model_select(
      {
        type: "model_select",
        model: { provider: "openai-codex", id: "gpt-5.6-sol" },
        previousModel: undefined,
        source: "set",
      },
      freshCtxB,
    );
    await h.commands["model-auto"].handler("next", ctxA);
    assert.equal(h.setModelCalls.length, 1);
    await h.handlers.session_shutdown({ type: "session_shutdown" }, freshCtxB);
    assert.match(
      ctxA.sessionStatuses.get("model-auto") ?? "",
      /model:/i,
      "B shutdown must not clear A's status",
    );
    await h.commands["model-auto"].handler("clear-cooldowns", ctxA);
    await h.commands["model-auto"].handler("next", ctxA);
    assert.equal(h.setModelCalls.length, 2);

    const callsAfterASelection = [...h.setModelCalls];
    await h.handlers.after_provider_response(
      { type: "after_provider_response", status: 429, headers: {} },
      freshCtxB,
    );
    await h.handlers.turn_start({ type: "turn_start", turnIndex: 4 }, freshCtxB);
    assert.deepEqual(
      h.setModelCalls,
      callsAfterASelection,
      "late B lifecycle work must remain fenced after B shutdown",
    );
  } finally {
    await rm(agentDir, { recursive: true, force: true });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test("a manual choice in B does not disable A's deferred auto behavior", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-model-auto-session-live-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const module = await importRouter(`session-auto-live-${Date.now()}`);
    const h = harness(module);
    const ctxA = sessionContext(h.ctx, "/tmp/model-auto-live-a.jsonl");
    const ctxB = sessionContext(h.ctx, "/tmp/model-auto-live-b.jsonl");
    await h.handlers.session_start({ type: "session_start" }, ctxA);
    await h.handlers.session_start({ type: "session_start" }, ctxB);
    await h.handlers.model_select(
      {
        type: "model_select",
        model: { provider: "openai-codex", id: "gpt-5.6-terra" },
        source: "set",
      },
      ctxA,
    );
    await h.commands["model-auto"].handler("on", ctxA);
    assert.equal(h.setModelCalls.length, 1);
    await h.handlers.session_start({ type: "session_start" }, ctxB);
    await h.handlers.model_select(
      {
        type: "model_select",
        model: { provider: "kimi-coding", id: "kimi-for-coding" },
        source: "set",
      },
      ctxB,
    );
    await h.handlers.after_provider_response(
      { type: "after_provider_response", status: 503, headers: {} },
      ctxA,
    );
    await h.handlers.session_shutdown({ type: "session_shutdown" }, ctxB);
    await h.handlers.turn_start({ type: "turn_start", turnIndex: 3 }, ctxA);
    assert.equal(h.setModelCalls.length, 3);
    assert.match(ctxA.sessionStatuses.get("model-auto") ?? "", /auto/i);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test("late events after shutdown cannot recreate model session state", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-model-shutdown-tombstone-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const module = await importRouter(`shutdown-tombstone-${Date.now()}`);
    const h = harness(module);
    const ctx = sessionContext(h.ctx, "/tmp/model-tombstone.jsonl");
    await h.handlers.session_start({ type: "session_start" }, ctx);
    const equivalentShutdownContext = {
      ...sessionContext(h.ctx, "/tmp/model-tombstone.jsonl"),
      sessionManager: ctx.sessionManager,
    };
    await h.handlers.session_shutdown(
      { type: "session_shutdown" },
      equivalentShutdownContext,
    );
    const originalStatusAfterShutdown = ctx.sessionStatuses.get("model-auto");
    await h.handlers.model_select(
      {
        type: "model_select",
        model: { provider: "openai-codex", id: "gpt-5.6-terra" },
        source: "set",
      },
      ctx,
    );
    await h.handlers.after_provider_response(
      { type: "after_provider_response", status: 429, headers: {} },
      ctx,
    );
    await h.handlers.turn_start({ type: "turn_start", turnIndex: 2 }, ctx);
    const lateLaunch: Record<string, unknown> = { agent: "oracle" };
    await h.handlers.tool_call(
      { type: "tool_call", toolName: "subagent", input: lateLaunch },
      ctx,
    );
    await assert.rejects(
      async () => h.commands["model-auto"].handler("status", ctx),
      /already shut down/i,
    );
    assert.deepEqual(h.setModelCalls, []);
    assert.equal(lateLaunch.model, undefined);
    assert.equal(
      ctx.sessionStatuses.get("model-auto"),
      originalStatusAfterShutdown,
    );
    assert.equal(
      equivalentShutdownContext.sessionStatuses.get("model-auto"),
      undefined,
    );
  } finally {
    await rm(agentDir, { recursive: true, force: true });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

for (const invalidation of ["shutdown", "rebind"] as const)
  test(`a deferred selection cannot mutate state after session ${invalidation}`, async () => {
    const agentDir = await mkdtemp(
      join(tmpdir(), `pi-model-deferred-${invalidation}-`),
    );
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const module = await importRouter(`deferred-${invalidation}-${Date.now()}`);
      const h = harness(module);
      const ctx = sessionContext(
        h.ctx,
        `/tmp/model-deferred-${invalidation}.jsonl`,
      );
      await h.handlers.session_start({ type: "session_start" }, ctx);
      await h.handlers.model_select(
        {
          type: "model_select",
          model: { provider: "openai-codex", id: "gpt-5.6-terra" },
          source: "set",
        },
        ctx,
      );
      await h.handlers.after_provider_response(
        { type: "after_provider_response", status: 429, headers: {} },
        ctx,
      );
      const deferred = h.deferNextSelection();
      const selection = Promise.resolve(
        h.handlers.turn_start({ type: "turn_start", turnIndex: 2 }, ctx),
      );
      await deferred.called;
      assert.equal(deferred.wasCalled(), true);
      if (invalidation === "shutdown")
        await h.handlers.session_shutdown({ type: "session_shutdown" }, ctx);
      else await h.handlers.session_start({ type: "session_start" }, ctx);
      const statusAfterInvalidation = ctx.sessionStatuses.get("model-auto");
      deferred.release();
      await selection;
      assert.equal(h.setModelCalls.length, 1);
      assert.deepEqual(h.thinkingCalls, []);
      assert.equal(
        ctx.sessionStatuses.get("model-auto"),
        statusAfterInvalidation,
      );
    } finally {
      await rm(agentDir, { recursive: true, force: true });
      delete process.env.PI_CODING_AGENT_DIR;
    }
  });

test("permission cooldown persists across reload and can be inspected and cleared", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-model-cooldown-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const firstModule = await importRouter(`cooldown-first-${Date.now()}`);
    assert.equal(firstModule.classifyModelFailure({ status: 403 }), "permission-quota");
    assert.equal(firstModule.classifyModelFailure({ status: 429 }), "rate-limit");
    assert.equal(
      firstModule.classifyModelFailure({ error: "network timeout" }),
      "network",
    );
    assert.equal(firstModule.classifyModelFailure({ error: "invalid request" }), undefined);
    assert.equal(firstModule.cooldownDurationMs("permission-quota"), 86_400_000);
    const fixedNow = 1_800_000_000_000;
    for (const classification of [
      "auth",
      "permission-quota",
      "rate-limit",
      "provider",
      "network",
    ] as const) {
      const cooldown = firstModule.createModelCooldown(
        "personal",
        "kimi-coding/k3",
        classification,
        "test-evidence",
        0,
        () => fixedNow,
      );
      assert.equal(cooldown.observedAt, fixedNow);
      assert.equal(
        cooldown.expiresAt - cooldown.observedAt,
        firstModule.cooldownDurationMs(classification),
      );
      assert.deepEqual(
        Object.keys(
          firstModule.filterActiveCooldowns(
            { [firstModule.cooldownKey("personal", cooldown.model)]: cooldown },
            "work-safe",
            fixedNow,
          ),
        ),
        [],
      );
      assert.deepEqual(
        Object.keys(
          firstModule.filterActiveCooldowns(
            { [firstModule.cooldownKey("personal", cooldown.model)]: cooldown },
            "personal",
            cooldown.expiresAt,
          ),
        ),
        [],
      );
    }

    const first = harness(firstModule);
    first.registry.available.delete("openai-codex/gpt-5.6-sol");
    first.registry.authenticated.delete("openai-codex/gpt-5.6-sol");
    await first.handlers.session_start({ type: "session_start" }, first.ctx);
    await first.handlers.model_select(
      {
        type: "model_select",
        model: { provider: "openai-codex", id: "gpt-5.6-terra" },
        previousModel: undefined,
        source: "set",
      },
      first.ctx,
    );
    await first.commands["model-auto"].handler("on", first.ctx);
    assert.equal(first.setModelCalls.length, 1);
    await first.handlers.after_provider_response(
      { type: "after_provider_response", status: 403, headers: {} },
      first.ctx,
    );

    const persisted = JSON.parse(
      await readFile(join(agentDir, "engineering-stack-preferences.json"), "utf8"),
    ) as { modelAuto: boolean; modelCooldowns: Record<string, { classification: string; expiresAt: number }> };
    assert.equal(persisted.modelAuto, true);
    const key = "personal:openai-codex/gpt-5.6-terra";
    assert.equal(persisted.modelCooldowns[key]?.classification, "permission-quota");
    assert.ok((persisted.modelCooldowns[key]?.expiresAt ?? 0) > Date.now());

    const secondModule = await importRouter(`cooldown-second-${Date.now()}`);
    const second = harness(secondModule);
    await second.handlers.session_start({ type: "session_start" }, second.ctx);
    assert.equal(second.setModelCalls.length, 1);
    await second.commands["model-auto"].handler("next", second.ctx);
    assert.equal(second.setModelCalls.length, 2);
    await second.commands["model-auto"].handler("cooldowns", second.ctx);
    assert.match(second.notices.at(-1)?.message ?? "", /Terra|permission|cooldown/i);
    await second.commands["model-auto"].handler("clear-cooldowns", second.ctx);
    const cleared = JSON.parse(
      await readFile(join(agentDir, "engineering-stack-preferences.json"), "utf8"),
    ) as { modelCooldowns: Record<string, unknown> };
    assert.deepEqual(cleared.modelCooldowns, {});
  } finally {
    await rm(agentDir, { recursive: true, force: true });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test("transient failover selects a session-local fallback while random parent rotation is off", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-model-failover-only-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const module = await importRouter(`failover-only-${Date.now()}`);
    const h = harness(module);
    await h.handlers.session_start({ type: "session_start" }, h.ctx);
    await h.handlers.model_select(
      {
        type: "model_select",
        model: { provider: "openai-codex", id: "gpt-5.6-terra" },
        previousModel: undefined,
        source: "set",
      },
      h.ctx,
    );
    await h.handlers.after_provider_response(
      { type: "after_provider_response", status: 429, headers: {} },
      h.ctx,
    );
    await h.handlers.turn_start({ type: "turn_start", turnIndex: 2 }, h.ctx);
    assert.equal(h.setModelCalls.length, 1);
    assert.match(
      h.statuses.get("model-auto") ?? "",
      /auto OFF.*failover ON/i,
    );
  } finally {
    await rm(agentDir, { recursive: true, force: true });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test("assistant stream and network errors trigger failover without HTTP status", async () => {
  const module = await importRouter(`assistant-error-${Date.now()}`);
  process.env.PI_CODING_AGENT_DIR = await mkdtemp(
    join(tmpdir(), "pi-model-auto-"),
  );
  const h = harness(module);
  try {
    await h.handlers.session_start({ type: "session_start" }, h.ctx);
    await h.handlers.model_select(
      {
        type: "model_select",
        model: { provider: "openai-codex", id: "gpt-5.6-terra" },
        previousModel: undefined,
        source: "set",
      },
      h.ctx,
    );
    await h.commands["model-auto"].handler("on", h.ctx);
    assert.equal(h.setModelCalls.length, 1);
    await h.handlers.turn_end(
      {
        type: "turn_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "network timeout while consuming provider stream",
        },
      },
      h.ctx,
    );
    await h.handlers.turn_start({ type: "turn_start", turnIndex: 2 }, h.ctx);
    assert.equal(h.setModelCalls.length, 2);
    assert.match(h.notices.at(-1)?.message ?? "", /failover selected/i);
  } finally {
    await rm(process.env.PI_CODING_AGENT_DIR!, {
      recursive: true,
      force: true,
    });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test("non-retryable context failures do not switch models", async () => {
  const module = await importRouter(`context-error-${Date.now()}`);
  process.env.PI_CODING_AGENT_DIR = await mkdtemp(
    join(tmpdir(), "pi-model-auto-"),
  );
  const h = harness(module);
  try {
    await h.commands["model-auto"].handler("on", h.ctx);
    await h.handlers.turn_end(
      {
        type: "turn_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "context window token length exceeded",
        },
      },
      h.ctx,
    );
    await h.handlers.turn_start({ type: "turn_start", turnIndex: 2 }, h.ctx);
    assert.equal(h.setModelCalls.length, 1);
  } finally {
    await rm(process.env.PI_CODING_AGENT_DIR!, {
      recursive: true,
      force: true,
    });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test("subagent routing excludes unauthenticated and cooldown-active candidates", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-model-routable-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const module = await importRouter(`routable-${Date.now()}`);
    const h = harness(module);
    h.registry.authenticated.clear();
    const unauthenticated: Record<string, unknown> = { agent: "oracle" };
    await h.handlers.tool_call(
      { type: "tool_call", toolName: "subagent", input: unauthenticated },
      h.ctx,
    );
    assert.equal(unauthenticated.model, undefined);

    h.registry.authenticated.add("openai-codex/gpt-5.6-sol");
    h.registry.authenticated.add("openai-codex/gpt-5.6-terra");
    const now = Date.now();
    const terraCooldown = module.createModelCooldown(
      "personal",
      "openai-codex/gpt-5.6-terra",
      "rate-limit",
      "test",
      0,
      () => now,
    );
    await writeFile(
      join(agentDir, "engineering-stack-preferences.json"),
      JSON.stringify({
        approvalMode: "manual",
        modelAuto: false,
        modelFailover: true,
        modelCooldowns: {
          [module.cooldownKey("personal", "openai-codex/gpt-5.6-terra")]: terraCooldown,
        },
      }),
    );
    h.registry.authenticated.add("openai-codex/gpt-5.6-sol");
    const cooled: Record<string, unknown> = { agent: "oracle" };
    await h.handlers.tool_call(
      { type: "tool_call", toolName: "subagent", input: cooled },
      h.ctx,
    );
    assert.equal(cooled.model, "openai-codex/gpt-5.6-sol");
  } finally {
    await rm(agentDir, { recursive: true, force: true });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test("subagent launches receive bounded control defaults without overriding explicit control", async () => {
  const module = await importRouter(`control-${Date.now()}`);
  const h = harness(module);
  const automatic: Record<string, unknown> = { agent: "reviewer" };
  await h.handlers.tool_call(
    { type: "tool_call", toolName: "subagent", input: automatic },
    h.ctx,
  );
  assert.deepEqual(automatic.control, {
    enabled: true,
    needsAttentionAfterMs: 120000,
    activeNoticeAfterMs: 180000,
    activeNoticeAfterTurns: 24,
    activeNoticeAfterTokens: 120000,
    failedToolAttemptsBeforeAttention: 3,
    notifyOn: ["active_long_running", "needs_attention"],
    notifyChannels: ["event"],
  });
  const explicit = { agent: "reviewer", control: { enabled: false } };
  await h.handlers.tool_call(
    { type: "tool_call", toolName: "subagent", input: explicit },
    h.ctx,
  );
  assert.deepEqual(explicit.control, { enabled: false });
});

test("child routing preserves explicit context and never rewrites it", async () => {
  const module = await importRouter(`context-${Date.now()}`);
  const result = module.rewriteWorkflowScript(
    `return runs.run("main", { agent: "reviewer", context: "fork", task: "Work" });`,
    new Set(PARENT_MODELS),
    () => 0,
  );
  assert.equal(result.routed, 1);
  assert.match(result.script, /context: "fork"/);
});
