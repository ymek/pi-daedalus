import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import conductorExtension from "../extensions/conductor/index.ts";
import goalExtension from "../extensions/goal/index.ts";
import engineeringControllerExtension from "../extensions/engineering-controller/index.ts";
import developerBoardExtension from "../extensions/developer-board/index.ts";
import { requiredCommandsForPortableRuntime } from "../scripts/test-portable-runtime.mjs";

let compiledHermes:
  | Promise<{
      root: string;
      sessionTool: typeof import("../packages/pi-hermes-memory/src/tools/session-search-tool.ts");
      childProcess: typeof import("../packages/pi-hermes-memory/src/handlers/pi-child-process.ts");
      memoryStore: typeof import("../packages/pi-hermes-memory/src/store/memory-store.ts");
      db: typeof import("../packages/pi-hermes-memory/src/store/db.ts");
      standing: typeof import("../packages/pi-hermes-memory/src/store/standing-instructions.ts");
      skills: typeof import("../packages/pi-hermes-memory/src/store/skill-store.ts");
      skillsCommand: typeof import("../packages/pi-hermes-memory/src/handlers/skills-command.ts");
    }>
  | undefined;

async function hermesModules() {
  compiledHermes ??= (async () => {
    const sourceRoot = new URL("..", import.meta.url).pathname;
    const outputRoot = await mkdtemp(join(tmpdir(), "pi-hermes-compiled-"));
    await symlink(
      join(sourceRoot, "node_modules"),
      join(outputRoot, "node_modules"),
      "dir",
    );
    try {
      execFileSync(
        process.execPath,
        [
          join(sourceRoot, "node_modules", "typescript", "bin", "tsc"),
          "--project",
          join(sourceRoot, "packages/pi-hermes-memory/tsconfig.json"),
          "--noEmit",
          "false",
          "--noCheck",
          "--rootDir",
          join(sourceRoot, "packages/pi-hermes-memory/src"),
          "--outDir",
          join(outputRoot, "src"),
        ],
        { cwd: sourceRoot, stdio: "pipe" },
      );
    } catch (error) {
      const failure = error as { stdout?: Buffer; stderr?: Buffer };
      throw new Error(
        `Hermes test compilation failed: ${failure.stdout?.toString() ?? ""}${failure.stderr?.toString() ?? ""}`,
      );
    }
    await copyFile(
      join(sourceRoot, "packages/pi-hermes-memory/src/project-identity.js"),
      join(outputRoot, "src/project-identity.js"),
    );
    await mkdir(join(outputRoot, "scripts"), { recursive: true });
    await copyFile(
      join(sourceRoot, "packages/pi-hermes-memory/scripts/skill-dirfd-helper.py"),
      join(outputRoot, "scripts/skill-dirfd-helper.py"),
    );
    const load = (relative: string) =>
      import(pathToFileURL(join(outputRoot, relative)).href);
    process.once("exit", () =>
      rmSync(outputRoot, { recursive: true, force: true }),
    );
    return {
      root: outputRoot,
      sessionTool: await load("src/tools/session-search-tool.js"),
      childProcess: await load("src/handlers/pi-child-process.js"),
      memoryStore: await load("src/store/memory-store.js"),
      db: await load("src/store/db.js"),
      standing: await load("src/store/standing-instructions.js"),
      skills: await load("src/store/skill-store.js"),
      skillsCommand: await load("src/handlers/skills-command.js"),
    };
  })();
  return compiledHermes;
}

function toolHarness() {
  let tool: { execute: (...args: any[]) => Promise<any> } | undefined;
  return {
    pi: {
      registerTool(value: typeof tool) {
        tool = value;
      },
    },
    tool: () => {
      assert.ok(tool);
      return tool;
    },
  };
}

function sessionContext(cwd: string, hasUI = false, confirm = false) {
  let confirmations = 0;
  return {
    ctx: {
      cwd,
      hasUI,
      ui: {
        async confirm() {
          confirmations += 1;
          return confirm;
        },
      },
    },
    confirmations: () => confirmations,
  };
}

function modeOf(file: string): Promise<number> {
  return stat(file).then((value) => value.mode & 0o777);
}

const memoryConfig = (memoryDir: string) => ({
  memoryMode: "policy-only" as const,
  memoryCharLimit: 5000,
  userCharLimit: 5000,
  projectCharLimit: 5000,
  nudgeInterval: 10,
  reviewEnabled: false,
  flushOnCompact: true,
  flushOnShutdown: true,
  flushMinTurns: 6,
  autoConsolidate: false,
  correctionDetection: true,
  failureInjectionEnabled: true,
  failureInjectionMaxAgeDays: 7,
  failureInjectionMaxEntries: 5,
  nudgeToolCalls: 15,
  consolidationTimeoutMs: 1000,
  autoConsolidationWarnOnFailure: true,
  standingInstructionsEnabled: true,
  memoryDir,
});

