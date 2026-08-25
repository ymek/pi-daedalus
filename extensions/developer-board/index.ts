import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { basename, resolve } from "node:path";
import { Type, type Static } from "typebox";
import {
  decodeKittyPrintable,
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type OverlayHandle,
} from "@earendil-works/pi-tui";
import {
  goalBelongsToSession,
  goalWorkspaceBinding,
  activateLiveSessionCapability,
  authenticatesLiveSessionCapability,
  liveSessionCapability,
  liveSessionIdentity,
  retireLiveSessionCapability,
  sessionIdentity,
} from "../shared/continuation.ts";
import {
  readGoalChecklist,
  readGoalSnapshot,
  type GoalChecklist,
} from "../goal/state.ts";
import {
  orchestrationActivities,
  orchestrationActivityPriority,
  retainOrchestrationActivities,
  safeActivityText,
  type OrchestrationActivity,
} from "../shared/orchestration-activity.ts";
import { DEVELOPER_STATE_CHANGED_EVENT } from "../shared/runtime-events.ts";
import { preferredWorkspace } from "../shared/runtime-preferences.ts";
import {
  QUEUE_MODE_LABELS,
  dispatchTaskItem,
  enqueueTaskItem,
  readTaskLedger,
  readyTaskItems,
  reconcileTaskItem,
  recoverTaskLedger,
  type QueueMode,
  type TaskItem,
  type TaskLedger,
} from "../shared/task-manager.ts";

export type BoardLayout = "right-side" | "focused" | "compact" | "text";
export type BoardGroup =
  | "Needs attention"
  | "Ready now"
  | "In progress"
  | "Waiting"
  | "Completed";

export type BoardItem = {
  id: string;
  title: string;
  mode: string;
  modeLabel: string;
  status: string;
  group: BoardGroup;
  blocker?: string;
  detail: string;
  updatedAt: string;
};

export type GoalBoardProjection = {
  phase: string;
  status: string;
  /** Goal snapshot revision; separate reads may be eventually consistent. */
  goalRevision?: number;
  sourceRevision: number;
  reviewRound?: number;
  doubleCheckStarted?: boolean;
  checklist: GoalChecklist;
};

export type TrackerState =
  | "loading"
  | "available"
  | "no-goal"
  | "unavailable"
  | "blocked";

export type TrackerStatusView = {
  state: TrackerState;
  blockedSource?: "goal" | "ledger";
  phase?: string;
  status?: string;
  goalRevision?: number;
  sourceRevision?: number;
  proof: { proven: number; total: number; open: number };
  lanes: {
    active: number;
    attention: number;
    retryPlanned: number;
    acceptedTerminal: number;
    items: Array<{
      taskId: string;
      runId?: string;
      agent: string;
      state: string;
      attempt: number;
      retryCap: number;
      failureClass?: string;
      branch?: string;
      worktree?: string;
      model?: string;
    }>;
  };
  quality: {
    reviewRound: number;
    doubleCheckStarted: boolean;
  };
  refreshedAt: string;
};

export type ProjectStatusView = {
  name: string;
  root: string;
  branch: string;
  worktrees: number;
  dirty: number;
  available: boolean;
};

export type AgentProgressView = {
  taskId: string;
  runId?: string;
  agent: string;
  state: string;
  percent: number;
  progressLabel: string;
  attempt: number;
  retryCap: number;
  failureClass?: string;
  branch?: string;
  worktree?: string;
  model?: string;
};

export type DashboardView = {
  tracker: TrackerStatusView;
  board: DeveloperBoardView;
  project?: ProjectStatusView;
  agents?: AgentProgressView[];
  activity?: OrchestrationActivity[];
  queuedMessages?: { steering: number; followUp: number };
  frame?: number;
  refreshing?: boolean;
  lastGood?: boolean;
};

export function projectTrackerStatus(
  goal?: GoalBoardProjection,
  options: {
    refreshedAt?: string;
    unavailable?: boolean;
    ledgerBlocked?: boolean;
    loading?: boolean;
  } = {},
): TrackerStatusView {
  const refreshedAt = options.refreshedAt ?? new Date().toISOString();
  const empty = {
    proof: { proven: 0, total: 0, open: 0 },
    lanes: {
      active: 0,
      attention: 0,
      retryPlanned: 0,
      acceptedTerminal: 0,
      items: [],
    },
    quality: {
      reviewRound: 0,
      doubleCheckStarted: false,
    },
  };
  if (options.ledgerBlocked)
    return {
      state: "blocked",
      blockedSource: "ledger",
      refreshedAt,
      ...empty,
    };
  if (options.unavailable)
    return { state: "unavailable", refreshedAt, ...empty };
  if (options.loading)
    return { state: "loading", refreshedAt, ...empty };
  if (!goal) return { state: "no-goal", refreshedAt, ...empty };
  const required = goal.checklist.items.filter(
    (item) => item.priority === "MUST",
  );
  const proven = required.filter(
    (item) =>
      item.status === "PROVEN" && item.evidenceRevision === goal.sourceRevision,
  ).length;
  const laneCount = (states: string[]) =>
    goal.checklist.lanes.filter((lane) => states.includes(lane.state)).length;
  const terminalFailures = goal.checklist.lanes.filter(
    (lane) => lane.state === "terminal" && Boolean(lane.failureClass),
  ).length;
  return {
    state: goal.status === "blocked" ? "blocked" : "available",
    ...(goal.status === "blocked" ? { blockedSource: "goal" as const } : {}),
    phase: goal.phase,
    status: goal.status,
    goalRevision: goal.goalRevision,
    sourceRevision: goal.sourceRevision,
    proof: { proven, total: required.length, open: required.length - proven },
    lanes: {
      active: laneCount(["running"]),
      attention: laneCount(["attention", "failed"]) + terminalFailures,
      retryPlanned: laneCount(["retry-planned"]),
      acceptedTerminal: goal.checklist.lanes.filter(
        (lane) =>
          lane.state === "accepted" ||
          (lane.state === "terminal" && !lane.failureClass),
      ).length,
      items: goal.checklist.lanes.map((lane) => ({
        taskId: lane.taskId,
        ...(lane.nativeRunId ? { runId: lane.nativeRunId } : {}),
        agent: lane.agent,
        state: lane.state,
        attempt: lane.attempt,
        retryCap: lane.retryCap,
        ...(lane.failureClass ? { failureClass: lane.failureClass } : {}),
        ...(lane.branch ? { branch: lane.branch } : {}),
        ...(lane.worktree ? { worktree: lane.worktree } : {}),
        ...(lane.model ? { model: lane.model } : {}),
      })),
    },
    quality: {
      reviewRound: goal.reviewRound ?? 0,
      doubleCheckStarted: goal.doubleCheckStarted ?? false,
    },
    refreshedAt,
  };
}

export function buildDashboardView(
  board: DeveloperBoardView,
  tracker: TrackerStatusView,
  options: Omit<Partial<DashboardView>, "board" | "tracker"> = {},
): DashboardView {
  return { board, tracker, ...options };
}

export function agentLifecycleProgress(
  state: string,
  failureClass?: string,
): {
  percent: number;
  label: string;
} {
  if (state === "terminal" && failureClass)
    return {
      percent: 0,
      label:
        failureClass === "retry-cap-exhausted"
          ? "retry exhausted"
          : "terminal failure",
    };
  switch (state) {
    case "accepted":
      return { percent: 100, label: "handoff accepted" };
    case "terminal":
      return { percent: 90, label: "handoff returned" };
    case "running":
      return { percent: 45, label: "executing" };
    case "attention":
      return { percent: 35, label: "needs orchestration" };
    case "retry-planned":
      return { percent: 20, label: "recovery planned" };
    case "failed":
      return { percent: 0, label: "failed" };
    default:
      return { percent: 10, label: "assigned" };
  }
}

function agentDisplayPriority(agent: AgentProgressView): number {
  if (
    agent.state === "failed" ||
    (agent.state === "terminal" && Boolean(agent.failureClass))
  )
    return 4;
  if (agent.state === "attention") return 3;
  if (agent.state === "retry-planned" || agent.state === "terminal") return 2;
  if (agent.state === "running") return 1;
  return 0;
}

function prioritizeAgentProgress(
  agents: readonly AgentProgressView[],
): AgentProgressView[] {
  return agents
    .map((agent, index) => ({ agent, index }))
    .sort(
      (left, right) =>
        agentDisplayPriority(right.agent) -
          agentDisplayPriority(left.agent) ||
        left.index - right.index,
    )
    .map(({ agent }) => agent);
}

function retainAgentProgress(
  agents: readonly AgentProgressView[],
  limit = 12,
): AgentProgressView[] {
  return prioritizeAgentProgress(agents).slice(0, Math.max(0, limit));
}

export function projectAgentProgress(
  tracker: TrackerStatusView,
): AgentProgressView[] {
  return tracker.lanes.items.map((lane) => {
    const progress = agentLifecycleProgress(lane.state, lane.failureClass);
    return {
      ...lane,
      percent: progress.percent,
      progressLabel: progress.label,
    };
  });
}

export type ProjectCommandRunner = (
  args: readonly string[],
) => Promise<string>;

function runGitProjectCommand(
  workspace: string,
  args: readonly string[],
): Promise<string> {
  return new Promise((resolveCommand, rejectCommand) => {
    execFile(
      "git",
      [...args],
      {
        cwd: workspace,
        encoding: "utf8",
        timeout: 2_000,
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error) rejectCommand(error);
        else resolveCommand(stdout.trim());
      },
    );
  });
}

export async function readProjectStatus(
  workspace: string,
  commandRunner: ProjectCommandRunner = (args) =>
    runGitProjectCommand(workspace, args),
): Promise<ProjectStatusView> {
  try {
    const [root, currentBranch, worktreeOutput, dirtyOutput] =
      await Promise.all([
        commandRunner(["rev-parse", "--show-toplevel"]),
        commandRunner(["branch", "--show-current"]),
        commandRunner(["worktree", "list", "--porcelain"]),
        commandRunner(["status", "--porcelain", "--untracked-files=normal"]),
      ]);
    const branch = currentBranch || "detached";
    const worktrees = worktreeOutput
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree ")).length;
    return {
      name: basename(root),
      root,
      branch,
      worktrees,
      dirty: dirtyOutput ? dirtyOutput.split(/\r?\n/).length : 0,
      available: true,
    };
  } catch {
    return {
      name: basename(workspace) || workspace,
      root: workspace,
      branch: "not-a-repository",
      worktrees: 0,
      dirty: 0,
      available: false,
    };
  }
}

/** Persistent dashboard is intentionally limited to wide, adequately tall TUI terminals. */
export function dashboardPersistentVisible(
  width: number,
  height: number,
): boolean {
  return width >= 120 && height >= 20;
}

