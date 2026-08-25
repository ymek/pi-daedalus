import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  CONFIG_DIR_NAME,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export type GoalFields = Record<string, string>;

/** Stable identity for one concrete goal instance within a Pi session. */
export function goalIdentity(fields: GoalFields): string {
  if (fields.creation_request_id) return fields.creation_request_id;
  if (fields.started_at && fields.original_request_sha256)
    return `${fields.started_at}:${fields.original_request_sha256}`;
  return "";
}

export type TextDocument = {
  lines: string[];
  lineEnding: "\n" | "\r\n";
};

export function splitDocument(text: string): TextDocument {
  return {
    lines: text.split(/\r?\n/),
    lineEnding: text.includes("\r\n") ? "\r\n" : "\n",
  };
}

export function parseGoalFrontmatter(text: string): GoalFields {
  const { lines } = splitDocument(text);
  if (lines[0] !== "---") return Object.create(null) as GoalFields;
  const end = lines.indexOf("---", 1);
  if (end < 0) return Object.create(null) as GoalFields;

  const fields = Object.create(null) as GoalFields;
  for (const line of lines.slice(1, end)) {
    const separator = line.indexOf(":");
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    const value = line
      .slice(separator + 1)
      .trim()
      .replace(/^"|"$/g, "");
    fields[key] = value;
  }
  return fields;
}

export function replaceGoalField(
  text: string,
  key: string,
  value: string | number,
): string {
  const document = splitDocument(text);
  const { lines, lineEnding } = document;
  const frontmatterEnd = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  if (frontmatterEnd < 0) return text;

  const replacement = `${key}: ${JSON.stringify(value)}`;
  const relativeIndex = lines
    .slice(1, frontmatterEnd)
    .findIndex((line) => line.startsWith(`${key}:`));
  if (relativeIndex >= 0) lines[relativeIndex + 1] = replacement;
  else lines.splice(1, 0, replacement);
  return lines.join(lineEnding);
}

