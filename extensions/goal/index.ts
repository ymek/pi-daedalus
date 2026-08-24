import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  InputEvent,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import {
  additiveWorkInstruction,
  isExplicitStopInstruction,
} from "../shared/additive-work.ts";
import { DEVELOPER_STATE_CHANGED_EVENT } from "../shared/runtime-events.ts";
import { contextAtPreferredWorkspace } from "../shared/runtime-preferences.ts";
import {
  completePromotedTaskItems,
  promoteTaskItemsToGoal,
  readTaskLedger,
  readyTaskItems,
} from "../shared/task-manager.ts";
import {
  activeGoalForSession,
  completedNativeRunRecorded,
  CONDUCTOR_NATIVE_RECEIPT_EVENT,
  extractGoalSection,
  GOAL_WORKSPACE_BOUND_EVENT,
  goalBelongsToSession,
  goalIdentity,
  goalRootPath,
  goalStatePath,
  goalWorkspaceBinding,
  sessionIdentity,
  settledLeaf,
} from "../shared/continuation.ts";
import {
  acceptGoalDirective,
  achieveGoalAtomically,
  assertRepositoryGoalOwner,
  appendGoalDirective,
  appendGoalTasks,
  artifactDigest,
  completeGoalContract,
  contentAddressedArtifact,
  createOrReadGoal,
  readGoalChecklist,
  readGoalInbox,
  readGoalSnapshot,
  updateGoalChecklist,
  updateGoalFields,
  type GoalPhase,
} from "./state.ts";

export {
  extractGoalSection,
  parseGoalFrontmatter,
  replaceGoalField,
} from "../shared/continuation.ts";

const GoalActionSchema = StringEnum([
  "contract_ready",
  "research_ready",
  "prompts_ready",
  "plan_ready",
  "increment_complete",
  "execution_complete",
  "validation_passed",
  "review_passed",
  "double_check_passed",
  "add_tasks",
  "accept_directive",
  "revise_task_prompt",
  "achieved",
  "blocked",
  "impossible",
  "budget",
] as const);

