import assert from "node:assert/strict";
import test from "node:test";
import setupReconciler from "../extensions/setup-reconciler/index.ts";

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
) {
  const handlers: Record<string, (...args: any[]) => any> = {};
  const calls: Array<{ command: string; args: string[] }> = [];
  setupReconciler({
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
  } as never);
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
  const h = harness();
  const c = context();
  await h.handlers.session_start({ reason: "startup" }, c.ctx);
  await h.handlers.session_start({ reason: "reload" }, c.ctx);
  assert.equal(h.calls.length, 1);
  assert.match(
    h.calls[0]?.args.join(" ") ?? "",
    /bootstrap-pi\.mjs --apply --skip-install/,
  );
  assert.equal(c.statuses.get("setup-reconciler"), "setup:OK");
  assert.match(c.notices[0] ?? "", /settings changed/i);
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
