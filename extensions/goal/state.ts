import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  extractGoalSection,
  goalSessionStatePath,
  goalStatePath,
  parseGoalFrontmatter,
  replaceGoalField,
} from "../shared/continuation.ts";
import { withFileLock } from "../shared/file-lock.ts";

export type GoalStatus =
  | "active"
  | "paused"
  | "achieved"
  | "blocked"
  | "impossible"
  | "budget"
  | "cleared";

export type GoalPhase =
  | "intake"
  | "research"
  | "prompt"
  | "plan"
  | "execute"
  | "validate"
  | "review"
  | "double-check"
  | "complete";

export type GoalTaskStatus =
  | "UNKNOWN"
  | "PROVEN"
  | "PARTIAL"
  | "MISSING"
  | "BLOCKED";

export type GoalTask = {
  id: string;
  text: string;
  priority: "MUST" | "SHOULD" | "OPTIONAL";
  source: "original" | "derived" | "user" | "scope-change";
  addedInVersion: number;
  status: GoalTaskStatus;
  evidenceRevision: number;
  allowedPaths: string[];
  promptArtifact?: string;
  promptDigest?: string;
};

export type GoalTaskInput = Pick<
  GoalTask,
  | "id"
  | "text"
  | "priority"
  | "source"
  | "allowedPaths"
  | "promptArtifact"
  | "promptDigest"
>;

export type GoalLane = {
  taskId: string;
  nativeRunId: string;
  agent: string;
  authority: "read-only" | "writer";
  state:
    | "pending"
    | "running"
    | "attention"
    | "failed"
    | "retry-planned"
    | "accepted"
    | "terminal";
  attempt: number;
  retryCap: number;
  leaseId?: string;
  worktree?: string;
  branch?: string;
  model?: string;
  thinking?: "low" | "medium" | "high";
  failureClass?: string;
  recovery?: "steer" | "resume" | "relaunch";
  recoveryHistory: Array<"steer" | "resume" | "relaunch">;
  promptArtifact?: string;
  promptDigest?: string;
  handoffArtifact?: string;
  acceptedRevision?: number;
  nativeReceiptStatus?: "started" | "attention" | "complete" | "failed";
  nativeReceiptEventKey?: string;
  eventKeys: string[];
};

export type GoalChecklist = {
  schemaVersion: 1;
  revision: number;
  items: GoalTask[];
  lanes: GoalLane[];
};

export type GoalDirective = {
  id: string;
  text: string;
  receivedAt: string;
  status: "pending" | "accepted";
  strategy?: "sequential" | "parallel";
  taskIds?: string[];
};

export type GoalInbox = {
  schemaVersion: 1;
  revision: number;
  items: GoalDirective[];
};

export type GoalSnapshot = {
  path: string;
  text: string;
  fields: Record<string, string>;
  revision: number;
  status: GoalStatus;
  phase: GoalPhase;
  originalRequest: string;
};

export type GoalContract = {
  condition: string;
  verification: string;
  constraints: string;
  boundaries: string;
  blockedStop: string;
};

const FRONTMATTER_VERSION = 2;
const mutationFences = new AsyncLocalStorage<() => boolean>();
type GoalLockLease = { active: boolean };
const goalLockScopes = new AsyncLocalStorage<
  ReadonlyMap<string, GoalLockLease>
>();
const MAX_GOAL_STATE_BYTES = 16 * 1024 * 1024;
const MAX_GOAL_CHECKLIST_BYTES = 64 * 1024 * 1024;
const MAX_GOAL_TRANSACTION_BYTES =
  3 * (MAX_GOAL_STATE_BYTES + MAX_GOAL_CHECKLIST_BYTES) + 64 * 1024;
const GOAL_STATUSES = new Set<GoalStatus>([
  "active",
  "paused",
  "achieved",
  "blocked",
  "impossible",
  "budget",
  "cleared",
]);
const GOAL_PHASES = new Set<GoalPhase>([
  "intake",
  "research",
  "prompt",
  "plan",
  "execute",
  "validate",
  "review",
  "double-check",
  "complete",
]);
const GOAL_TASK_PRIORITIES = new Set<GoalTask["priority"]>([
  "MUST",
  "SHOULD",
  "OPTIONAL",
]);
const GOAL_TASK_SOURCES = new Set<GoalTask["source"]>([
  "original",
  "derived",
  "user",
  "scope-change",
]);
const GOAL_TASK_STATUSES = new Set<GoalTaskStatus>([
  "UNKNOWN",
  "PROVEN",
  "PARTIAL",
  "MISSING",
  "BLOCKED",
]);

type GoalTaskStateTransaction = Readonly<{
  schemaVersion: 1;
  kind: "append-goal-tasks-and-update-state";
  transactionId: string;
  createdAt: string;
  identity: Readonly<{
    conversationId: string;
    originalRequestSha256: string;
    startedAt: string;
  }>;
  expected: Readonly<{
    stateRevision: number;
    stateDigest: string;
    checklistRevision: number;
    checklistDigest: string | null;
  }>;
  next: Readonly<{
    stateRevision: number;
    stateDigest: string;
    stateText: string;
    checklistRevision: number;
    checklistDigest: string;
    checklistText: string;
  }>;
}>;

export function goalTaskStateTransactionPath(
  cwd: string,
  currentSession: string,
): string {
  return join(
    dirname(goalStatePath(cwd, currentSession)),
    ".task-state-transaction.json",
  );
}

/**
 * Bind every state-file commit in an asynchronous goal operation to its live
 * session lease. Callers that do not install a fence retain the public
 * durability API's existing behavior.
 */
export function withGoalMutationFence<T>(
  mutationAllowed: () => boolean,
  work: () => Promise<T>,
): Promise<T> {
  return mutationFences.run(mutationAllowed, work);
}

