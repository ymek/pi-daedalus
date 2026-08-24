import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import conductorExtension from "../extensions/conductor/index.ts";
import goalExtension from "../extensions/goal/index.ts";
import {
  CONDUCTOR_NATIVE_RECEIPT_EVENT,
  extractGoalSection,
  goalIdentity,
  goalStatePath,
  parseGoalFrontmatter,
} from "../extensions/shared/continuation.ts";
import {
  achieveGoalAtomically,
  appendGoalDirective,
  appendGoalTasks,
  artifactDigest,
  goalChecklistPath,
  readGoalChecklist,
  readGoalSnapshot,
  updateGoalChecklist,
  updateGoalFields,
  writeNewGoal,
} from "../extensions/goal/state.ts";

type Tool = { execute: (...args: any[]) => Promise<any> };
type Handler = (...args: any[]) => any;

const GOAL_SESSION = "/tmp/goal-gate-session.jsonl";

function harness() {
  const tools: Record<string, Tool> = {};
  const handlers: Record<string, Handler> = {};
  const eventHandlers = new Map<string, Set<(value: unknown) => void>>();
  const events = {
    on(name: string, handler: (value: unknown) => void) {
      const current = eventHandlers.get(name) ?? new Set<(value: unknown) => void>();
      current.add(handler);
      eventHandlers.set(name, current);
      return () => current.delete(handler);
    },
    emit(name: string, value: unknown) {
      for (const handler of eventHandlers.get(name) ?? []) handler(value);
    },
  };
  goalExtension({
    registerCommand() {},
    registerTool(tool: { name: string } & Tool) {
      tools[tool.name] = tool;
    },
    on(name: string, handler: Handler) {
      handlers[name] = handler;
    },
    appendEntry() {},
    sendUserMessage() {},
    events,
  } as never);
  return { tools, handlers, events };
}

function persistedGoalId(cwd: string): string {
  try {
    return goalIdentity(
      parseGoalFrontmatter(
        readFileSync(goalStatePath(cwd, GOAL_SESSION), "utf8"),
      ),
    );
  } catch {
    return "";
  }
}

function ctx(
  cwd: string,
  nativeReceipts = true,
  receiptSession = GOAL_SESSION,
  receiptGoalId?: string,
) {
  const completedRuns = [
    "run-domain",
    "run-prompt",
    "review-run",
    "security-run",
    "double-run",
  ];
  return {
    cwd,
    isIdle: () => true,
    sessionManager: {
      getEntries: () =>
        nativeReceipts
          ? [
              {
                type: "custom",
                customType: "conductor-native-receipt",
                data: {
                  status: "complete",
                  runIds: completedRuns,
                  sessionId: receiptSession,
                  goalId: receiptGoalId ?? persistedGoalId(cwd),
                  eventKey: "native:goal-gate",
                },
              },
            ]
          : [],
      getLeafId: () => "leaf",
      getSessionFile: () => GOAL_SESSION,
      getSessionId: () => "goal-gate-session",
    },
    ui: { notify() {}, setStatus() {} },
  };
}

async function completeContract(cwd: string): Promise<void> {
  const path = goalStatePath(cwd, GOAL_SESSION);
  let text = await readFile(path, "utf8");
  text = text
    .replace("Define one observable end state.", "All required behavior is proven.")
    .replace(
      "Define exact commands or artifacts that prove the condition.",
      "Run npm test and inspect runtime evidence.",
    )
    .replace(
      "Record safety, compatibility, and non-regression boundaries.",
      "Do not copy auth or weaken safety.",
    )
    .replace(
      "Record files, packages, systems, and protected state in scope.",
      "The current repository and portable package are in scope.",
    )
    .replace(
      "Stop with the exact unlock rather than weakening a safety or evidence requirement.",
      "Stop when a required permission or credential is missing.",
    );
  await writeFile(path, text);
}

async function artifact(cwd: string, stem: string, content = stem) {
  const dir = join(dirname(goalStatePath(cwd, GOAL_SESSION)), "artifacts");
  await mkdir(dir, { recursive: true });
  const digest = (await import("node:crypto"))
    .createHash("sha256")
    .update(content)
    .digest("hex");
  const path = join(dir, `${stem}-${digest}.md`);
  await writeFile(path, content);
  return { path: relative(cwd, path), digest };
}

async function gate(tool: Tool, input: Record<string, unknown>, cwd: string) {
  return tool.execute("gate", input, undefined, undefined, ctx(cwd));
}

test("published goal gate schema matches persisted task constraints", async () => {
  const schema = JSON.parse(
    await readFile(
      new URL("../schemas/goal-gate.schema.json", import.meta.url),
      "utf8",
    ),
  );
  const task = schema.properties.tasks.items.properties;
  assert.equal(task.id.pattern, "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$");
  assert.equal(task.allowedPaths.uniqueItems, true);
  assert.equal(task.allowedPaths.minItems, 1);
  assert.equal(schema.properties.action.enum.includes("accept_directive"), true);
  assert.deepEqual(schema.properties.strategy.enum, ["sequential", "parallel"]);
  assert.deepEqual(schema.properties.promptCouncil.enum, ["skip", "required"]);
  assert.deepEqual(schema.properties.reviewMode.enum, ["final-only", "per-increment"]);
  assert.deepEqual(schema.properties.contract.required, [
    "condition",
    "verification",
    "constraints",
    "boundaries",
    "blockedStop",
  ]);
  assert.equal(schema.required.includes("expectedRevision"), true);
});