export type DeveloperBoardView = {
  generatedAt: string;
  summary: string;
  progress: {
    proven: number;
    total: number;
    percent?: number;
  };
  attention: number;
  ready: number;
  items: BoardItem[];
};

const GROUP_ORDER: Record<BoardGroup, number> = {
  "Needs attention": 0,
  "Ready now": 1,
  "In progress": 2,
  Waiting: 3,
  Completed: 4,
};

export function friendlyModeLabel(mode: string): string {
  return QUEUE_MODE_LABELS[mode as QueueMode] ?? `Other message (${mode})`;
}

export function boardLayout(width: number): BoardLayout {
  if (width >= 120) return "right-side";
  if (width >= 80) return "focused";
  if (width >= 36) return "compact";
  return "text";
}

export function boardOverlayOptions(width: number) {
  const layout = boardLayout(width);
  return {
    width: layout === "right-side" ? "45%" : "95%",
    minWidth:
      layout === "text"
        ? Math.max(1, width - 2)
        : layout === "compact"
          ? 36
          : 50,
    maxHeight: "90%",
    anchor: layout === "right-side" ? "right-center" : "center",
    margin: layout === "right-side" ? 1 : 2,
  } as const;
}

/** Normalize durable/untrusted data before it becomes a board projection or terminal line. */
function safeBoardText(value: unknown, maxLength = 180): string {
  return safeActivityText(value, maxLength)
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function blockerFor(item: TaskItem, ledger: TaskLedger): string | undefined {
  if (item.status === "delivery-uncertain")
    return (
      item.lastReason ??
      "Delivery may have happened; sending again can duplicate it."
    );
  if (item.status === "blocked") return item.lastReason ?? "Blocked";
  if (item.status !== "queued" || item.dependsOn.length === 0) return undefined;
  const byId = new Map(
    ledger.items.map((candidate) => [candidate.id, candidate]),
  );
  const waiting = item.dependsOn
    .map((id) => byId.get(id))
    .filter(
      (candidate): candidate is TaskItem =>
        candidate !== undefined &&
        !["acknowledged", "handled"].includes(candidate.status),
    );
  return waiting.length
    ? `Waiting for ${waiting.map((candidate) => candidate.payload.summary).join(", ")}`
    : undefined;
}

function groupFor(
  item: TaskItem,
  ready: ReadonlySet<string>,
  blocker: string | undefined,
): BoardGroup {
  if (["delivery-uncertain", "blocked"].includes(item.status))
    return "Needs attention";
  if (item.status === "queued" && ready.has(item.id)) return "Ready now";
  if (["dispatching", "attempted", "promoted"].includes(item.status))
    return "In progress";
  if (item.status === "queued" || blocker) return "Waiting";
  return "Completed";
}

export function buildDeveloperBoardView(
  ledger: TaskLedger,
  goal?: GoalBoardProjection,
  now = new Date().toISOString(),
): DeveloperBoardView {
  if (ledger.blocked)
    return {
      generatedAt: now,
      summary:
        "Task state is blocked because the durable ledger needs explicit recovery; saved bytes were preserved.",
      progress: { proven: 0, total: 0 },
      attention: 1,
      ready: 0,
      items: [],
    };

  const ready = new Set(readyTaskItems(ledger).map((item) => item.id));
  const goalRequired = goal?.checklist.items.filter(
    (item) => item.priority === "MUST",
  );
  const ledgerRequired = ledger.items.filter((item) => item.mode === "task");
  // Ledger task state is not goal proof. Without a goal, keep its counts in
  // the item list but do not invent MUST/proven metrics or a percentage.
  const total = goalRequired?.length ?? 0;
  const proven = goalRequired
    ? goalRequired.filter(
        (item) =>
          item.status === "PROVEN" &&
          item.evidenceRevision === goal?.sourceRevision,
      ).length
    : 0;
  const percent = total > 0 ? Math.floor((proven / total) * 100) : undefined;
  const summary = goal
    ? `${proven} of ${total} required tasks proven (${percent ?? 0}%). Goal phase: ${safeBoardText(goal.phase, 80)}; ${goal.status === "achieved" ? "canonical goal achieved." : "validation, review, and final check may remain."}`
    : ledgerRequired.length
      ? `${ledgerRequired.length} tracked ledger task${ledgerRequired.length === 1 ? "" : "s"}; no active goal, so proof metrics are unavailable.`
      : "No active goal or tracked ledger tasks; proof metrics are unavailable.";

  const ledgerItems = ledger.items
    .filter(
      (item) =>
        !(
          item.status === "promoted" &&
          goalRequired?.some((task) => task.id === item.id)
        ),
    )
    .map((item): BoardItem => {
    const blocker = blockerFor(item, ledger);
    const group = groupFor(item, ready, blocker);
    return {
      id: safeBoardText(item.id, 100),
      title: safeBoardText(item.payload.summary),
      mode: safeBoardText(item.mode, 80),
      modeLabel: safeBoardText(friendlyModeLabel(item.mode), 100),
      status: safeBoardText(item.status, 80),
      group,
      ...(blocker ? { blocker: safeBoardText(blocker) } : {}),
      detail: safeBoardText(`${item.status} · ${friendlyModeLabel(item.mode)}${
        item.attempts
          ? ` · ${item.attempts} attempt${item.attempts === 1 ? "" : "s"}`
          : ""
      }${blocker ? ` · ${blocker}` : ""}`),
      updatedAt: safeBoardText(item.updatedAt, 80),
    };
  });
  const goalItems: BoardItem[] = (goalRequired ?? []).map((task) => {
    const lane = goal?.checklist.lanes.find(
      (candidate) => candidate.taskId === task.id,
    );
    const currentProof =
      task.status === "PROVEN" &&
      task.evidenceRevision === goal?.sourceRevision;
    const group: BoardGroup = currentProof
      ? "Completed"
      : lane &&
          (["attention", "failed", "terminal", "accepted"].includes(
            lane.state,
          ) ||
            Boolean(lane.failureClass))
        ? "Needs attention"
        : lane && ["running", "retry-planned"].includes(lane.state)
          ? "In progress"
          : "Ready now";
    const blocker = lane?.failureClass
      ? `Lane ${lane.state}: ${lane.failureClass}`
      : undefined;
    return {
      id: safeBoardText(`goal:${task.id}`, 100),
      title: safeBoardText(task.text),
      mode: "task",
      modeLabel: "Tracked goal work",
      status: safeBoardText(currentProof ? "PROVEN" : task.status, 80),
      group,
      ...(blocker ? { blocker: safeBoardText(blocker) } : {}),
      detail: safeBoardText(`${task.status} · ${lane ? `${lane.agent} · ${lane.state} · attempt ${lane.attempt}/${lane.retryCap}` : "unassigned"}${blocker ? ` · ${blocker}` : ""}`),
      updatedAt: safeBoardText(now, 80),
    };
  });
  const items = [...goalItems, ...ledgerItems].sort(
    (left, right) =>
      GROUP_ORDER[left.group] - GROUP_ORDER[right.group] ||
      left.updatedAt.localeCompare(right.updatedAt) ||
      left.id.localeCompare(right.id),
  );

  return {
    generatedAt: now,
    summary,
    progress: { proven, total, ...(percent === undefined ? {} : { percent }) },
    attention: items.filter((item) => item.group === "Needs attention").length,
    ready: items.filter((item) => item.group === "Ready now").length,
    items,
  };
}

function fit(value: string, width: number): string {
  return truncateToWidth(value, Math.max(1, width), "");
}

const MAX_FOCUSED_BOARD_ROWS = 40;

function centerBoardLine(value: string, width: number): string {
  const clipped = fit(value, width);
  return `${" ".repeat(Math.max(0, Math.floor((width - visibleWidth(clipped)) / 2)))}${clipped}`;
}

function boundBoardLines(
  lines: string[],
  width: number,
  maxRows: number,
  selectedLine?: number,
): string[] {
  const limit = Number.isFinite(maxRows)
    ? Math.max(0, Math.floor(maxRows))
    : MAX_FOCUSED_BOARD_ROWS;
  if (limit === 0) return [];
  if (lines.length <= limit) return lines;
  if (limit === 1) return lines.slice(0, 1);
  const footer = lines.at(-1) ?? "";
  if (limit === 2) return [lines[0] ?? "", footer];
  if (limit <= 4 || selectedLine === undefined) {
    const kept = lines.slice(0, limit - 2);
    const hidden = Math.max(1, lines.length - kept.length - 1);
    return [
      ...kept,
      centerBoardLine(`… ${hidden} more rows`, width),
      footer,
    ];
  }

  const header = lines.slice(0, 3);
  const bodyStart = header.length;
  const bodyEnd = lines.length - 1;
  const bodySlots = Math.max(1, limit - header.length - 1);
  const target = Math.max(
    bodyStart,
    Math.min(bodyEnd - 1, selectedLine),
  );
  let start = Math.max(
    bodyStart,
    target - Math.floor((bodySlots - 1) / 2),
  );
  start = Math.min(start, Math.max(bodyStart, bodyEnd - bodySlots));
  const end = Math.min(bodyEnd, start + bodySlots);
  const body = lines.slice(start, end);
  if (start > bodyStart && body.length > 0 && start !== target)
    body[0] = centerBoardLine(`… ${start - bodyStart} rows above`, width);
  if (end < bodyEnd && body.length > 0 && end - 1 !== target)
    body[body.length - 1] = centerBoardLine(
      `… ${bodyEnd - end} rows below`,
      width,
    );
  return [...header, ...body, footer].slice(0, limit);
}

export function renderDeveloperBoardLines(
  view: DeveloperBoardView,
  width: number,
  selected = 0,
  wide = false,
  maxRows = MAX_FOCUSED_BOARD_ROWS,
): string[] {
  width = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
  if (width === 0 || maxRows <= 0) return [];
  const lines = [
    centerBoardLine("Pi Developer Packages · Developer Board", width),
    centerBoardLine(safeBoardText(view.summary), width),
    centerBoardLine(
      `${view.attention} needs attention · ${view.ready} ready now · ${view.items.length} tracked`,
      width,
    ),
  ];
  let selectedLine: number | undefined;
  let lastGroup: BoardGroup | undefined;
  for (const [index, item] of view.items.entries()) {
    if (item.group !== lastGroup) {
      lines.push(centerBoardLine(`— ${item.group} —`, width));
      lastGroup = item.group;
    }
    const prefix = index === selected ? ">" : " ";
    if (wide && width >= 80) {
      const leftWidth = Math.max(24, Math.floor(width * 0.46));
      const left = fit(
        `${prefix} ${safeBoardText(item.title)} [${safeBoardText(item.modeLabel)}]`,
        leftWidth,
      ).padEnd(leftWidth, " ");
      lines.push(fit(`${left} │ ${item.detail}`, width));
    } else {
      lines.push(
        fit(
          `${prefix} ${safeBoardText(item.title)} · ${safeBoardText(item.modeLabel)}`,
          width,
        ),
      );
      if (index === selected && item.blocker)
        lines.push(fit(`  ${safeBoardText(item.blocker)}`, width));
    }
    if (index === selected)
      selectedLine =
        wide && width >= 80
          ? lines.length - 1
          : lines.length - 1 - (item.blocker ? 1 : 0);
  }
  if (view.items.length === 0)
    lines.push(
      fit(
        "No tracked work yet. Create a goal, track a task, or save an idea.",
        width,
      ),
    );
  lines.push(
    centerBoardLine(
      "↑↓/jk move · enter details · n new · o native fleet · r refresh · esc close",
      width,
    ),
  );
  return boundBoardLines(lines, width, maxRows, selectedLine);
}

export type DashboardPalette = {
  accent: (value: string) => string;
  border: (value: string) => string;
  text: (value: string) => string;
  muted: (value: string) => string;
  success: (value: string) => string;
  warning: (value: string) => string;
  error: (value: string) => string;
};

const plainDashboardPalette: DashboardPalette = {
  accent: (value) => value,
  border: (value) => value,
  text: (value) => value,
  muted: (value) => value,
  success: (value) => value,
  warning: (value) => value,
  error: (value) => value,
};

function framedTitle(
  leftEdge: string,
  rightEdge: string,
  title: string,
  width: number,
): string {
  if (width <= 2) return fit("──", width);
  const innerWidth = Math.max(0, width - 2);
  if (!title || innerWidth < 3)
    return `${leftEdge}${"─".repeat(innerWidth)}${rightEdge}`;
  const fittedTitle = fit(title, innerWidth - 2).replace(/\x1b\[0m$/, "");
  const label = ` ${fittedTitle} `;
  const labelWidth = visibleWidth(label);
  const remaining = Math.max(0, innerWidth - labelWidth);
  const left = Math.floor(remaining / 2);
  const right = remaining - left;
  return `${leftEdge}${"─".repeat(left)}${label}${"─".repeat(right)}${rightEdge}`;
}

function dashboardBorder(
  title: string,
  width: number,
  palette: DashboardPalette,
): string {
  return palette.accent(framedTitle("╭", "╮", title, width));
}

function dashboardSeparator(
  title: string,
  width: number,
  palette: DashboardPalette,
): string {
  return palette.border(framedTitle("├", "┤", title, width));
}

function dashboardBottom(width: number, palette: DashboardPalette): string {
  if (width <= 2) return fit("──", width);
  return palette.accent(`╰${"─".repeat(Math.max(0, width - 2))}╯`);
}

function dashboardRow(
  content: string,
  width: number,
  palette: DashboardPalette,
): string {
  if (width <= 4) return fit(content, width);
  const innerWidth = width - 4;
  const clipped = fit(content, innerWidth);
  const padding = " ".repeat(
    Math.max(0, innerWidth - visibleWidth(clipped)),
  );
  return `${palette.border("│")} ${clipped}${padding} ${palette.border("│")}`;
}

function dashboardCenteredRow(
  content: string,
  width: number,
  palette: DashboardPalette,
): string {
  if (width <= 4) return fit(content, width);
  const innerWidth = width - 4;
  const clipped = fit(content, innerWidth);
  const remaining = Math.max(0, innerWidth - visibleWidth(clipped));
  const left = Math.floor(remaining / 2);
  const right = remaining - left;
  return `${palette.border("│")} ${" ".repeat(left)}${clipped}${" ".repeat(right)} ${palette.border("│")}`;
}

function progressBar(percent: number, cells = 8): string {
  const bounded = Math.max(0, Math.min(100, percent));
  const filled = Math.round((bounded / 100) * cells);
  return `${"━".repeat(filled)}${"·".repeat(Math.max(0, cells - filled))}`;
}

function activityTone(
  activity: OrchestrationActivity,
  palette: DashboardPalette,
): string {
  const glyph =
    activity.tone === "success"
      ? "✓"
      : activity.tone === "warning"
        ? "!"
        : activity.tone === "error"
          ? "×"
          : "›";
  const line = `${glyph} ${safeBoardText(activity.summary)}`;
  if (activity.tone === "success") return palette.success(line);
  if (activity.tone === "warning") return palette.warning(line);
  if (activity.tone === "error") return palette.error(line);
  return palette.text(line);
}

function refreshedTime(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "time unknown";
  return `${new Date(timestamp).toISOString().slice(11, 19)}Z`;
}

/** Render one event-driven, full-height mission-control projection. */
export function renderDashboardLines(
  view: DashboardView,
  width: number,
  height: number,
  selected = 0,
  palette: DashboardPalette = plainDashboardPalette,
): string[] {
  const safeWidth = Number.isFinite(width)
    ? Math.max(0, Math.floor(width))
    : 0;
  const safeHeight = Number.isFinite(height)
    ? Math.max(0, Math.floor(height))
    : 0;
  if (safeWidth === 0 || safeHeight === 0) return [];
  const tracker = view.tracker;
  const project = view.project;
  const agents = prioritizeAgentProgress(
    view.agents ?? projectAgentProgress(tracker),
  );
  const activity = [...(view.activity ?? [])].sort(
    (left, right) =>
      orchestrationActivityPriority(right) -
        orchestrationActivityPriority(left) ||
      right.timestamp - left.timestamp,
  );
  const pulse = ["◆", "◇", "✦", "◇"][Math.abs(view.frame ?? 0) % 4];
  const taskPercent =
    view.board.progress.percent ??
    (tracker.proof.total > 0
      ? Math.floor((tracker.proof.proven / tracker.proof.total) * 100)
      : undefined);
  const missionState =
    tracker.state === "loading"
      ? "LOADING STATE"
      : tracker.state === "blocked"
      ? tracker.blockedSource === "goal"
        ? "GOAL BLOCKED"
        : "STATE BLOCKED"
      : tracker.state === "unavailable"
        ? "STATE UNAVAILABLE"
        : tracker.state === "no-goal"
          ? "NO ACTIVE GOAL"
          : project?.available === false
            ? "NO REPOSITORY"
            : "MISSION ACTIVE";
  const refreshLabel = refreshedTime(tracker.refreshedAt);
  const compactPanel = safeWidth < 60;
  const coreRows = [
    palette.accent(
      `${pulse} ${project?.name ?? "Pi workspace"} · ${missionState}`,
    ),
    tracker.state === "loading" && !project
      ? palette.muted("⎇ repository state loading…")
      : project?.available
      ? palette.text(
          `⎇ ${project.branch} · ${project.worktrees} worktree${project.worktrees === 1 ? "" : "s"} · ${project.dirty} dirty`,
        )
      : palette.warning("⎇ repository unavailable"),
    tracker.state === "loading"
      ? palette.muted("Tasks loading · waiting for durable state")
      : tracker.state === "no-goal"
      ? palette.muted(
          compactPanel
            ? "Tasks no active goal · ledger ≠ proof"
            : "Tasks no active goal · ledger work is not proof",
        )
      : palette.success(
          compactPanel
            ? `Tasks ${taskPercent ?? 0}% · ${tracker.proof.proven}/${tracker.proof.total} MUST`
            : `Tasks ${progressBar(taskPercent ?? 0)} ${taskPercent ?? 0}% · ${tracker.proof.proven}/${tracker.proof.total} MUST`,
        ),
    view.refreshing
      ? palette.warning(
          view.lastGood
            ? compactPanel
              ? `Refreshing · last ${refreshLabel}`
              : `Refreshing · showing last known good state · refreshed ${refreshLabel}`
            : "Loading dashboard state…",
        )
      : view.lastGood
        ? palette.warning(
            compactPanel
              ? `Refresh failed · last ${refreshLabel}`
              : `Refresh failed · showing last known good state · refreshed ${refreshLabel}`,
          )
        : palette.muted(
            compactPanel
              ? `Current · ${refreshLabel}`
              : `Dashboard current · refreshed ${refreshLabel}`,
          ),
    tracker.state === "loading"
      ? palette.muted("Loading goal state…")
      : tracker.state === "available"
      ? palette.text(
          `Goal ${tracker.status} › ${tracker.phase} · g${tracker.goalRevision ?? "?"}/s${tracker.sourceRevision ?? "?"}`,
        )
      : tracker.state === "blocked"
        ? tracker.blockedSource === "goal"
          ? palette.error("Goal blocked · canonical recovery required")
          : palette.error("Task state blocked · ledger recovery required")
        : tracker.state === "unavailable"
          ? palette.warning("Goal unavailable · state unreadable")
          : palette.muted("Goal idle · /develop <task>"),
    palette.text(
      compactPanel
        ? `Board ${view.board.items.length} · ${view.board.ready} ready · ${view.board.attention} alert`
        : `Board ${view.board.items.length} tracked · ${view.board.ready} ready · ${view.board.attention} attention`,
    ),
    palette.text(
      compactPanel
        ? `Queue ${view.queuedMessages?.steering ?? 0} steer · ${view.queuedMessages?.followUp ?? 0} follow-up`
        : `Tracked queue ${view.queuedMessages?.steering ?? 0} steer · ${view.queuedMessages?.followUp ?? 0} follow-up · ⌃⇧↵ send`,
    ),
    tracker.state === "loading"
      ? palette.muted("Quality loading · waiting for durable state")
      : tracker.state === "no-goal" || tracker.state === "unavailable"
        ? palette.muted(
            `Quality inactive · round ${tracker.quality.reviewRound}`,
          )
        : palette.text(
            compactPanel
              ? `Quality r${tracker.quality.reviewRound} · final ${tracker.quality.doubleCheckStarted ? "running" : "pending"}`
              : `Quality round ${tracker.quality.reviewRound} · final-check ${tracker.quality.doubleCheckStarted ? "running" : "pending"}`,
          ),
    palette.text(
      compactPanel
        ? `Lanes ${tracker.lanes.active} active · ${tracker.lanes.attention} alert · ${tracker.lanes.items.length} owned`
        : `Lane ownership ${tracker.lanes.active} active · ${tracker.lanes.attention} attention · ${tracker.lanes.items.length} assigned`,
    ),
  ];

  const boundedSelection =
    view.board.items.length === 0
      ? 0
      : Math.max(0, Math.min(view.board.items.length - 1, selected));
  const selectedItem = view.board.items[boundedSelection];
  const orderedItems = selectedItem
    ? [
        selectedItem,
        ...view.board.items.filter((_item, index) => index !== boundedSelection),
      ]
    : [];
  const optionalRows: Array<{
    text: string;
    tone: "success" | "warning" | "muted" | "text";
  }> = [
    ...orderedItems.map((item, index) => ({
      text: `${index === 0 ? ">" : item.group === "Completed" ? "✓" : item.group === "Needs attention" ? "!" : "○"} ${safeBoardText(item.title)} · ${safeBoardText(item.status)}`,
      tone:
        item.group === "Completed"
          ? ("success" as const)
          : item.group === "Needs attention"
            ? ("warning" as const)
            : ("text" as const),
    })),
    ...tracker.lanes.items.map((lane) => ({
      text: `↳ ${lane.agent || "unassigned"} owns ${lane.taskId}${lane.branch ? ` @ ${lane.branch}` : ""}`,
      tone: "muted" as const,
    })),
  ];

  const topHeight =
    safeHeight >= 20
      ? Math.min(
          safeHeight - 6,
          Math.max(12, Math.floor(safeHeight * 0.54)),
        )
      : Math.max(
          7,
          Math.min(safeHeight - 6, Math.floor(safeHeight * 0.48)),
        );
  const topBodySize = Math.max(1, topHeight - 2);
  const optionalSlots = Math.max(0, topBodySize - coreRows.length);
  const visibleOptional = optionalRows.slice(0, optionalSlots);
  const hiddenOptional = optionalRows.length - visibleOptional.length;
  if (hiddenOptional > 0 && visibleOptional.length > 0) {
    const last = visibleOptional.at(-1)!;
    visibleOptional[visibleOptional.length - 1] = {
      ...last,
      text: `… ${hiddenOptional} hidden · ${last.text}`,
    };
  }
  const topBody = [
    ...coreRows,
    ...visibleOptional.map((row) => palette[row.tone](row.text)),
  ].slice(0, topBodySize);
  while (topBody.length < topBodySize) topBody.push("");

  const notificationCount = activity.filter((item) =>
    ["warning", "error"].includes(item.tone),
  ).length;
  const bottomBodySize = Math.max(1, safeHeight - topHeight - 2);
  const agentRows = agents.map((agent) => {
    const value = `${agent.agent || "unassigned"} ${progressBar(agent.percent, 6)} ${agent.percent}% · ${agent.progressLabel}`;
    return agent.state === "failed" ||
      (agent.state === "terminal" && Boolean(agent.failureClass))
      ? palette.error(value)
      : agent.state === "attention" || agent.state === "retry-planned"
        ? palette.warning(value)
        : agent.percent === 100
          ? palette.success(value)
          : palette.text(value);
  });
  const communicationRows = activity.length
    ? activity.map((item) => activityTone(item, palette))
    : [
        palette.muted(
          agents.length
            ? "Awaiting native handoff or supervisor message…"
            : "No subagent communication yet.",
        ),
      ];
  // At supported heights, reserve the feed title and at least the highest-
  // priority communication so routine agent chatter cannot hide failures or handoffs.
  const detailSlots = Math.max(0, bottomBodySize - 2);
  const maxAgentRows = Math.max(
    0,
    detailSlots - (communicationRows.length > 0 ? 1 : 0),
  );
  let visibleAgentRows = agentRows.slice(0, maxAgentRows);
  if (agentRows.length > visibleAgentRows.length && maxAgentRows > 0) {
    visibleAgentRows = visibleAgentRows.slice(0, -1);
    visibleAgentRows.push(
      palette.muted(
        `… ${agentRows.length - visibleAgentRows.length} more agents · /subagents-fleet`,
      ),
    );
  }
  const communicationSlots = Math.max(
    0,
    detailSlots - visibleAgentRows.length,
  );
  const feedIndex = bottomBodySize >= 2 ? visibleAgentRows.length + 1 : -1;
  const bottomRows: string[] = [
    palette.accent(
      `${agents.length} subagent${agents.length === 1 ? "" : "s"} · ${tracker.lanes.active} live · ${notificationCount} notification${notificationCount === 1 ? "" : "s"}`,
    ),
    ...visibleAgentRows,
    ...(feedIndex >= 0
      ? [palette.muted("orchestrator ↔ subagent feed")]
      : []),
    ...communicationRows.slice(0, communicationSlots),
  ];
  const bottomBody = bottomRows.slice(0, bottomBodySize);
  while (bottomBody.length < bottomBodySize) bottomBody.push("");
  return [
    dashboardBorder("MISSION CONTROL", safeWidth, palette),
    ...topBody.map((row, index) =>
      index === 0
        ? dashboardCenteredRow(row, safeWidth, palette)
        : dashboardRow(row, safeWidth, palette),
    ),
    dashboardSeparator("AGENT COMMS", safeWidth, palette),
    ...bottomBody.map((row, index) =>
      index === 0 || index === feedIndex
        ? dashboardCenteredRow(row, safeWidth, palette)
        : dashboardRow(row, safeWidth, palette),
    ),
    dashboardCenteredRow(
      palette.muted("event-driven · r refresh · esc unfocus"),
      safeWidth,
      palette,
    ),
    dashboardBottom(safeWidth, palette),
  ].slice(0, safeHeight);
}

export function printableFilterInput(data: string): string | undefined {
  const printable = decodeKittyPrintable(data) ?? data;
  if (
    !printable ||
    /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(printable) ||
    visibleWidth(printable) <= 0
  )
    return undefined;
  return printable;
}

function removeLastFilterGrapheme(value: string): string {
  const segments = [...new Intl.Segmenter(undefined, {
    granularity: "grapheme",
  }).segment(value)];
  return segments
    .slice(0, -1)
    .map((entry) => entry.segment)
    .join("");
}

export function filterBoardItems(
  view: DeveloperBoardView,
  query: string,
): DeveloperBoardView {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return view;
  return {
    ...view,
    items: view.items.filter((item) =>
      [item.id, item.title, item.modeLabel, item.status, item.group]
        .join(" ")
        .toLowerCase()
        .includes(normalized),
    ),
  };
}

class DeveloperBoardComponent implements Component {
  private selected = 0;
  private details = false;
  private filtering = false;
  private filter = "";
  private readonly view: DeveloperBoardView;
  private readonly getHeight: () => number;
  private readonly done: (value: "close" | "new" | "fleet" | "refresh") => void;

  constructor(
    view: DeveloperBoardView,
    getHeight: () => number,
    done: (value: "close" | "new" | "fleet" | "refresh") => void,
  ) {
    this.view = view;
    this.getHeight = getHeight;
    this.done = done;
  }

  render(width: number): string[] {
    width = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
    if (width === 0) return [];
    const visible = filterBoardItems(this.view, this.filter);
    if (this.selected >= visible.items.length)
      this.selected = Math.max(0, visible.items.length - 1);
    const maxRows = Number.isFinite(this.getHeight())
      ? Math.max(1, Math.floor(this.getHeight()))
      : MAX_FOCUSED_BOARD_ROWS;
    const extraRows =
      (this.filtering || this.filter ? 1 : 0) +
      (this.details && visible.items[this.selected] ? 1 : 0);
    const lines = renderDeveloperBoardLines(
      visible,
      width,
      this.selected,
      boardLayout(width) === "right-side",
      Math.max(1, maxRows - extraRows),
    );
    if (this.filtering || this.filter)
      lines.splice(
        3,
        0,
        fit(`Filter: ${this.filter}${this.filtering ? "_" : ""}`, width),
      );
    if (this.details && visible.items[this.selected]) {
      const item = visible.items[this.selected];
      lines.splice(
        Math.max(3, lines.length - 1),
        0,
        fit(
          `Details: ${safeBoardText(item.id)} · ${safeBoardText(item.detail)} · updated ${safeBoardText(item.updatedAt)}`,
          width,
        ),
      );
    }
    return boundBoardLines(lines, width, maxRows);
  }

  handleInput(data: string): void {
    if (this.filtering) {
      if (matchesKey(data, Key.escape)) {
        this.filtering = false;
        this.filter = "";
      } else if (matchesKey(data, Key.enter)) this.filtering = false;
      else if (matchesKey(data, Key.backspace))
        this.filter = removeLastFilterGrapheme(this.filter);
      else {
        const printable = printableFilterInput(data);
        if (printable) this.filter += printable;
      }
      this.selected = 0;
      return;
    }
    const visible = filterBoardItems(this.view, this.filter);
    if (
      (matchesKey(data, Key.up) || matchesKey(data, "k")) &&
      this.selected > 0
    )
      this.selected -= 1;
    else if (
      (matchesKey(data, Key.down) || matchesKey(data, "j")) &&
      this.selected < visible.items.length - 1
    )
      this.selected += 1;
    else if (matchesKey(data, "/")) this.filtering = true;
    else if (matchesKey(data, Key.enter)) this.details = !this.details;
    else if (matchesKey(data, Key.escape)) this.done("close");
    else if (matchesKey(data, "n")) this.done("new");
    else if (matchesKey(data, "o")) this.done("fleet");
    else if (matchesKey(data, "r")) this.done("refresh");
  }

  invalidate(): void {}
}

function emptyDashboardView(): DashboardView {
  const generatedAt = new Date().toISOString();
  return buildDashboardView(
    {
      generatedAt,
      summary: "Loading dashboard state.",
      progress: { proven: 0, total: 0 },
      attention: 0,
      ready: 0,
      items: [],
    },
    projectTrackerStatus(undefined, {
      refreshedAt: generatedAt,
      loading: true,
    }),
    { refreshing: true, lastGood: false },
  );
}

function blockedDashboardView(): DashboardView {
  const generatedAt = new Date().toISOString();
  return buildDashboardView(
    {
      generatedAt,
      summary: "Dashboard state is blocked and requires explicit recovery.",
      progress: { proven: 0, total: 0 },
      attention: 1,
      ready: 0,
      items: [],
    },
    projectTrackerStatus(undefined, {
      refreshedAt: generatedAt,
      ledgerBlocked: true,
    }),
    { refreshing: false, lastGood: false },
  );
}

class PersistentDashboardComponent implements Component {
  private selected = 0;
  private readonly getView: () => DashboardView;
  private readonly getHeight: () => number;
  private readonly refresh: () => void;
  private readonly unfocus: () => void;
  private readonly requestRender: () => void;
  private readonly palette: DashboardPalette;

  constructor(
    getView: () => DashboardView,
    getHeight: () => number,
    refresh: () => void,
    unfocus: () => void,
    requestRender: () => void,
    palette: DashboardPalette,
  ) {
    this.getView = getView;
    this.getHeight = getHeight;
    this.refresh = refresh;
    this.unfocus = unfocus;
    this.requestRender = requestRender;
    this.palette = palette;
  }

  render(width: number): string[] {
    return renderDashboardLines(
      this.getView(),
      width,
      this.getHeight(),
      this.selected,
      this.palette,
    );
  }

  handleInput(data: string): void {
    const items = this.getView().board.items;
    if (
      (matchesKey(data, Key.up) || matchesKey(data, "k")) &&
      this.selected > 0
    )
      this.selected -= 1;
    else if (
      (matchesKey(data, Key.down) || matchesKey(data, "j")) &&
      this.selected < items.length - 1
    )
      this.selected += 1;
    else if (matchesKey(data, "r")) this.refresh();
    else if (matchesKey(data, Key.escape)) this.unfocus();
    this.requestRender();
  }

  invalidate(): void {}
}

function nativeTopLevelValues(
  value: unknown,
  keys: ReadonlySet<string>,
): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  const values: string[] = [];
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === "string") values.push(candidate);
    else if (Array.isArray(candidate))
      values.push(
        ...candidate.filter((item): item is string => typeof item === "string"),
      );
  }
  return [...new Set(values.map((item) => safeActivityText(item, 100)))];
}

