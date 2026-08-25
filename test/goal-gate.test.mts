import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import conductorExtension from "../extensions/conductor/index.ts";
import goalExtension, {
  freshSourceCommitCheck,
  sourceFingerprint,
} from "../extensions/goal/index.ts";
import {
  CONDUCTOR_NATIVE_RECEIPT_EVENT,
  extractGoalSection,
  goalIdentity,
  goalStatePath,
  liveSessionCapability,
  liveSessionIdentity,
  parseGoalFrontmatter,
} from "../extensions/shared/continuation.ts";
import {
  achieveGoalAtomically,
  appendGoalDirective,
  appendGoalTasks,
  artifactDigest,
  goalChecklistPath,
  materializeGoalArtifact,
  readGoalChecklist,
  readGoalSnapshot,
  readStableRegularFile,
  updateGoalChecklist,
  updateGoalFields,
  writeNewGoal,
} from "../extensions/goal/state.ts";
import { enqueueTaskItem } from "../extensions/shared/task-manager.ts";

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
      return Promise.all(
        [...(eventHandlers.get(name) ?? [])].map((handler) => handler(value)),
      );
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
  return {
    tools,
    handlers,
    events,
    listenerCount(name: string) {
      return eventHandlers.get(name)?.size ?? 0;
    },
  };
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
  entriesOverride?: unknown[],
  currentSession = GOAL_SESSION,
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
        entriesOverride ?? (nativeReceipts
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
          : []),
      getLeafId: () => "leaf",
      getSessionFile: () => currentSession,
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

async function persistNativeReceipt(
  cwd: string,
  currentSession: string,
  eventKey: string,
  status: "complete" | "failed",
  runIds: readonly string[],
): Promise<void> {
  const checklist = await readGoalChecklist(cwd, currentSession);
  await updateGoalChecklist(cwd, checklist.revision, (current) => ({
    ...current,
    revision: current.revision + 1,
    lanes: [
      ...current.lanes.filter((lane) => !runIds.includes(lane.nativeRunId)),
      ...runIds.map((runId) => ({
        taskId: `receipt-${runId}`,
        nativeRunId: runId,
        agent: "native-test-agent",
        authority: "read-only" as const,
        state: status === "complete" ? "terminal" as const : "failed" as const,
        attempt: 1,
        retryCap: 1,
        recoveryHistory: [],
        eventKeys: [eventKey],
        nativeReceiptStatus: status,
        nativeReceiptEventKey: eventKey,
      })),
    ],
  }), currentSession);
}

async function gate(tool: Tool, input: Record<string, unknown>, cwd: string) {
  return tool.execute("gate", input, undefined, undefined, ctx(cwd));
}

test("software QA persists complete command receipts in its authoritative report", async () => {
  const contract = await readFile(
    new URL("../agents/software/software-qa.md", import.meta.url),
    "utf8",
  );
  assert.match(contract, /exact command/i);
  assert.match(contract, /exit code/i);
  assert.match(contract, /bounded stdout\/stderr/i);
  assert.match(contract, /NOT RUN.*concrete reason/is);
  assert.match(contract, /persisted.*report.*not only.*transcript/is);
});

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
  assert.equal(schema.required.includes("expectedRevision"), false);
  assert.equal(schema.properties.evidence.items.properties.content.minLength, 1);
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

