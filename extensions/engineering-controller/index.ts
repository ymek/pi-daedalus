import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Status = "inactive" | "running" | "pass" | "blocked" | "failed_budget" | "requires_approval" | "failed";
type Mode = "auto" | "direct" | "delegate" | "debug" | "team" | "swarm" | "goal" | "ui" | "audit";
type ApprovalMode = "read-only" | "manual" | "plan-gated-auto";
type GateAction =
  | "plan_ready"
  | "implementation_complete"
  | "lane_acceptance_passed"
  | "integration_complete"
  | "aggregate_validation_passed"
  | "watchdog_passed"
  | "double_check_passed"
  | "requires_approval"
  | "blocked"
  | "failed"
  | "pass";

type Evidence = {
  kind: string;
  summary: string;
  command?: string;
  exitCode?: number;
  artifact?: string;
  reviewer?: string;
  revision?: number;
  timestamp: string;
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
  startedAt: number;
  maxDurationMs: number;
  baselineSha?: string;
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
  stalledCycles: number;
  unresolvedCritical: number;
  evidence: Evidence[];
  blocker?: string;
  approvalReason?: string;
  terminalSummary?: string;
};

const ENTRY_TYPE = "elite-engineering-controller-state";
const STATUS_KEY = "engineering-controller";
const MUTATING_TOOLS = new Set(["edit", "write", "apply_patch", "patch"]);
const MUTATING_BASH = /(?:^|\s)(?:rm|mv|cp|mkdir|touch|chmod|chown|git\s+(?:add|commit|merge|rebase|checkout|switch|reset|clean|cherry-pick|revert)|npm\s+(?:install|uninstall)|pnpm\s+(?:add|remove|install)|yarn\s+(?:add|remove|install)|bun\s+(?:add|remove|install)|cargo\s+(?:add|remove)|go\s+mod\s+(?:edit|tidy)|python\s+-m\s+pip\s+install)(?:\s|$)/i;
const IRREVERSIBLE_BASH = /(?:git\s+push|gh\s+pr\s+(?:merge|create)|kubectl\s+(?:apply|delete)|terraform\s+apply|pulumi\s+up|vercel\s+(?:deploy|promote)|npm\s+publish|docker\s+push|aws\s+.*(?:delete|terminate|put|update|create)|gcloud\s+.*(?:delete|deploy|update|create)|az\s+.*(?:delete|deploy|update|create))/i;

let state: ControllerState | undefined;
let continuationQueued = false;

function nowIso() {
  return new Date().toISOString();
}