function nativeEventFailed(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record.ok === false ||
    record.success === false ||
    record.interrupted === true ||
    record.timedOut === true ||
    (typeof record.exitCode === "number" && record.exitCode !== 0) ||
    ["failed", "stopped", "timed_out", "cancelled", "aborted"].includes(
      String(record.state ?? record.status ?? ""),
    ) ||
    typeof record.error === "string"
  );
}

function nativeEventMessage(value: unknown): string {
  for (const key of ["message", "signal", "summary", "reason", "taskPreview"]) {
    const values = nativeTopLevelValues(value, new Set([key]));
    if (values[0]) return values[0];
  }
  return "native lifecycle update";
}

function nativeEventTimestamp(value: unknown): number {
  if (value && typeof value === "object") {
    const timestamp = (value as Record<string, unknown>).timestamp;
    if (typeof timestamp === "number" && Number.isFinite(timestamp))
      return timestamp;
  }
  return Date.now();
}

type NativeAgentProgress = AgentProgressView & {
  eventTimestamp: number;
  lifecycleRank: number;
};

function nativeLifecycleRank(state: string): number {
  if (state === "failed" || state === "terminal") return 3;
  if (state === "attention") return 2;
  return 1;
}

function terminalAgentState(state: string): boolean {
  return state === "accepted" || state === "failed" || state === "terminal";
}