const GoalEvidenceSchema = Type.Object(
  {
    summary: Type.String({ minLength: 1 }),
    kind: Type.Optional(Type.String()),
    command: Type.Optional(Type.String()),
    exitCode: Type.Optional(Type.Integer()),
    artifact: Type.Optional(Type.String()),
    digest: Type.Optional(Type.String({ pattern: "^[0-9a-f]{64}$" })),
    reviewer: Type.Optional(Type.String()),
    runId: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const GoalTaskSchema = Type.Object(
  {
    id: Type.String({
      minLength: 1,
      maxLength: 128,
      pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$",
    }),
    text: Type.String({ minLength: 1 }),
    priority: StringEnum(["MUST", "SHOULD", "OPTIONAL"] as const),
    source: StringEnum([
      "original",
      "derived",
      "user",
      "scope-change",
    ] as const),
    allowedPaths: Type.Array(Type.String({ minLength: 1 }), {
      minItems: 1,
      maxItems: 100,
      uniqueItems: true,
    }),
    promptArtifact: Type.Optional(Type.String()),
    promptDigest: Type.Optional(Type.String({ pattern: "^[0-9a-f]{64}$" })),
  },
  { additionalProperties: false },
);

const GoalStartInputSchema = Type.Object(
  {
    directive: Type.String({ minLength: 1 }),
    requestId: Type.String({
      minLength: 1,
      maxLength: 128,
      pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$",
    }),
    workspace: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);

const GoalContractSchema = Type.Object(
  {
    condition: Type.String({ minLength: 1 }),
    verification: Type.String({ minLength: 1 }),
    constraints: Type.String({ minLength: 1 }),
    boundaries: Type.String({ minLength: 1 }),
    blockedStop: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

const GoalGateInputSchema = Type.Object(
  {
    action: GoalActionSchema,
    summary: Type.String({ minLength: 1 }),
    contract: Type.Optional(GoalContractSchema),
    expectedRevision: Type.Integer({ minimum: 1 }),
    sourceRevision: Type.Optional(Type.Integer({ minimum: 0 })),
    unresolvedCritical: Type.Optional(Type.Integer({ minimum: 0 })),
    taskIds: Type.Optional(Type.Array(Type.String(), { uniqueItems: true })),
    directiveId: Type.Optional(Type.String({ minLength: 1 })),
    strategy: Type.Optional(StringEnum(["sequential", "parallel"] as const)),
    promptCouncil: Type.Optional(StringEnum(["skip", "required"] as const)),
    reviewMode: Type.Optional(StringEnum(["final-only", "per-increment"] as const)),
    tasks: Type.Optional(Type.Array(GoalTaskSchema, { maxItems: 100 })),
    evidence: Type.Optional(Type.Array(GoalEvidenceSchema, { maxItems: 100 })),
    docsImpact: Type.Optional(
      Type.Object(
        {
          kind: StringEnum(["updated", "not-needed"] as const),
          paths: Type.Optional(Type.Array(Type.String(), { maxItems: 100 })),
          reason: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

type GoalStartInput = Static<typeof GoalStartInputSchema>;
type GoalGateInput = Static<typeof GoalGateInputSchema>;
type GoalEvidence = Static<typeof GoalEvidenceSchema>;
type QueueState = { active: boolean };
type Fingerprint = { before: string; mutationPossible: boolean };

const STATUS_KEY = "goal-runtime";
const GOAL_BINDING_ENTRY = "goal-workspace-binding";
const MUTATING_TOOLS = new Set([
  "edit",
  "write",
  "apply_patch",
  "patch",
  "ast_grep_replace",
  "ctx_execute",
  "ctx_batch_execute",
  "ctx_execute_file",
  "ui_workflow_subagent",
]);
const SAFE_GIT = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "branch",
  "tag",
  "remote",
  "describe",
]);
const SAFE_SHELL_COMMANDS = new Set([
  "pwd",
  "ls",
  "find",
  "rg",
  "grep",
  "cat",
  "head",
  "tail",
  "wc",
  "stat",
  "file",
  "which",
  "type",
]);
const SAFE_BUILD_SCRIPTS = new Set([
  "test",
  "lint",
  "check",
  "build",
  "typecheck",
]);

// Bash receives a shell string, not an argv vector. Treat every shell grammar
// feature as unsafe so a permitted inspection/build prefix cannot smuggle a
// second command, expansion, redirect, or inline interpreter payload.
function singleArgv(command: string): string[] | undefined {
  if (!command || /[\r\n;|&<>`$()\\]/.test(command)) return;
  const argv = command.trim().split(/\s+/).filter(Boolean);
  if (
    !argv.length ||
    argv.some((arg) => arg.startsWith("-") && arg === "--eval")
  )
    return;
  return argv;
}

function safeBuildCommand(command: string): boolean {
  const argv = singleArgv(command);
  if (!argv) return false;
  if (argv[0] === "node") return argv[1] === "--test" && argv.length >= 2;
  if (!["npm", "pnpm", "yarn", "bun"].includes(argv[0])) return false;
  if (argv[1] === "test") return true;
  return (
    argv[1] === "run" && Boolean(argv[2]) && SAFE_BUILD_SCRIPTS.has(argv[2])
  );
}

function hashFileInto(hash: ReturnType<typeof createHash>, path: string): void {
  const descriptor = openSync(path, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const bytes = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytes === 0) break;
      hash.update(buffer.subarray(0, bytes));
    }
  } finally {
    closeSync(descriptor);
  }
}

function parsePositiveInteger(
  value: string | undefined,
  fallback: number,
): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function sessionId(ctx: ExtensionContext): string {
  return sessionIdentity(ctx);
}

function contextAtWorkspace<T extends { cwd: string }>(ctx: T, cwd: string): T {
  if (resolve(ctx.cwd) === resolve(cwd)) return ctx;
  return new Proxy(ctx, {
    get(target, property, receiver) {
      if (property === "cwd") return cwd;
      return Reflect.get(target, property, receiver);
    },
  });
}

function resolveGitWorkspace(cwd: string, requested?: string): string {
  const candidate = realpathSync(resolve(cwd, requested ?? "."));
  try {
    return realpathSync(
      execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd: candidate,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim(),
    );
  } catch {
    throw new Error(
      "goal_start requires an existing Git repository workspace. Pass workspace with the repository path.",
    );
  }
}

function directiveDigest(directive: string): string {
  return createHash("sha256").update(directive.trim()).digest("hex");
}

function sourceFingerprint(cwd: string): string {
  try {
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
    }).trim();
    const hash = createHash("sha256");
    hash.update(execFileSync("git", ["rev-parse", "HEAD"], { cwd: root }));
    hash.update(
      execFileSync("git", ["diff", "--binary", "HEAD", "--"], {
        cwd: root,
        maxBuffer: 16 * 1024 * 1024,
      }),
    );
    const untracked = execFileSync(
      "git",
      ["ls-files", "--others", "--exclude-standard", "-z"],
      { cwd: root, encoding: "utf8" },
    )
      .split("\0")
      .filter(Boolean)
      .filter((relative) => !relative.startsWith(".pi/goal/"))
      .sort((left, right) => left.localeCompare(right));
    for (const relative of untracked) {
      const path = join(root, relative);
      const metadata = statSync(path);
      hash.update(relative);
      hash.update(`${metadata.mode}:${metadata.size}`);
      if (metadata.isFile()) hashFileInto(hash, path);
    }
    return hash.digest("hex");
  } catch {
    // Non-Git workspaces still need pause/resume freshness. Hash the local
    // workspace deterministically while excluding runtime/package caches and
    // extension-owned goal state that changes during the lifecycle itself.
    try {
      const root = resolve(cwd);
      const hash = createHash("sha256");
      const walk = (directory: string, prefix = "") => {
        const entries = readdirSync(directory, { withFileTypes: true }).sort(
          (left, right) => left.name.localeCompare(right.name),
        );
        for (const entry of entries) {
          if (
            !prefix &&
            [".git", ".pi", "node_modules"].includes(entry.name)
          )
            continue;
          const path = join(directory, entry.name);
          const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
          const metadata = lstatSync(path);
          hash.update(relativePath);
          hash.update(`${metadata.mode}:${metadata.size}`);
          if (metadata.isSymbolicLink()) hash.update(readlinkSync(path));
          else if (metadata.isDirectory()) walk(path, relativePath);
          else if (metadata.isFile()) hashFileInto(hash, path);
        }
      };
      walk(root);
      return hash.digest("hex");
    } catch {
      // Fail closed: two unavailable snapshots never compare as unchanged.
      return `unavailable:${Date.now()}:${Math.random()}`;
    }
  }
}

export async function transitionGoalPause(
  cwd: string,
  snapshot: Awaited<ReturnType<typeof readGoalSnapshot>>,
  currentSession: string,
  action: "pause" | "resume",
  reason: string,
): Promise<void> {
  if (action === "pause") {
    await updateGoalFields(
      cwd,
      snapshot.revision,
      {
        status: "paused",
        pause_fingerprint: sourceFingerprint(cwd),
        last_reason: reason,
      },
      currentSession,
    );
    return;
  }
  const changedWhilePaused =
    snapshot.fields.pause_fingerprint !== sourceFingerprint(cwd);
  const sourceRevision =
    Number(snapshot.fields.source_revision ?? "0") +
    (changedWhilePaused ? 1 : 0);
  await updateGoalFields(
    cwd,
    snapshot.revision,
    {
      status: "active",
      ...(changedWhilePaused
        ? {
            source_revision: sourceRevision,
            validated_revision: -1,
            reviewed_revision: -1,
            double_checked_revision: -1,
            last_reason: `resumed after source changed; downstream evidence invalidated at revision ${sourceRevision}`,
          }
        : { last_reason: reason }),
      stall_count: 0,
    },
    currentSession,
  );
}

function queueFollowUp(
  pi: ExtensionAPI,
  queue: QueueState,
  prompt: string,
  expandPromptTemplates = false,
): void {
  if (queue.active) return;
  queue.active = true;
  try {
    pi.sendUserMessage(prompt, {
      deliverAs: "followUp",
      ...(expandPromptTemplates ? { expandPromptTemplates: true } : {}),
    });
  } catch (error) {
    queue.active = false;
    throw error;
  }
}

function goalContext(
  snapshot: Awaited<ReturnType<typeof readGoalSnapshot>>,
): string {
  const directive =
    snapshot.originalRequest.length <= 2000
      ? snapshot.originalRequest
      : `${snapshot.originalRequest.slice(0, 1600)}\n… [directive truncated; canonical bytes remain in ${snapshot.path}]`;
  return `[SYSTEM GOAL RUNTIME]\nAuthoritative directive:\n${directive}\n\nphase=${snapshot.phase} · revision=${snapshot.revision} · sourceRevision=${snapshot.fields.source_revision ?? "0"} · checklistRevision=${snapshot.fields.checklist_revision ?? "0"} · planApproved=${snapshot.fields.plan_approved ?? "false"} · promptCouncil=${snapshot.fields.prompt_council ?? "optional"} · reviewMode=${snapshot.fields.review_mode ?? "final-only"} · qualityRound=${snapshot.fields.review_round ?? "0"}/${snapshot.fields.max_review_rounds ?? "3"} · doubleCheckStarted=${snapshot.fields.double_check_started ?? "false"} · artifactDirectory=${join(dirname(snapshot.path), "artifacts")}.\nUse goal_gate for transitions; prose cannot complete the goal. Derive missing MUST requirements only when they are necessary for the requested observable result or safety; do not broaden product scope. Inspect logical invariants, callers, negative paths, integration wiring, and relevant simplicity/cohesion/duplication risks. Prompt council is skipped unless research_ready explicitly marks it required. Goal delegation runs foreground. Do not mutate before plan_ready, relaunch completed work, or create a second controller. Final-only review is the default. The double-check phase must run the expanded double-check skill; any repair rolls the phase back to fresh validation and review.`;
}

async function continueActiveGoal(
  pi: ExtensionAPI,
  queue: QueueState,
  ctx: ExtensionContext,
): Promise<void> {
  if (!ctx.isIdle()) return;
  queue.active = false;
  try {
    const snapshot = await readGoalSnapshot(ctx.cwd, sessionId(ctx));
    if (snapshot.status !== "active") return;
    const fields = snapshot.fields;
    const currentSession = sessionId(ctx);
    if (!goalBelongsToSession(fields, currentSession)) return;
    try {
      await assertRepositoryGoalOwner(ctx.cwd, currentSession);
    } catch (error) {
      await updateGoalFields(
        ctx.cwd,
        snapshot.revision,
        {
          status: "paused",
          last_verdict: "blocked",
          last_reason: String(error),
        },
        currentSession,
      );
      ctx.ui.notify("/goal paused because another session owns this repository.", "warning");
      return;
    }
    const leaf = settledLeaf(ctx);
    if (fields.last_continuation_leaf === leaf) return;

    const iteration = parsePositiveInteger(fields.iteration, 1);
    const maxIterations = parsePositiveInteger(fields.max_iterations, 25);
    if (iteration >= maxIterations) {
      await updateGoalFields(
        ctx.cwd,
        snapshot.revision,
        {
          status: "budget",
          last_verdict: "budget",
          last_reason: `iteration budget reached (${iteration}/${maxIterations})`,
          last_gate: "budget",
        },
        sessionId(ctx),
      );
      ctx.ui.notify("/goal stopped: iteration budget reached", "warning");
      return;
    }

    const lastGate = fields.last_gate ?? "start";
    const lastProgressGate = fields.last_progress_gate ?? "";
    const stallCount =
      lastGate === lastProgressGate
        ? parsePositiveInteger(fields.stall_count, 0) + 1
        : 0;
    if (stallCount >= 1) {
      await updateGoalFields(
        ctx.cwd,
        snapshot.revision,
        {
          status: "blocked",
          stall_count: stallCount,
          last_verdict: "blocked",
          last_reason:
            "one settled increment produced no new gate/evidence; inspect the blocker before resuming",
        },
        sessionId(ctx),
      );
      ctx.ui.notify(
        "/goal blocked after one evidence-free increment",
        "warning",
      );
      return;
    }

    const nextIteration = iteration + 1;
    const next = await updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        iteration: nextIteration,
        conversation_id: fields.conversation_id || currentSession,
        last_continuation_leaf: leaf,
        stall_count: stallCount,
        last_progress_gate: lastGate,
      },
      sessionId(ctx),
    );
    const condition =
      extractGoalSection(next.text, "Condition") || "Continue the active goal.";
    const reason = next.fields.last_reason || "not yet";
    const launchDoubleCheck =
      next.phase === "double-check" &&
      next.fields.double_check_started !== "true";
    const prompt = launchDoubleCheck
      ? `/skill:double-check Audit the active canonical /goal against its persisted directive, current checklist, actual diff, and current source revision. Repair only confirmed in-scope defects through the existing writer authority. If source changes, return to fresh validation and independent review; otherwise record the final verdict with goal_gate.`
      : `[ /goal iteration ${nextIteration}/${maxIterations} | phase=${next.phase} | not yet: ${reason} ]\nCondition:\n${condition}\n\nContinue through exactly one next missing runtime gate. Do not relaunch completed work. If no measurable gate or evidence can advance, block with the concrete reason.`;
    try {
      queueFollowUp(pi, queue, prompt, launchDoubleCheck);
    } catch (error) {
      await updateGoalFields(
        ctx.cwd,
        next.revision,
        {
          status: "blocked",
          last_verdict: "blocked",
          last_reason: `continuation queue failed: ${String(error)}`,
        },
        sessionId(ctx),
      );
      throw error;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      ctx.ui.notify(`/goal continuation failed: ${String(error)}`, "error");
  }
}

function messageText(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const message = value as { role?: unknown; content?: unknown };
  if (message.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((item): item is { type: "text"; text: string } =>
      Boolean(
        item &&
          typeof item === "object" &&
          (item as { type?: unknown }).type === "text" &&
          typeof (item as { text?: unknown }).text === "string",
      ),
    )
    .map((item) => item.text)
    .join("\n");
}

export function detectExpandedGoalDuplicate(
  entries: readonly unknown[],
): boolean {
  const userTexts = entries
    .map((entry) =>
      entry && typeof entry === "object" && "message" in entry
        ? messageText((entry as { message?: unknown }).message)
        : "",
    )
    .filter(Boolean);
  for (let index = 1; index < userTexts.length; index += 1) {
    const raw = userTexts[index - 1].trim();
    const expanded = userTexts[index];
    if (!raw.startsWith("/skill:goal")) continue;
    const directive = raw.slice("/skill:goal".length).trim();
    if (
      expanded.includes('<skill name="goal"') &&
      (!directive || expanded.includes(directive))
    )
      return true;
  }
  return false;
}

function isGoalInput(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed === "/goal" ||
    trimmed.startsWith("/goal ") ||
    trimmed === "/skill:goal" ||
    trimmed.startsWith("/skill:goal ")
  );
}

async function handleInteractiveInput(
  event: InputEvent,
  ctx: ExtensionContext,
): Promise<void> {
  if (
    !additiveWorkInstruction(event.source, event.text, isGoalInput(event.text))
  )
    return;
  const currentSession = sessionId(ctx);
  let snapshot;
  try {
    snapshot = await readGoalSnapshot(ctx.cwd, currentSession);
  } catch {
    return;
  }
  if (
    snapshot.status !== "active" ||
    !goalBelongsToSession(snapshot.fields, currentSession)
  )
    return;

  if (isExplicitStopInstruction(event.text)) {
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const current = await readGoalSnapshot(ctx.cwd, currentSession);
      try {
        await transitionGoalPause(
          ctx.cwd,
          current,
          currentSession,
          "pause",
          "paused by explicit stop instruction",
        );
        ctx.ui.notify(
          "Active /goal paused by explicit stop instruction. Use /goal resume to continue.",
          "info",
        );
        return;
      } catch (error) {
        if (!String(error).includes("Stale goal revision")) throw error;
      }
    }
    throw new Error(
      "Could not apply explicit stop after repeated goal updates.",
    );
  }

  const inbox = await appendGoalDirective(ctx.cwd, currentSession, event.text);
  const directive = inbox.items.find(
    (item) => item.status === "pending" && item.text === event.text.trim(),
  );
  let requiresReplan = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const current = await readGoalSnapshot(ctx.cwd, currentSession);
    if (current.status !== "active") return;
    requiresReplan = new Set<GoalPhase>([
      "execute",
      "validate",
      "review",
      "double-check",
      "complete",
    ]).has(current.phase);
    try {
      await updateGoalFields(
        ctx.cwd,
        current.revision,
        {
          ...(requiresReplan ? { phase: "plan", plan_approved: false } : {}),
          validated_revision: -1,
          reviewed_revision: -1,
          double_checked_revision: -1,
          last_gate: "user_instruction_queued",
          last_verdict: "not_yet",
          last_reason: `queued additive instruction ${directive?.id ?? "pending"}`,
        },
        currentSession,
      );
      ctx.ui.notify(
        `Queued additive /goal instruction ${directive?.id ?? ""}. Current work remains active; it will be reconciled ${requiresReplan ? "through a refreshed plan" : "into the current plan"}.`,
        "info",
      );
      return;
    } catch (error) {
      if (!String(error).includes("Stale goal revision")) throw error;
    }
  }
  throw new Error(
    "Could not reconcile additive input after repeated goal updates.",
  );
}

function activeControllerState(
  entries: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>,
): Record<string, unknown> | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (
      entry.type !== "custom" ||
      entry.customType !== "elite-engineering-controller-state"
    )
      continue;
    const data = entry.data as Record<string, unknown> | undefined;
    const status = data?.status;
    return typeof status === "string" &&
      !["pass", "failed", "failed_budget"].includes(status)
      ? data
      : undefined;
  }
  return undefined;
}

function activeController(
  entries: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>,
): boolean {
  return Boolean(activeControllerState(entries));
}

async function createCanonicalGoal(
  cwd: string,
  directive: string,
  currentSession: string,
  options: {
    requestId?: string;
    allowReplaceOwned?: boolean;
  } = {},
): Promise<{
  snapshot: Awaited<ReturnType<typeof readGoalSnapshot>>;
  created: boolean;
}> {
  const value = directive.trim();
  if (!value) throw new Error("A non-empty goal directive is required.");
  if (!currentSession.trim())
    throw new Error(
      "A stable Pi session identity is required to create a goal.",
    );

  const terminal = new Set(["achieved", "cleared", "impossible"]);
  let existing: Awaited<ReturnType<typeof readGoalSnapshot>> | undefined;
  try {
    existing = await readGoalSnapshot(cwd, currentSession);
  } catch {
    // No session-owned goal exists yet.
  }
  if (existing && !terminal.has(existing.status)) {
    if (!goalBelongsToSession(existing.fields, currentSession))
      throw new Error(
        "This repository already has an active goal owned by another Pi session.",
      );
    if (
      options.requestId &&
      existing.fields.creation_request_id === options.requestId &&
      existing.fields.original_request_sha256 === directiveDigest(value)
    )
      return { snapshot: existing, created: false };
    if (!options.allowReplaceOwned)
      throw new Error(
        "This session already has an active goal; goal_start will not silently replace it.",
      );
  }

  return createOrReadGoal(cwd, value, currentSession, {
    requestId: options.requestId,
    workspaceRoot: cwd,
    allowReplaceOwned: options.allowReplaceOwned,
  });
}

export async function runDevelopCommand(
  pi: ExtensionAPI,
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const value = args.trim();
  if (!new Set(["queue", "queued"]).has(value.toLowerCase())) {
    await runGoalCommand(pi, args, ctx);
    return;
  }
  const currentSession = sessionId(ctx);
  if (!currentSession) {
    ctx.ui.notify(
      "/develop queued requires a stable Pi session identity.",
      "error",
    );
    return;
  }
  try {
    const existing = await readGoalSnapshot(ctx.cwd, currentSession);
    if (!new Set(["achieved", "cleared", "impossible"]).has(existing.status)) {
      ctx.ui.notify(
        "An owned goal is already nonterminal. Add work to that goal explicitly instead of replacing it from the queue.",
        "warning",
      );
      return;
    }
  } catch {
    // No session goal exists yet.
  }
  if (activeController(ctx.sessionManager.getEntries())) {
    ctx.ui.notify(
      "A controlled engineering task is active. Finish or abort it before promoting queued work.",
      "warning",
    );
    return;
  }
  const ledger = await readTaskLedger(ctx.cwd, currentSession);
  const queued = readyTaskItems(ledger).filter((item) => item.mode === "task");
  if (queued.length === 0) {
    ctx.ui.notify(
      "No dependency-ready tracked tasks are queued. Add them with /developer-queue task <summary>.",
      "info",
    );
    return;
  }
  const directive = [
    "Execute the following explicitly queued engineering tasks as one canonical goal.",
    "Preserve each bracketed queue ID as the corresponding immutable goal task ID. Derive only integration, validation, review, documentation, or safety work necessary to make the requested result complete and provable.",
    "",
    ...queued.map((item) => `- [${item.id}] ${item.payload.summary}`),
  ].join("\n");
  let snapshot: Awaited<ReturnType<typeof readGoalSnapshot>> | undefined;
  try {
    ({ snapshot } = await createCanonicalGoal(
      ctx.cwd,
      directive,
      currentSession,
      { allowReplaceOwned: false },
    ));
    await promoteTaskItemsToGoal(
      ctx.cwd,
      currentSession,
      queued.map((item) => item.id),
      `promoted to goal ${snapshot.fields.original_request_sha256}`,
    );
  } catch (error) {
    if (snapshot)
      await updateGoalFields(
        ctx.cwd,
        snapshot.revision,
        {
          status: "blocked",
          last_gate: "queue_promotion_failed",
          last_verdict: "blocked",
          last_reason: `queued task promotion failed safely: ${String(error)}`,
        },
        currentSession,
      ).catch(() => undefined);
    ctx.ui.notify(`Could not promote queued work safely: ${String(error)}`, "error");
    return;
  }
  pi.events.emit(DEVELOPER_STATE_CHANGED_EVENT, {
    source: "queue",
    reason: "ready tasks promoted to canonical goal",
    sessionId: currentSession,
    workspace: ctx.cwd,
  });
  const kickoff = `[ /goal started from queue | phase=${snapshot.phase} | revision=${snapshot.revision} ]\nComplete the intake contract from the persisted queued directive, preserve every bracketed queue ID in the goal checklist, then call goal_gate(action="contract_ready").`;
  if (ctx.isIdle()) pi.sendUserMessage(kickoff);
  else pi.sendUserMessage(kickoff, { deliverAs: "followUp" });
}

export async function runGoalCommand(
  pi: ExtensionAPI,
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const value = args.trim();
  const currentSession = sessionId(ctx);
  if (!currentSession) {
    ctx.ui.notify(
      "/goal requires a stable Pi session identity.",
      "error",
    );
    return;
  }
  if (!value) {
    try {
      const snapshot = await readGoalSnapshot(ctx.cwd, sessionId(ctx));
      if (!goalBelongsToSession(snapshot.fields, currentSession))
        throw new Error("foreign goal");
      ctx.ui.notify(
        `/goal ${snapshot.status} · phase=${snapshot.phase} · revision=${snapshot.revision} · reason=${snapshot.fields.last_reason ?? "none"}`,
        "info",
      );
    } catch {
      ctx.ui.notify(
        "No /goal state belongs to this session. Use /goal <directive>.",
        "info",
      );
    }
    return;
  }
  if (
    [
      "pause",
      "resume",
      "clear",
      "stop",
      "off",
      "reset",
      "none",
      "cancel",
    ].includes(value)
  ) {
    let snapshot;
    try {
      snapshot = await readGoalSnapshot(ctx.cwd, currentSession);
    } catch {
      ctx.ui.notify(
        "No /goal state belongs to this session. Use /goal <directive>.",
        "info",
      );
      return;
    }
    if (!goalBelongsToSession(snapshot.fields, currentSession)) {
      ctx.ui.notify(
        "This repository's /goal belongs to another Pi session.",
        "warning",
      );
      return;
    }
    if (value === "resume") {
      try {
        await assertRepositoryGoalOwner(ctx.cwd, currentSession);
      } catch (error) {
        ctx.ui.notify(String(error), "warning");
        return;
      }
    }
    if (value === "pause")
      await transitionGoalPause(
        ctx.cwd,
        snapshot,
        sessionId(ctx),
        "pause",
        "paused by explicit /goal command",
      );
    else if (value === "resume")
      await transitionGoalPause(
        ctx.cwd,
        snapshot,
        sessionId(ctx),
        "resume",
        "resumed by explicit /goal command",
      );
    else
      await updateGoalFields(
        ctx.cwd,
        snapshot.revision,
        {
          status: "cleared",
          last_reason: "cleared by explicit /goal command",
        },
        sessionId(ctx),
      );
    ctx.ui.notify(
      `/goal ${value === "resume" ? "resumed" : value === "pause" ? "paused" : "cleared"}`,
      "info",
    );
    return;
  }
  if (activeController(ctx.sessionManager.getEntries())) {
    ctx.ui.notify(
      "A controlled engineering task is active. Finish or abort it before starting /goal.",
      "warning",
    );
    return;
  }
  let snapshot;
  try {
    ({ snapshot } = await createCanonicalGoal(ctx.cwd, value, currentSession, {
      allowReplaceOwned: true,
    }));
  } catch (error) {
    ctx.ui.notify(String(error), "warning");
    return;
  }
  // before_agent_start injects the authoritative runtime context once. Keep the
  // kickoff message concise so the first turn does not receive the same goal
  // directive as both a user follow-up and a system-prompt addition.
  const kickoff = `[ /goal started | phase=${snapshot.phase} | revision=${snapshot.revision} ]\nComplete the intake contract from the persisted original directive, ask only safety-critical clarifying questions, then call goal_gate(action="contract_ready").`;
  if (ctx.isIdle()) pi.sendUserMessage(kickoff);
  else pi.sendUserMessage(kickoff, { deliverAs: "followUp" });
}

function evidenceOfKind(
  evidence: readonly GoalEvidence[],
  kind: string,
): GoalEvidence[] {
  return evidence.filter((item) => item.kind === kind);
}

function requireSuccessfulCommand(evidence: readonly GoalEvidence[]): void {
  if (!evidence.some((item) => item.command && item.exitCode === 0))
    throw new Error("Current successful command/runtime evidence is required.");
}

const liveNativeRunStatus = new Map<
  string,
  Map<string, "complete" | "failed">
>();

function nativeReceiptGoalId(ctx: ExtensionContext): string {
  const goal = activeGoalForSession(ctx.cwd, sessionIdentity(ctx));
  return goal ? goalIdentity(goal.fields) : "";
}

function nativeReceiptKey(goalId: string, runId: string): string {
  return `${goalId}\u0000${runId}`;
}

function recordLiveNativeReceipt(value: unknown): void {
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (
    typeof record.sessionId !== "string" ||
    typeof record.eventKey !== "string" ||
    record.eventKey.length === 0 ||
    typeof record.goalId !== "string" ||
    record.goalId.length === 0 ||
    !["complete", "failed"].includes(String(record.status)) ||
    !Array.isArray(record.runIds)
  )
    return;
  const statuses =
    liveNativeRunStatus.get(record.sessionId) ??
    new Map<string, "complete" | "failed">();
  for (const runId of record.runIds) {
    if (typeof runId !== "string" || !runId) continue;
    statuses.set(
      nativeReceiptKey(record.goalId, runId),
      record.status === "complete" ? "complete" : "failed",
    );
  }
  liveNativeRunStatus.set(record.sessionId, statuses);
}

function nativeRunRecorded(ctx: ExtensionContext, runId: string): boolean {
  const currentSession = sessionIdentity(ctx);
  const goalId = nativeReceiptGoalId(ctx);
  if (!goalId) return false;
  const liveStatus = liveNativeRunStatus
    .get(currentSession)
    ?.get(nativeReceiptKey(goalId, runId));
  if (liveStatus) return liveStatus === "complete";
  return completedNativeRunRecorded(
    ctx.sessionManager.getEntries(),
    currentSession,
    goalId,
    runId,
  );
}

function requireIndependentReview(
  evidence: readonly GoalEvidence[],
  ctx: ExtensionContext,
): void {
  const review = evidence.find(
    (item) =>
      item.reviewer &&
      item.runId &&
      !["parent", "self", "writer"].includes(item.reviewer.toLowerCase()) &&
      nativeRunRecorded(ctx, item.runId),
  );
  if (!review)
    throw new Error(
      "Independent reviewer identity must reference a completed native run receipt.",
    );
}

async function validateArtifacts(
  cwd: string,
  evidence: readonly GoalEvidence[],
  kinds: readonly string[],
  currentSession: string,
): Promise<void> {
  const workspace = realpathSync(cwd);
  const artifactRoot = resolve(
    dirname(goalStatePath(cwd, currentSession)),
    "artifacts",
  );
  const canonicalArtifactRoot = canonicalExistingAncestor(artifactRoot);
  if (
    !canonicalArtifactRoot ||
    (canonicalArtifactRoot !== workspace &&
      !canonicalArtifactRoot.startsWith(`${workspace}${sep}`))
  )
    throw new Error("Goal artifact root escapes the canonical workspace.");
  for (const kind of kinds) {
    const item = evidenceOfKind(evidence, kind)[0];
    if (!item?.artifact || !item.digest)
      throw new Error(`${kind} artifact and digest are required.`);
    const path = resolve(cwd, item.artifact);
    if (path !== artifactRoot && !path.startsWith(`${artifactRoot}${sep}`))
      throw new Error(
        `${kind} artifact must be under the current session's goal artifact directory.`,
      );
    if (!existsSync(path)) throw new Error(`${kind} artifact does not exist.`);
    const canonicalRoot = realpathSync(artifactRoot);
    if (
      canonicalRoot !== workspace &&
      !canonicalRoot.startsWith(`${workspace}${sep}`)
    )
      throw new Error("Goal artifact root escapes the canonical workspace.");
    const canonicalPath = realpathSync(path);
    if (
      canonicalPath !== canonicalRoot &&
      !canonicalPath.startsWith(`${canonicalRoot}${sep}`)
    )
      throw new Error(
        `${kind} artifact symlink escapes the current session's goal artifact directory.`,
      );
    const digest = await artifactDigest(canonicalPath);
    if (digest !== item.digest || !contentAddressedArtifact(path, digest))
      throw new Error(`${kind} artifact is not immutable/content-addressed.`);
  }
}

function requirePhase(current: GoalPhase, expected: GoalPhase): void {
  if (current !== expected)
    throw new Error(
      `Illegal goal transition: phase=${current}, expected=${expected}.`,
    );
}

async function applyGoalGate(
  input: GoalGateInput,
  ctx: ExtensionContext,
): Promise<Awaited<ReturnType<typeof readGoalSnapshot>>> {
  let snapshot;
  try {
    snapshot = await readGoalSnapshot(ctx.cwd, sessionId(ctx));
  } catch {
    throw new Error("No /goal owned by the current Pi session.");
  }
  if (!goalBelongsToSession(snapshot.fields, sessionId(ctx)))
    throw new Error("No /goal owned by the current Pi session.");
  if (snapshot.revision !== input.expectedRevision)
    throw new Error(
      `Stale goal revision: expected ${input.expectedRevision}, current ${snapshot.revision}.`,
    );
  if (snapshot.status === "paused")
    throw new Error(
      "Goal is paused; resume it before recording phase or terminal gates.",
    );
  if (snapshot.status !== "active")
    throw new Error(`Goal is terminal: ${snapshot.status}.`);
  const evidence = input.evidence ?? [];
  const sourceRevision = Number(snapshot.fields.source_revision ?? "0");
  const checklist = await readGoalChecklist(ctx.cwd, sessionId(ctx));

  if (input.action === "add_tasks") {
    if (!input.tasks?.length) throw new Error("add_tasks requires tasks.");
    const next = await appendGoalTasks(
      ctx.cwd,
      checklist.revision,
      input.tasks.map(({ id, text, priority, source, allowedPaths }) => ({
        id,
        text,
        priority,
        source,
        allowedPaths,
      })),
      sessionId(ctx),
    );
    snapshot = await updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        checklist_revision: next.revision,
        last_gate: "add_tasks",
        last_reason: input.summary,
      },
      sessionId(ctx),
    );
    return snapshot;
  }

  if (input.action === "accept_directive") {
    if (!input.directiveId || !input.strategy || !input.taskIds?.length)
      throw new Error(
        "accept_directive requires directiveId, strategy, and checklist task IDs.",
      );
    for (const id of input.taskIds) {
      if (!checklist.items.some((item) => item.id === id))
        throw new Error(`Unknown directive task: ${id}.`);
    }
    await acceptGoalDirective(
      ctx.cwd,
      sessionId(ctx),
      input.directiveId,
      input.strategy,
      input.taskIds,
    );
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        last_gate: "accept_directive",
        last_reason: `${input.directiveId} accepted as ${input.strategy} work`,
      },
      sessionId(ctx),
    );
  }

  if (input.action === "revise_task_prompt") {
    requirePhase(snapshot.phase, "execute");
    if (input.taskIds?.length !== 1)
      throw new Error("revise_task_prompt requires exactly one task ID.");
    await validateArtifacts(ctx.cwd, evidence, ["task-prompt"], sessionId(ctx));
    const id = input.taskIds[0];
    const task = checklist.items.find((item) => item.id === id);
    const lane = checklist.lanes.find((item) => item.taskId === id);
    const prompt = evidenceOfKind(evidence, "task-prompt")[0];
    if (
      !task ||
      !lane ||
      lane.state !== "failed" ||
      lane.failureClass !== "acceptance"
    )
      throw new Error(
        "Task prompt revision is allowed only after recorded lane acceptance failure.",
      );
    if (
      !prompt?.artifact ||
      !prompt.digest ||
      prompt.digest === task.promptDigest
    )
      throw new Error(
        "Task prompt revision requires new content-addressed bytes.",
      );
    const next = await updateGoalChecklist(
      ctx.cwd,
      checklist.revision,
      (current) => ({
        ...current,
        revision: current.revision + 1,
        items: current.items.map((item) =>
          item.id === id
            ? {
                ...item,
                promptArtifact: prompt.artifact,
                promptDigest: prompt.digest,
                status: "UNKNOWN",
                evidenceRevision: -1,
              }
            : item,
        ),
      }),
      sessionId(ctx),
    );
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        checklist_revision: next.revision,
        last_gate: "revise_task_prompt",
        last_reason: input.summary,
      },
      sessionId(ctx),
    );
  }

  if (["blocked", "impossible", "budget"].includes(input.action))
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        status: input.action,
        last_gate: input.action,
        last_verdict: input.action,
        last_reason: input.summary,
      },
      sessionId(ctx),
    );

  if (input.action === "contract_ready") {
    requirePhase(snapshot.phase, "intake");
    if (input.contract)
      return completeGoalContract(
        ctx.cwd,
        snapshot.revision,
        input.contract,
        input.summary,
        sessionId(ctx),
      );
    for (const section of [
      "Condition",
      "Verification",
      "Constraints",
      "Boundaries",
      "Blocked stop",
    ]) {
      const value = extractGoalSection(snapshot.text, section);
      if (!value || /^(?:Define|Record|Stop with the exact unlock)/.test(value))
        throw new Error(
          `Goal contract section is incomplete: ${section}. Pass contract fields to contract_ready.`,
        );
    }
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase: "research",
        last_gate: "contract_ready",
        last_reason: input.summary,
      },
      sessionId(ctx),
    );
  }

  if (input.action === "research_ready") {
    requirePhase(snapshot.phase, "research");
    await validateArtifacts(ctx.cwd, evidence, ["research"], sessionId(ctx));
    const promptCouncil = input.promptCouncil ?? "skip";
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase: promptCouncil === "required" ? "prompt" : "plan",
        prompt_council: promptCouncil,
        last_gate: "research_ready",
        last_reason: input.summary,
        research_fingerprint: sourceFingerprint(ctx.cwd),
      },
      sessionId(ctx),
    );
  }

  if (input.action === "prompts_ready") {
    requirePhase(snapshot.phase, "prompt");
    await validateArtifacts(
      ctx.cwd,
      evidence,
      ["domain-prompt", "engineering-prompt", "prompt-critique", "task-prompt"],
      sessionId(ctx),
    );
    const experts = [
      evidenceOfKind(evidence, "domain-prompt")[0],
      evidenceOfKind(evidence, "engineering-prompt")[0],
    ];
    if (
      experts[0]?.reviewer !== "domain-genius" ||
      experts[1]?.reviewer !== "prompt-engineering-expert" ||
      !experts[0]?.runId ||
      !experts[1]?.runId ||
      experts[0].runId === experts[1].runId ||
      !nativeRunRecorded(ctx, experts[0].runId) ||
      !nativeRunRecorded(ctx, experts[1].runId)
    )
      throw new Error(
        "Distinct completed native domain-genius and prompt-engineering-expert runs are required.",
      );
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase: "plan",
        prompt_council: "completed",
        last_gate: "prompts_ready",
        last_reason: input.summary,
      },
      sessionId(ctx),
    );
  }

  if (input.action === "plan_ready") {
    requirePhase(snapshot.phase, "plan");
    await validateArtifacts(
      ctx.cwd,
      evidence,
      snapshot.fields.prompt_council === "completed"
        ? ["plan", "task-prompt"]
        : ["plan"],
      sessionId(ctx),
    );
    if (!input.tasks?.some((task) => task.priority === "MUST"))
      throw new Error("A goal plan requires at least one MUST task.");
    const promoted = (await readTaskLedger(ctx.cwd, sessionId(ctx))).items.filter(
      (item) =>
        item.status === "promoted" &&
        item.lastReason ===
          `promoted to goal ${snapshot.fields.original_request_sha256}`,
    );
    for (const item of promoted)
      if (!input.tasks?.some((task) => task.id === item.id))
        throw new Error(
          `Goal plan must preserve promoted queue task ID ${item.id}.`,
        );
    for (const task of input.tasks ?? []) {
      if (
        (task.promptArtifact && !task.promptDigest) ||
        (!task.promptArtifact && task.promptDigest)
      )
        throw new Error(`Task ${task.id} has an incomplete prompt receipt.`);
      if (task.promptArtifact && task.promptDigest)
        await validateArtifacts(
          ctx.cwd,
          [
            {
              summary: task.text,
              kind: `task-${task.id}`,
              artifact: task.promptArtifact,
              digest: task.promptDigest,
            },
          ],
          [`task-${task.id}`],
          sessionId(ctx),
        );
    }
    const next = await appendGoalTasks(
      ctx.cwd,
      checklist.revision,
      (input.tasks ?? []).map(
        ({ id, text, priority, source, allowedPaths }) => ({
          id,
          text,
          priority,
          source,
          allowedPaths,
        }),
      ),
      sessionId(ctx),
    );
    await updateGoalChecklist(
      ctx.cwd,
      next.revision,
      (current) => ({
        ...current,
        revision: current.revision + 1,
        items: current.items.map((item) => {
          const task = input.tasks?.find(
            (candidate) => candidate.id === item.id,
          );
          return task?.promptArtifact && task.promptDigest
            ? {
                ...item,
                promptArtifact: task.promptArtifact,
                promptDigest: task.promptDigest,
              }
            : item;
        }),
      }),
      sessionId(ctx),
    );
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase: "execute",
        plan_approved: true,
        review_mode: input.reviewMode ?? "final-only",
        checklist_revision: next.revision + 1,
        last_gate: "plan_ready",
        last_reason: input.summary,
      },
      sessionId(ctx),
    );
  }

  if (input.action === "increment_complete") {
    requirePhase(snapshot.phase, "execute");
    if (input.sourceRevision !== sourceRevision)
      throw new Error(
        "Increment evidence is stale for the current source revision.",
      );
    requireSuccessfulCommand(evidence);
    if (snapshot.fields.review_mode === "per-increment")
      requireIndependentReview(evidence, ctx);
    if (
      !input.docsImpact ||
      (input.docsImpact.kind === "updated" &&
        !input.docsImpact.paths?.length) ||
      (input.docsImpact.kind === "not-needed" && !input.docsImpact.reason)
    )
      throw new Error("A documentation-impact disposition is required.");
    if (!input.taskIds?.length) throw new Error("Increment requires task IDs.");
    for (const id of input.taskIds) {
      const task = checklist.items.find((item) => item.id === id);
      if (!task) throw new Error(`Unknown increment task: ${id}.`);
      if (task.promptArtifact && task.promptDigest) {
        const currentDigest = await artifactDigest(
          resolve(ctx.cwd, task.promptArtifact),
        );
        if (currentDigest !== task.promptDigest)
          throw new Error(`Task ${id} prompt bytes changed after dispatch.`);
      }
      const lane = checklist.lanes.find((item) => item.taskId === id);
      if (
        lane &&
        (lane.state !== "accepted" ||
          lane.acceptedRevision !== sourceRevision ||
          lane.promptArtifact !== task.promptArtifact ||
          lane.promptDigest !== task.promptDigest ||
          !nativeRunRecorded(ctx, lane.nativeRunId))
      )
        throw new Error(
          `Task ${id} lane acceptance is stale or not bound to its native run/prompt receipt.`,
        );
    }
    const next = await updateGoalChecklist(
      ctx.cwd,
      checklist.revision,
      (current) => ({
        ...current,
        revision: current.revision + 1,
        items: current.items.map((item) =>
          input.taskIds?.includes(item.id)
            ? { ...item, status: "PROVEN", evidenceRevision: sourceRevision }
            : item,
        ),
      }),
      sessionId(ctx),
    );
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        checklist_revision: next.revision,
        last_gate: "increment_complete",
        last_reason: input.summary,
        unresolved_critical: input.unresolvedCritical ?? 0,
      },
      sessionId(ctx),
    );
  }

  if (input.action === "execution_complete") {
    requirePhase(snapshot.phase, "execute");
    const current = await readGoalChecklist(ctx.cwd, sessionId(ctx));
    if (
      current.items.some(
        (item) =>
          item.priority === "MUST" &&
          (item.status !== "PROVEN" ||
            item.evidenceRevision !== sourceRevision),
      )
    )
      throw new Error(
        "Every MUST task must have current-revision proof before validation begins.",
      );
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase: "validate",
        last_gate: "execution_complete",
        last_reason: input.summary,
      },
      sessionId(ctx),
    );
  }

  if (input.action === "validation_passed") {
    requirePhase(snapshot.phase, "validate");
    if (input.sourceRevision !== sourceRevision)
      throw new Error("Validation is stale for the current source revision.");
    const current = await readGoalChecklist(ctx.cwd, sessionId(ctx));
    if (
      current.items.some(
        (item) =>
          item.priority === "MUST" &&
          (item.status !== "PROVEN" ||
            item.evidenceRevision !== sourceRevision),
      )
    )
      throw new Error(
        "Every MUST task must have current-revision proof before validation passes.",
      );
    requireSuccessfulCommand(evidence);
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase: "review",
        validated_revision: sourceRevision,
        last_gate: "validation_passed",
        last_reason: input.summary,
      },
      sessionId(ctx),
    );
  }

  if (input.action === "review_passed") {
    requirePhase(snapshot.phase, "review");
    if (input.sourceRevision !== sourceRevision)
      throw new Error("Review is stale for the current source revision.");
    requireIndependentReview(evidence, ctx);
    if ((input.unresolvedCritical ?? 0) !== 0)
      throw new Error("Review cannot pass with unresolved critical defects.");
    const reviewRound = Number(snapshot.fields.review_round ?? "0") + 1;
    const maxReviewRounds = Number(snapshot.fields.max_review_rounds ?? "3");
    if (
      !Number.isInteger(reviewRound) ||
      !Number.isInteger(maxReviewRounds) ||
      reviewRound > maxReviewRounds
    )
      throw new Error(
        `Quality convergence budget exhausted (${reviewRound - 1}/${maxReviewRounds} clean review rounds). Record a concrete blocker instead of looping.`,
      );
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase: "double-check",
        reviewed_revision: sourceRevision,
        review_round: reviewRound,
        double_check_started: false,
        unresolved_critical: 0,
        last_gate: "review_passed",
        last_reason: input.summary,
      },
      sessionId(ctx),
    );
  }

  if (input.action === "double_check_passed") {
    requirePhase(snapshot.phase, "double-check");
    if (snapshot.fields.double_check_started !== "true")
      throw new Error(
        "Double-check cannot pass until the dedicated double-check skill has expanded in its bounded final-check turn.",
      );
    if (input.sourceRevision !== sourceRevision)
      throw new Error("Double-check is stale for the current source revision.");
    // The dedicated review phase already requires a fresh independent run.
    // The expanded double-check skill proves the final bytes with a rerunnable
    // command and must not launch a second ceremonial reviewer.
    requireSuccessfulCommand(evidence);
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase: "complete",
        double_checked_revision: sourceRevision,
        last_gate: "double_check_passed",
        last_reason: input.summary,
      },
      sessionId(ctx),
    );
  }

  if (input.action === "achieved") {
    const achieved = await achieveGoalAtomically(
      ctx.cwd,
      sessionId(ctx),
      snapshot.revision,
      input.summary,
    );
    const current = await readGoalChecklist(ctx.cwd, sessionId(ctx));
    await completePromotedTaskItems(
      ctx.cwd,
      sessionId(ctx),
      achieved.fields.original_request_sha256 ?? "",
      new Set(
        current.items
          .filter(
            (item) =>
              item.status === "PROVEN" &&
              item.evidenceRevision === sourceRevision,
          )
          .map((item) => item.id),
      ),
    ).catch((error) =>
      ctx.ui.notify(
        `Goal achieved, but promoted queue receipts need reconciliation: ${String(error)}`,
        "warning",
      ),
    );
    return achieved;
  }

  throw new Error(`Unsupported goal gate action: ${input.action}`);
}

