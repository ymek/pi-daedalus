import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import type { DatabaseManager } from "../store/db.js";
import {
  searchSessions,
  getIndexedMessageCount,
  getIndexedProjectForCwd,
} from "../store/session-search.js";
import { searchSessionAnchors } from "../store/session-anchor-search.js";
import type {
  SessionAnchorRange,
  SessionAnchorSearchResult,
} from "../store/session-anchor-search.js";
import type { SessionSearchConfig } from "../types.js";
import { AGENT_ROOT } from "../paths.js";
import { createSharedToolResultRenderer } from "./shared-output-view.js";
import { searchResultView } from "./tool-result-views.js";

interface SearchResult {
  success: boolean;
  count?: number;
  message?: string;
  output?: string;
  outputChars?: number;
  outputTruncated?: boolean;
  snippetChars?: number;
  truncatedCount?: number;
  ranges?: SessionAnchorRange[];
}

interface SessionSearchToolOptions {
  sessionsDir?: string;
}

/** Context passed to custom tools by Pi 0.84.2. */
type SessionSearchContext = ExtensionContext;

function currentCwd(ctx: SessionSearchContext): string {
  // Session rows retain Pi's cwd string. Preserve it byte-for-byte so the
  // legacy SQL filter cannot broaden a scope through basename normalization.
  return ctx.cwd;
}

function markdownCwd(markdown: string): string | undefined {
  const match = /^\s*cwd:\s*(\S.*?)\s*$/m.exec(markdown);
  return match?.[1]?.trim();
}

async function confirmCrossProject(
  ctx: SessionSearchContext,
  requested: string,
): Promise<boolean> {
  // Print/JSON callers cannot show a confirmation dialog. Never silently
  // widen a history search in those modes.
  if (!ctx.hasUI) return false;
  return ctx.ui.confirm(
    "Confirm cross-project session search",
    `Search session history outside the current project (${currentCwd(ctx)}) using ${requested}?`,
  );
}

function withBoundAnchorCwd(markdown: string, cwd: string): string {
  return markdownCwd(markdown) ? markdown : `cwd: ${cwd}\n${markdown.trim()}`;
}

const DEFAULT_SESSIONS_DIR = path.join(AGENT_ROOT, "sessions");
const DEFAULT_LEGACY_SNIPPET_CHARS = 1_200;
const MAX_LEGACY_SNIPPET_CHARS = 4_000;
const MAX_LEGACY_OUTPUT_CHARS = 50 * 1024;

function truncateLegacySnippet(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, maxChars)}\n... (truncated, ${text.length} chars total — refine the query or increase snippetChars)`,
    truncated: true,
  };
}

function capLegacyOutput(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_LEGACY_OUTPUT_CHARS) return { text, truncated: false };
  const suffix = `\n... (output truncated, ${text.length} chars total — refine the query or lower the result limit)`;
  return {
    text: `${text.slice(0, MAX_LEGACY_OUTPUT_CHARS - suffix.length)}${suffix}`,
    truncated: true,
  };
}

export function registerSessionSearchTool(
  pi: ExtensionAPI,
  dbManager: DatabaseManager,
  sessionSearchConfig: SessionSearchConfig = { variant: "anchors" },
  options: SessionSearchToolOptions = {},
): void {
  if (sessionSearchConfig.variant === "anchors") {
    registerAnchorSessionSearchTool(
      pi,
      options.sessionsDir ?? DEFAULT_SESSIONS_DIR,
    );
    return;
  }

  registerLegacySessionSearchTool(pi, dbManager);
}

function registerAnchorSessionSearchTool(
  pi: ExtensionAPI,
  sessionsDir: string,
): void {
  pi.registerTool({
    name: "session_search",
    label: "Session Search",
    description: `Search Pi session JSONL files in the opt-in anchor mode using a Markdown request.

This mode accepts only a markdown request. Supported scalar fields are from, to, cwd, and limit. Supported list sections are all, any, and exclude: all terms must match, any requires at least one listed term, and exclude removes matching ranges. It returns compact JSONL line-range anchors, not summaries or previews. Output is plain text: count, optional message, then anchors as path:startLine-endLine with a short reason.

Example:
from: 2026-05-14
to: 2026-05-15
cwd: /path/to/project
limit: 20

all:
- alpha

any:
- beta
- gamma

