/**
 * Pi Hermes Memory Extension
 *
 * Brings Hermes-style persistent memory and a learning loop to any Pi user.
 * After `pi install`, users get:
 *
 * 1. Persistent Memory — MEMORY.md + USER.md that survive across sessions
 * 2. Background Learning Loop — auto-saves notable facts every N turns
 * 3. Session-End Flush — saves memories before compaction/shutdown
 * 4. Auto-Consolidation — merges memory when full instead of erroring
 * 5. Correction Detection — immediate save on user corrections
 * 6. Procedural Skills — SKILL.md files for reusable procedures
 * 7. Tool-Call-Aware Nudge — review triggers on tool call count too
 * 8. /memory-insights — shows what's stored
 * 9. /memory-skills — lists procedural skills
 * 10. /memory-consolidate — manual consolidation trigger
 * 11. /memory-interview — onboarding interview to pre-fill user profile
 * 12. /memory-switch-project — list project memories
 * 13. Context Fencing — <memory-context> tags prevent injection through stored memory
 * 14. Memory Aging — entry timestamps guide consolidation
 *
 * See docs/ROADMAP.md for full roadmap and Hermes competitive analysis.
 */

import * as path from "node:path";
import * as fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { MemoryStore } from "./store/memory-store.js";
import { SkillStore } from "./store/skill-store.js";
import { DatabaseManager } from "./store/db.js";
import { indexSession, upsertSessionFileMetadata } from "./store/session-indexer.js";
import { scheduleSessionBackfill } from "./handlers/session-backfill.js";
import { cancelSessionLiveIndex, scheduleLiveSessionIndex, waitForSessionLiveIndex, SESSION_LIVE_INDEX_SHUTDOWN_TIMEOUT_MS } from "./handlers/session-live-index.js";
import { parseSessionFile } from "./store/session-parser.js";
import { registerMemoryTool } from "./tools/memory-tool.js";
import { registerSkillTool } from "./tools/skill-tool.js";
import { registerSessionSearchTool } from "./tools/session-search-tool.js";
import { registerMemorySearchTool } from "./tools/memory-search-tool.js";
import { setupBackgroundReview } from "./handlers/background-review.js";
import { setupSessionFlush } from "./handlers/session-flush.js";
import { registerInsightsCommand } from "./handlers/insights.js";
import { triggerConsolidation, registerConsolidateCommand } from "./handlers/auto-consolidate.js";
import { setupCorrectionDetector } from "./handlers/correction-detector.js";
import { registerSkillsCommand } from "./handlers/skills-command.js";
import { registerInterviewCommand } from "./handlers/interview.js";
import { registerSwitchProjectCommand } from "./handlers/switch-project.js";
import { registerIndexSessionsCommand } from "./handlers/index-sessions.js";
import { registerLearnMemoryCommand } from "./handlers/learn-memory.js";
import { migrateThenSyncMarkdownMemories, registerSyncMarkdownMemoriesCommand } from "./handlers/sync-markdown-memories.js";
import { registerPreviewContextCommand } from "./handlers/preview-context.js";
import { registerStandingPinCommand } from "./handlers/standing-pin.js";
import { StandingInstructions } from "./store/standing-instructions.js";
import { STANDING_FILE } from "./constants.js";
import { loadConfig } from "./config.js";
import { shouldWarnAutoConsolidationFailure } from "./auto-consolidation-warning.js";
import { canonicalProjectRoot, detectProject, detectProjectSkills } from "./project.js";
import { buildPromptContext } from "./prompt-context.js";
import { migrateLegacyProjectMemoryDirs } from "./project-memory-migration.js";
import { AGENT_ROOT } from "./paths.js";
import { isDatabaseMigrationPending } from "./extension-root-migration.js";
import { SessionProjectRegistry } from "./project-context.js";