export function extractGoalSection(text: string, heading: string): string {
  const { lines } = splitDocument(text);
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`);
  if (start < 0) return "";
  const relativeEnd = lines
    .slice(start + 1)
    .findIndex((line) => line.startsWith("## "));
  const end = relativeEnd < 0 ? lines.length : start + 1 + relativeEnd;
  return lines
    .slice(start + 1, end)
    .join("\n")
    .trim();
}

const goalWorkspaceRoots = new Map<string, string>();

export function goalWorkspaceRoot(cwd: string): string {
  const normalized = resolve(cwd);
  const cached = goalWorkspaceRoots.get(normalized);
  if (cached) return cached;
  let root = normalized;
  try {
    root = resolve(
      execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd: normalized,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim(),
    );
  } catch {
    // Non-Git workspaces are scoped to their resolved Pi cwd.
  }
  goalWorkspaceRoots.set(normalized, root);
  return root;
}

export function goalRootPath(cwd: string): string {
  return join(goalWorkspaceRoot(cwd), CONFIG_DIR_NAME, "goal");
}

export function goalSessionKey(currentSession: string): string {
  if (!currentSession.trim())
    throw new Error("A stable Pi session identity is required for goal state.");
  return createHash("sha256").update(currentSession).digest("hex").slice(0, 24);
}

export function goalSessionStatePath(
  cwd: string,
  currentSession: string,
): string {
  return join(
    goalRootPath(cwd),
    "sessions",
    goalSessionKey(currentSession),
    "state.md",
  );
}

export function goalStatePath(
  cwd: string,
  currentSession: string,
): string {
  return goalSessionStatePath(cwd, currentSession);
}

/**
 * Stable identity for the session leaf that produced an event.
 *
 * Per-leaf continuation idempotency keys off this value. Real Pi sessions always
 * expose `getLeafId()`; the file/id fallback keeps harnesses and older cores
 * working while still distinguishing sessions.
 */
export function settledLeaf(ctx: ExtensionContext): string {
  const manager = ctx.sessionManager as {
    getLeafId?: () => string | null;
    getSessionFile?: () => string | null;
    getSessionId?: () => string | null;
  };
  try {
    const leaf =
      typeof manager.getLeafId === "function" ? manager.getLeafId() : null;
    if (typeof leaf === "string" && leaf) return leaf;
  } catch {
    // Fall through to coarser identity below.
  }
  const file =
    typeof manager.getSessionFile === "function"
      ? manager.getSessionFile()
      : undefined;
  if (file) return file;
  const id =
    typeof manager.getSessionId === "function"
      ? manager.getSessionId()
      : undefined;
  return id ?? "unknown-session";
}

export function sessionIdentity(ctx: ExtensionContext): string {
  const manager = ctx.sessionManager as {
    getSessionFile?: () => string | null;
    getSessionId?: () => string | null;
  };
  const file =
    typeof manager.getSessionFile === "function"
      ? manager.getSessionFile()
      : undefined;
  if (file) return file;
  const id =
    typeof manager.getSessionId === "function"
      ? manager.getSessionId()
      : undefined;
  return id ?? "";
}

const liveSessionIdentities = new WeakMap<object, string>();
const liveSessionCapabilities = new WeakMap<object, object>();
const liveSessionCapabilityIdentities = new WeakMap<object, string>();
const liveSessionCapabilityManagers = new WeakMap<object, object>();
const retiredLiveSessionCapabilities = new WeakSet<object>();
let nextLiveSessionIdentity = 0;

/** Process-local identity for one live session-manager instance. */
export function liveSessionIdentity(ctx: ExtensionContext): string {
  const manager = ctx.sessionManager as object;
  const current = liveSessionIdentities.get(manager);
  if (current) return current;
  const created = `live-session-${++nextLiveSessionIdentity}`;
  liveSessionIdentities.set(manager, created);
  return created;
}

function createLiveSessionCapability(ctx: ExtensionContext): object {
  const manager = ctx.sessionManager as object;
  const created = Object.freeze(Object.create(null)) as object;
  liveSessionCapabilities.set(manager, created);
  liveSessionCapabilityIdentities.set(created, liveSessionIdentity(ctx));
  liveSessionCapabilityManagers.set(created, manager);
  return created;
}

/**
 * Register a capability only at the host's explicit session-start boundary.
 * Reusing a manager object for a later host session is supported, but a late
 * callback cannot reactivate its retired capability by merely asking for one.
 */
export function activateLiveSessionCapability(ctx: ExtensionContext): object {
  const manager = ctx.sessionManager as object;
  const current = liveSessionCapabilities.get(manager);
  if (current && !retiredLiveSessionCapabilities.has(current)) return current;
  return createLiveSessionCapability(ctx);
}

/** Unforgeable process-local proof that an event came from one live manager. */
export function liveSessionCapability(ctx: ExtensionContext): object {
  const manager = ctx.sessionManager as object;
  const current = liveSessionCapabilities.get(manager);
  if (current && !retiredLiveSessionCapabilities.has(current)) return current;
  if (current)
    throw new Error("The live session capability has already been retired.");
  // Compatibility for command/tool entry points invoked before a host emits its
  // first session_start. Once shutdown has occurred, only the explicit
  // activation function above may establish a new capability.
  return createLiveSessionCapability(ctx);
}

/** Verify a live event discriminator without treating it as durable authority. */
export function authenticatesLiveSessionCapability(
  identity: string,
  capability: unknown,
): boolean {
  return (
    typeof capability === "object" &&
    capability !== null &&
    liveSessionCapabilityIdentities.get(capability) === identity &&
    !retiredLiveSessionCapabilities.has(capability) &&
    liveSessionCapabilities.get(liveSessionCapabilityManagers.get(capability)!) ===
      capability
  );
}

/** Capture a lease whose validity can be checked after arbitrary awaits. */
export function liveSessionFence(ctx: ExtensionContext): () => boolean {
  const identity = liveSessionIdentity(ctx);
  const capability = liveSessionCapability(ctx);
  return () => authenticatesLiveSessionCapability(identity, capability);
}

/** Fence late live-routing work after this manager has shut down. */
export function retireLiveSessionCapability(ctx: ExtensionContext): void {
  const manager = ctx.sessionManager as object;
  const capability = liveSessionCapabilities.get(manager);
  if (capability) retiredLiveSessionCapabilities.add(capability);
}

export const GOAL_WORKSPACE_BOUND_EVENT = "goal:workspace-bound";
export const CONDUCTOR_NATIVE_RECEIPT_EVENT = "conductor:native-receipt";

export type GoalWorkspaceBindingRecord = {
  version: 1;
  sessionId: string;
  liveSessionId?: string;
  liveSessionCapability?: object;
  workspace: string;
  requestId: string;
};

function authenticateGoalWorkspaceBinding(
  data: GoalWorkspaceBindingRecord,
  currentSession: string,
): string {
  try {
    const workspace = realpathSync(resolve(data.workspace));
    let gitRoot: string | undefined;
    try {
      gitRoot = realpathSync(
        execFileSync("git", ["rev-parse", "--show-toplevel"], {
          cwd: workspace,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim(),
      );
    } catch {
      // Session-scoped non-Git goals are valid and bind to their canonical cwd.
    }
    if (gitRoot && workspace !== gitRoot)
      throw new Error("binding is not the canonical Git root");
    const fields = parseGoalFrontmatter(
      readFileSync(goalSessionStatePath(workspace, currentSession), "utf8"),
    );
    const persistedGoalIdentity = goalIdentity(fields);
    if (
      data.sessionId !== currentSession ||
      !data.requestId ||
      fields.conversation_id !== currentSession ||
      (fields.creation_request_id !== data.requestId &&
        persistedGoalIdentity !== data.requestId) ||
      !fields.workspace_root ||
      realpathSync(resolve(fields.workspace_root)) !== workspace
    )
      throw new Error(
        "binding is not authenticated by the session-owned goal state",
      );
    return workspace;
  } catch (error) {
    throw new Error(
      `The goal workspace binding is invalid or unavailable: ${String(error)}`,
    );
  }
}

export function completedNativeRunRecorded(
  entries: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>,
  currentSession: string,
  goalId: string,
  runId: string,
): boolean {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (
      entry.type !== "custom" ||
      entry.customType !== "conductor-native-receipt"
    )
      continue;
    const data = entry.data as
      | {
          status?: unknown;
          runIds?: unknown;
          sessionId?: unknown;
          goalId?: unknown;
          eventKey?: unknown;
        }
      | undefined;
    if (
      data?.sessionId !== currentSession ||
      data?.goalId !== goalId ||
      typeof data.eventKey !== "string" ||
      data.eventKey.length === 0 ||
      !Array.isArray(data.runIds) ||
      !data.runIds.includes(runId) ||
      !["complete", "failed"].includes(String(data.status))
    )
      continue;
    return data.status === "complete";
  }
  return false;
}

export function goalWorkspaceBindingRecord(
  entries: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>,
  currentSession: string,
): GoalWorkspaceBindingRecord | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type !== "custom" || entry.customType !== "goal-workspace-binding")
      continue;
    const data = entry.data as Partial<GoalWorkspaceBindingRecord> | undefined;
    if (
      data?.version === 1 &&
      data.sessionId === currentSession &&
      typeof data.workspace === "string" &&
      data.workspace.trim() &&
      typeof data.requestId === "string"
    ) {
      const record: GoalWorkspaceBindingRecord = {
        version: 1,
        sessionId: currentSession,
        workspace: data.workspace,
        requestId: data.requestId,
      };
      return {
        ...record,
        workspace: authenticateGoalWorkspaceBinding(record, currentSession),
      };
    }
  }
  return undefined;
}

export function goalWorkspaceBinding(
  entries: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>,
  currentSession: string,
): string | undefined {
  return goalWorkspaceBindingRecord(entries, currentSession)?.workspace;
}

export function goalBelongsToSession(
  fields: GoalFields,
  currentSession: string,
): boolean {
  return Boolean(
    currentSession && fields.conversation_id === currentSession,
  );
}

/**
 * Synchronously read the active goal contract for a workspace only when it is
 * explicitly owned by the current Pi session. Repository-root state is not a
 * supported control surface; only session-scoped state can become active.
 */
export function activeGoalForSession(
  cwd: string,
  currentSession: string,
): { path: string; state: string; fields: GoalFields } | undefined {
  if (!currentSession.trim()) return undefined;
  const path = goalStatePath(cwd, currentSession);
  let state: string;
  try {
    state = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  const fields = parseGoalFrontmatter(state);
  if (fields.status !== "active") return undefined;
  if (!goalBelongsToSession(fields, currentSession)) return undefined;
  return { path, state, fields };
}
