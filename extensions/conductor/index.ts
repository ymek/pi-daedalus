import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import {
  runDevelopCommand,
  transitionGoalPause,
  type GoalOperationFence,
} from "../goal/index.ts";
import {
  appendGoalTasks,
  artifactDigest,
  readGoalChecklist,
  readGoalSnapshot,
  updateGoalChecklist,
  updateGoalFields,
  withGoalMutationFence,
  type GoalLane,
} from "../goal/state.ts";
import {
  authenticatesLiveSessionCapability,
  CONDUCTOR_NATIVE_RECEIPT_EVENT,
  goalBelongsToSession,
  goalIdentity,
  GOAL_WORKSPACE_BOUND_EVENT,
  goalWorkspaceBinding,
  activateLiveSessionCapability,
  liveSessionCapability,
  liveSessionIdentity,
  retireLiveSessionCapability,
  type GoalWorkspaceBindingRecord,
  sessionIdentity,
} from "../shared/continuation.ts";
import { DEVELOPER_STATE_CHANGED_EVENT } from "../shared/runtime-events.ts";
import { preferredWorkspace } from "../shared/runtime-preferences.ts";
import {
  QUEUE_MODE_LABELS,
  enqueueTaskItem,
  readTaskLedger,
  reconcileTaskItem,
  type QueueMode,
} from "../shared/task-manager.ts";
import { reduceLaneEvent, type LaneEvent } from "./lane-reducer.ts";

const ConductorInputSchema = Type.Object(
  {
    action: StringEnum([
      "status",
      "route",
      "clear",
      "pause",
      "resume",
      "add_task",
      "idea",
      "lane_event",
      "queue_list",
      "queue_enqueue",
      "queue_reconcile",
    ] as const),
    text: Type.Optional(Type.String({ minLength: 1 })),
    allowedPaths: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        maxItems: 100,
        uniqueItems: true,
      }),
    ),
    taskId: Type.Optional(Type.String({ minLength: 1 })),
    requestId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    queueMode: Type.Optional(
      StringEnum(["prompt", "steer", "follow-up", "task", "idea"] as const),
    ),
    dependsOn: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true }),
    ),
    itemId: Type.Optional(Type.String({ minLength: 1 })),
    reconciliation: Type.Optional(
      StringEnum(["acknowledged", "handled", "cancelled", "blocked"] as const),
    ),
    reason: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
    eventKey: Type.Optional(Type.String({ minLength: 1 })),
    eventType: Type.Optional(
      StringEnum([
        "started",
        "attention",
        "failed",
        "retry-planned",
        "accepted",
        "terminal",
      ] as const),
    ),
    nativeRunId: Type.Optional(Type.String()),
    agent: Type.Optional(Type.String()),
    authority: Type.Optional(StringEnum(["read-only", "writer"] as const)),
    leaseId: Type.Optional(Type.String()),
    releaseLease: Type.Optional(Type.Boolean()),
    worktree: Type.Optional(Type.String()),
    branch: Type.Optional(Type.String()),
    model: Type.Optional(Type.String()),
    thinking: Type.Optional(StringEnum(["low", "medium", "high"] as const)),
    retryCap: Type.Optional(Type.Integer({ minimum: 0, maximum: 10 })),
    failureClass: Type.Optional(Type.String()),
    recovery: Type.Optional(
      StringEnum(["steer", "resume", "relaunch"] as const),
    ),
    handoffArtifact: Type.Optional(Type.String()),
    acceptedRevision: Type.Optional(Type.Integer({ minimum: 0 })),
    promptArtifact: Type.Optional(Type.String()),
    promptDigest: Type.Optional(Type.String({ pattern: "^[0-9a-f]{64}$" })),
  },
  { additionalProperties: false },
);

type ConductorInput = Static<typeof ConductorInputSchema>;

const STATUS_KEY = "conductor";
const NATIVE_STARTED = "subagent:async-started";
const NATIVE_COMPLETE = "subagent:async-complete";
const NATIVE_FOREGROUND_COMPLETE = "subagent:foreground-complete";
const NATIVE_CONTROL = "subagent:control-event";

export function selectConductorTools(
  availableTools: readonly string[],
  directive: string,
): string[] {
  const available = new Set(availableTools);
  const selected = new Set<string>(["conductor"]);
  const normalized = directive.toLowerCase();
  const readOnly =
    /\b(?:read[- ]?only|audit|inspect|review|analy[sz]e|explain|summari[sz]e)\b/.test(
      normalized,
    ) &&
    !/\b(?:fix|implement|change|update|create|write|build|refactor|repair)\b/.test(
      normalized,
    );
  for (const name of ["read", "bash", "goal_gate", "skill", "ask_user_question"])
    if (available.has(name)) selected.add(name);
  if (!readOnly)
    for (const name of ["edit", "write"])
      if (available.has(name)) selected.add(name);
  for (const name of available) {
    if (/^subagent(?:_|$)/.test(name)) selected.add(name);
    if (/^(?:lsp|ast_grep)/.test(name)) selected.add(name);
    if (
      /\b(?:web|url|online|research|latest|current)\b/.test(normalized) &&
      /^(?:web_|fetch|search_web)/.test(name)
    )
      selected.add(name);
    if (
      /\b(?:memory|history|previous|prior|session)\b/.test(normalized) &&
      /^(?:memory|session_search)/.test(name)
    )
      selected.add(name);
  }
  return [...selected].filter((name) => available.has(name));
}

