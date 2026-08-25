export const ORCHESTRATION_ACTIVITY_ENTRY =
  "pi-developer-orchestration-activity" as const;

export type OrchestrationActivityKind =
  | "agent"
  | "orchestrator"
  | "notification"
  | "handoff";

export type OrchestrationActivityTone =
  | "info"
  | "success"
  | "warning"
  | "error";

export type OrchestrationActivity = {
  version: 1;
  id: string;
  timestamp: number;
  kind: OrchestrationActivityKind;
  tone: OrchestrationActivityTone;
  summary: string;
  agent?: string;
  taskId?: string;
  runId?: string;
};

const SECRET_SHAPES =
  /(?:\bBearer\s+[A-Za-z0-9._~+/=-]{12,}|crsr_[A-Za-z0-9]{12,}|(?:sk|ghp|github_pat|glpat|xox[baprs])[-_][A-Za-z0-9_-]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/gi;

export function safeActivityText(value: unknown, maxLength = 180): string {
  const normalized = String(value ?? "")
    .replace(SECRET_SHAPES, "[redacted]")
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return "Activity update";
  return normalized.length <= maxLength
    ? normalized
    : `${normalized.slice(0, Math.max(1, maxLength - 1))}…`;
}

export function orchestrationActivityPriority(
  activity: OrchestrationActivity,
): number {
  if (activity.tone === "error" || activity.tone === "warning") return 4;
  if (activity.kind === "notification") return 3;
  if (activity.kind === "handoff" || activity.tone === "success") return 2;
  if (activity.kind === "orchestrator") return 1;
  return 0;
}

/** Retain a bounded activity set without letting routine chatter evict priority events. */
export function retainOrchestrationActivities(
  activities: readonly OrchestrationActivity[],
  limit = 12,
): OrchestrationActivity[] {
  return [...activities]
    .sort(
      (left, right) =>
        orchestrationActivityPriority(right) -
          orchestrationActivityPriority(left) ||
        right.timestamp - left.timestamp,
    )
    .slice(0, Math.max(0, limit))
    .sort((left, right) => left.timestamp - right.timestamp);
}

export function orchestrationActivities(
  entries: readonly unknown[],
  limit = 12,
): OrchestrationActivity[] {
  const records: OrchestrationActivity[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as {
      type?: unknown;
      customType?: unknown;
      data?: unknown;
    };
    if (
      candidate.type !== "custom" ||
      candidate.customType !== ORCHESTRATION_ACTIVITY_ENTRY ||
      !candidate.data ||
      typeof candidate.data !== "object"
    )
      continue;
    const data = candidate.data as Partial<OrchestrationActivity>;
    if (
      data.version !== 1 ||
      typeof data.id !== "string" ||
      typeof data.timestamp !== "number" ||
      !["agent", "orchestrator", "notification", "handoff"].includes(
        data.kind ?? "",
      ) ||
      !["info", "success", "warning", "error"].includes(data.tone ?? "") ||
      typeof data.summary !== "string"
    )
      continue;
    records.push({
      version: 1,
      id: data.id,
      timestamp: data.timestamp,
      kind: data.kind as OrchestrationActivityKind,
      tone: data.tone as OrchestrationActivityTone,
      summary: safeActivityText(data.summary),
      ...(typeof data.agent === "string"
        ? { agent: safeActivityText(data.agent, 80) }
        : {}),
      ...(typeof data.taskId === "string"
        ? { taskId: safeActivityText(data.taskId, 100) }
        : {}),
      ...(typeof data.runId === "string"
        ? { runId: safeActivityText(data.runId, 100) }
        : {}),
    });
  }
  return retainOrchestrationActivities(records, limit);
}
