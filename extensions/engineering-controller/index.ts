import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type InputEvent,
  type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { runGoalCommand } from "../goal/index.ts";
import { repositoryGoalOwner } from "../goal/state.ts";
import {
  additiveWorkInstruction,
  isExplicitStopInstruction,
} from "../shared/additive-work.ts";
import {
  activeGoalForSession,
  sessionIdentity,
  settledLeaf,
} from "../shared/continuation.ts";
import {
  contextAtPreferredWorkspace,
  readRuntimePreferences,
  updateRuntimePreferences,
} from "../shared/runtime-preferences.ts";

type Status =
  | "running"
  | "pass"
  | "blocked"
  | "failed_budget"
  | "requires_approval"
  | "failed";
type Mode =
  | "auto"
  | "direct"
  | "delegate"
  | "debug"
  | "team"
  | "swarm"
  | "goal"
  | "ui"
  | "audit";
type ApprovalMode = "read-only" | "plan-gated-auto";
type GateInput = Static<typeof GateInputSchema>;
type GateAction = GateInput["action"];
type EvidenceInput = Static<typeof EvidenceInputSchema>;

type Evidence = EvidenceInput & {
  kind: string;
  revision: number;
  timestamp: string;
};

type ControllerTask = {
  id: string;
  text: string;
  receivedAt: number;
  status: "pending" | "planned" | "proven";
};

type ControllerState = {
  version: 1;
  id: string;
  task: string;
  mode: Mode;
  approvalMode: ApprovalMode;
  status: Status;
  phase: string;
  cycle: number;
  maxCycles: number;
  expectedWriterLanes: number;
  startedAt: number;
  maxDurationMs: number;
  baselineSha?: string;
  sourceFingerprint?: string;
  planApproved: boolean;
  implementationComplete: boolean;
  laneAcceptancePassed: boolean;
  integrationComplete: boolean;
  aggregateValidationPassed: boolean;
  watchdogPassed: boolean;
  doubleCheckPassed: boolean;
  sourceRevision: number;
  validatedRevision: number;
  lastProgressRevision: number;
  lastProgressEvidenceCount: number;
  lastProgressPhase: string;
  stalledCycles: number;
  unresolvedCritical: number;
  evidence: Evidence[];
  queuedTasks: ControllerTask[];
  blocker?: string;
  approvalReason?: string;
  terminalSummary?: string;
  lastSettledLeaf?: string;
};

type GatePolicy = {
  implementation: boolean;
  laneAcceptance: boolean;
  integration: boolean;
  aggregateValidation: boolean;
  watchdog: boolean;
  doubleCheck: boolean;
};

type StartOptions = {
  forcedMode?: Mode;
  forcedApproval?: ApprovalMode;
};

const GateActionSchema = StringEnum([
  "plan_ready",
  "task_complete",
  "implementation_complete",
  "lane_acceptance_passed",
  "integration_complete",
  "aggregate_validation_passed",
  "watchdog_passed",
  "double_check_passed",
  "requires_approval",
  "blocked",
  "failed",
  "pass",
] as const);

const EvidenceInputSchema = Type.Object(
  {
    summary: Type.String({ minLength: 1 }),
    command: Type.Optional(Type.String()),
    exitCode: Type.Optional(Type.Integer()),
    artifact: Type.Optional(Type.String()),
    reviewer: Type.Optional(Type.String()),
    laneId: Type.Optional(Type.String({ minLength: 1 })),
    runId: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);

const GateInputSchema = Type.Object(
  {
    action: GateActionSchema,
    summary: Type.String({ minLength: 1 }),
    sourceChanged: Type.Optional(Type.Boolean()),
    unresolvedCritical: Type.Optional(Type.Integer({ minimum: 0 })),
    taskIds: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        maxItems: 100,
        uniqueItems: true,
      }),
    ),
    evidence: Type.Optional(Type.Array(EvidenceInputSchema, { maxItems: 50 })),
  },
  { additionalProperties: false },
);

const ENTRY_TYPE = "elite-engineering-controller-state";
const STATUS_KEY = "engineering-controller";
const MUTATING_TOOLS = new Set([
  "edit",
  "write",
  "apply_patch",
  "patch",
  "ast_grep_replace",
]);
const UNSCOPED_EXECUTION_TOOLS = new Set([
  "ctx_execute",
  "ctx_batch_execute",
  "ctx_execute_file",
  "ui_workflow_subagent",
]);

function mutationToolCall(event: ToolCallEvent): boolean {
  if (MUTATING_TOOLS.has(event.toolName)) return true;
  if (event.toolName !== "lsp_navigation") return false;
  const input = event.input as { operation?: unknown; apply?: unknown };
  return (
    input.operation === "rename" ||
    (input.operation === "executeCommand" && input.apply === true)
  );
}
const MUTATING_BASH =
  /(?:^|\s|[;&|])(?:rm|mv|cp|mkdir|touch|chmod|chown|install|rsync|tee|patch|sed\s+[^;&|]*\s-i|perl\s+[^;&|]*\s-pi|git\s+(?:add|apply|commit|merge|rebase|checkout|switch|reset|clean|cherry-pick|revert)|npm\s+(?:install|uninstall)|pnpm\s+(?:add|remove|install)|yarn\s+(?:add|remove|install)|bun\s+(?:add|remove|install)|cargo\s+(?:add|remove)|go\s+mod\s+(?:edit|tidy)|python\s+-m\s+pip\s+install)(?:\s|$)|(?:^|[^<])>{1,2}(?!>)/i;
const IRREVERSIBLE_BASH =
  /(?:git\s+push|gh\s+pr\s+(?:merge|create)|kubectl\s+(?:apply|delete)|terraform\s+apply|pulumi\s+up|vercel\s+(?:deploy|promote)|npm\s+publish|docker\s+push|aws\s+.*(?:delete|terminate|put|update|create)|gcloud\s+.*(?:delete|deploy|update|create)|az\s+.*(?:delete|deploy|update|create))/i;
const INSPECTION_COMMANDS = new Set([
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
  "git",
]);
const SAFE_GIT_SUBCOMMANDS = new Set([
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
const GIT_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
]);
const RUNTIME_PATH_PREFIXES = [".pi/goal/", ".pi/subagents/", ".pi/runs/"];

function defaultWriterLanes(mode: Mode): number {
  if (mode === "audit") return 0;
  if (mode === "swarm") return 2;
  return 1;
}

function gatePolicy(state: ControllerState): GatePolicy {
  const audit = state.mode === "audit" || state.approvalMode === "read-only";
  return {
    implementation: !audit,
    laneAcceptance: state.mode !== "direct",
    integration: state.mode === "swarm",
    aggregateValidation: !audit,
    watchdog: state.mode === "swarm" || state.mode === "goal",
    doubleCheck: true,
  };
}

