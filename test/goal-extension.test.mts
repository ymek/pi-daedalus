import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import goalExtension, {
  detectExpandedGoalDuplicate,
  parseGoalFrontmatter,
  replaceGoalField,
} from "../extensions/goal/index.ts";
import {
  goalSessionStatePath,
  goalWorkspaceBinding,
} from "../extensions/shared/continuation.ts";
import {
  enqueueTaskItem,
  readTaskLedger,
} from "../extensions/shared/task-manager.ts";
import { withFileLock } from "../extensions/shared/file-lock.ts";
import {
  createOrReadGoal,
  readGoalSnapshot,
  updateGoalFields,
} from "../extensions/goal/state.ts";

type HandlerMap = Record<string, (...args: unknown[]) => unknown>;

test("detects raw and expanded goal inputs without text-hash suppression", () => {
  const directive = "Finish every validation gate.";
  assert.equal(
    detectExpandedGoalDuplicate([
      {
        type: "message",
        message: { role: "user", content: `/skill:goal ${directive}` },
      },
      { type: "compaction" },
      {
        type: "message",
        message: {
          role: "user",
          content: `<skill name="goal">instructions</skill>\n\n${directive}`,
        },
      },
    ]),
    true,
  );
  assert.equal(
    detectExpandedGoalDuplicate([
      { type: "message", message: { role: "user", content: directive } },
      { type: "message", message: { role: "user", content: directive } },
    ]),
    false,
  );
});

type Harness = {
  handlers: HandlerMap;
  commands: Record<
    string,
    { handler: (args: string, ctx: unknown) => unknown }
  >;
  tools: Record<string, { execute: (...args: any[]) => unknown }>;
  sent: Array<{ message: string; options: Record<string, unknown> }>;
  entries: Array<{ type: "custom"; customType: string; data: unknown }>;
};

function harness(): Harness {
  const handlers: HandlerMap = {};
  const commands: Harness["commands"] = {};
  const tools: Harness["tools"] = {};
  const sent: Harness["sent"] = [];
  const entries: Harness["entries"] = [];
  goalExtension({
    registerCommand(name: string, options: Harness["commands"][string]) {
      commands[name] = options;
    },
    registerTool(tool: { name: string; execute: (...args: any[]) => unknown }) {
      tools[tool.name] = tool;
    },
    on(name: string, handler: HandlerMap[string]) {
      handlers[name] = handler;
    },
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    events: {
      emit() {},
      on() {
        return () => undefined;
      },
    },
    sendUserMessage(message: string, options: Record<string, unknown> = {}) {
      sent.push({ message, options });
    },
  } as never);
  return { handlers, commands, tools, sent, entries };
}

function context(
  cwd: string,
  notices: string[] = [],
  sessionFile = "/tmp/pi-goal-session.jsonl",
  leafSource?: () => string,
  entries: unknown[] = [],
) {
  let tick = 0;
  return {
    cwd,
    isIdle: () => true,
    sessionManager: {
      getSessionFile: () => sessionFile,
      getSessionId: () => "goal-session-id",
      getEntries: () => entries,
      getLeafId:
        leafSource ??
        (() => `${sessionFile}#${(tick += 1).toString().padStart(4, "0")}`),
    },
    ui: {
      notify(message: string) {
        notices.push(message);
      },
      setStatus() {},
    },
  };
}

function activeState(
  options: {
    iteration?: number;
    max?: number;
    lineEnding?: "\n" | "\r\n";
    conversationId?: string;
  } = {},
): string {
  const lineEnding = options.lineEnding ?? "\n";
  return [
    "---",
    "state_version: 2",
    "revision: 1",
    "status: active",
    "phase: execute",
    `iteration: ${options.iteration ?? 1}`,
    `max_iterations: ${options.max ?? 4}`,
    "stall_count: 0",
    `conversation_id: ${JSON.stringify(options.conversationId ?? "/tmp/pi-goal-session.jsonl")}`,
    'last_continuation_leaf: ""',
    "source_revision: 0",
    "validated_revision: -1",
    "reviewed_revision: -1",
    "double_checked_revision: -1",
    "checklist_revision: 0",
    "plan_approved: true",
    "unresolved_critical: 0",
    'original_request_sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
    "last_gate: increment_complete",
    "last_progress_gate: plan_ready",
    "last_verdict: not_yet",
    "last_reason: verification pending",
    'started_at: "2026-08-23T00:00:00.000Z"',
    'updated_at: "2026-08-23T00:00:00.000Z"',
    "---",
    "",
    "# Goal",
    "",
    "## Original request",
    "",
    "Finish the persisted original request.",
    "",
    "## Condition",
    "",
    "First condition line.",
    "Second condition line.",
    "",
    "## Verification",
    "",
    "echo ok",
    "",
  ].join(lineEnding);
}