test("contract_ready atomically persists the supplied intake contract", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-contract-"));
  try {
    await writeNewGoal(cwd, "Complete the requested refactor", GOAL_SESSION);
    const tool = harness().tools.goal_gate;

    await gate(tool, {
      action: "contract_ready",
      summary: "contract captured",
      expectedRevision: 1,
      contract: {
        condition: "Every required refactor capability is implemented.",
        verification: "Run the complete migration verification suite.",
        constraints: "Preserve source repositories and production safety.",
        boundaries: "The target monolith and read-only source evidence are in scope.",
        blockedStop: "Stop only when a required permission has no safe local substitute.",
      },
    }, cwd);

    const snapshot = await readGoalSnapshot(cwd, GOAL_SESSION);
    assert.equal(snapshot.phase, "research");
    assert.equal(snapshot.revision, 2);
    assert.equal(
      extractGoalSection(snapshot.text, "Condition"),
      "Every required refactor capability is implemented.",
    );
    assert.equal(
      extractGoalSection(snapshot.text, "Verification"),
      "Run the complete migration verification suite.",
    );
    assert.equal(
      extractGoalSection(snapshot.text, "Constraints"),
      "Preserve source repositories and production safety.",
    );
    assert.equal(
      extractGoalSection(snapshot.text, "Boundaries"),
      "The target monolith and read-only source evidence are in scope.",
    );
    assert.equal(
      extractGoalSection(snapshot.text, "Blocked stop"),
      "Stop only when a required permission has no safe local substitute.",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("ordinary goals skip prompt council and use final-only review", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-gate-simple-"));
  try {
    await writeNewGoal(cwd, "Make one bounded change", GOAL_SESSION);
    await completeContract(cwd);
    const tool = harness().tools.goal_gate;
    await gate(tool, {
      action: "contract_ready",
      summary: "contract complete",
      expectedRevision: 1,
    }, cwd);
    const research = await artifact(cwd, "simple-research");
    await gate(tool, {
      action: "research_ready",
      summary: "baseline inspected",
      expectedRevision: 2,
      promptCouncil: "skip",
      evidence: [{ summary: "research", kind: "research", artifact: research.path, digest: research.digest }],
    }, cwd);
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).phase, "plan");
    const plan = await artifact(cwd, "simple-plan");
    await gate(tool, {
      action: "plan_ready",
      summary: "bounded plan",
      expectedRevision: 3,
      evidence: [{ summary: "plan", kind: "plan", artifact: plan.path, digest: plan.digest }],
      tasks: [{ id: "simple", text: "Make and verify one change", priority: "MUST", source: "original", allowedPaths: ["src/**"] }],
    }, cwd);
    const snapshot = await readGoalSnapshot(cwd, GOAL_SESSION);
    assert.equal(snapshot.phase, "execute");
    assert.equal(snapshot.fields.prompt_council, "skip");
    assert.equal(snapshot.fields.review_mode, "final-only");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("goal gate enforces the complete research-first pipeline", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-gate-"));
  try {
    await writeNewGoal(cwd, "Implement the requested system completely", GOAL_SESSION);
    await completeContract(cwd);
    const h = harness();
    const tool = h.tools.goal_gate;
    assert.ok(tool);

    await gate(tool, {
      action: "contract_ready",
      summary: "contract complete",
      expectedRevision: 1,
    }, cwd);
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).phase, "research");

    const research = await artifact(cwd, "research");
    await gate(tool, {
      action: "research_ready",
      summary: "baseline researched",
      expectedRevision: 2,
      promptCouncil: "required",
      evidence: [{ summary: "research", kind: "research", artifact: research.path, digest: research.digest }],
    }, cwd);

    const domain = await artifact(cwd, "domain");
    const engineering = await artifact(cwd, "engineering");
    const critique = await artifact(cwd, "critique");
    const prompt = await artifact(cwd, "task-prompt");
    await gate(tool, {
      action: "prompts_ready",
      summary: "council synthesized",
      expectedRevision: 3,
      evidence: [
        { summary: "domain", kind: "domain-prompt", reviewer: "domain-genius", runId: "run-domain", artifact: domain.path, digest: domain.digest },
        { summary: "engineering", kind: "engineering-prompt", reviewer: "prompt-engineering-expert", runId: "run-prompt", artifact: engineering.path, digest: engineering.digest },
        { summary: "critique", kind: "prompt-critique", artifact: critique.path, digest: critique.digest },
        { summary: "synthesis", kind: "task-prompt", artifact: prompt.path, digest: prompt.digest },
      ],
    }, cwd);

    const plan = await artifact(cwd, "plan");
    await gate(tool, {
      action: "plan_ready",
      summary: "plan schema accepted and auto-approved",
      expectedRevision: 4,
      reviewMode: "per-increment",
      evidence: [
        { summary: "plan", kind: "plan", artifact: plan.path, digest: plan.digest },
        { summary: "task prompt", kind: "task-prompt", artifact: prompt.path, digest: prompt.digest },
      ],
      tasks: [{ id: "task-1", text: "Implement and verify", priority: "MUST", source: "original", allowedPaths: ["src/**", "README.md"], promptArtifact: prompt.path, promptDigest: prompt.digest }],
    }, cwd);
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).fields.plan_approved, "true");

    await gate(tool, {
      action: "increment_complete",
      summary: "task implemented and double-checked",
      expectedRevision: 5,
      sourceRevision: 0,
      unresolvedCritical: 0,
      taskIds: ["task-1"],
      docsImpact: { kind: "updated", paths: ["README.md"] },
      evidence: [
        { summary: "tests", command: "npm test", exitCode: 0 },
        { summary: "review", reviewer: "reviewer", runId: "review-run" },
      ],
    }, cwd);
    assert.equal((await readGoalChecklist(cwd, GOAL_SESSION)).items[0]?.status, "PROVEN");

    await gate(tool, {
      action: "execution_complete",
      summary: "every MUST increment is proven",
      expectedRevision: 6,
    }, cwd);
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).phase, "validate");
    await gate(tool, {
      action: "validation_passed",
      summary: "aggregate validation passed",
      expectedRevision: 7,
      sourceRevision: 0,
      evidence: [{ summary: "aggregate", command: "npm test", exitCode: 0 }],
    }, cwd);
    await gate(tool, {
      action: "review_passed",
      summary: "independent review clean",
      expectedRevision: 8,
      sourceRevision: 0,
      unresolvedCritical: 0,
      evidence: [{ summary: "review", reviewer: "software-security-reviewer", runId: "security-run" }],
    }, cwd);
    await assert.rejects(
      gate(tool, {
        action: "double_check_passed",
        summary: "cannot skip the skill",
        expectedRevision: 9,
        sourceRevision: 0,
        evidence: [{ summary: "check", command: "npm test", exitCode: 0 }],
      }, cwd),
      /double-check skill/i,
    );
    await h.handlers.before_agent_start(
      {
        systemPrompt: "base",
        prompt: '<skill name="double-check"># Double Check</skill>',
      },
      ctx(cwd),
    );
    assert.equal(
      (await readGoalSnapshot(cwd, GOAL_SESSION)).fields.double_check_started,
      "true",
    );
    await gate(tool, {
      action: "double_check_passed",
      summary: "final double-check clean",
      expectedRevision: 10,
      sourceRevision: 0,
      evidence: [
        { summary: "check", command: "npm test", exitCode: 0 },
        { summary: "double", reviewer: "reviewer", runId: "double-run" },
      ],
    }, cwd);
    await gate(tool, {
      action: "achieved",
      summary: "all MUST requirements proven",
      expectedRevision: 11,
    }, cwd);
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).status, "achieved");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("mutated prompt bytes and self-review cannot pass gates", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-gate-negative-"));
  try {
    await writeNewGoal(cwd, "Reject stale evidence", GOAL_SESSION);
    await completeContract(cwd);
    const tool = harness().tools.goal_gate;
    await gate(tool, { action: "contract_ready", summary: "ready", expectedRevision: 1 }, cwd);
    const research = await artifact(cwd, "research");
    await writeFile(join(cwd, research.path), "mutated");
    await assert.rejects(
      gate(tool, {
        action: "research_ready",
        summary: "stale",
        expectedRevision: 2,
        evidence: [{ summary: "research", kind: "research", artifact: research.path, digest: research.digest }],
      }, cwd),
      /content-addressed/,
    );
    assert.notEqual(await artifactDigest(join(cwd, research.path)), research.digest);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("council and review identities require completed native receipts", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-native-receipt-"));
  try {
    const goal = await writeNewGoal(cwd, "Reject invented run IDs", GOAL_SESSION);
    await updateGoalFields(cwd, goal.revision, { phase: "prompt" }, GOAL_SESSION);
    const tool = harness().tools.goal_gate;
    const domain = await artifact(cwd, "domain");
    const engineering = await artifact(cwd, "engineering");
    const critique = await artifact(cwd, "critique");
    const prompt = await artifact(cwd, "task-prompt");
    await assert.rejects(
      tool.execute(
        "gate",
        {
          action: "prompts_ready",
          summary: "invented identities",
          expectedRevision: 2,
          evidence: [
            { summary: "domain", kind: "domain-prompt", reviewer: "domain-genius", runId: "invented-domain", artifact: domain.path, digest: domain.digest },
            { summary: "engineering", kind: "engineering-prompt", reviewer: "prompt-engineering-expert", runId: "invented-prompt", artifact: engineering.path, digest: engineering.digest },
            { summary: "critique", kind: "prompt-critique", artifact: critique.path, digest: critique.digest },
            { summary: "prompt", kind: "task-prompt", artifact: prompt.path, digest: prompt.digest },
          ],
        },
        undefined,
        undefined,
        ctx(cwd, false),
      ),
      /completed native/,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("same-turn completed native receipts satisfy the prompt gate before session persistence", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-live-native-receipt-"));
  try {
    const goal = await writeNewGoal(cwd, "Accept live same-turn run IDs", GOAL_SESSION);
    await updateGoalFields(cwd, goal.revision, { phase: "prompt" }, GOAL_SESSION);
    const h = harness();
    const tool = h.tools.goal_gate;
    const domain = await artifact(cwd, "live-domain");
    const engineering = await artifact(cwd, "live-engineering");
    const critique = await artifact(cwd, "live-critique");
    const prompt = await artifact(cwd, "live-task-prompt");
    h.events.emit(CONDUCTOR_NATIVE_RECEIPT_EVENT, {
      sessionId: GOAL_SESSION,
      goalId: persistedGoalId(cwd),
      status: "complete",
      eventKey: "native:live-complete",
      runIds: ["live-domain-run", "live-engineering-run"],
    });

    await tool.execute(
      "gate",
      {
        action: "prompts_ready",
        summary: "same-turn native runs completed",
        expectedRevision: 2,
        evidence: [
          { summary: "domain", kind: "domain-prompt", reviewer: "domain-genius", runId: "live-domain-run", artifact: domain.path, digest: domain.digest },
          { summary: "engineering", kind: "engineering-prompt", reviewer: "prompt-engineering-expert", runId: "live-engineering-run", artifact: engineering.path, digest: engineering.digest },
          { summary: "critique", kind: "prompt-critique", artifact: critique.path, digest: critique.digest },
          { summary: "prompt", kind: "task-prompt", artifact: prompt.path, digest: prompt.digest },
        ],
      },
      undefined,
      undefined,
      ctx(cwd, false),
    );
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).phase, "plan");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a same-turn failed receipt revokes prior completion before prompt gating", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-revoked-native-receipt-"));
  try {
    const goal = await writeNewGoal(cwd, "Reject revoked completed runs", GOAL_SESSION);
    await updateGoalFields(cwd, goal.revision, { phase: "prompt" }, GOAL_SESSION);
    const h = harness();
    const tool = h.tools.goal_gate;
    const domain = await artifact(cwd, "revoked-domain");
    const engineering = await artifact(cwd, "revoked-engineering");
    const critique = await artifact(cwd, "revoked-critique");
    const prompt = await artifact(cwd, "revoked-task-prompt");
    h.events.emit(CONDUCTOR_NATIVE_RECEIPT_EVENT, {
      sessionId: GOAL_SESSION,
      goalId: persistedGoalId(cwd),
      status: "complete",
      eventKey: "native:revoked-complete",
      runIds: ["revoked-domain-run", "revoked-engineering-run"],
    });
    h.events.emit(CONDUCTOR_NATIVE_RECEIPT_EVENT, {
      sessionId: GOAL_SESSION,
      goalId: persistedGoalId(cwd),
      status: "failed",
      eventKey: "native:revoked-failed",
      runIds: ["revoked-engineering-run"],
    });

    await assert.rejects(
      tool.execute(
        "gate",
        {
          action: "prompts_ready",
          summary: "failed run cannot remain complete",
          expectedRevision: 2,
          evidence: [
            { summary: "domain", kind: "domain-prompt", reviewer: "domain-genius", runId: "revoked-domain-run", artifact: domain.path, digest: domain.digest },
            { summary: "engineering", kind: "engineering-prompt", reviewer: "prompt-engineering-expert", runId: "revoked-engineering-run", artifact: engineering.path, digest: engineering.digest },
            { summary: "critique", kind: "prompt-critique", artifact: critique.path, digest: critique.digest },
            { summary: "prompt", kind: "task-prompt", artifact: prompt.path, digest: prompt.digest },
          ],
        },
        undefined,
        undefined,
        ctx(cwd, false),
      ),
      /completed native/,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("same-turn failure overrides a previously persisted completion", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-live-failure-overrides-persisted-"));
  try {
    const goal = await writeNewGoal(cwd, "Reject stale persisted completion", GOAL_SESSION);
    await updateGoalFields(cwd, goal.revision, { phase: "prompt" }, GOAL_SESSION);
    const h = harness();
    const domain = await artifact(cwd, "override-domain");
    const engineering = await artifact(cwd, "override-engineering");
    const critique = await artifact(cwd, "override-critique");
    const prompt = await artifact(cwd, "override-task-prompt");
    h.events.emit(CONDUCTOR_NATIVE_RECEIPT_EVENT, {
      sessionId: GOAL_SESSION,
      goalId: persistedGoalId(cwd),
      status: "failed",
      eventKey: "native:override-failed",
      runIds: ["run-prompt"],
    });

    await assert.rejects(
      h.tools.goal_gate.execute(
        "gate",
        {
          action: "prompts_ready",
          summary: "live failure overrides persisted complete",
          expectedRevision: 2,
          evidence: [
            { summary: "domain", kind: "domain-prompt", reviewer: "domain-genius", runId: "run-domain", artifact: domain.path, digest: domain.digest },
            { summary: "engineering", kind: "engineering-prompt", reviewer: "prompt-engineering-expert", runId: "run-prompt", artifact: engineering.path, digest: engineering.digest },
            { summary: "critique", kind: "prompt-critique", artifact: critique.path, digest: critique.digest },
            { summary: "prompt", kind: "task-prompt", artifact: prompt.path, digest: prompt.digest },
          ],
        },
        undefined,
        undefined,
        ctx(cwd, true),
      ),
      /completed native/,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("foreign persisted native receipts cannot satisfy prompt gates", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-foreign-native-receipt-"));
  try {
    const goal = await writeNewGoal(cwd, "Reject foreign completed runs", GOAL_SESSION);
    await updateGoalFields(cwd, goal.revision, { phase: "prompt" }, GOAL_SESSION);
    const tool = harness().tools.goal_gate;
    const domain = await artifact(cwd, "foreign-domain");
    const engineering = await artifact(cwd, "foreign-engineering");
    const critique = await artifact(cwd, "foreign-critique");
    const prompt = await artifact(cwd, "foreign-task-prompt");

    await assert.rejects(
      tool.execute(
        "gate",
        {
          action: "prompts_ready",
          summary: "foreign receipts must fail",
          expectedRevision: 2,
          evidence: [
            { summary: "domain", kind: "domain-prompt", reviewer: "domain-genius", runId: "run-domain", artifact: domain.path, digest: domain.digest },
            { summary: "engineering", kind: "engineering-prompt", reviewer: "prompt-engineering-expert", runId: "run-prompt", artifact: engineering.path, digest: engineering.digest },
            { summary: "critique", kind: "prompt-critique", artifact: critique.path, digest: critique.digest },
            { summary: "prompt", kind: "task-prompt", artifact: prompt.path, digest: prompt.digest },
          ],
        },
        undefined,
        undefined,
        ctx(cwd, true, "/tmp/foreign-goal-session.jsonl"),
      ),
      /completed native/,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("completed native receipts cannot be reused by a later goal binding", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-stale-native-receipt-"));
  try {
    const goal = await writeNewGoal(cwd, "First goal binding", GOAL_SESSION);
    const firstGoalId = goalIdentity(goal.fields);
    let current = await updateGoalFields(
      cwd,
      goal.revision,
      { phase: "prompt" },
      GOAL_SESSION,
    );
    current = await updateGoalFields(
      cwd,
      current.revision,
      { creation_request_id: "replacement-goal-binding" },
      GOAL_SESSION,
    );
    const domain = await artifact(cwd, "stale-domain");
    const engineering = await artifact(cwd, "stale-engineering");
    const critique = await artifact(cwd, "stale-critique");
    const prompt = await artifact(cwd, "stale-task-prompt");
    await assert.rejects(
      harness().tools.goal_gate.execute(
        "gate",
        {
          action: "prompts_ready",
          summary: "old goal receipt must not carry forward",
          expectedRevision: current.revision,
          evidence: [
            { summary: "domain", kind: "domain-prompt", reviewer: "domain-genius", runId: "run-domain", artifact: domain.path, digest: domain.digest },
            { summary: "engineering", kind: "engineering-prompt", reviewer: "prompt-engineering-expert", runId: "run-prompt", artifact: engineering.path, digest: engineering.digest },
            { summary: "critique", kind: "prompt-critique", artifact: critique.path, digest: critique.digest },
            { summary: "prompt", kind: "task-prompt", artifact: prompt.path, digest: prompt.digest },
          ],
        },
        undefined,
        undefined,
        ctx(cwd, true, GOAL_SESSION, firstGoalId),
      ),
      /completed native/,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Conductor lane events cannot forge goal prompt native receipts", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-conductor-live-receipt-"));
  try {
    const goal = await writeNewGoal(cwd, "Accept Conductor live receipts", GOAL_SESSION);
    await updateGoalFields(cwd, goal.revision, { phase: "prompt" }, GOAL_SESSION);
    const goalHarness = harness();
    const conductorTools: Record<string, Tool> = {};
    conductorExtension({
      registerCommand() {},
      registerTool(tool: { name: string } & Tool) {
        conductorTools[tool.name] = tool;
      },
      on() {},
      appendEntry() {},
      events: goalHarness.events,
      sendMessage() {},
    } as never);
    const runtimeCtx = ctx(cwd, false);
    for (const [index, runId] of ["bridge-domain", "bridge-engineering"].entries()) {
      // SECURITY: captured test harness tool calls use fixed local fixtures only.
      const add = await conductorTools.conductor.execute(
        `add-${index}`,
        { action: "add_task", text: `Bridge task ${index}`, allowedPaths: ["src/**"] },
        undefined,
        undefined,
        runtimeCtx,
      );
      // SECURITY: fixed test-only event data validates untrusted receipt rejection.
      await conductorTools.conductor.execute(
        `start-${index}`,
        {
          action: "lane_event",
          taskId: add.details.taskId,
          eventKey: `bridge-start-${index}`,
          eventType: "started",
          nativeRunId: runId,
          agent: index === 0 ? "domain-genius" : "prompt-engineering-expert",
          authority: "read-only",
        },
        undefined,
        undefined,
        runtimeCtx,
      );
      // SECURITY: fixed test-only event data validates untrusted receipt rejection.
      await conductorTools.conductor.execute(
        `terminal-${index}`,
        {
          action: "lane_event",
          taskId: add.details.taskId,
          eventKey: `bridge-terminal-${index}`,
          eventType: "terminal",
          nativeRunId: runId,
          agent: index === 0 ? "domain-genius" : "prompt-engineering-expert",
          authority: "read-only",
        },
        undefined,
        undefined,
        runtimeCtx,
      );
    }

    const domain = await artifact(cwd, "bridge-domain");
    const engineering = await artifact(cwd, "bridge-engineering");
    const critique = await artifact(cwd, "bridge-critique");
    const prompt = await artifact(cwd, "bridge-task-prompt");
    const revision = (await readGoalSnapshot(cwd, GOAL_SESSION)).revision;
    await assert.rejects(goalHarness.tools.goal_gate.execute(
      "gate",
      {
        action: "prompts_ready",
        summary: "Conductor bridge is visible immediately",
        expectedRevision: revision,
        evidence: [
          { summary: "domain", kind: "domain-prompt", reviewer: "domain-genius", runId: "bridge-domain", artifact: domain.path, digest: domain.digest },
          { summary: "engineering", kind: "engineering-prompt", reviewer: "prompt-engineering-expert", runId: "bridge-engineering", artifact: engineering.path, digest: engineering.digest },
          { summary: "critique", kind: "prompt-critique", artifact: critique.path, digest: critique.digest },
          { summary: "prompt", kind: "task-prompt", artifact: prompt.path, digest: prompt.digest },
        ],
      },
      undefined,
      undefined,
      runtimeCtx,
    ), /completed native/);
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).phase, "prompt");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("failed acceptance can revise one task prompt through the public gate", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-prompt-revision-"));
  try {
    const goal = await writeNewGoal(cwd, "Revise a rejected task prompt", GOAL_SESSION);
    const oldPrompt = await artifact(cwd, "prompt-old", "old prompt");
    const newPrompt = await artifact(cwd, "prompt-new", "new prompt");
    const added = await appendGoalTasks(cwd, 0, [
      { id: "task-revise", text: "Retry rejected work", priority: "MUST", source: "original", allowedPaths: ["src/**"] },
    ], GOAL_SESSION);
    await updateGoalChecklist(cwd, added.revision, (current) => ({
      ...current,
      revision: current.revision + 1,
      items: current.items.map((item) => ({ ...item, promptArtifact: oldPrompt.path, promptDigest: oldPrompt.digest })),
      lanes: [
        {
          taskId: "task-revise",
          nativeRunId: "failed-run",
          agent: "software-implementer",
          authority: "read-only",
          state: "failed",
          attempt: 1,
          retryCap: 2,
          failureClass: "acceptance",
          promptArtifact: oldPrompt.path,
          promptDigest: oldPrompt.digest,
          recoveryHistory: [],
          eventKeys: ["failed"],
        },
      ],
    }), GOAL_SESSION);
    await updateGoalFields(cwd, goal.revision, { phase: "execute", plan_approved: true, checklist_revision: 2 }, GOAL_SESSION);
    const tool = harness().tools.goal_gate;
    await gate(tool, {
      action: "revise_task_prompt",
      summary: "replace rejected instructions",
      expectedRevision: 2,
      taskIds: ["task-revise"],
      evidence: [
        { summary: "new task prompt", kind: "task-prompt", artifact: newPrompt.path, digest: newPrompt.digest },
      ],
    }, cwd);
    const revised = await readGoalChecklist(cwd, GOAL_SESSION);
    assert.equal(revised.items[0]?.promptDigest, newPrompt.digest);
    assert.equal(revised.items[0]?.status, "UNKNOWN");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("execute-phase delegation requires the immutable task prompt receipt", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-dispatch-"));
  try {
    const goal = await writeNewGoal(cwd, "Dispatch exact prompts", GOAL_SESSION);
    const prompt = await artifact(cwd, "delegated-prompt", "Exact delegated instructions");
    const added = await appendGoalTasks(cwd, 0, [
      { id: "task-delegate", text: "Delegate exact work", priority: "MUST", source: "original", allowedPaths: ["src/**"] },
    ], GOAL_SESSION);
    await updateGoalChecklist(cwd, added.revision, (current) => ({
      ...current,
      revision: current.revision + 1,
      items: current.items.map((item) => ({ ...item, promptArtifact: prompt.path, promptDigest: prompt.digest })),
    }), GOAL_SESSION);
    await updateGoalFields(cwd, goal.revision, {
      phase: "execute",
      plan_approved: true,
      checklist_revision: 2,
    }, GOAL_SESSION);
    const h = harness();
    const missing = await h.handlers.tool_call(
      { toolName: "subagent", toolCallId: "sub-1", input: { agent: "reviewer", task: "Review" } },
      ctx(cwd),
    );
    assert.match(missing.reason, /prompt artifact path/);
    const accepted = await h.handlers.tool_call(
      {
        toolName: "subagent",
        toolCallId: "sub-2",
        input: {
          agent: "reviewer",
          task: `task-delegate read ${prompt.path} sha256 ${prompt.digest}`,
        },
      },
      ctx(cwd),
    );
    assert.equal(accepted, undefined);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("approved goal mutations stay inside task-owned paths", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-scope-"));
  try {
    const goal = await writeNewGoal(cwd, "Enforce owned paths", GOAL_SESSION);
    const tasks = await appendGoalTasks(cwd, 0, [
      { id: "task-scope", text: "Edit source only", priority: "MUST", source: "original", allowedPaths: ["src/**"] },
    ], GOAL_SESSION);
    await updateGoalFields(cwd, goal.revision, {
      phase: "execute",
      plan_approved: true,
      checklist_revision: tasks.revision,
    }, GOAL_SESSION);
    const h = harness();
    const allowed = await h.handlers.tool_call(
      { toolName: "edit", toolCallId: "allowed", input: { path: "src/app.ts" } },
      ctx(cwd),
    );
    assert.equal(allowed, undefined);
    const blocked = await h.handlers.tool_call(
      { toolName: "edit", toolCallId: "blocked", input: { path: "README.md" } },
      ctx(cwd),
    );
    assert.match(blocked.reason, /does not own mutation path/);
    const astAllowed = await h.handlers.tool_call(
      { toolName: "ast_grep_replace", toolCallId: "ast-allowed", input: { path: "src/app.ts" } },
      ctx(cwd),
    );
    assert.equal(astAllowed, undefined);
    const astBlocked = await h.handlers.tool_call(
      { toolName: "ast_grep_replace", toolCallId: "ast-blocked", input: { path: "README.md" } },
      ctx(cwd),
    );
    assert.match(astBlocked.reason, /does not own mutation path/);
    const renameAllowed = await h.handlers.tool_call(
      { toolName: "lsp_navigation", toolCallId: "rename-allowed", input: { operation: "rename", path: "src/app.ts" } },
      ctx(cwd),
    );
    assert.equal(renameAllowed, undefined);
    const renameBlocked = await h.handlers.tool_call(
      { toolName: "lsp_navigation", toolCallId: "rename-blocked", input: { operation: "rename", path: "README.md" } },
      ctx(cwd),
    );
    assert.match(renameBlocked.reason, /does not own mutation path/);
    const navigation = await h.handlers.tool_call(
      { toolName: "lsp_navigation", toolCallId: "hover", input: { operation: "hover", path: "README.md" } },
      ctx(cwd),
    );
    assert.equal(navigation, undefined);
    const controlFile = await h.handlers.tool_call(
      {
        toolName: "write",
        toolCallId: "control-file",
        input: { path: relative(cwd, goalStatePath(cwd, GOAL_SESSION)) },
      },
      ctx(cwd),
    );
    assert.match(controlFile.reason, /extension-owned/);
    const shell = await h.handlers.tool_call(
      { toolName: "bash", toolCallId: "shell", input: { command: "rm src/app.ts" } },
      ctx(cwd),
    );
    assert.match(shell.reason, /limited to inspection|not scope-verifiable/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("editing an already-untracked source file invalidates evidence again", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-untracked-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["config", "user.email", "tests@example.com"], { cwd });
    execFileSync("git", ["config", "user.name", "Tests"], { cwd });
    await writeFile(join(cwd, "tracked.txt"), "baseline\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd });
    execFileSync("git", ["commit", "-qm", "baseline"], { cwd });
    const goal = await writeNewGoal(cwd, "Track untracked content", GOAL_SESSION);
    const tasks = await appendGoalTasks(cwd, 0, [
      { id: "task-new", text: "Create a file", priority: "MUST", source: "original", allowedPaths: ["new.txt"] },
    ], GOAL_SESSION);
    await updateGoalFields(cwd, goal.revision, { phase: "execute", plan_approved: true, checklist_revision: tasks.revision }, GOAL_SESSION);
    const h = harness();
    await h.handlers.tool_call(
      { toolName: "write", toolCallId: "create", input: { path: "new.txt" } },
      ctx(cwd),
    );
    await writeFile(join(cwd, "new.txt"), "first\n");
    await h.handlers.tool_result({ toolCallId: "create", isError: false }, ctx(cwd));
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).fields.source_revision, "1");
    await h.handlers.tool_call(
      { toolName: "edit", toolCallId: "edit", input: { path: "new.txt" } },
      ctx(cwd),
    );
    await writeFile(join(cwd, "new.txt"), "second\n");
    await h.handlers.tool_result({ toolCallId: "edit", isError: false }, ctx(cwd));
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).fields.source_revision, "2");
    await writeFile(join(cwd, "new.txt"), Buffer.alloc(17 * 1024 * 1024, 1));
    await h.handlers.tool_call(
      { toolName: "edit", toolCallId: "large", input: { path: "new.txt" } },
      ctx(cwd),
    );
    await writeFile(join(cwd, "new.txt"), Buffer.alloc(17 * 1024 * 1024, 2));
    await h.handlers.tool_result({ toolCallId: "large", isError: false }, ctx(cwd));
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).fields.source_revision, "3");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a defect repair during double-check rolls back to fresh execution proof", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-double-check-repair-"));
  try {
    await writeFile(join(cwd, "tracked.txt"), "before\n");
    const goal = await writeNewGoal(cwd, "Repair final defects", GOAL_SESSION);
    const checklist = await appendGoalTasks(
      cwd,
      0,
      [
        {
          id: "repair-task",
          text: "Repair and prove the defect",
          priority: "MUST",
          source: "original",
          allowedPaths: ["tracked.txt"],
        },
      ],
      GOAL_SESSION,
    );
    await updateGoalChecklist(
      cwd,
      checklist.revision,
      (current) => ({
        ...current,
        revision: current.revision + 1,
        items: current.items.map((item) => ({
          ...item,
          status: "PROVEN",
          evidenceRevision: 0,
        })),
      }),
      GOAL_SESSION,
    );
    await updateGoalFields(
      cwd,
      goal.revision,
      {
        phase: "double-check",
        plan_approved: true,
        source_revision: 0,
        validated_revision: 0,
        reviewed_revision: 0,
        double_check_started: true,
      },
      GOAL_SESSION,
    );
    const h = harness();
    await h.handlers.tool_call(
      { toolName: "edit", toolCallId: "repair", input: { path: "tracked.txt" } },
      ctx(cwd),
    );
    await writeFile(join(cwd, "tracked.txt"), "after\n");
    await h.handlers.tool_result(
      { toolCallId: "repair", isError: true },
      ctx(cwd),
    );
    const repaired = await readGoalSnapshot(cwd, GOAL_SESSION);
    assert.equal(repaired.phase, "execute");
    assert.equal(repaired.fields.source_revision, "1");
    assert.equal(repaired.fields.validated_revision, "-1");
    assert.equal(repaired.fields.reviewed_revision, "-1");
    assert.equal(repaired.fields.double_check_started, "false");
    await assert.rejects(
      gate(h.tools.goal_gate, {
        action: "execution_complete",
        summary: "stale task proof must not pass",
        expectedRevision: repaired.revision,
      }, cwd),
      /current-revision proof/i,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("pending additive directives prevent goal completion", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-pending-directive-"));
  try {
    const goal = await writeNewGoal(cwd, "Finish every tracked instruction", GOAL_SESSION);
    await appendGoalDirective(cwd, GOAL_SESSION, "Also update the migration documentation");
    await updateGoalFields(cwd, goal.revision, {
      phase: "complete",
      source_revision: 0,
      validated_revision: 0,
      reviewed_revision: 0,
      double_checked_revision: 0,
      unresolved_critical: 0,
    }, GOAL_SESSION);
    const tool = harness().tools.goal_gate;
    await assert.rejects(
      gate(tool, {
        action: "achieved",
        summary: "premature completion",
        expectedRevision: 2,
      }, cwd),
      /Pending additive directives prevent goal completion/,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("goal completion and additive input are atomic", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-achieve-race-"));
  try {
    const goal = await writeNewGoal(cwd, "Complete without dropping input", GOAL_SESSION);
    await updateGoalFields(cwd, goal.revision, {
      phase: "complete",
      source_revision: 0,
      validated_revision: 0,
      reviewed_revision: 0,
      double_checked_revision: 0,
      unresolved_critical: 0,
    }, GOAL_SESSION);

    const results = await Promise.allSettled([
      appendGoalDirective(cwd, GOAL_SESSION, "Also update the release notes"),
      achieveGoalAtomically(cwd, GOAL_SESSION, 2, "all work complete"),
    ]);
    assert.equal(
      results.filter((result) => result.status === "fulfilled").length,
      1,
    );
    const snapshot = await readGoalSnapshot(cwd, GOAL_SESSION);
    const inboxPath = join(dirname(goalStatePath(cwd, GOAL_SESSION)), "inbox.json");
    let pending = 0;
    try {
      const inbox = JSON.parse(await readFile(inboxPath, "utf8")) as {
        items: Array<{ status: string }>;
      };
      pending = inbox.items.filter((item) => item.status === "pending").length;
    } catch {
      pending = 0;
    }
    assert.equal(snapshot.status === "achieved" && pending > 0, false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("goal completion and checklist growth are atomic", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-task-race-"));
  try {
    const goal = await writeNewGoal(cwd, "Complete without dropping tasks", GOAL_SESSION);
    await updateGoalFields(cwd, goal.revision, {
      phase: "complete",
      source_revision: 0,
      validated_revision: 0,
      reviewed_revision: 0,
      double_checked_revision: 0,
      unresolved_critical: 0,
    }, GOAL_SESSION);

    const results = await Promise.allSettled([
      appendGoalTasks(cwd, 0, [
        {
          id: "task-racing-addition",
          text: "Also verify release notes",
          priority: "MUST",
          source: "user",
          allowedPaths: ["docs/**"],
        },
      ], GOAL_SESSION),
      achieveGoalAtomically(cwd, GOAL_SESSION, 2, "all work complete"),
    ]);
    assert.equal(
      results.filter((result) => result.status === "fulfilled").length,
      1,
    );
    const snapshot = await readGoalSnapshot(cwd, GOAL_SESSION);
    const checklist = await readGoalChecklist(cwd, GOAL_SESSION);
    assert.equal(
      snapshot.status === "achieved" &&
        checklist.items.some((item) => item.status !== "PROVEN"),
      false,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("paused goals protect every session control file", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-paused-control-"));
  try {
    const goal = await writeNewGoal(cwd, "Protect paused state", GOAL_SESSION);
    await updateGoalFields(cwd, goal.revision, { status: "paused" }, GOAL_SESSION);
    const h = harness();
    for (const [toolCallId, path] of [
      ["paused-state", relative(cwd, goalStatePath(cwd, GOAL_SESSION))],
      ["foreign-state", relative(cwd, goalStatePath(cwd, "/tmp/foreign-goal-session.jsonl"))],
    ]) {
      const blocked = await h.handlers.tool_call(
        { toolName: "write", toolCallId, input: { path } },
        ctx(cwd),
      );
      assert.match(blocked.reason, /extension-owned/);
    }
    const artifactWrite = await h.handlers.tool_call(
      {
        toolName: "write",
        toolCallId: "paused-artifact",
        input: {
          path: relative(
            cwd,
            join(
              dirname(goalStatePath(cwd, GOAL_SESSION)),
              "artifacts",
              "review.md",
            ),
          ),
        },
      },
      ctx(cwd),
    );
    assert.match(artifactWrite.reason, /Paused goals block/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a session without a local goal cannot edit another session's control files", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-foreign-control-"));
  try {
    const foreignSession = "/tmp/foreign-goal-session.jsonl";
    await writeNewGoal(cwd, "Foreign session state", foreignSession);
    const h = harness();
    const blocked = await h.handlers.tool_call(
      {
        toolName: "write",
        toolCallId: "foreign-control-without-local-goal",
        input: { path: relative(cwd, goalStatePath(cwd, foreignSession)) },
      },
      ctx(cwd),
    );
    assert.match(blocked.reason, /extension-owned/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("active goals force foreground delegation and block unscoped execution tools", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-tool-policy-"));
  try {
    await writeNewGoal(cwd, "Use one bounded child", GOAL_SESSION);
    await updateGoalFields(cwd, 1, {
      phase: "execute",
      plan_approved: true,
    }, GOAL_SESSION);
    const h = harness();
    const input: Record<string, unknown> = {
      agent: "reviewer",
      task: "Review the bounded change",
      async: true,
    };
    const delegation = await h.handlers.tool_call(
      { toolName: "subagent", toolCallId: "child", input },
      ctx(cwd),
    );
    assert.equal(delegation, undefined);
    assert.equal(input.async, false);
    const unscoped = await h.handlers.tool_call(
      {
        toolName: "ctx_execute",
        toolCallId: "unscoped",
        input: { language: "shell", code: "touch src/escape.ts" },
      },
      ctx(cwd),
    );
    assert.equal(unscoped.block, true);
    assert.match(unscoped.reason, /explicit scoped path|plan does not own/i);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("goal hook blocks source mutation before plan and permits only current-session artifacts", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-hook-"));
  try {
    await writeNewGoal(cwd, "Research before mutation", GOAL_SESSION);
    const h = harness();
    const blocked = await h.handlers.tool_call(
      { toolName: "edit", toolCallId: "1", input: { path: "src/app.ts" } },
      ctx(cwd),
    );
    assert.match(blocked.reason, /until plan_ready/);
    const stateWrite = await h.handlers.tool_call(
      {
        toolName: "write",
        toolCallId: "state",
        input: { path: relative(cwd, goalStatePath(cwd, GOAL_SESSION)) },
      },
      ctx(cwd),
    );
    assert.match(stateWrite.reason, /extension-owned/);
    const checklistWrite = await h.handlers.tool_call(
      {
        toolName: "write",
        toolCallId: "checklist",
        input: { path: relative(cwd, goalChecklistPath(cwd, GOAL_SESSION)) },
      },
      ctx(cwd),
    );
    assert.match(checklistWrite.reason, /extension-owned/);
    const artifactPath = relative(
      cwd,
      join(dirname(goalStatePath(cwd, GOAL_SESSION)), "artifacts", "research.md"),
    );
    const artifactWrite = await h.handlers.tool_call(
      { toolName: "write", toolCallId: "2", input: { path: artifactPath } },
      ctx(cwd),
    );
    assert.equal(artifactWrite, undefined);
    const foreignArtifactWrite = await h.handlers.tool_call(
      {
        toolName: "write",
        toolCallId: "foreign-artifact",
        input: {
          path: relative(
            cwd,
            join(
              dirname(goalStatePath(cwd, "/tmp/foreign-goal-session.jsonl")),
              "artifacts",
              "research.md",
            ),
          ),
        },
      },
      ctx(cwd),
    );
    assert.match(foreignArtifactWrite.reason, /extension-owned/);
    const unsafeBash = await h.handlers.tool_call(
      { toolName: "bash", toolCallId: "3", input: { command: "npm install" } },
      ctx(cwd),
    );
    assert.match(unsafeBash.reason, /inspection\/test Bash/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