function freshState(
  task: string,
  mode: Mode,
  approvalMode: ApprovalMode,
  maxCycles: number,
  expectedWriterLanes: number,
): ControllerState {
  const phase = approvalMode === "read-only" ? "acceptance" : "planning";
  return {
    version: 1,
    id: `eng-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`,
    task,
    mode,
    approvalMode,
    status: "running",
    phase,
    cycle: 0,
    maxCycles,
    expectedWriterLanes,
    startedAt: Date.now(),
    maxDurationMs: 4 * 60 * 60 * 1000,
    planApproved: approvalMode === "read-only",
    implementationComplete: approvalMode === "read-only",
    laneAcceptancePassed: false,
    integrationComplete: false,
    aggregateValidationPassed: false,
    watchdogPassed: false,
    doubleCheckPassed: false,
    sourceRevision: 0,
    validatedRevision: -1,
    lastProgressRevision: 0,
    lastProgressEvidenceCount: 0,
    lastProgressPhase: phase,
    stalledCycles: 0,
    unresolvedCritical: 0,
    evidence: [],
    queuedTasks: [],
  };
}

function requiredGateChecks(state: ControllerState): Array<[boolean, string]> {
  const policy = gatePolicy(state);
  return [
    [state.planApproved || state.approvalMode === "read-only", "approved plan"],
    [
      !policy.implementation || state.implementationComplete,
      "implementation complete",
    ],
    [
      !policy.laneAcceptance || state.laneAcceptancePassed,
      "fresh lane acceptance",
    ],
    [!policy.integration || state.integrationComplete, "integration complete"],
    [
      !policy.aggregateValidation || state.aggregateValidationPassed,
      "aggregate validation",
    ],
    [!policy.watchdog || state.watchdogPassed, "aggregate watchdog"],
    [!policy.doubleCheck || state.doubleCheckPassed, "double-check"],
    [
      !state.doubleCheckPassed ||
        state.validatedRevision === state.sourceRevision,
      "fresh evidence for current source revision",
    ],
    [
      state.unresolvedCritical === 0,
      `${state.unresolvedCritical} unresolved critical defect(s)`,
    ],
  ];
}

function missingGates(state: ControllerState): string[] {
  const missing: string[] = [];
  for (const [passed, label] of requiredGateChecks(state))
    if (!passed) missing.push(label);
  return missing;
}

function stageInstruction(state: ControllerState): string {
  const policy = gatePolicy(state);
  const first = missingGates(state)[0];
  switch (first) {
    case "approved plan":
      return 'Finish repository inspection and the typed task contract, then call engineering_gate(action="plan_ready"). Do not mutate source before approval.';
    case "implementation complete":
      return "Implement in the shared workspace by default. Use a worktree only for disjoint parallel writers, explicit user request, or recorded risk isolation. Then call implementation_complete with evidence.";
    case "fresh lane acceptance":
      return state.mode === "audit"
        ? "Complete fresh read-only review and the deduplicated defect manifest, then call lane_acceptance_passed with reviewer evidence."
        : "Run fresh acceptance for each writer scope, repair confirmed defects, then call lane_acceptance_passed with reviewer evidence.";
    case "integration complete":
      return "Serially integrate accepted disjoint writer lanes, resolve conflicts semantically, then call integration_complete.";
    case "aggregate validation":
    case "fresh evidence for current source revision":
      return "Run affected deterministic validation against the current revision and call aggregate_validation_passed with commands and exit codes.";
    case "aggregate watchdog":
      return "Commission a fresh adversarial aggregate review and call watchdog_passed with reviewer evidence after confirmed fixes.";
    case "double-check":
      return "Run the risk-scaled final double-check and call double_check_passed with current reviewer or successful command evidence.";
    default:
      if (state.unresolvedCritical > 0)
        return "Resolve or explicitly block on every critical defect before requesting PASS.";
      if (policy.doubleCheck)
        return 'Reconcile the requirement ledger against current evidence and call engineering_gate(action="pass").';
      return 'Call engineering_gate(action="pass") with the terminal evidence summary.';
  }
}

function controllerContext(state: ControllerState): string {
  const missing = missingGates(state);
  return [
    "ELITE ENGINEERING CONTROLLER IS ACTIVE.",
    `Controller task: ${state.task}`,
    `Mode: ${state.mode}; approval: ${state.approvalMode}; phase: ${state.phase}; cycle: ${state.cycle}/${state.maxCycles}.`,
    `Current source revision: ${state.sourceRevision}; validated revision: ${state.validatedRevision}.`,
    `Missing terminal gates: ${missing.length ? missing.join(", ") : "none"}.`,
    `Tracked work:\n- primary: ${state.task}${state.queuedTasks.length ? `\n${state.queuedTasks.map((task) => `- ${task.id} [${task.status}]: ${task.text}`).join("\n")}` : ""}`,
    "Additive-work rule: preserve every tracked instruction. Sequence dependent work after its prerequisites; use parallel lanes only for genuinely independent work under this one parent controller with disjoint ownership.",
    stageInstruction(state),
    "Hard rule: use engineering_gate for stage transitions and final PASS/BLOCKED/FAILED/REQUIRES_APPROVAL. Prose alone cannot complete a controlled task.",
  ].join("\n");
}

function parseStartArgs(raw: string, forcedMode?: Mode) {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  let mode: Mode = forcedMode ?? "auto";
  let approvalMode: ApprovalMode = "plan-gated-auto";
  let maxCycles = 24;
  let writerLanes: number | undefined;
  const taskParts: string[] = [];
  const errors: string[] = [];

  for (const token of tokens) {
    if (!forcedMode && token.startsWith("--mode=")) {
      const value = token.slice(7) as Mode;
      if (
        [
          "auto",
          "direct",
          "delegate",
          "debug",
          "team",
          "swarm",
          "goal",
          "ui",
          "audit",
        ].includes(value)
      )
        mode = value;
      else errors.push(`Unsupported mode: ${token.slice(7)}`);
    } else if (token.startsWith("--approval=")) {
      const value = token.slice(11) as ApprovalMode;
      if (["read-only", "plan-gated-auto"].includes(value))
        approvalMode = value;
      else errors.push(`Unsupported approval mode: ${token.slice(11)}`);
    } else if (token.startsWith("--max-cycles=")) {
      const value = Number(token.slice(13));
      if (Number.isInteger(value) && value >= 1 && value <= 100)
        maxCycles = value;
      else errors.push("--max-cycles must be an integer from 1 to 100");
    } else if (token.startsWith("--writer-lanes=")) {
      const value = Number(token.slice(15));
      if (Number.isInteger(value) && value >= 0 && value <= 4)
        writerLanes = value;
      else errors.push("--writer-lanes must be an integer from 0 to 4");
    } else if (token.startsWith("--")) {
      errors.push(`Unknown option: ${token}`);
    } else {
      taskParts.push(token);
    }
  }
  const resolvedWriterLanes = writerLanes ?? defaultWriterLanes(mode);
  if (mode === "swarm" && resolvedWriterLanes < 2)
    errors.push("swarm mode requires --writer-lanes=2..4");
  else if (mode === "audit" && resolvedWriterLanes !== 0)
    errors.push("audit mode requires --writer-lanes=0");
  else if (!["swarm", "audit"].includes(mode) && resolvedWriterLanes !== 1)
    errors.push(`${mode} mode requires --writer-lanes=1`);
  return {
    mode,
    approvalMode,
    maxCycles,
    writerLanes: resolvedWriterLanes,
    task: taskParts.join(" ").trim(),
    errors,
  };
}