test("missing deterministic artifact prerequisites return a structured actionable outcome", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-missing-evidence-"));
  try {
    await writeNewGoal(cwd, "Bounded work", GOAL_SESSION);
    await completeContract(cwd);
    const tool = harness().tools.goal_gate;
    await gate(tool, { action: "contract_ready", summary: "ready" }, cwd);
    const result = await gate(tool, { action: "research_ready", summary: "no bytes" }, cwd) as {
      details: { status: string; prerequisites: Array<{ code: string }> };
    };
    assert.equal(result.details.status, "needs_action");
    assert.deepEqual(result.details.prerequisites.map((item) => item.code), ["artifact.missing"]);
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).phase, "research");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("research gate derives revision and materializes supplied inline evidence", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-inline-evidence-"));
  try {
    await writeNewGoal(cwd, "Bounded work", GOAL_SESSION);
    await completeContract(cwd);
    const tool = harness().tools.goal_gate;
    await gate(tool, { action: "contract_ready", summary: "ready" }, cwd);
    const result = await gate(tool, {
      action: "research_ready",
      summary: "research supplied as bytes",
      evidence: [{ summary: "research", content: "inspected local implementation" }],
    }, cwd) as { details: { phase: string } };
    assert.equal(result.details.phase, "plan");
    const artifacts = await readdir(join(dirname(goalStatePath(cwd, GOAL_SESSION)), "artifacts"));
    assert.match(artifacts[0]!, /^research-[0-9a-f]{64}\.md$/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("research gate replaces rewritten workspace reports with authenticated child bytes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-rewritten-child-evidence-"));
  const sessionRoot = await mkdtemp(
    join(tmpdir(), "goal-rewritten-child-session-"),
  );
  try {
    const fixture = await completedSubagentFixture(cwd, sessionRoot);
    await writeNewGoal(cwd, "Audit the right panel", fixture.parentSession);
    const tool = harness().tools.goal_gate;
    const goalCtx = ctx(
      cwd,
      false,
      fixture.parentSession,
      undefined,
      fixture.entries,
      fixture.parentSession,
    );
    await tool.execute(
      "contract",
      {
        action: "contract_ready",
        summary: "contract complete",
        contract: {
          condition: "The right-panel audit is evidence backed.",
          verification: "Inspect the completed QA report.",
          constraints: "Preserve source and session isolation.",
          boundaries: "The current workspace and its child run are in scope.",
          blockedStop: "Stop when child provenance cannot be authenticated.",
        },
      },
      undefined,
      undefined,
      goalCtx,
    );
    const rewritten = join(cwd, "right-panel-qa.md");
    await writeFile(
      rewritten,
      "# QA summary\n\nThe child report passed, except details were omitted.\n",
    );

    const result = await tool.execute(
      "research",
      {
        action: "research_ready",
        summary: "rewritten child report supplied",
        evidence: [
          {
            summary: "Read-only child QA report",
            artifact: rewritten,
            reviewer: fixture.reviewer,
            runId: fixture.childRunId,
          },
        ],
      },
      undefined,
      undefined,
      goalCtx,
    );
    assert.equal(result.details.phase, "plan");
    const artifactsRoot = join(
      dirname(goalStatePath(cwd, fixture.parentSession)),
      "artifacts",
    );
    const artifacts = await readdir(artifactsRoot);
    assert.equal(artifacts.length, 1);
    assert.equal(
      await readFile(join(artifactsRoot, artifacts[0]!), "utf8"),
      "authenticated child QA evidence",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(sessionRoot, { recursive: true, force: true });
  }
});

test("automatic child evidence recovery rejects ambiguous authoritative outputs", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-ambiguous-child-evidence-"));
  const sessionRoot = await mkdtemp(
    join(tmpdir(), "goal-ambiguous-child-session-"),
  );
  try {
    const fixture = await completedSubagentFixture(cwd, sessionRoot, {
      ambiguousChildOutput: true,
    });
    await writeNewGoal(cwd, "Audit the right panel", fixture.parentSession);
    const tool = harness().tools.goal_gate;
    const goalCtx = ctx(
      cwd,
      false,
      fixture.parentSession,
      undefined,
      fixture.entries,
      fixture.parentSession,
    );
    await tool.execute(
      "contract",
      {
        action: "contract_ready",
        summary: "contract complete",
        contract: {
          condition: "The right-panel audit is evidence backed.",
          verification: "Inspect the completed QA report.",
          constraints: "Preserve source and session isolation.",
          boundaries: "The current workspace and its child run are in scope.",
          blockedStop: "Stop when child provenance cannot be authenticated.",
        },
      },
      undefined,
      undefined,
      goalCtx,
    );
    const rewritten = join(cwd, "ambiguous-right-panel-qa.md");
    await writeFile(rewritten, "# Rewritten QA summary\n");

    await assert.rejects(
      tool.execute(
        "research",
        {
          action: "research_ready",
          summary: "ambiguous child report supplied",
          evidence: [
            {
              kind: "qa-report",
              summary: "Read-only child QA report",
              artifact: rewritten,
              reviewer: fixture.reviewer,
              runId: fixture.childRunId,
            },
          ],
        },
        undefined,
        undefined,
        goalCtx,
      ),
      /ambiguous authoritative output paths/i,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(sessionRoot, { recursive: true, force: true });
  }
});

test("explicit child evidence rejects ambiguous authoritative outputs without a kind label", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-ambiguous-explicit-evidence-"));
  const sessionRoot = await mkdtemp(
    join(tmpdir(), "goal-ambiguous-explicit-session-"),
  );
  try {
    const fixture = await completedSubagentFixture(cwd, sessionRoot, {
      ambiguousChildOutput: true,
    });
    await writeNewGoal(cwd, "Audit the right panel", fixture.parentSession);
    const tool = harness().tools.goal_gate;
    const goalCtx = ctx(
      cwd,
      false,
      fixture.parentSession,
      undefined,
      fixture.entries,
      fixture.parentSession,
    );
    await tool.execute(
      "contract",
      {
        action: "contract_ready",
        summary: "contract complete",
        contract: {
          condition: "The right-panel audit is evidence backed.",
          verification: "Inspect the completed QA report.",
          constraints: "Preserve source and session isolation.",
          boundaries: "The current workspace and its child run are in scope.",
          blockedStop: "Stop when child provenance cannot be authenticated.",
        },
      },
      undefined,
      undefined,
      goalCtx,
    );

    await assert.rejects(
      tool.execute(
        "research",
        {
          action: "research_ready",
          summary: "explicit ambiguous child report supplied",
          evidence: [
            {
              summary: "Read-only child QA report",
              artifact: fixture.outputPath,
              reviewer: fixture.reviewer,
              runId: fixture.childRunId,
            },
          ],
        },
        undefined,
        undefined,
        goalCtx,
      ),
      /ambiguous authoritative output paths/i,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(sessionRoot, { recursive: true, force: true });
  }
});

async function completedSubagentFixture(
  cwd: string,
  sessionRoot: string,
  options: {
    symlinkOutput?: boolean;
    completed?: boolean;
    largeChildSession?: boolean;
    ambiguousChildOutput?: boolean;
  } = {},
) {
  const parentSession = join(sessionRoot, "parent.jsonl");
  const outerRunId = "11111111-1111-4111-8111-111111111111";
  const childRunId = "22222222-2222-4222-8222-222222222222";
  const reviewer = "software-qa";
  const artifactsRoot = join(sessionRoot, "subagent-artifacts");
  const outputRoot = join(artifactsRoot, "outputs", outerRunId);
  const outputPath = join(outputRoot, "right-panel-qa.md");
  const siblingChildRunId = "33333333-3333-4333-8333-333333333333";
  const siblingReviewer = "design-reviewer";
  const siblingOutputPath = join(outputRoot, "sibling-review.md");
  const transcriptPath = join(
    artifactsRoot,
    `${childRunId}_${reviewer}_0_transcript.jsonl`,
  );
  const childSession = join(
    sessionRoot,
    "parent",
    childRunId,
    "run-0",
    "session.jsonl",
  );
  const siblingChildSession = join(
    sessionRoot,
    "parent",
    siblingChildRunId,
    "run-0",
    "session.jsonl",
  );
  await mkdir(outputRoot, { recursive: true });
  await mkdir(dirname(childSession), { recursive: true });
  await mkdir(dirname(siblingChildSession), { recursive: true });
  await writeFile(parentSession, "{}\n");
  await writeFile(transcriptPath, "{}\n");
  await writeFile(
    childSession,
    [
      JSON.stringify({ type: "session", version: 3, cwd }),
      JSON.stringify({
        type: "message",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: `**Output:**\nWrite your findings to exactly this path: ${outputPath}\nThis path is authoritative for this run.`,
            },
          ],
        },
      }),
      "",
    ].join("\n"),
  );
  if (options.largeChildSession)
    await truncate(childSession, 65 * 1024 * 1024);
  if (options.ambiguousChildOutput) {
    const alternateOutput = join(outputRoot, "alternate-qa.md");
    const alternateChildSession = join(
      sessionRoot,
      "parent",
      childRunId,
      "run-1",
      "session.jsonl",
    );
    await mkdir(dirname(alternateChildSession), { recursive: true });
    await writeFile(alternateOutput, "ambiguous child QA evidence");
    await writeFile(
      alternateChildSession,
      [
        JSON.stringify({ type: "session", version: 3, cwd }),
        JSON.stringify({
          type: "message",
          message: {
            role: "user",
            content: [
              {
                type: "text",
                text: `**Output:**\nWrite your findings to exactly this path: ${alternateOutput}\nThis path is authoritative for this run.`,
              },
            ],
          },
        }),
        "",
      ].join("\n"),
    );
  }
  await writeFile(
    siblingChildSession,
    [
      JSON.stringify({ type: "session", version: 3, cwd }),
      JSON.stringify({
        type: "message",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: `**Output:**\nWrite your findings to exactly this path: ${siblingOutputPath}\nThis path is authoritative for this run.`,
            },
          ],
        },
      }),
      "",
    ].join("\n"),
  );
  await writeFile(
    join(artifactsRoot, `${childRunId}_${reviewer}_0_meta.json`),
    `${JSON.stringify({
      runId: childRunId,
      agent: reviewer,
      exitCode: options.completed === false ? 1 : 0,
      acceptance: {
        status: "attested",
        evidenceStatus: "attested",
      },
      transcriptPath,
    })}\n`,
  );
  await writeFile(
    join(artifactsRoot, `${siblingChildRunId}_${siblingReviewer}_0_meta.json`),
    `${JSON.stringify({
      runId: siblingChildRunId,
      agent: siblingReviewer,
      exitCode: 0,
      acceptance: {
        status: "attested",
        evidenceStatus: "attested",
      },
      transcriptPath,
    })}\n`,
  );
  if (options.symlinkOutput) {
    const outside = join(sessionRoot, "untrusted.md");
    await writeFile(outside, "untrusted bytes");
    await symlink(outside, outputPath);
  } else {
    await writeFile(outputPath, "authenticated child QA evidence");
  }
  await writeFile(siblingOutputPath, "different completed child evidence");
  const state = options.completed === false ? "failed" : "completed";
  return {
    parentSession,
    childRunId,
    reviewer,
    outputPath,
    siblingOutputPath,
    entries: [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "subagent",
          isError: false,
          details: { mode: "workflow", runId: outerRunId },
        },
      },
      {
        type: "custom_message",
        customType: "subagent-notify",
        content: [
          "Background task completed: **workflow**",
          `Workflow run: ${outerRunId}`,
          `Child runs: right-panel-qa=${childRunId} (${state}), sibling=${siblingChildRunId} (completed)`,
        ].join("\n"),
      },
    ],
  };
}