function safeFindInspection(argv: readonly string[]): boolean {
  const valuePredicates = new Set([
    "-maxdepth",
    "-mindepth",
    "-type",
    "-name",
    "-iname",
    "-path",
    "-ipath",
    "-regex",
    "-iregex",
  ]);
  const booleanPredicates = new Set(["!", "-not", "-a", "-o", "-and", "-or"]);
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (booleanPredicates.has(token) || !token.startsWith("-")) continue;
    if (!valuePredicates.has(token)) return false;
    if (!argv[++index] || argv[index]!.startsWith("-")) return false;
  }
  return true;
}

function safeGitInspection(argv: readonly string[]): boolean {
  let index = 1;
  if (argv[index] === "-C") {
    if (!argv[index + 1]) return false;
    index += 2;
  }
  const subcommand = argv[index];
  if (!subcommand || !SAFE_GIT.has(subcommand)) return false;
  const rest = argv.slice(index + 1);
  // No inspection command may select an output file or patch-emitting mode.
  if (
    rest.some(
      (arg) =>
        arg === "--output" ||
        arg.startsWith("--output=") ||
        arg === "-o" ||
        arg === "--ext-diff" ||
        arg === "--textconv",
    )
  )
    return false;
  if (subcommand === "branch")
    return (
      rest.length === 0 ||
      rest.every((arg) =>
        [
          "-a",
          "-r",
          "-v",
          "--all",
          "--remotes",
          "--verbose",
          "--list",
        ].includes(arg),
      )
    );
  if (subcommand === "tag")
    return rest.length === 0 || rest[0] === "-l" || rest[0] === "--list";
  if (subcommand === "remote")
    return (
      rest.length === 0 ||
      (rest.length === 1 && rest[0] === "-v") ||
      (rest[0] === "get-url" && rest.length <= 3)
    );
  return true;
}

