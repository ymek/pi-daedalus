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
import { dirname, join, relative, resolve, sep } from "node:path";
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
  const lock = join(dirname(statePath), ".runtime.lock");
  return withFileLock(lock, async () => {
    if (fence && !fence())
      throw new Error("Goal mutation fenced by a retired live session.");
    return work();
  });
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
  const path = goalStatePath(cwd, currentSession);
  const text = await readFile(path, "utf8");
  const fields = parseGoalFrontmatter(text);
  const originalRequest = extractGoalSection(text, "Original request");
  if (!originalRequest) throw new Error("Goal state has no Original request.");
  return {
    path,
    text,
    fields,
    revision: numericField(fields, "revision"),
    status: (fields.status ?? "blocked") as GoalStatus,
    phase: (fields.phase ?? "intake") as GoalPhase,
    originalRequest,
  };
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
    await atomicWrite(snapshot.path, next, undefined, options.beforeCommit);
    return readGoalSnapshot(cwd, currentSession);
  });
}

export async function readGoalChecklist(
  cwd: string,
  currentSession: string,
): Promise<GoalChecklist> {
  const path = goalChecklistPath(cwd, currentSession);
  if (!existsSync(path))
    return { schemaVersion: 1, revision: 0, items: [], lanes: [] };
  let value: GoalChecklist;
  try {
    value = JSON.parse(await readFile(path, "utf8")) as GoalChecklist;
  } catch (error) {
    throw new Error(`Invalid goal checklist JSON at ${path}: ${String(error)}`);
  }
  if (value.schemaVersion !== 1 || !Array.isArray(value.items))
    throw new Error(`Invalid goal checklist at ${path}.`);
  return {
    ...value,
    items: value.items.map((item) => ({
      ...item,
      allowedPaths: Array.isArray(item.allowedPaths) ? item.allowedPaths : [],
    })),
    lanes: Array.isArray(value.lanes)
      ? value.lanes.map((lane) => ({
          ...lane,
          recoveryHistory: Array.isArray(lane.recoveryHistory)
            ? lane.recoveryHistory
            : [],
        }))
      : [],
  };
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
    await atomicWrite(
      goalChecklistPath(cwd, currentSession),
      `${JSON.stringify(next, null, 2)}\n`,
      fence,
      options.beforeCommit,
    );
    return next;
  });
}

export async function appendGoalTasks(
  cwd: string,
  expectedRevision: number,
  tasks: Array<
    Pick<GoalTask, "id" | "text" | "priority" | "source" | "allowedPaths">
  >,
  currentSession: string,
  options: {
    mutationAllowed?: () => boolean;
    beforeCommit?: () => Promise<void> | void;
  } = {},
): Promise<GoalChecklist> {
  return updateGoalChecklist(cwd, expectedRevision, (current) => {
    const known = new Map(current.items.map((item) => [item.id, item]));
    const nextRevision = current.revision + 1;
    for (const task of tasks) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(task.id))
        throw new Error(`Invalid goal task id: ${task.id}.`);
      if (task.allowedPaths.length === 0)
        throw new Error(`Goal task ${task.id} requires at least one allowed path.`);
      if (new Set(task.allowedPaths).size !== task.allowedPaths.length)
        throw new Error(`Goal task ${task.id} has duplicate allowed paths.`);
      const previous = known.get(task.id);
      if (previous) {
        if (
          previous.text !== task.text ||
          previous.priority !== task.priority ||
          previous.source !== task.source
        )
          throw new Error(`Goal task ${task.id} is immutable once accepted.`);
        continue;
      }
      known.set(task.id, {
        ...task,
        addedInVersion: nextRevision,
        status: "UNKNOWN",
        evidenceRevision: -1,
        allowedPaths: task.allowedPaths,
      });
    }
    return {
      schemaVersion: 1,
      revision: nextRevision,
      items: [...known.values()],
      lanes: current.lanes,
    };
  }, currentSession, options);
}

export async function artifactDigest(path: string): Promise<string> {
  return sha256(await readFile(path));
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

function readFromStableRegularFile(
  path: string,
  reader: (descriptor: number, size: number) => Buffer,
): Buffer {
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