function shellSegments(command: string): string[] {
  return command
    .split(/&&|\|\||[;|]/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function gitSubcommand(tokens: string[]): string | undefined {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    if (GIT_OPTIONS_WITH_VALUE.has(token)) {
      index += 1;
      continue;
    }
    if (token.startsWith("-")) continue;
    return token;
  }
  return undefined;
}

function safeGitInspection(tokens: string[]): boolean {
  const subcommand = gitSubcommand(tokens);
  if (!subcommand || !SAFE_GIT_SUBCOMMANDS.has(subcommand)) return false;
  const index = tokens.indexOf(subcommand);
  const prefix = tokens.slice(1, index);
  for (let cursor = 0; cursor < prefix.length; cursor += 1) {
    if (prefix[cursor] !== "-C" || !prefix[cursor + 1]) return false;
    cursor += 1;
  }
  const args = tokens.slice(index + 1);
  // branch/tag/remote are read-only only for explicitly listing/querying forms.
  // Subcommand presence alone previously let `git tag -d` bypass audit mode.
  if (subcommand === "branch")
    return (
      args.length === 0 ||
      args.every((arg) =>
        [
          "-a",
          "--all",
          "-r",
          "--remotes",
          "-l",
          "--list",
          "--show-current",
          "--no-color",
        ].includes(arg),
      )
    );
  if (subcommand === "tag")
    return (
      args.length === 0 ||
      args.every((arg) => ["-l", "--list", "--no-column"].includes(arg))
    );
  if (subcommand === "remote")
    return (
      args.length === 0 ||
      (args.length === 1 && ["-v", "--verbose"].includes(args[0] ?? "")) ||
      (["get-url", "show"].includes(args[0] ?? "") &&
        args.slice(1).every((arg) => !arg.startsWith("-")))
    );
  // These commands may be read-only, but never when they write a patch/log
  // to a caller-chosen file. Newlines/composition are rejected by the caller.
  if (
    args.some(
      (arg) =>
        arg === "--output" ||
        arg.startsWith("--output=") ||
        arg === "-o" ||
        arg === "--ext-diff" ||
        arg === "--textconv",
    )
  )
    return false;
  return true;
}

function isInspectionCommand(command: string): boolean {
  // Inspection is a single direct argv command, never shell source. Reject
  // composition and wrappers rather than attempting to recognize dangerous
  // interpreter payloads inside an otherwise safe-looking prefix.
  if (
    !command.trim() ||
    MUTATING_BASH.test(command) ||
    IRREVERSIBLE_BASH.test(command) ||
    /[\r\n;|&`<>$()\\]/.test(command)
  )
    return false;
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  const executable = tokens[0]?.replace(/^['"]|['"]$/g, "");
  if (!executable || !INSPECTION_COMMANDS.has(executable)) return false;
  if (
    executable === "find" &&
    tokens.some((token) =>
      /^-(?:delete|exec(?:dir)?|ok(?:dir)?|print(?:f|0)?|fprint(?:f)?|ls|fls)$/i.test(
        token,
      ),
    )
  )
    return false;
  return executable !== "git" || safeGitInspection(tokens);
}

function nativeAcceptedHandoffPatch(
  item: EvidenceInput,
  cwd: string,
): string | undefined {
  if (!item.artifact || !item.runId || !isAbsolute(item.artifact)) return;
  try {
    const artifact = realpathSync(item.artifact);
    const handoffSegment = `${sep}subagent-artifacts${sep}handoffs${sep}`;
    if (!artifact.includes(handoffSegment)) return;
    const document = JSON.parse(readFileSync(artifact, "utf8")) as {
      version?: unknown;
      runId?: unknown;
      mode?: unknown;
      source?: unknown;
      cwd?: unknown;
      groups?: unknown;
      cleanup?: { state?: unknown };
    };
    if (
      document.version !== 1 ||
      document.runId !== item.runId ||
      !["single", "parallel", "workflow"].includes(String(document.mode)) ||
      !["foreground", "background"].includes(String(document.source)) ||
      typeof document.cwd !== "string" ||
      resolve(document.cwd) !== resolve(cwd) ||
      document.cleanup?.state !== "complete" ||
      !Array.isArray(document.groups)
    )
      return;
    for (const group of document.groups) {
      if (!group || typeof group !== "object") continue;
      const candidate = group as {
        baseCommit?: unknown;
        repoRoot?: unknown;
        children?: unknown;
      };
      if (
        typeof candidate.baseCommit !== "string" ||
        !/^[0-9a-f]{40}$/i.test(candidate.baseCommit) ||
        typeof candidate.repoRoot !== "string" ||
        resolve(candidate.repoRoot) !== resolve(cwd) ||
        !Array.isArray(candidate.children)
      )
        continue;
      for (const child of candidate.children) {
        if (!child || typeof child !== "object") continue;
        const record = child as {
          status?: unknown;
          agent?: unknown;
          sessionPath?: unknown;
          patch?: {
            changed?: unknown;
            path?: unknown;
            branch?: unknown;
            filesChanged?: unknown;
          };
        };
        if (
          record.status !== "completed" ||
          typeof record.agent !== "string" ||
          typeof record.sessionPath !== "string" ||
          record.patch?.changed !== true ||
          typeof record.patch.path !== "string" ||
          !isAbsolute(record.patch.path) ||
          !existsSync(record.patch.path) ||
          typeof record.patch.branch !== "string" ||
          !Number.isInteger(record.patch.filesChanged) ||
          Number(record.patch.filesChanged) < 1
        )
          continue;
        return realpathSync(record.patch.path);
      }
    }
  } catch {
    return;
  }
}

function hasUserDirtyState(cwd: string): boolean {
  try {
    const status = execFileSync(
      "git",
      ["status", "--porcelain", "--untracked-files=all"],
      { cwd, encoding: "utf8" },
    );
    return status.split(/\r?\n/).some((line) => {
      if (!line) return false;
      const changedPath = line.slice(3).split(" -> ").at(-1) ?? "";
      return !RUNTIME_PATH_PREFIXES.some((prefix) =>
        changedPath.startsWith(prefix),
      );
    });
  } catch {
    return false;
  }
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

export function sourceFingerprint(cwd: string): string | undefined {
  try {
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
    }).trim();
    const hash = createHash("sha256");
    hash.update(execFileSync("git", ["rev-parse", "HEAD"], { cwd: root }));
    hash.update(
      execFileSync("git", ["diff", "--binary", "HEAD", "--"], { cwd: root }),
    );
    const untracked = execFileSync(
      "git",
      ["ls-files", "--others", "--exclude-standard", "-z"],
      { cwd: root, encoding: "utf8" },
    )
      .split("\0")
      .filter(Boolean)
      .filter(
        (relative) =>
          !RUNTIME_PATH_PREFIXES.some((prefix) => relative.startsWith(prefix)),
      )
      .sort((left, right) => left.localeCompare(right));
    for (const relative of untracked) {
      const file = join(root, relative);
      const metadata = statSync(file);
      hash.update(relative);
      hash.update(`${metadata.mode}:${metadata.size}`);
      if (metadata.isFile()) hashFileInto(hash, file);
    }
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

function isFinal(state: ControllerState): boolean {
  return ["pass", "failed_budget", "failed"].includes(state.status);
}

function isControllerState(value: unknown): value is ControllerState {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<ControllerState>;
  return (
    candidate.version === 1 &&
    typeof candidate.task === "string" &&
    typeof candidate.mode === "string" &&
    typeof candidate.status === "string" &&
    Array.isArray(candidate.evidence)
  );
}

class ControllerRuntime {
  private state?: ControllerState;
  private readonly pendingFingerprints = new Map<
    string,
    { before?: string; conservativeMutation: boolean }
  >();
  private readonly pi: ExtensionAPI;
  private autoApproval = false;

  constructor(pi: ExtensionAPI) {
    this.pi = pi;
  }

  async start(
    raw: string,
    ctx: ExtensionCommandContext,
    options: StartOptions = {},
  ): Promise<void> {
    const parsed = parseStartArgs(raw, options.forcedMode);
    if (parsed.errors.length) {
      ctx.ui.notify(parsed.errors.join("; "), "error");
      return;
    }
    if (!parsed.task) {
      ctx.ui.notify(
        "Usage: /engineer [--mode=...] [--approval=read-only|plan-gated-auto] [--max-cycles=1..100] [--writer-lanes=0..4] <task>",
        "warning",
      );
      return;
    }
    if (parsed.mode === "goal") {
      try {
        execFileSync("git", ["rev-parse", "--show-toplevel"], {
          cwd: ctx.cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        });
      } catch {
        ctx.ui.notify(
          "Engineering goal mode requires a Git repository as the current Pi workspace. Open the repository in Pi, then run /engineer-goal again.",
          "error",
        );
        return;
      }
      await runGoalCommand(this.pi, parsed.task, ctx);
      return;
    }
    const currentSession = sessionIdentity(ctx);
    if (activeGoalForSession(ctx.cwd, currentSession)) {
      ctx.ui.notify(
        "An active /goal owns the completion loop. Pause, clear, or finish it before starting a separate engineering controller task.",
        "warning",
      );
      return;
    }
    const repositoryOwner = await repositoryGoalOwner(ctx.cwd);
    if (repositoryOwner && repositoryOwner.session !== currentSession) {
      ctx.ui.notify(
        "Another Pi session's active /goal owns this repository. Pause or finish it before starting a controller here.",
        "warning",
      );
      return;
    }
    if (this.state && !isFinal(this.state)) {
      ctx.ui.notify(
        "An engineering task is active or awaiting resolution. Use status, resume, or abort first.",
        "warning",
      );
      return;
    }

    let selectedMode = parsed.mode;
    let selectedWriterLanes = parsed.writerLanes;
    if (selectedMode === "swarm" && hasUserDirtyState(ctx.cwd)) {
      selectedMode = "team";
      selectedWriterLanes = 1;
      ctx.ui.notify(
        "Dirty checkout prevents safe managed parallel-writer worktrees. Downgraded to one serial shared-workspace writer; read-only advisers may remain parallel.",
        "warning",
      );
    }

    this.pendingFingerprints.clear();
    this.state = freshState(
      parsed.task,
      selectedMode,
      options.forcedApproval ?? parsed.approvalMode,
      parsed.maxCycles,
      selectedWriterLanes,
    );
    try {
      this.state.baselineSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: ctx.cwd,
        encoding: "utf8",
      }).trim();
    } catch {
      this.state.baselineSha = undefined;
    }
    this.state.sourceFingerprint = sourceFingerprint(ctx.cwd);
    this.persist();
    this.refreshUi(ctx);
    this.pi.setSessionName(`Engineer: ${parsed.task.slice(0, 64)}`);
    const kickoff = `Execute this controlled engineering task through the elite-engineering-harness:\n\n${parsed.task}\n\n${controllerContext(this.state)}`;
    this.pi.sendUserMessage(
      kickoff,
      ctx.isIdle()
        ? { expandPromptTemplates: true }
        : { deliverAs: "followUp", expandPromptTemplates: true },
    );
  }

  showStatus(ctx: ExtensionCommandContext): void {
    if (!this.state) {
      ctx.ui.notify("No engineering controller state in this session.", "info");
      return;
    }
    const missing = missingGates(this.state);
    ctx.ui.notify(
      `${this.state.status.toUpperCase()} · ${this.state.phase} · cycle ${this.state.cycle}/${this.state.maxCycles} · missing: ${missing.join(", ") || "none"}`,
      this.state.status === "pass" ? "info" : "warning",
    );
  }

  async abort(reason: string, ctx: ExtensionCommandContext): Promise<void> {
    if (!this.state || isFinal(this.state)) {
      ctx.ui.notify("No active engineering task to abort.", "info");
      return;
    }
    const approved =
      !ctx.hasUI ||
      (await ctx.ui.confirm(
        "Abort controlled task?",
        "This ends continuation without declaring PASS.",
      ));
    if (!approved) return;
    this.state.status = "failed";
    this.state.phase = "aborted";
    this.state.terminalSummary =
      reason.trim() || "Aborted explicitly by the operator.";
    this.persist();
    this.refreshUi(ctx);
  }

  approvePlan(ctx: ExtensionCommandContext): void {
    if (
      !this.state ||
      this.state.status !== "requires_approval" ||
      this.state.approvalReason !== "plan"
    ) {
      ctx.ui.notify("No plan approval is currently pending.", "info");
      return;
    }
    this.state.planApproved = true;
    this.state.status = "running";
    this.state.phase = gatePolicy(this.state).implementation
      ? "implementation"
      : "acceptance";
    this.state.approvalReason = undefined;
    this.persist();
    this.refreshUi(ctx);
    this.queueControllerTurn();
  }

  resume(resolution: string, ctx: ExtensionCommandContext): void {
    if (
      !this.state ||
      !["requires_approval", "blocked"].includes(this.state.status)
    ) {
      ctx.ui.notify("No resumable blocked/approval state.", "info");
      return;
    }
    if (this.state.approvalReason === "plan") {
      ctx.ui.notify(
        "Plan approval is pending. Use /engineering-approve-plan.",
        "warning",
      );
      return;
    }
    if (!resolution.trim()) {
      ctx.ui.notify(
        "Usage: /engineering-resume <resolution evidence>",
        "warning",
      );
      return;
    }
    this.state.status = "running";
    this.state.phase = "resumed";
    this.state.blocker = undefined;
    this.state.approvalReason = undefined;
    this.state.evidence.push(
      this.evidence("resume", { summary: resolution.trim() }),
    );
    this.persist();
    this.refreshUi(ctx);
    this.queueControllerTurn();
  }

  restore(
    entries: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>,
    ctx: ExtensionContext,
  ): void {
    this.autoApproval = readRuntimePreferences().approvalMode === "auto";
    this.state = undefined;
    this.pendingFingerprints.clear();
    for (const entry of entries) {
      if (
        entry.type === "custom" &&
        entry.customType === ENTRY_TYPE &&
        isControllerState(entry.data)
      )
        this.state = entry.data;
    }
    if (this.state) {
      this.state.expectedWriterLanes ??= defaultWriterLanes(this.state.mode);
      this.state.queuedTasks ??= [];
      this.state.lastProgressEvidenceCount ??= this.state.evidence.length;
      this.state.lastProgressPhase ??= this.state.phase;
      this.state.sourceFingerprint ??= sourceFingerprint(ctx.cwd);
    }
    this.refreshUi(ctx);
  }

  beforeAgentStart(systemPrompt: string): string | undefined {
    const additions: string[] = [];
    if (this.state?.status === "running")
      additions.push(controllerContext(this.state));
    if (this.autoApproval)
      additions.push(
        "[SYSTEM PLAN AUTO-APPROVAL]\nPlan auto-approval is ON. Plans may proceed without a confirmation pause. Tool, audit/read-only, Git, external-effect, and destructive-operation safety boundaries are unchanged.",
      );
    return additions.length
      ? `${systemPrompt}\n\n${additions.join("\n\n")}`
      : undefined;
  }

  setApprovalMode(
    raw: string,
    ctx: ExtensionCommandContext | ExtensionContext,
  ): void {
    const action = raw.trim().toLowerCase();
    if (action && !["on", "off", "status"].includes(action)) {
      ctx.ui.notify("Usage: /approval-mode on|off|status", "warning");
      return;
    }
    if (action !== "status" && action) {
      this.autoApproval = action === "on";
      updateRuntimePreferences({
        approvalMode: this.autoApproval ? "auto" : "manual",
      });
    }
    this.refreshUi(ctx);
    ctx.ui.notify(
      `Plan auto-approval is ${this.autoApproval ? "AUTO" : "MANUAL"}.`,
      "info",
    );
  }

  toggleApprovalMode(ctx: ExtensionContext): void {
    this.autoApproval = !this.autoApproval;
    updateRuntimePreferences({
      approvalMode: this.autoApproval ? "auto" : "manual",
    });
    this.refreshUi(ctx);
    ctx.ui.notify(
      `Plan auto-approval switched to ${this.autoApproval ? "AUTO" : "MANUAL"}.`,
      "info",
    );
  }

  onInput(event: InputEvent, ctx: ExtensionContext): void {
    if (
      !this.state ||
      !new Set<Status>(["running", "requires_approval"]).has(
        this.state.status,
      ) ||
      !additiveWorkInstruction(
        event.source,
        event.text,
        event.text.trimStart().startsWith("/"),
      )
    )
      return;

    if (isExplicitStopInstruction(event.text)) {
      this.state.status = "blocked";
      this.state.phase = "operator-stopped";
      this.state.blocker = "Stopped by explicit user instruction.";
      this.state.terminalSummary = "Controlled task stopped by the operator.";
      this.persist();
      this.refreshUi(ctx);
      ctx.ui.notify(
        "Engineering controller stopped by explicit user instruction.",
        "info",
      );
      return;
    }

    const text = event.text.trim();
    if (!this.state.queuedTasks.some((task) => task.text === text))
      this.state.queuedTasks.push({
        id: `task-${crypto.randomUUID().slice(0, 8)}`,
        text,
        receivedAt: Date.now(),
        status: "pending",
      });
    this.state.status = "running";
    this.state.blocker = undefined;
    this.state.approvalReason = undefined;
    if (this.state.approvalMode !== "read-only") {
      this.state.phase = "planning";
      this.state.planApproved = false;
      this.state.implementationComplete = false;
      this.state.laneAcceptancePassed = false;
      this.state.integrationComplete = false;
      this.state.aggregateValidationPassed = false;
      this.state.watchdogPassed = false;
      this.state.doubleCheckPassed = false;
      this.state.validatedRevision = -1;
    }
    this.state.lastProgressPhase = this.state.phase;
    this.state.lastProgressRevision = this.state.sourceRevision;
    this.state.lastProgressEvidenceCount = this.state.evidence.length;
    this.state.stalledCycles = 0;
    this.pendingFingerprints.clear();
    this.persist();
    this.refreshUi(ctx);
    ctx.ui.notify(
      "Added the new instruction to the active engineering task list. Existing work remains tracked; the plan must reconcile both.",
      "info",
    );
  }

  onToolCall(event: ToolCallEvent, ctx: ExtensionContext) {
    if (!this.state || this.state.status !== "running") return;
    if (event.toolName === "subagent") {
      const input = event.input as Record<string, unknown>;
      if (input.action === undefined) input.async = false;
    }
    const command =
      event.toolName === "bash"
        ? (event.input as { command?: string }).command
        : undefined;
    const mutatingTool = mutationToolCall(event);
    const blockReason = this.toolBlockReason(event, command);
    if (blockReason) return { block: true, reason: blockReason };
    if (!mutatingTool && command === undefined) return;

    this.pendingFingerprints.set(event.toolCallId, {
      before: sourceFingerprint(ctx.cwd),
      conservativeMutation:
        mutatingTool || Boolean(command && MUTATING_BASH.test(command)),
    });
  }

  onToolResult(
    event: { toolCallId: string; toolName: string; isError: boolean },
    ctx: ExtensionContext,
  ): void {
    const pending = this.pendingFingerprints.get(event.toolCallId);
    if (!pending) return;
    this.pendingFingerprints.delete(event.toolCallId);
    if (!this.state || this.state.status !== "running") return;

    const after = sourceFingerprint(ctx.cwd);
    const changed =
      pending.before !== undefined &&
      after !== undefined &&
      pending.before !== after;
    const conservative =
      pending.before === undefined &&
      pending.conservativeMutation &&
      (!event.isError || event.toolName === "bash");
    if (after !== undefined) this.state.sourceFingerprint = after;
    if (!changed && !conservative) return;
    this.invalidateSource(
      `Observed repository source change via ${event.toolName}.`,
    );
    this.persist();
  }

  onSettled(ctx: ExtensionContext): void {
    if (!this.state || this.state.status !== "running") return;
    const leaf = settledLeaf(ctx);
    if (this.state.lastSettledLeaf === leaf) return;
    this.state.lastSettledLeaf = leaf;
    this.state.cycle += 1;
    const progress =
      this.state.sourceRevision > this.state.lastProgressRevision ||
      this.state.evidence.length > this.state.lastProgressEvidenceCount ||
      this.state.phase !== this.state.lastProgressPhase;
    if (progress) {
      this.state.lastProgressRevision = this.state.sourceRevision;
      this.state.lastProgressEvidenceCount = this.state.evidence.length;
      this.state.lastProgressPhase = this.state.phase;
      this.state.stalledCycles = 0;
    } else {
      this.state.stalledCycles += 1;
    }

    const elapsed = Date.now() - this.state.startedAt;
    if (
      this.state.cycle >= this.state.maxCycles ||
      elapsed >= this.state.maxDurationMs ||
      this.state.stalledCycles >= 1
    ) {
      this.state.status = "failed_budget";
      this.state.phase = "budget-exhausted";
      this.state.terminalSummary =
        this.state.stalledCycles >= 1
          ? "Stopped after one settled cycle without measurable progress."
          : "Cycle/time budget exhausted before PASS.";
      this.persist();
      this.refreshUi(ctx);
      return;
    }

    this.persist();
    this.refreshUi(ctx);
    if (activeGoalForSession(ctx.cwd, sessionIdentity(ctx))) return;
    try {
      this.queueControllerTurn();
    } catch (error) {
      this.state.status = "blocked";
      this.state.phase = "continuation-failed";
      this.state.blocker = `Pi could not queue the next controlled turn: ${String(error)}`;
      this.persist();
      this.refreshUi(ctx);
    }
  }

  async applyGate(
    input: GateInput,
    ctx: ExtensionContext,
  ): Promise<ControllerState> {
    if (!this.state || this.state.status !== "running")
      throw new Error("No running controlled task. Start or resume one first.");
    if (input.unresolvedCritical !== undefined)
      this.state.unresolvedCritical = input.unresolvedCritical;

    const actions = {
      plan_ready: () => this.planReady(input, ctx),
      task_complete: () => this.taskComplete(input, ctx),
      implementation_complete: () => this.implementationComplete(input, ctx),
      lane_acceptance_passed: () => this.laneAcceptance(input, ctx),
      integration_complete: () => this.integrationComplete(input, ctx),
      aggregate_validation_passed: () => this.aggregateValidation(input, ctx),
      watchdog_passed: () => this.watchdogPassed(input, ctx),
      double_check_passed: () => this.doubleCheckPassed(input, ctx),
      requires_approval: () => this.requiresApproval(input),
      blocked: () => this.block(input),
      failed: () => this.fail(input),
      pass: () => this.pass(input, ctx),
    } satisfies Record<GateAction, () => void | Promise<void>>;
    await actions[input.action]();
    return this.state;
  }

  persistAndRefresh(ctx: ExtensionContext): void {
    this.persist();
    this.refreshUi(ctx);
  }

  private toolBlockReason(
    event: ToolCallEvent,
    command: string | undefined,
  ): string | undefined {
    if (!this.state) return "No active controller state.";
    if (UNSCOPED_EXECUTION_TOOLS.has(event.toolName))
      return "Controlled tasks block unscoped execution tools; use bounded built-in read/edit/write/bash operations.";
    if (command && IRREVERSIBLE_BASH.test(command)) {
      return "Controlled tasks block irreversible/external commands. Obtain explicit authority outside the automatic loop.";
    }
    const sourceTool = mutationToolCall(event) || command !== undefined;
    const mutationLocked =
      !this.state.planApproved || this.state.approvalMode === "read-only";
    if (
      !sourceTool ||
      !mutationLocked ||
      (command && isInspectionCommand(command))
    )
      return undefined;
    return this.state.approvalMode === "read-only"
      ? "Read-only mode permits only recognized Bash inspection commands."
      : "The plan is not approved; Bash is limited to recognized inspection commands.";
  }

  private async planReady(
    input: GateInput,
    ctx: ExtensionContext,
  ): Promise<void> {
    if (!this.state) return;
    this.recordEvidence("plan", input);
    this.state.phase = "plan-approval";
    let approved = this.state.approvalMode === "read-only" || this.autoApproval;
    if (!approved && ctx.hasUI)
      approved = await ctx.ui.confirm(
        "Approve engineering plan?",
        input.summary,
      );
    if (approved) {
      this.state.planApproved = true;
      this.state.queuedTasks = this.state.queuedTasks.map((task) =>
        task.status === "pending" ? { ...task, status: "planned" } : task,
      );
      this.state.phase = gatePolicy(this.state).implementation
        ? "implementation"
        : "acceptance";
      return;
    }
    this.state.status = "requires_approval";
    this.state.approvalReason = "plan";
  }

  private taskComplete(input: GateInput, ctx: ExtensionContext): void {
    if (!this.state) return;
    if (!input.taskIds?.length)
      throw new Error("task_complete requires additive task IDs.");
    if (!input.evidence?.length)
      throw new Error("task_complete requires concrete completion evidence.");
    this.refreshSourceRevision(
      ctx.cwd,
      "Additive task completion observed a repository source change.",
      Boolean(input.sourceChanged),
    );
    const requested = new Set(input.taskIds);
    for (const id of requested) {
      const task = this.state.queuedTasks.find((item) => item.id === id);
      if (!task) throw new Error(`Unknown additive task: ${id}.`);
      if (task.status === "pending")
        throw new Error(
          `Additive task ${id} must be included in an approved plan.`,
        );
    }
    this.state.queuedTasks = this.state.queuedTasks.map((task) =>
      requested.has(task.id) ? { ...task, status: "proven" } : task,
    );
    this.recordEvidence("task-complete", input);
  }

  private implementationComplete(
    input: GateInput,
    ctx: ExtensionContext,
  ): void {
    if (!this.state) return;
    const policy = gatePolicy(this.state);
    if (!policy.implementation)
      throw new Error("Implementation is not required for this mode.");
    if (!this.state.planApproved)
      throw new Error("Implementation cannot complete before plan approval.");
    this.refreshSourceRevision(
      ctx.cwd,
      "Implementation changed repository source.",
      input.sourceChanged === true,
    );
    this.state.implementationComplete = true;
    this.state.phase = policy.laneAcceptance
      ? "acceptance"
      : "aggregate-validation";
    this.recordEvidence("implementation", input);
  }

  private laneAcceptance(input: GateInput, ctx: ExtensionContext): void {
    if (!this.state) return;
    this.refreshSourceRevision(
      ctx.cwd,
      "Acceptance observed a repository source change.",
      false,
    );
    const policy = gatePolicy(this.state);
    if (!policy.laneAcceptance)
      throw new Error("Lane acceptance is not required for this mode.");
    if (policy.implementation && !this.state.implementationComplete)
      throw new Error("Acceptance requires completed implementation.");
    if (!input.evidence?.some((item) => item.reviewer?.trim()))
      throw new Error("Acceptance requires reviewer identity.");
    if (this.state.expectedWriterLanes > 1) {
      const acceptedLanes = new Set<string>();
      const reviewers = new Set<string>();
      const artifacts = new Set<string>();
      const runIds = new Set<string>();
      const patches = new Set<string>();
      for (const item of input.evidence) {
        const patch = nativeAcceptedHandoffPatch(item, ctx.cwd);
        if (
          !item.reviewer?.trim() ||
          !item.laneId?.trim() ||
          !item.artifact?.trim() ||
          !item.runId?.trim() ||
          !patch
        )
          continue;
        acceptedLanes.add(item.laneId.trim());
        reviewers.add(item.reviewer.trim());
        artifacts.add(realpathSync(item.artifact));
        runIds.add(item.runId.trim());
        patches.add(patch);
      }
      if (
        acceptedLanes.size < this.state.expectedWriterLanes ||
        reviewers.size < this.state.expectedWriterLanes ||
        artifacts.size < this.state.expectedWriterLanes ||
        runIds.size < this.state.expectedWriterLanes ||
        patches.size < this.state.expectedWriterLanes
      )
        throw new Error(
          `Acceptance requires distinct lane IDs, independent reviewers, and validated native run/handoff artifacts for ${this.state.expectedWriterLanes} writer lanes.`,
        );
    }
    this.recordEvidence("lane_acceptance", input);
    this.state.laneAcceptancePassed = true;
    if (policy.integration) this.state.phase = "integration";
    else
      this.state.phase = policy.aggregateValidation
        ? "aggregate-validation"
        : "double-check";
  }

  private integrationComplete(input: GateInput, ctx: ExtensionContext): void {
    if (!this.state) return;
    this.refreshSourceRevision(
      ctx.cwd,
      "Integration changed repository source.",
      input.sourceChanged === true,
    );
    const policy = gatePolicy(this.state);
    if (!policy.integration)
      throw new Error("Integration is reserved for multi-writer modes.");
    if (!this.state.laneAcceptancePassed)
      throw new Error("Integration requires accepted writer lanes.");
    this.state.integrationComplete = true;
    this.state.phase = "aggregate-validation";
    this.recordEvidence("integration", input);
  }

  private aggregateValidation(input: GateInput, ctx: ExtensionContext): void {
    if (!this.state) return;
    this.refreshSourceRevision(
      ctx.cwd,
      "Validation observed a repository source change.",
      false,
    );
    const policy = gatePolicy(this.state);
    if (!policy.aggregateValidation)
      throw new Error("Aggregate validation is not required for this mode.");
    if (policy.implementation && !this.state.implementationComplete)
      throw new Error("Validation requires completed implementation.");
    if (policy.laneAcceptance && !this.state.laneAcceptancePassed)
      throw new Error("Validation requires fresh acceptance.");
    if (policy.integration && !this.state.integrationComplete)
      throw new Error("Validation requires completed integration.");
    if (
      !input.evidence?.some(
        (item) => item.command?.trim() && item.exitCode === 0,
      )
    ) {
      throw new Error("Validation requires a current command with exitCode=0.");
    }
    this.recordEvidence("aggregate_validation", input);
    this.state.aggregateValidationPassed = true;
    this.state.validatedRevision = this.state.sourceRevision;
    this.state.phase = policy.watchdog ? "watchdog" : "double-check";
  }

  private watchdogPassed(input: GateInput, ctx: ExtensionContext): void {
    if (!this.state) return;
    this.refreshSourceRevision(
      ctx.cwd,
      "Watchdog observed a repository source change.",
      false,
    );
    const policy = gatePolicy(this.state);
    if (!policy.watchdog)
      throw new Error("Watchdog is not required for this mode.");
    if (
      !this.state.aggregateValidationPassed ||
      this.state.validatedRevision !== this.state.sourceRevision
    ) {
      throw new Error("Watchdog requires fresh aggregate validation.");
    }
    if (!input.evidence?.some((item) => item.reviewer?.trim()))
      throw new Error("Watchdog requires reviewer identity.");
    this.recordEvidence("watchdog", input);
    this.state.watchdogPassed = true;
    this.state.phase = "double-check";
  }

  private doubleCheckPassed(input: GateInput, ctx: ExtensionContext): void {
    if (!this.state) return;
    this.refreshSourceRevision(
      ctx.cwd,
      "Double-check observed a repository source change.",
      false,
    );
    const policy = gatePolicy(this.state);
    if (policy.watchdog && !this.state.watchdogPassed)
      throw new Error("Double-check requires watchdog review.");
    if (
      policy.aggregateValidation &&
      (!this.state.aggregateValidationPassed ||
        this.state.validatedRevision !== this.state.sourceRevision)
    ) {
      throw new Error("Double-check requires fresh aggregate validation.");
    }
    if (
      !policy.aggregateValidation &&
      policy.laneAcceptance &&
      !this.state.laneAcceptancePassed
    ) {
      throw new Error("Double-check requires completed read-only acceptance.");
    }
    const evidence = input.evidence ?? [];
    if (
      !evidence.some(
        (item) =>
          item.reviewer?.trim() ||
          (item.command?.trim() && item.exitCode === 0),
      )
    ) {
      throw new Error(
        "Double-check requires reviewer identity or a successful command record.",
      );
    }
    this.recordEvidence("double_check", input);
    this.state.doubleCheckPassed = true;
    this.state.validatedRevision = this.state.sourceRevision;
    this.state.phase = "finalizing";
  }

  private requiresApproval(input: GateInput): void {
    if (!this.state) return;
    this.state.status = "requires_approval";
    this.state.approvalReason = input.summary;
    this.state.phase = "approval";
    this.recordEvidence("approval_required", input);
  }

  private block(input: GateInput): void {
    if (!this.state) return;
    this.state.status = "blocked";
    this.state.blocker = input.summary;
    this.state.phase = "blocked";
    this.recordEvidence("blocked", input);
  }

  private fail(input: GateInput): void {
    if (!this.state) return;
    this.state.status = "failed";
    this.state.phase = "failed";
    this.state.terminalSummary = input.summary;
    this.recordEvidence("failed", input);
  }

  private pass(input: GateInput, ctx: ExtensionContext): void {
    if (!this.state) return;
    const unprovenTasks = this.state.queuedTasks.filter(
      (task) => task.status !== "proven",
    );
    if (unprovenTasks.length)
      throw new Error(
        `PASS rejected. Additive tasks are not proven: ${unprovenTasks.map((task) => task.id).join(", ")}`,
      );
    this.refreshSourceRevision(
      ctx.cwd,
      "Final PASS check observed a repository source change.",
      false,
    );
    const missing = missingGates(this.state);
    if (missing.length)
      throw new Error(`PASS rejected. Missing: ${missing.join(", ")}`);
    this.recordEvidence("pass", input);
    this.state.status = "pass";
    this.state.phase = "complete";
    this.state.terminalSummary = input.summary;
  }

  private evidence(kind: string, item: EvidenceInput): Evidence {
    if (!this.state)
      throw new Error("Cannot record evidence without controller state.");
    return {
      ...item,
      kind,
      revision: this.state.sourceRevision,
      timestamp: new Date().toISOString(),
    };
  }

  private recordEvidence(kind: string, input: GateInput): void {
    if (!this.state) return;
    const items = input.evidence?.length
      ? input.evidence
      : [{ summary: input.summary }];
    this.state.evidence.push(...items.map((item) => this.evidence(kind, item)));
  }

  private refreshSourceRevision(
    cwd: string,
    reason: string,
    reportedChange: boolean,
  ): void {
    if (!this.state) return;
    const fingerprint = sourceFingerprint(cwd);
    const changed =
      fingerprint !== undefined &&
      this.state.sourceFingerprint !== undefined &&
      fingerprint !== this.state.sourceFingerprint;
    if (changed || (reportedChange && fingerprint === undefined))
      this.invalidateSource(reason);
    if (fingerprint !== undefined) this.state.sourceFingerprint = fingerprint;
  }

  private invalidateSource(reason: string): void {
    if (!this.state) return;
    const preserveAcceptedLanes = this.state.phase === "integration";
    this.state.sourceRevision += 1;
    this.state.validatedRevision = -1;
    if (!preserveAcceptedLanes) this.state.laneAcceptancePassed = false;
    this.state.integrationComplete = false;
    this.state.aggregateValidationPassed = false;
    this.state.watchdogPassed = false;
    this.state.doubleCheckPassed = false;
    if (preserveAcceptedLanes) this.state.phase = "integration";
    else
      this.state.phase = this.state.planApproved
        ? "implementation"
        : "planning";
    this.state.evidence.push(
      this.evidence("source_change", { summary: reason }),
    );
  }

  private queueControllerTurn(): void {
    if (!this.state) return;
    this.pi.sendMessage(
      {
        customType: "engineering-controller",
        content: `Controlled task is not terminal. Continue automatically.\n\n${controllerContext(this.state)}`,
        display: true,
        details: { id: this.state.id, cycle: this.state.cycle },
      },
      { deliverAs: "followUp", triggerTurn: true },
    );
  }

  private persist(): void {
    if (this.state) this.pi.appendEntry(ENTRY_TYPE, this.state);
  }

  private refreshUi(ctx: ExtensionContext): void {
    const approval = `approval:${this.autoApproval ? "AUTO" : "MANUAL"}`;
    if (!this.state) {
      ctx.ui.setStatus(STATUS_KEY, approval);
      return;
    }
    const glyph =
      this.state.status === "pass" ? "PASS" : this.state.status.toUpperCase();
    ctx.ui.setStatus(
      STATUS_KEY,
      `${approval} · ${glyph} · ${this.state.phase} · cycle ${this.state.cycle}/${this.state.maxCycles}`,
    );
  }
}

export default function engineeringController(pi: ExtensionAPI): void {
  const runtime = new ControllerRuntime(pi);
  const scoped = <T extends ExtensionContext>(ctx: T): T =>
    contextAtPreferredWorkspace(ctx);

  pi.registerCommand("engineer", {
    description:
      "Run the canonical /goal loop by default; an explicit --mode flag selects an advanced bounded controller mode",
    handler: (args, ctx) =>
      args.trimStart().startsWith("--")
        ? Promise.resolve(runtime.start(args, scoped(ctx)))
        : runGoalCommand(pi, args, scoped(ctx)),
  });
  for (const mode of [
    "team",
    "swarm",
    "goal",
    "debug",
    "ui",
    "audit",
  ] as const) {
    pi.registerCommand(`engineer-${mode}`, {
      description: `Start runtime-enforced ${mode} engineering mode`,
      handler: (args, ctx) =>
        Promise.resolve(
          runtime.start(args, scoped(ctx), {
            forcedMode: mode,
            forcedApproval: mode === "audit" ? "read-only" : undefined,
          }),
        ),
    });
  }
  pi.registerCommand("team-software", {
    description:
      "Start the runtime-enforced single-writer software team workflow",
    handler: (args, ctx) =>
      Promise.resolve(runtime.start(args, scoped(ctx), { forcedMode: "team" })),
  });
  pi.registerCommand("audit-software", {
    description: "Start a runtime-enforced read-only software audit",
    handler: (args, ctx) =>
      Promise.resolve(
        runtime.start(args, scoped(ctx), {
          forcedMode: "audit",
          forcedApproval: "read-only",
        }),
      ),
  });
  pi.registerCommand("engineering-status", {
    description: "Show controller state and missing mode-required gates",
    handler: (_args, ctx) => Promise.resolve(runtime.showStatus(scoped(ctx))),
  });
  pi.registerCommand("engineering-abort", {
    description: "Explicitly abort an active or waiting controlled task",
    handler: (args, ctx) => runtime.abort(args, scoped(ctx)),
  });
  pi.registerCommand("engineering-approve-plan", {
    description:
      "Approve the controller plan currently awaiting operator approval",
    handler: (_args, ctx) => Promise.resolve(runtime.approvePlan(scoped(ctx))),
  });
  pi.registerCommand("engineering-resume", {
    description: "Resume a blocked task with concrete resolution evidence",
    handler: (args, ctx) => Promise.resolve(runtime.resume(args, scoped(ctx))),
  });
  pi.registerCommand("approval-mode", {
    description: "Set or inspect system plan auto-approval: on, off, or status",
    handler: (args, ctx) =>
      Promise.resolve(runtime.setApprovalMode(args, scoped(ctx))),
  });
  pi.registerShortcut("alt+shift+tab", {
    description: "Toggle system plan auto-approval",
    handler: (ctx) =>
      Promise.resolve(runtime.toggleApprovalMode(scoped(ctx))),
  });

  pi.registerTool({
    name: "engineering_gate",
    label: "Engineering Gate",
    description:
      "Record a controlled engineering stage or request a terminal transition. PASS requires every fresh mode-required gate.",
    promptSnippet:
      "Advance the runtime engineering state machine with current evidence",
    promptGuidelines: [
      "Use engineering_gate for controlled stage transitions; prose cannot complete an active controlled task.",
      'Call engineering_gate(action="pass") only after all mode-required gates and current-revision evidence pass.',
    ],
    parameters: GateInputSchema,
    async execute(_id, input, _signal, _onUpdate, ctx) {
      try {
        const state = await runtime.applyGate(input, scoped(ctx));
        return {
          content: [
            {
              type: "text",
              text: `${state.status.toUpperCase()} · phase=${state.phase} · sourceRevision=${state.sourceRevision} · missing=${missingGates(state).join(", ") || "none"}`,
            },
          ],
          details: { state },
        };
      } finally {
        runtime.persistAndRefresh(scoped(ctx));
      }
    },
  });

  pi.on("session_start", (_event, ctx) =>
    runtime.restore(ctx.sessionManager.getEntries(), scoped(ctx)),
  );
  pi.on("before_agent_start", (event) => {
    const systemPrompt = runtime.beforeAgentStart(event.systemPrompt);
    return systemPrompt ? { systemPrompt } : undefined;
  });
  pi.on("input", (event, ctx) => runtime.onInput(event, scoped(ctx)));
  pi.on("tool_call", (event, ctx) => runtime.onToolCall(event, scoped(ctx)));
  pi.on("tool_result", (event, ctx) =>
    runtime.onToolResult(event, scoped(ctx)),
  );
  pi.on("agent_settled", (_event, ctx) => runtime.onSettled(scoped(ctx)));
}
