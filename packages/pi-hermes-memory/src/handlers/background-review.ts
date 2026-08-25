/**
 * Background review — learning loop that auto-saves memory every N turns.
 * Ported from hermes-agent/run_agent.py (_spawn_background_review, _memory_nudge_interval).
 * See PLAN.md → "Hermes Source File Reference Map" for source lines.
 *
 * Default transport: in-process complete() side-channel (preserves parent LLM cache).
 * Fallback: pi.exec("pi", ["-p", ...]) subprocess when direct path is unavailable.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  buildMemoryTargetRoutingGuidance,
  COMBINED_REVIEW_PROMPT,
  DIRECT_REVIEW_SYSTEM_PROMPT,
} from "../constants.js";
import { MemoryStore } from "../store/memory-store.js";
import { DatabaseManager } from "../store/db.js";
import type { MemoryConfig } from "../types.js";
import { applyRecentMessageLimit, collectMessageParts } from "./message-parts.js";
import { execChildPrompt, resolveChildPiModel } from "./pi-child-process.js";
import { runDirectMemoryCompletion, usesDirectTransport, type DirectReviewResult } from "./review-memory-ops.js";

import { resolveProjectName, resolveProjectStore, type ProjectNameRef, type ProjectStoreRef } from "../project-context.js";
import { hermesSessionKey } from "../session-identity.js";
export interface BackgroundReviewOptions {
  dbManager?: DatabaseManager | null;
  projectName?: ProjectNameRef;
  deps?: BackgroundReviewDeps;
}

export interface BackgroundReviewDeps {
  runDirectReview?: typeof runDirectMemoryCompletion;
  execChildPrompt?: typeof execChildPrompt;
  /** Test-only hook: called once runReview() has fully settled (after the
   * fire-and-forget review work completes and reviewInProgress resets),
   * since production callers never await runReview() directly. */
  onReviewSettled?: () => void;
}

export interface ReviewPromptInput {
  parts: string[];
  currentMemory: string;
  currentUser: string;
  currentProject: string | null;
}

export function buildSubprocessReviewPrompt(input: ReviewPromptInput): string {
  const reviewPrompt = [
    COMBINED_REVIEW_PROMPT,
    "",
    buildMemoryTargetRoutingGuidance(input.currentProject !== null),
    "",
    "--- Current Memory ---",
    input.currentMemory || "(empty)",
    "",
    "--- Current User Profile ---",
    input.currentUser || "(empty)",
  ];

  if (input.currentProject !== null) {
    reviewPrompt.push(
      "",
      "--- Current Project Memory ---",
      input.currentProject || "(empty)",
    );
  }

  reviewPrompt.push(
    "",
    "--- Conversation to Review ---",
    input.parts.join("\n\n"),
  );

  return reviewPrompt.join("\n");
}

export function buildDirectReviewUserPrompt(input: ReviewPromptInput): string {
  const sections = [
    "--- Current Memory ---",
    input.currentMemory || "(empty)",
    "",
    "--- Current User Profile ---",
    input.currentUser || "(empty)",
  ];

  if (input.currentProject !== null) {
    sections.push(
      "",
      "--- Current Project Memory ---",
      input.currentProject || "(empty)",
    );
  }

  sections.push(
    "",
    "--- Conversation to Review ---",
    input.parts.join("\n\n"),
  );

  return sections.join("\n");
}

function shouldNotifyDirect(result: DirectReviewResult): boolean {
  return result.ok && result.appliedCount > 0;
}

function shouldNotifySubprocess(stdout: string | undefined): boolean {
  const output = stdout?.trim();
  return !!output && !output.toLowerCase().includes("nothing to save");
}

function diagnosticDetail(value: unknown): string {
  const detail = value instanceof Error ? value.message : String(value ?? "").trim();
  return detail.replace(/\s+/g, " ").slice(0, 300);
}

async function runSubprocessReview(
  pi: ExtensionAPI,
  prompt: string,
  config: MemoryConfig,
  execChild: typeof execChildPrompt,
  ctx: Pick<ExtensionContext, "cwd" | "model" | "signal">,
): Promise<{ code: number; stdout?: string; stderr?: string }> {
  return execChild(pi, prompt, config, {
    cwd: ctx.cwd,
    model: resolveChildPiModel(ctx.model),
    signal: ctx.signal,
    timeoutMs: 120000,
  });
}