test("session_search binds anchor and legacy searches to the live indexed cwd", async () => {
  const root = await mkdtemp(join(tmpdir(), "hermes-session-tool-"));
  const first = join(root, "first");
  const second = join(root, "second");
  const sessionsDir = join(root, "sessions");
  const hermes = await hermesModules();
  const { DatabaseManager } = hermes.db;
  const { registerSessionSearchTool } = hermes.sessionTool;
  const db = new DatabaseManager(root);
  try {
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(
      join(sessionsDir, "history.jsonl"),
      [
        JSON.stringify({
          type: "session",
          id: "first",
          cwd: first,
          timestamp: "2026-08-24T00:00:00.000Z",
          message: { content: "anchor first" },
        }),
        JSON.stringify({
          sessionId: "second",
          cwd: second,
          timestamp: "2026-08-24T00:00:01.000Z",
          message: { content: "anchor second" },
        }),
      ].join("\n"),
    );
    const anchor = toolHarness();
    registerSessionSearchTool(
      anchor.pi as never,
      db,
      { variant: "anchors" },
      { sessionsDir },
    );
    const anchorContext = sessionContext(first);
    const omittedAnchor = await anchor
      .tool()
      .execute(
        "anchor",
        { markdown: "any:\n- anchor" },
        undefined,
        undefined,
        anchorContext.ctx,
      );
    assert.equal(omittedAnchor.details.count, 1);
    assert.match(omittedAnchor.content[0].text, /history\.jsonl:1-1/);
    const deniedAnchor = await anchor
      .tool()
      .execute(
        "foreign",
        { markdown: `cwd: ${second}\nany:\n- anchor` },
        undefined,
        undefined,
        anchorContext.ctx,
      );
    assert.equal(deniedAnchor.details.success, false);
    assert.equal(anchorContext.confirmations(), 0);
    const approvedAnchorContext = sessionContext(first, true, true);
    const approvedAnchor = await anchor
      .tool()
      .execute(
        "approved",
        { markdown: `cwd: ${second}\nany:\n- anchor` },
        undefined,
        undefined,
        approvedAnchorContext.ctx,
      );
    assert.equal(approvedAnchor.details.count, 1);
    assert.equal(approvedAnchorContext.confirmations(), 1);

    const sqlite = db.getDb();
    sqlite
      .prepare(
        "INSERT INTO sessions (id, project, cwd, started_at) VALUES (?, ?, ?, ?)",
      )
      .run("one", "shared", first, "2026-08-24T00:00:00.000Z");
    sqlite
      .prepare(
        "INSERT INTO sessions (id, project, cwd, started_at) VALUES (?, ?, ?, ?)",
      )
      .run("two", "shared", second, "2026-08-24T00:00:00.000Z");
    sqlite
      .prepare(
        "INSERT INTO messages (id, session_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)",
      )
      .run("m-one", "one", "user", "needle first", "2026-08-24T00:00:00.000Z");
    sqlite
      .prepare(
        "INSERT INTO messages (id, session_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)",
      )
      .run("m-two", "two", "user", "needle second", "2026-08-24T00:00:01.000Z");
    const legacy = toolHarness();
    registerSessionSearchTool(legacy.pi as never, db, { variant: "legacy" });
    const legacyFirst = sessionContext(first);
    const firstResult = await legacy
      .tool()
      .execute(
        "legacy-one",
        { query: "needle" },
        undefined,
        undefined,
        legacyFirst.ctx,
      );
    assert.equal(firstResult.details.count, 1);
    assert.match(firstResult.content[0].text, /needle first/);
    const legacySecond = sessionContext(second);
    const secondResult = await legacy
      .tool()
      .execute(
        "legacy-two",
        { query: "needle", project: "shared" },
        undefined,
        undefined,
        legacySecond.ctx,
      );
    assert.equal(secondResult.details.count, 1);
    assert.match(secondResult.content[0].text, /needle second/);
    const deniedAll = await legacy
      .tool()
      .execute(
        "legacy-all",
        { query: "needle", scope: "all" },
        undefined,
        undefined,
        legacyFirst.ctx,
      );
    assert.equal(deniedAll.details.success, false);
    assert.equal(legacyFirst.confirmations(), 0);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("child adapter detection accepts only canonical approved manifest entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "hermes-adapter-"));
  const { detectAuthAdapterExtensionPaths } = (await hermesModules())
    .childProcess;
  const nodeModules = join(root, "node_modules");
  const packageDir = join(nodeModules, "approved-adapter");
  const outside = join(root, "outside.js");
  try {
    await mkdir(join(packageDir, "dist"), { recursive: true });
    await writeFile(join(packageDir, "dist", "index.js"), "export {};\n");
    await writeFile(join(outside), "export {};\n");
    await writeFile(
      join(packageDir, "package.json"),
      JSON.stringify({
        name: "approved-adapter",
        version: "1.2.3",
        pi: {
          extensions: ["dist/index.js", "../outside.js", "dist/missing.js"],
        },
      }),
    );
    await writeFile(
      join(root, "package-lock.json"),
      JSON.stringify({
        packages: {
          "node_modules/approved-adapter": { integrity: "sha512-good" },
        },
      }),
    );
    const approved = detectAuthAdapterExtensionPaths(
      [
        {
          packageName: "approved-adapter",
          version: "1.2.3",
          integrity: "sha512-good",
        },
      ],
      [nodeModules],
    );
    assert.equal(approved.length, 1);
    assert.match(
      approved[0]!,
      /node_modules\/approved-adapter\/dist\/index\.js$/,
    );
    assert.deepEqual(
      detectAuthAdapterExtensionPaths(
        [{ packageName: "approved-adapter", version: "9.9.9" }],
        [nodeModules],
      ),
      [],
    );
    assert.deepEqual(
      detectAuthAdapterExtensionPaths(
        [
          {
            packageName: "approved-adapter",
            version: "1.2.3",
            integrity: "sha512-wrong",
          },
        ],
        [nodeModules],
      ),
      [],
    );
    await symlink(outside, join(packageDir, "dist", "escape.js"));
    await writeFile(
      join(packageDir, "package.json"),
      JSON.stringify({
        name: "approved-adapter",
        version: "1.2.3",
        pi: { extensions: ["dist/escape.js"] },
      }),
    );
    assert.deepEqual(
      detectAuthAdapterExtensionPaths(
        [{ packageName: "approved-adapter", version: "1.2.3" }],
        [nodeModules],
      ),
      [],
    );
    await mkdir(join(nodeModules, "approved-adapter-auth-adapter"));
    await writeFile(
      join(nodeModules, "approved-adapter-auth-adapter", "package.json"),
      JSON.stringify({
        name: "approved-adapter-auth-adapter",
        version: "1.2.3",
        pi: { extensions: ["index.js"] },
      }),
    );
    await writeFile(
      join(nodeModules, "approved-adapter-auth-adapter", "index.js"),
      "export {};\n",
    );
    assert.deepEqual(detectAuthAdapterExtensionPaths([], [nodeModules]), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Hermes stores harden package-owned roots and persisted artifacts under umask 022", async () => {
  const root = await mkdtemp(join(tmpdir(), "hermes-modes-"));
  const previous = process.umask(0o022);
  const hermes = await hermesModules();
  const { MemoryStore } = hermes.memoryStore;
  const { DatabaseManager } = hermes.db;
  const { StandingInstructions } = hermes.standing;
  const { SkillStore } = hermes.skills;
  const db = new DatabaseManager(join(root, "memory"));
  try {
    const memoryRoot = join(root, "memory");
    await mkdir(memoryRoot, { recursive: true, mode: 0o755 });
    for (const file of ["MEMORY.md", "USER.md", "failures.md"])
      await writeFile(join(memoryRoot, file), "", { mode: 0o644 });
    const memory = new MemoryStore(memoryConfig(memoryRoot));
    await memory.loadFromDisk();
    assert.equal((await memory.add("memory", "private entry")).success, true);
    const standing = new StandingInstructions(join(memoryRoot, "STANDING.md"));
    await standing.load();
    assert.equal(
      (await standing.add("Never expose private data")).success,
      true,
    );
    const skills = new SkillStore({
      globalSkillsDir: join(memoryRoot, "skills"),
      piGlobalSkillsDir: join(root, "pi-skills"),
      migrationSentinelPath: join(memoryRoot, ".skills-migrated"),
    });
    await skills.ensureDiscoveredRoots();
    await skills.migrateLegacySkills();
    const created = await skills.create(
      "Secure procedure",
      "A private procedure",
      "## Procedure\n1. Keep it private",
      "global",
    );
    assert.equal(created.success, true);
    db.getDb();
    db.close();
    await writeFile(
      join(memoryRoot, "sessions.db"),
      "not a sqlite database",
      { mode: 0o644 },
    );
    const recovery = db.recoverFromCorruption(
      new Error("database disk image is malformed"),
    );
    assert.ok(recovery.backupPaths.length > 0);
    for (const backupPath of recovery.backupPaths) {
      const metadata = await stat(backupPath);
      assert.ok(metadata.size > 0, backupPath);
      assert.equal(metadata.mode & 0o777, 0o600, backupPath);
    }
    for (const dir of [
      memoryRoot,
      join(memoryRoot, "skills"),
      join(memoryRoot, "skills", "secure-procedure"),
    ]) {
      assert.equal(await modeOf(dir), 0o700, dir);
    }
    for (const file of [
      join(memoryRoot, "MEMORY.md"),
      join(memoryRoot, "USER.md"),
      join(memoryRoot, "failures.md"),
      join(memoryRoot, "STANDING.md"),
      join(memoryRoot, ".skills-migrated"),
      created.path!,
      join(memoryRoot, "sessions.db"),
    ]) {
      assert.equal(await modeOf(file), 0o600, file);
    }
    for (const file of await readdir(memoryRoot)) {
      if (file.includes(".corrupt-"))
        assert.equal(await modeOf(join(memoryRoot, file)), 0o600, file);
    }
  } finally {
    db.close();
    process.umask(previous);
    await rm(root, { recursive: true, force: true });
  }
});

test("memory-skills uses a modal only in TUI and visible fallback in RPC/print", async () => {
  const { registerSkillsCommand } = (await hermesModules()).skillsCommand;
  const calls: string[] = [];
  const command: { handler: (args: string, ctx: any) => Promise<void> }[] = [];
  const store = {
    async loadIndex() {
      return [];
    },
    getProjectName() {
      return null;
    },
  };
  registerSkillsCommand(
    {
      registerCommand(_name: string, value: (typeof command)[number]) {
        command.push(value);
      },
    } as never,
    store as never,
  );
  const ui = {
    async custom() {
      calls.push("custom");
    },
    notify(value: string) {
      calls.push(`notify:${value}`);
    },
  };
  await command[0]!.handler("", { mode: "tui", ui });
  assert.deepEqual(calls, ["custom"]);
  await command[0]!.handler("", { mode: "rpc", ui });
  assert.equal(
    calls.some((call) => call.startsWith("notify:")),
    true,
  );
  const callsBeforePrint = calls.length;
  await command[0]!.handler("", { mode: "print", ui });
  assert.equal(calls.slice(callsBeforePrint).some((call) => call.startsWith("notify:")), true);
});

test("hardening disposition records the baseline extension boundary and declared file identities only", async () => {
  const root = new URL("..", import.meta.url).pathname;
  const disposition = JSON.parse(
    await readFile(
      join(
        root,
        "docs/validation/pi-package-runtime-hardening-disposition.json",
      ),
      "utf8",
    ),
  ) as {
    preservedBaselineFilesExtendedOnly: string[];
    taskAdditions: string[];
    currentChangedFiles: string[];
  };
  const gitLines = (args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" })
      .split(/\r?\n/)
      .filter(Boolean);
  const knownFiles = new Set(
    gitLines(["ls-files", "--cached", "--others", "--exclude-standard"]),
  );
  const recorded = [...disposition.currentChangedFiles].sort();
  assert.equal(new Set(recorded).size, recorded.length);
  for (const file of recorded) assert.equal(knownFiles.has(file), true, file);
  assert.deepEqual(
    [
      ...new Set([
        ...disposition.preservedBaselineFilesExtendedOnly,
        ...disposition.taskAdditions,
      ]),
    ].sort(),
    recorded,
  );
  const serialized = JSON.stringify(disposition);
  assert.doesNotMatch(
    serialized,
    /BEGIN (?:PATCH|PRIVATE KEY)|(?:api[_-]?key|auth|token|secret)\s*[:=]\s*[^\s]/i,
  );
});

test("package tool schemas expose enums and portable RPC inventory is explicit", () => {
  const tools: Record<string, any> = {};
  const api = {
    registerTool(tool: any) {
      tools[tool.name] = tool;
    },
    registerCommand() {},
    registerShortcut() {},
    on() {},
    events: {
      on() {
        return () => {};
      },
      emit() {},
    },
  };
  conductorExtension(api as never);
  goalExtension(api as never);
  engineeringControllerExtension(api as never);
  developerBoardExtension(api as never);
  for (const name of [
    "conductor",
    "goal_gate",
    "engineering_gate",
    "developer_board",
  ]) {
    const serialized = JSON.stringify(tools[name].parameters);
    assert.match(serialized, /"enum"/);
    assert.doesNotMatch(serialized, /"anyOf"/);
  }
  const inventory = requiredCommandsForPortableRuntime(true);
  for (const expected of [
    "goal",
    "conductor",
    "developer-board",
    "developer-queue",
    "memory-skills",
    "memory-index-sessions",
    "memory-consolidate",
    "skill:goal",
    "skill:prompt-writing-council",
    "write-gold-prompt",
  ]) {
    assert.equal(inventory.includes(expected), true, expected);
  }
  assert.equal(new Set(inventory).size, inventory.length);
});