/** One session-owned, non-capturing overlay. It owns no canonical state. */
class PersistentDashboardRuntime {
  private readonly loadDashboardView: (
    ctx: ExtensionContext,
  ) => Promise<DashboardView>;
  private generation = 0;
  private currentSession = "";
  private ctx: ExtensionContext | undefined;
  private handle: OverlayHandle | undefined;
  private starting = false;
  private hidden = false;
  private baseView = emptyDashboardView();
  private view = this.baseView;
  private lastGood: DashboardView | undefined;
  private refreshInFlight: Promise<DashboardView | undefined> | undefined;
  private refreshQueued = false;
  private frame = 0;
  private readonly transientAgents = new Map<string, NativeAgentProgress>();
  private transientActivity: OrchestrationActivity[] = [];
  private requestRender: (() => void) | undefined;
  private focusRequested = false;

  constructor(
    loadDashboardView: (
      ctx: ExtensionContext,
    ) => Promise<DashboardView> = loadDashboard,
  ) {
    this.loadDashboardView = loadDashboardView;
  }

  context(): ExtensionContext | undefined {
    return this.ctx;
  }

  routingGeneration(): number {
    return this.generation;
  }

  isCurrentRoute(ctx: ExtensionContext, generation: number): boolean {
    return this.ctx === ctx && this.generation === generation;
  }