function newId() {
  return `eng-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function freshState(task: string, mode: Mode, approvalMode: ApprovalMode, maxCycles = 24): ControllerState {
  return {
    version: 1,
    id: newId(),
    task,
    mode,
    approvalMode,
    status: "running",
    phase: "planning",
    cycle: 0,
    maxCycles,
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
    stalledCycles: 0,
    unresolvedCritical: 0,
    evidence: [],
  };
}

function isTerminal(s: ControllerState) {
  return ["pass", "blocked", "failed_budget", "requires_approval", "failed"].includes(s.status);
}

function persist(pi: ExtensionAPI) {
  if (!state) return;
  pi.appendEntry(ENTRY_TYPE, state);
}

function refreshUi(ctx: any) {
  if (!state) {
    ctx.ui?.setStatus?.(STATUS_KEY, undefined);
    return;
  }
  const glyph = state.status === "pass" ? "PASS" : state.status.toUpperCase();
  ctx.ui?.setStatus?.(STATUS_KEY, `${glyph} · ${state.phase} · cycle ${state.cycle}/${state.maxCycles}`);
}

function addEvidence(kind: string, input: any) {
  if (!state) return;
  const items = Array.isArray(input?.evidence) ? input.evidence : [];
  if (items.length === 0 && input?.summary) {
    state.evidence.push({ kind, summary: String(input.summary), revision: state.sourceRevision, timestamp: nowIso() });
    return;
  }
  for (const item of items) {
    if (!item || typeof item.summary !== "string" || item.summary.trim() === "") continue;
    state.evidence.push({
      kind,
      summary: item.summary,
      command: typeof item.command === "string" ? item.command : undefined,
      exitCode: Number.isInteger(item.exitCode) ? item.exitCode : undefined,
      artifact: typeof item.artifact === "string" ? item.artifact : undefined,
      reviewer: typeof item.reviewer === "string" ? item.reviewer : undefined,
      revision: state.sourceRevision,
      timestamp: nowIso(),
    });
  }
}

function invalidateAfterSourceChange(reason: string) {
  if (!state) return;
  state.sourceRevision += 1;
  state.validatedRevision = -1;
  state.laneAcceptancePassed = false;
  state.integrationComplete = false;
  state.aggregateValidationPassed = false;
  state.watchdogPassed = false;
  state.doubleCheckPassed = false;
  state.phase = state.planApproved ? "implementation" : "planning";
  state.evidence.push({ kind: "source_change", summary: reason, revision: state.sourceRevision, timestamp: nowIso() });
}

function missingGates(s: ControllerState): string[] {
  const missing: string[] = [];
  if (!s.planApproved && s.approvalMode !== "read-only") missing.push("approved plan");
  if (!s.implementationComplete && s.approvalMode !== "read-only") missing.push("implementation complete");
  if (!s.laneAcceptancePassed) missing.push("fresh lane acceptance");
  if (!s.integrationComplete) missing.push("integration complete");
  if (!s.aggregateValidationPassed) missing.push("aggregate validation");
  if (!s.watchdogPassed) missing.push("aggregate watchdog");
  if (!s.doubleCheckPassed) missing.push("double-check");
  if (s.validatedRevision !== s.sourceRevision) missing.push("fresh evidence for current source revision");
  if (s.unresolvedCritical > 0) missing.push(`${s.unresolvedCritical} unresolved critical defect(s)`);
  return missing;
}

function stageInstruction(s: ControllerState): string {
  if (!s.planApproved && s.approvalMode !== "read-only") {
    return "Finish repository inspection and the typed plan/task contract, then call engineering_gate(action=\"plan_ready\") with the plan summary. Do not mutate source before approval.";
  }
  if (!s.implementationComplete && s.approvalMode !== "read-only") {
    return "Execute the approved implementation using the selected specialist/team/swarm/worktree mode. When the implementation is complete, call engineering_gate(action=\"implementation_complete\", sourceChanged=true) with concrete evidence.";
  }
  if (!s.laneAcceptancePassed) {
    return "Run fresh-context acceptance review for every writer lane. Repair rejected defects with the owning writer. Only then call engineering_gate(action=\"lane_acceptance_passed\") with reviewer evidence.";
  }
  if (!s.integrationComplete) {
    return "Serially integrate all accepted writer lanes (or confirm the single-writer tree is already integrated), resolve conflicts semantically, then call engineering_gate(action=\"integration_complete\").";
  }
  if (!s.aggregateValidationPassed || s.validatedRevision !== s.sourceRevision) {
    return "Run the full affected deterministic validation set against the integrated current source revision. Record commands and exit codes, then call engineering_gate(action=\"aggregate_validation_passed\").";
  }
  if (!s.watchdogPassed) {
    return "Commission a fresh aggregate adversarial/watchdog review for scope drift, hidden coupling, weakened checks, missing tests/docs, runtime wiring, and security. Repair findings before calling engineering_gate(action=\"watchdog_passed\").";
  }
  if (!s.doubleCheckPassed) {
    return "Run the full double-check convergence audit for the active task. If it changes source, all downstream evidence is stale and must be regenerated. Call engineering_gate(action=\"double_check_passed\") only after it is clean.";
  }
  return "All stage gates appear satisfied. Reconcile every requirement against fresh evidence and call engineering_gate(action=\"pass\") with the terminal summary. Do not merely state completion in prose.";
}

function controllerContext(s: ControllerState) {
  const missing = missingGates(s);
  return [
    "ELITE ENGINEERING CONTROLLER IS ACTIVE.",
    `Controller task: ${s.task}`,
    `Mode: ${s.mode}; approval: ${s.approvalMode}; phase: ${s.phase}; cycle: ${s.cycle}/${s.maxCycles}.`,
    `Current source revision: ${s.sourceRevision}; validated revision: ${s.validatedRevision}.`,
    `Missing terminal gates: ${missing.length ? missing.join(", ") : "none"}.`,
    stageInstruction(s),
    "Hard rule: you may not terminate this controlled task by prose. You must use engineering_gate for stage transitions and final PASS/BLOCKED/FAILED/REQUIRES_APPROVAL. If the agent settles while status is running, the controller will automatically continue the loop.",
  ].join("\n");
}

function parseStartArgs(raw: string, forcedMode?: Mode) {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  let mode: Mode = forcedMode ?? "auto";
  let approvalMode: ApprovalMode = "plan-gated-auto";
  let maxCycles = 24;
  const taskParts: string[] = [];

  for (const token of tokens) {
    if (!forcedMode && token.startsWith("--mode=")) {
      const value = token.slice(7) as Mode;
      if (["auto", "direct", "delegate", "debug", "team", "swarm", "goal", "ui", "audit"].includes(value)) mode = value;
      continue;
    }
    if (token.startsWith("--approval=")) {
      const value = token.slice(11) as ApprovalMode;
      if (["read-only", "manual", "plan-gated-auto"].includes(value)) approvalMode = value;
      continue;
    }
    if (token.startsWith("--max-cycles=")) {
      const value = Number(token.slice(13));
      if (Number.isInteger(value) && value >= 1 && value <= 100) maxCycles = value;
      continue;
    }
    taskParts.push(token);
  }
  return { mode, approvalMode, maxCycles, task: taskParts.join(" ").trim() };
}

export default function engineeringController(pi: ExtensionAPI) {
  const start = async (raw: string, ctx: any, forcedMode?: Mode) => {
    if (state && state.status === "running") {
      ctx.ui?.notify?.("An engineering controller task is already active. Use /engineering-status or /engineering-abort first.", "warning");
      return;
    }
    const parsed = parseStartArgs(raw, forcedMode);
    if (!parsed.task) {
      ctx.ui?.notify?.("Usage: /engineer [--mode=team|swarm|goal|...] [--approval=plan-gated-auto] <task>", "warning");
      return;
    }
    state = freshState(parsed.task, parsed.mode, parsed.approvalMode, parsed.maxCycles);
    persist(pi);
    refreshUi(ctx);
    pi.setSessionName?.(`Engineer: ${parsed.task.slice(0, 64)}`);
    pi.sendUserMessage(
      `Execute this controlled engineering task through the elite-engineering-harness:\n\n${parsed.task}\n\n${controllerContext(state)}`,
      { expandPromptTemplates: true },
    );
  };

  pi.registerCommand("engineer", {
    description: "Start a runtime-enforced engineering loop. Options: --mode=..., --approval=..., --max-cycles=N",
    handler: async (args, ctx) => start(args, ctx),
  });
  for (const mode of ["team", "swarm", "goal", "debug", "ui", "audit"] as Mode[]) {
    pi.registerCommand(`engineer-${mode}`, {
      description: `Start runtime-enforced ${mode} engineering mode`,
      handler: async (args, ctx) => start(args, ctx, mode),
    });
  }

  pi.registerCommand("engineering-status", {
    description: "Show the active runtime engineering controller state",
    handler: async (_args, ctx) => {
      if (!state) return ctx.ui?.notify?.("No engineering controller state in this session.", "info");
      const missing = missingGates(state);
      ctx.ui?.notify?.(`${state.status.toUpperCase()} · ${state.phase} · cycle ${state.cycle}/${state.maxCycles} · missing: ${missing.join(", ") || "none"}`, state.status === "pass" ? "info" : "warning");
    },
  });

  pi.registerCommand("engineering-abort", {
    description: "Explicitly abort the active controlled engineering task",
    handler: async (args, ctx) => {
      if (!state || isTerminal(state)) return ctx.ui?.notify?.("No running engineering task.", "info");
      const ok = ctx.hasUI ? await ctx.ui.confirm("Abort controlled task?", "This ends automatic continuation without declaring PASS.") : true;
      if (!ok) return;
      state.status = "failed";
      state.phase = "aborted";
      state.terminalSummary = args || "Aborted explicitly by user/operator.";
      persist(pi);
      refreshUi(ctx);
    },
  });

  pi.registerCommand("engineering-approve-plan", {
    description: "Explicitly approve the active engineering plan in non-interactive/manual flows",
    handler: async (_args, ctx) => {
      if (!state || state.status !== "requires_approval" || state.approvalReason !== "plan") {
        return ctx.ui?.notify?.("No plan approval is currently pending.", "info");
      }
      state.planApproved = true;
      state.status = "running";
      state.phase = state.approvalMode === "read-only" ? "acceptance" : "implementation";
      state.approvalReason = undefined;
      persist(pi);
      refreshUi(ctx);
      pi.sendMessage({ customType: "engineering-controller", content: controllerContext(state), display: true }, { deliverAs: "followUp", triggerTurn: true });
    },
  });

  pi.registerCommand("engineering-resume", {
    description: "Resume a controller task after an externally resolved approval/blocker",
    handler: async (args, ctx) => {
      if (!state || !["requires_approval", "blocked"].includes(state.status)) return ctx.ui?.notify?.("No resumable blocked/approval state.", "info");
      state.status = "running";
      state.blocker = undefined;
      state.approvalReason = undefined;
      state.evidence.push({ kind: "resume", summary: args || "Operator resumed task after resolving blocker/approval.", revision: state.sourceRevision, timestamp: nowIso() });
      persist(pi);
      refreshUi(ctx);
      pi.sendMessage({ customType: "engineering-controller", content: controllerContext(state), display: true }, { deliverAs: "followUp", triggerTurn: true });
    },
  });

  pi.registerTool({
    name: "engineering_gate",
    label: "Engineering Gate",
    description: "Record runtime-enforced engineering stage evidence or request a terminal transition. PASS is rejected unless all mandatory gates are fresh and complete.",
    promptSnippet: "Advance the runtime engineering state machine with evidence; required for controlled task completion",
    promptGuidelines: [
      "Use engineering_gate for every controlled engineering stage transition; prose cannot complete an active controlled task.",
      "Call engineering_gate(action=\"pass\") only after every required stage and fresh evidence for the current source revision are complete.",
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action", "summary"],
      properties: {
        action: { type: "string", enum: ["plan_ready", "implementation_complete", "lane_acceptance_passed", "integration_complete", "aggregate_validation_passed", "watchdog_passed", "double_check_passed", "requires_approval", "blocked", "failed", "pass"] },
        summary: { type: "string", minLength: 1 },
        sourceChanged: { type: "boolean" },
        unresolvedCritical: { type: "integer", minimum: 0 },
        evidence: {
          type: "array",
          maxItems: 50,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["summary"],
            properties: {
              summary: { type: "string", minLength: 1 },
              command: { type: "string" },
              exitCode: { type: "integer" },
              artifact: { type: "string" },
              reviewer: { type: "string" },
            },
          },
        },
      },
    } as any,
    async execute(_id, input: any, _signal, _onUpdate, ctx) {
      if (!state || state.status === "inactive") {
        throw new Error("No active controlled engineering task. Start one with /engineer.");
      }
      const action = input.action as GateAction;
      if (typeof input.unresolvedCritical === "number") state.unresolvedCritical = input.unresolvedCritical;

      if (action === "plan_ready") {
        addEvidence("plan", input);
        state.phase = "plan-approval";
        let approved = false;
        if (state.approvalMode === "read-only") approved = true;
        else if (ctx.hasUI) approved = await ctx.ui.confirm("Approve engineering plan?", input.summary);
        if (approved) {
          state.planApproved = true;
          state.status = "running";
          state.phase = state.approvalMode === "read-only" ? "acceptance" : "implementation";
        } else {
          state.status = "requires_approval";
          state.approvalReason = "plan";
        }
      } else if (action === "implementation_complete") {
        if (!state.planApproved && state.approvalMode !== "read-only") throw new Error("Implementation cannot be accepted before plan approval.");
        if (input.sourceChanged !== false) invalidateAfterSourceChange("Implementation stage reported source changes.");
        state.implementationComplete = true;
        state.phase = "acceptance";
        addEvidence("implementation", input);
      } else if (action === "lane_acceptance_passed") {
        if (!state.implementationComplete) throw new Error("Lane acceptance cannot pass before implementation is complete.");
        addEvidence("lane_acceptance", input);
        if (!state.evidence.some((e) => e.kind === "lane_acceptance" && e.revision === state.sourceRevision && e.reviewer)) {
          throw new Error("Lane acceptance requires fresh reviewer evidence with reviewer identity/role.");
        }
        state.laneAcceptancePassed = true;
        state.phase = "integration";
      } else if (action === "integration_complete") {
        if (!state.laneAcceptancePassed) throw new Error("Integration cannot complete before lane acceptance passes.");
        if (input.sourceChanged === true) invalidateAfterSourceChange("Integration stage reported source changes.");
        state.integrationComplete = true;
        state.phase = "aggregate-validation";
        addEvidence("integration", input);
      } else if (action === "aggregate_validation_passed") {
        if (!state.integrationComplete) throw new Error("Aggregate validation requires completed integration.");
        addEvidence("aggregate_validation", input);
        const current = state.evidence.filter((e) => e.kind === "aggregate_validation" && e.revision === state.sourceRevision);
        if (!current.some((e) => typeof e.command === "string" && e.command.trim() && e.exitCode === 0)) {
          throw new Error("Aggregate validation requires at least one current-revision command evidence record with exitCode=0.");
        }
        state.aggregateValidationPassed = true;
        state.validatedRevision = state.sourceRevision;
        state.phase = "watchdog";
      } else if (action === "watchdog_passed") {
        if (!state.aggregateValidationPassed || state.validatedRevision !== state.sourceRevision) throw new Error("Watchdog requires fresh aggregate validation first.");
        addEvidence("watchdog", input);
        if (!state.evidence.some((e) => e.kind === "watchdog" && e.revision === state.sourceRevision && e.reviewer)) {
          throw new Error("Watchdog pass requires fresh reviewer evidence with reviewer identity/role.");
        }
        state.watchdogPassed = true;
        state.phase = "double-check";
      } else if (action === "double_check_passed") {
        if (!state.watchdogPassed) throw new Error("Double-check requires watchdog pass first.");
        addEvidence("double_check", input);
        const current = state.evidence.filter((e) => e.kind === "double_check" && e.revision === state.sourceRevision);
        if (current.length === 0) throw new Error("Double-check pass requires current-revision evidence.");
        state.doubleCheckPassed = true;
        state.phase = "finalizing";
      } else if (action === "requires_approval") {
        state.status = "requires_approval";
        state.approvalReason = input.summary;
        state.phase = "approval";
        addEvidence("approval_required", input);
      } else if (action === "blocked") {
        state.status = "blocked";
        state.blocker = input.summary;
        state.phase = "blocked";
        addEvidence("blocked", input);
      } else if (action === "failed") {
        state.status = "failed";
        state.phase = "failed";
        state.terminalSummary = input.summary;
        addEvidence("failed", input);
      } else if (action === "pass") {
        const missing = missingGates(state);
        if (missing.length) throw new Error(`PASS rejected. Missing: ${missing.join(", ")}`);
        addEvidence("pass", input);
        state.status = "pass";
        state.phase = "complete";
        state.terminalSummary = input.summary;
      }

      persist(pi);
      refreshUi(ctx);
      return {
        content: [{ type: "text", text: `${state.status.toUpperCase()} · phase=${state.phase} · sourceRevision=${state.sourceRevision} · missing=${missingGates(state).join(", ") || "none"}` }],
        details: { state },
      };
    },
  } as any);

  pi.on("session_start", async (_event, ctx) => {
    state = undefined;
    const entries = ctx.sessionManager.getEntries();
    for (const entry of entries) {
      if (entry.type === "custom" && entry.customType === ENTRY_TYPE && entry.data) state = entry.data as ControllerState;
    }
    refreshUi(ctx);
  });

  pi.on("before_agent_start", async (event, _ctx) => {
    if (!state || state.status !== "running") return;
    return { systemPrompt: `${event.systemPrompt}\n\n${controllerContext(state)}` };
  });

  pi.on("tool_call", async (event, _ctx) => {
    if (!state || state.status !== "running") return;
    const name = event.toolName;
    const input: any = event.input ?? {};

    if (name === "bash" && typeof input.command === "string" && IRREVERSIBLE_BASH.test(input.command)) {
      return { block: true, reason: "Elite engineering controller blocks irreversible/external actions during a controlled task. Obtain explicit operator approval outside the automatic loop." };
    }

    const mutating = MUTATING_TOOLS.has(name) || (name === "bash" && typeof input.command === "string" && MUTATING_BASH.test(input.command));
    if (mutating && !state.planApproved && state.approvalMode !== "read-only") {
      return { block: true, reason: "Source mutation blocked: controlled engineering plan has not been explicitly approved." };
    }
    if (mutating && state.approvalMode === "read-only") {
      return { block: true, reason: "Source mutation blocked: controller is in read-only approval mode." };
    }
    if (mutating && name !== "bash") {
      invalidateAfterSourceChange(`Observed parent-session mutation via ${name}.`);
      persist(pi);
    }
  });

  pi.on("agent_settled", async (_event, ctx) => {
    continuationQueued = false;
    if (!state || state.status !== "running") return;

    state.cycle += 1;
    const elapsed = Date.now() - state.startedAt;
    const progress = state.sourceRevision > state.lastProgressRevision || state.evidence.some((e) => e.timestamp && Date.parse(e.timestamp) > state.startedAt);
    if (progress) {
      state.lastProgressRevision = state.sourceRevision;
      state.stalledCycles = 0;
    } else {
      state.stalledCycles += 1;
    }

    if (state.cycle >= state.maxCycles || elapsed >= state.maxDurationMs || state.stalledCycles >= 5) {
      state.status = "failed_budget";
      state.phase = "budget-exhausted";
      state.terminalSummary = state.stalledCycles >= 5 ? "Controller stopped after repeated settled cycles without measurable progress." : "Controller cycle/time budget exhausted before PASS.";
      persist(pi);
      refreshUi(ctx);
      return;
    }

    persist(pi);
    refreshUi(ctx);
    if (continuationQueued) return;
    continuationQueued = true;
    pi.sendMessage(
      { customType: "engineering-controller", content: `Controlled task is not terminal. Continue automatically.\n\n${controllerContext(state)}`, display: true, details: { id: state.id, cycle: state.cycle } },
      { deliverAs: "followUp", triggerTurn: true },
    );
  });
}
