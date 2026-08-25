import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MemoryStore } from "./store/memory-store.js";
import type { SkillStore } from "./store/skill-store.js";
import { hermesDurableSessionIdentity, hermesSessionKey } from "./session-identity.js";
import { canonicalProjectRoot } from "./project.js";

export type ProjectContextRef = Pick<ExtensionContext, "cwd" | "sessionManager">;
export type ProjectStoreRef = MemoryStore | null | ((ctx?: ProjectContextRef) => MemoryStore | null);
export type ProjectNameRef = string | null | ((ctx?: ProjectContextRef) => string | null | undefined);
export type SkillStoreRef = SkillStore | ((ctx?: ProjectContextRef) => SkillStore | null);

export interface SessionProjectLease {
  readonly sessionKey: string;
  readonly generation: number;
  readonly token: object;
}

export function resolveProjectStore(ref: ProjectStoreRef, ctx?: ProjectContextRef): MemoryStore | null {
  return typeof ref === "function" ? ref(ctx) : ref;
}

export function resolveProjectName(ref: ProjectNameRef, ctx?: ProjectContextRef): string | null {
  const value = typeof ref === "function" ? ref(ctx) : ref;
  return value?.trim() || null;
}

export function resolveSkillStore(ref: SkillStoreRef, ctx?: ProjectContextRef): SkillStore | null {
  return typeof ref === "function" ? ref(ctx) : ref;
}

export interface SessionProjectContext<TStore = MemoryStore, TSkills = unknown> extends SessionProjectLease {
  readonly durableSessionIdentity: string | null;
  readonly projectRoot: string;
  readonly projectName: string | null;
  readonly projectMemoryDir: string | null;
  readonly store: TStore | null;
  readonly skills: TSkills | null;
  readonly owner: ProjectContextRef;
}

export interface SessionProjectContextCandidate<TStore = MemoryStore, TSkills = unknown> {
  projectRoot: string;
  projectName: string | null;
  projectMemoryDir: string | null;
  store: TStore | null;
  skills?: TSkills | null;
}

type SessionProjectInitializer<TStore, TSkills> = (
  ctx: ProjectContextRef,
  identity: { sessionKey: string; generation: number },
) => Promise<SessionProjectContextCandidate<TStore, TSkills>>;

type PendingSessionProjectContext<TStore, TSkills> = {
  generation: number;
  token: object;
  pending: Promise<SessionProjectContext<TStore, TSkills> | null>;
  published: SessionProjectContext<TStore, TSkills> | null;
};

/**
 * Owns immutable project contexts for every live Pi session. Initialization is
 * published atomically after all asynchronous loading finishes. A superseded
 * generation may finish its reads, but can never replace or mutate the live
 * session binding.
 */
export class SessionProjectRegistry<TStore = MemoryStore, TSkills = unknown> {
  private readonly sessions = new Map<string, PendingSessionProjectContext<TStore, TSkills>>();
  private readonly generations = new Map<string, number>();
  private readonly managerContexts = new Map<string, Set<string>>();

  constructor(private readonly initialize: SessionProjectInitializer<TStore, TSkills>) {}

  private identity(ctx: ProjectContextRef): { sessionKey: string; contextKey: string } {
    const sessionKey = hermesSessionKey(ctx);
    const projectRoot = canonicalProjectRoot(ctx.cwd);
    return { sessionKey, contextKey: `${sessionKey}\0${projectRoot}` };
  }

  start(ctx: ProjectContextRef): Promise<SessionProjectContext<TStore, TSkills> | null> {
    const { sessionKey, contextKey } = this.identity(ctx);
    const generation = (this.generations.get(contextKey) ?? 0) + 1;
    this.generations.set(contextKey, generation);
    const ownedContexts = this.managerContexts.get(sessionKey) ?? new Set<string>();
    ownedContexts.add(contextKey);
    this.managerContexts.set(sessionKey, ownedContexts);

    const state: PendingSessionProjectContext<TStore, TSkills> = {
      generation,
      token: Object.freeze({}),
      published: null,
      pending: Promise.resolve(null),
    };
    state.pending = this.initialize(ctx, { sessionKey, generation })
      .then((candidate) => {
        if (this.sessions.get(contextKey) !== state) return null;
        const published = Object.freeze({
          sessionKey,
          generation,
          token: state.token,
          durableSessionIdentity: hermesDurableSessionIdentity(ctx),
          projectRoot: candidate.projectRoot,
          projectName: candidate.projectName,
          projectMemoryDir: candidate.projectMemoryDir,
          store: candidate.store,
          skills: candidate.skills ?? null,
          owner: ctx,
        });
        state.published = published;
        return published;
      })
      .catch((error) => {
        if (this.sessions.get(contextKey) === state) {
          this.sessions.delete(contextKey);
          this.generations.delete(contextKey);
          ownedContexts.delete(contextKey);
          if (ownedContexts.size === 0) this.managerContexts.delete(sessionKey);
        }
        throw error;
      });
    this.sessions.set(contextKey, state);
    return state.pending;
  }

  ensure(ctx: ProjectContextRef): Promise<SessionProjectContext<TStore, TSkills> | null> {
    const existing = this.sessions.get(this.identity(ctx).contextKey);
    return existing?.pending ?? this.start(ctx);
  }

  current(ctx: ProjectContextRef): SessionProjectContext<TStore, TSkills> | null {
    return this.sessions.get(this.identity(ctx).contextKey)?.published ?? null;
  }

  isLive(lease: SessionProjectLease): boolean {
    const contextKeys = this.managerContexts.get(lease.sessionKey);
    if (!contextKeys) return false;
    for (const contextKey of contextKeys) {
      const state = this.sessions.get(contextKey);
      if (state?.generation === lease.generation && state.token === lease.token) return true;
    }
    return false;
  }

  shutdown(ctx: ProjectContextRef): SessionProjectContext<TStore, TSkills> | null {
    const { sessionKey, contextKey } = this.identity(ctx);
    const published = this.sessions.get(contextKey)?.published ?? null;
    const contextKeys = this.managerContexts.get(sessionKey);
    if (!contextKeys) return published;
    for (const ownedContextKey of contextKeys) {
      this.sessions.delete(ownedContextKey);
      this.generations.delete(ownedContextKey);
    }
    this.managerContexts.delete(sessionKey);
    return published;
  }
}