function activeMutationFence(
  mutationAllowed?: () => boolean,
): (() => boolean) | undefined {
  return mutationAllowed ?? mutationFences.getStore();
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function requireBoundedGoalText(
  text: string,
  maxBytes: number,
  label: string,
): void {
  if (Buffer.byteLength(text, "utf8") > maxBytes)
    throw new Error(`${label} exceeds the ${maxBytes}-byte runtime limit.`);
}

function quote(value: string): string {
  return JSON.stringify(value);
}

function numericField(fields: Record<string, string>, key: string): number {
  const value = Number.parseInt(fields[key] ?? "", 10);
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

export function createGoalDocument(
  directive: string,
  now = new Date().toISOString(),
): string {
  const original = directive.trim();
  if (!original) throw new Error("A non-empty goal directive is required.");
  return `---\nstate_version: ${FRONTMATTER_VERSION}\nrevision: 1\nstatus: "active"\nphase: "intake"\niteration: 1\nmax_iterations: 25\nstall_count: 0\nconversation_id: ""\ncreation_request_id: ""\nworkspace_root: ""\nlast_continuation_leaf: ""\nsource_revision: 0\nvalidated_revision: -1\nreviewed_revision: -1\ndouble_checked_revision: -1\nchecklist_revision: 0\nplan_approved: false\nprompt_council: "optional"\nreview_mode: "final-only"\nreview_round: 0\ndouble_check_started: false\nunresolved_critical: 0\noriginal_request_sha256: "${sha256(original)}"\nlast_gate: "start"\nstarted_at: ${quote(now)}\nupdated_at: ${quote(now)}\nlast_verdict: "not_yet"\nlast_reason: "intake contract must be completed and gated"\n---\n\n# Goal\n\n## Original request\n\n${original}\n\n## Condition\n\nDefine one observable end state.\n\n## Verification\n\nDefine exact commands or artifacts that prove the condition.\n\n## Constraints\n\nRecord safety, compatibility, and non-regression boundaries.\n\n## Boundaries\n\nRecord files, packages, systems, and protected state in scope.\n\n## Blocked stop\n\nStop with the exact unlock rather than weakening a safety or evidence requirement.\n\n## Progress\n\n- intake: original directive persisted before the first model turn.\n`;
}

async function withGoalLock<T>(
  cwd: string,
  currentSession: string,
  work: () => Promise<T>,
): Promise<T> {
  const fence = activeMutationFence();
  if (fence && !fence())
    throw new Error("Goal mutation fenced by a retired live session.");
  const statePath = goalSessionStatePath(cwd, currentSession);
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  const canonicalDirectory = realpathSync(dirname(statePath));
  const scopeKey = join(canonicalDirectory, basename(statePath));
  if (goalLockScopes.getStore()?.get(scopeKey)?.active)
    throw new Error(
      "Nested goal mutation is not allowed while the session runtime lock is active.",
    );
  const lock = join(canonicalDirectory, ".runtime.lock");
  return withFileLock(lock, async () => {
    const lease: GoalLockLease = { active: true };
    const scopes = new Map(goalLockScopes.getStore() ?? []);
    scopes.set(scopeKey, lease);
    try {
      return await goalLockScopes.run(scopes, async () => {
        if (fence && !fence())
          throw new Error("Goal mutation fenced by a retired live session.");
        await mutationFences.run(
          () => true,
          () => recoverGoalTaskStateTransactionLocked(cwd, currentSession),
        );
        if (fence && !fence())
          throw new Error("Goal mutation fenced by a retired live session.");
        return work();
      });
    } finally {
      // AsyncLocalStorage also propagates into detached callbacks. Invalidate
      // the shared lease before withFileLock releases so late work cannot
      // mistake inherited context for current lock ownership.
      lease.active = false;
    }
  });
}

function activeGoalLockLease(cwd: string, currentSession: string): boolean {
  const statePath = goalSessionStatePath(cwd, currentSession);
  let scopeKey = resolve(statePath);
  try {
    scopeKey = join(realpathSync(dirname(statePath)), basename(statePath));
  } catch {
    // The lock path may not exist yet. No active canonical lease can exist for
    // an absent session directory, so the resolved fallback remains safe.
  }
  return goalLockScopes.getStore()?.get(scopeKey)?.active === true;
}

async function atomicWrite(
  path: string,
  content: string,
  mutationAllowed?: () => boolean,
  beforeRename?: () => Promise<void> | void,
): Promise<void> {
  const fence = activeMutationFence(mutationAllowed);
  if (fence && !fence())
    throw new Error("Goal mutation fenced by a retired live session.");
  await mkdir(dirname(path), { recursive: true });
  if (fence && !fence())
    throw new Error("Goal mutation fenced by a retired live session.");
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
  try {
    if (fence && !fence())
      throw new Error("Goal mutation fenced by a retired live session.");
    // This is the last practical source-proof boundary before publication.
    // A hostile same-UID process swapping an exact path within rename(2) is
    // outside this cooperative editor/Git race model.
    await beforeRename?.();
    if (fence && !fence())
      throw new Error("Goal mutation fenced by a retired live session.");
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  try {
    await rename(temporary, path);
  } finally {
    // After a successful rename the source no longer exists; after a failed
    // rename this removes only our uniquely named unpublished staging file.
    await rm(temporary, { force: true });
  }
}

function parseGoalSnapshotDocument(path: string, text: string): GoalSnapshot {
  const fields = parseGoalFrontmatter(text);
  const originalRequest = extractGoalSection(text, "Original request");
  if (!originalRequest) throw new Error("Goal state has no Original request.");
  const revision = numericField(fields, "revision");
  const status = (fields.status ?? "blocked") as GoalStatus;
  const phase = (fields.phase ?? "intake") as GoalPhase;
  if (
    (fields.revision !== undefined &&
      (!/^\d+$/.test(fields.revision) || !Number.isSafeInteger(revision))) ||
    !GOAL_STATUSES.has(status) ||
    !GOAL_PHASES.has(phase)
  )
    throw new Error(`Invalid goal state at ${path}.`);
  return {
    path,
    text,
    fields,
    revision,
    status,
    phase,
    originalRequest,
  };
}

async function readGoalSnapshotRaw(
  cwd: string,
  currentSession: string,
): Promise<GoalSnapshot> {
  const path = goalStatePath(cwd, currentSession);
  return parseGoalSnapshotDocument(path, await readFile(path, "utf8"));
}

function parseGoalChecklistDocument(
  path: string,
  text: string,
): GoalChecklist {
  let value: GoalChecklist;
  try {
    value = JSON.parse(text) as GoalChecklist;
  } catch (error) {
    throw new Error(`Invalid goal checklist JSON at ${path}: ${String(error)}`);
  }
  if (
    value.schemaVersion !== 1 ||
    !Number.isInteger(value.revision) ||
    value.revision < 0 ||
    !Array.isArray(value.items)
  )
    throw new Error(`Invalid goal checklist at ${path}.`);
  const ids = new Set<string>();
  for (const item of value.items) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.id !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(item.id) ||
      ids.has(item.id) ||
      typeof item.text !== "string" ||
      !item.text.trim() ||
      !GOAL_TASK_PRIORITIES.has(item.priority) ||
      !GOAL_TASK_SOURCES.has(item.source) ||
      !Number.isInteger(item.addedInVersion) ||
      item.addedInVersion < 1 ||
      item.addedInVersion > value.revision ||
      !GOAL_TASK_STATUSES.has(item.status) ||
      !Number.isInteger(item.evidenceRevision) ||
      item.evidenceRevision < -1 ||
      (item.allowedPaths !== undefined &&
        (!Array.isArray(item.allowedPaths) ||
          item.allowedPaths.some(
            (allowedPath) =>
              typeof allowedPath !== "string" || !allowedPath.trim(),
          ))) ||
      (item.promptArtifact !== undefined &&
        (typeof item.promptArtifact !== "string" ||
          !item.promptArtifact.trim())) ||
      (item.promptDigest !== undefined &&
        (typeof item.promptDigest !== "string" ||
          !/^[0-9a-f]{64}$/.test(item.promptDigest))) ||
      Boolean(item.promptArtifact) !== Boolean(item.promptDigest)
    )
      throw new Error(`Invalid goal checklist item at ${path}.`);
    ids.add(item.id);
  }
  if (value.lanes !== undefined && !Array.isArray(value.lanes))
    throw new Error(`Invalid goal checklist lanes at ${path}.`);
  for (const lane of value.lanes ?? []) {
    const authority = lane?.authority as string | undefined;
    if (
      !lane ||
      typeof lane !== "object" ||
      typeof lane.taskId !== "string" ||
      !lane.taskId ||
      typeof lane.nativeRunId !== "string" ||
      !lane.nativeRunId ||
      typeof lane.agent !== "string" ||
      !lane.agent ||
      !["read-only", "writer", "write"].includes(authority ?? "") ||
      ![
        "pending",
        "running",
        "attention",
        "failed",
        "retry-planned",
        "accepted",
        "terminal",
      ].includes(lane.state) ||
      !Number.isInteger(lane.attempt) ||
      lane.attempt < 0 ||
      !Number.isInteger(lane.retryCap) ||
      lane.retryCap < 0 ||
      (lane.recoveryHistory !== undefined &&
        (!Array.isArray(lane.recoveryHistory) ||
          lane.recoveryHistory.some(
            (item) => !["steer", "resume", "relaunch"].includes(item),
          ))) ||
      (lane.eventKeys !== undefined &&
        (!Array.isArray(lane.eventKeys) ||
          lane.eventKeys.some(
            (item) => typeof item !== "string" || !item,
          ))) ||
      (lane.recovery !== undefined &&
        !["steer", "resume", "relaunch"].includes(lane.recovery)) ||
      (lane.nativeReceiptStatus !== undefined &&
        !["started", "attention", "complete", "failed"].includes(
          lane.nativeReceiptStatus,
        )) ||
      (lane.acceptedRevision !== undefined &&
        (!Number.isInteger(lane.acceptedRevision) ||
          lane.acceptedRevision < 0)) ||
      (lane.promptArtifact !== undefined &&
        (typeof lane.promptArtifact !== "string" ||
          !lane.promptArtifact.trim())) ||
      (lane.promptDigest !== undefined &&
        (typeof lane.promptDigest !== "string" ||
          !/^[0-9a-f]{64}$/.test(lane.promptDigest))) ||
      Boolean(lane.promptArtifact) !== Boolean(lane.promptDigest) ||
      [
        lane.leaseId,
        lane.worktree,
        lane.branch,
        lane.model,
        lane.failureClass,
        lane.handoffArtifact,
        lane.nativeReceiptEventKey,
      ].some((item) => item !== undefined && typeof item !== "string") ||
      (lane.thinking !== undefined &&
        !["low", "medium", "high"].includes(lane.thinking))
    )
      throw new Error(`Invalid goal checklist lane at ${path}.`);
  }
  return {
    ...value,
    items: value.items.map((item) => ({
      ...item,
      allowedPaths: Array.isArray(item.allowedPaths)
        ? [...item.allowedPaths]
        : [],
    })),
    lanes: Array.isArray(value.lanes)
      ? value.lanes.map((lane) => ({
          ...lane,
          // Early Conductor builds persisted `write`; keep those sessions
          // live while canonicalizing every subsequent checklist write.
          authority:
            (lane.authority as string) === "write"
              ? "writer"
              : lane.authority,
          recoveryHistory: Array.isArray(lane.recoveryHistory)
            ? lane.recoveryHistory
            : [],
          eventKeys: Array.isArray(lane.eventKeys) ? lane.eventKeys : [],
        }))
      : [],
  };
}

async function readGoalChecklistRaw(
  cwd: string,
  currentSession: string,
): Promise<GoalChecklist> {
  const path = goalChecklistPath(cwd, currentSession);
  if (!existsSync(path))
    return { schemaVersion: 1, revision: 0, items: [], lanes: [] };
  return parseGoalChecklistDocument(path, await readFile(path, "utf8"));
}

async function readRegularText(
  path: string,
  allowMissing = false,
  maxBytes = MAX_GOAL_TRANSACTION_BYTES,
): Promise<string | undefined> {
  try {
    return readStableRegularFile(path, maxBytes).toString("utf8");
  } catch (error) {
    if (
      allowMissing &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    )
      return;
    throw error;
  }
}

function transactionIdentityMatches(
  fields: Record<string, string>,
  identity: GoalTaskStateTransaction["identity"],
): boolean {
  return (
    fields.conversation_id === identity.conversationId &&
    fields.original_request_sha256 === identity.originalRequestSha256 &&
    fields.started_at === identity.startedAt
  );
}

function parseGoalTaskStateTransaction(
  path: string,
  text: string,
): GoalTaskStateTransaction {
  let journal: GoalTaskStateTransaction;
  try {
    journal = JSON.parse(text) as GoalTaskStateTransaction;
  } catch (error) {
    throw new Error(`Invalid transaction JSON at ${path}: ${String(error)}`);
  }
  const digest = /^[0-9a-f]{64}$/;
  if (
    journal?.schemaVersion !== 1 ||
    journal.kind !== "append-goal-tasks-and-update-state" ||
    !/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(journal.transactionId) ||
    !Number.isFinite(Date.parse(journal.createdAt)) ||
    typeof journal.identity?.conversationId !== "string" ||
    !journal.identity.conversationId ||
    typeof journal.identity.originalRequestSha256 !== "string" ||
    !digest.test(journal.identity.originalRequestSha256) ||
    typeof journal.identity.startedAt !== "string" ||
    !Number.isFinite(Date.parse(journal.identity.startedAt)) ||
    !Number.isInteger(journal.expected?.stateRevision) ||
    journal.expected.stateRevision < 0 ||
    !digest.test(journal.expected?.stateDigest ?? "") ||
    !Number.isInteger(journal.expected?.checklistRevision) ||
    journal.expected.checklistRevision < 0 ||
    !(
      journal.expected?.checklistDigest === null ||
      digest.test(journal.expected?.checklistDigest ?? "")
    ) ||
    !Number.isInteger(journal.next?.stateRevision) ||
    journal.next.stateRevision < 1 ||
    !digest.test(journal.next?.stateDigest ?? "") ||
    typeof journal.next?.stateText !== "string" ||
    !Number.isInteger(journal.next?.checklistRevision) ||
    journal.next.checklistRevision < 1 ||
    !digest.test(journal.next?.checklistDigest ?? "") ||
    typeof journal.next?.checklistText !== "string" ||
    Buffer.byteLength(journal.next.stateText, "utf8") >
      MAX_GOAL_STATE_BYTES ||
    Buffer.byteLength(journal.next.checklistText, "utf8") >
      MAX_GOAL_CHECKLIST_BYTES ||
    journal.next.stateRevision !== journal.expected.stateRevision + 1 ||
    journal.next.checklistRevision !==
      journal.expected.checklistRevision + 1 ||
    sha256(journal.next.stateText) !== journal.next.stateDigest ||
    sha256(journal.next.checklistText) !== journal.next.checklistDigest
  )
    throw new Error(`Invalid goal task/state transaction at ${path}.`);
  const nextState = parseGoalSnapshotDocument(
    "transaction state",
    journal.next.stateText,
  );
  const nextChecklist = parseGoalChecklistDocument(
    "transaction checklist",
    journal.next.checklistText,
  );
  if (
    nextState.revision !== journal.next.stateRevision ||
    nextChecklist.revision !== journal.next.checklistRevision ||
    Number(nextState.fields.checklist_revision) !== nextChecklist.revision ||
    !transactionIdentityMatches(nextState.fields, journal.identity)
  )
    throw new Error(`Goal task/state transaction invariants failed at ${path}.`);
  return journal;
}

async function recoverGoalTaskStateTransactionLocked(
  cwd: string,
  currentSession: string,
): Promise<void> {
  const transactionPath = goalTaskStateTransactionPath(cwd, currentSession);
  if (!existsSync(transactionPath)) return;
  try {
    const transactionText = await readRegularText(
      transactionPath,
      false,
      MAX_GOAL_TRANSACTION_BYTES,
    );
    const transaction = parseGoalTaskStateTransaction(
      transactionPath,
      transactionText!,
    );
    if (transaction.identity.conversationId !== currentSession)
      throw new Error("transaction belongs to another Pi session");
    const statePath = goalStatePath(cwd, currentSession);
    const checklistPath = goalChecklistPath(cwd, currentSession);
    const currentStateText = await readRegularText(
      statePath,
      false,
      MAX_GOAL_STATE_BYTES,
    );
    const currentChecklistText = await readRegularText(
      checklistPath,
      true,
      MAX_GOAL_CHECKLIST_BYTES,
    );
    const currentStateDigest = sha256(currentStateText!);
    const currentChecklistDigest =
      currentChecklistText === undefined ? null : sha256(currentChecklistText);
    const currentState = parseGoalSnapshotDocument(statePath, currentStateText!);
    const currentChecklist =
      currentChecklistText === undefined
        ? { schemaVersion: 1 as const, revision: 0, items: [], lanes: [] }
        : parseGoalChecklistDocument(checklistPath, currentChecklistText);
    const stateAtExpected =
      currentStateDigest === transaction.expected.stateDigest &&
      currentState.revision === transaction.expected.stateRevision;
    const stateAtNext =
      currentStateDigest === transaction.next.stateDigest &&
      currentState.revision === transaction.next.stateRevision;
    const checklistAtExpected =
      currentChecklistDigest === transaction.expected.checklistDigest &&
      currentChecklist.revision === transaction.expected.checklistRevision;
    const checklistAtNext =
      currentChecklistDigest === transaction.next.checklistDigest &&
      currentChecklist.revision === transaction.next.checklistRevision;
    if (
      !transactionIdentityMatches(currentState.fields, transaction.identity) ||
      !(
        (stateAtExpected && checklistAtExpected) ||
        (stateAtExpected && checklistAtNext) ||
        (stateAtNext && checklistAtNext)
      )
    )
      throw new Error(
        "transaction targets are not an exact recoverable digest/revision pair",
      );
    if (!checklistAtNext)
      await atomicWrite(checklistPath, transaction.next.checklistText);
    if (!stateAtNext)
      await atomicWrite(statePath, transaction.next.stateText);
    if (
      sha256(
        (await readRegularText(
          checklistPath,
          false,
          MAX_GOAL_CHECKLIST_BYTES,
        ))!,
      ) !==
        transaction.next.checklistDigest ||
      sha256(
        (await readRegularText(
          statePath,
          false,
          MAX_GOAL_STATE_BYTES,
        ))!,
      ) !== transaction.next.stateDigest
    )
      throw new Error("forward recovery did not publish the intended bytes");
    await rm(transactionPath, { force: true });
  } catch (error) {
    throw new Error(`Goal transaction recovery blocked: ${String(error)}`);
  }
}

export async function createOrReadGoal(
  cwd: string,
  directive: string,
  currentSession: string,
  options: {
    requestId?: string;
    workspaceRoot?: string;
    allowReplaceOwned?: boolean;
  } = {},
): Promise<{ snapshot: GoalSnapshot; created: boolean }> {
  if (!currentSession.trim())
    throw new Error("A stable Pi session identity is required to create a goal.");
  const value = directive.trim();
  if (!value) throw new Error("A non-empty goal directive is required.");
  return withGoalLock(cwd, currentSession, async () => {
    const path = goalSessionStatePath(cwd, currentSession);
    const resetProjections =
      existsSync(path) ||
      existsSync(goalChecklistPath(cwd, currentSession)) ||
      existsSync(goalInboxPath(cwd, currentSession));
    if (existsSync(path)) {
      const existing = await readGoalSnapshot(cwd, currentSession);
      if (!["achieved", "cleared", "impossible"].includes(existing.status)) {
        if (existing.fields.conversation_id !== currentSession)
          throw new Error("The existing goal is not owned by this Pi session.");
        if (
          options.requestId &&
          existing.fields.creation_request_id === options.requestId &&
          existing.fields.original_request_sha256 === sha256(value)
        )
          return { snapshot: existing, created: false };
        if (!options.allowReplaceOwned)
          throw new Error(
            "This session already has an active goal; goal_start will not silently replace it.",
          );
      }
    }

    let document = replaceGoalField(
      createGoalDocument(value),
      "conversation_id",
      currentSession,
    );
    if (options.requestId)
      document = replaceGoalField(
        document,
        "creation_request_id",
        options.requestId,
      );
    if (options.workspaceRoot)
      document = replaceGoalField(
        document,
        "workspace_root",
        options.workspaceRoot,
      );
    requireBoundedGoalText(document, MAX_GOAL_STATE_BYTES, "Goal state");
    // A terminal goal may be replaced in the same session. Reset its
    // execution projections before publishing the new state so stale tasks,
    // lanes, or accepted directives cannot leak into the next goal.
    if (resetProjections) {
      await atomicWrite(
        goalChecklistPath(cwd, currentSession),
        `${JSON.stringify({ schemaVersion: 1, revision: 0, items: [], lanes: [] }, null, 2)}\n`,
      );
      await atomicWrite(
        goalInboxPath(cwd, currentSession),
        `${JSON.stringify({ schemaVersion: 1, revision: 0, items: [] }, null, 2)}\n`,
      );
    }
    await atomicWrite(path, document);
    return {
      snapshot: await readGoalSnapshot(cwd, currentSession),
      created: true,
    };
  });
}

export async function writeNewGoal(
  cwd: string,
  directive: string,
  currentSession: string,
  metadata: { requestId?: string; workspaceRoot?: string } = {},
): Promise<GoalSnapshot> {
  return (
    await createOrReadGoal(cwd, directive, currentSession, {
      ...metadata,
      allowReplaceOwned: false,
    })
  ).snapshot;
}

export async function readGoalSnapshot(
  cwd: string,
  currentSession: string,
): Promise<GoalSnapshot> {
  if (activeGoalLockLease(cwd, currentSession))
    return readGoalSnapshotRaw(cwd, currentSession);
  const transactionPath = goalTaskStateTransactionPath(cwd, currentSession);
  if (existsSync(transactionPath))
    return withGoalLock(cwd, currentSession, () =>
      readGoalSnapshotRaw(cwd, currentSession),
    );
  const snapshot = await readGoalSnapshotRaw(cwd, currentSession);
  return existsSync(transactionPath)
    ? withGoalLock(cwd, currentSession, () =>
        readGoalSnapshotRaw(cwd, currentSession),
      )
    : snapshot;
}

function replaceGoalSection(
  text: string,
  heading: string,
  value: string,
): string {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(\\n## ${escaped}\\n\\n)[\\s\\S]*?(?=\\n## |$)`);
  if (!pattern.test(text))
    throw new Error(`Goal contract section is missing: ${heading}.`);
  return text.replace(pattern, `$1${value.trim()}\n`);
}

export async function completeGoalContract(
  cwd: string,
  expectedRevision: number,
  contract: GoalContract,
  summary: string,
  currentSession: string,
): Promise<GoalSnapshot> {
  const sections = [
    ["Condition", contract.condition],
    ["Verification", contract.verification],
    ["Constraints", contract.constraints],
    ["Boundaries", contract.boundaries],
    ["Blocked stop", contract.blockedStop],
  ] as const;
  for (const [heading, value] of sections) {
    if (!value.trim()) throw new Error(`Goal contract section is empty: ${heading}.`);
  }

  return withGoalLock(cwd, currentSession, async () => {
    const snapshot = await readGoalSnapshot(cwd, currentSession);
    if (snapshot.revision !== expectedRevision)
      throw new Error(
        `Stale goal revision: expected ${expectedRevision}, current ${snapshot.revision}.`,
      );
    if (snapshot.phase !== "intake")
      throw new Error(
        `Illegal goal transition: phase=${snapshot.phase}, expected=intake.`,
      );

    let next = snapshot.text;
    for (const [heading, value] of sections)
      next = replaceGoalSection(next, heading, value);
    for (const [key, value] of Object.entries({
      phase: "research",
      last_gate: "contract_ready",
      last_reason: summary,
    }))
      next = replaceGoalField(next, key, value);
    next = replaceGoalField(next, "revision", snapshot.revision + 1);
    next = replaceGoalField(next, "updated_at", new Date().toISOString());
    requireBoundedGoalText(next, MAX_GOAL_STATE_BYTES, "Goal state");
    await atomicWrite(snapshot.path, next);
    return readGoalSnapshot(cwd, currentSession);
  });
}

export async function updateGoalFields(
  cwd: string,
  expectedRevision: number,
  patch: Record<string, string | number | boolean>,
  currentSession: string,
  mutationAllowed?: () => boolean,
  beforeCommit?: () => Promise<void> | void,
): Promise<GoalSnapshot> {
  return withGoalLock(cwd, currentSession, async () => {
    const snapshot = await readGoalSnapshot(cwd, currentSession);
    const fence = activeMutationFence(mutationAllowed);
    if (fence && !fence())
      throw new Error("Goal mutation fenced by a retired live session.");
    if (snapshot.revision !== expectedRevision)
      throw new Error(
        `Stale goal revision: expected ${expectedRevision}, current ${snapshot.revision}.`,
      );
    let next = snapshot.text;
    for (const [key, value] of Object.entries(patch))
      next = replaceGoalField(
        next,
        key,
        typeof value === "boolean" ? String(value) : value,
      );
    next = replaceGoalField(next, "revision", snapshot.revision + 1);
    next = replaceGoalField(next, "updated_at", new Date().toISOString());
    requireBoundedGoalText(next, MAX_GOAL_STATE_BYTES, "Goal state");
    await atomicWrite(snapshot.path, next, fence, beforeCommit);
    return readGoalSnapshot(cwd, currentSession);
  });
}

export function goalChecklistPath(cwd: string, currentSession: string): string {
  return join(dirname(goalStatePath(cwd, currentSession)), "checklist.json");
}

export function goalInboxPath(cwd: string, currentSession: string): string {
  return join(dirname(goalStatePath(cwd, currentSession)), "inbox.json");
}

export async function readGoalInbox(
  cwd: string,
  currentSession: string,
): Promise<GoalInbox> {
  const path = goalInboxPath(cwd, currentSession);
  if (!existsSync(path)) return { schemaVersion: 1, revision: 0, items: [] };
  let value: GoalInbox;
  try {
    value = JSON.parse(await readFile(path, "utf8")) as GoalInbox;
  } catch (error) {
    throw new Error(`Invalid goal inbox JSON at ${path}: ${String(error)}`);
  }
  if (
    value.schemaVersion !== 1 ||
    !Number.isInteger(value.revision) ||
    !Array.isArray(value.items)
  )
    throw new Error(`Invalid goal inbox at ${path}.`);
  return value;
}

export async function appendGoalDirective(
  cwd: string,
  currentSession: string,
  text: string,
): Promise<GoalInbox> {
  const directive = text.trim();
  if (!directive) throw new Error("An additive goal instruction cannot be empty.");
  return withGoalLock(cwd, currentSession, async () => {
    const snapshot = await readGoalSnapshot(cwd, currentSession);
    if (snapshot.status !== "active")
      throw new Error(`Cannot queue work for a ${snapshot.status} goal.`);
    const current = await readGoalInbox(cwd, currentSession);
    if (
      current.items.some(
        (item) => item.status === "pending" && item.text === directive,
      )
    )
      return current;
    const next: GoalInbox = {
      schemaVersion: 1,
      revision: current.revision + 1,
      items: [
        ...current.items,
        {
          id: `directive-${randomUUID()}`,
          text: directive,
          receivedAt: new Date().toISOString(),
          status: "pending",
        },
      ],
    };
    await atomicWrite(
      goalInboxPath(cwd, currentSession),
      `${JSON.stringify(next, null, 2)}\n`,
    );
    return next;
  });
}

export async function acceptGoalDirective(
  cwd: string,
  currentSession: string,
  directiveId: string,
  strategy: "sequential" | "parallel",
  taskIds: string[],
): Promise<GoalInbox> {
  if (!directiveId) throw new Error("A directive ID is required.");
  if (taskIds.length === 0)
    throw new Error("Accepted directives require at least one checklist task ID.");
  return withGoalLock(cwd, currentSession, async () => {
    const current = await readGoalInbox(cwd, currentSession);
    const directive = current.items.find((item) => item.id === directiveId);
    if (!directive) throw new Error(`Unknown goal directive: ${directiveId}.`);
    if (directive.status === "accepted") return current;
    const next: GoalInbox = {
      ...current,
      revision: current.revision + 1,
      items: current.items.map((item) =>
        item.id === directiveId
          ? { ...item, status: "accepted", strategy, taskIds: [...taskIds] }
          : item,
      ),
    };
    await atomicWrite(
      goalInboxPath(cwd, currentSession),
      `${JSON.stringify(next, null, 2)}\n`,
    );
    return next;
  });
}

export async function achieveGoalAtomically(
  cwd: string,
  currentSession: string,
  expectedRevision: number,
  summary: string,
  options: { beforeCommit?: () => Promise<void> | void } = {},
): Promise<GoalSnapshot> {
  return withGoalLock(cwd, currentSession, async () => {
    const snapshot = await readGoalSnapshot(cwd, currentSession);
    if (snapshot.revision !== expectedRevision)
      throw new Error(
        `Stale goal revision: expected ${expectedRevision}, current ${snapshot.revision}.`,
      );
    if (snapshot.phase !== "complete")
      throw new Error(`Goal phase must be complete, current ${snapshot.phase}.`);
    const checklist = await readGoalChecklist(cwd, currentSession);
    const inbox = await readGoalInbox(cwd, currentSession);
    const pending = inbox.items.filter((item) => item.status === "pending");
    if (pending.length)
      throw new Error(
        `Pending additive directives prevent goal completion: ${pending.map((item) => item.id).join(", ")}`,
      );
    for (const directive of inbox.items) {
      for (const taskId of directive.taskIds ?? []) {
        const task = checklist.items.find((item) => item.id === taskId);
        if (
          !task ||
          task.status !== "PROVEN" ||
          task.evidenceRevision !== Number(snapshot.fields.source_revision ?? "0")
        )
          throw new Error(
            `Directive ${directive.id} has an unproven or stale task: ${taskId}.`,
          );
      }
    }
    const sourceRevision = Number(snapshot.fields.source_revision ?? "0");
    if (
      checklist.items.some(
        (item) =>
          item.priority === "MUST" &&
          (item.status !== "PROVEN" ||
            item.evidenceRevision !== sourceRevision),
      )
    )
      throw new Error("Unproven or stale MUST tasks prevent goal completion.");
    if (
      Number(snapshot.fields.validated_revision) !== sourceRevision ||
      Number(snapshot.fields.reviewed_revision) !== sourceRevision ||
      Number(snapshot.fields.double_checked_revision) !== sourceRevision ||
      Number(snapshot.fields.unresolved_critical) !== 0
    )
      throw new Error(
        "Fresh validation, review, double-check, and zero critical defects are required.",
      );
    let next = snapshot.text;
    for (const [key, value] of Object.entries({
      status: "achieved",
      last_gate: "achieved",
      last_verdict: "achieved",
      last_reason: summary,
    }))
      next = replaceGoalField(next, key, value);
    next = replaceGoalField(next, "revision", snapshot.revision + 1);
    next = replaceGoalField(next, "updated_at", new Date().toISOString());
    requireBoundedGoalText(next, MAX_GOAL_STATE_BYTES, "Goal state");
    await atomicWrite(snapshot.path, next, undefined, options.beforeCommit);
    return readGoalSnapshot(cwd, currentSession);
  });
}

export async function readGoalChecklist(
  cwd: string,
  currentSession: string,
): Promise<GoalChecklist> {
  if (activeGoalLockLease(cwd, currentSession))
    return readGoalChecklistRaw(cwd, currentSession);
  const transactionPath = goalTaskStateTransactionPath(cwd, currentSession);
  if (existsSync(transactionPath))
    return withGoalLock(cwd, currentSession, () =>
      readGoalChecklistRaw(cwd, currentSession),
    );
  const checklist = await readGoalChecklistRaw(cwd, currentSession);
  return existsSync(transactionPath)
    ? withGoalLock(cwd, currentSession, () =>
        readGoalChecklistRaw(cwd, currentSession),
      )
    : checklist;
}

export async function updateGoalChecklist(
  cwd: string,
  expectedRevision: number,
  update: (current: GoalChecklist) => GoalChecklist,
  currentSession: string,
  options: {
    mutationAllowed?: () => boolean;
    beforeCommit?: () => Promise<void> | void;
  } = {},
): Promise<GoalChecklist> {
  return withGoalLock(cwd, currentSession, async () => {
    const fence = activeMutationFence(options.mutationAllowed);
    if (fence && !fence())
      throw new Error("Goal mutation fenced by a retired live session.");
    const snapshot = await readGoalSnapshot(cwd, currentSession);
    if (!new Set<GoalStatus>(["active", "paused"]).has(snapshot.status))
      throw new Error(
        `Cannot update the checklist for a ${snapshot.status} goal.`,
      );
    const current = await readGoalChecklist(cwd, currentSession);
    if (current.revision !== expectedRevision)
      throw new Error(
        `Stale checklist revision: expected ${expectedRevision}, current ${current.revision}.`,
      );
    const next = update(structuredClone(current));
    if (next.schemaVersion !== 1 || next.revision !== current.revision + 1)
      throw new Error(
        "Goal checklist update must increment revision exactly once.",
      );
    const nextText = `${JSON.stringify(next, null, 2)}\n`;
    requireBoundedGoalText(
      nextText,
      MAX_GOAL_CHECKLIST_BYTES,
      "Goal checklist",
    );
    await atomicWrite(
      goalChecklistPath(cwd, currentSession),
      nextText,
      fence,
      options.beforeCommit,
    );
    return next;
  });
}

function appendTasksToChecklist(
  current: GoalChecklist,
  tasks: readonly GoalTaskInput[],
): GoalChecklist {
  const known = new Map(current.items.map((item) => [item.id, item]));
  const nextRevision = current.revision + 1;
  for (const task of tasks) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(task.id))
      throw new Error(`Invalid goal task id: ${task.id}.`);
    if (!task.text.trim())
      throw new Error(`Goal task ${task.id} requires non-empty text.`);
    if (task.allowedPaths.length === 0)
      throw new Error(`Goal task ${task.id} requires at least one allowed path.`);
    if (new Set(task.allowedPaths).size !== task.allowedPaths.length)
      throw new Error(`Goal task ${task.id} has duplicate allowed paths.`);
    if (
      (task.promptArtifact && !task.promptDigest) ||
      (!task.promptArtifact && task.promptDigest)
    )
      throw new Error(`Task ${task.id} has an incomplete prompt receipt.`);
    if (task.promptDigest && !/^[0-9a-f]{64}$/.test(task.promptDigest))
      throw new Error(`Task ${task.id} has an invalid prompt digest.`);
    const previous = known.get(task.id);
    if (previous) {
      if (
        previous.text !== task.text ||
        previous.priority !== task.priority ||
        previous.source !== task.source ||
        JSON.stringify(previous.allowedPaths) !==
          JSON.stringify(task.allowedPaths) ||
        previous.promptArtifact !== task.promptArtifact ||
        previous.promptDigest !== task.promptDigest
      )
        throw new Error(`Goal task ${task.id} is immutable once accepted.`);
      continue;
    }
    known.set(task.id, {
      ...task,
      addedInVersion: nextRevision,
      status: "UNKNOWN",
      evidenceRevision: -1,
      allowedPaths: [...task.allowedPaths],
    });
  }
  return {
    schemaVersion: 1,
    revision: nextRevision,
    items: [...known.values()],
    lanes: current.lanes,
  };
}

