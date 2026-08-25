import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type SessionContext = Pick<ExtensionContext, "cwd" | "sessionManager">;

const liveSessionKeys = new WeakMap<object, string>();
let liveSessionSequence = 0;

function safeValue(read: (() => string | null | undefined) | undefined): string | null {
  if (!read) return null;
  try {
    const value = read();
    return typeof value === "string" && value.trim() ? value : null;
  } catch {
    return null;
  }
}

export function hermesDurableSessionIdentity(ctx: SessionContext): string | null {
  const manager = ctx?.sessionManager as {
    getSessionFile?: () => string | null;
    getSessionId?: () => string | null;
    getLeafId?: () => string | null;
  } | null | undefined;
  if (!manager || typeof manager !== "object") return null;
  const file = safeValue(manager.getSessionFile?.bind(manager));
  if (file) return `file:${file}`;
  const id = safeValue(manager.getSessionId?.bind(manager));
  if (id) return `id:${id}`;
  const leaf = safeValue(manager.getLeafId?.bind(manager));
  if (leaf) return `leaf:${leaf}`;
  return null;
}

/**
 * Return the identity of one live runtime session. Durable file/id attribution
 * is deliberately only a readable prefix: ownership always includes a stable
 * WeakMap token for the concrete session-manager object, so concurrent live
 * managers can never alias even when they expose the same session file.
 */
export function hermesSessionKey(ctx: SessionContext): string {
  const manager = ctx?.sessionManager as object | null | undefined;
  if (manager && typeof manager === "object") {
    const existing = liveSessionKeys.get(manager);
    if (existing) return existing;
    liveSessionSequence += 1;
    const durable = hermesDurableSessionIdentity(ctx);
    const created = `${durable ?? "session"}#live:${liveSessionSequence}`;
    liveSessionKeys.set(manager, created);
    return created;
  }

  const owner = ctx && typeof ctx === "object" ? ctx as object : null;
  if (owner) {
    const existing = liveSessionKeys.get(owner);
    if (existing) return existing;
    liveSessionSequence += 1;
    const created = `context#live:${liveSessionSequence}`;
    liveSessionKeys.set(owner, created);
    return created;
  }

  return "hermes-malformed-context";
}