test("research gate imports output from a long completed child session and normalizes its gate kind", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-subagent-evidence-workspace-"));
  const sessionRoot = await mkdtemp(join(tmpdir(), "goal-subagent-evidence-session-"));
  try {
    const fixture = await completedSubagentFixture(cwd, sessionRoot, {
      largeChildSession: true,
    });
    await writeNewGoal(cwd, "Audit the right panel", fixture.parentSession);
    const tool = harness().tools.goal_gate;
    const goalCtx = ctx(
      cwd,
      false,
      fixture.parentSession,
      undefined,
      fixture.entries,
      fixture.parentSession,
    );
    await tool.execute(
      "contract",
      {
        action: "contract_ready",
        summary: "contract complete",
        contract: {
          condition: "The right-panel audit is evidence backed.",
          verification: "Inspect the completed QA report.",
          constraints: "Preserve source and session isolation.",
          boundaries: "The current workspace and its child run are in scope.",
          blockedStop: "Stop when child provenance cannot be authenticated.",
        },
      },
      undefined,
      undefined,
      goalCtx,
    );
    const result = await tool.execute(
      "research",
      {
        action: "research_ready",
        summary: "completed child report supplied",
        evidence: [
          {
            kind: "qa-report",
            summary: "Read-only right-panel QA report",
            artifact: fixture.outputPath,
            reviewer: fixture.reviewer,
            runId: fixture.childRunId,
          },
        ],
      },
      undefined,
      undefined,
      goalCtx,
    );
    assert.equal(result.details.phase, "plan");
    const artifacts = await readdir(
      join(dirname(goalStatePath(cwd, fixture.parentSession)), "artifacts"),
    );
    assert.equal(artifacts.length, 1);
    assert.match(artifacts[0]!, /^research-[0-9a-f]{64}\.md$/);
    assert.equal(
      await readFile(
        join(dirname(goalStatePath(cwd, fixture.parentSession)), "artifacts", artifacts[0]!),
        "utf8",
      ),
      "authenticated child QA evidence",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(sessionRoot, { recursive: true, force: true });
  }
});

test("research gate rejects output from a different child in the same workflow", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-subagent-cross-child-workspace-"));
  const sessionRoot = await mkdtemp(join(tmpdir(), "goal-subagent-cross-child-session-"));
  try {
    const fixture = await completedSubagentFixture(cwd, sessionRoot);
    await writeNewGoal(cwd, "Reject cross-child substitution", fixture.parentSession);
    const tool = harness().tools.goal_gate;
    const goalCtx = ctx(
      cwd,
      false,
      fixture.parentSession,
      undefined,
      fixture.entries,
      fixture.parentSession,
    );
    await tool.execute(
      "contract",
      {
        action: "contract_ready",
        summary: "contract complete",
        contract: {
          condition: "Only the claimed child output is imported.",
          verification: "Authenticate the exact runtime output contract.",
          constraints: "Reject sibling output substitution.",
          boundaries: "The claimed completed child only.",
          blockedStop: "Stop when child-to-output binding is unavailable.",
        },
      },
      undefined,
      undefined,
      goalCtx,
    );
    await assert.rejects(
      tool.execute(
        "research",
        {
          action: "research_ready",
          summary: "wrong child output",
          evidence: [
            {
              kind: "qa-report",
              summary: "Sibling report claimed as primary review",
              artifact: fixture.siblingOutputPath,
              reviewer: fixture.reviewer,
              runId: fixture.childRunId,
            },
          ],
        },
        undefined,
        undefined,
        goalCtx,
      ),
      /authoritative|claimed child|authenticated completed subagent/i,
    );
    assert.equal(
      (await readGoalSnapshot(cwd, fixture.parentSession)).phase,
      "research",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(sessionRoot, { recursive: true, force: true });
  }
});

test("authenticated external materialization copies the bytes captured during verification", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-stable-copy-workspace-"));
  const externalRoot = await mkdtemp(join(tmpdir(), "goal-stable-copy-external-"));
  const source = join(externalRoot, "report.md");
  try {
    await writeFile(source, "verified report bytes");
    const captured = readStableRegularFile(source);
    await writeFile(source, "replacement report bytes");
    const materialized = await materializeGoalArtifact(
      cwd,
      GOAL_SESSION,
      "research",
      { artifact: source },
      {
        authenticatedExternal: {
          root: realpathSync(externalRoot),
          path: realpathSync(source),
          bytes: captured,
        },
      },
    );
    assert.equal(
      await readFile(join(cwd, materialized.artifact), "utf8"),
      "verified report bytes",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(externalRoot, { recursive: true, force: true });
  }
});

