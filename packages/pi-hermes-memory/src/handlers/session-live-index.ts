import type { DatabaseManager } from '../store/db.js';
import { indexLiveSession } from '../store/session-indexer.js';
import { hermesSessionKey } from '../session-identity.js';

export const SESSION_LIVE_INDEX_DELAY_MS = 50;
export const SESSION_LIVE_INDEX_SHUTDOWN_TIMEOUT_MS = 5000;

type SetTimeoutFn = (callback: () => void, ms: number) => unknown;

type SessionManagerSnapshot = Parameters<typeof indexLiveSession>[1];

export interface SessionLiveIndexState {
  inProgress: boolean;
  promise: Promise<void> | null;
  cancel?: () => void;
}

export const sessionLiveIndexState: SessionLiveIndexState = {
  inProgress: false,
  promise: null,
};
const sessionLiveIndexStates = new Map<string, SessionLiveIndexState>();

function stateForSession(sessionManager: SessionManagerSnapshot): SessionLiveIndexState {
  const key = hermesSessionKey({ cwd: "", sessionManager } as any);
  let state = sessionLiveIndexStates.get(key);
  if (!state) {
    state = { inProgress: false, promise: null };
    sessionLiveIndexStates.set(key, state);
  }
  return state;
}

export interface ScheduleLiveSessionIndexOptions {
  state?: SessionLiveIndexState;
  setTimeoutFn?: SetTimeoutFn;
  clearTimeoutFn?: (handle: unknown) => void;
  indexLiveSessionFn?: typeof indexLiveSession;
  delayMs?: number;
  onError?: (error: unknown) => void;
}

/**
 * Schedule non-blocking indexing of the current live session.
 *
 * Pi emits message_end before it appends the finalized message to the JSONL
 * session file/session manager. Deferring briefly lets Pi persist the entry
 * first, then we index any message ids not already present in SQLite. Multiple
 * message_end events in the same window coalesce into one all-missing sync.
 */
export function scheduleLiveSessionIndex(
  dbManager: DatabaseManager,
  sessionManager: SessionManagerSnapshot,
  options: ScheduleLiveSessionIndexOptions = {},
): boolean {
  const state = options.state ?? stateForSession(sessionManager);
  if (state.inProgress) {
    return false;
  }

  const setTimeoutFn = options.setTimeoutFn ?? setTimeout;
  const indexLiveSessionFn = options.indexLiveSessionFn ?? indexLiveSession;
  const delayMs = options.delayMs ?? SESSION_LIVE_INDEX_DELAY_MS;

  state.inProgress = true;
  state.promise = new Promise<void>((resolve) => {
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      state.inProgress = false;
      state.promise = null;
      state.cancel = undefined;
      resolve();
    };
    const handle = setTimeoutFn(() => {
      try {
        dbManager.withCorruptionRecovery(() => {
          indexLiveSessionFn(dbManager, sessionManager);
        });
      } catch (err) {
        try { options.onError?.(err); } catch { /* best effort */ }
      } finally {
        settle();
      }
    }, delayMs);
    state.cancel = () => {
      try {
        (options.clearTimeoutFn ?? clearTimeout)(handle as ReturnType<typeof setTimeout>);
      } finally {
        settle();
      }
    };
  });

  return true;
}

export async function waitForLiveSessionIndex(
  timeoutMs = SESSION_LIVE_INDEX_SHUTDOWN_TIMEOUT_MS,
  state?: SessionLiveIndexState,
): Promise<boolean> {
  const promises = state
    ? (state.inProgress && state.promise ? [state.promise] : [])
    : [...sessionLiveIndexStates.values()]
      .filter((candidate) => candidate.inProgress && candidate.promise)
      .map((candidate) => candidate.promise!);
  if (promises.length === 0) {
    return true;
  }

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.all(promises).then(() => true),
      new Promise<boolean>((resolve) => {
        timeout = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export function cancelSessionLiveIndex(sessionManager: SessionManagerSnapshot): void {
  const key = hermesSessionKey({ cwd: "", sessionManager } as any);
  const state = sessionLiveIndexStates.get(key);
  state?.cancel?.();
  sessionLiveIndexStates.delete(key);
}

export async function waitForSessionLiveIndex(
  sessionManager: SessionManagerSnapshot,
  timeoutMs = SESSION_LIVE_INDEX_SHUTDOWN_TIMEOUT_MS,
): Promise<boolean> {
  const key = hermesSessionKey({ cwd: "", sessionManager } as any);
  const state = sessionLiveIndexStates.get(key);
  if (!state) return true;
  try {
    return await waitForLiveSessionIndex(timeoutMs, state);
  } finally {
    if (!state.inProgress) sessionLiveIndexStates.delete(key);
  }
}