  start(ctx: ExtensionContext): void {
    if (ctx.mode !== "tui") return;
    const nextSession = liveSessionIdentity(ctx);
    if (this.ctx && this.currentSession !== nextSession) this.shutdown();
    this.ctx = ctx;
    this.currentSession = nextSession;
    if (this.handle) return;
    if (this.starting) return;
    this.starting = true;
    const generation = ++this.generation;
    // The overlay promise remains pending while its handle is visible. All
    // state refresh work is started and awaited by command/session handlers.
    void ctx.ui
      .custom<never>(
        (tui, theme, _keybindings, _done) => {
          this.requestRender = () => tui.requestRender();
          const palette: DashboardPalette = {
            accent: (value) => theme.fg("accent", theme.bold(value)),
            border: (value) => theme.fg("borderAccent", value),
            text: (value) => theme.fg("text", value),
            muted: (value) => theme.fg("dim", value),
            success: (value) => theme.fg("success", value),
            warning: (value) => theme.fg("warning", value),
            error: (value) => theme.fg("error", value),
          };
          return new PersistentDashboardComponent(
            () => this.view,
            () => tui.terminal.rows,
            () => void this.refresh(ctx),
            () => this.unfocus(),
            () => tui.requestRender(),
            palette,
          );
        },
        {
          overlay: true,
          overlayOptions: {
            anchor: "right-center",
            width: "26%",
            minWidth: 38,
            maxHeight: "100%",
            margin: { top: 0, right: 0, bottom: 0, left: 1 },
            nonCapturing: true,
            visible: dashboardPersistentVisible,
          },
          onHandle: (handle) => {
            if (generation !== this.generation || this.ctx !== ctx) {
              handle.hide();
              return;
            }
            this.handle = handle;
            this.starting = false;
            handle.setHidden(this.hidden);
            if (this.focusRequested && !this.hidden) {
              this.focusRequested = false;
              handle.focus();
            }
          },
        },
      )
      .catch(() => {
        if (generation === this.generation) this.starting = false;
      });
  }

  show(ctx: ExtensionContext): void {
    if (ctx.mode !== "tui") return;
    if (this.handle) {
      if (this.hidden) {
        this.hidden = false;
        this.handle.setHidden(false);
      }
      return;
    }
    this.hidden = false;
    this.start(ctx);
  }

  hide(): void {
    this.hidden = true;
    this.handle?.setHidden(true);
  }

  toggle(ctx: ExtensionContext): void {
    if (this.handle && !this.hidden) this.hide();
    else this.show(ctx);
  }

  focus(ctx: ExtensionContext): void {
    this.show(ctx);
    if (this.handle) {
      this.focusRequested = false;
      this.handle.focus();
    } else this.focusRequested = true;
  }

  unfocus(): void {
    this.handle?.unfocus();
  }

  private withTransient(view: DashboardView): DashboardView {
    const agents = new Map<string, AgentProgressView>();
    const canonicalByRun = new Map<string, AgentProgressView>();
    const retiredRunIds = new Set<string>();
    for (const agent of view.agents ?? []) {
      const key = agent.runId
        ? `run\u0000${agent.runId}`
        : `task\u0000${agent.agent}\u0000${agent.taskId}`;
      agents.set(key, agent);
      if (agent.runId) canonicalByRun.set(agent.runId, agent);
    }
    for (const [runId, agent] of this.transientAgents) {
      const canonical = canonicalByRun.get(runId);
      if (canonical && terminalAgentState(canonical.state)) {
        this.transientAgents.delete(runId);
        retiredRunIds.add(runId);
        continue;
      }
      agents.set(`run\u0000${runId}`, agent);
    }
    if (retiredRunIds.size > 0)
      this.transientActivity = this.transientActivity.filter(
        (item) => !item.runId || !retiredRunIds.has(item.runId),
      );
    const activity = retainOrchestrationActivities(
      [...(view.activity ?? []), ...this.transientActivity].filter(
        (item, index, all) =>
          all.findIndex((candidate) => candidate.id === item.id) === index,
      ),
      12,
    );
    return {
      ...view,
      agents: retainAgentProgress([...agents.values()], 12),
      activity,
    };
  }

  updateNative(
    kind: "started" | "complete" | "control",
    value: unknown,
  ): void {
    const runIds = nativeTopLevelValues(
      value,
      new Set(["runId", "runIds", "id"]),
    );
    const agents = nativeTopLevelValues(value, new Set(["agent", "agents"]));
    const tasks = nativeTopLevelValues(
      value,
      new Set(["taskId", "taskIds", "taskPreview", "label"]),
    );
    const failed = kind === "complete" && nativeEventFailed(value);
    const attention = kind === "control";
    const state = failed
      ? "failed"
      : attention
        ? "attention"
        : kind === "complete"
          ? "terminal"
          : "running";
    const failureClass = failed ? "native-failure" : undefined;
    const progress = agentLifecycleProgress(state, failureClass);
    const identities = runIds.length ? runIds : [`native-${randomUUID()}`];
    const timestamp = nativeEventTimestamp(value);
    const lifecycleRank = nativeLifecycleRank(state);
    let acceptedRunId: string | undefined;
    for (const [index, runId] of identities.entries()) {
      const previous = this.transientAgents.get(runId);
      if (
        previous &&
        (terminalAgentState(previous.state) ||
          timestamp < previous.eventTimestamp ||
          (timestamp === previous.eventTimestamp &&
            lifecycleRank <= previous.lifecycleRank))
      )
        continue;
      this.transientAgents.set(runId, {
        taskId: tasks[index] ?? tasks[0] ?? previous?.taskId ?? runId,
        runId,
        agent: agents[index] ?? agents[0] ?? previous?.agent ?? "subagent",
        state,
        percent: progress.percent,
        progressLabel: progress.label,
        attempt: 1,
        retryCap: 1,
        eventTimestamp: timestamp,
        lifecycleRank,
        ...(failureClass ? { failureClass } : {}),
      });
      acceptedRunId ??= runId;
    }
    if (!acceptedRunId) return;
    if (this.transientAgents.size > 12) {
      const retained = [...this.transientAgents.entries()]
        .map(([key, agent], index) => ({ key, agent, index }))
        .sort(
          (left, right) =>
            agentDisplayPriority(right.agent) -
              agentDisplayPriority(left.agent) ||
            right.index - left.index,
        )
        .slice(0, 12)
        .sort((left, right) => left.index - right.index);
      this.transientAgents.clear();
      for (const { key, agent } of retained)
        this.transientAgents.set(key, agent);
    }
    const agent = agents.join(", ") || "Subagent";
    const task = tasks.join(", ") || runIds.join(", ") || "native run";
    const summary =
      kind === "started"
        ? `${agent} started ${task}`
        : kind === "complete"
          ? failed
            ? `${agent} failed ${task}: ${nativeEventMessage(value)}`
            : `${agent} completed ${task} and returned a handoff`
          : `${agent} → orchestrator: ${nativeEventMessage(value)}`;
    const activity: OrchestrationActivity = {
      version: 1,
      id: `native:${kind}:${acceptedRunId}:${timestamp}`,
      timestamp,
      kind:
        attention || failed
          ? "notification"
          : kind === "complete"
            ? "handoff"
            : "agent",
      tone: failed
        ? "error"
        : attention
          ? "warning"
          : kind === "complete"
            ? "success"
            : "info",
      summary: safeBoardText(summary),
      ...(agents[0] ? { agent: safeBoardText(agents[0], 80) } : {}),
      ...(tasks[0] ? { taskId: safeBoardText(tasks[0], 100) } : {}),
      runId: safeBoardText(acceptedRunId, 100),
    };
    const priorControl =
      kind === "control"
        ? this.transientActivity.find(
            (item) => item.kind === "notification" && item.runId === activity.runId,
          )
        : undefined;
    // Keep the newest distinct control event for each run. Duplicate or
    // out-of-order delivery cannot erase that run's more useful latest instruction.
    if (
      !priorControl ||
      (priorControl.summary !== activity.summary &&
        activity.timestamp >= priorControl.timestamp)
    ) {
      this.transientActivity = retainOrchestrationActivities(
        [
          ...this.transientActivity.filter(
            (item) =>
              kind !== "control" ||
              item.kind !== "notification" ||
              item.runId !== activity.runId,
          ),
          activity,
        ],
        12,
      );
    }
    this.frame = (this.frame + 1) % 4;
    this.baseView = { ...this.baseView, frame: this.frame };
    this.view = this.withTransient(this.baseView);
    if (this.lastGood) this.lastGood = { ...this.lastGood, frame: this.frame };
    this.requestRender?.();
  }