exclude:
- delta`,
    promptSnippet: "Search past session JSONL files for compact source anchors",
    promptGuidelines: [
      "Use session_search with markdown only when the session search anchor mode is configured.",
      "Request source anchors, not summaries or previews.",
      "Use all for required terms, any for alternatives, and exclude for terms that must not appear in a returned range.",
    ],
    renderResult: createSharedToolResultRenderer(searchResultView),
    parameters: Type.Object({
      markdown: Type.String({
        description:
          "Markdown request with optional from/to/cwd/limit fields and all/any/exclude lists.",
      }),
    }),
    execute: async (
      _id: string,
      args: { markdown: string },
      _signal,
      _onUpdate,
      ctx: SessionSearchContext,
    ) => {
      const markdown = args.markdown;

      if (!markdown || markdown.trim().length === 0) {
        const result: SearchResult = {
          success: false,
          message: "markdown is required",
        };
        return {
          content: [{ type: "text" as const, text: result.message! }],
          details: result,
        };
      }

      const boundCwd = currentCwd(ctx);
      const requestedCwd = markdownCwd(markdown);
      if (requestedCwd && requestedCwd !== boundCwd) {
        const confirmed = await confirmCrossProject(ctx, requestedCwd);
        if (!confirmed) {
          const result: SearchResult = {
            success: false,
            message:
              "Cross-project session search requires an explicit UI confirmation.",
          };
          return {
            content: [{ type: "text" as const, text: result.message! }],
            details: result,
          };
        }
      }
      // Omitted scope is always the current live project, never all sessions.
      const searchResult = searchSessionAnchors(
        withBoundAnchorCwd(markdown, boundCwd),
        { sessionsDir },
      );
      if (!searchResult.success) {
        const result: SearchResult = {
          success: false,
          message: searchResult.message ?? "Anchor session search failed.",
        };
        return {
          content: [{ type: "text" as const, text: result.message! }],
          details: result,
        };
      }

      const output = formatAnchorSearchOutput(searchResult);
      const result: SearchResult = {
        success: true,
        count: searchResult.ranges.length,
        message: searchResult.message,
        output,
        ranges: searchResult.ranges,
      };
      return {
        content: [{ type: "text" as const, text: output }],
        details: result,
      };
    },
  });
}

function formatAnchorSearchOutput(
  searchResult: SessionAnchorSearchResult,
): string {
  const lines = [`count: ${searchResult.ranges.length}`];
  if (searchResult.message) lines.push(`message: ${searchResult.message}`);
  if (searchResult.ranges.length > 0) {
    lines.push("anchors:");
    for (const range of searchResult.ranges) {
      const anchor = `${range.path}:${range.startLine}-${range.endLine}`;
      const reason = compactReason(range.reason);
      lines.push(reason ? `- ${anchor} — ${reason}` : `- ${anchor}`);
    }
  }
  return lines.join("\n");
}

function compactReason(reason: string | undefined): string {
  if (!reason) return "";
  const oneLine = reason.replace(/\s+/g, " ").trim();
  return oneLine.length <= 180 ? oneLine : `${oneLine.slice(0, 177)}...`;
}

function registerLegacySessionSearchTool(
  pi: ExtensionAPI,
  dbManager: DatabaseManager,
): void {
  pi.registerTool({
    name: "session_search",
    label: "Session Search",
    description: `Search across past Pi coding sessions for relevant conversation context. Use this when the user asks about previous discussions, past work, or when you need context from earlier sessions.

Examples:
- "What did we discuss about auth last week?"
- "Find the PR where we fixed the test hang"
- "What approach did we take for the database migration?"

