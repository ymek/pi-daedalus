import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

type Command = { handler: (args: string, ctx: unknown) => Promise<void> };
type Gate = {
  execute: (
    id: string,
    input: Record<string, unknown>,
    signal: AbortSignal | undefined,
    update: undefined,
    ctx: unknown,
  ) => Promise<{ details: { state: Record<string, unknown> } }>;
};

let importCounter = 0;
let agentDir: string;

async function repository(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "pi-approval-test-"));
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "tests@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "Tests"], { cwd });
  await writeFile(join(cwd, "tracked.txt"), "baseline\n");
  execFileSync("git", ["add", "tracked.txt"], { cwd });
  execFileSync("git", ["commit", "-qm", "baseline"], { cwd });
  return cwd;
}

async function harness(cwd: string, confirm = true) {
  importCounter += 1;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const module = await import(
    `../extensions/engineering-controller/index.ts?approval=${importCounter}`
  );
  const commands: Record<string, Command> = {};
  const handlers: Record<string, (...args: unknown[]) => unknown> = {};
  const shortcuts: Record<
    string,
    { description?: string; handler: (ctx: unknown) => Promise<void> | void }
  > = {};
  const entries: Array<{ type: string; customType?: string; data?: unknown }> =
    [];
  const messages: string[] = [];
  const systemPrompts: string[] = [];
  const statuses = new Map<string, string | undefined>();
  const notices: string[] = [];
  let gate: Gate | undefined;

  module.default({
    registerCommand(name: string, command: Command) {
      commands[name] = command;
    },
    registerShortcut(shortcut: string, options: (typeof shortcuts)[string]) {
      shortcuts[shortcut] = options;
    },
    registerTool(tool: Gate & { name: string }) {
      if (tool.name === "engineering_gate") gate = tool;
    },
    on(name: string, handler: (...args: unknown[]) => unknown) {
      handlers[name] = handler;
    },
    appendEntry(type: string, data: Record<string, unknown>) {
      entries.push({
        type: "custom",
        customType: type,
        data: structuredClone(data),
      });
    },
    sendUserMessage(message: string) {
      messages.push(message);
    },
    sendMessage(message: { content: string }) {
      messages.push(message.content);
    },
    setSessionName() {},
  } as never);

  const ctx = {
    cwd,
    hasUI: true,
    isIdle: () => true,
    sessionManager: {
      getEntries: () => entries,
      getLeafId: (() => {
        let tick = 0;
        return () => `leaf-${(tick += 1).toString().padStart(4, "0")}`;
      })(),
    },
    ui: {
      confirm: async () => confirm,
      notify: (message: string) => notices.push(message),
      setStatus(key: string, value: string | undefined) {
        statuses.set(key, value);
      },
    },
  };
  assert.ok(gate);
  return {
    module,
    commands,
    shortcuts,
    handlers,
    gate: gate as Gate,
    entries,
    messages,
    systemPrompts,
    statuses,
    notices,
    ctx,
  };
}

async function freshAgentDir(): Promise<void> {
  agentDir = await mkdtemp(join(tmpdir(), "pi-prefs-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
}

function preferencesPath(): string {
  return join(agentDir, "engineering-stack-preferences.json");
}

test("approval mode defaults to manual with a visible footer status", async () => {
  await freshAgentDir();
  try {
    const cwd = await repository();
    const h = await harness(cwd);
    await h.handlers.session_start({ reason: "startup" }, h.ctx);
    assert.match(
      h.statuses.get("engineering-controller") ?? "",
      /approval:MANUAL/,
    );
    await h.commands["approval-mode"].handler("", h.ctx);
    assert.match(h.notices.at(-1) ?? "", /MANUAL|manual/);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test("command and Alt+Shift+Tab toggle persist auto approval", async () => {
  await freshAgentDir();
  try {
    const cwd = await repository();
    const h = await harness(cwd);
    assert.ok(h.shortcuts["alt+shift+tab"], "shortcut must be registered");
    await h.commands["approval-mode"].handler("on", h.ctx);
    assert.equal(
      JSON.parse(await readFile(preferencesPath(), "utf8")).approvalMode,
      "auto",
    );
    assert.match(
      h.statuses.get("engineering-controller") ?? "",
      /approval:AUTO/,
    );

    await h.shortcuts["alt+shift+tab"].handler(h.ctx);
    assert.equal(
      JSON.parse(await readFile(preferencesPath(), "utf8")).approvalMode,
      "manual",
    );
    assert.match(
      h.statuses.get("engineering-controller") ?? "",
      /approval:MANUAL/,
    );

    // Malformed preference files fall back to manual instead of crashing.
    await h.commands["approval-mode"].handler("on", h.ctx);
    await writeFile(preferencesPath(), "{ not json", "utf8");
    const reloaded = await harness(cwd);
    await reloaded.handlers.session_start({ reason: "resume" }, reloaded.ctx);
    assert.match(
      reloaded.statuses.get("engineering-controller") ?? "",
      /approval:MANUAL/,
    );
  } finally {
    await rm(agentDir, { recursive: true, force: true });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test("auto mode approves controller plans while audit stays read-only", async () => {
  await freshAgentDir();
  try {
    const cwd = await repository();
    const h = await harness(cwd, false);
    await h.commands["approval-mode"].handler("on", h.ctx);

    await h.commands.engineer.handler("--mode=direct Auto task", h.ctx);
    const approved = await h.gate.execute(
      "gate",
      { action: "plan_ready", summary: "auto plan" },
      undefined,
      undefined,
      h.ctx,
    );
    assert.equal(approved.details.state.planApproved, true);
    assert.equal(approved.details.state.status, "running");

    // Audit mode never gains mutation authority even with auto approval on.
    const audit = await harness(cwd, false);
    await audit.commands["approval-mode"].handler("on", audit.ctx);
    await audit.commands["engineer-audit"].handler("Audit only", audit.ctx);
    const blocked = await audit.handlers.tool_call(
      {
        toolCallId: "unsafe",
        toolName: "bash",
        input: { command: "printf bad > tracked.txt" },
      },
      audit.ctx,
    );
    assert.equal((blocked as { block?: boolean }).block, true);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test("manual compatibility preference never blocks a completed plan", async () => {
  await freshAgentDir();
  try {
    const cwd = await repository();
    const h = await harness(cwd, false);
    await h.commands.engineer.handler("--mode=direct Manual task", h.ctx);
    await h.gate.execute(
      "gate",
      { action: "plan_ready", summary: "manual plan" },
      undefined,
      undefined,
      h.ctx,
    );
    const latest = [...h.entries]
      .reverse()
      .find(
        (entry) => entry.customType === "elite-engineering-controller-state",
      )?.data as {
      status?: string;
      approvalReason?: string;
      planApproved?: boolean;
      phase?: string;
    };
    assert.equal(latest?.status, "running");
    assert.equal(latest?.planApproved, true);
    assert.equal(latest?.phase, "implementation");
    assert.equal(latest?.approvalReason, undefined);

    // Non-controller turns get the concise auto policy only when enabled.
    await h.commands["approval-mode"].handler("on", h.ctx);
    const injected = (await h.handlers.before_agent_start(
      { systemPrompt: "base prompt" },
      h.ctx,
    )) as { systemPrompt?: string } | undefined;
    assert.match(String(injected?.systemPrompt ?? ""), /auto-approval is ON/i);
    assert.match(String(injected?.systemPrompt ?? ""), /unchanged/i);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
    delete process.env.PI_CODING_AGENT_DIR;
  }
});