export async function appendGoalTasks(
  cwd: string,
  expectedRevision: number,
  tasks: GoalTaskInput[],
  currentSession: string,
  options: {
    mutationAllowed?: () => boolean;
    beforeCommit?: () => Promise<void> | void;
  } = {},
): Promise<GoalChecklist> {
  return updateGoalChecklist(
    cwd,
    expectedRevision,
    (current) => appendTasksToChecklist(current, tasks),
    currentSession,
    options,
  );
}

export async function appendGoalTasksAndUpdateState(
  cwd: string,
  expectedGoalRevision: number,
  expectedChecklistRevision: number,
  tasks: GoalTaskInput[],
  statePatch: Record<string, string | number | boolean>,
  currentSession: string,
  options: {
    mutationAllowed?: () => boolean;
    allowBlockedRepair?: boolean;
    fault?: (
      stage: "after-journal" | "after-checklist" | "after-state",
    ) => Promise<void> | void;
  } = {},
): Promise<{ snapshot: GoalSnapshot; checklist: GoalChecklist }> {
  return withGoalLock(cwd, currentSession, async () => {
    const fence = activeMutationFence(options.mutationAllowed);
    if (fence && !fence())
      throw new Error("Goal mutation fenced by a retired live session.");
    const snapshot = await readGoalSnapshot(cwd, currentSession);
    if (snapshot.revision !== expectedGoalRevision)
      throw new Error(
        `Stale goal revision: expected ${expectedGoalRevision}, current ${snapshot.revision}.`,
      );
    if (
      snapshot.status !== "active" &&
      !(
        options.allowBlockedRepair &&
        snapshot.status === "blocked" &&
        ["review", "double-check"].includes(snapshot.phase)
      )
    )
      throw new Error(`Cannot add tasks to a ${snapshot.status} goal.`);
    const checklistPath = goalChecklistPath(cwd, currentSession);
    const currentChecklistText = await readRegularText(
      checklistPath,
      true,
      MAX_GOAL_CHECKLIST_BYTES,
    );
    const current =
      currentChecklistText === undefined
        ? { schemaVersion: 1 as const, revision: 0, items: [], lanes: [] }
        : parseGoalChecklistDocument(checklistPath, currentChecklistText);
    if (current.revision !== expectedChecklistRevision)
      throw new Error(
        `Stale checklist revision: expected ${expectedChecklistRevision}, current ${current.revision}.`,
      );
    const checklist = appendTasksToChecklist(current, tasks);
    let nextState = snapshot.text;
    for (const [key, value] of Object.entries({
      ...statePatch,
      checklist_revision: checklist.revision,
    }))
      nextState = replaceGoalField(
        nextState,
        key,
        typeof value === "boolean" ? String(value) : value,
      );
    nextState = replaceGoalField(
      nextState,
      "revision",
      snapshot.revision + 1,
    );
    nextState = replaceGoalField(
      nextState,
      "updated_at",
      new Date().toISOString(),
    );
    const checklistText = `${JSON.stringify(checklist, null, 2)}\n`;
    const transaction: GoalTaskStateTransaction = {
      schemaVersion: 1,
      kind: "append-goal-tasks-and-update-state",
      transactionId: randomUUID(),
      createdAt: new Date().toISOString(),
      identity: {
        conversationId: snapshot.fields.conversation_id ?? "",
        originalRequestSha256:
          snapshot.fields.original_request_sha256 ?? "",
        startedAt: snapshot.fields.started_at ?? "",
      },
      expected: {
        stateRevision: snapshot.revision,
        stateDigest: sha256(snapshot.text),
        checklistRevision: current.revision,
        checklistDigest:
          currentChecklistText === undefined
            ? null
            : sha256(currentChecklistText),
      },
      next: {
        stateRevision: snapshot.revision + 1,
        stateDigest: sha256(nextState),
        stateText: nextState,
        checklistRevision: checklist.revision,
        checklistDigest: sha256(checklistText),
        checklistText,
      },
    };
    const transactionPath = goalTaskStateTransactionPath(cwd, currentSession);
    const transactionText = `${JSON.stringify(transaction, null, 2)}\n`;
    parseGoalTaskStateTransaction(transactionPath, transactionText);
    if (Buffer.byteLength(transactionText, "utf8") > MAX_GOAL_TRANSACTION_BYTES)
      throw new Error("Goal task/state transaction exceeds its durability limit.");
    await atomicWrite(
      transactionPath,
      transactionText,
      fence,
    );
    await options.fault?.("after-journal");
    await atomicWrite(checklistPath, checklistText, fence);
    await options.fault?.("after-checklist");
    await atomicWrite(snapshot.path, nextState, fence);
    await options.fault?.("after-state");
    if (
      sha256(
        (await readRegularText(
          checklistPath,
          false,
          MAX_GOAL_CHECKLIST_BYTES,
        ))!,
      ) !==
        transaction.next.checklistDigest ||
      sha256(
        (await readRegularText(
          snapshot.path,
          false,
          MAX_GOAL_STATE_BYTES,
        ))!,
      ) !==
        transaction.next.stateDigest
    )
      throw new Error("Goal task/state transaction verification failed.");
    await rm(transactionPath, { force: true });
    return {
      snapshot: await readGoalSnapshot(cwd, currentSession),
      checklist,
    };
  });
}

