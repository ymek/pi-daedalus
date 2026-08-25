import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import setupReconciler, {
  loadedPackageSourceMismatch,
} from "../extensions/setup-reconciler/index.ts";

function harness(
  outcomes: Array<
    { code: number; stdout?: string; stderr?: string } | Error
  > = [
    {
      code: 0,
      stdout: JSON.stringify({ settingsChanged: true }),
      stderr: "",
    },
  ],
  dependencies: {
    agentDir?: string;
    loadedPackageRoot?: string;
    bootstrapRoot?: string;
  } = {},
) {
  const handlers: Record<string, (...args: any[]) => any> = {};
  const calls: Array<{ command: string; args: string[] }> = [];
  setupReconciler(
    {
      on(name: string, handler: (...args: any[]) => any) {
        handlers[name] = handler;
      },
      async exec(command: string, args: string[]) {
        calls.push({ command, args });
        const outcome = outcomes.shift() ?? {
          code: 0,
          stdout: JSON.stringify({ settingsChanged: false }),
          stderr: "",
        };
        if (outcome instanceof Error) throw outcome;
        return { ...outcome, killed: false };
      },
    } as never,
    {
      agentDir:
        dependencies.agentDir ??
        join(tmpdir(), `pi-setup-harness-${randomUUID()}`),
      ...dependencies,
    },
  );
  return { handlers, calls };
}

function context() {
  const statuses = new Map<string, string>();
  const notices: string[] = [];
  return {
    ctx: {
      ui: {
        setStatus(key: string, value: string) {
          statuses.set(key, value);
        },
        notify(message: string) {
          notices.push(message);
        },
      },
    },
    statuses,
    notices,
  };
}

test("parent startup reconciles profile settings exactly once", async () => {
  delete process.env.PI_SUBAGENT_CHILD;
  const isolatedAgentDir = await mkdtemp(join(tmpdir(), "pi-setup-isolated-"));
  const h = harness(undefined, { agentDir: isolatedAgentDir });
  const c = context();
  try {
    await h.handlers.session_start({ reason: "startup" }, c.ctx);
    await h.handlers.session_start({ reason: "reload" }, c.ctx);
    assert.equal(h.calls.length, 1);
    assert.match(
      h.calls[0]?.args.join(" ") ?? "",
      /bootstrap-pi\.mjs --apply --skip-install --preserve-packages/,
    );
    assert.equal(c.statuses.get("setup-reconciler"), "setup:OK");
    assert.match(c.notices[0] ?? "", /settings changed/i);
  } finally {
    await rm(isolatedAgentDir, { recursive: true, force: true });
  }
});

test("a keybinding-only reconciliation requests one startup reload", async () => {
  delete process.env.PI_SUBAGENT_CHILD;
  const h = harness([
    {
      code: 0,
      stdout: JSON.stringify({ keybindingsChanged: true }),
      stderr: "",
    },
  ]);
  const c = context();
  await h.handlers.session_start({ reason: "startup" }, c.ctx);
  assert.equal(h.calls.length, 1);
  assert.match(c.notices[0] ?? "", /settings changed/i);
});

test("a reload-time keybinding change requests one additional reload", async () => {
  delete process.env.PI_SUBAGENT_CHILD;
  const h = harness([
    {
      code: 0,
      stdout: JSON.stringify({ keybindingsChanged: true }),
      stderr: "",
    },
  ]);
  const c = context();
  await h.handlers.session_start({ reason: "reload" }, c.ctx);
  assert.equal(h.calls.length, 1);
  assert.match(c.notices[0] ?? "", /once more/i);
});

test("failed and rejected reconciliation retries while concurrent startup shares one in-flight run", async () => {
  delete process.env.PI_SUBAGENT_CHILD;
  const h = harness([
    { code: 1, stderr: "nonzero" },
    new Error("exec rejected"),
    { code: 0, stdout: "applied" },
  ]);
  const c = context();
  await Promise.all([
    h.handlers.session_start({ reason: "startup" }, c.ctx),
    h.handlers.session_start({ reason: "reload" }, c.ctx),
  ]);
  assert.equal(
    h.calls.length,
    1,
    "concurrent startup must share the in-flight attempt",
  );
  assert.equal(c.statuses.get("setup-reconciler"), "setup:FAILED");
  await h.handlers.session_start({ reason: "reload" }, c.ctx);
  assert.equal(h.calls.length, 2, "nonzero execution must be retryable");
  await h.handlers.session_start({ reason: "reload" }, c.ctx);
  assert.equal(h.calls.length, 3, "rejected execution must be retryable");
  assert.equal(c.statuses.get("setup-reconciler"), "setup:OK");
  await h.handlers.session_start({ reason: "reload" }, c.ctx);
  assert.equal(h.calls.length, 3, "successful reconciliation is deduplicated");
});

test("stale loaded local package requests reload even when settings reconciliation is unchanged", async () => {
  delete process.env.PI_SUBAGENT_CHILD;
  const root = await mkdtemp(join(tmpdir(), "pi-setup-package-source-"));
  const agentDir = join(root, "agent");
  const loadedRoot = join(root, "loaded");
  const configuredRoot = join(root, "configured");
  try {
    await Promise.all([
      mkdir(agentDir, { recursive: true }),
      mkdir(loadedRoot, { recursive: true }),
      mkdir(configuredRoot, { recursive: true }),
    ]);
    const manifest = JSON.stringify({ name: "pi-developer-packages" });
    await Promise.all([
      writeFile(join(loadedRoot, "package.json"), manifest),
      writeFile(join(configuredRoot, "package.json"), manifest),
      writeFile(
        join(agentDir, "settings.json"),
        JSON.stringify({ packages: [configuredRoot] }),
      ),
    ]);
    assert.equal(
      loadedPackageSourceMismatch(agentDir, loadedRoot),
      true,
      "same package identity at a different configured path requires activation",
    );

    const h = harness([
      {
        code: 0,
        stdout: JSON.stringify({ settingsChanged: false }),
        stderr: "",
      },
    ], { agentDir, loadedPackageRoot: loadedRoot });
    const c = context();
    await h.handlers.session_start({ reason: "startup" }, c.ctx);
    assert.equal(c.statuses.get("setup-reconciler"), "setup:RELOAD");
    assert.match(c.notices[0] ?? "", /source differs.*\/reload/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the configured active local package does not request a reload", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-setup-active-source-"));
  const agentDir = join(root, "agent");
  const activeRoot = join(root, "active");
  try {
    await mkdir(agentDir, { recursive: true });
    await mkdir(activeRoot, { recursive: true });
    await writeFile(
      join(activeRoot, "package.json"),
      JSON.stringify({ name: "pi-developer-packages" }),
    );
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ packages: [activeRoot] }),
    );
    assert.equal(loadedPackageSourceMismatch(agentDir, activeRoot), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("subagent child processes never rewrite global settings", () => {
  process.env.PI_SUBAGENT_CHILD = "1";
  try {
    const h = harness();
    assert.equal(h.handlers.session_start, undefined);
    assert.equal(h.calls.length, 0);
  } finally {
    delete process.env.PI_SUBAGENT_CHILD;
  }
});