async function withState(
  state: string,
  run: (cwd: string, path: string) => Promise<void>,
): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), "pi-goal-test-"));
  const owner = parseGoalFrontmatter(state).conversation_id;
  if (!owner) throw new Error("Goal test fixtures require a session owner.");
  const path = goalSessionStatePath(cwd, owner);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, state, "utf8");
  try {
    await run(cwd, path);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test("/goal persists intake before its first model turn", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-goal-command-"));
  try {
    const h = harness();
    const ctx = context(cwd);
    await h.commands.goal.handler("all checks pass", ctx);
    const state = await readFile(
      goalSessionStatePath(cwd, "/tmp/pi-goal-session.jsonl"),
      "utf8",
    );
    const fields = parseGoalFrontmatter(state);
    assert.equal(fields.phase, "intake");
    assert.equal(fields.state_version, "2");
    assert.equal(fields.conversation_id, "/tmp/pi-goal-session.jsonl");
    assert.match(state, /all checks pass/);
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0]?.message ?? "", /\/goal started/);
    assert.doesNotMatch(h.sent[0]?.message ?? "", /SYSTEM GOAL RUNTIME|\/skill:goal/);
    assert.equal(
      goalWorkspaceBinding(h.entries as never, "/tmp/pi-goal-session.jsonl"),
      await realpath(cwd),
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("/develop uses the configured repository when Pi starts outside Git", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-goal-default-home-"));
  const repository = await mkdtemp(join(tmpdir(), "pi-goal-default-repo-"));
  const agentDir = await mkdtemp(join(tmpdir(), "pi-goal-default-agent-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousHome = process.env.HOME;
  execFileSync("git", ["init", "--quiet"], { cwd: repository });
  try {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HOME = home;
    await writeFile(
      join(agentDir, "engineering-stack-preferences.json"),
      `${JSON.stringify({ defaultWorkspace: repository })}\n`,
    );
    const h = harness();
    await h.commands.develop.handler(
      "Implement one bounded change",
      context(home, [], "/tmp/pi-goal-session.jsonl", undefined, h.entries),
    );
    const state = await readFile(
      goalSessionStatePath(repository, "/tmp/pi-goal-session.jsonl"),
      "utf8",
    );
    assert.match(state, /Implement one bounded change/);
    await assert.rejects(
      readFile(goalSessionStatePath(home, "/tmp/pi-goal-session.jsonl"), "utf8"),
      /ENOENT/,
    );
    assert.equal(h.sent.length, 1);
    assert.equal(
      goalWorkspaceBinding(h.entries as never, "/tmp/pi-goal-session.jsonl"),
      await realpath(repository),
    );
    await h.tools.goal_gate.execute(
      "goal-after-cache-loss",
      {
        action: "blocked",
        summary: "durable slash-command binding restored",
        expectedRevision: 1,
      },
      undefined,
      undefined,
      context(home, [], "/tmp/pi-goal-session.jsonl", undefined, h.entries),
    );
    assert.equal(
      parseGoalFrontmatter(
        await readFile(
          goalSessionStatePath(repository, "/tmp/pi-goal-session.jsonl"),
          "utf8",
        ),
      ).status,
      "blocked",
    );
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
    await rm(repository, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("goal commands report an unavailable durable binding without escaping the handler", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-goal-invalid-binding-"));
  const notices: string[] = [];
  const sessionFile = "/tmp/pi-goal-invalid-binding-session.jsonl";
  try {
    const h = harness();
    const entries = [
      {
        type: "custom",
        customType: "goal-workspace-binding",
        data: {
          version: 1,
          sessionId: sessionFile,
          workspace: join(cwd, "missing-repository"),
          requestId: "missing-goal",
        },
      },
    ];
    await assert.doesNotReject(
      h.commands.goal.handler(
        "",
        context(cwd, notices, sessionFile, undefined, entries),
      ),
    );
    assert.match(notices.at(-1) ?? "", /binding is invalid or unavailable/i);
    const gate = (await h.tools.goal_gate.execute(
      "invalid-binding-gate",
      { action: "blocked", summary: "must not use ambient goal state" },
      undefined,
      undefined,
      context(cwd, notices, sessionFile, undefined, entries),
    )) as { details: { status: string; retryable: boolean } };
    assert.equal(gate.details.status, "unavailable");
    assert.equal(gate.details.retryable, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("/develop queued promotes ready tracked tasks into the canonical goal", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-develop-queued-"));
  try {
    const h = harness();
    const ctx = context(cwd);
    await enqueueTaskItem(cwd, "/tmp/pi-goal-session.jsonl", {
      requestId: "queued-one",
      mode: "task",
      payload: { summary: "Implement the first requirement" },
    });
    await enqueueTaskItem(cwd, "/tmp/pi-goal-session.jsonl", {
      requestId: "queued-two",
      mode: "task",
      payload: { summary: "Verify the second requirement" },
    });
    await h.commands.develop.handler("queued", ctx);
    const state = await readFile(
      goalSessionStatePath(cwd, "/tmp/pi-goal-session.jsonl"),
      "utf8",
    );
    assert.match(state, /\[queued-one\] Implement the first requirement/);
    assert.match(state, /\[queued-two\] Verify the second requirement/);
    assert.deepEqual(
      (await readTaskLedger(cwd, "/tmp/pi-goal-session.jsonl")).items.map(
        (item) => item.status,
      ),
      ["promoted", "promoted"],
    );
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0]?.message ?? "", /started from queue/);
    assert.equal(
      goalWorkspaceBinding(h.entries as never, "/tmp/pi-goal-session.jsonl"),
      await realpath(cwd),
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("non-Git goals invalidate evidence when source changes while paused", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-goal-non-git-pause-"));
  try {
    const h = harness();
    const ctx = context(cwd);
    await h.commands.goal.handler("track non-git changes", ctx);
    await h.commands.goal.handler("pause", ctx);
    await writeFile(join(cwd, "changed.txt"), "changed while paused\n");
    await h.commands.goal.handler("resume", ctx);
    const state = await readFile(
      goalSessionStatePath(cwd, "/tmp/pi-goal-session.jsonl"),
      "utf8",
    );
    const fields = parseGoalFrontmatter(state);
    assert.equal(fields.status, "active");
    assert.equal(fields.source_revision, "1");
    assert.equal(fields.validated_revision, "-1");
    assert.equal(fields.reviewed_revision, "-1");
    assert.equal(fields.double_checked_revision, "-1");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("resume preserves early lifecycle phases while invalidating changed source proof", async () => {
  for (const phase of ["intake", "research", "prompt", "plan"] as const) {
    const cwd = await mkdtemp(join(tmpdir(), `pi-goal-resume-${phase}-`));
    try {
      const h = harness();
      const ctx = context(cwd);
      await h.commands.goal.handler(`preserve ${phase}`, ctx);
      const goal = await readGoalSnapshot(cwd, "/tmp/pi-goal-session.jsonl");
      await updateGoalFields(
        cwd,
        goal.revision,
        {
          phase,
          validated_revision: 0,
          reviewed_revision: 0,
          double_checked_revision: 0,
          double_check_started: true,
        },
        "/tmp/pi-goal-session.jsonl",
      );
      await h.commands.goal.handler("pause", ctx);
      await writeFile(join(cwd, "changed-while-paused.txt"), "changed\n");
      await h.commands.goal.handler("resume", ctx);
      const resumed = await readGoalSnapshot(
        cwd,
        "/tmp/pi-goal-session.jsonl",
      );
      assert.equal(resumed.status, "active");
      assert.equal(resumed.phase, phase);
      assert.equal(resumed.fields.source_revision, "1");
      assert.equal(resumed.fields.validated_revision, "-1");
      assert.equal(resumed.fields.reviewed_revision, "-1");
      assert.equal(resumed.fields.double_checked_revision, "-1");
      assert.equal(resumed.fields.double_check_started, "false");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
});

test("resume returns changed late-phase goals to execution before accepting new proof", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-goal-resume-review-"));
  try {
    const h = harness();
    const ctx = context(cwd);
    await h.commands.goal.handler("repair stale review safely", ctx);
    const goal = await readGoalSnapshot(cwd, "/tmp/pi-goal-session.jsonl");
    await updateGoalFields(cwd, goal.revision, {
      phase: "review",
      validated_revision: 0,
      reviewed_revision: 0,
      double_checked_revision: 0,
      review_round: 4,
      double_check_started: true,
    }, "/tmp/pi-goal-session.jsonl");
    await h.commands.goal.handler("pause", ctx);
    await writeFile(join(cwd, "changed-during-review.txt"), "new source bytes\n");
    await h.commands.goal.handler("resume", ctx);
    const resumed = await readGoalSnapshot(cwd, "/tmp/pi-goal-session.jsonl");
    assert.equal(resumed.status, "active");
    assert.equal(resumed.phase, "execute");
    assert.equal(resumed.fields.validated_revision, "-1");
    assert.equal(resumed.fields.reviewed_revision, "-1");
    assert.equal(resumed.fields.double_checked_revision, "-1");
    assert.equal(resumed.fields.double_check_started, "false");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("goal-approved targeted tests execute from the bound workspace, not the session cwd", async () => {
  const ambient = await mkdtemp(join(tmpdir(), "pi-goal-bound-bash-home-"));
  const repository = await mkdtemp(join(tmpdir(), "pi goal bound bash repo "));
  const outside = await mkdtemp(join(tmpdir(), "pi-goal-bound-bash-outside-"));
  const sessionFile = "/tmp/pi-goal-bound-bash-session.jsonl";
  try {
    await mkdir(join(repository, "test"), { recursive: true });
    await writeFile(
      join(repository, "test", "cwd.test.mjs"),
      `import assert from "node:assert/strict";\nimport test from "node:test";\ntest("bound cwd", () => assert.equal(process.cwd(), ${JSON.stringify(await realpath(repository))}));\n`,
    );
    await writeFile(
      join(repository, "package.json"),
      `${JSON.stringify({ scripts: {
        "test:unit": "node --test test/cwd.test.mjs",
        "test:nested": "npm --prefix . run test:unit",
      } })}\n`,
    );
    await writeFile(
      join(outside, "package.json"),
      `${JSON.stringify({ scripts: { "test:unit": "node --test" } })}\n`,
    );
    await createOrReadGoal(repository, "Run the focused test", sessionFile, {
      requestId: "bound-test",
      workspaceRoot: repository,
    });
    const h = harness();
    const entries = [
      {
        type: "custom",
        customType: "goal-workspace-binding",
        data: {
          version: 1,
          sessionId: sessionFile,
          workspace: await realpath(repository),
          requestId: "bound-test",
        },
      },
    ];
    const runtimeCtx = context(ambient, [], sessionFile, undefined, entries);
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const targetedInput = {
      command: "node --experimental-strip-types --test test/cwd.test.mjs",
    };
    const targeted = await h.handlers.tool_call(
      { toolName: "bash", toolCallId: "bound-node-test", input: targetedInput },
      runtimeCtx,
    );
    assert.equal(targeted, undefined);
    assert.match(targetedInput.command, /^cd -- /);
    execFileSync("/bin/sh", ["-lc", targetedInput.command], {
      cwd: ambient,
      env: childEnv,
    });

    const reorderedNodeInput = {
      command: "node --test --experimental-strip-types test/cwd.test.mjs",
    };
    const reorderedNode = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "bound-node-reordered-options",
        input: reorderedNodeInput,
      },
      runtimeCtx,
    );
    assert.equal(reorderedNode, undefined);
    execFileSync("/bin/sh", ["-lc", reorderedNodeInput.command], {
      cwd: ambient,
      env: childEnv,
    });

    const npmInput = {
      command: `npm --prefix '${await realpath(repository)}' run test:unit`,
    };
    const npmTest = await h.handlers.tool_call(
      { toolName: "bash", toolCallId: "bound-npm-test", input: npmInput },
      runtimeCtx,
    );
    assert.equal(npmTest, undefined);
    execFileSync("/bin/sh", ["-lc", npmInput.command], {
      cwd: ambient,
      env: childEnv,
    });

    for (const [toolCallId, command] of [
      [
        "bound-npm-trailing-prefix",
        `npm run test:unit --prefix '${await realpath(repository)}'`,
      ],
      [
        "bound-npm-options-before-prefix",
        `npm --silent --prefix '${await realpath(repository)}' run test:unit`,
      ],
      [
        "bound-npm-nested-prefix",
        `npm --prefix '${await realpath(repository)}' run test:nested`,
      ],
    ] as const) {
      const orderedInput = { command };
      const ordered = await h.handlers.tool_call(
        { toolName: "bash", toolCallId, input: orderedInput },
        runtimeCtx,
      );
      assert.equal(ordered, undefined);
      execFileSync("/bin/sh", ["-lc", orderedInput.command], {
        cwd: ambient,
        env: childEnv,
      });
    }

    const outsidePrefix = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "outside-prefix",
        input: {
          command: `npm --prefix '${await realpath(outside)}' run test:unit`,
        },
      },
      runtimeCtx,
    );
    assert.equal(outsidePrefix.block, true);
    const emptyPrefix = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "empty-prefix",
        input: { command: "npm --prefix= run test:unit" },
      },
      runtimeCtx,
    );
    assert.equal(emptyPrefix.block, true);
    const linkedPrefix = join(ambient, "repository-link");
    await symlink(await realpath(repository), linkedPrefix, "dir");
    const symlinkPrefix = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "symlink-prefix",
        input: { command: `npm --prefix '${linkedPrefix}' run test:unit` },
      },
      runtimeCtx,
    );
    assert.equal(symlinkPrefix.block, true);
    const injectedNode = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "injected-node",
        input: { command: "node --experimental-strip-types --test --require ./inject.cjs" },
      },
      runtimeCtx,
    );
    assert.equal(injectedNode.block, true);
    for (const [toolCallId, command] of [
      ["node-loader", "node --test --loader ./inject.mjs"],
      [
        "node-experimental-loader",
        "node --test --experimental-loader=./inject.mjs",
      ],
    ] as const) {
      const injectedLoader = await h.handlers.tool_call(
        {
          toolName: "bash",
          toolCallId,
          input: { command },
        },
        runtimeCtx,
      );
      assert.equal(injectedLoader.block, true);
    }
  } finally {
    await rm(ambient, { recursive: true, force: true });
    await rm(repository, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("agent goal_start binds an explicit repository and creates one canonical goal", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-goal-agent-home-"));
  const repository = await mkdtemp(join(tmpdir(), "pi-goal-agent-repo-"));
  execFileSync("git", ["init", "--quiet"], { cwd: repository });
  const workspace = await realpath(repository);
  try {
    const h = harness();
    const ctx = context(home);
    const first = (await h.tools.goal_start.execute(
      "goal-start",
      {
        directive: "Implement the queued engineering work",
        requestId: "request-001",
        workspace: repository,
      },
      undefined,
      undefined,
      ctx,
    )) as { details: { created: boolean; phase: string; revision: number; workspace: string } };
    assert.equal(first.details.created, true);
    assert.equal(first.details.phase, "intake");
    assert.equal(first.details.revision, 1);
    assert.equal(first.details.workspace, workspace);
    assert.equal(h.sent.length, 0, "tool creation must not recursively enqueue kickoff");
    assert.equal(h.entries[0]?.customType, "goal-workspace-binding");
    assert.equal(
      Object.hasOwn(h.entries[0]?.data as object, "liveSessionId"),
      false,
      "the process-local discriminator must not enter durable binding state",
    );

    const path = goalSessionStatePath(workspace, "/tmp/pi-goal-session.jsonl");
    const fields = parseGoalFrontmatter(await readFile(path, "utf8"));
    assert.equal(fields.creation_request_id, "request-001");
    assert.equal(fields.workspace_root, workspace);

    const repeated = (await h.tools.goal_start.execute(
      "goal-start-repeat",
      {
        directive: "Implement the queued engineering work",
        requestId: "request-001",
        workspace: repository,
      },
      undefined,
      undefined,
      ctx,
    )) as { details: { created: boolean; revision: number } };
    assert.equal(repeated.details.created, false);
    assert.equal(repeated.details.revision, 1);

    await assert.rejects(
      Promise.resolve(
        h.tools.goal_start.execute(
          "goal-start-conflict",
          {
            directive: "Replace the active goal",
            requestId: "request-002",
            workspace: repository,
          },
          undefined,
          undefined,
          ctx,
        ),
      ),
      /active goal|replace/i,
    );

    await h.tools.goal_gate.execute(
      "goal-bound-gate",
      {
        action: "blocked",
        summary: "bound repository gate works",
        expectedRevision: 1,
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(
      parseGoalFrontmatter(await readFile(path, "utf8")).status,
      "blocked",
    );
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(repository, { recursive: true, force: true });
  }
});

test("goal_start publishes a live binding only after its durable append succeeds", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-goal-append-home-"));
  const repository = await mkdtemp(join(tmpdir(), "pi-goal-append-repo-"));
  execFileSync("git", ["init", "--quiet"], { cwd: repository });
  const tools: Record<string, { execute: (...args: any[]) => unknown }> = {};
  const eventHandlers = new Map<string, Set<(value: unknown) => void>>();
  const published: unknown[] = [];
  const entries: Array<{ customType: string; data: unknown }> = [];
  let failAppend = true;
  const events = {
    on(name: string, handler: (value: unknown) => void) {
      const handlers = eventHandlers.get(name) ?? new Set<(value: unknown) => void>();
      handlers.add(handler);
      eventHandlers.set(name, handlers);
      return () => handlers.delete(handler);
    },
    emit(name: string, value: unknown) {
      published.push(value);
      for (const handler of eventHandlers.get(name) ?? []) handler(value);
    },
  };
  goalExtension({
    registerCommand() {},
    registerTool(tool: { name: string; execute: (...args: any[]) => unknown }) {
      tools[tool.name] = tool;
    },
    on() {},
    appendEntry(customType: string, data: unknown) {
      if (failAppend) {
        failAppend = false;
        throw new Error("simulated durable append failure");
      }
      entries.push({ customType, data });
    },
    events,
    sendUserMessage() {},
  } as never);
  const ctx = context(home, [], "/tmp/pi-goal-append-session.jsonl");
  const input = {
    directive: "Persist before publishing this goal",
    requestId: "append-order",
    workspace: repository,
  };
  try {
    await assert.rejects(
      Promise.resolve(
        tools.goal_start.execute(
          "append-fails",
          input,
          undefined,
          undefined,
          ctx,
        ),
      ),
      /durable append failure/,
    );
    assert.equal(published.length, 0);
    await tools.goal_start.execute(
      "append-retries",
      input,
      undefined,
      undefined,
      ctx,
    );
    assert.equal(entries.length, 1);
    assert.equal(published.length, 1);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(repository, { recursive: true, force: true });
  }
});

test("goal_start aborts while waiting to create and publishes neither state nor ambient binding", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-goal-abort-home-"));
  const repository = await mkdtemp(join(tmpdir(), "pi-goal-abort-repo-"));
  execFileSync("git", ["init", "--quiet"], { cwd: repository });
  try {
    const h = harness();
    const ctx = context(home);
    const controller = new AbortController();
    const statePath = goalSessionStatePath(repository, "/tmp/pi-goal-session.jsonl");
    const lockPath = join(dirname(statePath), ".runtime.lock");
    let creating!: Promise<unknown>;
    await withFileLock(lockPath, async () => {
      creating = Promise.resolve(
        h.tools.goal_start.execute(
          "goal-start-abort",
          {
            directive: "Never publish this cancelled goal",
            requestId: "request-abort",
            workspace: repository,
          },
          controller.signal,
          undefined,
          ctx,
        ),
      );
      // The held lock makes cancellation settle before this test reaches its
      // assertion; attach a handler now so Node does not report that expected
      // cancellation as an unhandled rejection.
      void creating.catch(() => undefined);
      await new Promise((resolve) => setImmediate(resolve));
      controller.abort();
    });
    await assert.rejects(creating, /fenced|retired|cancelled/i);
    await assert.rejects(readFile(statePath, "utf8"), /ENOENT/);
    assert.equal(h.entries.length, 0);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(repository, { recursive: true, force: true });
  }
});

test("goal_start refreshes the persisted binding when a terminal goal is replaced in the same workspace", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-goal-agent-rebind-home-"));
  const repository = await mkdtemp(join(tmpdir(), "pi-goal-agent-rebind-repo-"));
  execFileSync("git", ["init", "--quiet"], { cwd: repository });
  try {
    const h = harness();
    const ctx = context(home);
    await h.tools.goal_start.execute(
      "goal-start-first",
      { directive: "First goal", requestId: "request-first", workspace: repository },
      undefined,
      undefined,
      ctx,
    );
    await h.tools.goal_gate.execute(
      "goal-first-terminal",
      {
        action: "impossible",
        summary: "terminal runtime fixture",
        expectedRevision: 1,
      },
      undefined,
      undefined,
      ctx,
    );
    await h.tools.goal_start.execute(
      "goal-start-second",
      { directive: "Second goal", requestId: "request-second", workspace: repository },
      undefined,
      undefined,
      ctx,
    );

    const bindings = h.entries.filter(
      (entry) => entry.customType === "goal-workspace-binding",
    );
    assert.equal(bindings.length, 2);
    assert.equal(
      (bindings.at(-1)?.data as { requestId?: string }).requestId,
      "request-second",
    );
    const fields = parseGoalFrontmatter(
      await readFile(
        goalSessionStatePath(repository, "/tmp/pi-goal-session.jsonl"),
        "utf8",
      ),
    );
    assert.equal(fields.creation_request_id, "request-second");
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(repository, { recursive: true, force: true });
  }
});

test("agent goal_start rejects missing Git workspace and competing controller", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-goal-agent-invalid-"));
  const repository = await mkdtemp(join(tmpdir(), "pi-goal-agent-controller-"));
  execFileSync("git", ["init", "--quiet"], { cwd: repository });
  try {
    const h = harness();
    await assert.rejects(
      Promise.resolve(
        h.tools.goal_start.execute(
          "goal-start-invalid",
          { directive: "Create it", requestId: "request-invalid" },
          undefined,
          undefined,
          context(home),
        ),
      ),
      /Git repository/i,
    );
    await assert.rejects(
      Promise.resolve(
        h.tools.goal_start.execute(
          "goal-start-controller",
          {
            directive: "Create it",
            requestId: "request-controller",
            workspace: repository,
          },
          undefined,
          undefined,
          context(home, [], "/tmp/pi-goal-session.jsonl", undefined, [
            {
              type: "custom",
              customType: "elite-engineering-controller-state",
              data: { status: "planning" },
            },
          ]),
        ),
      ),
      /controlled engineering task is active/i,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(repository, { recursive: true, force: true });
  }
});

test("agent goal_start serializes identical and conflicting concurrent requests", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-goal-agent-race-home-"));
  const repository = await mkdtemp(join(tmpdir(), "pi-goal-agent-race-repo-"));
  execFileSync("git", ["init", "--quiet"], { cwd: repository });
  try {
    const h = harness();
    const ctx = context(home);
    const identical = await Promise.all([
      h.tools.goal_start.execute(
        "same-a",
        { directive: "Same goal", requestId: "same-request", workspace: repository },
        undefined,
        undefined,
        ctx,
      ),
      h.tools.goal_start.execute(
        "same-b",
        { directive: "Same goal", requestId: "same-request", workspace: repository },
        undefined,
        undefined,
        ctx,
      ),
    ]) as Array<{ details: { created: boolean } }>;
    assert.deepEqual(
      identical.map((result) => result.details.created).sort(),
      [false, true],
    );

    await h.commands.goal.handler("clear", {
      ...ctx,
      sessionManager: ctx.sessionManager,
    });
    const conflict = await Promise.allSettled([
      h.tools.goal_start.execute(
        "conflict-a",
        { directive: "First goal", requestId: "first-request", workspace: repository },
        undefined,
        undefined,
        ctx,
      ),
      h.tools.goal_start.execute(
        "conflict-b",
        { directive: "Second goal", requestId: "second-request", workspace: repository },
        undefined,
        undefined,
        ctx,
      ),
    ]);
    assert.equal(conflict.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(conflict.filter((result) => result.status === "rejected").length, 1);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(repository, { recursive: true, force: true });
  }
});

test("agent goal_start serializes cross-repository binding for one session", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-goal-agent-cross-home-"));
  const repositoryA = await mkdtemp(join(tmpdir(), "pi-goal-agent-cross-a-"));
  const repositoryB = await mkdtemp(join(tmpdir(), "pi-goal-agent-cross-b-"));
  execFileSync("git", ["init", "--quiet"], { cwd: repositoryA });
  execFileSync("git", ["init", "--quiet"], { cwd: repositoryB });
  try {
    const h = harness();
    const ctx = context(home);
    const results = await Promise.allSettled([
      h.tools.goal_start.execute(
        "cross-a",
        { directive: "Repository A goal", requestId: "cross-a", workspace: repositoryA },
        undefined,
        undefined,
        ctx,
      ),
      h.tools.goal_start.execute(
        "cross-b",
        { directive: "Repository B goal", requestId: "cross-b", workspace: repositoryB },
        undefined,
        undefined,
        ctx,
      ),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(results.filter((result) => result.status === "rejected").length, 1);
    assert.match(
      String(
        (results.find((result) => result.status === "rejected") as PromiseRejectedResult)
          .reason,
      ),
      /nonterminal goal in another repository/i,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(repositoryA, { recursive: true, force: true });
    await rm(repositoryB, { recursive: true, force: true });
  }
});

test("goal_start restores a durable binding before rejecting a second repository", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-goal-agent-reload-home-"));
  const repositoryA = await mkdtemp(join(tmpdir(), "pi-goal-agent-reload-a-"));
  const repositoryB = await mkdtemp(join(tmpdir(), "pi-goal-agent-reload-b-"));
  execFileSync("git", ["init", "--quiet"], { cwd: repositoryA });
  execFileSync("git", ["init", "--quiet"], { cwd: repositoryB });
  const sessionFile = "/tmp/pi-goal-agent-reload-session.jsonl";
  try {
    await createOrReadGoal(repositoryA, "Repository A active goal", sessionFile, {
      requestId: "reload-a",
      workspaceRoot: repositoryA,
    });
    const h = harness();
    const entries = [
      {
        type: "custom",
        customType: "goal-workspace-binding",
        data: {
          version: 1,
          sessionId: sessionFile,
          workspace: repositoryA,
          requestId: "reload-a",
        },
      },
    ];
    await assert.rejects(
      Promise.resolve(
        h.tools.goal_start.execute(
          "reload-cross-repository",
          {
            directive: "Repository B competing goal",
            requestId: "reload-b",
            workspace: repositoryB,
          },
          undefined,
          undefined,
          context(home, [], sessionFile, undefined, entries),
        ),
      ),
      /nonterminal goal in another repository/i,
    );
    await assert.rejects(
      readFile(goalSessionStatePath(repositoryB, sessionFile), "utf8"),
      /ENOENT/,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(repositoryA, { recursive: true, force: true });
    await rm(repositoryB, { recursive: true, force: true });
  }
});

test("a second evidence-free settled turn pauses continuation without terminally blocking the goal", async () => {
  await withState(activeState(), async (cwd, path) => {
    const h = harness();
    const ctx = context(cwd);
    await h.handlers.agent_settled({}, ctx);
    await h.handlers.agent_settled({}, ctx);

    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0]?.options.deliverAs, "followUp");
    assert.match(h.sent[0]?.message ?? "", /Second condition line\./);
    const state = await readFile(path, "utf8");
    assert.equal(parseGoalFrontmatter(state).iteration, "2");
    assert.equal(parseGoalFrontmatter(state).status, "active");
    assert.match(
      parseGoalFrontmatter(state).last_reason ?? "",
      /paused after one evidence-free increment/i,
    );
    assert.equal(
      parseGoalFrontmatter(state).conversation_id,
      "/tmp/pi-goal-session.jsonl",
    );
  });
});

test("double-check phase queues the dedicated skill exactly once", async () => {
  await withState(
    activeState()
      .replace("phase: execute", "phase: double-check")
      .replace("last_gate: increment_complete", "last_gate: review_passed"),
    async (cwd) => {
      const h = harness();
      const ctx = context(
        cwd,
        [],
        "/tmp/pi-goal-session.jsonl",
        () => "leaf-double-check",
      );
      await h.handlers.agent_settled({}, ctx);
      await h.handlers.agent_settled({}, ctx);
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0]?.message ?? "", /^\/skill:double-check/);
      assert.equal(h.sent[0]?.options.expandPromptTemplates, true);
      assert.equal(h.sent[0]?.options.deliverAs, "followUp");
    },
  );
});

test("duplicate settled delivery for one leaf queues only once", async () => {
  await withState(activeState(), async (cwd, path) => {
    const h = harness();
    const ctx = context(
      cwd,
      [],
      "/tmp/pi-goal-session.jsonl",
      () => "leaf-fixed",
    );
    await h.handlers.agent_settled({}, ctx);
    await h.handlers.agent_settled({}, ctx);
    await h.handlers.agent_settled({}, ctx);

    assert.equal(h.sent.length, 1);
    const fields = parseGoalFrontmatter(await readFile(path, "utf8"));
    assert.equal(fields.iteration, "2");
    assert.equal(fields.last_continuation_leaf, "leaf-fixed");
  });
});

test("settled delivery after shutdown cannot recreate a continuation queue or mutate the goal", async () => {
  await withState(activeState(), async (cwd, path) => {
    const h = harness();
    const ctx = context(
      cwd,
      [],
      "/tmp/pi-goal-session.jsonl",
      () => "leaf-after-shutdown",
    );
    const before = await readFile(path, "utf8");

    await h.handlers.session_shutdown({}, ctx);
    await h.handlers.agent_settled({}, ctx);

    assert.equal(h.sent.length, 0);
    assert.equal(await readFile(path, "utf8"), before);
  });
});

test("shutdown during the settled continuation read fences every later mutation and send", async () => {
  await withState(activeState(), async (cwd, path) => {
    const h = harness();
    const ctx = context(
      cwd,
      [],
      "/tmp/pi-goal-session.jsonl",
      () => "leaf-shutdown-during-read",
    );
    const before = await readFile(path, "utf8");

    const settling = Promise.resolve(h.handlers.agent_settled({}, ctx));
    await h.handlers.session_shutdown({}, ctx);
    await settling;

    assert.equal(h.sent.length, 0);
    assert.equal(await readFile(path, "utf8"), before);
  });
});

test("multiplexed settled continuation remains live for its session", async () => {
  await withState(
    activeState({ conversationId: "/tmp/goal-multiplex-a.jsonl" }),
    async (cwd, path) => {
      const handlers: HandlerMap = {};
      const messages: Array<{ recipient: string; message: string }> = [];
      let foreground = "";
      goalExtension({
        registerCommand() {},
        registerTool() {},
        on(name: string, handler: HandlerMap[string]) {
          handlers[name] = handler;
        },
        appendEntry() {},
        events: {
          emit() {},
          on() {
            return () => undefined;
          },
        },
        sendUserMessage(message: string) {
          assert.ok(foreground, "ambient delivery needs a foreground recipient");
          messages.push({ recipient: foreground, message });
        },
      } as never);

      const managerFor = (label: string, sessionFile: string) => ({
        getSessionFile: () => sessionFile,
        getSessionId: () => `goal-multiplex-${label}`,
        getEntries: () => [],
        getLeafId: () => `leaf-${label}`,
      });
      const managerA = managerFor("a", "/tmp/goal-multiplex-a.jsonl");
      const managerB = managerFor("b", "/tmp/goal-multiplex-b.jsonl");
      const ctxA = {
        ...context(cwd, [], "/tmp/goal-multiplex-a.jsonl"),
        sessionManager: managerA,
      };
      const ctxB = {
        ...context(cwd, [], "/tmp/goal-multiplex-b.jsonl"),
        sessionManager: managerB,
      };

      foreground = "a";
      await handlers.session_start({}, ctxA);
      foreground = "b";
      await handlers.session_start({}, ctxB);
      await handlers.agent_settled({}, ctxA);

      assert.equal(messages.length, 1);
      assert.equal(messages[0]?.recipient, "b");
      assert.match(messages[0]?.message ?? "", /goal iteration 2\/4/);
      const advanced = parseGoalFrontmatter(await readFile(path, "utf8"));
      assert.equal(advanced.iteration, "2");
      assert.equal(advanced.last_continuation_leaf, "leaf-a");

      await handlers.session_shutdown({}, ctxB);
      foreground = "a";
      await handlers.agent_settled({}, ctxA);

      assert.equal(messages.length, 1);
      const resumed = parseGoalFrontmatter(await readFile(path, "utf8"));
      assert.equal(resumed.iteration, "2");
      assert.equal(resumed.last_continuation_leaf, "leaf-a");
    },
  );
});

test("a persisted continuation marker blocks replay after reload", async () => {
  await withState(
    activeState().replace(
      'last_continuation_leaf: ""',
      'last_continuation_leaf: "leaf-replayed"',
    ),
    async (cwd, path) => {
      const h = harness();
      await h.handlers.agent_settled(
        {},
        context(cwd, [], "/tmp/pi-goal-session.jsonl", () => "leaf-replayed"),
      );
      assert.equal(h.sent.length, 0);
      assert.equal(
        parseGoalFrontmatter(await readFile(path, "utf8")).iteration,
        "1",
      );
    },
  );
});

test("queue failure rolls back continuation state and remains retryable", async () => {
  await withState(activeState(), async (cwd, path) => {
    const handlers: HandlerMap = {};
    const commands: Harness["commands"] = {};
    goalExtension({
      registerCommand(name: string, options: Harness["commands"][string]) {
        commands[name] = options;
      },
      registerTool() {},
      on(name: string, handler: HandlerMap[string]) {
        handlers[name] = handler;
      },
      appendEntry() {},
      events: {
        emit() {},
        on() {
          return () => undefined;
        },
      },
      sendUserMessage() {
        throw new Error("queue unavailable");
      },
    } as never);
    const notices: string[] = [];
    const ctx = context(
      cwd,
      notices,
      "/tmp/pi-goal-session.jsonl",
      () => "leaf-fail",
    );
    await assert.doesNotReject(async () => {
      await handlers.agent_settled({}, ctx);
    });
    const fields = parseGoalFrontmatter(await readFile(path, "utf8"));
    assert.equal(fields.iteration, "1");
    assert.equal(fields.last_continuation_leaf, "");
    assert.equal(fields.status, "active");
    assert.match(notices.join("\n"), /continuation failed|queue unavailable/);
  });
});

test("CRLF state preserves its line endings and advances", async () => {
  await withState(activeState({ lineEnding: "\r\n" }), async (cwd, path) => {
    const h = harness();
    await h.handlers.agent_settled({}, context(cwd));
    const state = await readFile(path, "utf8");
    assert.match(state, /\r\n/);
    assert.equal(parseGoalFrontmatter(state).iteration, "2");
  });
});

test("budget exhaustion waits for explicit renewal and does not queue a follow-up", async () => {
  await withState(activeState({ iteration: 3, max: 3 }), async (cwd, path) => {
    const notices: string[] = [];
    const h = harness();
    await h.handlers.agent_settled({}, context(cwd, notices));
    assert.equal(h.sent.length, 0);
    const fields = parseGoalFrontmatter(await readFile(path, "utf8"));
    assert.equal(fields.status, "budget");
    assert.equal(fields.last_verdict, "budget");
    assert.match(notices[0] ?? "", /iteration budget reached/);
  });
});

for (const status of ["paused", "blocked", "budget"] as const)
  test(`/goal resume renews ${status} continuation state without weakening proof gates`, async () => {
    await withState(
      activeState({ iteration: 3, max: 3 })
        .replace("status: active", `status: ${status}`)
        .replace('last_continuation_leaf: ""', 'last_continuation_leaf: "stale-leaf"')
        .replace("stall_count: 0", "stall_count: 2"),
      async (cwd, path) => {
        const h = harness();
        const ctx = context(cwd);
        await h.commands.goal.handler("resume", ctx);
        const fields = parseGoalFrontmatter(await readFile(path, "utf8"));
        assert.equal(fields.status, "active");
        assert.equal(fields.iteration, "1");
        assert.equal(fields.stall_count, "0");
        assert.equal(fields.last_continuation_leaf, "");
        assert.equal(fields.phase, "execute");
        assert.equal(fields.plan_approved, "true");
      },
    );
  });

test("new interactive instructions join the active goal without pausing it", async () => {
  await withState(activeState(), async (cwd, path) => {
    const notices: string[] = [];
    const h = harness();
    await h.handlers.input(
      { source: "interactive", text: "Also update the migration documentation" },
      context(cwd, notices),
    );
    const fields = parseGoalFrontmatter(await readFile(path, "utf8"));
    assert.equal(fields.status, "active");
    assert.match(fields.last_reason ?? "", /queued additive instruction/);
    const inbox = JSON.parse(
      await readFile(join(dirname(path), "inbox.json"), "utf8"),
    ) as { items: Array<{ id: string; text: string; status: string; receivedAt: string }> };
    assert.deepEqual(inbox.items, [
      {
        id: inbox.items[0]?.id,
        text: "Also update the migration documentation",
        status: "pending",
        receivedAt: inbox.items[0]?.receivedAt,
      },
    ]);
    assert.match(notices[0] ?? "", /queued/i);

    const directiveId = inbox.items[0]!.id;
    await h.tools.goal_gate.execute(
      "gate-add",
      {
        action: "add_tasks",
        summary: "track additive documentation work",
        expectedRevision: 2,
        tasks: [
          {
            id: "task-additive-docs",
            text: "Update the migration documentation",
            priority: "MUST",
            source: "user",
            allowedPaths: ["docs/**"],
          },
        ],
      },
      undefined,
      undefined,
      context(cwd),
    );
    await h.tools.goal_gate.execute(
      "gate-accept",
      {
        action: "accept_directive",
        summary: "sequence after current prerequisites",
        expectedRevision: 3,
        directiveId,
        strategy: "sequential",
        taskIds: ["task-additive-docs"],
      },
      undefined,
      undefined,
      context(cwd),
    );
    const accepted = JSON.parse(
      await readFile(join(dirname(path), "inbox.json"), "utf8"),
    ) as { items: Array<{ status: string; strategy?: string; taskIds?: string[] }> };
    assert.deepEqual(accepted.items[0], {
      ...inbox.items[0],
      status: "accepted",
      strategy: "sequential",
      taskIds: ["task-additive-docs"],
    });
  });
});

test("status questions and corrections do not become additive work", async () => {
  await withState(activeState(), async (cwd, path) => {
    const h = harness();
    const ctx = context(cwd);
    await h.handlers.input(
      { source: "interactive", text: "Are you still working on the first task?" },
      ctx,
    );
    await h.handlers.input(
      { source: "rpc", text: "That assumption is wrong; use the current API." },
      ctx,
    );
    const fields = parseGoalFrontmatter(await readFile(path, "utf8"));
    assert.equal(fields.revision, "1");
    await assert.rejects(
      readFile(join(dirname(path), "inbox.json"), "utf8"),
      (error: NodeJS.ErrnoException) => error.code === "ENOENT",
    );
  });
});

test("concurrent additive instructions persist and keep the goal active", async () => {
  await withState(activeState(), async (cwd, path) => {
    const h = harness();
    const ctx = context(cwd);
    const messages = Array.from(
      { length: 20 },
      (_, index) => `Also add concurrent instruction ${index.toString().padStart(2, "0")}`,
    );
    await Promise.all(
      messages.map((text, index) =>
        h.handlers.input(
          { source: index % 2 === 0 ? "interactive" : "rpc", text },
          ctx,
        ),
      ),
    );

    const fields = parseGoalFrontmatter(await readFile(path, "utf8"));
    assert.equal(fields.status, "active");
    const inbox = JSON.parse(
      await readFile(join(dirname(path), "inbox.json"), "utf8"),
    ) as { items: Array<{ text: string; status: string }> };
    assert.equal(inbox.items.length, messages.length);
    assert.deepEqual(
      inbox.items.map((item) => item.text).sort(),
      [...messages].sort(),
    );
    assert.ok(inbox.items.every((item) => item.status === "pending"));
  });
});

test("explicit stop instructions still pause the active goal", async () => {
  await withState(activeState(), async (cwd, path) => {
    const h = harness();
    await h.handlers.input(
      { source: "interactive", text: "Stop the current task" },
      context(cwd),
    );
    const fields = parseGoalFrontmatter(await readFile(path, "utf8"));
    assert.equal(fields.status, "paused");
    assert.match(fields.last_reason ?? "", /explicit stop instruction/);
  });
});

test("bare stop instructions pause the active goal", async () => {
  for (const text of ["stop", "pause", "cancel", "abort"]) {
    await withState(activeState(), async (cwd, path) => {
      const h = harness();
      await h.handlers.input(
        { source: "interactive", text },
        context(cwd),
      );
      const fields = parseGoalFrontmatter(await readFile(path, "utf8"));
      assert.equal(fields.status, "paused", text);
      assert.match(fields.last_reason ?? "", /explicit stop instruction/);
    });
  }
});

test("background completion notices do not pause an active goal", async () => {
  await withState(activeState(), async (cwd, path) => {
    const h = harness();
    await h.handlers.input(
      { source: "interactive", text: "Background task completed: **reviewer**" },
      context(cwd),
    );
    assert.equal(
      parseGoalFrontmatter(await readFile(path, "utf8")).status,
      "active",
    );
  });
});

test("RPC user input joins active work while extension follow-ups are ignored", async () => {
  await withState(activeState(), async (cwd, path) => {
    const h = harness();
    await h.handlers.input(
      { source: "extension", text: "continue" },
      context(cwd),
    );
    assert.equal(
      parseGoalFrontmatter(await readFile(path, "utf8")).status,
      "active",
    );
    await h.handlers.input(
      { source: "rpc", text: "Also verify the RPC contract" },
      context(cwd),
    );
    const fields = parseGoalFrontmatter(await readFile(path, "utf8"));
    assert.equal(fields.status, "active");
    assert.match(fields.last_reason ?? "", /queued additive instruction/);
  });
});

test("input from a different Pi session cannot pause the bound goal", async () => {
  await withState(
    activeState({ conversationId: "/tmp/owner.jsonl" }),
    async (cwd, path) => {
      const h = harness();
      await h.handlers.input(
        { source: "interactive", text: "Unrelated session" },
        context(cwd, [], "/tmp/other.jsonl"),
      );
      assert.equal(
        parseGoalFrontmatter(await readFile(path, "utf8")).status,
        "active",
      );
    },
  );
});

test("a foreign session does not receive another session's active goal prompt", async () => {
  await withState(
    activeState({ conversationId: "/tmp/owner.jsonl" }),
    async (cwd) => {
      const h = harness();
      const original = "base system prompt";
      const result = await h.handlers.before_agent_start(
        { systemPrompt: original },
        context(cwd, [], "/tmp/other.jsonl"),
      );
      assert.equal(result, undefined);
    },
  );
});

test("active goal prompt preserves the exact authoritative child artifact", async () => {
  await withState(
    activeState({ conversationId: "/tmp/owner.jsonl" }),
    async (cwd) => {
      const h = harness();
      const result = (await h.handlers.before_agent_start(
        { systemPrompt: "base system prompt" },
        context(cwd, [], "/tmp/owner.jsonl"),
      )) as { systemPrompt: string };
      assert.match(
        result.systemPrompt,
        /supply that exact path directly to goal_gate/i,
      );
      assert.match(
        result.systemPrompt,
        /never copy, rewrite, or summarize child evidence/i,
      );
    },
  );
});

test("foreign sessions cannot advance another session's goal gate", async () => {
  await withState(
    activeState({ conversationId: "/tmp/owner.jsonl" }),
    async (cwd, path) => {
      const h = harness();
      await assert.rejects(
        Promise.resolve(
          h.tools.goal_gate.execute(
            "gate",
            {
              action: "blocked",
              summary: "foreign mutation",
              expectedRevision: 1,
            },
            undefined,
            undefined,
            context(cwd, [], "/tmp/other.jsonl"),
          ),
        ),
        /No \/goal owned by the current Pi session/,
      );
      assert.equal(
        parseGoalFrontmatter(await readFile(path, "utf8")).revision,
        "1",
      );
    },
  );
});

test("field replacement leaves malformed state unchanged", () => {
  assert.equal(
    replaceGoalField("not frontmatter", "status", "paused"),
    "not frontmatter",
  );
});