function inspectionCommand(command: string): boolean {
  const argv = singleArgv(command);
  if (!argv) return false;
  if (argv[0] === "find") return safeFindInspection(argv);
  if (SAFE_SHELL_COMMANDS.has(argv[0])) return true;
  return argv[0] === "git" && safeGitInspection(argv);
}

function reservedGoalControlWrite(
  event: ToolCallEvent,
  cwd: string,
  currentSession: string,
): boolean {
  if (!MUTATING_TOOLS.has(event.toolName)) return false;
  const path = (event.input as { path?: unknown }).path;
  if (typeof path !== "string") return false;
  const target = resolve(cwd, path);
  const goalRoot = resolve(goalRootPath(cwd));
  const artifactRoot = resolve(
    dirname(goalStatePath(cwd, currentSession)),
    "artifacts",
  );
  return (
    (target === goalRoot || target.startsWith(`${goalRoot}${sep}`)) &&
    !(target === artifactRoot || target.startsWith(`${artifactRoot}${sep}`))
  );
}

function canonicalExistingAncestor(target: string): string | undefined {
  let candidate = resolve(target);
  for (;;) {
    try {
      return realpathSync(candidate);
    } catch {
      // A dangling symlink is not a missing path: reject it instead of walking
      // past it and treating a lexical descendant as workspace-contained.
      try {
        if (lstatSync(candidate).isSymbolicLink()) return;
      } catch {
        // This component truly does not exist; keep walking to its parent.
      }
      const parent = dirname(candidate);
      if (parent === candidate) return;
      candidate = parent;
    }
  }
}

