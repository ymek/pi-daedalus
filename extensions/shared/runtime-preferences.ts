import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { withFileLockSync } from "./file-lock.ts";

export type ApprovalPreference = "manual" | "auto";

export type ModelFailureClass =
  | "auth"
  | "permission-quota"
  | "rate-limit"
  | "provider"
  | "network";

export type ModelCooldown = {
  version: 1;
  profile: "personal" | "work-safe";
  model: string;
  classification: ModelFailureClass;
  observedAt: number;
  expiresAt: number;
  evidence: string;
  attempts: number;
};

export type RuntimePreferences = {
  approvalMode: ApprovalPreference;
  /** Trusted fallback repository when Pi starts outside a Git worktree. */
  defaultWorkspace: string;
  /** Randomly rotate the parent across the preferred model pool. */
  modelAuto: boolean;
  /** Fail over transiently even when parent model rotation is disabled. */
  modelFailover: boolean;
  modelCooldowns: Record<string, ModelCooldown>;
};

export const DEFAULT_RUNTIME_PREFERENCES: RuntimePreferences = {
  approvalMode: "manual",
  defaultWorkspace: "",
  modelAuto: false,
  modelFailover: true,
  modelCooldowns: {},
};

export function runtimePreferencesPath(): string {
  const agentDir =
    process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, "engineering-stack-preferences.json");
}

function decodePreferences(value: unknown): RuntimePreferences {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return { ...DEFAULT_RUNTIME_PREFERENCES, modelCooldowns: {} };
  const candidate = value as Record<string, unknown>;
  const modelCooldowns: Record<string, ModelCooldown> = {};
  if (
    candidate.modelCooldowns &&
    typeof candidate.modelCooldowns === "object" &&
    !Array.isArray(candidate.modelCooldowns)
  ) {
    for (const [key, raw] of Object.entries(candidate.modelCooldowns)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const cooldown = raw as Partial<ModelCooldown>;
      if (
        cooldown.version !== 1 ||
        !["personal", "work-safe"].includes(cooldown.profile ?? "") ||
        typeof cooldown.model !== "string" ||
        !["auth", "permission-quota", "rate-limit", "provider", "network"].includes(
          cooldown.classification ?? "",
        ) ||
        typeof cooldown.observedAt !== "number" ||
        typeof cooldown.expiresAt !== "number" ||
        cooldown.expiresAt <= cooldown.observedAt ||
        typeof cooldown.evidence !== "string" ||
        typeof cooldown.attempts !== "number"
      )
        continue;
      modelCooldowns[key] = cooldown as ModelCooldown;
    }
  }
  return {
    approvalMode: candidate.approvalMode === "auto" ? "auto" : "manual",
    defaultWorkspace:
      typeof candidate.defaultWorkspace === "string"
        ? candidate.defaultWorkspace.trim()
        : "",
    modelAuto: candidate.modelAuto === true,
    // Existing preference files predate this field. Failover is safe-on unless
    // the operator explicitly disables it.
    modelFailover: candidate.modelFailover !== false,
    modelCooldowns,
  };
}

export function readRuntimePreferences(): RuntimePreferences {
  try {
    return decodePreferences(
      JSON.parse(readFileSync(runtimePreferencesPath(), "utf8")),
    );
  } catch {
    return { ...DEFAULT_RUNTIME_PREFERENCES, modelCooldowns: {} };
  }
}

function gitWorkspace(path: string): string | undefined {
  try {
    return realpathSync(
      execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd: realpathSync(resolve(path)),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim(),
    );
  } catch {
    return undefined;
  }
}

/** Prefer the live Git worktree; otherwise use the configured trusted fallback. */
export function preferredWorkspace(cwd: string): string {
  const live = gitWorkspace(cwd);
  if (live) {
    try {
      // Keep the caller's spelling when it already names the repository root;
      // replacing /var with /private/var can invalidate signed handoff paths.
      if (realpathSync(resolve(cwd)) === live) return resolve(cwd);
    } catch {
      // Fall through to the validated Git root.
    }
    return live;
  }
  const resolvedCwd = (() => {
    try {
      return realpathSync(resolve(cwd));
    } catch {
      return resolve(cwd);
    }
  })();
  const home = (() => {
    try {
      return realpathSync(homedir());
    } catch {
      return resolve(homedir());
    }
  })();
  // A fallback is only appropriate for Pi's ambient $HOME launch. A deliberate
  // non-Git cwd may be a new project and must never be silently redirected.
  if (resolvedCwd !== home) return resolvedCwd;
  const configured = readRuntimePreferences().defaultWorkspace;
  return (configured && gitWorkspace(configured)) || resolvedCwd;
}

export function contextAtPreferredWorkspace<T extends { cwd: string }>(
  ctx: T,
): T {
  const workspace = preferredWorkspace(ctx.cwd);
  return workspace === resolve(ctx.cwd) ? ctx : { ...ctx, cwd: workspace };
}

export function updateRuntimePreferencesWith(
  update: (current: RuntimePreferences) => RuntimePreferences,
): RuntimePreferences {
  return withFileLockSync(`${runtimePreferencesPath()}.lock`, () => {
    const next = decodePreferences(update(readRuntimePreferences()));
    const destination = runtimePreferencesPath();
    const temporary = `${destination}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(temporary, destination);
    return next;
  });
}

export function updateRuntimePreferences(
  patch: Partial<RuntimePreferences>,
): RuntimePreferences {
  return updateRuntimePreferencesWith((current) => ({ ...current, ...patch }));
}
