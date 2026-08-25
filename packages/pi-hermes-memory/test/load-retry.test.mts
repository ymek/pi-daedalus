import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

type Handler = (event: any, ctx: any) => Promise<unknown> | unknown;

test("failed global and standing loads are retryable while each retry remains single-flight", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-load-retry-"));
  const agentRoot = join(root, "agent");
  const workspace = join(root, "workspace");
  process.env.PI_CODING_AGENT_DIR = agentRoot;
  let restoreMemoryLoad: (() => void) | null = null;
  let restoreStandingLoad: (() => void) | null = null;

  try {
    await Promise.all([
      mkdir(agentRoot, { recursive: true }),
      mkdir(workspace, { recursive: true }),
    ]);
    await writeFile(
      join(agentRoot, "hermes-memory-config.json"),
      JSON.stringify({
        reviewEnabled: false,
        flushOnShutdown: false,
        correctionDetection: false,
        standingInstructionsEnabled: true,
      }),
    );

    const [{ MemoryStore }, { StandingInstructions }, extensionModule] = await Promise.all([
      import("../src/store/memory-store.ts"),
      import("../src/store/standing-instructions.ts"),
      import("../src/index.ts"),
    ]);
    const globalDir = join(agentRoot, "pi-hermes-memory");
    const originalMemoryLoad = MemoryStore.prototype.loadFromDisk;
    const originalStandingLoad = StandingInstructions.prototype.load;
    let globalAttempts = 0;
    let standingAttempts = 0;
    MemoryStore.prototype.loadFromDisk = async function () {
      if ((this as any).config?.memoryDir === globalDir) {
        globalAttempts += 1;
        if (globalAttempts === 1) throw new Error("global fail once");
      }
      return originalMemoryLoad.call(this);
    };
    StandingInstructions.prototype.load = async function () {
      standingAttempts += 1;
      if (standingAttempts === 1) throw new Error("standing fail once");
      return originalStandingLoad.call(this);
    };
    restoreMemoryLoad = () => { MemoryStore.prototype.loadFromDisk = originalMemoryLoad; };
    restoreStandingLoad = () => { StandingInstructions.prototype.load = originalStandingLoad; };

    const handlers = new Map<string, Handler[]>();
    const pi = {
      on(name: string, handler: Handler) {
        const list = handlers.get(name) ?? [];
        list.push(handler);
        handlers.set(name, list);
      },
      registerTool() {},
      registerCommand() {},
      sendMessage() {},
    } as any;
    extensionModule.default(pi);

    const createContext = (id: string) => ({
      cwd: workspace,
      model: undefined,
      modelRegistry: { getAll: () => [], getApiKeyAndHeaders: async () => ({ ok: false, error: "none" }) },
      signal: new AbortController().signal,
      mode: "rpc",
      sessionManager: {
        getSessionId: () => id,
        getSessionFile: () => join(root, `${id}.jsonl`),
        getBranch: () => [],
      },
      ui: { notify() {} },
    } as any);
    const first = createContext("retry-loads-first");
    const second = createContext("retry-loads-second");
    const third = createContext("retry-loads-third");
    const start = handlers.get("session_start")![0];

    await assert.rejects(Promise.all([start({}, first), start({}, second)]), /global fail once/);
    assert.equal(globalAttempts, 1);
    assert.equal(standingAttempts, 0);

    await assert.rejects(Promise.all([start({}, second), start({}, third)]), /standing fail once/);
    assert.equal(globalAttempts, 2);
    assert.equal(standingAttempts, 1);

    await Promise.all([start({}, first), start({}, third)]);
    assert.equal(globalAttempts, 2);
    assert.equal(standingAttempts, 2);
  } finally {
    restoreMemoryLoad?.();
    restoreStandingLoad?.();
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