function taskId(text: string): string {
  return `task-${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;
}

function nativeEventKey(
  value: unknown,
  lifecycle: "started" | "attention" | "failed" | "terminal",
): string {
  let explicit = "";
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["eventKey", "requestId", "asyncDir", "runId", "id"])
      if (typeof record[key] === "string" && record[key]) {
        explicit = record[key];
        break;
      }
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = String(value);
  }
  const digest = createHash("sha256")
    .update(`${lifecycle}\u0000${explicit}\u0000${serialized}`)
    .digest("hex")
    .slice(0, 20);
  return `native:${lifecycle}:${digest}`;
}

function nativeRunIds(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  const ids: string[] = [];
  if (typeof record.runId === "string" && record.runId)
    ids.push(record.runId);
  else if (Array.isArray(record.runIds))
    ids.push(
      ...record.runIds.filter(
        (item): item is string => typeof item === "string" && Boolean(item),
      ),
    );
  else if (typeof record.id === "string" && record.id)
    ids.push(record.id);
  return [...new Set(ids)];
}

type NativeTerminalRecord = { value: unknown; runIds: string[] };

function nativeTerminalRecords(
  value: unknown,
  authenticatedIdentity: Record<string, string> = {},
  depth = 0,
): NativeTerminalRecord[] {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 5)
    return [];
  const record = value as Record<string, unknown>;
  const identity = { ...authenticatedIdentity };
  if (depth === 0) {
    for (const key of [
      "sessionId",
      "currentSessionId",
      "ownerSessionId",
      "cwd",
      "workspace",
      "projectRoot",
    ]) {
      const candidate = record[key];
      if (typeof candidate === "string" && candidate)
        identity[key] = candidate;
    }
  }
  // Child result metadata is not an authenticated ownership boundary. Keep
  // parsing child run IDs/status, but never expose child identity fields to
  // matchingContexts. Only a top-level native identity may discriminate an
  // owner, and that identity is inherited unchanged by nested records.
  const scopedValue = { ...record };
  for (const key of [
    "sessionId",
    "currentSessionId",
    "ownerSessionId",
    "cwd",
    "workspace",
    "projectRoot",
  ])
    delete scopedValue[key];
  Object.assign(scopedValue, identity);
  const records: NativeTerminalRecord[] = [];
  const runIds = nativeRunIds(record);
  if (runIds.length) records.push({ value: scopedValue, runIds });
  for (const key of ["results", "children", "nestedChildren", "steps"] as const) {
    const children = record[key];
    if (!Array.isArray(children)) continue;
    for (const child of children)
      records.push(...nativeTerminalRecords(child, identity, depth + 1));
  }
  return records;
}

function nativeAttentionRunIds(value: unknown): string[] {
  const ids = nativeRunIds(value);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const event = (value as Record<string, unknown>).event;
    ids.push(...nativeRunIds(event));
  }
  return [...new Set(ids)];
}

function nativeNoticeKind(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  const notice =
    record.notice && typeof record.notice === "object"
      ? (record.notice as Record<string, unknown>)
      : undefined;
  const event =
    record.event && typeof record.event === "object"
      ? (record.event as Record<string, unknown>)
      : undefined;
  for (const candidate of [
    record.reason,
    record.kind,
    record.noticeType,
    notice?.type,
    notice?.reason,
    event?.type,
    event?.reason,
  ])
    if (typeof candidate === "string") return candidate;
  return "";
}

function nativeTopLevelString(
  value: unknown,
  keys: readonly string[],
): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  return;
}

type NativeTerminalOutcome = "complete" | "failed" | "nonterminal";

function nativeTerminalOutcome(value: unknown): NativeTerminalOutcome {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return "nonterminal";
  const record = value as Record<string, unknown>;
  const markers = [record.state, record.status, record.outcome]
    .filter((candidate): candidate is string => typeof candidate === "string")
    .map((candidate) => candidate.trim().toLowerCase().replaceAll("_", "-"));
  if (
    record.ok === false ||
    record.success === false ||
    record.interrupted === true ||
    record.stopped === true ||
    record.timedOut === true ||
    record.timedout === true ||
    record.detached === true ||
    record.cancelled === true ||
    record.canceled === true ||
    record.aborted === true ||
    record.rejected === true ||
    (typeof record.exitCode === "number" && record.exitCode !== 0) ||
    markers.some((marker) =>
      [
        "failed",
        "error",
        "errored",
        "rejected",
        "paused",
        "stopped",
        "detached",
        "cancelled",
        "canceled",
        "aborted",
        "interrupted",
        "timed-out",
        "timeout",
        "timedout",
      ].includes(marker),
    ) ||
    record.error === true ||
    (typeof record.error === "string" && Boolean(record.error.trim())) ||
    (typeof record.error === "object" && record.error !== null)
  )
    return "failed";
  if (
    record.ok === true ||
    record.success === true ||
    markers.some((marker) =>
      ["complete", "completed", "success", "succeeded", "passed"].includes(
        marker,
      ),
    )
  )
    return "complete";
  return "nonterminal";
}

class ConductorRuntime {
  private readonly activeRuns = new Set<string>();
  private readonly wakeKeys = new Set<string>();
  private readonly liveWorkspaceBindings = new Map<
    string,
    GoalWorkspaceBindingRecord
  >();
  // Route native lifecycle events only to contexts whose persisted lane owns
  // a run ID, then apply any authenticated top-level session discriminator.
  private readonly contexts = new Map<
    string,
    Readonly<{ ctx: ExtensionContext; live: () => boolean }>
  >();
  private transitionQueue: Promise<void> = Promise.resolve();
  private readonly pi: ExtensionAPI;

  private goalFence(ctx: ExtensionContext): GoalOperationFence {
    const key = this.scopeKey(ctx);
    const candidate = this.contexts.get(key);
    const live = () =>
      this.contexts.get(key) === candidate && Boolean(candidate?.live());
    return {
      live,
      // Pi binds this API to the captured AgentSession runner. Other live
      // sessions use separate runners and cannot receive this delivery.
      deliveryAllowed: live,
    };
  }

  private requireLive(fence: GoalOperationFence): void {
    if (!fence.live())
      throw new Error("The Conductor session has shut down or changed workspace.");
  }

  constructor(pi: ExtensionAPI) {
    this.pi = pi;
  }

  activateToolsFor(directive: string): string[] {
    if (typeof this.pi.getAllTools !== "function") return [];
    return selectConductorTools(
      this.pi.getAllTools().map((tool) => tool.name),
      directive,
    );
  }

  private workspace(ctx: ExtensionContext): string {
    const currentSession = sessionIdentity(ctx);
    const live = this.liveWorkspaceBindings.get(liveSessionIdentity(ctx));
    // SAFETY: this synthetic entry has the exact binding shape consumed below;
    // TypeScript cannot infer the session-manager's heterogeneous entry union.
    const entries = live
      ? ([
          {
            type: "custom",
            customType: "goal-workspace-binding",
            data: live,
          },
        ] as unknown as ReturnType<
          ExtensionContext["sessionManager"]["getEntries"]
        >)
      : ctx.sessionManager.getEntries();
    return (
      goalWorkspaceBinding(entries, currentSession) ??
      preferredWorkspace(ctx.cwd)
    );
  }

  onGoalWorkspaceBound(value: unknown): void {
    if (!value || typeof value !== "object") return;
    const record = value as Partial<GoalWorkspaceBindingRecord>;
    if (
      record.version !== 1 ||
      typeof record.sessionId !== "string" ||
      !record.sessionId ||
      typeof record.workspace !== "string" ||
      !record.workspace ||
      typeof record.requestId !== "string" ||
      !record.requestId ||
      typeof record.liveSessionId !== "string" ||
      !record.liveSessionId ||
      !authenticatesLiveSessionCapability(
        record.liveSessionId,
        record.liveSessionCapability,
      )
    )
      return;
    const durableRecord: GoalWorkspaceBindingRecord = {
      version: 1,
      sessionId: record.sessionId,
      workspace: record.workspace,
      requestId: record.requestId,
    };
    let authenticatedWorkspace: string;
    try {
      authenticatedWorkspace = goalWorkspaceBinding(
        [
          {
            type: "custom",
            customType: "goal-workspace-binding",
            data: durableRecord,
          },
        ] as unknown as ReturnType<
          ExtensionContext["sessionManager"]["getEntries"]
        >,
        record.sessionId,
      )!;
    } catch {
      return;
    }
    if (!authenticatedWorkspace) return;
    const targetScope = `${record.liveSessionId}\u0000${resolve(authenticatedWorkspace)}`;
    this.purgeSessionScopesExcept(record.liveSessionId, targetScope);
    this.liveWorkspaceBindings.set(record.liveSessionId, {
      ...durableRecord,
      workspace: authenticatedWorkspace,
    });
  }

  private scopeKey(ctx: ExtensionContext): string {
    const workspace = this.workspace(ctx);
    let canonicalWorkspace: string;
    try {
      canonicalWorkspace = realpathSync(resolve(workspace));
    } catch {
      canonicalWorkspace = resolve(workspace);
    }
    return `${liveSessionIdentity(ctx)}\u0000${canonicalWorkspace}`;
  }

  private scopedKey(ctx: ExtensionContext, key: string): string {
    return `${this.scopeKey(ctx)}\u0000${key}`;
  }

  private scopedCount(values: ReadonlySet<string>, ctx: ExtensionContext): number {
    const prefix = `${this.scopeKey(ctx)}\u0000`;
    return [...values].filter((value) => value.startsWith(prefix)).length;
  }

  private async matchingContexts(
    value: unknown,
    runIds = nativeRunIds(value),
  ): Promise<Array<Readonly<{ ctx: ExtensionContext; live: () => boolean }>>> {
    if (runIds.length === 0) return [];
    const matches: Array<Readonly<{ ctx: ExtensionContext; live: () => boolean }>> = [];
    for (const candidate of this.contexts.values()) {
      const { ctx } = candidate;
      if (!candidate.live()) continue;
      try {
        const checklist = await readGoalChecklist(this.workspace(ctx), sessionIdentity(ctx));
        if (
          candidate.live() &&
          checklist.lanes.some((lane) => runIds.includes(lane.nativeRunId))
        )
          matches.push(candidate);
      } catch {
        // Missing or foreign session state cannot receive this event.
      }
    }
    // pi-subagents authenticates top-level sessionId on start/completion
    // lifecycle events. Never infer identity from nested child result content.
    const nativeSession = nativeTopLevelString(value, [
      "sessionId",
      "currentSessionId",
      "ownerSessionId",
    ]);
    if (nativeSession) {
      const sessionMatches = matches.filter(({ ctx, live }) => {
        if (!live()) return false;
        const identities = new Set([sessionIdentity(ctx)]);
        const manager = ctx.sessionManager as {
          getSessionId?: () => string | null;
        };
        try {
          const id = manager.getSessionId?.();
          if (id) identities.add(id);
        } catch {
          // A failed identity read cannot authenticate this event.
        }
        return identities.has(nativeSession);
      });
      return sessionMatches.length === 1 ? sessionMatches : [];
    }

    // Older lifecycle payloads may carry only a top-level runner cwd. It is a
    // usable discriminator only when it identifies exactly one goal workspace.
    const nativeWorkspace = nativeTopLevelString(value, [
      "cwd",
      "workspace",
      "projectRoot",
    ]);
    if (nativeWorkspace) {
      const workspaceMatches = matches.filter(
        ({ ctx, live }) =>
          live() && resolve(this.workspace(ctx)) === resolve(nativeWorkspace),
      );
      return workspaceMatches.length === 1 ? workspaceMatches : [];
    }

    if (matches.length <= 1) return matches;

    // A duplicated run ID with no authenticated discriminator is ambiguous.
    // Fail closed: no lane transition and no native evidence receipt.
    return [];
  }

  private async ownedGoal(ctx: ExtensionContext) {
    const goal = await readGoalSnapshot(
      this.workspace(ctx),
      sessionIdentity(ctx),
    );
    if (!goalBelongsToSession(goal.fields, sessionIdentity(ctx)))
      throw new Error("No /goal owned by the current Pi session.");
    return goal;
  }

  private noOwnedGoal(error: unknown): boolean {
    return (
      (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ||
      (error instanceof Error &&
        error.message === "No /goal owned by the current Pi session.")
    );
  }

  async status(
    ctx: ExtensionContext,
    fence?: Pick<GoalOperationFence, "live">,
  ): Promise<string> {
    const live = () => fence?.live() ?? true;
    if (!live()) return "Conductor inactive";
    let phase = "idle";
    let status = "none";
    let mustOpen = 0;
    let lanes = 0;
    let laneAttention = 0;
    let ledgerAttention = 0;
    let tracked = 0;
    let goalOwned = false;
    const workspace = this.workspace(ctx);
    try {
      const goal = await this.ownedGoal(ctx);
      if (!live()) return "Conductor inactive";
      goalOwned = true;
      const checklist = await readGoalChecklist(
        workspace,
        sessionIdentity(ctx),
      );
      if (!live()) return "Conductor inactive";
      phase = goal.phase;
      status = goal.status;
      mustOpen = checklist.items.filter(
        (item) => item.priority === "MUST" && item.status !== "PROVEN",
      ).length;
      lanes = checklist.lanes.filter((lane) =>
        ["running", "attention", "retry-planned"].includes(lane.state),
      ).length;
      laneAttention = checklist.lanes.filter(
        (lane) =>
          ["attention", "failed"].includes(lane.state) ||
          (lane.state === "terminal" && Boolean(lane.failureClass)),
      ).length;
    } catch (error) {
      if (!this.noOwnedGoal(error)) throw error;
      // No goal is a valid idle Conductor state.
    }
    const ledger = await readTaskLedger(workspace, sessionIdentity(ctx));
    if (!live()) return "Conductor inactive";
    if (ledger.blocked) ledgerAttention += 1;
    else {
      tracked = ledger.items.filter(
        (item) => !["handled", "cancelled"].includes(item.status),
      ).length;
      if (!goalOwned)
        mustOpen += ledger.items.filter(
          (item) => item.mode === "task" && item.status !== "handled",
        ).length;
      lanes += ledger.items.filter((item) =>
        ["dispatching", "attempted"].includes(item.status),
      ).length;
      ledgerAttention += ledger.items.filter((item) =>
        ["delivery-uncertain", "blocked"].includes(item.status),
      ).length;
    }
    const activeLaneCount = Math.max(lanes, this.scopedCount(this.activeRuns, ctx));
    const attentionCount = laneAttention + ledgerAttention;
    const idle =
      !goalOwned &&
      tracked === 0 &&
      mustOpen === 0 &&
      activeLaneCount === 0 &&
      attentionCount === 0;
    const summary = idle
      ? "Conductor idle · no active goal or queued work"
      : `goal:${phase}/${status} · must:${mustOpen} · lanes:${activeLaneCount} · queue:${tracked} · attention:${attentionCount}`;
    if (!live()) return summary;
    ctx.ui.setStatus(STATUS_KEY, summary);
    if (!live()) return summary;
    if (typeof ctx.ui.setWidget === "function")
      ctx.ui.setWidget("conductor", [
        summary,
        "Use /conductor <task>; Conductor routes goals, tools, skills, and native agents.",
      ]);
    if (!live()) return summary;
    this.pi.events?.emit?.(DEVELOPER_STATE_CHANGED_EVENT, {
      source: "conductor",
      reason: summary,
      sessionId: sessionIdentity(ctx),
      workspace,
    });
    return summary;
  }

  async command(args: string, ctx: ExtensionCommandContext): Promise<void> {
    let boundSummary: string;
    try {
      boundSummary = await this.bindContext(ctx);
    } catch (error) {
      ctx.ui.notify(
        `Conductor unavailable because its goal workspace binding is unavailable or invalid: ${String(error)}`,
        "warning",
      );
      return;
    }
    const fence = this.goalFence(ctx);
    if (!fence.live()) return;
    const value = args.trim();
    const action = value.toLowerCase();
    if (!value || action === "status" || action === "open") {
      ctx.ui.notify(boundSummary, "info");
      return;
    }
    if (action === "help") {
      ctx.ui.notify(
        "/conductor <task> · status · queued · add --paths=<globs> <task> · idea --paths=<globs> <text> · pause · resume · clear · fleet",
        "info",
      );
      return;
    }
    if (action === "clear") {
      await this.clear(ctx, fence);
      return;
    }
    if (action === "fleet") {
      ctx.ui.setEditorText("/subagents-fleet");
      ctx.ui.notify("Native FleetView command placed in the editor.", "info");
      return;
    }
    if (action === "pause" || action === "resume") {
      const goal = await this.ownedGoal(ctx);
      await transitionGoalPause(
        this.workspace(ctx),
        goal,
        sessionIdentity(ctx),
        action,
        `${action}d through Conductor`,
        fence.live,
      );
      this.requireLive(fence);
      await this.status(ctx, fence);
      return;
    }
    if (action === "queued" || action === "queue") {
      this.activateToolsFor("execute queued engineering tasks");
      await runDevelopCommand(
        this.pi,
        "queued",
        { ...ctx, cwd: this.workspace(ctx) },
        this.goalFence(ctx),
      );
      return;
    }
    const match = value.match(/^(add|idea)\s+--paths=([^\s]+)\s+(.+)$/s);
    if (match) {
      await this.addTask(
        ctx,
        match[3],
        match[1] === "idea",
        match[2].split(",").filter(Boolean),
        fence,
      );
      return;
    }
    if (/^(?:add|idea)\b/i.test(value)) {
      ctx.ui.notify(
        "Conductor add/idea requires --paths=<comma-separated-globs> followed by text.",
        "warning",
      );
      return;
    }
    this.activateToolsFor(value);
    await runDevelopCommand(
      this.pi,
      value,
      { ...ctx, cwd: this.workspace(ctx) },
      this.goalFence(ctx),
    );
  }

  async clear(
    ctx: ExtensionContext,
    fence: GoalOperationFence = this.goalFence(ctx),
  ): Promise<void> {
    const workspace = this.workspace(ctx);
    let clearedGoal = false;
    let goal: Awaited<ReturnType<typeof readGoalSnapshot>> | undefined;
    try {
      goal = await this.ownedGoal(ctx);
      this.requireLive(fence);
    } catch (error) {
      this.requireLive(fence);
      if (!this.noOwnedGoal(error)) throw error;
    }
    if (goal && !new Set(["achieved", "cleared", "impossible"]).has(goal.status)) {
      await withGoalMutationFence(fence.live, () =>
        updateGoalFields(
          this.workspace(ctx),
          goal.revision,
          {
            status: "cleared",
            last_gate: "conductor_clear",
            last_reason: "cleared by explicit Conductor command",
          },
          sessionIdentity(ctx),
          fence.live,
        ),
      );
      this.requireLive(fence);
      clearedGoal = true;
    }
    this.removeScope(ctx, true);
    ctx.ui.setStatus(STATUS_KEY, undefined);
    if (typeof ctx.ui.setWidget === "function")
      ctx.ui.setWidget("conductor", undefined);
    ctx.ui.notify(
      clearedGoal
        ? "Conductor cleared the owned goal and its session coordination state. Durable queued items were preserved."
        : "Conductor is already clear. Durable queued items were preserved.",
      "info",
    );
    this.pi.events?.emit?.(DEVELOPER_STATE_CHANGED_EVENT, {
      source: "conductor",
      reason: "clear",
      sessionId: sessionIdentity(ctx),
      workspace,
    });
  }

  async addTask(
    ctx: ExtensionContext,
    text: string,
    idea: boolean,
    allowedPaths: string[],
    fence: GoalOperationFence = this.goalFence(ctx),
  ): Promise<void> {
    this.requireLive(fence);
    if (allowedPaths.length === 0)
      throw new Error("Conductor tasks require at least one owned path.");
    const workspace = this.workspace(ctx);
    const id = taskId(text);
    let ownsGoal = true;
    try {
      await this.ownedGoal(ctx);
      this.requireLive(fence);
    } catch (error) {
      this.requireLive(fence);
      if (!this.noOwnedGoal(error)) throw error;
      ownsGoal = false;
    }
    if (!ownsGoal) {
      await enqueueTaskItem(workspace, sessionIdentity(ctx), {
        requestId: id,
        mode: idea ? "idea" : "task",
        payload: {
          summary: text,
          allowedPaths,
          provenance: "conductor",
        },
      }, { mutationAllowed: fence.live });
      this.requireLive(fence);
      await this.status(ctx, fence);
      return;
    }
    const checklist = await readGoalChecklist(workspace, sessionIdentity(ctx));
    this.requireLive(fence);
    await withGoalMutationFence(fence.live, () =>
      appendGoalTasks(
        workspace,
        checklist.revision,
        [
          {
            id,
            text,
            priority: idea ? "OPTIONAL" : "MUST",
            source: idea ? "derived" : "user",
            allowedPaths,
          },
        ],
        sessionIdentity(ctx),
        { mutationAllowed: fence.live },
      ),
    );
    this.requireLive(fence);
    const updatedChecklist = await readGoalChecklist(
      workspace,
      sessionIdentity(ctx),
    );
    this.requireLive(fence);
    const goal = await this.ownedGoal(ctx);
    this.requireLive(fence);
    await withGoalMutationFence(fence.live, () =>
      updateGoalFields(
        workspace,
        goal.revision,
        {
          checklist_revision: updatedChecklist.revision,
          last_gate: idea ? "conductor_idea" : "conductor_add",
          last_reason: `${idea ? "idea" : "task"} ${id} captured for the next safe parent boundary`,
        },
        sessionIdentity(ctx),
        fence.live,
      ),
    );
    this.requireLive(fence);
    await this.status(ctx, fence);
  }

  async laneEvent(
    ctx: ExtensionContext,
    input: ConductorInput,
    fence: GoalOperationFence = this.goalFence(ctx),
  ): Promise<void> {
    this.requireLive(fence);
    await this.ownedGoal(ctx);
    this.requireLive(fence);
    if (!input.taskId || !input.eventKey || !input.eventType)
      throw new Error("lane_event requires taskId, eventKey, and eventType.");
    if (
      input.promptArtifact &&
      input.promptDigest &&
      (await artifactDigest(
        resolve(this.workspace(ctx), input.promptArtifact),
      )) !== input.promptDigest
    )
      throw new Error("Lane prompt artifact digest does not match its bytes.");
    this.requireLive(fence);
    const checklist = await readGoalChecklist(
      this.workspace(ctx),
      sessionIdentity(ctx),
    );
    this.requireLive(fence);
    const event: LaneEvent = {
      eventKey: input.eventKey,
      taskId: input.taskId,
      type: input.eventType,
      ...(input.nativeRunId ? { nativeRunId: input.nativeRunId } : {}),
      ...(input.agent ? { agent: input.agent } : {}),
      ...(input.authority ? { authority: input.authority } : {}),
      ...(input.leaseId ? { leaseId: input.leaseId } : {}),
      ...(input.releaseLease === undefined
        ? {}
        : { releaseLease: input.releaseLease }),
      ...(input.worktree ? { worktree: input.worktree } : {}),
      ...(input.branch ? { branch: input.branch } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.thinking ? { thinking: input.thinking } : {}),
      ...(input.retryCap === undefined ? {} : { retryCap: input.retryCap }),
      ...(input.failureClass ? { failureClass: input.failureClass } : {}),
      ...(input.recovery ? { recovery: input.recovery } : {}),
      ...(input.handoffArtifact
        ? { handoffArtifact: input.handoffArtifact }
        : {}),
      ...(input.acceptedRevision === undefined
        ? {}
        : { acceptedRevision: input.acceptedRevision }),
      ...(input.promptArtifact ? { promptArtifact: input.promptArtifact } : {}),
      ...(input.promptDigest ? { promptDigest: input.promptDigest } : {}),
    };
    await withGoalMutationFence(fence.live, () =>
      updateGoalChecklist(
        this.workspace(ctx),
        checklist.revision,
        (current) => reduceLaneEvent(current, event),
        sessionIdentity(ctx),
        { mutationAllowed: fence.live },
      ),
    );
    this.requireLive(fence);
    // lane_event is agent-callable coordination state only. It must never mint
    // gate-trusted native receipts; those are emitted exclusively by Pi's native
    // subagent lifecycle handlers after their matching lane transition succeeds.
    await this.status(ctx, fence);
  }

  async tool(input: ConductorInput, ctx: ExtensionContext) {
    let boundSummary: string;
    try {
      boundSummary = await this.bindContext(ctx);
    } catch (error) {
      const summary = `Conductor unavailable because its goal workspace binding is unavailable or invalid: ${String(error)}`;
      if (input.action === "status") return { summary, unavailable: true };
      throw new Error(summary);
    }
    const fence = this.goalFence(ctx);
    if (!fence.live())
      throw new Error("The Conductor session has already shut down.");
    if (input.action === "status") return { summary: boundSummary };
    if (input.action === "route") {
      if (!input.text) throw new Error("route requires a task directive.");
      const activatedTools = this.activateToolsFor(input.text);
      await runDevelopCommand(
        this.pi,
        input.text,
        { ...ctx, cwd: this.workspace(ctx) } as ExtensionCommandContext,
        this.goalFence(ctx),
      );
      return {
        summary: `Conductor routed the canonical goal with ${activatedTools.length} selected tool(s).`,
        activatedTools,
      };
    }
    if (input.action === "clear") {
      await this.clear(ctx, fence);
      return { summary: "Conductor cleared safely; durable queue preserved." };
    }
    if (input.action === "pause" || input.action === "resume") {
      const goal = await this.ownedGoal(ctx);
      await transitionGoalPause(
        this.workspace(ctx),
        goal,
        sessionIdentity(ctx),
        input.action,
        `${input.action}d through Conductor tool`,
        fence.live,
      );
      this.requireLive(fence);
      return { summary: `Conductor ${input.action}d the owned goal.` };
    }
    if (input.action === "queue_list") {
      const ledger = await readTaskLedger(
        this.workspace(ctx),
        sessionIdentity(ctx),
      );
      return {
        summary: ledger.blocked
          ? "task-manager ledger is blocked for recovery"
          : `${ledger.items.length} durable queue item(s)`,
        ledger,
      };
    }
    if (input.action === "queue_enqueue") {
      if (!input.requestId || !input.queueMode || !input.text)
        throw new Error(
          "queue_enqueue requires requestId, queueMode, and text.",
        );
      const item = await enqueueTaskItem(
        this.workspace(ctx),
        sessionIdentity(ctx),
        {
          requestId: input.requestId,
          mode: input.queueMode as QueueMode,
          payload: { summary: input.text, provenance: "conductor" },
          dependsOn: input.dependsOn,
        },
        { mutationAllowed: fence.live },
      );
      this.requireLive(fence);
      await this.status(ctx, fence);
      return {
        summary: `${QUEUE_MODE_LABELS[input.queueMode]} item ${item.id} queued`,
        item,
      };
    }
    if (input.action === "queue_reconcile") {
      if (!input.itemId || !input.reconciliation || !input.reason)
        throw new Error(
          "queue_reconcile requires itemId, reconciliation, and reason.",
        );
      const item = await reconcileTaskItem(
        this.workspace(ctx),
        sessionIdentity(ctx),
        input.itemId,
        input.reconciliation,
        input.reason,
        { mutationAllowed: fence.live },
      );
      this.requireLive(fence);
      await this.status(ctx, fence);
      return { summary: `queue item ${item.id} is ${item.status}`, item };
    }
    if (input.action === "add_task" || input.action === "idea") {
      if (!input.text || !input.allowedPaths?.length)
        throw new Error(`${input.action} requires text and allowedPaths.`);
      await this.addTask(
        ctx,
        input.text,
        input.action === "idea",
        input.allowedPaths,
        fence,
      );
      return {
        summary: `${input.action} captured`,
        taskId: taskId(input.text),
      };
    }
    await this.laneEvent(ctx, input, fence);
    return { summary: "native lane receipt recorded" };
  }

  onNativeStarted(value: unknown): Promise<void> {
    return this.serialize(async () => {
      for (const { ctx, live } of await this.matchingContexts(value)) {
        if (!live()) continue;
        const key = nativeEventKey(value, "started");
        const matched = await this.reduceNative(ctx, value, "started", key, undefined, live);
        if (matched.length > 0) {
          if (!live()) continue;
          for (const runId of matched)
            this.activeRuns.add(this.scopedKey(ctx, runId));
          await this.recordNativeReceipt(ctx, key, "started", matched, live);
        }
        if (live()) await this.refresh(ctx, live);
      }
    });
  }

  onNativeComplete(value: unknown): Promise<void> {
    return this.serialize(async () => {
      for (const terminal of nativeTerminalRecords(value)) {
        for (const { ctx, live } of await this.matchingContexts(
          terminal.value,
          terminal.runIds,
        )) {
          const outcome = nativeTerminalOutcome(terminal.value);
          if (outcome === "nonterminal") continue;
          const failed = outcome === "failed";
          const lifecycle = failed ? "failed" : "terminal";
          const key = nativeEventKey(terminal.value, lifecycle);
          if (!live()) continue;
          for (const runId of terminal.runIds)
            this.activeRuns.delete(this.scopedKey(ctx, runId));
          const matched = await this.reduceNative(
            ctx,
            terminal.value,
            failed ? "failed" : "terminal",
            key,
            terminal.runIds,
            live,
          );
          // A delayed/foreign terminal event must not become trusted evidence
          // when the reducer rejects it (for example terminal-after-failed).
          if (matched.length)
            await this.recordNativeReceipt(
              ctx,
              key,
              failed ? "failed" : "complete",
              matched,
              live,
            );
          if (failed && matched.length > 0 && live())
            this.wakeOnce(
              ctx,
              `complete:${key}`,
              `Conductor detected a failed owned lane (${matched.join(", ")}). Inspect the native run, then recover only that task using its configured fallback/retry policy.`,
            );
          if (live()) await this.refresh(ctx, live);
        }
      }
    });
  }

  onNativeAttention(value: unknown): Promise<void> {
    return this.serialize(async () => {
      const runIds = nativeAttentionRunIds(value);
      for (const { ctx, live } of await this.matchingContexts(value, runIds)) {
        if (!live()) continue;
        const kind = nativeNoticeKind(value);
        if (kind === "active_long_running" || kind === "recovered") {
          if (live()) await this.refresh(ctx, live);
          continue;
        }
        const key = nativeEventKey(value, "attention");
        const matched = await this.reduceNative(
          ctx,
          value,
          "attention",
          key,
          runIds,
          live,
        );
        if (matched.length > 0) {
          await this.recordNativeReceipt(ctx, key, "attention", matched, live);
          if (!live()) continue;
          this.wakeOnce(
            ctx,
            `attention:${key}`,
            `Conductor received native attention for owned task ${matched.join(", ")}. Inspect /subagents-fleet; steer or resume once before relaunching a writer.`,
          );
        }
        if (live()) await this.refresh(ctx, live);
      }
    });
  }

  bindContext(ctx: ExtensionContext): Promise<string> {
    return this.serialize(async () => {
      const key = this.scopeKey(ctx);
      const liveSession = liveSessionIdentity(ctx);
      const sessionPrefix = `${liveSession}\u0000`;
      if (
        [...this.contexts.keys()].some(
          (candidate) => candidate.startsWith(sessionPrefix) && candidate !== key,
        )
      )
        this.purgeSessionScopes(liveSession, false);
      try {
        const capability = liveSessionCapability(ctx);
        const live = () =>
          authenticatesLiveSessionCapability(liveSession, capability);
        if (live()) this.contexts.set(key, { ctx, live });
        // Keep a live lease for a session with no goal yet: route/develop may
        // create its first goal after this binding. Native matching still
        // fails closed because it independently checks durable lane ownership.
        await this.ownedGoal(ctx);
      } catch {
        if (!this.contexts.get(key)?.live()) this.contexts.delete(key);
      }
      return this.status(ctx, this.goalFence(ctx));
    });
  }

  clearContext(ctx: ExtensionContext): Promise<void> {
    return this.serialize(async () => {
      this.removeScope(ctx, true);
      ctx.ui.setStatus(STATUS_KEY, undefined);
      if (typeof ctx.ui.setWidget === "function")
        ctx.ui.setWidget("conductor", undefined);
    });
  }

  private removeScope(ctx: ExtensionContext, removeBinding: boolean): void {
    this.purgeSessionScopes(liveSessionIdentity(ctx), removeBinding);
  }

  private purgeSessionScopes(session: string, removeBinding: boolean): void {
    const prefix = `${session}\u0000`;
    for (const key of [...this.contexts.keys()])
      if (key.startsWith(prefix)) this.contexts.delete(key);
    for (const collection of [this.activeRuns, this.wakeKeys])
      for (const value of [...collection])
        if (value.startsWith(prefix)) collection.delete(value);
    if (removeBinding) this.liveWorkspaceBindings.delete(session);
  }

  private purgeSessionScopesExcept(session: string, retainedScope: string): void {
    // A true workspace change intentionally retires the old context and every
    // fence captured from it. Only same-workspace publication stays live.
    const prefix = `${session}\u0000`;
    const retainedPrefix = `${retainedScope}\u0000`;
    for (const key of [...this.contexts.keys()])
      if (key.startsWith(prefix) && key !== retainedScope)
        this.contexts.delete(key);
    for (const collection of [this.activeRuns, this.wakeKeys])
      for (const value of [...collection])
        if (value.startsWith(prefix) && !value.startsWith(retainedPrefix))
          collection.delete(value);
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.transitionQueue.then(work, work);
    this.transitionQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async recordNativeReceipt(
    ctx: ExtensionContext,
    eventKey: string,
    status: string,
    // IDs are supplied exclusively by reduceNative after a matching persisted
    // lane accepted this exact lifecycle event. Never re-parse the native
    // payload here: it may contain unrelated IDs.
    runIds: readonly string[],
    live: () => boolean = () => true,
  ): Promise<void> {
    if (!live()) return;
    const sessionId = sessionIdentity(ctx);
    const goal = await this.ownedGoal(ctx);
    if (!live()) return;
    const goalId = goalIdentity(goal.fields);
    if (!goalId) return;
    let capability: object;
    try {
      capability = liveSessionCapability(ctx);
    } catch {
      return;
    }
    if (!authenticatesLiveSessionCapability(liveSessionIdentity(ctx), capability))
      return;
    const receipt = {
      eventKey,
      status,
      runIds,
      sessionId,
      liveSessionId: liveSessionIdentity(ctx),
      liveSessionCapability: capability,
      goalId,
      workspace: this.workspace(ctx),
      recordedAt: Date.now(),
    };
    this.pi.events.emit(CONDUCTOR_NATIVE_RECEIPT_EVENT, receipt);
    // Native lifecycle evidence is durable in the lane/checklist. This
    // runner-bound event supplies the matching live-session receipt bridge.
  }

  private async reduceNative(
    ctx: ExtensionContext,
    value: unknown,
    type: "started" | "attention" | "failed" | "terminal",
    eventKey: string,
    runIds = nativeRunIds(value),
    live: () => boolean = () => true,
  ): Promise<string[]> {
    if (!live()) return [];
    try {
      await this.ownedGoal(ctx);
      if (!live()) return [];
    } catch {
      return [];
    }
    const matched: string[] = [];
    for (const runId of runIds) {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const current = await readGoalChecklist(
          this.workspace(ctx),
          sessionIdentity(ctx),
        );
        if (!live()) return matched;
        const lane = current.lanes.find(
          (candidate) => candidate.nativeRunId === runId,
        );
        if (!lane || lane.eventKeys.includes(eventKey)) break;
        const reduced = reduceLaneEvent(current, {
          eventKey,
          taskId: lane.taskId,
          type,
          nativeRunId: runId,
          ...(type === "failed" ? { failureClass: "native-failure" } : {}),
        });
        // Reducers may intentionally ignore stale attention. Treat it as no
        // lifecycle transition and do not emit a receipt.
        if (reduced === current || reduced.revision === current.revision) break;
        const receiptStatus: GoalLane["nativeReceiptStatus"] =
          type === "terminal" ? "complete" : type;
        const updated = {
          ...reduced,
          lanes: reduced.lanes.map((candidate) =>
            candidate.nativeRunId === runId
              ? {
                  ...candidate,
                  nativeReceiptStatus: receiptStatus,
                  nativeReceiptEventKey: eventKey,
                }
              : candidate,
          ),
        };
        try {
          await withGoalMutationFence(live, () =>
            updateGoalChecklist(
              this.workspace(ctx),
              current.revision,
              () => updated,
              sessionIdentity(ctx),
            ),
          );
          if (!live()) return matched;
          matched.push(runId);
          break;
        } catch (error) {
          if (
            attempt < 7 &&
            error instanceof Error &&
            error.message.startsWith("Stale checklist revision:")
          )
            continue;
          throw error;
        }
      }
    }
    return matched;
  }

  private wakeOnce(ctx: ExtensionContext, key: string, content: string): void {
    const scoped = this.scopedKey(ctx, key);
    if (this.wakeKeys.has(scoped)) return;
    this.wakeKeys.add(scoped);
    const prefix = `${this.scopeKey(ctx)}\u0000`;
    const scopedWakeKeys = [...this.wakeKeys].filter((candidate) =>
      candidate.startsWith(prefix),
    );
    for (const expired of scopedWakeKeys.slice(0, -100))
      this.wakeKeys.delete(expired);
    ctx.ui.notify(content, "warning");
  }

  private async refresh(
    ctx: ExtensionContext,
    live: () => boolean = () => true,
  ): Promise<void> {
    await this.status(ctx, { live });
  }
}

export default function conductorExtension(pi: ExtensionAPI): void {
  const runtime = new ConductorRuntime(pi);

  pi.registerCommand("conductor", {
    description:
      "Coordinate a task, inspect status, manage queue/goal state, or open FleetView",
    handler: (args, ctx) => runtime.command(args, ctx),
  });

  pi.registerTool({
    name: "conductor",
    label: "Conductor",
    description:
      "Coordinate engineering work through the canonical goal, recommend relevant tools/skills/native agents, manage queue/goal state, and record lane receipts.",
    promptSnippet:
      "Use Conductor when durable multi-lane coordination is useful; installed tools remain available",
    promptGuidelines: [
      "Call conductor route for new executable work, status for inspection, and clear only on explicit user request.",
      "Conductor recommends tools and native-agent controls but never replaces canonical goal gates, task-manager state, or pi-subagents execution authority.",
    ],
    parameters: ConductorInputSchema,
    async execute(_id, input, _signal, _onUpdate, ctx) {
      const details = await runtime.tool(input, ctx);
      return {
        content: [{ type: "text", text: details.summary }],
        details,
      };
    },
  });

  // These listeners belong to the extension instance, not to any one session.
  // Each callback routes by durable lane ownership.
  pi.events.on(GOAL_WORKSPACE_BOUND_EVENT, (value) =>
    runtime.onGoalWorkspaceBound(value),
  );
  pi.events.on(NATIVE_STARTED, (value) => runtime.onNativeStarted(value));
  pi.events.on(NATIVE_COMPLETE, (value) => runtime.onNativeComplete(value));
  pi.events.on(NATIVE_FOREGROUND_COMPLETE, (value) =>
    runtime.onNativeComplete(value),
  );
  pi.events.on(NATIVE_CONTROL, (value) => runtime.onNativeAttention(value));

  pi.on("session_start", async (_event, ctx) => {
    activateLiveSessionCapability(ctx);
    try {
      await runtime.bindContext(ctx);
    } catch (error) {
      ctx.ui.notify(
        `Conductor unavailable because its goal workspace binding is unavailable or invalid: ${String(error)}`,
        "warning",
      );
    }
  });
  pi.on("agent_settled", async (_event, ctx) => {
    try {
      await runtime.bindContext(ctx);
    } catch {
      // A missing bound repository is already surfaced at startup and through
      // explicit status. Settled turns must not create unhandled rejections.
    }
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    retireLiveSessionCapability(ctx);
    await runtime.clearContext(ctx);
  });
}