export function setupBackgroundReview(
  pi: ExtensionAPI,
  store: MemoryStore,
  projectStore: ProjectStoreRef,
  config: MemoryConfig,
  options: BackgroundReviewOptions = {},
): void {
  const dbManager = options.dbManager ?? null;
  const projectName = options.projectName ?? null;
  const runDirectReview = options.deps?.runDirectReview ?? runDirectMemoryCompletion;
  const execChild = options.deps?.execChildPrompt ?? execChildPrompt;
  const onReviewSettled = options.deps?.onReviewSettled;

  type ReviewState = {
    turnsSinceReview: number;
    toolCallsSinceReview: number;
    userTurnCount: number;
    reviewInProgress: boolean;
    generation: number;
    abort: AbortController | null;
    work: Promise<void> | null;
  };
  const states = new Map<string, ReviewState>();
  const stateFor = (ctx: ExtensionContext): ReviewState => {
    const key = hermesSessionKey(ctx);
    let state = states.get(key);
    if (!state) {
      state = {
        turnsSinceReview: 0,
        toolCallsSinceReview: 0,
        userTurnCount: 0,
        reviewInProgress: false,
        generation: 1,
        abort: null,
        work: null,
      };
      states.set(key, state);
    }
    return state;
  };

  pi.on("message_end", async (event, ctx) => {
    if (event.message.role === "user") {
      stateFor(ctx).userTurnCount++;
    }
  });

  pi.on("turn_end", async (event, ctx) => {
    const key = hermesSessionKey(ctx);
    const state = stateFor(ctx);
    state.turnsSinceReview++;

    if (!config.reviewEnabled) return;
    if (state.reviewInProgress) return;

    try {
      const msg = event.message;
      if (msg?.role === "assistant") {
        const content = msg?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block && typeof block === "object" && block.type === "toolCall") {
              state.toolCallsSinceReview++;
            }
          }
        }
      }
    } catch {
      // If we can't count tool calls, fall back to turn-based only
    }

    const turnThresholdMet = state.turnsSinceReview >= config.nudgeInterval;
    const toolCallThresholdMet = state.toolCallsSinceReview >= config.nudgeToolCalls;

    if (!turnThresholdMet && !toolCallThresholdMet) return;
    if (state.userTurnCount < 3) return;

    state.turnsSinceReview = 0;
    state.toolCallsSinceReview = 0;
    state.reviewInProgress = true;
    const generation = state.generation;
    const abort = new AbortController();
    state.abort = abort;
    const isLive = () => states.get(key) === state && state.generation === generation && !abort.signal.aborted;

    let allParts: string[] = [];
    try {
      const entries = ctx.sessionManager.getBranch();
      allParts = collectMessageParts(entries);
    } catch {
      state.reviewInProgress = false;
      return;
    }
    if (allParts.length < 4) {
      state.reviewInProgress = false;
      return;
    }

    const parts = applyRecentMessageLimit(allParts, config.reviewRecentMessages);
    const activeProjectStore = resolveProjectStore(projectStore, ctx);
    const activeProjectName = resolveProjectName(projectName, ctx);
    const promptInput: ReviewPromptInput = {
      parts,
      currentMemory: store.getMemoryEntries().join("\n§\n"),
      currentUser: store.getUserEntries().join("\n§\n"),
      currentProject: activeProjectStore ? activeProjectStore.getMemoryEntries().join("\n§\n") : null,
    };

    const subprocessPrompt = buildSubprocessReviewPrompt(promptInput);
    const directPrompt = buildDirectReviewUserPrompt(promptInput);

    const finishReview = () => {
      if (states.get(key) === state && state.generation === generation) {
        state.reviewInProgress = false;
        state.abort = null;
        state.work = null;
      }
      onReviewSettled?.();
    };

    const notifyIfSaved = (saved: boolean) => {
      if (saved && isLive()) {
        ctx.ui.notify("💾 Memory auto-reviewed and updated", "info");
      }
    };

    const runReview = async (): Promise<void> => {
      let directFailure: string | undefined;

      if (usesDirectTransport(config)) {
        try {
          const directResult = await runDirectReview(
            ctx as Pick<ExtensionContext, "model" | "modelRegistry">,
            store,
            activeProjectStore,
            {
              userPrompt: directPrompt,
              systemPrompt: [
                DIRECT_REVIEW_SYSTEM_PROMPT,
                "",
                buildMemoryTargetRoutingGuidance(activeProjectStore !== null),
              ].join("\n"),
              config,
              timeoutMs: 120000,
              signal: abort.signal,
              isLive,
            },
            dbManager,
            activeProjectName,
          );

          if (!isLive()) return;

          if (directResult.ok) {
            notifyIfSaved(shouldNotifyDirect(directResult));
            return;
          }

          if (directResult.fallbackReason === "empty") {
            return;
          }
          directFailure = [
            directResult.fallbackReason ?? "failed",
            directResult.error,
          ].filter(Boolean).join(": ");
        } catch (error) {
          if (!isLive()) return;
          directFailure = diagnosticDetail(error);
        }
      }

      let subprocessResult: { code: number; stdout?: string; stderr?: string };
      try {
        subprocessResult = await runSubprocessReview(
          pi,
          subprocessPrompt,
          config,
          execChild,
          { cwd: ctx.cwd, model: ctx.model, signal: abort.signal },
        );
      } catch (error) {
        if (directFailure && isLive()) {
          ctx.ui.notify(
            `Memory auto-review failed in both transports. Direct: ${diagnosticDetail(directFailure)}. `
              + `Subprocess: ${diagnosticDetail(error)}. Check the active model/provider or set llmModelOverride.`,
            "warning",
          );
        }
        return;
      }

      if (!isLive()) return;

      if (subprocessResult.code === 0) {
        notifyIfSaved(shouldNotifySubprocess(subprocessResult.stdout));
      } else if (directFailure && isLive()) {
        const subprocessDetail = subprocessResult.stderr?.trim() || subprocessResult.stdout?.trim()
          || `exit code ${subprocessResult.code}`;
        ctx.ui.notify(
          `Memory auto-review failed in both transports. Direct: ${diagnosticDetail(directFailure)}. `
            + `Subprocess: ${diagnosticDetail(subprocessDetail)}. Check the active model/provider or set llmModelOverride.`,
          "warning",
        );
      }
    };

    const work = runReview()
      .catch(() => {
        // Best-effort only; transport failures are diagnosed after both paths settle.
      })
      .finally(finishReview);
    state.work = work;
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const key = hermesSessionKey(ctx);
    const state = states.get(key);
    if (!state) return;
    state.generation++;
    state.abort?.abort();
    try {
      await state.work;
    } catch {
      // Review is best-effort, but its writes must settle before this session exits.
    }
    states.delete(key);
  });
}