  block(): void {
    const blocked = blockedDashboardView();
    this.baseView = this.lastGood
      ? {
          ...this.lastGood,
          tracker: blocked.tracker,
          refreshing: false,
          lastGood: true,
        }
      : blocked;
    this.view = this.withTransient(this.baseView);
    this.requestRender?.();
  }

  refresh(ctx = this.ctx): Promise<DashboardView | undefined> {
    if (!ctx || ctx !== this.ctx) return Promise.resolve(undefined);
    if (this.refreshInFlight) {
      this.refreshQueued = true;
      return this.refreshInFlight;
    }
    const generation = this.generation;
    this.frame = (this.frame + 1) % 4;
    this.baseView = this.lastGood
      ? {
          ...this.lastGood,
          frame: this.frame,
          refreshing: true,
          lastGood: true,
        }
      : {
          ...emptyDashboardView(),
          frame: this.frame,
        };
    this.view = this.withTransient(this.baseView);
    this.requestRender?.();
    const work = (async () => {
      try {
        const loaded = await this.loadDashboardView(ctx);
        if (generation !== this.generation || ctx !== this.ctx)
          return undefined;
        const next = {
          ...loaded,
          frame: this.frame,
          refreshing: false,
          lastGood: false,
        };
        this.baseView = next;
        this.view = this.withTransient(next);
        this.lastGood = next;
        this.requestRender?.();
        return next;
      } catch {
        if (generation !== this.generation || ctx !== this.ctx)
          return undefined;
        this.block();
        return this.baseView;
      } finally {
        if (generation === this.generation) {
          this.refreshInFlight = undefined;
          if (this.refreshQueued) {
            this.refreshQueued = false;
            void this.refresh(ctx);
          }
        }
      }
    })();
    this.refreshInFlight = work;
    return work;
  }

  shutdown(): void {
    ++this.generation;
    this.refreshInFlight = undefined;
    this.refreshQueued = false;
    this.frame = 0;
    this.transientAgents.clear();
    this.transientActivity = [];
    this.baseView = emptyDashboardView();
    this.view = this.baseView;
    this.lastGood = undefined;
    this.starting = false;
    this.ctx = undefined;
    this.currentSession = "";
    this.requestRender = undefined;
    this.focusRequested = false;
    const handle = this.handle;
    this.handle = undefined;
    handle?.hide();
  }
}

const DeveloperBoardInputSchema = Type.Object(
  {
    action: StringEnum([
      "status",
      "list",
      "enqueue",
      "attempt",
      "reconcile",
    ] as const),
    requestId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    mode: Type.Optional(
      StringEnum([
        "prompt",
        "steer",
        "follow-up",
        "task",
        "idea",
        "control",
      ] as const),
    ),
    summary: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
    target: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    confirmed: Type.Optional(Type.Boolean()),
    dependsOn: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true }),
    ),
    itemId: Type.Optional(Type.String({ minLength: 1 })),
    reconciliation: Type.Optional(
      StringEnum([
        "retry",
        "acknowledged",
        "handled",
        "cancelled",
        "blocked",
      ] as const),
    ),
    reason: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  },
  { additionalProperties: false },
);

type DeveloperBoardInput = Static<typeof DeveloperBoardInputSchema>;

function sessionId(ctx: ExtensionContext): string {
  return sessionIdentity(ctx);
}

function workspaceFor(ctx: ExtensionContext): string {
  return (
    goalWorkspaceBinding(ctx.sessionManager.getEntries(), sessionId(ctx)) ??
    preferredWorkspace(ctx.cwd)
  );
}

function isMissingGoal(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT",
  );
}

async function loadDashboard(
  ctx: ExtensionContext,
  readProject: typeof readProjectStatus = readProjectStatus,
): Promise<DashboardView> {
  const currentSession = sessionId(ctx);
  const workspace = workspaceFor(ctx);
  let goal: GoalBoardProjection | undefined;
  let unavailable = false;
  try {
    const snapshot = await readGoalSnapshot(workspace, currentSession);
    if (goalBelongsToSession(snapshot.fields, currentSession))
      goal = {
        phase: snapshot.phase,
        status: snapshot.status,
        goalRevision: snapshot.revision,
        sourceRevision: Number(snapshot.fields.source_revision ?? "0"),
        reviewRound: Number(snapshot.fields.review_round ?? "0"),
        doubleCheckStarted:
          snapshot.fields.double_check_started === "true",
        checklist: await readGoalChecklist(workspace, currentSession),
      };
  } catch (error) {
    // A missing session goal is normal; other read failures are shown without paths/errors.
    unavailable = !isMissingGoal(error);
  }
  const ledger = await readTaskLedger(workspace, currentSession);
  const board = buildDeveloperBoardView(ledger, goal);
  const tracker = projectTrackerStatus(goal, {
    unavailable,
    ledgerBlocked: board.summary.includes(
      "durable ledger needs explicit recovery",
    ),
  });
  const attentionActivity: OrchestrationActivity[] = board.items
    .filter((item) => item.group === "Needs attention")
    .map((item) => ({
      version: 1,
      id: `board:${item.id}:${item.updatedAt}`,
      timestamp: Date.parse(item.updatedAt) || Date.now(),
      kind: "notification",
      tone: "warning",
      summary: `${item.title}: ${item.blocker ?? item.detail}`,
      taskId: item.id,
    }));
  const activity = retainOrchestrationActivities(
    [
      ...orchestrationActivities(ctx.sessionManager.getEntries(), 12),
      ...attentionActivity,
    ],
    12,
  );
  const unresolvedQueue = ledger.items.filter(
    (item) =>
      !["acknowledged", "handled", "cancelled"].includes(item.status),
  );
  return buildDashboardView(board, tracker, {
    project: await readProject(workspace),
    agents: projectAgentProgress(tracker),
    activity,
    queuedMessages: {
      steering: unresolvedQueue.filter((item) => item.mode === "steer").length,
      followUp: unresolvedQueue.filter((item) => item.mode === "follow-up").length,
    },
  });
}

function applyCompactUi(
  ctx: ExtensionContext,
  view: DeveloperBoardView,
): DeveloperBoardView {
  const percent =
    view.progress.percent === undefined
      ? "planning"
      : `${view.progress.proven}/${view.progress.total} (${view.progress.percent}%)`;
  const idle =
    view.items.length === 0 &&
    view.attention === 0 &&
    view.progress.total === 0;
  ctx.ui.setStatus(
    "developer-board",
    idle ? undefined : `Developer: ${percent} · ${view.attention} attention`,
  );
  ctx.ui.setWidget(
    "developer-board",
    idle
      ? undefined
      : [
          `Developer Board · ${view.summary}`,
          `${view.ready} ready now · ${view.attention} needs attention · /developer-board open`,
        ],
    { placement: "belowEditor" },
  );
  return view;
}

async function refreshCompactUi(
  ctx: ExtensionContext,
): Promise<DeveloperBoardView> {
  return applyCompactUi(ctx, (await loadDashboard(ctx)).board);
}

async function createMessageInteractively(
  ctx: ExtensionContext,
  mutationAllowed: () => boolean = () => true,
): Promise<void> {
  const requireLive = (): void => {
    if (!mutationAllowed())
      throw new Error("The Developer Board session has already shut down.");
  };
  requireLive();
  if (!ctx.hasUI) return;
  const label = await ctx.ui.select(
    "Queue mode",
    Object.entries(QUEUE_MODE_LABELS).map(
      ([mode, display]) => `${display} (${mode})`,
    ),
  );
  requireLive();
  if (!label) return;
  const mode = Object.entries(QUEUE_MODE_LABELS).find(([, display]) =>
    label.startsWith(display),
  )?.[0] as QueueMode | undefined;
  if (!mode) return;
  const summary = await ctx.ui.input("Message summary", "Describe the work");
  requireLive();
  if (!summary?.trim()) return;
  let target: string | undefined;
  let confirmed = false;
  if (mode === "control") {
    target = await ctx.ui.input("Control target", "goal:current or task ID");
    requireLive();
    if (!target) return;
    confirmed = await ctx.ui.confirm(
      "Confirm pause or stop",
      `Apply control intent to ${target}? This is not additive work.`,
    );
    requireLive();
    if (!confirmed) return;
  }
  await enqueueTaskItem(workspaceFor(ctx), sessionId(ctx), {
    requestId: `ui-${Date.now().toString(36)}-${randomUUID()}`,
    mode,
    payload: {
      summary,
      target,
      confirmed,
      ...(confirmed ? { provenance: `ui-confirmation:${Date.now()}` } : {}),
    },
  }, { mutationAllowed });
  requireLive();
  ctx.ui.notify(`Queued “${QUEUE_MODE_LABELS[mode]}” message.`, "info");
}

function presentBoardText(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  text: string,
  sessionDeliveryAllowed: () => boolean = () => false,
): void {
  if (ctx.mode === "print") {
    process.stdout.write(`${text}\n`);
  } else if (ctx.mode === "json" && sessionDeliveryAllowed()) {
    pi.sendMessage(
      {
        customType: "developer-board-output",
        content: text,
        display: true,
        details: { mode: ctx.mode },
      },
      { triggerTurn: false },
    );
  } else ctx.ui.notify(text, "info");
}

