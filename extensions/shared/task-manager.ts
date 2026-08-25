import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { goalSessionKey, goalWorkspaceRoot } from "./continuation.ts";
import { withFileLock } from "./file-lock.ts";

export const QUEUE_MODE_LABELS = {
  prompt: "Ask now",
  steer: "Guide current turn",
  "follow-up": "After current work",
  task: "Track as work",
  idea: "Save for later",
  control: "Pause or stop",
} as const;

export type QueueMode = keyof typeof QUEUE_MODE_LABELS;
export type TaskItemStatus =
  | "queued"
  | "dispatching"
  | "attempted"
  | "delivery-uncertain"
  | "promoted"
  | "acknowledged"
  | "handled"
  | "cancelled"
  | "blocked";

export type TaskPayload = {
  schemaVersion: 1;
  summary: string;
  target?: string;
  allowedPaths?: string[];
  acceptance?: string[];
  provenance?: string;
  confirmed?: boolean;
  redacted?: boolean;
};

export type TaskItem = {
  id: string;
  requestId: string;
  mode: string;
  label: string;
  payload: TaskPayload;
  payloadDigest: string;
  dependsOn: string[];
  status: TaskItemStatus;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  lastAttemptAt?: string;
  attemptedAt?: string;
  lastReason?: string;
};

export type TaskLedger = {
  schemaVersion: 1;
  revision: number;
  sessionKey: string;
  items: TaskItem[];
  blocked?: {
    reason: "corrupt-ledger";
    path: string;
    message: string;
  };
};

export type EnqueueTaskInput = {
  requestId: string;
  mode: QueueMode;
  payload: Record<string, unknown>;
  dependsOn?: string[];
};

export type DispatchStage =
  | "before-dispatch"
  | "after-dispatch"
  | "after-receipt";

export type DispatchOptions = {
  now?: () => number;
  fault?: (stage: DispatchStage) => void;
  mutationAllowed?: () => boolean;
};

const MODE_SET = new Set<QueueMode>(
  Object.keys(QUEUE_MODE_LABELS) as QueueMode[],
);
const STATUS_SET = new Set<TaskItemStatus>([
  "queued",
  "dispatching",
  "attempted",
  "delivery-uncertain",
  "promoted",
  "acknowledged",
  "handled",
  "cancelled",
  "blocked",
]);
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const READY_DEPENDENCY_STATES = new Set<TaskItemStatus>([
  "acknowledged",
  "handled",
]);

class CorruptLedgerError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(message);
    this.path = path;
  }
}

function nowIso(now: () => number): string {
  return new Date(now()).toISOString();
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function truncate(value: string, maximum: number): string {
  return value.length <= maximum ? value : value.slice(0, maximum);
}

function sanitizeText(value: string, maximum: number): {
  text: string;
  redacted: boolean;
} {
  let text = value;
  text = text.replace(
    /\bAuthorization\s*:\s*(?:Basic|Bearer)\s+[^\s,;]+/gi,
    "Authorization: [REDACTED]",
  );
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, "Bearer [REDACTED]");
  text = text.replace(/\bsk-[A-Za-z0-9_-]{6,}\b/gi, "[REDACTED]");
  text = text.replace(
    /\b(?:ghp|github_pat|glpat|xox[baprs])_[A-Za-z0-9_-]{8,}\b/gi,
    "[REDACTED]",
  );
  text = text.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]");
  text = text.replace(
    /\bAWS_(?:SECRET_ACCESS_KEY|SESSION_TOKEN)\s*[:=]\s*["']?[A-Za-z0-9/+=_-]{16,}["']?/gi,
    "AWS_[REDACTED]",
  );
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
    "[REDACTED]",
  );
  text = text.replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    "[REDACTED PRIVATE KEY]",
  );
  text = text.replace(
    /\b(api[_-]?key|access[_-]?token|auth[_-]?token|password)\s*[:=]\s*[^\s,;]+/gi,
    "$1=[REDACTED]",
  );
  const bounded = truncate(text, maximum);
  return { text: bounded, redacted: bounded !== value };
}