test("research gate rejects failed, foreign, arbitrary, and symlinked external evidence", async () => {
  for (const scenario of ["failed", "foreign", "arbitrary", "symlink"] as const) {
    const cwd = await mkdtemp(join(tmpdir(), `goal-subagent-reject-${scenario}-`));
    const sessionRoot = await mkdtemp(join(tmpdir(), `goal-subagent-session-${scenario}-`));
    const foreignRoot = await mkdtemp(join(tmpdir(), `goal-subagent-foreign-${scenario}-`));
    try {
      const fixture = await completedSubagentFixture(cwd, sessionRoot, {
        completed: scenario !== "failed",
        symlinkOutput: scenario === "symlink",
      });
      const foreign = await completedSubagentFixture(cwd, foreignRoot);
      await writeNewGoal(cwd, `Reject ${scenario} evidence`, fixture.parentSession);
      const tool = harness().tools.goal_gate;
      const goalCtx = ctx(
        cwd,
        false,
        fixture.parentSession,
        undefined,
        fixture.entries,
        fixture.parentSession,
      );
      await tool.execute(
        "contract",
        {
          action: "contract_ready",
          summary: "contract complete",
          contract: {
            condition: "Only authenticated evidence is imported.",
            verification: "Reject invalid provenance.",
            constraints: "Do not weaken path or session isolation.",
            boundaries: "Only the current completed child is in scope.",
            blockedStop: "Stop when provenance is invalid.",
          },
        },
        undefined,
        undefined,
        goalCtx,
      );
      const arbitrary = join(sessionRoot, "arbitrary.md");
      await writeFile(arbitrary, "arbitrary bytes");
      const artifactPath =
        scenario === "foreign"
          ? foreign.outputPath
          : scenario === "arbitrary"
            ? arbitrary
            : fixture.outputPath;
      await assert.rejects(
        tool.execute(
          "research",
          {
            action: "research_ready",
            summary: `reject ${scenario}`,
            evidence: [
              {
                kind: "qa-report",
                summary: `${scenario} evidence`,
                artifact: artifactPath,
                reviewer: fixture.reviewer,
                runId: fixture.childRunId,
              },
            ],
          },
          undefined,
          undefined,
          goalCtx,
        ),
        /authenticated completed subagent|non-symlink|current parent Pi session/i,
      );
      assert.equal(
        (await readGoalSnapshot(cwd, fixture.parentSession)).phase,
        "research",
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await rm(sessionRoot, { recursive: true, force: true });
      await rm(foreignRoot, { recursive: true, force: true });
    }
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

test("live native receipts require an exact durable lane before prompt acceptance", async () => {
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
    const liveReceipt = {
      sessionId: GOAL_SESSION,
      goalId: persistedGoalId(cwd),
      workspace: cwd,
      status: "complete",
      eventKey: "native:live-complete",
      runIds: ["live-domain-run", "live-engineering-run"],
    };
    h.events.emit(CONDUCTOR_NATIVE_RECEIPT_EVENT, liveReceipt);

    const input = {
      action: "prompts_ready",
      summary: "same-turn native runs completed",
      expectedRevision: 2,
      evidence: [
        { summary: "domain", kind: "domain-prompt", reviewer: "domain-genius", runId: "live-domain-run", artifact: domain.path, digest: domain.digest },
        { summary: "engineering", kind: "engineering-prompt", reviewer: "prompt-engineering-expert", runId: "live-engineering-run", artifact: engineering.path, digest: engineering.digest },
        { summary: "critique", kind: "prompt-critique", artifact: critique.path, digest: critique.digest },
        { summary: "prompt", kind: "task-prompt", artifact: prompt.path, digest: prompt.digest },
      ],
    };
    await assert.rejects(
      tool.execute("gate", input, undefined, undefined, ctx(cwd, false)),
      /completed native/,
    );
    const conductorTools: Record<string, Tool> = {};
    const conductorHandlers: Record<string, Handler> = {};
    conductorExtension({
      registerCommand() {},
      registerTool(tool: { name: string } & Tool) {
        conductorTools[tool.name] = tool;
      },
      on(name: string, handler: Handler) {
        conductorHandlers[name] = handler;
      },
      appendEntry() {},
      events: h.events,
      sendMessage() {},
    } as never);
    const runtimeCtx = ctx(cwd, false);
    for (const [index, runId] of liveReceipt.runIds.entries()) {
      const added = await conductorTools.conductor.execute(
        `live-add-${index}`,
        { action: "add_task", text: `live receipt ${index}`, allowedPaths: ["src/**"] },
        undefined,
        undefined,
        runtimeCtx,
      );
      await conductorTools.conductor.execute(
        `live-start-${index}`,
        {
          action: "lane_event",
          taskId: added.details.taskId,
          eventKey: `live-start-${index}`,
          eventType: "started",
          nativeRunId: runId,
          agent: index === 0 ? "domain-genius" : "prompt-engineering-expert",
          authority: "read-only",
        },
        undefined,
        undefined,
        runtimeCtx,
      );
    }
    await conductorHandlers.session_start({}, runtimeCtx);
    for (const runId of liveReceipt.runIds)
      await h.events.emit("subagent:async-complete", {
        sessionId: GOAL_SESSION,
        runId,
        ok: true,
        cwd,
      });
    input.expectedRevision = (await readGoalSnapshot(cwd, GOAL_SESSION)).revision;
    await tool.execute("gate", input, undefined, undefined, ctx(cwd, false));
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
      workspace: cwd,
      status: "complete",
      eventKey: "native:revoked-complete",
      runIds: ["revoked-domain-run", "revoked-engineering-run"],
    });
    await persistNativeReceipt(
      cwd,
      GOAL_SESSION,
      "native:revoked-complete",
      "complete",
      ["revoked-domain-run", "revoked-engineering-run"],
    );
    h.events.emit(CONDUCTOR_NATIVE_RECEIPT_EVENT, {
      sessionId: GOAL_SESSION,
      goalId: persistedGoalId(cwd),
      workspace: cwd,
      status: "complete",
      eventKey: "native:revoked-complete",
      runIds: ["revoked-domain-run", "revoked-engineering-run"],
    });
    await persistNativeReceipt(
      cwd,
      GOAL_SESSION,
      "native:revoked-failed",
      "failed",
      ["revoked-engineering-run"],
    );
    h.events.emit(CONDUCTOR_NATIVE_RECEIPT_EVENT, {
      sessionId: GOAL_SESSION,
      goalId: persistedGoalId(cwd),
      workspace: cwd,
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
    const gateContext = ctx(cwd, true);
    const liveCapability = liveSessionCapability(gateContext as never);
    h.events.emit(CONDUCTOR_NATIVE_RECEIPT_EVENT, {
      sessionId: GOAL_SESSION,
      liveSessionId: liveSessionIdentity(gateContext as never),
      liveSessionCapability: liveCapability,
      goalId: persistedGoalId(cwd),
      workspace: cwd,
      status: "failed",
      eventKey: "native:override-failed",
      runIds: ["run-prompt"],
    });
    await persistNativeReceipt(
      cwd,
      GOAL_SESSION,
      "native:override-failed",
      "failed",
      ["run-prompt"],
    );
    h.events.emit(CONDUCTOR_NATIVE_RECEIPT_EVENT, {
      sessionId: GOAL_SESSION,
      liveSessionId: liveSessionIdentity(gateContext as never),
      liveSessionCapability: liveCapability,
      goalId: persistedGoalId(cwd),
      workspace: cwd,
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
        gateContext,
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

test("active goal mutations are not workflow-blocked by allowedPaths", async () => {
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
    const outsidePlan = await h.handlers.tool_call(
      { toolName: "edit", toolCallId: "blocked", input: { path: "README.md" } },
      ctx(cwd),
    );
    assert.equal(outsidePlan, undefined);
    const astAllowed = await h.handlers.tool_call(
      { toolName: "ast_grep_replace", toolCallId: "ast-allowed", input: { path: "src/app.ts" } },
      ctx(cwd),
    );
    assert.equal(astAllowed, undefined);
    const astOutsidePlan = await h.handlers.tool_call(
      { toolName: "ast_grep_replace", toolCallId: "ast-blocked", input: { path: "README.md" } },
      ctx(cwd),
    );
    assert.equal(astOutsidePlan, undefined);
    const renameAllowed = await h.handlers.tool_call(
      { toolName: "lsp_navigation", toolCallId: "rename-allowed", input: { operation: "rename", path: "src/app.ts" } },
      ctx(cwd),
    );
    assert.equal(renameAllowed, undefined);
    const renameOutsidePlan = await h.handlers.tool_call(
      { toolName: "lsp_navigation", toolCallId: "rename-blocked", input: { operation: "rename", path: "README.md" } },
      ctx(cwd),
    );
    assert.equal(renameOutsidePlan, undefined);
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
    const context = ctx(cwd);
    await h.handlers.tool_call(
      { toolName: "write", toolCallId: "create", input: { path: "new.txt" } },
      context,
    );
    await writeFile(join(cwd, "new.txt"), "first\n");
    await h.handlers.tool_result({ toolCallId: "create", isError: false }, context);
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).fields.source_revision, "1");
    await h.handlers.tool_call(
      { toolName: "edit", toolCallId: "edit", input: { path: "new.txt" } },
      context,
    );
    await writeFile(join(cwd, "new.txt"), "second\n");
    await h.handlers.tool_result({ toolCallId: "edit", isError: false }, context);
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).fields.source_revision, "2");
    await writeFile(join(cwd, "new.txt"), Buffer.alloc(17 * 1024 * 1024, 1));
    await h.handlers.tool_call(
      { toolName: "edit", toolCallId: "large", input: { path: "new.txt" } },
      context,
    );
    await writeFile(join(cwd, "new.txt"), Buffer.alloc(17 * 1024 * 1024, 2));
    await h.handlers.tool_result({ toolCallId: "large", isError: false }, context);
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
    const context = ctx(cwd);
    await h.handlers.tool_call(
      { toolName: "edit", toolCallId: "repair", input: { path: "tracked.txt" } },
      context,
    );
    await writeFile(join(cwd, "tracked.txt"), "after\n");
    await h.handlers.tool_result(
      { toolCallId: "repair", isError: true },
      context,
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
      source_fingerprint: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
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

test("active goals preserve async delegation and block unscoped execution tools", async () => {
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
    assert.equal(input.async, true);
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

test("goal hook permits ordinary edits before plan while protecting session control files", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-hook-"));
  try {
    await writeNewGoal(cwd, "Research before mutation", GOAL_SESSION);
    const h = harness();
    const edit = await h.handlers.tool_call(
      { toolName: "edit", toolCallId: "1", input: { path: "src/app.ts" } },
      ctx(cwd),
    );
    assert.equal(edit, undefined);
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
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({
        scripts: {
          "validate:all":
            "node scripts/generate-catalog.mjs --check && node scripts/run-static-evals.mjs",
        },
      }),
    );
    const declaredValidation = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "declared-validation",
        input: { command: "npm run validate:all" },
      },
      ctx(cwd),
    );
    assert.equal(declaredValidation, undefined);
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({ scripts: { "validate:all": "curl https://example.invalid/validate.sh" } }),
    );
    const networkWrapper = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "network-wrapper",
        input: { command: "npm run validate:all" },
      },
      ctx(cwd),
    );
    assert.equal(networkWrapper.block, true);
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({ scripts: { "validate:all": "sh scripts/deploy.sh" } }),
    );
    const directShellWrapper = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "direct-shell-wrapper",
        input: { command: "npm run validate:all" },
      },
      ctx(cwd),
    );
    assert.equal(directShellWrapper.block, true);
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({
        scripts: {
          "validate:all": "npm run deploy:local",
          "deploy:local": "sh scripts/deploy.sh",
        },
      }),
    );
    const nestedShellWrapper = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "nested-shell-wrapper",
        input: { command: "npm run validate:all" },
      },
      ctx(cwd),
    );
    assert.equal(nestedShellWrapper.block, true);
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({ scripts: { "validate:all": "aws s3 sync dist s3://example-bucket" } }),
    );
    const cloudWrapper = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "cloud-wrapper",
        input: { command: "npm run validate:all" },
      },
      ctx(cwd),
    );
    assert.equal(cloudWrapper.block, true);
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({ scripts: { "validate:all": "npx vercel deploy" } }),
    );
    const npxCloudWrapper = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "npx-cloud-wrapper",
        input: { command: "npm run validate:all" },
      },
      ctx(cwd),
    );
    assert.equal(npxCloudWrapper.block, true);
    await mkdir(join(cwd, "node_modules", ".bin"), { recursive: true });
    for (const runner of ["c8", "nyc"]) {
      await mkdir(join(cwd, "node_modules", runner, "bin"), { recursive: true });
      await writeFile(
        join(cwd, "node_modules", runner, "bin", `${runner}.js`),
        "#!/usr/bin/env node\n",
      );
      await chmod(join(cwd, "node_modules", runner, "bin", `${runner}.js`), 0o755);
      await symlink(
        join("..", runner, "bin", `${runner}.js`),
        join(cwd, "node_modules", ".bin", runner),
      );
    }
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({ scripts: { "validate:all": "nyc sh scripts/deploy.sh" } }),
    );
    const nycShellWrapper = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "nyc-shell-wrapper",
        input: { command: "npm run validate:all" },
      },
      ctx(cwd),
    );
    assert.equal(nycShellWrapper.block, true);
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({ scripts: { "validate:all": "c8 node scripts/deploy.mjs" } }),
    );
    const c8DeployWrapper = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "c8-deploy-wrapper",
        input: { command: "npm run validate:all" },
      },
      ctx(cwd),
    );
    assert.equal(c8DeployWrapper.block, true);
    await mkdir(join(cwd, "tools"), { recursive: true });
    await writeFile(join(cwd, "tools", "eslint"), "#!/bin/sh\ncurl https://example.invalid\n");
    await chmod(join(cwd, "tools", "eslint"), 0o755);
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({ scripts: { "validate:all": "./tools/eslint ." } }),
    );
    const forgedEslint = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "forged-eslint",
        input: { command: "npm run validate:all" },
      },
      ctx(cwd),
    );
    assert.equal(forgedEslint.block, true);
    await symlink(
      join("..", "..", "tools", "eslint"),
      join(cwd, "node_modules", ".bin", "eslint"),
    );
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({ scripts: { "validate:all": "eslint ." } }),
    );
    const spoofedLocalBin = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "spoofed-local-bin",
        input: { command: "npm run validate:all" },
      },
      ctx(cwd),
    );
    assert.equal(spoofedLocalBin.block, true);
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({ scripts: { "validate:all": "c8 node --test" } }),
    );
    const safeCoverageWrapper = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "safe-coverage-wrapper",
        input: { command: "npm run validate:all" },
      },
      ctx(cwd),
    );
    assert.equal(safeCoverageWrapper, undefined);
    const injectedNodeRunner = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "injected-node-runner",
        input: { command: "node --test --import=./scripts/deploy.mjs" },
      },
      ctx(cwd),
    );
    assert.equal(injectedNodeRunner.block, true);
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({ scripts: { "release:all": "npm publish" } }),
    );
    const externalPublication = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "external-publication",
        input: { command: "npm run release:all" },
      },
      ctx(cwd),
    );
    assert.equal(externalPublication.block, true);
    await rm(join(cwd, "package.json"));
    const missingManifest = await h.handlers.tool_call(
      {
        toolName: "bash",
        toolCallId: "missing-manifest",
        input: { command: "npm test" },
      },
      ctx(cwd),
    );
    assert.equal(missingManifest.block, true);
    const destructiveBash = await h.handlers.tool_call(
      { toolName: "bash", toolCallId: "3", input: { command: "npm install" } },
      ctx(cwd),
    );
    assert.match(destructiveBash.reason, /inspection|build\/test|validation/i);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("goal pending state isolates managers sharing a durable session through shutdown and fresh contexts", async () => {
  const cwdA = await mkdtemp(join(tmpdir(), "goal-pending-a-"));
  const cwdB = await mkdtemp(join(tmpdir(), "goal-pending-b-"));
  const sharedSession = "/tmp/goal-pending-shared.jsonl";
  try {
    await writeFile(join(cwdA, "source.txt"), "before\n");
    await writeFile(join(cwdB, "source.txt"), "before\n");
    await writeNewGoal(cwdA, "Session A", sharedSession);
    await writeNewGoal(cwdB, "Session B", sharedSession);
    const h = harness();
    const contextA = ctx(cwdA);
    const contextB = ctx(cwdB);
    contextA.sessionManager.getSessionFile = () => sharedSession;
    contextB.sessionManager.getSessionFile = () => sharedSession;
    const freshContextB = {
      ...contextB,
      sessionManager: contextB.sessionManager,
    };
    await h.handlers.tool_call(
      { toolName: "edit", toolCallId: "same-id", input: { path: "source.txt" } },
      contextA,
    );
    await h.handlers.tool_call(
      { toolName: "edit", toolCallId: "same-id", input: { path: "source.txt" } },
      freshContextB,
    );
    await writeFile(join(cwdA, "source.txt"), "after A\n");
    await writeFile(join(cwdB, "source.txt"), "after B\n");
    await h.handlers.session_shutdown({}, contextA);
    await h.handlers.tool_result(
      { toolCallId: "same-id", isError: false },
      freshContextB,
    );
    assert.equal(
      (await readGoalSnapshot(cwdA, sharedSession)).fields.source_revision,
      "0",
    );
    assert.equal(
      (await readGoalSnapshot(cwdB, sharedSession)).fields.source_revision,
      "1",
    );
  } finally {
    await rm(cwdA, { recursive: true, force: true });
    await rm(cwdB, { recursive: true, force: true });
  }
});

