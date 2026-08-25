import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

type Handler = (event: any, ctx: any) => Promise<unknown> | unknown;

test("one Hermes extension keeps deferred A and active B project contexts isolated", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-extension-concurrency-"));
  const agentRoot = join(root, "agent");
  const workspaceA = join(root, "workspace-a");
  const workspaceB = join(root, "workspace-b");
  process.env.PI_CODING_AGENT_DIR = agentRoot;
  let restoreMemoryStorePrototype = () => {};

  try {
    await Promise.all([
      mkdir(agentRoot, { recursive: true }),
      mkdir(workspaceA, { recursive: true }),
      mkdir(workspaceB, { recursive: true }),
    ]);
    await writeFile(
      join(agentRoot, "hermes-memory-config.json"),
      JSON.stringify({
        memoryMode: "legacy-inject",
        reviewEnabled: false,
        flushOnShutdown: false,
        correctionDetection: false,
        standingInstructionsEnabled: false,
      }),
    );

    const [{ detectProject }, { MemoryStore }, { acquireMarkdownMutationLock }, extensionModule] = await Promise.all([
      import("../src/project.ts"),
      import("../src/store/memory-store.ts"),
      import("../src/store/markdown-mutation-lock.ts"),
      import("../src/index.ts"),
    ]);
    const projectA = detectProject("projects-memory", workspaceA);
    const projectB = detectProject("projects-memory", workspaceB);
    assert.ok(projectA.memoryDir);
    assert.ok(projectB.memoryDir);
    await Promise.all([
      mkdir(projectA.memoryDir, { recursive: true }),
      mkdir(projectB.memoryDir, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(projectA.memoryDir, "MEMORY.md"), "A seeded memory\n"),
      writeFile(join(projectB.memoryDir, "MEMORY.md"), "B seeded memory\n"),
    ]);

    let releaseA!: () => void;
    let signalAStarted!: () => void;
    const aPaused = new Promise<void>((resolve) => { releaseA = resolve; });
    const aStarted = new Promise<void>((resolve) => { signalAStarted = resolve; });
    const originalLoad = MemoryStore.prototype.loadFromDisk;
    const originalAdd = MemoryStore.prototype.add;
    let signalSharedAStarted!: () => void;
    const sharedAStarted = new Promise<void>((resolve) => { signalSharedAStarted = resolve; });
    MemoryStore.prototype.loadFromDisk = async function () {
      const memoryDir = (this as any).config?.memoryDir;
      if (memoryDir === projectA.memoryDir) {
        signalAStarted();
        await aPaused;
      }
      return originalLoad.call(this);
    };
    MemoryStore.prototype.add = async function (target, content, ...rest) {
      if ((this as any).config?.memoryDir === projectA.memoryDir
        && content === "A lease survives workspace switch") {
        signalSharedAStarted();
      }
      return originalAdd.call(this, target, content, ...rest);
    };
    restoreMemoryStorePrototype = () => {
      MemoryStore.prototype.loadFromDisk = originalLoad;
      MemoryStore.prototype.add = originalAdd;
    };

    const handlers = new Map<string, Handler[]>();
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    const pi = {
      on(name: string, handler: Handler) {
        const list = handlers.get(name) ?? [];
        list.push(handler);
        handlers.set(name, list);
      },
      registerTool(tool: any) { tools.set(tool.name, tool); },
      registerCommand(name: string, command: any) { commands.set(name, command); },
      sendMessage() {},
    } as any;
    extensionModule.default(pi);

    const ctx = (id: string, cwd: string) => ({
      cwd,
      model: undefined,
      modelRegistry: { getAll: () => [], getApiKeyAndHeaders: async () => ({ ok: false, error: "none" }) },
      signal: new AbortController().signal,
      mode: "rpc",
      sessionManager: {
        getSessionId: () => id,
        getSessionFile: () => join(root, "shared-live-session.jsonl"),
        getBranch: () => [],
      },
      ui: { notify() {} },
    });
    const a = ctx("session-a", workspaceA);
    const b = ctx("session-b", workspaceB);
    const start = handlers.get("session_start")![0];
    const pendingA = Promise.resolve(start({}, a));
    await aStarted;
    await start({}, b);

    const before = handlers.get("before_agent_start")![0];
    const promptB = await before({ systemPrompt: "base" }, b) as { systemPrompt: string };
    assert.match(promptB.systemPrompt, /B seeded memory/);
    assert.doesNotMatch(promptB.systemPrompt, /A seeded memory/);

    releaseA();
    await pendingA;
    const promptA = await before({ systemPrompt: "base" }, a) as { systemPrompt: string };
    assert.match(promptA.systemPrompt, /A seeded memory/);
    assert.doesNotMatch(promptA.systemPrompt, /B seeded memory/);

    const toolCall = handlers.get("tool_call")![0];
    const memoryAdd = tools.get("memory_add");
    await toolCall({ toolName: "memory_add" }, a);
    await toolCall({ toolName: "memory_add" }, b);
    const [writeA, writeB] = await Promise.all([
      memoryAdd.execute("shared-id", { target: "project", content: "A concurrent write" }, undefined, undefined, a),
      memoryAdd.execute("shared-id", { target: "project", content: "B concurrent write" }, undefined, undefined, b),
    ]);
    assert.equal(writeA.details.success, true);
    assert.equal(writeB.details.success, true);

    const sharedManager = {
      getSessionId: () => "workspace-switch",
      getSessionFile: () => join(root, "workspace-switch.jsonl"),
      getBranch: () => [],
    };
    const sharedA = { ...ctx("workspace-switch", workspaceA), sessionManager: sharedManager };
    const sharedB = { ...sharedA, cwd: workspaceB };
    await start({}, sharedA);
    const blocker = await acquireMarkdownMutationLock(join(projectA.memoryDir, "MEMORY.md"));
    try {
      const pendingSharedA = memoryAdd.execute(
        "shared-manager-a",
        { target: "project", content: "A lease survives workspace switch" },
        undefined,
        undefined,
        sharedA,
      );
      await sharedAStarted;

      const promptSharedB = await before({ systemPrompt: "base" }, sharedB) as { systemPrompt: string };
      assert.match(promptSharedB.systemPrompt, /B seeded memory/);
      assert.doesNotMatch(promptSharedB.systemPrompt, /A seeded memory/);
      const discovered = await handlers.get("resources_discover")![0]({ cwd: workspaceB }, sharedB) as { skillPaths: string[] };
      assert.ok(discovered.skillPaths.includes(join(projectB.memoryDir, "skills")));
      assert.ok(!discovered.skillPaths.includes(join(projectA.memoryDir, "skills")));

      blocker.release();
      const sharedAResult = await pendingSharedA;
      assert.equal(sharedAResult.details.success, true);
      const sharedBResult = await memoryAdd.execute(
        "shared-manager-b",
        { target: "project", content: "B active after workspace switch" },
        undefined,
        undefined,
        sharedB,
      );
      assert.equal(sharedBResult.details.success, true);

      for (const shutdown of handlers.get("session_shutdown") ?? []) {
        await shutdown({}, sharedB);
      }
      const closedA = await memoryAdd.execute(
        "shared-manager-closed-a",
        { target: "project", content: "must not revive A" },
        undefined,
        undefined,
        sharedA,
      );
      assert.equal(closedA.details.success, false);
    } finally {
      try { blocker.release(); } catch {}
    }

    for (const shutdown of handlers.get("session_shutdown") ?? []) {
      await shutdown({}, a);
    }
    const bAfterShutdown = await memoryAdd.execute(
      "after-a-shutdown",
      { target: "project", content: "B survives A shutdown" },
      undefined,
      undefined,
      b,
    );
    assert.equal(bAfterShutdown.details.success, true);

    const [aFile, bFile] = await Promise.all([
      readFile(join(projectA.memoryDir, "MEMORY.md"), "utf8"),
      readFile(join(projectB.memoryDir, "MEMORY.md"), "utf8"),
    ]);
    assert.match(aFile, /A concurrent write/);
    assert.match(aFile, /A lease survives workspace switch/);
    assert.doesNotMatch(aFile, /B concurrent write|B survives A shutdown/);
    assert.match(bFile, /B concurrent write/);
    assert.match(bFile, /B active after workspace switch/);
    assert.match(bFile, /B survives A shutdown/);
    assert.doesNotMatch(bFile, /A concurrent write/);

  } finally {
    restoreMemoryStorePrototype();
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