export function minimizeTaskPayload(
  value: Record<string, unknown>,
): TaskPayload {
  const summaryValue =
    typeof value.summary === "string" ? value.summary.trim() : "";
  if (!summaryValue) throw new Error("A non-empty task summary is required.");
  const summary = sanitizeText(summaryValue, 512);
  const payload: TaskPayload = {
    schemaVersion: 1,
    summary: summary.text,
  };
  let redacted = summary.redacted;

  if (typeof value.target === "string" && value.target.trim()) {
    const target = sanitizeText(value.target.trim(), 256);
    payload.target = target.text;
    redacted ||= target.redacted;
  }
  if (Array.isArray(value.allowedPaths)) {
    payload.allowedPaths = value.allowedPaths
      .filter((item): item is string => typeof item === "string")
      .slice(0, 20)
      .map((item) => sanitizeText(item.trim(), 256).text)
      .filter(Boolean);
    if (value.allowedPaths.length > 20) redacted = true;
  }
  if (Array.isArray(value.acceptance)) {
    payload.acceptance = value.acceptance
      .filter((item): item is string => typeof item === "string")
      .slice(0, 10)
      .map((item) => sanitizeText(item.trim(), 512).text)
      .filter(Boolean);
    if (value.acceptance.length > 10) redacted = true;
  }
  if (typeof value.provenance === "string" && value.provenance.trim()) {
    const provenance = sanitizeText(value.provenance.trim(), 256);
    payload.provenance = provenance.text;
    redacted ||= provenance.redacted;
  }
  if (value.confirmed === true) payload.confirmed = true;
  if (redacted) payload.redacted = true;
  return payload;
}

export function taskLedgerPath(cwd: string, currentSession: string): string {
  if (!currentSession.trim())
    throw new Error("A stable Pi session identity is required for task state.");
  return join(
    goalWorkspaceRoot(cwd),
    ".pi",
    "developer",
    "sessions",
    goalSessionKey(currentSession),
    "ledger.json",
  );
}

function emptyLedger(currentSession: string): TaskLedger {
  return {
    schemaVersion: 1,
    revision: 0,
    sessionKey: goalSessionKey(currentSession),
    items: [],
  };
}

function exactKeys(value: object, allowed: readonly string[]): boolean {
  const allow = new Set(allowed);
  return Object.keys(value).every((key) => allow.has(key));
}

function safePersistedText(value: unknown, maximum: number): value is string {
  if (typeof value !== "string" || !value || value.length > maximum)
    return false;
  return sanitizeText(value, maximum).text === value;
}

function validPersistedPayload(value: unknown): value is TaskPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const payload = value as Partial<TaskPayload>;
  if (
    !exactKeys(payload, [
      "schemaVersion",
      "summary",
      "target",
      "allowedPaths",
      "acceptance",
      "provenance",
      "confirmed",
      "redacted",
    ]) ||
    payload.schemaVersion !== 1 ||
    !safePersistedText(payload.summary, 512)
  )
    return false;
  if (
    payload.target !== undefined &&
    !safePersistedText(payload.target, 256)
  )
    return false;
  if (
    payload.provenance !== undefined &&
    !safePersistedText(payload.provenance, 256)
  )
    return false;
  if (
    payload.allowedPaths !== undefined &&
    (!Array.isArray(payload.allowedPaths) ||
      payload.allowedPaths.length > 20 ||
      payload.allowedPaths.some((item) => !safePersistedText(item, 256)))
  )
    return false;
  if (
    payload.acceptance !== undefined &&
    (!Array.isArray(payload.acceptance) ||
      payload.acceptance.length > 10 ||
      payload.acceptance.some((item) => !safePersistedText(item, 512)))
  )
    return false;
  return (
    (payload.confirmed === undefined || typeof payload.confirmed === "boolean") &&
    (payload.redacted === undefined || typeof payload.redacted === "boolean")
  );
}