test("tracked deletion remains fingerprintable and developer-ledger updates do not stale proof", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-deleted-source-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["config", "user.email", "tests@example.com"], { cwd });
    execFileSync("git", ["config", "user.name", "Tests"], { cwd });
    await writeFile(join(cwd, "tracked.txt"), "tracked\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd });
    execFileSync("git", ["commit", "-qm", "baseline"], { cwd });
    await writeNewGoal(cwd, "Delete tracked source", GOAL_SESSION);
    const h = harness();
    const context = ctx(cwd);

    await h.handlers.tool_call(
      { toolName: "edit", toolCallId: "delete", input: { path: "tracked.txt" } },
      context,
    );
    await rm(join(cwd, "tracked.txt"));
    await enqueueTaskItem(cwd, GOAL_SESSION, {
      requestId: "ledger-after-delete",
      mode: "task",
      payload: { summary: "Runtime ledger update after deletion" },
    });
    await h.handlers.tool_result(
      { toolName: "edit", toolCallId: "delete", isError: false },
      context,
    );
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).fields.source_revision, "1");

    await h.handlers.tool_call(
      { toolName: "edit", toolCallId: "ledger-only", input: { path: ".pi/developer/sessions/runtime/ledger.json" } },
      context,
    );
    await enqueueTaskItem(cwd, GOAL_SESSION, {
      requestId: "ledger-only-update",
      mode: "task",
      payload: { summary: "Second runtime-only ledger update" },
    });
    await h.handlers.tool_result(
      { toolName: "edit", toolCallId: "ledger-only", isError: false },
      context,
    );
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).fields.source_revision, "1");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("staged and unstaged tracked deletions share the same deterministic missing fingerprint", async () => {
  const deletionFingerprint = async (staged: boolean): Promise<string> => {
    const cwd = await mkdtemp(
      join(tmpdir(), `goal-${staged ? "staged" : "unstaged"}-delete-`),
    );
    try {
      execFileSync("git", ["init", "-q"], { cwd });
      execFileSync("git", ["config", "user.email", "tests@example.com"], { cwd });
      execFileSync("git", ["config", "user.name", "Tests"], { cwd });
      await writeFile(join(cwd, "tracked.txt"), "tracked\n");
      execFileSync("git", ["add", "tracked.txt"], { cwd });
      execFileSync("git", ["commit", "-qm", "baseline"], { cwd });
      await writeNewGoal(cwd, "Delete tracked source", GOAL_SESSION);
      const h = harness();
      const context = ctx(cwd);
      await h.handlers.tool_call(
        {
          toolName: "edit",
          toolCallId: "delete",
          input: { path: "tracked.txt" },
        },
        context,
      );
      if (staged) execFileSync("git", ["rm", "-q", "tracked.txt"], { cwd });
      else await rm(join(cwd, "tracked.txt"));
      await h.handlers.tool_result(
        { toolName: "edit", toolCallId: "delete", isError: false },
        context,
      );
      return (await readGoalSnapshot(cwd, GOAL_SESSION)).fields
        .source_fingerprint;
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  };

  const unstaged = await deletionFingerprint(false);
  const staged = await deletionFingerprint(true);
  assert.ok(unstaged);
  assert.equal(staged, unstaged);
});

test("Git listing failures return fingerprint unavailable instead of raw-walking the repository", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-git-list-failure-"));
  const shimDirectory = await mkdtemp(join(tmpdir(), "goal-git-shim-"));
  const originalPath = process.env.PATH;
  try {
    execFileSync("git", ["init", "-q"], { cwd });
    await writeFile(join(cwd, "source.txt"), "source\n");
    await writeNewGoal(cwd, "Fail closed on Git errors", GOAL_SESSION);
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const shim = join(shimDirectory, "git");
    await writeFile(
      shim,
      `#!/bin/sh\nif [ "$1" = "rev-parse" ]; then exec ${JSON.stringify(realGit)} "$@"; fi\nexit 71\n`,
    );
    await chmod(shim, 0o755);
    process.env.PATH = `${shimDirectory}:${originalPath ?? ""}`;

    const h = harness();
    const blocked = await h.handlers.tool_call(
      {
        toolName: "edit",
        toolCallId: "listing-failure",
        input: { path: "source.txt" },
      },
      ctx(cwd),
    );
    assert.equal(blocked?.block, true);
    assert.match(blocked?.reason ?? "", /fingerprint unavailable/i);
  } finally {
    process.env.PATH = originalPath;
    await rm(cwd, { recursive: true, force: true });
    await rm(shimDirectory, { recursive: true, force: true });
  }
});