Returns bounded conversation snippets with session dates and project context. Large messages are truncated with their original character count.`,
    promptSnippet: "Search past conversations for relevant context",
    promptGuidelines: [
      "Use session_search when the user asks about previous discussions or past work.",
      "Use session_search when you need context from earlier sessions.",
    ],
    renderResult: createSharedToolResultRenderer(searchResultView),
    parameters: Type.Object({
      query: Type.String({
        description: "Search query. Use natural language or specific terms.",
      }),
      project: Type.Optional(
        Type.String({
          description:
            "Filter by project name. A different project requires UI confirmation.",
        }),
      ),
      cwd: Type.Optional(
        Type.String({
          description:
            "Exact indexed session cwd. A different cwd requires UI confirmation.",
        }),
      ),
      scope: Type.Optional(
        StringEnum(["current", "all"] as const, {
          description:
            "Search scope. Defaults to current; all requires UI confirmation.",
        }),
      ),
      role: Type.Optional(
        StringEnum(["user", "assistant"] as const, {
          description: "Filter by message role (optional).",
        }),
      ),
      limit: Type.Optional(
        Type.Number({
          description:
            "Maximum results to return (default: 10, min: 1, max: 20).",
          minimum: 1,
          maximum: 20,
        }),
      ),
      snippetChars: Type.Optional(
        Type.Number({
          description: `Maximum characters per result snippet (default: ${DEFAULT_LEGACY_SNIPPET_CHARS}, max: ${MAX_LEGACY_SNIPPET_CHARS}).`,
          minimum: 100,
          maximum: MAX_LEGACY_SNIPPET_CHARS,
        }),
      ),
    }),
    execute: async (
      _id: string,
      args: {
        query: string;
        project?: string;
        cwd?: string;
        scope?: "current" | "all";
        role?: "user" | "assistant";
        limit?: number;
        snippetChars?: number;
      },
      _signal,
      _onUpdate,
      ctx: SessionSearchContext,
    ) => {
      const query = args.query;
      const role = args.role;
      const boundCwd = currentCwd(ctx);
      const boundProject = getIndexedProjectForCwd(dbManager, boundCwd);
      const requestedCwd = args.cwd;
      const foreignCwd = requestedCwd && requestedCwd !== boundCwd;
      const foreignProject = args.project && args.project !== boundProject;
      const allProjects = args.scope === "all";
      // Project labels are not unique. A foreign label must identify an exact
      // indexed cwd before confirmation; otherwise confirmation would widen
      // the query to every same-named project.
      if (foreignProject && !foreignCwd) {
        const result: SearchResult = {
          success: false,
          message:
            "Cross-project session search requires an exact cwd as well as UI confirmation.",
        };
        return {
          content: [{ type: "text" as const, text: result.message! }],
          details: result,
        };
      }
      if (foreignCwd || foreignProject || allProjects) {
        const requested = allProjects
          ? "all projects"
          : (requestedCwd ?? args.project!);
        const confirmed = await confirmCrossProject(ctx, requested);
        if (!confirmed) {
          const result: SearchResult = {
            success: false,
            message:
              "Cross-project session search requires an explicit UI confirmation.",
          };
          return {
            content: [{ type: "text" as const, text: result.message! }],
            details: result,
          };
        }
      }
      // Default and same-project requests are restricted by the literal cwd
      // captured in indexed session rows, not a non-unique project basename.
      const project = allProjects ? undefined : (args.project ?? boundProject);
      const cwd = allProjects ? undefined : (requestedCwd ?? boundCwd);
      const requestedLimit = Number.isFinite(args.limit)
        ? Math.floor(args.limit!)
        : 10;
      const limit = Math.min(Math.max(requestedLimit, 1), 20);
      const requestedSnippetChars = Number.isFinite(args.snippetChars)
        ? Math.floor(args.snippetChars!)
        : DEFAULT_LEGACY_SNIPPET_CHARS;
      const snippetChars = Math.min(
        Math.max(requestedSnippetChars, 100),
        MAX_LEGACY_SNIPPET_CHARS,
      );

      if (!query || query.trim().length === 0) {
        const result: SearchResult = {
          success: false,
          message: "query is required",
        };
        return {
          content: [{ type: "text" as const, text: result.message! }],
          details: result,
        };
      }

      const totalMessages = getIndexedMessageCount(dbManager);
      if (totalMessages === 0) {
        const result: SearchResult = {
          success: false,
          message:
            "No sessions indexed yet. Run /memory-index-sessions to import past sessions.",
        };
        return {
          content: [{ type: "text" as const, text: result.message! }],
          details: result,
        };
      }

      const results = searchSessions(dbManager, query, {
        project,
        cwd,
        role,
        limit,
      });

      if (results.length === 0) {
        const output = capLegacyOutput(
          "No results found. Try a different search term or broader query.",
        );
        const result: SearchResult = {
          success: true,
          count: 0,
          message: output.text,
          outputChars: output.text.length,
          outputTruncated: output.truncated,
        };
        return {
          content: [{ type: "text" as const, text: output.text }],
          details: result,
        };
      }

      const blocks: string[] = [
        `Found ${results.length} results for "${query}":`,
      ];
      let truncatedCount = 0;

      for (const r of results) {
        const date = new Date(r.timestamp).toLocaleDateString("en-US", {
          year: "numeric",
          month: "short",
          day: "numeric",
        });

        const snippet = truncateLegacySnippet(r.snippet, snippetChars);
        if (snippet.truncated) truncatedCount += 1;
        blocks.push(
          [
            "---",
            `📅 ${date} | 📁 ${r.project} | ${r.role === "user" ? "👤 User" : "🤖 Assistant"}`,
            snippet.text,
          ].join("\n"),
        );
      }

      const output = capLegacyOutput(blocks.join("\n\n").trim());
      const finalResult: SearchResult = {
        success: true,
        count: results.length,
        truncatedCount,
        snippetChars,
        outputChars: output.text.length,
        outputTruncated: output.truncated,
      };
      return {
        content: [{ type: "text" as const, text: output.text }],
        details: finalResult,
      };
    },
  });
}