export async function artifactDigest(path: string): Promise<string> {
  return readFromStableRegularFile(path, (descriptor, size) => {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let offset = 0;
    while (offset < size) {
      const count = readSync(
        descriptor,
        buffer,
        0,
        Math.min(buffer.length, size - offset),
        offset,
      );
      if (count === 0)
        throw new Error("Artifact changed while it was being verified.");
      hash.update(buffer.subarray(0, count));
      offset += count;
    }
    if (readSync(descriptor, buffer, 0, 1, size) !== 0)
      throw new Error("Artifact changed while it was being verified.");
    return hash.digest("hex");
  });
}

export function contentAddressedArtifact(path: string, digest: string): boolean {
  return path.includes(digest);
}

const MAX_STABLE_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_STABLE_SESSION_PREFIX_BYTES = 1024 * 1024;

function readExactly(descriptor: number, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < bytes.length) {
    const count = readSync(
      descriptor,
      bytes,
      offset,
      bytes.length - offset,
      offset,
    );
    if (count === 0) break;
    offset += count;
  }
  if (offset !== length)
    throw new Error("Artifact changed while it was being verified.");
  return bytes;
}

function readFromStableRegularFile<T>(
  path: string,
  reader: (descriptor: number, size: number) => T,
): T {
  const requested = resolve(path);
  const requestedStat = lstatSync(requested);
  if (requestedStat.isSymbolicLink() || !requestedStat.isFile())
    throw new Error("Artifact must be a readable non-symlink regular file.");
  const canonical = realpathSync(requested);
  const descriptor = openSync(
    canonical,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const before = fstatSync(descriptor);
    if (
      !before.isFile() ||
      !Number.isSafeInteger(before.size) ||
      before.size < 0
    )
      throw new Error("Artifact must be a regular file with a valid size.");
    const bytes = reader(descriptor, before.size);
    const after = fstatSync(descriptor);
    const currentPathStat = lstatSync(canonical);
    if (
      currentPathStat.isSymbolicLink() ||
      !currentPathStat.isFile() ||
      realpathSync(canonical) !== canonical ||
      requestedStat.dev !== before.dev ||
      requestedStat.ino !== before.ino ||
      requestedStat.size !== before.size ||
      requestedStat.mtimeMs !== before.mtimeMs ||
      requestedStat.ctimeMs !== before.ctimeMs ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      before.dev !== currentPathStat.dev ||
      before.ino !== currentPathStat.ino ||
      before.size !== currentPathStat.size ||
      before.mtimeMs !== currentPathStat.mtimeMs ||
      before.ctimeMs !== currentPathStat.ctimeMs
    )
      throw new Error("Artifact changed while it was being verified.");
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

/** Read one bounded regular file without following or reopening its path. */
export function readStableRegularFile(
  path: string,
  maxBytes = MAX_STABLE_ARTIFACT_BYTES,
): Buffer {
  return readFromStableRegularFile(path, (descriptor, size) => {
    if (size > maxBytes)
      throw new Error(
        `Artifact must be a regular file no larger than ${maxBytes} bytes.`,
      );
    const bytes = readExactly(descriptor, size);
    if (readSync(descriptor, Buffer.alloc(1), 0, 1, size) !== 0)
      throw new Error("Artifact changed while it was being verified.");
    return bytes;
  });
}

/** Read only the stable JSONL prefix needed to authenticate a child session. */
export function readStableRegularFilePrefix(
  path: string,
  maxBytes = MAX_STABLE_SESSION_PREFIX_BYTES,
): Buffer {
  return readFromStableRegularFile(path, (descriptor, size) =>
    readExactly(descriptor, Math.min(size, maxBytes)),
  );
}

/** Materialize caller-supplied evidence as immutable, session-local bytes. */
export async function materializeGoalArtifact(
  cwd: string,
  currentSession: string,
  kind: string,
  supplied: { content?: string; artifact?: string },
  options: {
    authenticatedExternal?: Readonly<{
      root: string;
      path: string;
      bytes: Buffer;
    }>;
  } = {},
): Promise<{ artifact: string; digest: string }> {
  const fence = activeMutationFence();
  const requireLive = (): void => {
    if (fence && !fence())
      throw new Error("Goal mutation fenced by a retired live session.");
  };
  requireLive();
  if (supplied.content === undefined && !supplied.artifact)
    throw new Error("Evidence content or artifact is required.");
  const workspace = realpathSync(cwd);
  let bytes: Buffer;
  if (supplied.content !== undefined) {
    bytes = Buffer.from(supplied.content, "utf8");
  } else {
    const candidate = resolve(cwd, supplied.artifact!);
    if (!existsSync(candidate))
      throw new Error("Supplied artifact must be a readable non-symlink file.");
    const candidateStat = lstatSync(candidate);
    if (candidateStat.isSymbolicLink() || !candidateStat.isFile())
      throw new Error("Supplied artifact must be a readable non-symlink file.");
    const canonical = realpathSync(candidate);
    const insideWorkspace =
      canonical === workspace || canonical.startsWith(`${workspace}${sep}`);
    if (!insideWorkspace && !options.authenticatedExternal)
      throw new Error(
        "Supplied artifact must be inside the workspace or authenticated completed subagent output.",
      );
    if (!insideWorkspace) {
      const authenticated = options.authenticatedExternal!;
      const authenticatedRoot = realpathSync(authenticated.root);
      if (
        canonical !== authenticatedRoot &&
        !canonical.startsWith(`${authenticatedRoot}${sep}`)
      )
        throw new Error(
          "Supplied artifact is outside its authenticated completed subagent output root.",
        );
      if (canonical !== resolve(authenticated.path))
        throw new Error(
          "Supplied artifact does not match its authenticated completed child output path.",
        );
      if (!Buffer.isBuffer(authenticated.bytes))
        throw new Error("Authenticated external artifact bytes are unavailable.");
      bytes = Buffer.from(authenticated.bytes);
    } else {
      bytes = readStableRegularFile(canonical);
      requireLive();
    }
  }
  const digest = sha256(bytes);
  const artifactRoot = join(dirname(goalStatePath(cwd, currentSession)), "artifacts");
  await mkdir(artifactRoot, { recursive: true });
  requireLive();
  const safeKind = kind.replace(/[^A-Za-z0-9._-]/g, "-") || "evidence";
  const target = join(artifactRoot, `${safeKind}-${digest}.md`);
  const verifyExistingTarget = async (): Promise<boolean> => {
    if (!existsSync(target)) return false;
    if (lstatSync(target).isSymbolicLink())
      throw new Error("Goal artifact target must not be a symbolic link.");
    const existing = await readFile(target);
    requireLive();
    return sha256(existing) === digest;
  };
  if (!existsSync(target)) {
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, bytes, { flag: "wx" });
      requireLive();
      try {
        // link(2) publishes without replacing a competing content-addressed
        // target. Unlike rename, it cannot overwrite bytes we did not stage.
        await link(temporary, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (!(await verifyExistingTarget()))
          throw new Error("Existing goal artifact does not match its content address.");
      }
      requireLive();
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    await rm(temporary, { force: true });
  } else if (!(await verifyExistingTarget())) {
    throw new Error("Existing goal artifact does not match its content address.");
  }
  requireLive();
  return { artifact: relative(cwd, target), digest };
}
