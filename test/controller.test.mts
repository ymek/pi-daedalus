import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  sendMessageErrors: Error[];
  notices: string[];
  statusUpdates: Array<{ key: string; value: string | undefined }>;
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
  const sendMessageErrors: Error[] = [];
  const notices: string[] = [];
  const statusUpdates: Harness["statusUpdates"] = [];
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
      const error = sendMessageErrors.shift();
      if (error) throw error;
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
      setStatus(key: string, value: string | undefined) {
        statusUpdates.push({ key, value });
      },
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
    sendMessageErrors,
    notices,
    statusUpdates,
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

test("controlled direct mode permits bounded source mutation before planning evidence", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler("--mode=direct Investigate and repair", h.ctx);

    const edit = await h.handlers.tool_call(
      {
        toolCallId: "pre-plan-edit",
        toolName: "edit",
        input: { path: "tracked.txt" },
      },
      h.ctx,
    );
    const bash = await h.handlers.tool_call(
      {
        toolCallId: "pre-plan-bash",
        toolName: "bash",
        input: { command: "printf repaired > tracked.txt" },
      },
      h.ctx,
    );
    const unscoped = await h.handlers.tool_call(
      {
        toolCallId: "pre-plan-unscoped",
        toolName: "ctx_execute",
        input: { language: "shell", code: "touch escaped.txt" },
      },
      h.ctx,
    );

    assert.equal(edit, undefined);
    assert.equal(bash, undefined);
    assert.equal((unscoped as { block?: boolean }).block, true);
    await writeFile(join(cwd, "tracked.txt"), "repaired\n");
    await h.handlers.tool_result(
      { toolCallId: "pre-plan-edit", toolName: "edit", isError: false },
      h.ctx,
    );
    assert.equal(h.entries.at(-1)?.data.sourceRevision, 1);
    await assert.rejects(
      gate(h, "implementation_complete"),
      /before the plan is recorded/,
    );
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
    await gate(h, "implementation_complete", { sourceChanged: true });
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

test("one settled cycle without progress pauses continuation without failing", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler("--mode=direct Task", h.ctx);
    await h.handlers.agent_settled({}, h.ctx);
    const latest = h.entries.at(-1)?.data;
    assert.equal(latest?.status, "running");
    assert.equal(latest?.stalledCycles, 1);
    assert.equal(
      h.messages.length,
      1,
      "a stalled turn must not auto-wake forever",
    );

    await gate(h, "plan_ready");
    await h.handlers.agent_settled({}, h.ctx);
    const recovered = h.entries.at(-1)?.data;
    assert.equal(recovered?.status, "running");
    assert.equal(recovered?.stalledCycles, 0);
    assert.equal(h.messages.length, 2, "fresh evidence can resume continuation");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("continuation transport failure remains running and retryable", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler("--mode=direct Task", h.ctx);
    await gate(h, "plan_ready");
    h.sendMessageErrors.push(new Error("transport unavailable"));

    await h.handlers.agent_settled({}, h.ctx);

    const latest = h.entries.at(-1)?.data;
    assert.equal(latest?.status, "running");
    assert.equal(latest?.phase, "implementation");
    assert.equal(latest?.blocker, undefined);
    assert.match(h.notices.at(-1) ?? "", /remains pending.*retry/i);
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
    assert.equal(latest?.cycle, 2);
    assert.equal(latest?.status, "running");
    assert.equal(latest?.stalledCycles, 2);
    assert.equal(
      h.messages.length,
      1,
      "stalled cycles remain explicitly paused",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("continuation budget exhaustion is bounded and explicitly resumable", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler(
      "--mode=direct --max-cycles=1 Task",
      h.ctx,
    );
    await h.handlers.agent_settled({}, h.ctx);
    const bounded = h.entries.at(-1)?.data;
    assert.equal(bounded?.status, "blocked");
    assert.equal(bounded?.phase, "budget-attention-required");
    assert.equal(h.messages.length, 1);

    await h.commands["engineering-resume"].handler(
      "Reviewed current progress and supplied missing evidence",
      h.ctx,
    );
    const resumed = h.entries.at(-1)?.data;
    assert.equal(resumed?.status, "running");
    assert.equal(resumed?.phase, "resumed");
    assert.equal(h.messages.length, 2);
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

test("proof gates reject changed or unreadable source bytes before accepting evidence", async () => {
  const cwd = await repository();
  const shimDirectory = await mkdtemp(join(tmpdir(), "pi-controller-git-shim-"));
  const originalPath = process.env.PATH;
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler("--mode=direct Prove current bytes", h.ctx);
    await gate(h, "plan_ready");
    await gate(h, "implementation_complete", { sourceChanged: false });

    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const shim = join(shimDirectory, "git");
    await writeFile(
      shim,
      `#!/bin/sh\nif [ "$1" = "rev-parse" ]; then exec ${JSON.stringify(realGit)} "$@"; fi\nexit 71\n`,
    );
    await chmod(shim, 0o755);
    process.env.PATH = `${shimDirectory}:${originalPath ?? ""}`;
    await assert.rejects(
      () =>
        gate(h, "aggregate_validation_passed", {
          evidence: [{ summary: "tests", command: "npm test", exitCode: 0 }],
        }),
      /source fingerprint unavailable/i,
    );

    process.env.PATH = originalPath;
    await writeFile(join(cwd, "tracked.txt"), "changed before validation\n");
    await assert.rejects(
      () =>
        gate(h, "aggregate_validation_passed", {
          evidence: [{ summary: "stale tests", command: "npm test", exitCode: 0 }],
        }),
      /repository bytes changed|prior evidence was invalidated/i,
    );
    const invalidated = h.entries.at(-1)?.data;
    assert.equal(invalidated?.implementationComplete, false);
    assert.equal(invalidated?.aggregateValidationPassed, false);
    assert.equal(invalidated?.phase, "implementation");

    await gate(h, "implementation_complete", { sourceChanged: true });
    await gate(h, "aggregate_validation_passed", {
      evidence: [{ summary: "fresh tests", command: "npm test", exitCode: 0 }],
    });
    await gate(h, "double_check_passed", {
      evidence: [{ summary: "fresh review", reviewer: "reviewer" }],
    });

    process.env.PATH = `${shimDirectory}:${originalPath ?? ""}`;
    await assert.rejects(() => gate(h, "pass"), /PASS rejected.*fingerprint unavailable/i);
    assert.equal(h.entries.at(-1)?.data.status, "running");
  } finally {
    process.env.PATH = originalPath;
    await rm(cwd, { recursive: true, force: true });
    await rm(shimDirectory, { recursive: true, force: true });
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

test("a foreign session's active goal does not block this session's controller", async () => {
  const cwd = await repository();
  try {
    await writeNewGoal(cwd, "Foreign session goal", "/tmp/foreign-session.jsonl");
    const h = await harness(cwd);
    await h.commands.engineer.handler("--mode=direct Independent task", h.ctx);
    assert.equal(h.messages.length, 1);
    assert.doesNotMatch(h.notices.join("\n"), /Another Pi session's active \/goal owns this repository/);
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

test("two live controller sessions each deliver their own /engineer kickoff", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    const ctxA = h.ctx;
    const ctxB = {
      ...h.ctx,
      sessionManager: {
        getEntries: () => [],
        getSessionFile: () => "/tmp/controller-session-b.jsonl",
        getSessionId: () => "controller-session-b",
        getLeafId: () => "controller-b-leaf",
      },
    };
    await h.handlers.session_start({}, ctxA);
    await h.handlers.session_start({}, ctxB);

    await h.commands.engineer.handler("A goal", ctxA);
    await h.commands.engineer.handler("B goal", ctxB);

    assert.equal(h.messages.length, 2);
    assert.ok(h.messages.every((message) => message.includes("/goal started")));
    assert.equal(
      parseGoalFrontmatter(
        await readFile(goalSessionStatePath(cwd, "/tmp/controller-session.jsonl"), "utf8"),
      ).conversation_id,
      "/tmp/controller-session.jsonl",
    );
    assert.equal(
      parseGoalFrontmatter(
        await readFile(goalSessionStatePath(cwd, "/tmp/controller-session-b.jsonl"), "utf8"),
      ).conversation_id,
      "/tmp/controller-session-b.jsonl",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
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

    const prompt = await h.handlers.before_agent_start(
      { systemPrompt: "base" },
      h.ctx,
    );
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

test("controller preserves subagent concurrency chosen by the caller or tool default", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler("--mode=direct Delegate safely", h.ctx);
    const explicitAsync: Record<string, unknown> = {
      agent: "reviewer",
      task: "Review independently",
      async: true,
    };
    await h.handlers.tool_call(
      { toolName: "subagent", toolCallId: "async", input: explicitAsync },
      h.ctx,
    );
    assert.equal(explicitAsync.async, true);

    const defaultConcurrency: Record<string, unknown> = {
      agent: "reviewer",
      task: "Use the tool default",
    };
    await h.handlers.tool_call(
      { toolName: "subagent", toolCallId: "default", input: defaultConcurrency },
      h.ctx,
    );
    assert.equal(Object.hasOwn(defaultConcurrency, "async"), false);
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

test("controller fingerprints exclude tracked runtime state but include large tracked source bytes", async () => {
  const cwd = await repository();
  try {
    const module = await import(
      `../extensions/engineering-controller/index.ts?runtime-fingerprint=${Date.now()}`,
    );
    const runtime = join(cwd, ".pi", "developer", "state.json");
    await mkdir(join(cwd, ".pi", "developer"), { recursive: true });
    await writeFile(runtime, "one\n");
    execFileSync("git", ["add", ".pi/developer/state.json"], { cwd });
    execFileSync("git", ["commit", "-qm", "tracked runtime"], { cwd });
    const runtimeBefore = module.sourceFingerprint(cwd);
    await writeFile(runtime, "two\n");
    assert.equal(module.sourceFingerprint(cwd), runtimeBefore);

    const source = join(cwd, "large-tracked.bin");
    await writeFile(source, Buffer.alloc(2 * 1024 * 1024, 1));
    execFileSync("git", ["add", "large-tracked.bin"], { cwd });
    execFileSync("git", ["commit", "-qm", "large tracked baseline"], { cwd });
    const before = module.sourceFingerprint(cwd);
    await writeFile(source, Buffer.alloc(17 * 1024 * 1024, 2));
    const after = module.sourceFingerprint(cwd);
    assert.ok(before);
    assert.ok(after);
    assert.notEqual(before, after);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("controller non-Git fingerprints ignore runtime paths and retain source bytes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-controller-nongit-"));
  try {
    const module = await import(
      `../extensions/engineering-controller/index.ts?nongit-fingerprint=${Date.now()}`,
    );
    await mkdir(join(cwd, ".pi", "runs"), { recursive: true });
    await writeFile(join(cwd, ".pi", "runs", "state.json"), "one\n");
    const beforeRuntime = module.sourceFingerprint(cwd);
    await writeFile(join(cwd, ".pi", "runs", "state.json"), "two\n");
    assert.equal(module.sourceFingerprint(cwd), beforeRuntime);
    await writeFile(join(cwd, "source.txt"), "one\n");
    const beforeSource = module.sourceFingerprint(cwd);
    await writeFile(join(cwd, "source.txt"), "two\n");
    assert.notEqual(module.sourceFingerprint(cwd), beforeSource);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("plan completion progresses without manual approval", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd, false);
    await h.commands.engineer.handler("--mode=direct Task", h.ctx);
    const planned = await gate(h, "plan_ready");
    assert.equal(planned.details.state.planApproved, true);
    assert.equal(planned.details.state.status, "running");
    assert.equal(planned.details.state.phase, "implementation");
    assert.equal(h.notices.some((notice) => /approve/i.test(notice)), false);
    await h.commands["engineering-resume"].handler("pretend approved", h.ctx);
    assert.match(h.notices.at(-1) ?? "", /No resumable/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("restore migrates a legacy pending plan without corrupting state", async () => {
  const cwd = await repository();
  try {
    const original = await harness(cwd);
    await original.commands.engineer.handler(
      "--mode=direct Legacy task",
      original.ctx,
    );
    const legacy = structuredClone(original.entries.at(-1)?.data ?? {});
    Object.assign(legacy, {
      status: "requires_approval",
      phase: "plan-approval",
      planApproved: false,
      approvalReason: "plan",
      blocker: "Awaiting manual approval.",
      cycle: 24,
      maxCycles: 24,
      startedAt: 1,
      stalledCycles: 4,
      lastSettledLeaf: "legacy-settled-leaf",
      sourceRevision: 2,
      queuedTasks: [
        {
          id: "legacy-additive",
          text: "Preserve the additive requirement",
          receivedAt: 123,
          status: "pending",
        },
      ],
    });
    const historicalEntry = structuredClone(legacy);
    const restored = await harness(cwd, true, [
      {
        type: "custom",
        customType: "elite-engineering-controller-state",
        data: legacy,
      },
    ]);
    await restored.handlers.session_start({}, restored.ctx);
    assert.deepEqual(
      legacy,
      historicalEntry,
      "restore must not mutate historical session entry data",
    );
    assert.equal(restored.entries.length, 1);
    const migrated = restored.entries.at(-1)?.data;
    assert.equal(migrated?.task, "Legacy task");
    assert.equal(migrated?.status, "running");
    assert.equal(migrated?.phase, "implementation");
    assert.equal(migrated?.planApproved, true);
    assert.equal(migrated?.approvalReason, undefined);
    assert.equal(migrated?.blocker, undefined);
    assert.equal(migrated?.cycle, 0);
    assert.ok(Number(migrated?.startedAt) > 1);
    assert.equal(migrated?.stalledCycles, 0);
    assert.equal(migrated?.lastSettledLeaf, undefined);
    assert.equal(migrated?.sourceRevision, 2);
    assert.deepEqual(migrated?.queuedTasks, [
      {
        id: "legacy-additive",
        text: "Preserve the additive requirement",
        receivedAt: 123,
        status: "planned",
      },
    ]);
    await restored.handlers.agent_settled({}, restored.ctx);
    const continued = restored.entries.at(-1)?.data;
    assert.equal(continued?.status, "running");
    assert.equal(continued?.cycle, 1);
    await restored.gate.execute(
      "legacy-task",
      {
        action: "task_complete",
        summary: "Legacy additive work completed",
        taskIds: ["legacy-additive"],
        evidence: [{ summary: "Reviewed the additive result" }],
      },
      undefined,
      undefined,
      restored.ctx,
    );
    const completed = restored.entries.at(-1)?.data;
    assert.equal(
      (completed?.queuedTasks as Array<{ status?: string }>)[0]?.status,
      "proven",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("restore makes legacy failed-budget state resumable without losing progress", async () => {
  const cwd = await repository();
  try {
    const original = await harness(cwd);
    await original.commands.engineer.handler(
      "--mode=direct Legacy budget task",
      original.ctx,
    );
    await gate(original, "plan_ready");
    const legacy = structuredClone(original.entries.at(-1)?.data ?? {});
    const evidenceCount = Array.isArray(legacy.evidence)
      ? legacy.evidence.length
      : 0;
    Object.assign(legacy, {
      status: "failed_budget",
      phase: "budget-exhausted",
      cycle: 24,
      stalledCycles: 1,
      sourceRevision: 3,
      terminalSummary: "Legacy continuation budget exhausted.",
    });
    const restored = await harness(cwd, true, [
      {
        type: "custom",
        customType: "elite-engineering-controller-state",
        data: legacy,
      },
    ]);

    await restored.handlers.session_start({}, restored.ctx);
    const migrated = restored.entries.at(-1)?.data;
    assert.equal(migrated?.status, "blocked");
    assert.equal(migrated?.phase, "budget-attention-required");
    assert.match(String(migrated?.blocker ?? ""), /engineering-resume/);
    assert.equal(migrated?.sourceRevision, 3);
    assert.equal(
      (migrated?.evidence as unknown[] | undefined)?.length,
      evidenceCount,
    );

    await restored.commands["engineering-resume"].handler(
      "Confirmed current evidence and continuation scope",
      restored.ctx,
    );
    const resumed = restored.entries.at(-1)?.data;
    assert.equal(resumed?.status, "running");
    assert.equal(resumed?.phase, "resumed");
    assert.equal(resumed?.cycle, 0);
    assert.equal(resumed?.stalledCycles, 0);
    assert.equal(resumed?.sourceRevision, 3);
    assert.equal(
      (resumed?.evidence as unknown[] | undefined)?.length,
      evidenceCount + 1,
    );
    const recovered = await restored.gate.execute(
      "legacy-recovery",
      { action: "plan_ready", summary: "Fresh recovery evidence" },
      undefined,
      undefined,
      restored.ctx,
    );
    assert.equal(recovered.details.state.status, "running");
    assert.equal(recovered.details.state.sourceRevision, 3);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("restore invalidates legacy PASS evidence that has no source fingerprint", async () => {
  const cwd = await repository();
  try {
    const original = await harness(cwd);
    await original.commands.engineer.handler("--mode=direct Legacy pass", original.ctx);
    await gate(original, "plan_ready");
    await gate(original, "implementation_complete", { sourceChanged: false });
    await gate(original, "aggregate_validation_passed", {
      evidence: [{ summary: "tests", command: "npm test", exitCode: 0 }],
    });
    await gate(original, "double_check_passed", {
      evidence: [{ summary: "review", reviewer: "legacy-reviewer" }],
    });
    await gate(original, "pass");
    const legacy = structuredClone(original.entries.at(-1)?.data ?? {});
    const priorRevision = Number(legacy.sourceRevision);
    delete legacy.sourceFingerprint;

    const restored = await harness(cwd, true, [
      {
        type: "custom",
        customType: "elite-engineering-controller-state",
        data: legacy,
      },
    ]);
    await restored.handlers.session_start({}, restored.ctx);
    const migrated = restored.entries.at(-1)?.data;
    assert.equal(migrated?.status, "blocked");
    assert.equal(migrated?.phase, "source-proof-attention-required");
    assert.equal(migrated?.sourceRevision, priorRevision + 1);
    assert.equal(migrated?.implementationComplete, false);
    assert.equal(migrated?.aggregateValidationPassed, false);
    assert.equal(migrated?.doubleCheckPassed, false);
    assert.equal(migrated?.terminalSummary, undefined);
    assert.match(String(migrated?.blocker ?? ""), /source fingerprint|current bytes/i);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("an in-flight gate cannot recreate runtime state after session shutdown", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler("--mode=direct Shutdown race", h.ctx);
    const persistedBeforeGate = h.entries.length;
    const statusUpdatesBeforeGate = h.statusUpdates.length;

    const inFlight = h.gate.execute(
      "shutdown-race",
      { action: "plan_ready", summary: "Gate racing shutdown" },
      undefined,
      undefined,
      h.ctx,
    );
    await h.handlers.session_shutdown({}, h.ctx);
    await inFlight;

    assert.equal(
      h.entries.length,
      persistedBeforeGate,
      "late gate completion must not persist a successor after shutdown",
    );
    assert.equal(
      h.statusUpdates.length,
      statusUpdatesBeforeGate,
      "late gate completion must not refresh a recreated runtime",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("one controller isolates managers sharing a durable session and preserves fresh-context routing", async () => {
  const cwd = await repository();
  try {
    importCounter += 1;
    const module = await import(
      `../extensions/engineering-controller/index.ts?multi=${importCounter}`
    );
    const commands: Record<string, Command> = {};
    const handlers: Harness["handlers"] = {};
    let registeredGate: Gate | undefined;
    const activeSession = new AsyncLocalStorage<string>();
    const persisted = new Map<
      string,
      Array<{ type: string; customType: string; data: Record<string, unknown> }>
    >();
    const messages: Array<{ session: string; message: string }> = [];
    const managerLabels = new WeakMap<object, string>();
    const sessionFrom = (ctx: unknown): string => {
      const manager = (ctx as { sessionManager: object }).sessionManager;
      const label = managerLabels.get(manager);
      assert.ok(label, "the live manager must be registered by the harness");
      return label;
    };
    module.default({
      registerCommand(name: string, command: Command) {
        commands[name] = {
          ...command,
          handler: (args, ctx) =>
            activeSession.run(sessionFrom(ctx), () =>
              command.handler(args, ctx),
            ),
        };
      },
      registerShortcut() {},
      registerTool(tool: Gate & { name: string }) {
        if (tool.name !== "engineering_gate") return;
        registeredGate = {
          ...tool,
          execute: (id, input, signal, update, ctx) =>
            activeSession.run(sessionFrom(ctx), () =>
              tool.execute(id, input, signal, update, ctx),
            ),
        };
      },
      on(name: string, handler: Harness["handlers"][string]) {
        handlers[name] = (...args: unknown[]) => {
          const ctx = args.at(-1);
          return activeSession.run(sessionFrom(ctx), () => handler(...args));
        };
      },
      events: { on: () => () => {} },
      appendEntry(type: string, data: Record<string, unknown>) {
        const session = activeSession.getStore();
        assert.ok(session, "persistence must be attributed to a live session");
        const entries = persisted.get(session) ?? [];
        entries.push({
          type: "custom",
          customType: type,
          data: structuredClone(data),
        });
        persisted.set(session, entries);
      },
      sendUserMessage(message: string) {
        const session = activeSession.getStore();
        assert.ok(session, "messages must be attributed to a live session");
        messages.push({ session, message });
      },
      sendMessage(message: { content: string }) {
        const session = activeSession.getStore();
        assert.ok(session, "messages must be attributed to a live session");
        messages.push({ session, message: message.content });
      },
      setSessionName() {},
    } as never);
    assert.ok(registeredGate);

    const durableSession = "/tmp/controller-shared.jsonl";
    const makeCtx = (label: string) => {
      const sessionManager = {
        getEntries: () => persisted.get(label) ?? [],
        getSessionFile: () => durableSession,
        getSessionId: () => "controller-shared",
        getLeafId: () => `${label}-leaf`,
      };
      managerLabels.set(sessionManager, label);
      return {
        cwd,
        hasUI: true,
        isIdle: () => true,
        sessionManager,
        ui: {
          confirm: async () => false,
          notify() {},
          setStatus() {},
        },
      };
    };
    const sessionA = "manager-a";
    const sessionB = "manager-b";
    const ctxA = makeCtx(sessionA);
    const ctxB = makeCtx(sessionB);
    const freshCtxB = { ...ctxB, sessionManager: ctxB.sessionManager };
    assert.equal(ctxA.cwd, ctxB.cwd, "both sessions share one workspace");

    await commands.engineer.handler("--mode=direct Session A", ctxA);
    await commands.engineer.handler("--mode=direct Session B", ctxB);
    assert.equal(messages.length, 2, "both sessions start independently");
    assert.deepEqual(
      messages.map(({ session }) => session),
      [sessionA, sessionB],
    );
    await registeredGate.execute(
      "gate-a-plan",
      { action: "plan_ready", summary: "plan a" },
      undefined,
      undefined,
      ctxA,
    );
    await registeredGate.execute(
      "gate-b-plan",
      { action: "plan_ready", summary: "plan b" },
      undefined,
      undefined,
      freshCtxB,
    );
    const promptA = (await handlers.before_agent_start(
      { systemPrompt: "base" },
      ctxA,
    )) as { systemPrompt?: string };
    const promptB = (await handlers.before_agent_start(
      { systemPrompt: "base" },
      freshCtxB,
    )) as { systemPrompt?: string };
    assert.match(promptA.systemPrompt ?? "", /Session A/);
    assert.doesNotMatch(promptA.systemPrompt ?? "", /Session B/);
    assert.match(promptB.systemPrompt ?? "", /Session B/);
    assert.doesNotMatch(promptB.systemPrompt ?? "", /Session A/);

    await handlers.tool_call(
      {
        toolCallId: "shared-id",
        toolName: "edit",
        input: { path: "tracked.txt" },
      },
      ctxA,
    );
    await handlers.tool_call(
      {
        toolCallId: "shared-id",
        toolName: "edit",
        input: { path: "tracked.txt" },
      },
      freshCtxB,
    );
    await writeFile(join(cwd, "tracked.txt"), "changed-a\n");
    await handlers.tool_result(
      { toolCallId: "shared-id", toolName: "edit", isError: false },
      ctxA,
    );
    await writeFile(join(cwd, "tracked.txt"), "changed-b\n");
    await handlers.tool_result(
      { toolCallId: "shared-id", toolName: "edit", isError: false },
      ctxB,
    );

    const plannedA = await registeredGate.execute(
      "gate-a",
      { action: "plan_ready", summary: "plan a remains" },
      undefined,
      undefined,
      ctxA,
    );
    const plannedB = await registeredGate.execute(
      "gate-b",
      { action: "plan_ready", summary: "plan b remains" },
      undefined,
      undefined,
      ctxB,
    );
    assert.equal(plannedA.details.state.task, "Session A");
    assert.equal(plannedB.details.state.task, "Session B");
    assert.equal(plannedA.details.state.sourceRevision, 1);
    assert.equal(plannedB.details.state.sourceRevision, 1);

    await handlers.session_shutdown({}, ctxA);
    await handlers.tool_call(
      {
        toolCallId: "shared-id",
        toolName: "edit",
        input: { path: "tracked.txt" },
      },
      ctxB,
    );
    await writeFile(join(cwd, "tracked.txt"), "changed-b-again\n");
    await handlers.tool_result(
      { toolCallId: "shared-id", toolName: "edit", isError: false },
      ctxB,
    );
    const stillB = await registeredGate.execute(
      "gate-b-2",
      { action: "plan_ready", summary: "plan b remains" },
      undefined,
      undefined,
      ctxB,
    );
    assert.equal(stillB.details.state.task, "Session B");
    assert.equal(stillB.details.state.sourceRevision, 2);
    const persistedA = persisted.get(sessionA) ?? [];
    const persistedB = persisted.get(sessionB) ?? [];
    assert.ok(persistedA.length > 0);
    assert.ok(persistedB.length > persistedA.length);
    assert.ok(
      persistedA.every((entry) => entry.data.task === "Session A"),
      "session A persistence must never contain session B state",
    );
    assert.ok(
      persistedB.every((entry) => entry.data.task === "Session B"),
      "session B persistence must never contain session A state",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("multiplexed controller sessions keep their own continuation live", async () => {
  const cwd = await repository();
  try {
    importCounter += 1;
    const module = await import(
      `../extensions/engineering-controller/index.ts?ambient=${importCounter}`
    );
    const commands: Record<string, Command> = {};
    const handlers: Harness["handlers"] = {};
    let registeredGate: Gate | undefined;
    let foreground = "";
    const entries = new Map<
      string,
      Array<{ type: string; customType: string; data: Record<string, unknown> }>
    >();
    const messages: Array<{ recipient: string; message: string }> = [];

    module.default({
      registerCommand(name: string, command: Command) {
        commands[name] = command;
      },
      registerShortcut() {},
      registerTool(tool: Gate & { name: string }) {
        if (tool.name === "engineering_gate") registeredGate = tool;
      },
      on(name: string, handler: Harness["handlers"][string]) {
        handlers[name] = handler;
      },
      events: { on: () => () => {} },
      appendEntry(type: string, data: Record<string, unknown>) {
        assert.ok(foreground, "ambient persistence needs a foreground recipient");
        const current = entries.get(foreground) ?? [];
        current.push({
          type: "custom",
          customType: type,
          data: structuredClone(data),
        });
        entries.set(foreground, current);
      },
      sendUserMessage(message: string) {
        assert.ok(foreground, "ambient kickoff needs a foreground recipient");
        messages.push({ recipient: foreground, message });
      },
      sendMessage(message: { content: string }) {
        assert.ok(foreground, "ambient continuation needs a foreground recipient");
        messages.push({ recipient: foreground, message: message.content });
      },
      setSessionName() {},
    } as never);
    assert.ok(registeredGate);

    const makeCtx = (label: string) => ({
      cwd,
      hasUI: true,
      isIdle: () => true,
      sessionManager: {
        getEntries: () => entries.get(label) ?? [],
        getSessionFile: () => `/tmp/controller-${label}.jsonl`,
        getSessionId: () => `controller-${label}`,
        getLeafId: (() => {
          let leaf = 0;
          return () => `${label}-leaf-${++leaf}`;
        })(),
      },
      ui: {
        confirm: async () => false,
        notify() {},
        setStatus() {},
      },
    });
    const ctxA = makeCtx("a");
    const ctxB = makeCtx("b");

    foreground = "a";
    await handlers.session_start({}, ctxA);
    foreground = "b";
    await handlers.session_start({}, ctxB);

    foreground = "a";
    await commands.engineer.handler("--mode=direct Session A", ctxA);
    foreground = "b";
    await commands.engineer.handler("--mode=direct Session B", ctxB);
    assert.deepEqual(
      messages.map(({ recipient }) => recipient),
      ["a", "b"],
      "synchronous command kickoff must remain with its explicit foreground owner",
    );

    foreground = "a";
    await registeredGate.execute(
      "a-plan",
      { action: "plan_ready", summary: "A plan" },
      undefined,
      undefined,
      ctxA,
    );
    const beforeBackgroundSettle = messages.length;
    foreground = "b";
    await handlers.agent_settled({}, ctxA);
    assert.equal(messages.length, beforeBackgroundSettle + 1);
    assert.match(messages.at(-1)?.message ?? "", /Session A/);

    await handlers.session_shutdown({}, ctxB);
    foreground = "a";
    await registeredGate.execute(
      "a-implementation",
      { action: "implementation_complete", summary: "A implementation" },
      undefined,
      undefined,
      ctxA,
    );
    await handlers.agent_settled({}, ctxA);
    assert.equal(messages.at(-1)?.recipient, "a");
    assert.match(messages.at(-1)?.message ?? "", /Session A/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("settled delivery after controller shutdown cannot recreate runtime or send ambient work", async () => {
  const cwd = await repository();
  try {
    const h = await harness(cwd);
    await h.commands.engineer.handler("--mode=direct Retired controller", h.ctx);
    const entriesBefore = h.entries.length;
    const messagesBefore = h.messages.length;

    await h.handlers.session_shutdown({}, h.ctx);
    await h.handlers.agent_settled({}, h.ctx);

    assert.equal(h.entries.length, entriesBefore);
    assert.equal(h.messages.length, messagesBefore);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