function canonicalDescendant(target: string, root: string): boolean {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(target);
  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(`${resolvedRoot}${sep}`)
  )
    return false;
  try {
    // Artifact directories may not exist until the first approved write. In
    // that case bind both paths to the root's nearest real ancestor; any
    // existing or dangling symlink on the target walk is still rejected.
    const canonicalRoot = realpathSync(resolvedRoot);
    const ancestor = canonicalExistingAncestor(resolvedTarget);
    return Boolean(
      ancestor &&
        (ancestor === canonicalRoot ||
          ancestor.startsWith(`${canonicalRoot}${sep}`)),
    );
  } catch {
    const rootAncestor = canonicalExistingAncestor(resolvedRoot);
    const targetAncestor = canonicalExistingAncestor(resolvedTarget);
    return Boolean(
      rootAncestor &&
        targetAncestor &&
        (targetAncestor === rootAncestor ||
          targetAncestor.startsWith(`${rootAncestor}${sep}`)),
    );
  }
}

function runtimeArtifactWrite(
  event: ToolCallEvent,
  cwd: string,
  currentSession: string,
): boolean {
  if (!MUTATING_TOOLS.has(event.toolName)) return false;
  const path = (event.input as { path?: unknown }).path;
  if (typeof path !== "string") return false;
  const target = resolve(cwd, path);
  const artifactRoot = resolve(
    dirname(goalStatePath(cwd, currentSession)),
    "artifacts",
  );
  const workspace = realpathSync(cwd);
  const canonicalRoot = canonicalExistingAncestor(artifactRoot);
  if (
    !canonicalRoot ||
    (canonicalRoot !== workspace &&
      !canonicalRoot.startsWith(`${workspace}${sep}`))
  )
    return false;
  return canonicalDescendant(target, artifactRoot);
}

