import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { basename } from "node:path";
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
  sessionIdentity,
} from "../shared/continuation.ts";
import {
  readGoalChecklist,
  readGoalSnapshot,
  type GoalChecklist,
} from "../goal/state.ts";
import {
  orchestrationActivities,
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
  maxReviewRounds?: number;
  doubleCheckStarted?: boolean;
  checklist: GoalChecklist;
};

export type TrackerState = "available" | "no-goal" | "unavailable" | "blocked";

export type TrackerStatusView = {
  state: TrackerState;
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
      agent: string;
      state: string;
      attempt: number;
      retryCap: number;
      branch?: string;
      worktree?: string;
      model?: string;
    }>;
  };
  quality: {
    reviewRound: number;
    maxReviewRounds: number;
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
  agent: string;
  state: string;
  percent: number;
  progressLabel: string;
  attempt: number;
  retryCap: number;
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
      maxReviewRounds: 3,
      doubleCheckStarted: false,
    },
  };
  if (options.ledgerBlocked) return { state: "blocked", refreshedAt, ...empty };
  if (options.unavailable)
    return { state: "unavailable", refreshedAt, ...empty };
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
  return {
    state: "available",
    phase: goal.phase,
    status: goal.status,
    goalRevision: goal.goalRevision,
    sourceRevision: goal.sourceRevision,
    proof: { proven, total: required.length, open: required.length - proven },
    lanes: {
      active: laneCount(["running"]),
      attention: laneCount(["attention", "failed"]),
      retryPlanned: laneCount(["retry-planned"]),
      acceptedTerminal: laneCount(["accepted", "terminal"]),
      items: goal.checklist.lanes.map((lane) => ({
        taskId: lane.taskId,
        agent: lane.agent,
        state: lane.state,
        attempt: lane.attempt,
        retryCap: lane.retryCap,
        ...(lane.branch ? { branch: lane.branch } : {}),
        ...(lane.worktree ? { worktree: lane.worktree } : {}),
        ...(lane.model ? { model: lane.model } : {}),
      })),
    },
    quality: {
      reviewRound: goal.reviewRound ?? 0,
      maxReviewRounds: goal.maxReviewRounds ?? 3,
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

export function agentLifecycleProgress(state: string): {
  percent: number;
  label: string;
} {
  switch (state) {
    case "accepted":
    case "terminal":
      return { percent: 100, label: "handoff accepted" };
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

export function projectAgentProgress(
  tracker: TrackerStatusView,
): AgentProgressView[] {
  return tracker.lanes.items.map((lane) => {
    const progress = agentLifecycleProgress(lane.state);
    return {
      ...lane,
      percent: progress.percent,
      progressLabel: progress.label,
    };
  });
}

export function readProjectStatus(workspace: string): ProjectStatusView {
  const run = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: workspace,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
      maxBuffer: 2 * 1024 * 1024,
    }).trim();
  try {
    const root = run("rev-parse", "--show-toplevel");
    const branch = run("branch", "--show-current") || "detached";
    const worktrees = run("worktree", "list", "--porcelain")
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree ")).length;
    const dirtyOutput = run("status", "--porcelain", "--untracked-files=normal");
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
  const total = goalRequired?.length ?? ledgerRequired.length;
  const proven = goalRequired
    ? goalRequired.filter(
        (item) =>
          item.status === "PROVEN" &&
          item.evidenceRevision === goal?.sourceRevision,
      ).length
    : ledgerRequired.filter((item) => item.status === "handled").length;
  const percent = total > 0 ? Math.floor((proven / total) * 100) : undefined;
  const summary =
    percent === undefined
      ? "Planning work; progress starts when required work is listed."
      : `${proven} of ${total} required tasks proven (${percent}%). ${
          goal
            ? `Goal phase: ${goal.phase}; ${goal.status === "achieved" ? "canonical goal achieved." : "validation, review, and final check may remain."}`
            : proven === total
              ? "All listed tasks are proven; validation, review, and final check may remain."
              : "Completion requires current validation, review, and final check."
        }`;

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
      id: item.id,
      title: item.payload.summary,
      mode: item.mode,
      modeLabel: friendlyModeLabel(item.mode),
      status: item.status,
      group,
      blocker,
      detail: `${item.status} · ${friendlyModeLabel(item.mode)}${
        item.attempts
          ? ` · ${item.attempts} attempt${item.attempts === 1 ? "" : "s"}`
          : ""
      }${blocker ? ` · ${blocker}` : ""}`,
      updatedAt: item.updatedAt,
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
      : lane && ["attention", "failed"].includes(lane.state)
        ? "Needs attention"
        : lane && ["running", "retry-planned"].includes(lane.state)
          ? "In progress"
          : "Ready now";
    const blocker = lane?.failureClass
      ? `Lane ${lane.state}: ${lane.failureClass}`
      : undefined;
    return {
      id: `goal:${task.id}`,
      title: task.text,
      mode: "task",
      modeLabel: "Tracked goal work",
      status: currentProof ? "PROVEN" : task.status,
      group,
      blocker,
      detail: `${task.status} · ${lane ? `${lane.agent} · ${lane.state} · attempt ${lane.attempt}/${lane.retryCap}` : "unassigned"}${blocker ? ` · ${blocker}` : ""}`,
      updatedAt: now,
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

export function renderDeveloperBoardLines(
  view: DeveloperBoardView,
  width: number,
  selected = 0,
  wide = false,
): string[] {
  const lines = [
    fit("Pi Developer Packages · Developer Board", width),
    fit(view.summary, width),
    fit(
      `${view.attention} needs attention · ${view.ready} ready now · ${view.items.length} tracked`,
      width,
    ),
  ];
  let lastGroup: BoardGroup | undefined;
  for (const [index, item] of view.items.entries()) {
    if (item.group !== lastGroup) {
      lines.push(fit(`— ${item.group} —`, width));
      lastGroup = item.group;
    }
    const prefix = index === selected ? ">" : " ";
    if (wide && width >= 80) {
      const leftWidth = Math.max(24, Math.floor(width * 0.46));
      const left = fit(
        `${prefix} ${item.title} [${item.modeLabel}]`,
        leftWidth,
      ).padEnd(leftWidth, " ");
      lines.push(fit(`${left} │ ${item.detail}`, width));
    } else {
      lines.push(fit(`${prefix} ${item.title} · ${item.modeLabel}`, width));
      if (index === selected && item.blocker)
        lines.push(fit(`  ${item.blocker}`, width));
    }
  }
  if (view.items.length === 0)
    lines.push(
      fit(
        "No tracked work yet. Create a goal, track a task, or save an idea.",
        width,
      ),
    );
  lines.push(
    fit(
      "↑↓/jk move · enter details · n new · o native fleet · r refresh · esc close",
      width,
    ),
  );
  return lines;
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
  const label = title ? ` ${fit(title, Math.max(1, innerWidth - 2))} ` : "";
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
  if (width <= 2) return fit(content, width);
  const innerWidth = Math.max(1, width - 4);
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
  if (width <= 2) return fit(content, width);
  const innerWidth = Math.max(1, width - 4);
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
  const line = `${glyph} ${activity.summary}`;
  if (activity.tone === "success") return palette.success(line);
  if (activity.tone === "warning") return palette.warning(line);
  if (activity.tone === "error") return palette.error(line);
  return palette.text(line);
}

/** Render one event-driven, full-height mission-control projection. */
export function renderDashboardLines(
  view: DashboardView,
  width: number,
  height: number,
  _selected = 0,
  palette: DashboardPalette = plainDashboardPalette,
): string[] {
  const safeWidth = Math.max(4, width);
  const safeHeight = Math.max(10, height);
  const tracker = view.tracker;
  const project = view.project;
  const agents = view.agents ?? projectAgentProgress(tracker);
  const activity = [...(view.activity ?? [])].reverse();
  const pulse = ["◆", "◇", "✦", "◇"][Math.abs(view.frame ?? 0) % 4];
  const taskPercent =
    view.board.progress.percent ??
    (tracker.proof.total > 0
      ? Math.floor((tracker.proof.proven / tracker.proof.total) * 100)
      : 0);
  const topRows = [
    palette.accent(
      `${pulse} ${project?.name ?? "Pi workspace"} · ${project?.available === false ? "NO REPOSITORY" : "MISSION ACTIVE"}`,
    ),
    project?.available
      ? palette.text(
          `⎇ ${project.branch} · ${project.worktrees} worktree${project.worktrees === 1 ? "" : "s"} · ${project.dirty} dirty`,
        )
      : palette.warning("⎇ repository unavailable"),
    palette.success(
      `Tasks ${progressBar(taskPercent)} ${taskPercent}% · ${tracker.proof.proven}/${tracker.proof.total} MUST`,
    ),
    tracker.state === "available"
      ? palette.text(
          `Goal ${tracker.status} › ${tracker.phase} · g${tracker.goalRevision ?? "?"}/s${tracker.sourceRevision ?? "?"}`,
        )
      : palette.muted("Goal idle · /develop <task>"),
    palette.text(
      `Board ${view.board.items.length} tracked · ${view.board.ready} ready · ${view.board.attention} attention`,
    ),
    ...view.board.items.slice(0, 3).map((item) => {
      const glyph = item.group === "Completed" ? "✓" : item.group === "Needs attention" ? "!" : "○";
      const value = `${glyph} ${item.title} · ${item.status}`;
      return item.group === "Completed"
        ? palette.success(value)
        : item.group === "Needs attention"
          ? palette.warning(value)
          : palette.text(value);
    }),
    palette.text(
      `Tracked queue ${view.queuedMessages?.steering ?? 0} steer · ${view.queuedMessages?.followUp ?? 0} follow-up · ⌃⇧↵ send`,
    ),
    tracker.state === "available"
      ? palette.text(
          `Quality ${tracker.quality.reviewRound}/${tracker.quality.maxReviewRounds} · final-check ${tracker.quality.doubleCheckStarted ? "running" : "pending"}`,
        )
      : palette.muted("Quality inactive"),
    ...tracker.lanes.items.map((lane) =>
      palette.muted(
        `↳ ${lane.agent || "unassigned"} owns ${lane.taskId}${lane.branch ? ` @ ${lane.branch}` : ""}`,
      ),
    ),
  ];

  const topHeight = Math.max(
    7,
    Math.min(safeHeight - 6, Math.floor(safeHeight * 0.48)),
  );
  const topBodySize = Math.max(1, topHeight - 2);
  const topBody = topRows.slice(0, topBodySize);
  while (topBody.length < topBodySize) topBody.push("");

  const notificationCount = activity.filter((item) =>
    ["warning", "error"].includes(item.tone),
  ).length;
  const bottomRows: string[] = [
    palette.accent(
      `${agents.length} subagent${agents.length === 1 ? "" : "s"} · ${tracker.lanes.active} live · ${notificationCount} notification${notificationCount === 1 ? "" : "s"}`,
    ),
    ...agents.map((agent) => {
      const value = `${agent.agent || "unassigned"} ${progressBar(agent.percent, 6)} ${agent.percent}% · ${agent.progressLabel}`;
      return agent.state === "failed"
        ? palette.error(value)
        : agent.state === "attention" || agent.state === "retry-planned"
          ? palette.warning(value)
          : agent.percent === 100
            ? palette.success(value)
            : palette.text(value);
    }),
    palette.muted("orchestrator ↔ subagent feed"),
    ...activity.map((item) => activityTone(item, palette)),
  ];
  if (activity.length === 0)
    bottomRows.push(
      palette.muted(
        agents.length
          ? "Awaiting native handoff or supervisor message…"
          : "No subagent communication yet.",
      ),
    );

  const bottomBodySize = Math.max(1, safeHeight - topHeight - 2);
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
      index === 0 || index === agents.length + 1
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
  const printable =
    decodeKittyPrintable(data) ?? (data.length === 1 ? data : undefined);
  return printable && printable >= " " && printable <= "~"
    ? printable
    : undefined;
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
  private readonly done: (value: "close" | "new" | "fleet" | "refresh") => void;

  constructor(
    view: DeveloperBoardView,
    done: (value: "close" | "new" | "fleet" | "refresh") => void,
  ) {
    this.view = view;
    this.done = done;
  }

  render(width: number): string[] {
    const visible = filterBoardItems(this.view, this.filter);
    if (this.selected >= visible.items.length)
      this.selected = Math.max(0, visible.items.length - 1);
    const lines = renderDeveloperBoardLines(
      visible,
      width,
      this.selected,
      boardLayout(width) === "right-side",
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
          `Details: ${item.id} · ${item.detail} · updated ${item.updatedAt}`,
          width,
        ),
      );
    }
    return lines;
  }

  handleInput(data: string): void {
    if (this.filtering) {
      if (matchesKey(data, Key.escape)) {
        this.filtering = false;
        this.filter = "";
      } else if (matchesKey(data, Key.enter)) this.filtering = false;
      else if (matchesKey(data, Key.backspace))
        this.filter = this.filter.slice(0, -1);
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
    projectTrackerStatus(undefined, { refreshedAt: generatedAt }),
    { refreshing: true },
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

function nativeTextValues(
  value: unknown,
  keys: ReadonlySet<string>,
  depth = 0,
): string[] {
  if (depth > 5 || value === null || value === undefined) return [];
  if (Array.isArray(value))
    return value.flatMap((item) => nativeTextValues(item, keys, depth + 1));
  if (typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  const values: string[] = [];
  for (const [key, candidate] of Object.entries(record)) {
    if (keys.has(key) && typeof candidate === "string") values.push(candidate);
    else if (keys.has(key) && Array.isArray(candidate))
      values.push(
        ...candidate.filter((item): item is string => typeof item === "string"),
      );
    else values.push(...nativeTextValues(candidate, keys, depth + 1));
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
    const values = nativeTextValues(value, new Set([key]));
    if (values[0]) return values[0];
  }
  return "native lifecycle update";
}

/** One session-owned, non-capturing overlay. It owns no canonical state. */
class PersistentDashboardRuntime {
  private generation = 0;
  private currentSession = "";
  private ctx: ExtensionContext | undefined;
  private handle: OverlayHandle | undefined;
  private starting = false;
  private hidden = false;
  private view = emptyDashboardView();
  private lastGood: DashboardView | undefined;
  private refreshInFlight: Promise<void> | undefined;
  private refreshQueued = false;
  private frame = 0;
  private readonly transientAgents = new Map<string, AgentProgressView>();
  private transientActivity: OrchestrationActivity[] = [];
  private requestRender: (() => void) | undefined;

  start(ctx: ExtensionContext): void {
    if (ctx.mode !== "tui") return;
    const nextSession = sessionId(ctx);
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
    this.handle?.focus();
  }

  unfocus(): void {
    this.handle?.unfocus({ target: null });
  }

  private withTransient(view: DashboardView): DashboardView {
    const agents = new Map<string, AgentProgressView>();
    for (const agent of view.agents ?? [])
      agents.set(`${agent.agent}\u0000${agent.taskId}`, agent);
    for (const agent of this.transientAgents.values())
      agents.set(`${agent.agent}\u0000${agent.taskId}`, agent);
    const activity = [...(view.activity ?? []), ...this.transientActivity]
      .filter((item, index, all) => {
        const key = item.runId
          ? `${item.runId}\u0000${item.tone}\u0000${item.kind}`
          : item.id;
        return (
          all.findIndex((candidate) => {
            const candidateKey = candidate.runId
              ? `${candidate.runId}\u0000${candidate.tone}\u0000${candidate.kind}`
              : candidate.id;
            return candidateKey === key;
          }) === index
        );
      })
      .sort((left, right) => left.timestamp - right.timestamp)
      .slice(-12);
    return { ...view, agents: [...agents.values()].slice(-12), activity };
  }

  updateNative(
    kind: "started" | "complete" | "control",
    value: unknown,
  ): void {
    const runIds = nativeTextValues(value, new Set(["runId", "runIds", "id"]));
    const agents = nativeTextValues(value, new Set(["agent", "agents"]));
    const tasks = nativeTextValues(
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
    const progress = agentLifecycleProgress(state);
    const identities = runIds.length ? runIds : [`native-${randomUUID()}`];
    for (const [index, runId] of identities.entries()) {
      const previous = this.transientAgents.get(runId);
      this.transientAgents.set(runId, {
        taskId: tasks[index] ?? tasks[0] ?? previous?.taskId ?? runId,
        agent: agents[index] ?? agents[0] ?? previous?.agent ?? "subagent",
        state,
        percent: progress.percent,
        progressLabel: progress.label,
        attempt: 1,
        retryCap: 1,
      });
    }
    while (this.transientAgents.size > 12)
      this.transientAgents.delete(this.transientAgents.keys().next().value ?? "");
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
    this.transientActivity = [
      ...this.transientActivity,
      {
        version: 1,
        id: `native:${kind}:${runIds[0] ?? randomUUID()}:${Date.now()}`,
        timestamp: Date.now(),
        kind: attention || failed ? "notification" : kind === "complete" ? "handoff" : "agent",
        tone: failed ? "error" : attention ? "warning" : kind === "complete" ? "success" : "info",
        summary: safeActivityText(summary),
        ...(agents[0] ? { agent: agents[0] } : {}),
        ...(tasks[0] ? { taskId: tasks[0] } : {}),
        ...(runIds[0] ? { runId: runIds[0] } : {}),
      },
    ].slice(-12);
    this.frame = (this.frame + 1) % 4;
    this.view = this.withTransient({ ...this.view, frame: this.frame });
    if (this.lastGood)
      this.lastGood = this.withTransient({ ...this.lastGood, frame: this.frame });
    this.requestRender?.();
  }

  refresh(ctx = this.ctx): Promise<void> {
    if (!ctx || ctx !== this.ctx) return Promise.resolve();
    if (this.refreshInFlight) {
      this.refreshQueued = true;
      return this.refreshInFlight;
    }
    const generation = this.generation;
    this.frame = (this.frame + 1) % 4;
    this.view = this.lastGood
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
    this.requestRender?.();
    const work = (async () => {
      try {
        const loaded = await loadDashboard(ctx);
        if (generation !== this.generation || ctx !== this.ctx) return;
        const next = this.withTransient({
          ...loaded,
          frame: this.frame,
        });
        this.view = next;
        this.lastGood = next;
        this.requestRender?.();
      } catch {
        if (generation !== this.generation || ctx !== this.ctx) return;
        this.view = this.lastGood
          ? { ...this.lastGood, refreshing: false, lastGood: true }
          : emptyDashboardView();
        this.requestRender?.();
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
    this.starting = false;
    this.ctx = undefined;
    this.currentSession = "";
    this.requestRender = undefined;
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

async function loadDashboard(ctx: ExtensionContext): Promise<DashboardView> {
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
        maxReviewRounds: Number(snapshot.fields.max_review_rounds ?? "3"),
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
  const activity = [
    ...orchestrationActivities(ctx.sessionManager.getEntries(), 12),
    ...attentionActivity,
  ]
    .sort((left, right) => left.timestamp - right.timestamp)
    .slice(-12);
  const unresolvedQueue = ledger.items.filter(
    (item) =>
      !["acknowledged", "handled", "cancelled"].includes(item.status),
  );
  return buildDashboardView(board, tracker, {
    project: readProjectStatus(workspace),
    agents: projectAgentProgress(tracker),
    activity,
    queuedMessages: {
      steering: unresolvedQueue.filter((item) => item.mode === "steer").length,
      followUp: unresolvedQueue.filter((item) => item.mode === "follow-up").length,
    },
  });
}

async function loadView(ctx: ExtensionContext): Promise<DeveloperBoardView> {
  return (await loadDashboard(ctx)).board;
}

async function refreshCompactUi(
  ctx: ExtensionContext,
): Promise<DeveloperBoardView> {
  const view = await loadView(ctx);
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

async function createMessageInteractively(
  ctx: ExtensionContext,
): Promise<void> {
  if (!ctx.hasUI) return;
  const label = await ctx.ui.select(
    "Queue mode",
    Object.entries(QUEUE_MODE_LABELS).map(
      ([mode, display]) => `${display} (${mode})`,
    ),
  );
  if (!label) return;
  const mode = Object.entries(QUEUE_MODE_LABELS).find(([, display]) =>
    label.startsWith(display),
  )?.[0] as QueueMode | undefined;
  if (!mode) return;
  const summary = await ctx.ui.input("Message summary", "Describe the work");
  if (!summary?.trim()) return;
  let target: string | undefined;
  let confirmed = false;
  if (mode === "control") {
    target = await ctx.ui.input("Control target", "goal:current or task ID");
    if (!target) return;
    confirmed = await ctx.ui.confirm(
      "Confirm pause or stop",
      `Apply control intent to ${target}? This is not additive work.`,
    );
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
  });
  ctx.ui.notify(`Queued “${QUEUE_MODE_LABELS[mode]}” message.`, "info");
}

function presentBoardText(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  text: string,
): void {
  if (ctx.mode === "print") {
    process.stdout.write(`${text}\n`);
  } else if (ctx.mode === "json") {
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
  afterMutation: () => Promise<void> = async () => {},
): Promise<void> {
  let view = await refreshCompactUi(ctx);
  const terminalWidth = process.stdout.columns ?? 80;
  const layout = boardLayout(terminalWidth);
  if (ctx.mode !== "tui" || layout === "text") {
    const textWidth = ctx.mode === "tui" ? Math.max(1, terminalWidth) : 100;
    presentBoardText(
      pi,
      ctx,
      renderDeveloperBoardLines(view, textWidth).join("\n"),
    );
    return;
  }
  let currentTerminalWidth = () => terminalWidth;
  for (;;) {
    const action = await ctx.ui.custom<"close" | "new" | "fleet" | "refresh">(
      (tui, _theme, _keybindings, done) => {
        currentTerminalWidth = () => tui.terminal.columns;
        const component = new DeveloperBoardComponent(view, done);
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
    if (!action || action === "close") return;
    if (action === "fleet") {
      ctx.ui.setEditorText("/subagents-fleet");
      return;
    }
    if (action === "new") {
      await createMessageInteractively(ctx);
      await afterMutation();
    }
    view = await refreshCompactUi(ctx);
  }
}

export default function developerBoardExtension(pi: ExtensionAPI): void {
  const dashboard = new PersistentDashboardRuntime();
  const unsubscribeStateChanged =
    pi.events?.on(DEVELOPER_STATE_CHANGED_EVENT, () => dashboard.refresh()) ??
    (() => {});
  const unsubscribeNative = [
    pi.events?.on("subagent:async-started", (value) =>
      dashboard.updateNative("started", value),
    ),
    pi.events?.on("subagent:async-complete", (value) =>
      dashboard.updateNative("complete", value),
    ),
    pi.events?.on("subagent:foreground-complete", (value) =>
      dashboard.updateNative("complete", value),
    ),
    pi.events?.on("subagent:control-event", (value) =>
      dashboard.updateNative("control", value),
    ),
  ].filter((unsubscribe): unsubscribe is () => void =>
    typeof unsubscribe === "function",
  );
  const refreshUi = async (
    ctx: ExtensionContext,
  ): Promise<DeveloperBoardView> => {
    const view = await refreshCompactUi(ctx);
    await dashboard.refresh(ctx);
    return view;
  };

  pi.registerCommand("developer-board", {
    description:
      "Open the responsive in-terminal Developer Board or show text/RPC status",
    handler: async (args, ctx) => {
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
      if (action === "open")
        await openBoard(pi, ctx, () => dashboard.refresh(ctx));
      else if (
        ["show", "hide", "toggle", "focus", "refresh"].includes(action)
      ) {
        if (ctx.mode === "tui") {
          if (action === "show") dashboard.show(ctx);
          else if (action === "hide") dashboard.hide();
          else if (action === "toggle") dashboard.toggle(ctx);
          else if (action === "focus") dashboard.focus(ctx);
          else await dashboard.refresh(ctx);
          await refreshUi(ctx);
          ctx.ui.notify(`Persistent dashboard ${action}.`, "info");
        } else {
          const view = await refreshUi(ctx);
          presentBoardText(pi, ctx, view.summary);
        }
      } else {
        const view = await refreshUi(ctx);
        presentBoardText(
          pi,
          ctx,
          action === "status"
            ? view.summary
            : renderDeveloperBoardLines(view, 100).join("\n"),
        );
      }
    },
  });

  pi.registerCommand("developer-queue", {
    description:
      "Queue a durable message: prompt|steer|follow-up|task|idea|control <summary>",
    handler: async (args, ctx) => {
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
      });
      await refreshUi(ctx);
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
        });
      } else if (input.action === "attempt") {
        if (!input.itemId) throw new Error("attempt requires itemId.");
        const ledger = await readTaskLedger(workspaceFor(ctx), sessionId(ctx));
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
            if (item.mode === "follow-up")
              pi.sendUserMessage(item.payload.summary, {
                deliverAs: "followUp",
              });
            else if (item.mode === "steer" || !ctx.isIdle())
              pi.sendUserMessage(item.payload.summary, { deliverAs: "steer" });
            else pi.sendUserMessage(item.payload.summary);
          },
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
          if (!confirmed) throw new Error("Delivery retry was not confirmed.");
        }
        await reconcileTaskItem(
          workspaceFor(ctx),
          sessionId(ctx),
          input.itemId,
          input.reconciliation,
          input.reason,
          { confirmed },
        );
      }
      const view = await refreshUi(ctx);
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
    // One passive, responsive projection is the only persistent dashboard.
    // It performs no polling and never owns execution or completion state.
    dashboard.start(ctx);
    try {
      await recoverTaskLedger(workspaceFor(ctx), sessionId(ctx));
      await refreshUi(ctx);
    } catch {
      ctx.ui.setStatus("developer-board", "Developer: state blocked");
      ctx.ui.setWidget("developer-board", [
        "Developer Board · saved state needs recovery",
        "Recovery is required before task state can be changed.",
      ]);
    }
  });
  pi.on("agent_settled", async (_event, ctx) => {
    try {
      await refreshUi(ctx);
    } catch {
      // Session shutdown or corrupt state is already surfaced on startup/tool use.
    }
  });
  pi.on("session_shutdown", () => {
    unsubscribeStateChanged();
    for (const unsubscribe of unsubscribeNative) unsubscribe();
    dashboard.shutdown();
  });
}