async function openBoard(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  afterMutation: () => Promise<DeveloperBoardView | undefined> = async () =>
    undefined,
  sessionDeliveryAllowed: () => boolean = () => false,
  mutationAllowed: () => boolean = () => true,
  initialView?: DeveloperBoardView,
): Promise<void> {
  let view = initialView ?? (await refreshCompactUi(ctx));
  if (!mutationAllowed()) return;
  const terminalWidth = process.stdout.columns ?? 80;
  const layout = boardLayout(terminalWidth);
  if (ctx.mode !== "tui" || layout === "text") {
    const textWidth = ctx.mode === "tui" ? Math.max(1, terminalWidth) : 100;
    presentBoardText(
      pi,
      ctx,
      renderDeveloperBoardLines(view, textWidth).join("\n"),
      sessionDeliveryAllowed,
    );
    return;
  }
  let currentTerminalWidth = () => terminalWidth;
  for (;;) {
    const action = await ctx.ui.custom<"close" | "new" | "fleet" | "refresh">(
      (tui, _theme, _keybindings, done) => {
        currentTerminalWidth = () => tui.terminal.columns;
        const component = new DeveloperBoardComponent(
          view,
          () => Math.max(1, Math.floor(tui.terminal.rows * 0.9)),
          done,
        );
        return {
          render: (width) => component.render(width),
          handleInput: (data) => {
            component.handleInput(data);
            tui.requestRender();
          },
          invalidate: () => component.invalidate(),
        };
      },
      {
        overlay: true,
        overlayOptions: () => boardOverlayOptions(currentTerminalWidth()),
      },
    );
    if (!mutationAllowed()) return;
    if (!action || action === "close") return;
    if (action === "fleet") {
      ctx.ui.setEditorText("/subagents-fleet");
      return;
    }
    let refreshed: DeveloperBoardView | undefined;
    if (action === "new") {
      await createMessageInteractively(ctx, mutationAllowed);
      if (!mutationAllowed())
        throw new Error("The Developer Board session has already shut down.");
      refreshed = await afterMutation();
      if (!mutationAllowed()) return;
    } else if (action === "refresh") refreshed = await afterMutation();
    view = refreshed ?? (await refreshCompactUi(ctx));
    if (!mutationAllowed()) return;
  }
}

type DeveloperBoardDependencies = {
  readGoalChecklist?: typeof readGoalChecklist;
  readProjectStatus?: typeof readProjectStatus;
};