function allowedPath(
  target: string,
  cwd: string,
  patterns: readonly string[],
): boolean {
  const resolved = resolve(cwd, target);
  const canonicalCwd = realpathSync(cwd);
  // Resolve the nearest existing ancestor, including every symlink component,
  // so new and dangling descendants cannot escape through a repository link.
  const candidate = relative(cwd, resolved).split(sep).join("/");
  if (candidate.startsWith("../") || candidate === "..") return false;
  // Examine every existing path component, not only a final target. This
  // catches nested/dangling links while allowing a completely new approved
  // descendant to be created.
  let probe = canonicalCwd;
  for (const segment of candidate.split("/").filter(Boolean)) {
    probe = join(probe, segment);
    try {
      const metadata = lstatSync(probe);
      if (!metadata.isSymbolicLink()) continue;
      const canonical = realpathSync(probe);
      if (
        canonical !== canonicalCwd &&
        !canonical.startsWith(`${canonicalCwd}${sep}`)
      )
        return false;
    } catch {
      // A dangling link throws from realpathSync and is not a safe scope.
      try {
        if (lstatSync(probe).isSymbolicLink()) return false;
      } catch {
        break;
      }
    }
  }
  return patterns.some((pattern) => {
    const normalized = pattern.replace(/^\.\//, "").split(sep).join("/");
    if (normalized === "**") return true;
    if (normalized.endsWith("/**"))
      return (
        candidate === normalized.slice(0, -3) ||
        candidate.startsWith(normalized.slice(0, -2))
      );
    return candidate === normalized;
  });
}

function mutationToolCall(event: ToolCallEvent): boolean {
  if (MUTATING_TOOLS.has(event.toolName)) return true;
  if (event.toolName !== "lsp_navigation") return false;
  const input = event.input as { operation?: unknown; apply?: unknown };
  return (
    input.operation === "rename" ||
    (input.operation === "executeCommand" && input.apply === true)
  );
}

async function sourceMutationScopeError(
  event: ToolCallEvent,
  ctx: ExtensionContext,
): Promise<string | undefined> {
  if (
    !mutationToolCall(event) ||
    runtimeArtifactWrite(event, ctx.cwd, sessionId(ctx))
  )
    return;
  const path = (event.input as { path?: unknown }).path;
  if (typeof path !== "string")
    return "Goal source mutation requires an explicit scoped path.";
  const target = resolve(ctx.cwd, path);
  const goalRoot = resolve(goalRootPath(ctx.cwd));
  if (
    (target === goalRoot || target.startsWith(`${goalRoot}${sep}`)) &&
    !runtimeArtifactWrite(event, ctx.cwd, sessionId(ctx))
  )
    return "Goal state/checklist control files are extension-owned and cannot be edited by tools.";
  const checklist = await readGoalChecklist(ctx.cwd, sessionId(ctx));
  const patterns = checklist.items.flatMap((item) => item.allowedPaths);
  if (!allowedPath(path, ctx.cwd, patterns))
    return `Goal plan does not own mutation path: ${path}.`;
  return;
}

async function validateSubagentPromptReceipt(
  event: ToolCallEvent,
  ctx: ExtensionContext,
): Promise<string | undefined> {
  if (event.toolName !== "subagent") return;
  const input = event.input as Record<string, unknown>;
  const action = typeof input.action === "string" ? input.action : undefined;
  if (action && !["resume", "steer"].includes(action)) return;
  const checklist = await readGoalChecklist(ctx.cwd, sessionId(ctx));
  const receiptTasks = checklist.items.filter(
    (task) => task.promptArtifact && task.promptDigest,
  );
  if (receiptTasks.length === 0) return;
  const serialized = JSON.stringify(input);
  for (const task of receiptTasks) {
    const promptArtifact = task.promptArtifact!;
    const promptDigest = task.promptDigest!;
    if (
      !serialized.includes(task.id) ||
      !serialized.includes(promptArtifact) ||
      !serialized.includes(promptDigest)
    )
      continue;
    const path = resolve(ctx.cwd, promptArtifact);
    if ((await artifactDigest(path)) === promptDigest) return;
  }
  return "Active /goal delegation requires a current taskId, prompt artifact path, and matching SHA-256 digest from the immutable checklist revision.";
}

async function goalToolCall(
  event: ToolCallEvent,
  ctx: ExtensionContext,
  pending: Map<string, Fingerprint>,
) {
  if (reservedGoalControlWrite(event, ctx.cwd, sessionId(ctx)))
    return {
      block: true,
      reason:
        "Goal state/checklist control files are extension-owned and cannot be edited by tools.",
    };
  let snapshot;
  try {
    snapshot = await readGoalSnapshot(ctx.cwd, sessionId(ctx));
  } catch {
    return;
  }
  if (!goalBelongsToSession(snapshot.fields, sessionId(ctx))) return;
  if (snapshot.status !== "active") {
    if (snapshot.status === "paused") {
      if (event.toolName === "bash" || mutationToolCall(event))
        return {
          block: true,
          reason:
            "Paused goals block Bash and source mutations; resume before changing workspace state.",
        };
      if (reservedGoalControlWrite(event, ctx.cwd, sessionId(ctx)))
        return {
          block: true,
          reason:
            "Paused goal state/checklist control files remain extension-owned.",
        };
    }
    return;
  }
  if (reservedGoalControlWrite(event, ctx.cwd, sessionId(ctx)))
    return {
      block: true,
      reason:
        "Goal state/checklist control files are extension-owned and cannot be edited by tools.",
    };
  if (event.toolName === "subagent") {
    const input = event.input as Record<string, unknown>;
    // Goal phase transitions depend on child output. Detached execution let the
    // parent settle and relaunch work before the first child finished.
    if (input.action === undefined) input.async = false;
    if (snapshot.phase === "execute") {
      const promptReceiptError = await validateSubagentPromptReceipt(event, ctx);
      if (promptReceiptError) return { block: true, reason: promptReceiptError };
    }
  }
  const command =
    event.toolName === "bash"
      ? (event.input as { command?: unknown }).command
      : undefined;
  if (snapshot.fields.plan_approved === "true") {
    const scopeError = await sourceMutationScopeError(event, ctx);
    if (scopeError) return { block: true, reason: scopeError };
    if (typeof command === "string") {
      const checklist = await readGoalChecklist(ctx.cwd, sessionId(ctx));
      const patterns = checklist.items.flatMap((item) => item.allowedPaths);
      const installArgv = singleArgv(command);
      const scopedInstall =
        installArgv?.[0] === "npm" &&
        installArgv[1] === "install" &&
        allowedPath("package.json", ctx.cwd, patterns) &&
        allowedPath("package-lock.json", ctx.cwd, patterns);
      // Bash has no path-level mutation contract. Keep execution fail-closed:
      // read-only inspection, declared build/test commands, and the one
      // explicitly scoped dependency install are the only active-goal cases.
      if (
        !inspectionCommand(command) &&
        !safeBuildCommand(command) &&
        !scopedInstall
      )
        return {
          block: true,
          reason:
            "Active /goal Bash is limited to inspection, declared build/test commands, or a plan-owned npm install; use scoped edit/write for mutations.",
        };
    }
  } else {
    if (
      mutationToolCall(event) &&
      !runtimeArtifactWrite(event, ctx.cwd, sessionId(ctx))
    )
      return {
        block: true,
        reason: "/goal blocks source mutation until plan_ready.",
      };
    if (
      typeof command === "string" &&
      !inspectionCommand(command) &&
      !safeBuildCommand(command)
    )
      return {
        block: true,
        reason: "/goal planning allows inspection/test Bash only.",
      };
  }
  // Allowed build/test/install commands may still rewrite generated source.
  // Fingerprint every non-inspection Bash call and invalidate only when bytes
  // actually changed; never trust a command label as proof of immutability.
  const mutationPossible =
    mutationToolCall(event) ||
    (typeof command === "string" && !inspectionCommand(command));
  if (mutationPossible)
    pending.set(event.toolCallId, {
      before: sourceFingerprint(ctx.cwd),
      mutationPossible,
    });
}

async function goalToolResult(
  event: { toolCallId: string; isError: boolean },
  ctx: ExtensionContext,
  pending: Map<string, Fingerprint>,
): Promise<void> {
  const tracked = pending.get(event.toolCallId);
  pending.delete(event.toolCallId);
  if (!tracked || !tracked.mutationPossible) return;
  const after = sourceFingerprint(ctx.cwd);
  if (after === tracked.before) return;
  try {
    const snapshot = await readGoalSnapshot(ctx.cwd, sessionId(ctx));
    if (
      snapshot.status !== "active" ||
      !goalBelongsToSession(snapshot.fields, sessionId(ctx))
    )
      return;
    const sourceRevision = Number(snapshot.fields.source_revision ?? "0") + 1;
    const phase = ["validate", "review", "double-check", "complete"].includes(
      snapshot.phase,
    )
      ? "execute"
      : snapshot.phase;
    await updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase,
        source_revision: sourceRevision,
        validated_revision: -1,
        reviewed_revision: -1,
        double_checked_revision: -1,
        double_check_started: false,
        last_gate: "source_changed",
        last_verdict: "not_yet",
        last_reason: `source changed; current task proof and downstream evidence are stale at revision ${sourceRevision}${phase === "execute" ? "; returning to execution proof, validation, and independent review" : ""}`,
      },
      sessionId(ctx),
    );
  } catch {
    // Goal state may have been cleared while the tool was running.
  }
}

