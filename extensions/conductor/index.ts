import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { transitionGoalPause } from "../goal/index.ts";
import {
  appendGoalTasks,
  artifactDigest,
  readGoalChecklist,
  readGoalSnapshot,
  updateGoalChecklist,
  updateGoalFields,
} from "../goal/state.ts";
import {
  CONDUCTOR_NATIVE_RECEIPT_EVENT,
  goalBelongsToSession,
  goalIdentity,
  GOAL_WORKSPACE_BOUND_EVENT,
  goalWorkspaceBinding,
  type GoalWorkspaceBindingRecord,
  sessionIdentity,
} from "../shared/continuation.ts";
import {
  ORCHESTRATION_ACTIVITY_ENTRY,
  safeActivityText,
  type OrchestrationActivityKind,
  type OrchestrationActivityTone,
} from "../shared/orchestration-activity.ts";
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

function taskId(text: string): string {
  return `task-${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;
}

function nativeEventKey(value: unknown): string {
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["eventKey", "runId", "id", "asyncDir", "requestId"])
      if (typeof record[key] === "string") return record[key];
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = String(value);
  }
  return createHash("sha256").update(serialized).digest("hex").slice(0, 20);
}

function nativeRunIds(value: unknown, depth = 0): string[] {
  if (depth > 5 || value === null || value === undefined) return [];
  if (Array.isArray(value))
    return [...new Set(value.flatMap((item) => nativeRunIds(item, depth + 1)))];
  if (typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  const ids: string[] = [];
  for (const [key, candidate] of Object.entries(record)) {
    if (
      (key === "runId" || (key === "id" && depth === 0)) &&
      typeof candidate === "string"
    )
      ids.push(candidate);
    else if (key === "runIds" && Array.isArray(candidate))
      ids.push(
        ...candidate.filter((item): item is string => typeof item === "string"),
      );
    else ids.push(...nativeRunIds(candidate, depth + 1));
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

function nativeAgents(value: unknown, depth = 0): string[] {
  if (depth > 5 || value === null || value === undefined) return [];
  if (Array.isArray(value))
    return [...new Set(value.flatMap((item) => nativeAgents(item, depth + 1)))];
  if (typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  const agents: string[] = [];
  for (const [key, candidate] of Object.entries(record)) {
    if (key === "agent" && typeof candidate === "string") agents.push(candidate);
    else if (key === "agents" && Array.isArray(candidate))
      agents.push(
        ...candidate.filter((item): item is string => typeof item === "string"),
      );
    else agents.push(...nativeAgents(candidate, depth + 1));
  }
  return [...new Set(agents.map((agent) => safeActivityText(agent, 80)))];
}

function nativeMessage(value: unknown): string {
  if (!value || typeof value !== "object") return "Native subagent update";
  const record = value as Record<string, unknown>;
  const nested = [record.notice, record.event].filter(
    (candidate): candidate is Record<string, unknown> =>
      Boolean(candidate && typeof candidate === "object"),
  );
  for (const candidate of [record, ...nested])
    for (const key of ["message", "signal", "reason", "summary", "taskPreview"])
      if (typeof candidate[key] === "string")
        return safeActivityText(candidate[key]);
  return "Native subagent update";
}

function nativeFailed(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const state = typeof record.state === "string" ? record.state : "";
  return (
    record.ok === false ||
    record.success === false ||
    record.interrupted === true ||
    record.stopped === true ||
    record.timedOut === true ||
    (typeof record.exitCode === "number" && record.exitCode !== 0) ||
    [
      "failed",
      "stopped",
      "paused",
      "timed_out",
      "cancelled",
      "aborted",
    ].includes(state) ||
    record.status === "failed" ||
    typeof record.error === "string"
  );
}

class ConductorRuntime {
  private readonly activeRuns = new Set<string>();
  private readonly attention = new Set<string>();
  private readonly wakeKeys = new Set<string>();
  private readonly liveWorkspaceBindings = new Map<
    string,
    GoalWorkspaceBindingRecord
  >();
  private currentContext: ExtensionContext | undefined;
  private transitionQueue: Promise<void> = Promise.resolve();
  private readonly pi: ExtensionAPI;

  constructor(pi: ExtensionAPI) {
    this.pi = pi;
  }

  private recordActivity(
    kind: OrchestrationActivityKind,
    tone: OrchestrationActivityTone,
    summary: string,
    details: { agent?: string; taskId?: string; runId?: string } = {},
  ): void {
    this.pi.appendEntry(ORCHESTRATION_ACTIVITY_ENTRY, {
      version: 1,
      id: randomUUID(),
      timestamp: Date.now(),
      kind,
      tone,
      summary: safeActivityText(summary),
      ...(details.agent
        ? { agent: safeActivityText(details.agent, 80) }
        : {}),
      ...(details.taskId
        ? { taskId: safeActivityText(details.taskId, 100) }
        : {}),
      ...(details.runId
        ? { runId: safeActivityText(details.runId, 100) }
        : {}),
    });
  }

  private workspace(ctx: ExtensionContext): string {
    const currentSession = sessionIdentity(ctx);
    const live = this.liveWorkspaceBindings.get(currentSession);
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
      !record.requestId
    )
      return;
    this.liveWorkspaceBindings.set(record.sessionId, {
      version: 1,
      sessionId: record.sessionId,
      workspace: record.workspace,
      requestId: record.requestId,
    });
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

  async status(ctx: ExtensionContext): Promise<string> {
    let phase = "idle";
    let status = "none";
    let mustOpen = 0;
    let lanes = 0;
    let ledgerAttention = 0;
    let goalOwned = false;
    const workspace = this.workspace(ctx);
    try {
      const goal = await this.ownedGoal(ctx);
      goalOwned = true;
      const checklist = await readGoalChecklist(
        workspace,
        sessionIdentity(ctx),
      );
      phase = goal.phase;
      status = goal.status;
      mustOpen = checklist.items.filter(
        (item) => item.priority === "MUST" && item.status !== "PROVEN",
      ).length;
      lanes = checklist.lanes.filter((lane) =>
        ["running", "attention", "retry-planned"].includes(lane.state),
      ).length;
    } catch {
      // No goal is a valid idle Conductor state.
    }
    const ledger = await readTaskLedger(workspace, sessionIdentity(ctx));
    if (ledger.blocked) ledgerAttention += 1;
    else {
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
    const summary = `goal:${phase}/${status} · must:${mustOpen} · lanes:${Math.max(lanes, this.activeRuns.size)} · attention:${this.attention.size + ledgerAttention}`;
    ctx.ui.setStatus(STATUS_KEY, summary);
    if (typeof ctx.ui.setWidget === "function")
      ctx.ui.setWidget("conductor", [
        `Conductor · ${summary}`,
        "Use /conductor add --paths=src/** <task>; use /subagents-fleet for native lane control.",
      ]);
    this.pi.events?.emit?.(DEVELOPER_STATE_CHANGED_EVENT, {
      source: "conductor",
      reason: summary,
      sessionId: sessionIdentity(ctx),
      workspace,
    });
    return summary;
  }

  async command(args: string, ctx: ExtensionCommandContext): Promise<void> {
    await this.bindContext(ctx);
    const value = args.trim();
    if (!value || value === "status" || value === "open") {
      const summary = await this.status(ctx);
      ctx.ui.notify(
        `${summary}. Native transcripts, steering, stop, and resume remain in /subagents-fleet.`,
        "info",
      );
      return;
    }
    if (value === "pause" || value === "resume") {
      const goal = await this.ownedGoal(ctx);
      await transitionGoalPause(
        this.workspace(ctx),
        goal,
        sessionIdentity(ctx),
        value,
        `${value}d through Conductor`,
      );
      await this.status(ctx);
      return;
    }
    const match = value.match(/^(add|idea)\s+--paths=([^\s]+)\s+(.+)$/s);
    if (!match) {
      ctx.ui.notify(
        "Usage: /conductor status|open|add --paths=src/**,test/** <task>|idea --paths=docs/** <text>|pause|resume",
        "warning",
      );
      return;
    }
    await this.addTask(
      ctx,
      match[3],
      match[1] === "idea",
      match[2].split(",").filter(Boolean),
    );
  }

  async addTask(
    ctx: ExtensionContext,
    text: string,
    idea: boolean,
    allowedPaths: string[],
  ): Promise<void> {
    if (allowedPaths.length === 0)
      throw new Error("Conductor tasks require at least one owned path.");
    const workspace = this.workspace(ctx);
    const id = taskId(text);
    try {
      await this.ownedGoal(ctx);
    } catch {
      await enqueueTaskItem(workspace, sessionIdentity(ctx), {
        requestId: id,
        mode: idea ? "idea" : "task",
        payload: {
          summary: text,
          allowedPaths,
          provenance: "conductor",
        },
      });
      this.recordActivity(
        "orchestrator",
        "info",
        `Conductor queued ${idea ? "idea" : "task"}: ${text}`,
        { taskId: id },
      );
      await this.status(ctx);
      return;
    }
    const checklist = await readGoalChecklist(workspace, sessionIdentity(ctx));
    await appendGoalTasks(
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
    );
    const updatedChecklist = await readGoalChecklist(
      workspace,
      sessionIdentity(ctx),
    );
    const goal = await this.ownedGoal(ctx);
    await updateGoalFields(
      workspace,
      goal.revision,
      {
        checklist_revision: updatedChecklist.revision,
        last_gate: idea ? "conductor_idea" : "conductor_add",
        last_reason: `${idea ? "idea" : "task"} ${id} captured for the next safe parent boundary`,
      },
      sessionIdentity(ctx),
    );
    this.recordActivity(
      "orchestrator",
      "info",
      `Conductor attached ${idea ? "idea" : "task"} to the active goal: ${text}`,
      { taskId: id },
    );
    this.pi.sendMessage(
      {
        customType: "conductor-cue",
        content: `Conductor captured ${id}: ${text}. Reconcile it at the next safe parent boundary; do not interrupt active writer ownership.`,
        display: true,
      },
      { deliverAs: "followUp", triggerTurn: true },
    );
    await this.status(ctx);
  }

  async laneEvent(ctx: ExtensionContext, input: ConductorInput): Promise<void> {
    await this.ownedGoal(ctx);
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
    const checklist = await readGoalChecklist(
      this.workspace(ctx),
      sessionIdentity(ctx),
    );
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
    await updateGoalChecklist(
      this.workspace(ctx),
      checklist.revision,
      (current) => reduceLaneEvent(current, event),
      sessionIdentity(ctx),
    );
    this.recordActivity(
      input.eventType === "accepted" || input.eventType === "terminal"
        ? "handoff"
        : "orchestrator",
      input.eventType === "failed"
        ? "error"
        : input.eventType === "attention" || input.eventType === "retry-planned"
          ? "warning"
          : input.eventType === "accepted" || input.eventType === "terminal"
            ? "success"
            : "info",
      `${input.agent ?? "Conductor"} reported ${input.eventType} for ${input.taskId}`,
      {
        agent: input.agent,
        taskId: input.taskId,
        runId: input.nativeRunId,
      },
    );
    // lane_event is agent-callable coordination state only. It must never mint
    // gate-trusted native receipts; those are emitted exclusively by Pi's native
    // subagent lifecycle handlers after their matching lane transition succeeds.
    await this.status(ctx);
  }

  async tool(input: ConductorInput, ctx: ExtensionContext) {
    await this.bindContext(ctx);
    if (input.action === "status") {
      const summary = await this.status(ctx);
      return { summary };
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
      );
      await this.status(ctx);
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
      );
      await this.status(ctx);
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
      );
      return {
        summary: `${input.action} captured`,
        taskId: taskId(input.text),
      };
    }
    await this.laneEvent(ctx, input);
    return { summary: "native lane receipt recorded" };
  }

  private async agentsForTasks(taskIds: readonly string[]): Promise<string[]> {
    const ctx = this.currentContext;
    if (!ctx || taskIds.length === 0) return [];
    try {
      const checklist = await readGoalChecklist(
        this.workspace(ctx),
        sessionIdentity(ctx),
      );
      return [
        ...new Set(
          checklist.lanes
            .filter(
              (lane) =>
                (taskIds.includes(lane.taskId) ||
                  taskIds.includes(lane.nativeRunId)) &&
                lane.agent,
            )
            .map((lane) => lane.agent),
        ),
      ];
    } catch {
      return [];
    }
  }

  onNativeStarted(value: unknown): Promise<void> {
    return this.serialize(async () => {
      if (!(await this.hasOwnedGoal())) return;
      const key = nativeEventKey(value);
      const matched = await this.reduceNative(value, "started", key);
      if (matched.length > 0) {
        this.activeRuns.add(key);
        await this.recordNativeReceipt(key, "started", matched);
        const agents = nativeAgents(value);
        if (agents.length === 0)
          agents.push(...(await this.agentsForTasks(matched)));
        this.recordActivity(
          "agent",
          "info",
          `${agents.join(", ") || "Subagent"} started ${matched.join(", ")}`,
          {
            agent: agents[0],
            taskId: matched[0],
            runId: nativeRunIds(value)[0],
          },
        );
      }
      await this.refresh();
    });
  }

  onNativeComplete(value: unknown): Promise<void> {
    return this.serialize(async () => {
      if (!(await this.hasOwnedGoal())) return;
      const key = nativeEventKey(value);
      this.activeRuns.delete(key);
      const failed = nativeFailed(value);
      const matched = await this.reduceNative(
        value,
        failed ? "failed" : "terminal",
        key,
      );
      // A delayed/foreign terminal event must not become trusted evidence when
      // the reducer rejects it (for example terminal-after-failed).
      if (matched.length) {
        await this.recordNativeReceipt(
          key,
          failed ? "failed" : "complete",
          matched,
        );
        const agents = nativeAgents(value);
        if (agents.length === 0)
          agents.push(...(await this.agentsForTasks(matched)));
        this.recordActivity(
          failed ? "notification" : "handoff",
          failed ? "error" : "success",
          failed
            ? `${agents.join(", ") || "Subagent"} failed ${matched.join(", ")}: ${nativeMessage(value)}`
            : `${agents.join(", ") || "Subagent"} completed ${matched.join(", ")} and returned its handoff`,
          {
            agent: agents[0],
            taskId: matched[0],
            runId: nativeRunIds(value)[0],
          },
        );
      }
      if (failed && matched.length > 0) {
        this.attention.add(key);
        this.wakeOnce(
          `complete:${key}`,
          `Conductor detected a failed owned lane (${matched.join(", ")}). Inspect the native run, then recover only that task using its configured fallback/retry policy.`,
        );
      }
      await this.refresh();
    });
  }

  onNativeAttention(value: unknown): Promise<void> {
    return this.serialize(async () => {
      if (!(await this.hasOwnedGoal())) return;
      const kind = nativeNoticeKind(value);
      if (kind === "active_long_running" || kind === "recovered") {
        await this.refresh();
        return;
      }
      const key = nativeEventKey(value);
      const matched = await this.reduceNative(value, "attention", key);
      if (matched.length > 0) {
        this.attention.add(key);
        await this.recordNativeReceipt(key, "attention", matched);
        const agents = nativeAgents(value);
        if (agents.length === 0)
          agents.push(...(await this.agentsForTasks(matched)));
        this.recordActivity(
          "notification",
          "warning",
          `${agents.join(", ") || "Subagent"} → orchestrator: ${nativeMessage(value)}`,
          {
            agent: agents[0],
            taskId: matched[0],
            runId: nativeRunIds(value)[0],
          },
        );
        this.wakeOnce(
          `attention:${key}`,
          `Conductor received native attention for owned task ${matched.join(", ")}. Inspect /subagents-fleet; steer or resume once before relaunching a writer.`,
        );
      }
      await this.refresh();
    });
  }

  bindContext(ctx: ExtensionContext): Promise<void> {
    return this.serialize(async () => {
      const scopeChanged =
        !this.currentContext ||
        sessionIdentity(this.currentContext) !== sessionIdentity(ctx) ||
        resolve(this.currentContext.cwd) !== resolve(ctx.cwd);
      if (scopeChanged) {
        this.activeRuns.clear();
        this.attention.clear();
        this.wakeKeys.clear();
      }
      try {
        await this.ownedGoal(ctx);
        this.currentContext = ctx;
      } catch {
        this.currentContext = undefined;
      }
      await this.status(ctx);
    });
  }

  clearContext(): Promise<void> {
    return this.serialize(async () => {
      this.currentContext = undefined;
      this.activeRuns.clear();
      this.attention.clear();
      this.wakeKeys.clear();
      this.liveWorkspaceBindings.clear();
    });
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.transitionQueue.then(work, work);
    this.transitionQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async hasOwnedGoal(): Promise<boolean> {
    if (!this.currentContext) return false;
    try {
      await this.ownedGoal(this.currentContext);
      return true;
    } catch {
      return false;
    }
  }

  private async recordNativeReceipt(
    eventKey: string,
    status: string,
    // IDs are supplied exclusively by reduceNative after a matching persisted
    // lane accepted this exact lifecycle event. Never re-parse the native
    // payload here: it may contain unrelated IDs.
    runIds: readonly string[],
  ): Promise<void> {
    const ctx = this.currentContext;
    const sessionId = ctx ? sessionIdentity(ctx) : "";
    const goal = ctx ? await this.ownedGoal(ctx) : undefined;
    const goalId = goal ? goalIdentity(goal.fields) : "";
    if (!goalId) return;
    const receipt = {
      eventKey,
      status,
      runIds,
      sessionId,
      goalId,
      recordedAt: Date.now(),
    };
    this.pi.events.emit(CONDUCTOR_NATIVE_RECEIPT_EVENT, receipt);
    this.pi.appendEntry("conductor-native-receipt", receipt);
  }

  private async reduceNative(
    value: unknown,
    type: "started" | "attention" | "failed" | "terminal",
    eventKey: string,
  ): Promise<string[]> {
    const ctx = this.currentContext;
    if (!ctx) return [];
    try {
      await this.ownedGoal(ctx);
    } catch {
      return [];
    }
    const matched: string[] = [];
    const runIds = nativeRunIds(value);
    for (const runId of runIds) {
      const current = await readGoalChecklist(
        this.workspace(ctx),
        sessionIdentity(ctx),
      );
      const lane = current.lanes.find(
        (candidate) => candidate.nativeRunId === runId,
      );
      if (!lane || lane.eventKeys.includes(eventKey)) continue;
      const updated = reduceLaneEvent(current, {
        eventKey,
        taskId: lane.taskId,
        type,
        nativeRunId: runId,
        ...(type === "failed" ? { failureClass: "native-failure" } : {}),
      });
      // Reducers may intentionally ignore stale attention. Treat it as no
      // lifecycle transition and do not emit a receipt.
      if (updated === current || updated.revision === current.revision)
        continue;
      await updateGoalChecklist(
        this.workspace(ctx),
        current.revision,
        () => updated,
        sessionIdentity(ctx),
      );
      matched.push(runId);
    }
    return matched;
  }

  private wakeOnce(key: string, content: string): void {
    if (this.wakeKeys.has(key)) return;
    this.wakeKeys.add(key);
    this.pi.sendMessage(
      { customType: "conductor-attention", content, display: true },
      { deliverAs: "followUp", triggerTurn: true },
    );
  }

  private async refresh(): Promise<void> {
    if (this.currentContext) await this.status(this.currentContext);
  }
}

export default function conductorExtension(pi: ExtensionAPI): void {
  const runtime = new ConductorRuntime(pi);

  pi.registerCommand("conductor", {
    description:
      "Show goal/lane status or append work without replacing native FleetView controls",
    handler: (args, ctx) => runtime.command(args, ctx),
  });

  pi.registerTool({
    name: "conductor",
    label: "Conductor",
    description:
      "Append immutable goal tasks and record native lane/recovery receipts. Pi-subagents remains the executor and control channel.",
    promptSnippet:
      "Update the active goal checklist or link a native subagent lane",
    promptGuidelines: [
      "Use conductor to append mid-flight goal tasks and lane receipts; never invent a second run or mission store.",
      "Use native /subagents-fleet, subagent, and subagent_supervisor controls for execution, steering, stop, resume, and decisions.",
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

  const unsubscribers = [
    pi.events.on(GOAL_WORKSPACE_BOUND_EVENT, (value) =>
      runtime.onGoalWorkspaceBound(value),
    ),
    pi.events.on(NATIVE_STARTED, (value) => runtime.onNativeStarted(value)),
    pi.events.on(NATIVE_COMPLETE, (value) => runtime.onNativeComplete(value)),
    pi.events.on(NATIVE_FOREGROUND_COMPLETE, (value) =>
      runtime.onNativeComplete(value),
    ),
    pi.events.on(NATIVE_CONTROL, (value) => runtime.onNativeAttention(value)),
  ];

  pi.on("session_start", (_event, ctx) => runtime.bindContext(ctx));
  pi.on("agent_settled", (_event, ctx) => runtime.bindContext(ctx));
  pi.on("session_shutdown", async () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
    await runtime.clearContext();
  });
}
