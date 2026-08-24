import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeNewGoal } from "../extensions/goal/state.ts";
import {
  goalSessionStatePath,
  parseGoalFrontmatter,
} from "../extensions/shared/continuation.ts";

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

type Harness = {
  commands: Record<string, Command>;
  handlers: Record<string, (...args: unknown[]) => unknown>;
  events: Record<string, (value: unknown) => unknown>;
  gate: Gate;
  entries: Array<{ type: string; data: Record<string, unknown> }>;
  messages: string[];
  messageOptions: Array<Record<string, unknown> | undefined>;
  notices: string[];
  ctx: Record<string, unknown>;
};

let importCounter = 0;

async function repository(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "pi-controller-test-"));
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "tests@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "Tests"], { cwd });
  await writeFile(join(cwd, "tracked.txt"), "baseline\n");
  execFileSync("git", ["add", "tracked.txt"], { cwd });
  execFileSync("git", ["commit", "-qm", "baseline"], { cwd });
  return cwd;
}

async function harness(
  cwd: string,
  confirm = true,
  initialEntries: unknown[] = [],
): Promise<Harness> {
  importCounter += 1;
  const module = await import(
    `../extensions/engineering-controller/index.ts?test=${importCounter}`
  );
  const commands: Record<string, Command> = {};
  const handlers: Harness["handlers"] = {};
  const events: Harness["events"] = {};
  const entries: Harness["entries"] = [];
  const messages: string[] = [];
  const messageOptions: Array<Record<string, unknown> | undefined> = [];
  const notices: string[] = [];
  let gate: Gate | undefined;

  module.default({
    registerCommand(name: string, command: Command) {
      commands[name] = command;
    },
    registerShortcut() {},
    registerTool(tool: Gate & { name: string }) {
      if (tool.name === "engineering_gate") gate = tool;
    },
    on(name: string, handler: Harness["handlers"][string]) {
      handlers[name] = handler;
    },
    events: {
      on(name: string, handler: (value: unknown) => unknown) {
        events[name] = handler;
        return () => delete events[name];
      },
    },
    appendEntry(type: string, data: Record<string, unknown>) {
      entries.push({ type, data: structuredClone(data) });
    },
    sendUserMessage(message: string, options?: Record<string, unknown>) {
      messages.push(message);
      messageOptions.push(options);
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
      getEntries: () => initialEntries,
      getSessionFile: () => "/tmp/controller-session.jsonl",
      getSessionId: () => "controller-session",
      getLeafId: (() => {
        let tick = 0;
        return () => `leaf-${(tick += 1).toString().padStart(4, "0")}`;
      })(),
    },
    ui: {
      confirm: async () => confirm,
      notify: (message: string) => notices.push(message),
      setStatus() {},
    },
  };
  assert.ok(gate);
  return {
    commands,
    handlers,
    events,
    gate,
    entries,
    messages,
    messageOptions,
    notices,
    ctx,
  };
}

async function gate(
  h: Harness,
  action: string,
  fields: Record<string, unknown> = {},
) {
  return h.gate.execute(
    "gate",
    { action, summary: `${action} evidence`, ...fields },
    undefined,
    undefined,
    h.ctx,
  );
}

test("direct mode uses risk-scaled gates and tracks actual source changes once", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler("--mode=direct Implement safely", h.ctx);
    await gate(h, "plan_ready");

    await h.handlers.tool_call(
      {
        toolCallId: "edit-1",
        toolName: "edit",
        input: { path: "tracked.txt" },
      },
      h.ctx,
    );
    await writeFile(join(cwd, "tracked.txt"), "changed\n");
    await h.handlers.tool_result(
      { toolCallId: "edit-1", toolName: "edit", isError: false },
      h.ctx,
    );

    const implemented = await gate(h, "implementation_complete", {
      sourceChanged: true,
    });
    assert.equal(implemented.details.state.sourceRevision, 1);
    await gate(h, "aggregate_validation_passed", {
      evidence: [{ summary: "tests", command: "npm test", exitCode: 0 }],
    });
    await gate(h, "double_check_passed", {
      evidence: [{ summary: "review", reviewer: "fresh-reviewer" }],
    });
    const passed = await gate(h, "pass", { unresolvedCritical: 0 });
    assert.equal(passed.details.state.status, "pass");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("dirty swarm downgrades mutation to one serial shared writer", async () => {
  const cwd = await repository();
  try {
    await writeFile(join(cwd, "unrelated-user-work.txt"), "preserve\n");
    const h = await harness(cwd);
    await h.commands.engineer.handler(
      "--mode=swarm --writer-lanes=3 Parallel implementation",
      h.ctx,
    );
    const state = h.entries.at(-1)?.data;
    assert.equal(state?.mode, "team");
    assert.equal(state?.expectedWriterLanes, 1);
    assert.match(h.notices.join("\n"), /downgraded.*serial shared-workspace/i);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("swarm acceptance requires every declared writer lane", async () => {
  const cwd = await repository();
  try {
    const artifactRoot = join(cwd, "subagent-artifacts");
    const handoffDir = join(artifactRoot, "handoffs");
    const patchDir = join(artifactRoot, "worktree-diffs");
    await mkdir(handoffDir, { recursive: true });
    await mkdir(patchDir, { recursive: true });
    const handoffA = join(handoffDir, "handoff-a.json");
    const handoffB = join(handoffDir, "handoff-b.json");
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf8",
    }).trim();
    const handoff = (runId: string, patchPath: string) =>
      JSON.stringify({
        version: 1,
        runId,
        mode: "single",
        source: "foreground",
        cwd,
        groups: [
          {
            baseCommit,
            repoRoot: cwd,
            children: [
              {
                status: "completed",
                agent: "software-implementer",
                sessionPath: `/tmp/${runId}.jsonl`,
                patch: {
                  changed: true,
                  path: patchPath,
                  branch: `pi-parallel-${runId}`,
                  filesChanged: 1,
                },
              },
            ],
          },
        ],
        cleanup: { state: "complete" },
      });
    const h = await harness(cwd);
    await h.commands.engineer.handler(
      "--mode=swarm --writer-lanes=2 Parallel implementation",
      h.ctx,
    );
    const patchA = join(patchDir, "run-a.patch");
    const patchB = join(patchDir, "run-b.patch");
    await writeFile(patchA, "patch-a\n");
    await writeFile(patchB, "patch-b\n");
    await writeFile(handoffA, handoff("run-a", patchA));
    await writeFile(handoffB, handoff("run-b", patchB));
    await gate(h, "plan_ready");
    await gate(h, "implementation_complete");
    await assert.rejects(
      gate(h, "lane_acceptance_passed", {
        evidence: [
          {
            summary: "lane a",
            laneId: "a",
            reviewer: "reviewer-a",
            artifact: handoffA,
            runId: "run-a",
          },
        ],
      }),
      /2 writer lanes/,
    );
    await assert.rejects(
      gate(h, "lane_acceptance_passed", {
        evidence: [
          {
            summary: "lane a",
            laneId: "a",
            reviewer: "reviewer-a",
            artifact: handoffA,
            runId: "run-a",
          },
          {
            summary: "lane b",
            laneId: "b",
            reviewer: "reviewer-b",
            artifact: handoffA,
            runId: "run-a",
          },
        ],
      }),
      /2 writer lanes/,
    );
    const accepted = await gate(h, "lane_acceptance_passed", {
      evidence: [
        {
          summary: "lane a",
          laneId: "a",
          reviewer: "reviewer-a",
          artifact: handoffA,
          runId: "run-a",
        },
        {
          summary: "lane b",
          laneId: "b",
          reviewer: "reviewer-b",
          artifact: handoffB,
          runId: "run-b",
        },
      ],
    });
    assert.equal(accepted.details.state.laneAcceptancePassed, true);
    assert.equal(accepted.details.state.phase, "integration");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("swarm rejects zero or single writer lane declarations", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler(
      "--mode=swarm --writer-lanes=0 Invalid swarm",
      h.ctx,
    );
    assert.match(h.notices.at(-1) ?? "", /requires --writer-lanes=2\.\.4/);
    assert.equal(h.messages.length, 0);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("audit mode passes without fake implementation or integration gates", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands["engineer-audit"].handler(
      "--approval=read-only Audit safely",
      h.ctx,
    );
    await gate(h, "plan_ready");
    await gate(h, "lane_acceptance_passed", {
      evidence: [{ summary: "audit manifest", reviewer: "audit-reviewer" }],
    });
    await gate(h, "double_check_passed", {
      evidence: [{ summary: "final review", reviewer: "final-reviewer" }],
    });
    const passed = await gate(h, "pass");
    assert.equal(passed.details.state.status, "pass");
    assert.equal(passed.details.state.implementationComplete, true);
    assert.equal(passed.details.state.integrationComplete, false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("read-only planning allows inspection Bash and blocks mutation Bash", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler(
      "--mode=audit --approval=read-only Inspect",
      h.ctx,
    );
    const allowed = await h.handlers.tool_call(
      {
        toolCallId: "safe",
        toolName: "bash",
        input: { command: "git status --short" },
      },
      h.ctx,
    );
    const blocked = await h.handlers.tool_call(
      {
        toolCallId: "unsafe",
        toolName: "bash",
        input: { command: "printf bad > tracked.txt" },
      },
      h.ctx,
    );
    const navigation = await h.handlers.tool_call(
      {
        toolCallId: "hover",
        toolName: "lsp_navigation",
        input: { operation: "hover", path: "tracked.txt" },
      },
      h.ctx,
    );
    const rename = await h.handlers.tool_call(
      {
        toolCallId: "rename",
        toolName: "lsp_navigation",
        input: { operation: "rename", path: "tracked.txt" },
      },
      h.ctx,
    );
    const astReplace = await h.handlers.tool_call(
      {
        toolCallId: "ast-replace",
        toolName: "ast_grep_replace",
        input: { path: "tracked.txt" },
      },
      h.ctx,
    );
    const unscoped = await h.handlers.tool_call(
      {
        toolCallId: "ctx-execute",
        toolName: "ctx_execute",
        input: { language: "shell", code: "touch escaped.txt" },
      },
      h.ctx,
    );
    assert.equal(allowed, undefined);
    assert.equal(navigation, undefined);
    for (const denied of [blocked, rename, astReplace, unscoped])
      assert.equal((denied as { block?: boolean }).block, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("read-only controller rejects mutating branch and tag forms", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler(
      "--mode=audit --approval=read-only Inspect",
      h.ctx,
    );
    for (const command of [
      "git branch -d merged",
      "git branch -M renamed",
      "git tag -d release",
      "git tag release",
      "git diff --output=/tmp/diff",
      "git -c diff.external=/tmp/program diff --ext-diff",
    ]) {
      const result = await h.handlers.tool_call(
        { toolCallId: command, toolName: "bash", input: { command } },
        h.ctx,
      );
      assert.equal((result as { block?: boolean }).block, true, command);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("controller queues kickoff while Pi is busy", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    h.ctx.isIdle = () => false;
    await h.commands.engineer.handler("--mode=direct Busy kickoff", h.ctx);
    assert.equal(h.messages.length, 1);
    assert.equal(h.messageOptions[0]?.deliverAs, "followUp");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("invalid controller flags fail visibly instead of being swallowed", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler(
      "--mode=warp --approval=manual Task",
      h.ctx,
    );
    assert.equal(h.messages.length, 0);
    assert.match(h.notices[0] ?? "", /Unsupported mode/);
    assert.match(h.notices[0] ?? "", /Unsupported approval mode/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("one settled cycle without phase, evidence, or source progress stops", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler("--mode=direct Task", h.ctx);
    await h.handlers.agent_settled({}, h.ctx);
    const latest = h.entries.at(-1)?.data;
    assert.equal(latest?.status, "failed_budget");
    assert.equal(latest?.stalledCycles, 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("duplicate settled delivery advances only one cycle", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    let leafValue = "leaf-dup";
    (h.ctx.sessionManager as { getLeafId: () => string }).getLeafId = () =>
      leafValue;
    await h.commands.engineer.handler("--mode=direct Task", h.ctx);
    await h.handlers.agent_settled({}, h.ctx);
    await h.handlers.agent_settled({}, h.ctx);
    await h.handlers.agent_settled({}, h.ctx);
    leafValue = "leaf-next";
    await h.handlers.agent_settled({}, h.ctx);
    const latest = h.entries.at(-1)?.data;
    assert.equal(latest?.cycle, 1);
    assert.equal(latest?.status, "failed_budget");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("PASS detects source changes that occur after validation", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler("--mode=direct Task", h.ctx);
    await gate(h, "plan_ready");
    await gate(h, "implementation_complete", { sourceChanged: false });
    await gate(h, "aggregate_validation_passed", {
      evidence: [{ summary: "tests", command: "npm test", exitCode: 0 }],
    });
    await gate(h, "double_check_passed", {
      evidence: [{ summary: "review", reviewer: "reviewer" }],
    });
    await writeFile(join(cwd, "tracked.txt"), "changed after validation\n");
    await assert.rejects(() => gate(h, "pass"), /PASS rejected/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a session-scoped active goal blocks a second controller loop", async () => {
  const cwd = await repository();
  try {
    await writeNewGoal(
      cwd,
      "Keep one completion authority",
      "/tmp/controller-session.jsonl",
    );
    const h = await harness(cwd);
    await h.commands.engineer.handler("--mode=direct Competing task", h.ctx);
    assert.equal(h.messages.length, 0);
    assert.match(h.notices.join("\n"), /active \/goal owns/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a foreign session's active goal blocks a repository controller", async () => {
  const cwd = await repository();
  try {
    await writeNewGoal(cwd, "Foreign repository owner", "/tmp/foreign-session.jsonl");
    const h = await harness(cwd);
    await h.commands.engineer.handler("--mode=direct Competing task", h.ctx);
    assert.equal(h.messages.length, 0);
    assert.match(h.notices.join("\n"), /Another Pi session's active \/goal owns this repository/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("default and explicit engineering goal entry points create one owned /goal", async () => {
  for (const [entryPoint, args] of [
    ["engineer-goal", "Finish every gate"],
    ["engineer", "--mode=goal Finish every gate"],
    ["engineer", "Finish every gate"],
  ] as const) {
    const cwd = await repository();
    try {
      const h = await harness(cwd);
      await h.commands[entryPoint].handler(args, h.ctx);

      const state = await readFile(
        goalSessionStatePath(cwd, "/tmp/controller-session.jsonl"),
        "utf8",
      );
      const fields = parseGoalFrontmatter(state);
      assert.equal(fields.conversation_id, "/tmp/controller-session.jsonl");
      assert.equal(fields.phase, "intake");
      assert.equal(
        h.entries.filter(
          (entry) => entry.type === "elite-engineering-controller-state",
        ).length,
        0,
      );
      assert.equal(h.messages.length, 1);
      assert.match(h.messages[0] ?? "", /\/goal started/);
      assert.doesNotMatch(
        h.messages[0] ?? "",
        /SYSTEM GOAL RUNTIME|ELITE ENGINEERING CONTROLLER IS ACTIVE/,
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
});

test("engineering goal mode rejects a non-Git workspace before creating state", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-controller-non-git-"));
  try {
    const h = await harness(cwd);
    await h.commands["engineer-goal"].handler("Track source safely", h.ctx);
    assert.equal(h.messages.length, 0);
    assert.match(h.notices.join("\n"), /Git repository.*current Pi workspace/i);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("new user instructions join the active controller task list", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler(
      "--mode=direct Finish the primary task",
      h.ctx,
    );
    await h.handlers.input(
      {
        source: "interactive",
        text: "Also update the migration documentation",
      },
      h.ctx,
    );

    const queued = h.entries.at(-1)?.data as {
      status?: string;
      phase?: string;
      queuedTasks?: Array<{
        id: string;
        text: string;
        receivedAt: number;
        status: string;
      }>;
    };
    assert.equal(queued.status, "running");
    assert.equal(queued.phase, "planning");
    assert.deepEqual(
      queued.queuedTasks?.map(({ text, status }) => ({ text, status })),
      [{ text: "Also update the migration documentation", status: "pending" }],
    );

    const prompt = await h.handlers.before_agent_start({
      systemPrompt: "base",
    });
    assert.match(
      (prompt as { systemPrompt?: string }).systemPrompt ?? "",
      /Finish the primary task/,
    );
    assert.match(
      (prompt as { systemPrompt?: string }).systemPrompt ?? "",
      /Also update the migration documentation/,
    );

    const taskId = queued.queuedTasks![0]!.id;
    await gate(h, "plan_ready");
    await assert.rejects(gate(h, "pass"), /Additive tasks are not proven/);
    await gate(h, "task_complete", {
      taskIds: [taskId],
      evidence: [
        { summary: "documentation verified", command: "npm test", exitCode: 0 },
      ],
    });
    const proven = h.entries.at(-1)?.data as {
      queuedTasks?: Array<{ id: string; status: string }>;
    };
    assert.deepEqual(proven.queuedTasks, [
      { ...queued.queuedTasks![0], status: "proven" },
    ]);

    await h.handlers.input(
      { source: "interactive", text: "Stop the current task" },
      h.ctx,
    );
    const stopped = h.entries.at(-1)?.data as {
      status?: string;
      phase?: string;
    };
    assert.equal(stopped.status, "blocked");
    assert.equal(stopped.phase, "operator-stopped");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("blocked tasks cannot be silently replaced", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler("--mode=direct First task", h.ctx);
    await gate(h, "blocked");
    await h.commands.engineer.handler("--mode=direct Replacement", h.ctx);
    assert.equal(h.messages.length, 1);
    assert.match(h.notices.at(-1) ?? "", /active or awaiting resolution/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("controller fingerprint hashes same-size large untracked byte changes", async () => {
  const cwd = await repository();
  try {
    const module = await import(
      `../extensions/engineering-controller/index.ts?fingerprint=${Date.now()}`
    );
    const path = join(cwd, "large-untracked.bin");
    await writeFile(path, Buffer.alloc(17 * 1024 * 1024, 1));
    const before = module.sourceFingerprint(cwd);
    await writeFile(path, Buffer.alloc(17 * 1024 * 1024, 2));
    const after = module.sourceFingerprint(cwd);
    assert.ok(before);
    assert.ok(after);
    assert.notEqual(before, after);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("resume cannot bypass pending plan approval", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd, false);
    await h.commands.engineer.handler("--mode=direct Task", h.ctx);
    await gate(h, "plan_ready");
    await h.commands["engineering-resume"].handler("pretend approved", h.ctx);
    assert.match(h.notices.at(-1) ?? "", /engineering-approve-plan/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