export default function goalExtension(pi: ExtensionAPI): void {
  const queue: QueueState = { active: false };
  const pending = new Map<string, Fingerprint>();
  const workspaceBindings = new Map<string, string>();
  const workspaceBindingRequests = new Map<string, string>();
  const goalStartQueues = new Map<string, Promise<void>>();
  const unsubscribeNativeReceipts = pi.events.on(
    CONDUCTOR_NATIVE_RECEIPT_EVENT,
    recordLiveNativeReceipt,
  );

  const serializeGoalStart = <T>(
    currentSession: string,
    work: () => Promise<T>,
  ): Promise<T> => {
    const prior = goalStartQueues.get(currentSession) ?? Promise.resolve();
    const result = prior.then(work, work);
    goalStartQueues.set(
      currentSession,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  };

  const contextFor = <T extends ExtensionContext>(ctx: T): T => {
    const workspace = workspaceBindings.get(sessionId(ctx));
    return workspace
      ? contextAtWorkspace(ctx, workspace)
      : contextAtPreferredWorkspace(ctx);
  };

  pi.registerCommand("goal", {
    description:
      "Start, inspect, pause, resume, or clear the session-owned Pi goal loop",
    handler: (args, ctx) => runGoalCommand(pi, args, contextFor(ctx)),
  });
  pi.registerCommand("develop", {
    description:
      "Run one or many engineering tasks through the canonical bounded /goal loop; use /develop queued to promote dependency-ready tracked tasks",
    handler: (args, ctx) => runDevelopCommand(pi, args, contextFor(ctx)),
  });

  pi.registerTool({
    name: "goal_start",
    label: "Start Goal",
    description:
      "Create the canonical session-owned /goal from an agent turn. Accepts an explicit Git workspace so the current Pi session does not need to be rooted there.",
    promptSnippet:
      "Create one canonical goal when the user explicitly requests goal-owned execution",
    promptGuidelines: [
      "Pass a stable requestId. Repeating the same request is idempotent; a different request never replaces an active goal.",
      "Pass workspace when the Pi session cwd is outside the target Git repository.",
      "goal_start creates state only; use goal_gate for every later phase transition.",
    ],
    parameters: GoalStartInputSchema,
    async execute(_id, input: GoalStartInput, _signal, _onUpdate, ctx) {
      const currentSession = sessionId(ctx);
      if (!currentSession)
        throw new Error(
          "goal_start requires a stable Pi session identity.",
        );
      return serializeGoalStart(currentSession, async () => {
        const workspace = resolveGitWorkspace(ctx.cwd, input.workspace);
        const boundWorkspace = workspaceBindings.get(currentSession);
        if (boundWorkspace && boundWorkspace !== workspace) {
          try {
            const boundGoal = await readGoalSnapshot(
              boundWorkspace,
              currentSession,
            );
            if (
              !["achieved", "cleared", "impossible"].includes(boundGoal.status)
            )
              throw new Error(
                "This session already owns a nonterminal goal in another repository; finish or clear it before rebinding.",
              );
          } catch (error) {
            if (/nonterminal goal/.test(String(error))) throw error;
          }
        }
        const controller = activeControllerState(
          ctx.sessionManager.getEntries(),
        );
        if (controller)
          throw new Error(
            "A controlled engineering task is active. Finish or abort it before starting /goal.",
          );

        const { snapshot, created } = await createCanonicalGoal(
          workspace,
          input.directive,
          currentSession,
          { requestId: input.requestId },
        );
        pi.events.emit(GOAL_WORKSPACE_BOUND_EVENT, {
          version: 1,
          sessionId: currentSession,
          workspace,
          requestId: input.requestId,
        });
        if (
          workspaceBindings.get(currentSession) !== workspace ||
          workspaceBindingRequests.get(currentSession) !== input.requestId
        ) {
          workspaceBindings.set(currentSession, workspace);
          workspaceBindingRequests.set(currentSession, input.requestId);
          pi.appendEntry(GOAL_BINDING_ENTRY, {
            version: 1,
            sessionId: currentSession,
            workspace,
            requestId: input.requestId,
            createdAt: new Date().toISOString(),
          });
        }
        ctx.ui.setStatus(
          STATUS_KEY,
          `goal:${snapshot.phase} · r${snapshot.revision} · ${snapshot.status}`,
        );
        return {
          content: [
            {
              type: "text",
              text: `${created ? "CREATED" : "EXISTS"} · phase=${snapshot.phase} · revision=${snapshot.revision} · workspace=${workspace}`,
            },
          ],
          details: {
            created,
            status: snapshot.status,
            phase: snapshot.phase,
            revision: snapshot.revision,
            workspace,
            statePath: goalStatePath(workspace, currentSession),
          },
        };
      });
    },
  });

  pi.registerTool({
    name: "goal_gate",
    label: "Goal Gate",
    description:
      "Advance the canonical /goal phase machine with current artifacts and evidence. Prose cannot complete a goal.",
    promptSnippet:
      "Advance the active goal only after the current phase contract is proven",
    promptGuidelines: [
      "Use goal_gate for every active /goal phase transition; never claim completion from prose alone.",
      "For contract_ready, pass the complete Condition, Verification, Constraints, Boundaries, and Blocked stop values in the contract object so the extension can persist them atomically.",
      "Goal gate evidence must be current, content-addressed where required, independently reviewed, and tied to the current source revision.",
    ],
    parameters: GoalGateInputSchema,
    async execute(_id, input, _signal, _onUpdate, ctx) {
      const goalCtx = contextFor(ctx);
      const snapshot = await applyGoalGate(input, goalCtx);
      pi.events.emit(DEVELOPER_STATE_CHANGED_EVENT, {
        source: "goal",
        reason: input.action,
        sessionId: sessionId(goalCtx),
        workspace: goalCtx.cwd,
      });
      ctx.ui.setStatus(
        STATUS_KEY,
        `goal:${snapshot.phase} · r${snapshot.revision} · ${snapshot.status}`,
      );
      return {
        content: [
          {
            type: "text",
            text: `${snapshot.status.toUpperCase()} · phase=${snapshot.phase} · revision=${snapshot.revision} · sourceRevision=${snapshot.fields.source_revision ?? "0"}`,
          },
        ],
        details: {
          status: snapshot.status,
          phase: snapshot.phase,
          revision: snapshot.revision,
          sourceRevision: Number(snapshot.fields.source_revision ?? "0"),
        },
      };
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    const entries = ctx.sessionManager.getEntries();
    const currentSession = sessionId(ctx);
    try {
      const workspace = goalWorkspaceBinding(entries, currentSession);
      if (workspace) workspaceBindings.set(currentSession, workspace);
    } catch {
      ctx.ui.notify(
        "The bound /goal repository is unavailable or unauthenticated. Restore it or start a new goal with a valid workspace.",
        "warning",
      );
    }

    const alreadyReported = entries.some(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === "goal-expanded-input-diagnostic",
    );
    if (!alreadyReported && detectExpandedGoalDuplicate(entries)) {
      pi.appendEntry("goal-expanded-input-diagnostic", {
        detected: true,
        action:
          "Use /goal for the canonical runtime path; continuation remains leaf-idempotent.",
      });
      ctx.ui.notify(
        "Detected raw /skill:goal plus expanded input. No content was deleted; use /goal for the hook-enforced path.",
        "warning",
      );
    }
    const goalCtx = contextFor(ctx);
    try {
      const snapshot = await readGoalSnapshot(goalCtx.cwd, sessionId(goalCtx));
      if (!goalBelongsToSession(snapshot.fields, sessionId(goalCtx))) {
        ctx.ui.setStatus(STATUS_KEY, undefined);
        return;
      }
      if (snapshot.fields.creation_request_id)
        workspaceBindingRequests.set(
          currentSession,
          snapshot.fields.creation_request_id,
        );
      ctx.ui.setStatus(
        STATUS_KEY,
        `goal:${snapshot.phase} · r${snapshot.revision} · ${snapshot.status}`,
      );
    } catch {
      ctx.ui.setStatus(STATUS_KEY, undefined);
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const goalCtx = contextFor(ctx);
    try {
      let snapshot = await readGoalSnapshot(goalCtx.cwd, sessionId(goalCtx));
      if (
        snapshot.status !== "active" ||
        !goalBelongsToSession(snapshot.fields, sessionId(goalCtx))
      )
        return;
      const doubleCheckExpanded =
        snapshot.phase === "double-check" &&
        snapshot.fields.double_check_started !== "true" &&
        (event.prompt.includes('<skill name="double-check"') ||
          event.prompt.includes("# Double Check"));
      if (doubleCheckExpanded)
        snapshot = await updateGoalFields(
          goalCtx.cwd,
          snapshot.revision,
          {
            double_check_started: true,
            last_gate: "double_check_started",
            last_reason:
              "dedicated double-check skill expanded for the current source revision",
          },
          sessionId(goalCtx),
        );
      const inbox = await readGoalInbox(goalCtx.cwd, sessionId(goalCtx));
      const pending = inbox.items.filter((item) => item.status === "pending");
      const coordination = pending.length
        ? `\n\n[SYSTEM ADDITIVE WORK QUEUE]\nThe following user instructions are additive and must not replace or erase existing work:\n${pending.map((item) => `- ${item.id}: ${item.text}`).join("\n")}\nReconcile every directive into the immutable goal checklist. If it depends on current work, sequence it after prerequisites. If it is genuinely independent, keep one parent orchestrator and use parallel lanes with disjoint ownership. Never start a second completion-loop controller in this session. After creating checklist tasks, call goal_gate(action="accept_directive") with the directive ID, strategy, and task IDs.`
        : "";
      return {
        systemPrompt: `${event.systemPrompt}\n\n${goalContext(snapshot)}${coordination}`,
      };
    } catch {
      return;
    }
  });

  pi.on("input", async (event, ctx) => {
    try {
      await handleInteractiveInput(event, contextFor(ctx));
    } catch (error) {
      ctx.ui.notify(
        `/goal could not reconcile new input safely: ${String(error)}`,
        "error",
      );
    }
  });

  pi.on("tool_call", (event, ctx) =>
    goalToolCall(event, contextFor(ctx), pending),
  );
  pi.on("tool_result", (event, ctx) =>
    goalToolResult(event, contextFor(ctx), pending),
  );
  pi.on("agent_settled", (_event, ctx) =>
    continueActiveGoal(pi, queue, contextFor(ctx)),
  );
  pi.on("session_shutdown", () => {
    unsubscribeNativeReceipts();
    liveNativeRunStatus.clear();
  });
}