export default function developerBoardExtension(
  pi: ExtensionAPI,
  dependencies: DeveloperBoardDependencies = {},
): void {
  const dashboards = new Map<string, PersistentDashboardRuntime>();
  const readChecklist = dependencies.readGoalChecklist ?? readGoalChecklist;
  const readProject = dependencies.readProjectStatus ?? readProjectStatus;
  const loadCurrentDashboard = (ctx: ExtensionContext) =>
    loadDashboard(ctx, readProject);
  const liveLeases = new Map<string, Readonly<{ capability: object }>>();

  const leaseFor = (ctx: ExtensionContext, activate = false) => {
    const identity = liveSessionIdentity(ctx);
    const capability = activate
      ? activateLiveSessionCapability(ctx)
      : liveSessionCapability(ctx);
    const existing = liveLeases.get(identity);
    const lease =
      existing?.capability === capability
        ? existing
        : Object.freeze({ capability });
    liveLeases.set(identity, lease);
    const current = () =>
      liveLeases.get(identity) === lease &&
      authenticatesLiveSessionCapability(identity, capability);
    return {
      current,
      // A separate live manager has its own ExtensionAPI runner and does not
      // make this session's message/UI target ambiguous.
      deliveryAllowed: current,
    };
  };

  const liveScopePrefix = (ctx: ExtensionContext) =>
    `${liveSessionIdentity(ctx)}\u0000`;
  const scopeKey = (ctx: ExtensionContext) =>
    `${liveScopePrefix(ctx)}${resolve(workspaceFor(ctx))}`;
  const dashboardFor = (ctx: ExtensionContext) => {
    const key = scopeKey(ctx);
    const current = dashboards.get(key);
    if (current) return current;
    // A live manager can move to a new canonical workspace, but its prior
    // workspace's overlay and transient native activity must not follow it.
    const prefix = liveScopePrefix(ctx);
    for (const [candidate, dashboard] of [...dashboards.entries()]) {
      if (!candidate.startsWith(prefix)) continue;
      dashboard.shutdown();
      dashboards.delete(candidate);
    }
    const created = new PersistentDashboardRuntime(loadCurrentDashboard);
    dashboards.set(key, created);
    return created;
  };
  const sessionOwnerKeys = [
    "sessionId",
    "currentSessionId",
    "ownerSessionId",
  ] as const;
  const workspaceOwnerKeys = ["cwd", "workspace", "projectRoot"] as const;
  const ownerKeys = [...sessionOwnerKeys, ...workspaceOwnerKeys] as const;
  const aggregateKeys = [
    "results",
    "children",
    "nestedChildren",
    "steps",
  ] as const;
  const nativeRunIds = (value: unknown): string[] => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    return nativeTopLevelValues(
      value,
      new Set(["id", "runId", "runIds"]),
    );
  };
  const nativeRecords = (value: unknown): Record<string, unknown>[] => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const root = value as Record<string, unknown>;
    const inheritedOwner = Object.fromEntries(
      ownerKeys
        .filter((key) => Object.hasOwn(root, key))
        .map((key) => [key, root[key]]),
    );
    const rootSessions = new Set(
      sessionOwnerKeys.flatMap((key) =>
        typeof root[key] === "string" ? [String(root[key])] : [],
      ),
    );
    const rootWorkspaces = new Set(
      workspaceOwnerKeys.flatMap((key) =>
        typeof root[key] === "string" ? [resolve(String(root[key]))] : [],
      ),
    );
    const records: Record<string, unknown>[] = [];
    const visit = (
      candidate: unknown,
      depth: number,
    ): void => {
      if (
        depth > 5 ||
        !candidate ||
        typeof candidate !== "object" ||
        Array.isArray(candidate)
      )
        return;
      const record = candidate as Record<string, unknown>;
      if (depth > 0) {
        for (const key of sessionOwnerKeys) {
          if (!Object.hasOwn(record, key)) continue;
          const nested = record[key];
          if (
            typeof nested !== "string" ||
            (rootSessions.size > 0 && !rootSessions.has(nested))
          )
            return;
        }
        for (const key of workspaceOwnerKeys) {
          if (!Object.hasOwn(record, key)) continue;
          const nested = record[key];
          if (
            typeof nested !== "string" ||
            (rootWorkspaces.size > 0 && !rootWorkspaces.has(resolve(nested)))
          )
            return;
        }
      }
      const scoped =
        depth === 0
          ? record
          : {
              ...Object.fromEntries(
                Object.entries(record).filter(
                  ([key]) => !ownerKeys.includes(key as (typeof ownerKeys)[number]),
                ),
              ),
              ...inheritedOwner,
            };
      if (nativeRunIds(scoped).length > 0) records.push(scoped);
      for (const key of aggregateKeys) {
        const children = record[key];
        if (!Array.isArray(children)) continue;
        for (const child of children) visit(child, depth + 1);
      }
    };
    visit(root, 0);
    return records;
  };
  const sessionIdentities = (ctx: ExtensionContext): Set<string> => {
    const identities = new Set([sessionId(ctx)]);
    const manager = ctx.sessionManager as {
      getSessionId?: () => string | null;
    };
    try {
      const id = manager.getSessionId?.();
      if (id) identities.add(id);
    } catch {
      // An unreadable secondary identity cannot authenticate an event.
    }
    return identities;
  };
  const nativeDiscriminatorCandidates = (
    value: unknown,
  ): Array<Set<PersistentDashboardRuntime>> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const record = value as Record<string, unknown>;
    const candidates: Array<Set<PersistentDashboardRuntime>> = [];
    for (const key of sessionOwnerKeys) {
      if (!Object.hasOwn(record, key)) continue;
      const candidate = record[key];
      if (typeof candidate !== "string" || !candidate.trim()) {
        candidates.push(new Set());
        continue;
      }
      const matches = [...dashboards.values()].filter((dashboard) => {
        const ctx = dashboard.context();
        return ctx ? sessionIdentities(ctx).has(candidate) : false;
      });
      candidates.push(new Set(matches));
    }
    for (const key of workspaceOwnerKeys) {
      if (!Object.hasOwn(record, key)) continue;
      const candidate = record[key];
      if (typeof candidate !== "string" || !candidate.trim()) {
        candidates.push(new Set());
        continue;
      }
      const matches = [...dashboards.values()].filter((dashboard) => {
        const ctx = dashboard.context();
        return ctx
          ? resolve(workspaceFor(ctx)) === resolve(candidate)
          : false;
      });
      candidates.push(new Set(matches));
    }
    return candidates;
  };
  const routeNativeRecord = (
    kind: "started" | "complete" | "control",
    value: Record<string, unknown>,
  ): Promise<void> | void => {
    const discriminatorSets = nativeDiscriminatorCandidates(value);
    const live = [...dashboards.entries()].flatMap(([key, dashboard]) => {
      const ctx = dashboard.context();
      return ctx
        ? [{ key, dashboard, ctx, generation: dashboard.routingGeneration() }]
        : [];
    });
    const isCurrentCandidate = (candidate: (typeof live)[number]): boolean => {
      let currentKey: string | undefined;
      try {
        currentKey = scopeKey(candidate.ctx);
      } catch {
        return false;
      }
      return (
        currentKey === candidate.key &&
        dashboards.get(candidate.key) === candidate.dashboard &&
        candidate.dashboard.isCurrentRoute(
          candidate.ctx,
          candidate.generation,
        )
      );
    };
    const runIds = nativeRunIds(value);
    if (runIds.length === 0) return;
    return (async () => {
      const owners: typeof live = [];
      for (const candidate of live) {
        const { dashboard, ctx } = candidate;
        try {
          const checklist = await readChecklist(
            workspaceFor(ctx),
            sessionId(ctx),
          );
          if (
            checklist.lanes.some(
              (lane) =>
                typeof lane.nativeRunId === "string" &&
                runIds.includes(lane.nativeRunId),
            ) && isCurrentCandidate(candidate)
          )
            owners.push(candidate);
        } catch {
          // Missing or corrupt durable state cannot claim a native event.
        }
      }
      const eligible = owners.filter(
        (owner) =>
          isCurrentCandidate(owner) &&
          discriminatorSets.every((set) => set.has(owner.dashboard)),
      );
      // Duplicate run IDs without a discriminator that selects exactly one
      // durable owner are ambiguous. Failing closed prevents cross-attributing
      // agent activity to whichever dashboard happened to start most recently.
      const target = eligible.length === 1 ? eligible[0] : undefined;
      if (target && isCurrentCandidate(target))
        target.dashboard.updateNative(kind, value);
    })();
  };
  const routeNative = (
    kind: "started" | "complete" | "control",
    value: unknown,
  ): Promise<void> | void => {
    const records = nativeRecords(value);
    if (records.length === 0) return;
    return Promise.all(
      records.map((record) => routeNativeRecord(kind, record)),
    ).then(() => undefined);
  };

  // Native event subscriptions belong to the extension lifetime. Session
  // shutdown removes only that session's runtime and never detaches listeners
  // still needed by another live session.
  pi.events?.on(DEVELOPER_STATE_CHANGED_EVENT, (value) => {
    if (!value || typeof value !== "object") return;
    const event = value as { sessionId?: unknown; workspace?: unknown };
    if (
      typeof event.sessionId !== "string" ||
      typeof event.workspace !== "string"
    )
      return;
    for (const dashboard of dashboards.values()) {
      const ctx = dashboard.context();
      if (
        ctx &&
        event.sessionId === sessionId(ctx) &&
        resolve(event.workspace) === resolve(workspaceFor(ctx))
      )
        void dashboard.refresh(ctx);
    }
  });
  pi.events?.on("subagent:async-started", (value) =>
    routeNative("started", value),
  );
  pi.events?.on("subagent:async-complete", (value) =>
    routeNative("complete", value),
  );
  pi.events?.on("subagent:foreground-complete", (value) =>
    routeNative("complete", value),
  );
  pi.events?.on("subagent:control-event", (value) =>
    routeNative("control", value),
  );

  const refreshUi = async (
    ctx: ExtensionContext,
    mutationAllowed: () => boolean = () => true,
  ): Promise<DeveloperBoardView> => {
    if (!mutationAllowed())
      throw new Error("The Developer Board session has already shut down.");
    const dashboard = dashboardFor(ctx);
    const loaded =
      dashboard.context() === ctx
        ? await dashboard.refresh(ctx)
        : await loadCurrentDashboard(ctx);
    if (!mutationAllowed())
      throw new Error("The Developer Board session has already shut down.");
    if (!loaded)
      throw new Error("The Developer Board refresh was retired before completion.");
    return applyCompactUi(ctx, loaded.board);
  };

  pi.registerCommand("developer-board", {
    description:
      "Open the responsive in-terminal Developer Board or show text/RPC status",
    handler: async (args, ctx) => {
      const lease = leaseFor(ctx);
      if (!lease.current()) return;
      const dashboard = dashboardFor(ctx);
      const action = args.trim() || "open";
      if (
        ![
          "open",
          "status",
          "list",
          "show",
          "hide",
          "toggle",
          "focus",
          "refresh",
        ].includes(action)
      ) {
        ctx.ui.notify(
          "Usage: /developer-board open|status|list|show|hide|toggle|focus|refresh",
          "warning",
        );
        return;
      }
      if (action === "open") {
        const initialView = await refreshUi(ctx, lease.current);
        if (!lease.current()) return;
        await openBoard(
          pi,
          ctx,
          async () => {
            if (!lease.current()) return undefined;
            return refreshUi(ctx, lease.current);
          },
          lease.deliveryAllowed,
          lease.current,
          initialView,
        );
      } else if (
        ["show", "hide", "toggle", "focus", "refresh"].includes(action)
      ) {
        if (ctx.mode === "tui") {
          if (action === "show") dashboard.show(ctx);
          else if (action === "hide") dashboard.hide();
          else if (action === "toggle") dashboard.toggle(ctx);
          else if (action === "focus") dashboard.focus(ctx);
          await refreshUi(ctx, lease.current);
          if (!lease.current()) return;
          ctx.ui.notify(`Persistent dashboard ${action}.`, "info");
        } else {
          const view = await refreshUi(ctx, lease.current);
          if (!lease.current()) return;
          presentBoardText(pi, ctx, view.summary, lease.deliveryAllowed);
        }
      } else {
        const view = await refreshUi(ctx, lease.current);
        if (!lease.current()) return;
        presentBoardText(
          pi,
          ctx,
          action === "status"
            ? view.summary
            : renderDeveloperBoardLines(view, 100).join("\n"),
          lease.deliveryAllowed,
        );
      }
    },
  });

  pi.registerCommand("developer-queue", {
    description:
      "Queue a durable message: prompt|steer|follow-up|task|idea|control <summary>",
    handler: async (args, ctx) => {
      const lease = leaseFor(ctx);
      if (!lease.current()) return;
      const match = args
        .trim()
        .match(/^(prompt|steer|follow-up|task|idea)\s+(.+)$/s);
      if (!match) {
        ctx.ui.notify(
          "Usage: /developer-queue prompt|steer|follow-up|task|idea <summary>. Use /developer-board for confirmed control intent.",
          "warning",
        );
        return;
      }
      const mode = match[1] as QueueMode;
      await enqueueTaskItem(workspaceFor(ctx), sessionId(ctx), {
        requestId: `command-${Date.now().toString(36)}-${randomUUID()}`,
        mode,
        payload: { summary: match[2] },
      }, { mutationAllowed: lease.current });
      if (!lease.current()) return;
      await refreshUi(ctx, lease.current);
      if (!lease.current()) return;
      ctx.ui.notify(`Queued “${QUEUE_MODE_LABELS[mode]}” message.`, "info");
    },
  });

  pi.registerTool({
    name: "developer_board",
    label: "Developer Board",
    description:
      "Inspect or update the durable six-mode task/message ledger. It projects ready intent and never replaces native pi-subagents execution/control.",
    promptSnippet:
      "Use the Developer Board for durable agent-visible work without requiring an active goal",
    promptGuidelines: [
      "Use developer_board with stable request IDs; repeated identical enqueue calls are idempotent.",
      "Treat developer_board attempted as a local dispatch receipt only; delivery-uncertain requires explicit reconciliation before retry.",
      "Use developer_board with native subagent tools and /subagents-fleet for launches, transcripts, steering, stop, and resume.",
    ],
    parameters: DeveloperBoardInputSchema,
    async execute(_id, input: DeveloperBoardInput, _signal, _onUpdate, ctx) {
      const lease = leaseFor(ctx);
      if (!lease.current())
        throw new Error("The Developer Board session has already shut down.");
      if (input.action === "enqueue") {
        if (!input.requestId || !input.mode || !input.summary)
          throw new Error("enqueue requires requestId, mode, and summary.");
        let confirmed = false;
        if (input.mode === "control") {
          if (!input.target)
            throw new Error("control enqueue requires an explicit target.");
          if (!ctx.hasUI)
            throw new Error(
              "control enqueue requires interactive/RPC user confirmation.",
            );
          confirmed = await ctx.ui.confirm(
            "Confirm pause or stop",
            `Apply control intent to ${input.target}? This is not additive work.`,
          );
          if (!lease.current())
            throw new Error("The Developer Board session has already shut down.");
          if (!confirmed) throw new Error("Control intent was not confirmed.");
        }
        await enqueueTaskItem(workspaceFor(ctx), sessionId(ctx), {
          requestId: input.requestId,
          mode: input.mode,
          payload: {
            summary: input.summary,
            target: input.target,
            confirmed,
            ...(confirmed
              ? { provenance: `ui-confirmation:${Date.now()}` }
              : {}),
          },
          dependsOn: input.dependsOn,
        }, { mutationAllowed: lease.current });
        if (!lease.current())
          throw new Error("The Developer Board session has already shut down.");
      } else if (input.action === "attempt") {
        if (!input.itemId) throw new Error("attempt requires itemId.");
        const ledger = await readTaskLedger(workspaceFor(ctx), sessionId(ctx));
        if (!lease.current())
          throw new Error("The Developer Board session has already shut down.");
        const queued = ledger.items.find((item) => item.id === input.itemId);
        if (!queued)
          throw new Error(`Unknown task-manager item: ${input.itemId}.`);
        if (!["prompt", "steer", "follow-up"].includes(queued.mode))
          throw new Error(
            "Only prompt, steer, and follow-up messages can use local dispatch attempts; tasks, ideas, and control remain parent/native intent.",
          );
        await dispatchTaskItem(
          workspaceFor(ctx),
          sessionId(ctx),
          queued.id,
          async (item) => {
            if (!lease.current())
              return "deferred";
            if (!lease.deliveryAllowed())
              return "deferred";
            if (item.mode === "follow-up")
              pi.sendUserMessage(item.payload.summary, {
                deliverAs: "followUp",
              });
            else if (item.mode === "steer" || !ctx.isIdle())
              pi.sendUserMessage(item.payload.summary, { deliverAs: "steer" });
            else pi.sendUserMessage(item.payload.summary);
          },
          { mutationAllowed: lease.current },
        );
      } else if (input.action === "reconcile") {
        if (!input.itemId || !input.reconciliation || !input.reason)
          throw new Error(
            "reconcile requires itemId, reconciliation, and reason.",
          );
        let confirmed = false;
        if (input.reconciliation === "retry") {
          if (!ctx.hasUI)
            throw new Error(
              "Delivery retry requires interactive/RPC confirmation because it may duplicate the message.",
            );
          confirmed = await ctx.ui.confirm(
            "Retry uncertain delivery?",
            "Delivery may already have happened. Sending again can duplicate the message.",
          );
          if (!lease.current())
            throw new Error("The Developer Board session has already shut down.");
          if (!confirmed) throw new Error("Delivery retry was not confirmed.");
        }
        await reconcileTaskItem(
          workspaceFor(ctx),
          sessionId(ctx),
          input.itemId,
          input.reconciliation,
          input.reason,
          { confirmed, mutationAllowed: lease.current },
        );
        if (!lease.current())
          throw new Error("The Developer Board session has already shut down.");
      }
      if (!lease.current())
        throw new Error("The Developer Board session has already shut down.");
      const view = await refreshUi(ctx, lease.current);
      if (!lease.current())
        throw new Error("The Developer Board session has already shut down.");
      const text =
        input.action === "status"
          ? view.summary
          : renderDeveloperBoardLines(view, 100).join("\n");
      return {
        content: [{ type: "text", text }],
        details: {
          summary: view.summary,
          progress: view.progress,
          attention: view.attention,
          ready: view.ready,
          items: view.items,
          item:
            input.requestId === undefined
              ? undefined
              : view.items.find((item) => item.id === input.requestId),
        },
      };
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    const lease = leaseFor(ctx, true);
    // One passive, responsive projection is the only persistent dashboard.
    // It performs no polling and never owns execution or completion state.
    const dashboard = dashboardFor(ctx);
    dashboard.start(ctx);
    try {
      await recoverTaskLedger(workspaceFor(ctx), sessionId(ctx), {
        mutationAllowed: lease.current,
      });
      if (!lease.current()) return;
      await refreshUi(ctx, lease.current);
    } catch {
      if (!lease.current()) return;
      dashboard.block();
      ctx.ui.setStatus("developer-board", "Developer: state blocked");
      ctx.ui.setWidget("developer-board", [
        "Developer Board · saved state needs recovery",
        "Recovery is required before task state can be changed.",
      ]);
    }
  });
  pi.on("agent_settled", async (_event, ctx) => {
    let lease: ReturnType<typeof leaseFor>;
    try {
      lease = leaseFor(ctx);
      if (!lease.current()) return;
      await refreshUi(ctx, lease.current);
      if (!lease.current()) return;
    } catch {
      // Session shutdown or corrupt state is already surfaced on startup/tool use.
    }
  });
  pi.on("session_shutdown", (_event, ctx) => {
    retireLiveSessionCapability(ctx);
    liveLeases.delete(liveSessionIdentity(ctx));
    const prefix = liveScopePrefix(ctx);
    for (const [key, dashboard] of [...dashboards.entries()]) {
      if (!key.startsWith(prefix)) continue;
      dashboard.shutdown();
      dashboards.delete(key);
    }
  });
}