export function resolveProjectSkillDiscovery(
  skillStore: SkillStore,
  projectsMemoryDir: string | undefined,
  cwd?: string,
): { skillPaths: string[] } {
  const detected = detectProjectSkills(projectsMemoryDir, cwd);
  skillStore.setProjectContext(detected.name, detected.skillsDir);

  // Pi auto-discovers its own `~/.pi/agent/skills/`, but this extension keeps
  // its generated skills in a directory of its own so users can audit, wipe, or
  // ignore them without touching skills they installed themselves (#126). Both
  // of ours must therefore be contributed here.
  const skillPaths = [skillStore.getGlobalSkillsDir()];
  if (detected.skillsDir) skillPaths.push(detected.skillsDir);
  return { skillPaths };
}

export function registerProjectSkillDiscoveryHandler(
  pi: Pick<ExtensionAPI, "on">,
  skillStore: SkillStore,
  projectsMemoryDir: string | undefined,
): void {
  pi.on("resources_discover", async (event, _ctx) => {
    return resolveProjectSkillDiscovery(skillStore, projectsMemoryDir, (event as { cwd?: string }).cwd);
  });
}

export default function (pi: ExtensionAPI) {
  const config = loadConfig();

  const agentRoot = AGENT_ROOT;
  const legacyGlobalDir = path.join(agentRoot, "memory");
  const defaultGlobalDir = path.join(agentRoot, "pi-hermes-memory");

  const configuredMemoryDir = config.memoryDir?.trim();
  const pointsToLegacyMemoryDir = configuredMemoryDir
    ? path.resolve(configuredMemoryDir) === path.resolve(legacyGlobalDir)
    : false;

  const globalDir = !configuredMemoryDir || pointsToLegacyMemoryDir
    ? defaultGlobalDir
    : configuredMemoryDir;

  const shouldMigrateExtensionRoot = !configuredMemoryDir || pointsToLegacyMemoryDir;
  let persistenceInitialized = false;
  let persistenceInitialization: Promise<void> | null = null;
  let globalStoreLoad: Promise<void> | null = null;
  let standingStoreLoad: Promise<void> | null = null;

  const store = new MemoryStore({ ...config, memoryDir: globalDir });
  const globalSkillStore = new SkillStore({
    globalSkillsDir: path.join(globalDir, "skills"),
    piGlobalSkillsDir: path.join(agentRoot, "skills"),
    projectSkillsDir: null,
    projectName: null,
    legacySkillsDir: path.join(legacyGlobalDir, "skills"),
    migrationSentinelPath: path.join(globalDir, ".skills-migrated-to-extension-storage"),
  });
  const dbManager = new DatabaseManager(globalDir);
  let databaseMigrationPending = shouldMigrateExtensionRoot
    && isDatabaseMigrationPending(legacyGlobalDir, globalDir);
  if (databaseMigrationPending) {
    dbManager.setOpenGuard(() => {
      if (databaseMigrationPending) {
        throw new Error("Legacy sessions.db migration is pending");
      }
    });
  }
  const sessionsDir = path.join(agentRoot, "sessions");

  // Keep project memory available for users upgrading from the old
  // ~/.pi/agent/<project>/ layout. This is non-destructive: legacy folders
  // remain in place while entries are copied/merged into projects-memory/.
  migrateLegacyProjectMemoryDirs(agentRoot, config.projectsMemoryDir);
  // Detect project from cwd using shared helper
  // Project-scoped store: ~/.pi/agent/<projectsMemoryDir>/<project_name>/
  const createProjectStore = (projectInfo: ReturnType<typeof detectProject>): MemoryStore | null => {
    if (!projectInfo.memoryDir) return null;
    return new MemoryStore({
      ...config,
      memoryCharLimit: config.projectCharLimit,
      memoryDir: projectInfo.memoryDir,
    });
  };
  let configureProjectStore: (candidate: MemoryStore | null) => void = () => {};
  let configureMemoryToolProjectStore: (candidate: MemoryStore | null, projectName?: string | null) => void = () => {};
  let skillMigration: Promise<void> | null = null;
  const ensureSkillMigration = (): Promise<void> => {
    if (!skillMigration) {
      const attempt = globalSkillStore.migrateLegacySkills().then(() => undefined);
      const guarded = attempt.catch((error) => {
        if (skillMigration === guarded) skillMigration = null;
        throw error;
      });
      skillMigration = guarded;
    }
    return skillMigration;
  };

  const projectContexts = new SessionProjectRegistry<MemoryStore, SkillStore>(async (ctx) => {
    const project = detectProject(config.projectsMemoryDir, ctx.cwd);
    const projectStore = createProjectStore(project);
    const skillStore = new SkillStore({
      globalSkillsDir: path.join(globalDir, "skills"),
      piGlobalSkillsDir: path.join(agentRoot, "skills"),
      projectSkillsDir: project.memoryDir ? path.join(project.memoryDir, "skills") : null,
      projectName: project.name,
      legacySkillsDir: path.join(legacyGlobalDir, "skills"),
      migrationSentinelPath: path.join(globalDir, ".skills-migrated-to-extension-storage"),
    });

    configureProjectStore(projectStore);
    configureMemoryToolProjectStore(projectStore, project.name);
    await ensureSkillMigration();
    await skillStore.ensureDiscoveredRoots();
    if (projectStore) await projectStore.loadFromDisk();

    return {
      projectRoot: canonicalProjectRoot(ctx.cwd),
      projectName: project.name,
      projectMemoryDir: project.memoryDir,
      store: projectStore,
      skills: skillStore,
    };
  });
  const projectStoreRef = (ctx?: Parameters<typeof projectContexts.current>[0]) => ctx ? projectContexts.current(ctx)?.store ?? null : null;
  const projectNameRef = (ctx?: Parameters<typeof projectContexts.current>[0]) => ctx ? projectContexts.current(ctx)?.projectName ?? null : null;
  const skillStoreRef = (ctx?: Parameters<typeof projectContexts.current>[0]) => ctx ? projectContexts.current(ctx)?.skills ?? null : null;
  const captureProjectContextLease = (ctx?: Parameters<typeof projectContexts.current>[0]) =>
    ctx ? projectContexts.current(ctx) : null;
  const shutdownProjectContexts = new WeakMap<object, NonNullable<ReturnType<typeof projectContexts.shutdown>>>();
  const shutdownManagerKey = (ctx?: Parameters<typeof projectContexts.current>[0]): object | null =>
    ctx && typeof ctx.sessionManager === "object" && ctx.sessionManager !== null
      ? ctx.sessionManager
      : null;
  const shutdownProjectStoreRef = (ctx?: Parameters<typeof projectContexts.current>[0]) => {
    const live = ctx ? projectContexts.current(ctx) : null;
    const manager = shutdownManagerKey(ctx);
    return live?.store ?? (manager ? shutdownProjectContexts.get(manager)?.store ?? null : null);
  };
  const shutdownProjectNameRef = (ctx?: Parameters<typeof projectContexts.current>[0]) => {
    const live = ctx ? projectContexts.current(ctx) : null;
    const manager = shutdownManagerKey(ctx);
    return live?.projectName ?? (manager ? shutdownProjectContexts.get(manager)?.projectName ?? null : null);
  };
  // This is intentionally the first shutdown handler registered by Hermes.
  // Pi awaits handlers in registration order, so generic tool/modal leases
  // must retire before background cancellation, correction draining, and the
  // explicitly trusted bounded shutdown flush.
  pi.on("session_shutdown", (_event, ctx) => {
    const retired = projectContexts.shutdown(ctx);
    const manager = shutdownManagerKey(ctx);
    if (retired && manager) shutdownProjectContexts.set(manager, retired);
  });
  // Never written by review, consolidation or the correction detector — see
  // store/standing-instructions.ts for why provenance has to be structural.
  const standingStore = config.standingInstructionsEnabled !== false
    ? new StandingInstructions(path.join(globalDir, STANDING_FILE))
    : null;

  const ensureGlobalStoreLoaded = (): Promise<void> => {
    if (!globalStoreLoad) {
      const attempt = Promise.resolve().then(() => store.loadFromDisk());
      const guarded = attempt.catch((error) => {
        if (globalStoreLoad === guarded) globalStoreLoad = null;
        throw error;
      });
      globalStoreLoad = guarded;
    }
    return globalStoreLoad;
  };

  const ensureStandingStoreLoaded = (): Promise<void> => {
    if (!standingStore) return Promise.resolve();
    if (!standingStoreLoad) {
      const attempt = Promise.resolve().then(() => standingStore.load());
      const guarded = attempt.catch((error) => {
        if (standingStoreLoad === guarded) standingStoreLoad = null;
        throw error;
      });
      standingStoreLoad = guarded;
    }
    return standingStoreLoad;
  };

  const ensurePersistence = (): Promise<void> => {
    if (!persistenceInitialization) {
      const attempt = (async () => {
        try {
          await migrateThenSyncMarkdownMemories(
            dbManager,
            shouldMigrateExtensionRoot ? legacyGlobalDir : null,
            globalDir,
            config.projectsMemoryDir,
            agentRoot,
            {
              onMigrationSucceeded: () => {
                databaseMigrationPending = false;
                dbManager.setOpenGuard(null);
              },
            },
          );
          persistenceInitialized = true;
        } catch {
          // Best-effort only: migration or SQLite backfill must not block startup.
        }
      })();
      persistenceInitialization = attempt.then(() => {
        if (!persistenceInitialized && persistenceInitialization) {
          persistenceInitialization = null;
        }
      });
    }
    return persistenceInitialization;
  };

  // ── 1. Load memory from disk on session start ──
  pi.on("session_start", async (_event, ctx) => {
    await ensurePersistence();
    await ensureGlobalStoreLoaded();
    await ensureStandingStoreLoaded();
    await projectContexts.start(ctx);

    if (persistenceInitialized) scheduleSessionBackfill(dbManager, sessionsDir, {
      notify: (message, level) => {
        if (level === "error" || level === "warning") {
          console.warn(message);
        } else {
          console.info(message);
        }
      },
    });
  });

  pi.on("resources_discover", async (event, ctx) => {
    const discoveryCtx = {
      ...ctx,
      cwd: (event as { cwd?: string }).cwd ?? ctx.cwd,
    };
    const active = await projectContexts.ensure(discoveryCtx);
    const skillPaths = [globalSkillStore.getGlobalSkillsDir()];
    const projectSkillsDir = active?.skills?.getProjectSkillsDir();
    if (projectSkillsDir) skillPaths.push(projectSkillsDir);
    return { skillPaths };
  });

  // ── 2. Inject memory policy by default; legacy mode keeps full frozen memory blocks ──
  pi.on("before_agent_start", async (event, ctx) => {
    const active = await projectContexts.ensure(ctx);
    const promptContext = await buildPromptContext(
      config,
      store,
      active?.store ?? null,
      active?.projectName ?? "",
      standingStore,
    );

    if (promptContext) {
      return {
        systemPrompt: event.systemPrompt + "\n\n" + promptContext,
      };
    }
  });

  // ── 3. Register action-specific memory write tools with SQLite sync ──
  configureMemoryToolProjectStore = registerMemoryTool(
    pi,
    store,
    projectStoreRef,
    dbManager,
    projectNameRef,
    captureProjectContextLease,
    (lease) => projectContexts.isLive(lease),
  );
  pi.on("tool_call", async (_event, ctx) => {
    await projectContexts.ensure(ctx);
  });

  // ── 4. Register the skill tool ──
  registerSkillTool(
    pi,
    skillStoreRef,
    captureProjectContextLease,
    (lease) => projectContexts.isLive(lease),
  );

  // ── 5. Setup background learning loop (with tool-call-aware nudge) ──
  setupBackgroundReview(pi, store, projectStoreRef, config, {
    dbManager,
    projectName: projectNameRef,
  });

  // ── 6. Cancel/drain correction work before the trusted shutdown flush ──
  setupCorrectionDetector(pi, store, projectStoreRef, config, dbManager, projectNameRef);

  // ── 7. Setup session-end flush ──
  setupSessionFlush(
    pi,
    store,
    shutdownProjectStoreRef,
    config,
    dbManager,
    shutdownProjectNameRef,
  );
  pi.on("session_shutdown", (_event, ctx) => {
    const manager = shutdownManagerKey(ctx);
    if (manager) shutdownProjectContexts.delete(manager);
  });

  // ── 8. Setup auto-consolidation (inject consolidator into stores) ──
  // Keep the failure in the tool result regardless; session-console logging is
  // separately configurable for users who already monitor tool results (#135).
  const runAutoConsolidation = async (
    target: "memory" | "user" | "failure",
    targetStore: MemoryStore,
    toolTarget: "memory" | "user" | "failure" | "project",
    signal?: AbortSignal,
  ) => {
    const result = await triggerConsolidation(
      pi,
      targetStore,
      target,
      signal,
      config.consolidationTimeoutMs,
      toolTarget,
      config,
    );
    if (result.deferred) {
      console.info(`⏳ Auto-consolidation for '${toolTarget}' deferred: ${result.error ?? "another session holds the consolidation lock"}`);
    } else if (shouldWarnAutoConsolidationFailure(config.autoConsolidationWarnOnFailure, result.consolidated)) {
      console.warn(`⚠️ Auto-consolidation failed for '${toolTarget}': ${result.error ?? "no reason reported"}`);
    }
    return result;
  };

  store.setConsolidator((target, signal) => runAutoConsolidation(target, store, target, signal));
  configureProjectStore = (candidate) => {
    if (!candidate) return;
    candidate.setConsolidator((target, signal) =>
      runAutoConsolidation(target, candidate, target === "memory" ? "project" : target, signal),
    );
  };
  registerConsolidateCommand(
    pi,
    store,
    config.consolidationTimeoutMs,
    projectStoreRef,
    projectNameRef,
    config,
    dbManager,
    {},
    captureProjectContextLease,
    (lease) => projectContexts.isLive(lease),
  );

  // ── 9. Register commands ──
  registerInsightsCommand(pi, store, projectStoreRef, projectNameRef);
  registerSkillsCommand(
    pi,
    skillStoreRef,
    captureProjectContextLease,
    (lease) => projectContexts.isLive(lease),
  );
  registerInterviewCommand(pi, store);
  registerSwitchProjectCommand(pi, config);
  registerLearnMemoryCommand(pi);
  registerSyncMarkdownMemoriesCommand(pi, dbManager, globalDir, config.projectsMemoryDir, agentRoot);
  registerPreviewContextCommand(pi, store, projectStoreRef, projectNameRef, config, standingStore);
  if (standingStore) registerStandingPinCommand(pi, standingStore);

  // ── 10. Live session indexing ──
  pi.on("message_end", async (_event, ctx) => {
    scheduleLiveSessionIndex(dbManager, ctx.sessionManager, {
      onError: (err) => console.warn(`⚠️ Live session indexing failed: ${err instanceof Error ? err.message : String(err)}`),
    });
  });

  // ── 11. SQLite session search + extended memory ──
  registerSessionSearchTool(pi, dbManager, config.sessionSearch ?? { variant: "legacy" });
  registerMemorySearchTool(pi, dbManager);
  registerIndexSessionsCommand(pi);

  // ── 12. Auto-index only the session that is shutting down ──
  // The database manager is extension/process-scoped. Closing it here races
  // every other live session, so handles remain open until process teardown.
  pi.on("session_shutdown", async (_event, ctx) => {
    cancelSessionLiveIndex(ctx.sessionManager);
    try {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (sessionFile && fs.existsSync(sessionFile)) {
        const sessionData = parseSessionFile(sessionFile);
        if (sessionData) {
          dbManager.withCorruptionRecovery(() => {
            indexSession(dbManager, sessionData);
            // Keep session_files metadata in sync with the final on-disk state.
            // Pi appends the closing session entry on shutdown after the last
            // message_end, so without this upsert the stored size/mtime would be
            // stale and the next startup would re-parse this file unnecessarily.
            upsertSessionFileMetadata(dbManager, sessionFile, sessionData.id);
          });
        }
      }
    } catch {
      // Silent fail — don't block shutdown
    } finally {
      try {
        await waitForSessionLiveIndex(ctx.sessionManager, SESSION_LIVE_INDEX_SHUTDOWN_TIMEOUT_MS);
      } catch {
        // Best effort only — shutdown should not be held up by indexing errors.
      }
    }
  });
}