function decodeLedger(path: string, value: string): TaskLedger {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new CorruptLedgerError(
      path,
      `Corrupt task ledger JSON is unreadable: ${String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== "object")
    throw new CorruptLedgerError(path, "Task ledger root is not an object.");
  const ledger = parsed as Partial<TaskLedger>;
  if (
    !exactKeys(ledger, ["schemaVersion", "revision", "sessionKey", "items"]) ||
    ledger.schemaVersion !== 1 ||
    !Number.isInteger(ledger.revision) ||
    typeof ledger.sessionKey !== "string" ||
    !Array.isArray(ledger.items)
  )
    throw new CorruptLedgerError(path, "Task ledger header is invalid.");
  for (const item of ledger.items) {
    if (
      !item ||
      typeof item !== "object" ||
      !exactKeys(item, [
        "id",
        "requestId",
        "mode",
        "label",
        "payload",
        "payloadDigest",
        "dependsOn",
        "status",
        "attempts",
        "createdAt",
        "updatedAt",
        "lastAttemptAt",
        "attemptedAt",
        "lastReason",
      ]) ||
      typeof item.id !== "string" ||
      !REQUEST_ID.test(item.id) ||
      typeof item.requestId !== "string" ||
      !REQUEST_ID.test(item.requestId) ||
      typeof item.mode !== "string" ||
      !item.mode.trim() ||
      typeof item.label !== "string" ||
      !item.label.trim() ||
      !STATUS_SET.has(item.status) ||
      !Array.isArray(item.dependsOn) ||
      item.dependsOn.some((dependency) => typeof dependency !== "string") ||
      typeof item.payloadDigest !== "string" ||
      !/^[0-9a-f]{64}$/.test(item.payloadDigest) ||
      !validPersistedPayload(item.payload) ||
      !Number.isInteger(item.attempts) ||
      item.attempts < 0 ||
      !Number.isFinite(Date.parse(item.createdAt)) ||
      !Number.isFinite(Date.parse(item.updatedAt)) ||
      (item.lastAttemptAt !== undefined &&
        !Number.isFinite(Date.parse(item.lastAttemptAt))) ||
      (item.attemptedAt !== undefined &&
        !Number.isFinite(Date.parse(item.attemptedAt))) ||
      (item.lastReason !== undefined &&
        !safePersistedText(item.lastReason, 512))
    )
      throw new CorruptLedgerError(path, "Task ledger contains an invalid item.");
  }
  try {
    validateTaskGraph(ledger.items);
  } catch (error) {
    throw new CorruptLedgerError(
      path,
      `Corrupt task ledger dependency graph: ${String(error)}`,
    );
  }
  return ledger as TaskLedger;
}

async function readLedgerStrict(
  cwd: string,
  currentSession: string,
): Promise<TaskLedger> {
  const path = taskLedgerPath(cwd, currentSession);
  try {
    return decodeLedger(path, await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return emptyLedger(currentSession);
    throw error;
  }
}

export async function readTaskLedger(
  cwd: string,
  currentSession: string,
): Promise<TaskLedger> {
  const path = taskLedgerPath(cwd, currentSession);
  try {
    return await readLedgerStrict(cwd, currentSession);
  } catch (error) {
    if (!(error instanceof CorruptLedgerError)) throw error;
    return {
      ...emptyLedger(currentSession),
      revision: -1,
      blocked: {
        reason: "corrupt-ledger",
        path,
        message: error.message,
      },
    };
  }
}

async function atomicWriteLedger(
  path: string,
  ledger: TaskLedger,
  mutationAllowed?: () => boolean,
): Promise<void> {
  if (mutationAllowed && !mutationAllowed())
    throw new Error("Task-ledger mutation fenced by a retired live session.");
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (mutationAllowed && !mutationAllowed())
    throw new Error("Task-ledger mutation fenced by a retired live session.");
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let published = false;
  try {
    await writeFile(temporary, `${JSON.stringify(ledger, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    if (mutationAllowed && !mutationAllowed())
      throw new Error("Task-ledger mutation fenced by a retired live session.");
    await rename(temporary, path);
    published = true;
  } catch (error) {
    if (!published) await rm(temporary, { force: true });
    throw error;
  }
}

async function withLedgerLock<T>(
  cwd: string,
  currentSession: string,
  work: (ledger: TaskLedger, path: string) => Promise<T>,
): Promise<T> {
  const path = taskLedgerPath(cwd, currentSession);
  const lock = join(dirname(path), ".ledger.lock");
  return withFileLock(lock, async () => {
    const ledger = await readLedgerStrict(cwd, currentSession);
    return work(ledger, path);
  });
}

export function validateTaskGraph(items: readonly TaskItem[]): void {
  const byId = new Map(items.map((item) => [item.id, item]));
  if (byId.size !== items.length) throw new Error("Duplicate task IDs are invalid.");
  for (const item of items) {
    const unique = new Set(item.dependsOn);
    if (unique.size !== item.dependsOn.length)
      throw new Error(`Task ${item.id} has duplicate dependencies.`);
    if (unique.has(item.id))
      throw new Error(`Task ${item.id} cannot depend on itself.`);
    for (const dependency of unique) {
      if (!byId.has(dependency))
        throw new Error(`Task ${item.id} has unknown dependency ${dependency}.`);
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new Error(`Task dependency cycle includes ${id}.`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const item of items) visit(item.id);
}

export async function enqueueTaskItem(
  cwd: string,
  currentSession: string,
  input: EnqueueTaskInput,
  options: { now?: () => number; mutationAllowed?: () => boolean } = {},
): Promise<TaskItem> {
  if (!REQUEST_ID.test(input.requestId))
    throw new Error("requestId must be a stable 1-128 character identifier.");
  if (!MODE_SET.has(input.mode)) throw new Error(`Unknown queue mode: ${input.mode}`);
  const payload = minimizeTaskPayload(input.payload);
  if (
    input.mode === "control" &&
    (!payload.target ||
      !payload.confirmed ||
      !payload.provenance?.startsWith("ui-confirmation:"))
  )
    throw new Error(
      "Control queue items require an explicit target and interactive/RPC confirmation receipt.",
    );
  const requestedDependencies = input.dependsOn ?? [];
  if (new Set(requestedDependencies).size !== requestedDependencies.length)
    throw new Error("Duplicate dependency edges are invalid.");
  const dependsOn = [...requestedDependencies];
  const intentDigest = digest({ mode: input.mode, payload, dependsOn });
  const now = options.now ?? Date.now;

  return withLedgerLock(cwd, currentSession, async (ledger, path) => {
    const existing = ledger.items.find((item) => item.requestId === input.requestId);
    if (existing) {
      if (existing.payloadDigest === intentDigest) return existing;
      throw new Error("requestId conflict: it is already bound to different intent.");
    }
    const timestamp = nowIso(now);
    const item: TaskItem = {
      id: input.requestId,
      requestId: input.requestId,
      mode: input.mode,
      label: QUEUE_MODE_LABELS[input.mode],
      payload,
      payloadDigest: intentDigest,
      dependsOn,
      status: "queued",
      attempts: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const next: TaskLedger = {
      ...ledger,
      revision: ledger.revision + 1,
      items: [...ledger.items, item],
    };
    validateTaskGraph(next.items);
    await atomicWriteLedger(path, next, options.mutationAllowed);
    return item;
  });
}

export function readyTaskItems(ledger: TaskLedger): TaskItem[] {
  if (ledger.blocked) return [];
  const byId = new Map(ledger.items.map((item) => [item.id, item]));
  return ledger.items.filter(
    (item) =>
      item.status === "queued" &&
      item.dependsOn.every((id) => {
        const dependency = byId.get(id);
        return dependency ? READY_DEPENDENCY_STATES.has(dependency.status) : false;
      }),
  );
}

/** Atomically transfer ready tracked tasks into the one canonical goal owner. */
export async function promoteTaskItemsToGoal(
  cwd: string,
  currentSession: string,
  ids: readonly string[],
  reason: string,
  options: { now?: () => number; mutationAllowed?: () => boolean } = {},
): Promise<TaskLedger> {
  if (ids.length === 0 || new Set(ids).size !== ids.length)
    throw new Error("Goal promotion requires unique ready task IDs.");
  if (!reason.trim()) throw new Error("Goal promotion requires a reason.");
  const now = options.now ?? Date.now;
  const sanitizedReason = sanitizeText(reason.trim(), 512).text;
  return withLedgerLock(cwd, currentSession, async (ledger, path) => {
    const requested = new Set(ids);
    const ready = new Set(
      readyTaskItems(ledger)
        .filter((item) => item.mode === "task")
        .map((item) => item.id),
    );
    for (const id of requested) {
      const item = ledger.items.find((candidate) => candidate.id === id);
      if (!item) throw new Error(`Unknown task-manager item: ${id}.`);
      if (item.mode !== "task" || !ready.has(id))
        throw new Error(`Task ${id} is not ready for canonical goal promotion.`);
    }
    const timestamp = nowIso(now);
    const next: TaskLedger = {
      ...ledger,
      revision: ledger.revision + 1,
      items: ledger.items.map((item) =>
        requested.has(item.id)
          ? {
              ...item,
              status: "promoted" as const,
              updatedAt: timestamp,
              lastReason: sanitizedReason,
            }
          : item,
      ),
    };
    await atomicWriteLedger(path, next, options.mutationAllowed);
    return next;
  });
}

/** Mark only the tasks transferred to this exact achieved goal as handled. */
export async function completePromotedTaskItems(
  cwd: string,
  currentSession: string,
  goalDigest: string,
  provenIds: ReadonlySet<string>,
  options: { now?: () => number; mutationAllowed?: () => boolean } = {},
): Promise<TaskLedger> {
  const now = options.now ?? Date.now;
  return withLedgerLock(cwd, currentSession, async (ledger, path) => {
    const reason = `promoted to goal ${goalDigest}`;
    const matches = ledger.items.filter(
      (item) =>
        item.status === "promoted" &&
        item.lastReason === reason &&
        provenIds.has(item.id),
    );
    if (matches.length === 0) return ledger;
    const ids = new Set(matches.map((item) => item.id));
    const timestamp = nowIso(now);
    const next: TaskLedger = {
      ...ledger,
      revision: ledger.revision + 1,
      items: ledger.items.map((item) =>
        ids.has(item.id)
          ? {
              ...item,
              status: "handled" as const,
              updatedAt: timestamp,
              lastReason: `completed by canonical goal ${goalDigest}`,
            }
          : item,
      ),
    };
    await atomicWriteLedger(path, next, options.mutationAllowed);
    return next;
  });
}

async function updateItem(
  cwd: string,
  currentSession: string,
  id: string,
  update: (item: TaskItem, ledger: TaskLedger) => TaskItem,
  mutationAllowed?: () => boolean,
): Promise<TaskItem> {
  return withLedgerLock(cwd, currentSession, async (ledger, path) => {
    const current = ledger.items.find((item) => item.id === id);
    if (!current) throw new Error(`Unknown task-manager item: ${id}.`);
    const changed = update(current, ledger);
    const next: TaskLedger = {
      ...ledger,
      revision: ledger.revision + 1,
      items: ledger.items.map((item) => (item.id === id ? changed : item)),
    };
    validateTaskGraph(next.items);
    await atomicWriteLedger(path, next, mutationAllowed);
    return changed;
  });
}

export async function dispatchTaskItem(
  cwd: string,
  currentSession: string,
  id: string,
  dispatcher: (item: TaskItem) => Promise<void | "deferred">,
  options: DispatchOptions = {},
): Promise<TaskItem> {
  const now = options.now ?? Date.now;
  const dispatching = await updateItem(cwd, currentSession, id, (item, ledger) => {
    if (item.status !== "queued")
      throw new Error(`Item ${id} is not ready for dispatch: ${item.status}.`);
    if (!readyTaskItems(ledger).some((candidate) => candidate.id === id))
      throw new Error(
        `Item ${id} is not ready for dispatch because dependencies are unresolved.`,
      );
    const timestamp = nowIso(now);
    return {
      ...item,
      status: "dispatching",
      attempts: item.attempts + 1,
      lastAttemptAt: timestamp,
      updatedAt: timestamp,
      lastReason: "dispatch intent persisted before local Pi API call",
    };
  }, options.mutationAllowed);
  const matchesDispatchIntent = (item: TaskItem): boolean =>
    item.status === "dispatching" &&
    item.attempts === dispatching.attempts &&
    item.lastAttemptAt === dispatching.lastAttemptAt;

  options.fault?.("before-dispatch");
  try {
    const disposition = await dispatcher(dispatching);
    if (disposition === "deferred")
      return updateItem(cwd, currentSession, id, (item) => {
        // This is cleanup of this invocation's persisted intent, not a new
        // session mutation. A precise receipt match prevents a late callback
        // from rewinding a later attempt for the same item.
        if (
          !matchesDispatchIntent(item)
        )
          throw new Error("Dispatch intent changed before safe deferral rollback.");
        return {
          ...item,
          status: "queued",
          attempts: Math.max(0, item.attempts - 1),
          lastAttemptAt: undefined,
          updatedAt: nowIso(now),
          lastReason:
          "Local Pi delivery deferred because this session was no longer live for delivery.",
        };
      });
  } catch (error) {
    await updateItem(cwd, currentSession, id, (item) => {
      if (!matchesDispatchIntent(item))
        throw new Error("Dispatch intent changed before failure receipt could be recorded.");
      return {
        ...item,
        status: "delivery-uncertain",
        updatedAt: nowIso(now),
        lastReason:
          "The local dispatch call failed after it began; delivery may have happened and retry can duplicate it.",
      };
    }, options.mutationAllowed);
    throw error;
  }
  options.fault?.("after-dispatch");

  const attempted = await updateItem(cwd, currentSession, id, (item) => {
    if (!matchesDispatchIntent(item))
      throw new Error("Dispatch intent changed before accepted receipt could be recorded.");
    return {
      ...item,
      status: "attempted",
      attemptedAt: nowIso(now),
      updatedAt: nowIso(now),
      lastReason:
        "Local Pi API accepted the dispatch attempt; recipient delivery or processing is not proven.",
    };
  }, options.mutationAllowed);
  options.fault?.("after-receipt");
  return attempted;
}

export async function recoverTaskLedger(
  cwd: string,
  currentSession: string,
  options: { now?: () => number; mutationAllowed?: () => boolean } = {},
): Promise<TaskLedger> {
  const now = options.now ?? Date.now;
  return withLedgerLock(cwd, currentSession, async (ledger, path) => {
    let changed = false;
    const items = ledger.items.map((item) => {
      if (item.status !== "dispatching") return item;
      changed = true;
      return {
        ...item,
        status: "delivery-uncertain" as const,
        updatedAt: nowIso(now),
        lastReason:
          "Delivery may have happened before restart; sending again can duplicate it.",
      };
    });
    if (!changed) return ledger;
    const next = { ...ledger, revision: ledger.revision + 1, items };
    await atomicWriteLedger(path, next, options.mutationAllowed);
    return next;
  });
}

export async function reconcileTaskItem(
  cwd: string,
  currentSession: string,
  id: string,
  action: "retry" | "acknowledged" | "handled" | "cancelled" | "blocked",
  reason: string,
  options: {
    now?: () => number;
    confirmed?: boolean;
    mutationAllowed?: () => boolean;
  } = {},
): Promise<TaskItem> {
  const now = options.now ?? Date.now;
  return updateItem(cwd, currentSession, id, (item) => {
    if (!MODE_SET.has(item.mode as QueueMode))
      throw new Error(
        `Unknown persisted mode ${item.mode} is read-only until this package supports it.`,
      );
    if (!reason.trim()) throw new Error("A reconciliation reason is required.");
    if (action === "retry" && item.status !== "delivery-uncertain")
      throw new Error("Only delivery-uncertain items can be explicitly retried.");
    if (action === "retry" && options.confirmed !== true)
      throw new Error(
        "Retry requires explicit confirmation that duplicate delivery is possible.",
      );
    const status: TaskItemStatus = action === "retry" ? "queued" : action;
    const sanitizedReason = sanitizeText(reason.trim(), 512);
    return {
      ...item,
      status,
      updatedAt: nowIso(now),
      lastReason: sanitizedReason.text,
    };
  }, options.mutationAllowed);
}