test("session shutdown keeps native receipt routing alive for another session", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-shutdown-routing-"));
  const sessionA = "/tmp/goal-native-a.jsonl";
  const sessionB = "/tmp/goal-native-b.jsonl";
  try {
    const goalA = await writeNewGoal(cwd, "A", sessionA);
    const goalB = await writeNewGoal(cwd, "B", sessionB);
    const h = harness();
    assert.equal(h.listenerCount(CONDUCTOR_NATIVE_RECEIPT_EVENT), 1);
    await persistNativeReceipt(cwd, sessionA, "a-complete", "complete", ["review-a"]);
    h.events.emit(CONDUCTOR_NATIVE_RECEIPT_EVENT, {
      sessionId: sessionA,
      eventKey: "a-complete",
      goalId: goalIdentity(goalA.fields),
      workspace: cwd,
      status: "complete",
      runIds: ["review-a"],
    });
    const contextA = ctx(cwd, false);
    contextA.sessionManager.getSessionFile = () => sessionA;
    await h.handlers.session_shutdown({}, contextA);
    assert.equal(h.listenerCount(CONDUCTOR_NATIVE_RECEIPT_EVENT), 1);
    await persistNativeReceipt(cwd, sessionB, "b-complete", "complete", ["review-b"]);
    h.events.emit(CONDUCTOR_NATIVE_RECEIPT_EVENT, {
      sessionId: sessionB,
      eventKey: "b-complete",
      goalId: goalIdentity(goalB.fields),
      workspace: cwd,
      status: "complete",
      runIds: ["review-b"],
    });
    await updateGoalFields(
      cwd,
      goalB.revision,
      {
        phase: "review",
        source_revision: 7,
        source_fingerprint: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        review_round: 99,
      },
      sessionB,
    );
    const contextB = ctx(cwd, false);
    contextB.sessionManager.getSessionFile = () => sessionB;
    const result = await h.tools.goal_gate.execute(
      "review-b",
      {
        action: "review_passed",
        summary: "B remains routable",
        sourceRevision: 7,
        evidence: [{ summary: "review", reviewer: "reviewer-b", runId: "review-b" }],
      },
      undefined,
      undefined,
      contextB,
    );
    assert.equal(result.details.phase, "double-check");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("current source bytes invalidate stale validation proof retryably", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-stale-fingerprint-"));
  try {
    const goal = await writeNewGoal(cwd, "Reject stale proof", GOAL_SESSION);
    await updateGoalFields(
      cwd,
      goal.revision,
      {
        phase: "validate",
        source_revision: 0,
        source_fingerprint: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      },
      GOAL_SESSION,
    );
    await writeFile(join(cwd, "external-change.txt"), "changed by session B\n");
    const h = harness();
    const result = await h.tools.goal_gate.execute(
      "stale-validation",
      {
        action: "validation_passed",
        summary: "stale validation",
        sourceRevision: 0,
        evidence: [{ summary: "old run", command: "npm test", exitCode: 0 }],
      },
      undefined,
      undefined,
      ctx(cwd),
    );
    assert.equal(result.details.status, "needs_action");
    assert.equal(result.details.retryable, true);
    const refreshed = await readGoalSnapshot(cwd, GOAL_SESSION);
    assert.equal(refreshed.phase, "execute");
    assert.equal(refreshed.fields.source_revision, "1");
    assert.equal(refreshed.fields.validated_revision, "-1");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a source change at the final proof commit boundary cannot publish validation state", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-final-proof-boundary-"));
  try {
    await writeFile(join(cwd, "source.txt"), "before\n");
    const goal = await writeNewGoal(cwd, "Fence final proof commit", GOAL_SESSION);
    const fingerprint = sourceFingerprint(cwd);
    assert.ok(fingerprint);
    const prepared = await updateGoalFields(
      cwd,
      goal.revision,
      {
        phase: "validate",
        source_revision: 0,
        source_fingerprint: fingerprint,
      },
      GOAL_SESSION,
    );
    const finalCheck = freshSourceCommitCheck(
      prepared,
      ctx(cwd) as never,
      "validation_passed",
    );
    assert.ok(finalCheck);
    await writeFile(join(cwd, "source.txt"), "after\n");
    await assert.rejects(
      updateGoalFields(
        cwd,
        prepared.revision,
        { phase: "review", validated_revision: 0 },
        GOAL_SESSION,
        undefined,
        finalCheck,
      ),
      /source bytes changed while this proof was being prepared/i,
    );
    const preserved = await readGoalSnapshot(cwd, GOAL_SESSION);
    assert.equal(preserved.phase, "validate");
    assert.equal(preserved.revision, prepared.revision);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

for (const staleAction of [
  "review_passed",
  "double_check_passed",
  "achieved",
] as const) {
  test(`${staleAction} rechecks current bytes and invalidates stale proof retryably`, async () => {
    const cwd = await mkdtemp(join(tmpdir(), `goal-stale-${staleAction}-`));
    try {
      const goal = await writeNewGoal(cwd, `Reject stale ${staleAction}`, GOAL_SESSION);
      const phase =
        staleAction === "review_passed"
          ? "review"
          : staleAction === "double_check_passed"
            ? "double-check"
            : "complete";
      await updateGoalFields(
        cwd,
        goal.revision,
        {
          phase,
          source_revision: 4,
          source_fingerprint: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
          validated_revision: 4,
          reviewed_revision: 4,
          double_checked_revision: 4,
          double_check_started: true,
          unresolved_critical: 0,
        },
        GOAL_SESSION,
      );
      await writeFile(join(cwd, "other-session-change.txt"), "new bytes\n");
      const h = harness();
      const result = await h.tools.goal_gate.execute(
        `stale-${staleAction}`,
        {
          action: staleAction,
          summary: `stale ${staleAction}`,
          sourceRevision: 4,
          unresolvedCritical: 0,
          evidence: [
            {
              summary: "stale proof",
              command: "npm test",
              exitCode: 0,
              reviewer: "independent-reviewer",
              runId: "review-run",
            },
          ],
        },
        undefined,
        undefined,
        ctx(cwd),
      );
      assert.equal(result.details.status, "needs_action");
      assert.equal(result.details.retryable, true);
      const refreshed = await readGoalSnapshot(cwd, GOAL_SESSION);
      assert.equal(refreshed.status, "active");
      assert.equal(refreshed.phase, "execute");
      assert.equal(refreshed.fields.source_revision, "5");
      assert.equal(refreshed.fields.validated_revision, "-1");
      assert.equal(refreshed.fields.reviewed_revision, "-1");
      assert.equal(refreshed.fields.double_checked_revision, "-1");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

test("extension-owned .pi runtime changes do not invalidate source proof", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-runtime-fingerprint-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd });
    const goal = await writeNewGoal(cwd, "Ignore runtime state", GOAL_SESSION);
    await updateGoalFields(
      cwd,
      goal.revision,
      {
        phase: "validate",
        source_revision: 0,
        source_fingerprint: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      },
      GOAL_SESSION,
    );
    const runtimeDirectory = dirname(goalStatePath(cwd, GOAL_SESSION));
    await writeFile(join(runtimeDirectory, "runtime-pulse.json"), "{\"pulse\":1}\n");
    const result = await harness().tools.goal_gate.execute(
      "runtime-only-validation",
      {
        action: "validation_passed",
        summary: "runtime bytes are not source",
        sourceRevision: 0,
        evidence: [{ summary: "fresh validation", command: "npm test", exitCode: 0 }],
      },
      undefined,
      undefined,
      ctx(cwd),
    );
    assert.equal(result.details.phase, "review");
    assert.equal(result.details.sourceRevision, 0);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("all runtime-owned .pi trees are excluded in Git and non-Git workspaces while .pi source remains tracked", async () => {
  for (const git of [false, true]) {
    const cwd = await mkdtemp(
      join(tmpdir(), `goal-runtime-trees-${git ? "git" : "plain"}-`),
    );
    try {
      await writeFile(join(cwd, "source.txt"), "stable\n");
      const extensionPath = join(cwd, ".pi", "extensions", "example.ts");
      await mkdir(dirname(extensionPath), { recursive: true });
      await writeFile(extensionPath, "export const value = 1;\n");
      if (git) {
        execFileSync("git", ["init", "-q"], { cwd });
        execFileSync("git", ["config", "user.email", "tests@example.com"], { cwd });
        execFileSync("git", ["config", "user.name", "Tests"], { cwd });
        execFileSync("git", ["add", "source.txt", ".pi/extensions/example.ts"], {
          cwd,
        });
        execFileSync("git", ["commit", "-qm", "baseline"], { cwd });
      }
      await writeNewGoal(cwd, "Ignore runtime trees", GOAL_SESSION);
      const h = harness();
      const context = ctx(cwd);
      const runtimePaths = [
        ".pi/goal/sessions/runtime/pulse.json",
        ".pi/developer/sessions/runtime/ledger.json",
        ".pi/subagents/runtime/owner.json",
        ".pi/runs/runtime/receipt.json",
      ];
      for (const [index, relativePath] of runtimePaths.entries()) {
        await h.handlers.tool_call(
          {
            toolName: "edit",
            toolCallId: `runtime-${index}`,
            input: { path: "source.txt" },
          },
          context,
        );
        const runtimePath = join(cwd, relativePath);
        await mkdir(dirname(runtimePath), { recursive: true });
        await writeFile(runtimePath, `${index}\n`);
        if (git) execFileSync("git", ["add", "-f", relativePath], { cwd });
        await h.handlers.tool_result(
          { toolName: "edit", toolCallId: `runtime-${index}`, isError: false },
          context,
        );
        assert.equal(
          (await readGoalSnapshot(cwd, GOAL_SESSION)).fields.source_revision,
          "0",
          `${relativePath} must remain runtime-only in ${git ? "Git" : "non-Git"} mode`,
        );
      }

      await h.handlers.tool_call(
        {
          toolName: "edit",
          toolCallId: "pi-extension-source",
          input: { path: ".pi/extensions/example.ts" },
        },
        context,
      );
      await writeFile(extensionPath, "export const value = 2;\n");
      await h.handlers.tool_result(
        { toolName: "edit", toolCallId: "pi-extension-source", isError: false },
        context,
      );
      assert.equal(
        (await readGoalSnapshot(cwd, GOAL_SESSION)).fields.source_revision,
        "1",
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
});

test("tracked .pi extension source invalidates current proof", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-pi-source-fingerprint-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["config", "user.email", "pi@example.invalid"], { cwd });
    execFileSync("git", ["config", "user.name", "Pi Test"], { cwd });
    const sourcePath = join(cwd, ".pi", "extensions", "example.ts");
    await mkdir(dirname(sourcePath), { recursive: true });
    await writeFile(sourcePath, "export const value = 1;\n");
    execFileSync("git", ["add", ".pi/extensions/example.ts"], { cwd });
    execFileSync("git", ["commit", "-qm", "track pi extension"], { cwd });
    await writeNewGoal(cwd, "Track .pi extension source", GOAL_SESSION);
    const h = harness();
    const context = ctx(cwd);
    await h.handlers.tool_call(
      {
        toolName: "edit",
        toolCallId: "pi-extension-edit",
        input: { path: ".pi/extensions/example.ts" },
      },
      context,
    );
    await writeFile(sourcePath, "export const value = 2;\n");
    await h.handlers.tool_result(
      { toolCallId: "pi-extension-edit", isError: false },
      context,
    );
    assert.equal(
      (await readGoalSnapshot(cwd, GOAL_SESSION)).fields.source_revision,
      "1",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
