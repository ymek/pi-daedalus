import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import developerBoardExtension, {
  boardLayout,
  agentLifecycleProgress,
  boardOverlayOptions,
  buildDeveloperBoardView,
  buildDashboardView,
  dashboardPersistentVisible,
  filterBoardItems,
  friendlyModeLabel,
  printableFilterInput,
  projectAgentProgress,
  readProjectStatus,
  renderDashboardLines,
  renderDeveloperBoardLines,
  projectTrackerStatus,
} from "../extensions/developer-board/index.ts";
import {
  orchestrationActivities,
  safeActivityText,
} from "../extensions/shared/orchestration-activity.ts";
import {
  taskLedgerPath,
  type TaskLedger,
} from "../extensions/shared/task-manager.ts";
import {
  readGoalChecklist,
  updateGoalChecklist,
  writeNewGoal,
} from "../extensions/goal/state.ts";

const SESSION = "/tmp/pi-developer-board-session.jsonl";

function item(
  id: string,
  status: TaskLedger["items"][number]["status"],
  dependsOn: string[] = [],
): TaskLedger["items"][number] {
  return {
    id,
    requestId: id,
    mode: "task",
    label: "Track as work",
    payload: { schemaVersion: 1, summary: id.replaceAll("-", " ") },
    payloadDigest: "a".repeat(64),
    dependsOn,
    status,
    attempts: 0,
    createdAt: "2026-08-24T00:00:00.000Z",
    updatedAt: "2026-08-24T00:00:00.000Z",
  };
}

function ledger(items: TaskLedger["items"]): TaskLedger {
  return { schemaVersion: 1, revision: 1, sessionKey: "session", items };
}

test("orchestration activity is bounded, sanitized, and session-entry only", () => {
  const activities = orchestrationActivities([
    {
      type: "custom",
      customType: "pi-developer-orchestration-activity",
      data: {
        version: 1,
        id: "a",
        timestamp: 1,
        kind: "notification",
        tone: "warning",
        summary: `review requested crsr_${"a".repeat(30)}`,
      },
    },
    { type: "custom", customType: "other", data: { summary: "ignore" } },
  ]);
  assert.equal(activities.length, 1);
  assert.match(activities[0]?.summary ?? "", /\[redacted\]/);
  assert.equal(safeActivityText("a\n b"), "a b");
  assert.equal(/[\x00-\x1f\x7f-\x9f]/.test(safeActivityText("a\x1b[31m\x07 b")), false);
  for (const secret of [
    `Bearer ${"a".repeat(24)}`,
    `glpat-${"b".repeat(20)}`,
    `AKIA${"C".repeat(16)}`,
    `eyJ${"d".repeat(10)}.${"e".repeat(10)}.${"f".repeat(10)}`,
  ])
    assert.equal(safeActivityText(secret), "[redacted]");

  const retained = orchestrationActivities(
    [
      {
        type: "custom",
        customType: "pi-developer-orchestration-activity",
        data: {
          version: 1,
          id: "priority-failure",
          timestamp: 1,
          kind: "notification",
          tone: "error",
          summary: "writer failed before handoff",
        },
      },
      ...Array.from({ length: 13 }, (_, index) => ({
        type: "custom",
        customType: "pi-developer-orchestration-activity",
        data: {
          version: 1,
          id: `routine-${index}`,
          timestamp: index + 2,
          kind: "agent",
          tone: "info",
          summary: `agent-${index} started`,
        },
      })),
    ],
    12,
  );
  assert.equal(retained.length, 12);
  assert.ok(retained.some((item) => item.id === "priority-failure"));
  assert.equal(retained.some((item) => item.id === "routine-0"), false);
  assert.ok(retained.some((item) => item.id === "routine-12"));
});

test("board groups work by attention and readiness with explainable progress", () => {
  const view = buildDeveloperBoardView(
    ledger([
      item("done-root", "handled"),
      item("ready-child", "queued", ["done-root"]),
      item("waiting-child", "queued", ["active-root"]),
      item("active-root", "dispatching"),
      {
        ...item("uncertain-send", "delivery-uncertain"),
        mode: "follow-up",
        label: "After current work",
        lastReason: "Delivery may have happened",
      },
    ]),
  );
  assert.deepEqual(
    view.items.map((entry) => entry.group),
    ["Needs attention", "Ready now", "In progress", "Waiting", "Completed"],
  );
  assert.deepEqual(view.progress, { proven: 0, total: 0 });
  assert.match(view.summary, /4 tracked ledger tasks; no active goal/);
  assert.match(
    view.items.find((entry) => entry.id === "waiting-child")?.blocker ?? "",
    /active root/i,
  );
  assert.match(view.items[0]?.title ?? "", /uncertain send/i);
  assert.equal(view.items[0]?.modeLabel, "After current work");

  const empty = buildDeveloperBoardView(ledger([]));
  assert.equal(empty.progress.percent, undefined);
  assert.match(empty.summary, /No active goal or tracked ledger tasks/);
  assert.equal(friendlyModeLabel("future-mode"), "Other message (future-mode)");
  assert.equal(printableFilterInput("a"), "a");
  assert.equal(printableFilterInput("\u001b[97u"), "a");
  assert.equal(printableFilterInput("é"), "é");
  assert.equal(printableFilterInput("界"), "界");
  assert.equal(printableFilterInput("😀"), "😀");
  assert.equal(printableFilterInput("👩‍💻"), "👩‍💻");
  assert.equal(printableFilterInput("\n"), undefined);
  assert.equal(printableFilterInput("\u001b"), undefined);
  assert.deepEqual(
    filterBoardItems(view, "waiting child").items.map((entry) => entry.id),
    ["waiting-child"],
  );
});

test("goal-backed progress counts only current-revision PROVEN MUST work", () => {
  const view = buildDeveloperBoardView(ledger([]), {
    phase: "review",
    status: "active",
    sourceRevision: 4,
    checklist: {
      schemaVersion: 1,
      revision: 2,
      items: [
        {
          id: "must-current",
          text: "Current proof",
          priority: "MUST",
          source: "original",
          addedInVersion: 1,
          status: "PROVEN",
          evidenceRevision: 4,
          allowedPaths: ["src/**"],
        },
        {
          id: "must-stale",
          text: "Stale proof",
          priority: "MUST",
          source: "original",
          addedInVersion: 1,
          status: "PROVEN",
          evidenceRevision: 3,
          allowedPaths: ["src/**"],
        },
        {
          id: "optional",
          text: "Optional work",
          priority: "OPTIONAL",
          source: "derived",
          addedInVersion: 1,
          status: "UNKNOWN",
          evidenceRevision: -1,
          allowedPaths: ["docs/**"],
        },
      ],
      lanes: [
        {
          taskId: "must-stale",
          nativeRunId: "retry-exhausted-run",
          agent: "software-implementer",
          authority: "writer",
          state: "terminal",
          failureClass: "retry-cap-exhausted",
          attempt: 2,
          retryCap: 2,
          recoveryHistory: [],
          eventKeys: [],
        },
      ],
    },
  });
  assert.deepEqual(view.progress, { proven: 1, total: 2, percent: 50 });
  assert.match(view.summary, /Goal phase: review/);
  assert.deepEqual(
    view.items.map((entry) => entry.id),
    ["goal:must-stale", "goal:must-current"],
  );
  assert.equal(view.items[0]?.group, "Needs attention");
  assert.match(view.items[0]?.blocker ?? "", /retry-cap-exhausted/);
});

test("board layout is responsive and render lines never exceed width", () => {
  assert.equal(boardLayout(140), "right-side");
  assert.equal(boardLayout(90), "focused");
  assert.equal(boardLayout(50), "compact");
  assert.equal(boardLayout(30), "text");
  assert.equal(boardOverlayOptions(140).anchor, "right-center");
  assert.equal(boardOverlayOptions(90).anchor, "center");
  assert.equal(boardOverlayOptions(30).minWidth, 28);

  const view = buildDeveloperBoardView(
    ledger([
      {
        ...item(
          "very-long-task-name-that-must-be-truncated",
          "delivery-uncertain",
        ),
        lastReason:
          "Delivery may have happened; sending again can duplicate it.",
      },
    ]),
  );
  assert.deepEqual(renderDeveloperBoardLines(view, 0), []);
  assert.deepEqual(renderDeveloperBoardLines(view, 36, 0, false, 0), []);
  for (const width of [1, 2, 3, 36, 50, 90, 140]) {
    const lines = renderDeveloperBoardLines(view, width, 0, width >= 120);
    assert.ok(lines.length > 0);
    assert.ok(
      lines.every((line) => stripAnsi(line).length <= width),
      `${width}: ${lines.join("\n")}`,
    );
    if (width === 50) {
      assert.match(stripAnsi(lines[0] ?? ""), /^\s*Pi Developer Packages/);
      assert.ok(lines.some((line) => /— Needs attention —/.test(stripAnsi(line))));
    }
  }

  const large = buildDeveloperBoardView(
    ledger(
      Array.from({ length: 60 }, (_, index) =>
        item(`bounded-${String(index).padStart(2, "0")}`, "queued"),
      ),
    ),
  );
  assert.ok(renderDeveloperBoardLines(large, 80).length <= 40);
  for (const height of [1, 2, 5, 12])
    assert.ok(
      renderDeveloperBoardLines(large, 80, 0, false, height).length <= height,
    );
  const selectedBottom = renderDeveloperBoardLines(large, 80, 59, true, 9);
  assert.ok(selectedBottom.length <= 9);
  assert.ok(
    selectedBottom.some((line) => /> bounded 59/.test(stripAnsi(line))),
    selectedBottom.join("\n"),
  );
  assert.match(stripAnsi(selectedBottom.at(-1) ?? ""), /esc close/);
  for (const maxRows of [5, 6]) {
    const tinySelection = renderDeveloperBoardLines(
      large,
      80,
      59,
      true,
      maxRows,
    );
    assert.ok(tinySelection.length <= maxRows);
    assert.ok(
      tinySelection.some((line) => /> bounded 59/.test(stripAnsi(line))),
      tinySelection.join("\n"),
    );
  }
});

test("project status probes are asynchronous and start concurrently", async () => {
  const scheduled: string[] = [];
  let release = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = readProjectStatus("/workspace", async (args) => {
    const command = args.join(" ");
    scheduled.push(command);
    await blocked;
    if (command === "rev-parse --show-toplevel") return "/workspace";
    if (command === "branch --show-current") return "feature/async";
    if (command === "worktree list --porcelain")
      return "worktree /workspace\n\nworktree /workspace-two";
    if (command === "status --porcelain --untracked-files=normal")
      return " M one.ts\n?? two.ts";
    throw new Error(`Unexpected Git probe: ${command}`);
  });

  assert.ok(pending instanceof Promise);
  await Promise.resolve();
  assert.deepEqual(scheduled.sort(), [
    "branch --show-current",
    "rev-parse --show-toplevel",
    "status --porcelain --untracked-files=normal",
    "worktree list --porcelain",
  ]);
  release();
  assert.deepEqual(await pending, {
    name: "workspace",
    root: "/workspace",
    branch: "feature/async",
    worktrees: 2,
    dirty: 2,
    available: true,
  });
});

test("focused board uses terminal height and keeps the selected row visible", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-developer-board-height-"));
  try {
    const path = taskLedgerPath(cwd, SESSION);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      `${JSON.stringify(
        ledger(
          Array.from({ length: 60 }, (_, index) =>
            item(`height-${String(index).padStart(2, "0")}`, "queued"),
          ),
        ),
      )}\n`,
    );
    const h = harness();
    const ctx = context(cwd, "tui", []);
    let rendered: string[] = [];
    let unicodeFilter: string[] = [];
    let clearedFilter: string[] = [];
    (ctx.ui as any).custom = async (factory: any) => {
      const component = factory(
        { terminal: { columns: 90, rows: 12 }, requestRender() {} },
        {
          fg: (_color: string, value: string) => value,
          bold: (value: string) => value,
        },
        undefined,
        () => {},
      );
      component.handleInput("/");
      component.handleInput("👩‍💻");
      unicodeFilter = component.render(90);
      component.handleInput("\u007f");
      clearedFilter = component.render(90);
      component.handleInput("\r");
      for (let index = 0; index < 59; index += 1)
        component.handleInput("\u001b[B");
      component.handleInput("\r");
      rendered = component.render(90);
      return "close";
    };

    await h.commands["developer-board"].handler("open", ctx);
    assert.ok(
      unicodeFilter.some((line) => /Filter: 👩‍💻_/.test(stripAnsi(line))),
      unicodeFilter.join("\n"),
    );
    assert.ok(
      clearedFilter.some((line) => /Filter: _$/.test(stripAnsi(line))),
      clearedFilter.join("\n"),
    );
    assert.ok(rendered.length <= 10, rendered.join("\n"));
    assert.ok(
      rendered.some((line) => /> height 59/.test(stripAnsi(line))),
      rendered.join("\n"),
    );
    assert.ok(
      rendered.some((line) => /Details: height-59/.test(stripAnsi(line))),
      rendered.join("\n"),
    );
    assert.match(stripAnsi(rendered.at(-1) ?? ""), /esc close/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("dashboard projects tracker revisions, persisted lanes, and honest absent states", () => {
  const goal = {
    phase: "validate",
    status: "active",
    goalRevision: 9,
    sourceRevision: 4,
    checklist: {
      schemaVersion: 1 as const,
      revision: 6,
      items: [
        {
          id: "proven",
          text: "Proven",
          priority: "MUST" as const,
          source: "original" as const,
          addedInVersion: 1,
          status: "PROVEN" as const,
          evidenceRevision: 4,
          allowedPaths: [],
        },
        {
          id: "stale",
          text: "Stale",
          priority: "MUST" as const,
          source: "original" as const,
          addedInVersion: 1,
          status: "PROVEN" as const,
          evidenceRevision: 3,
          allowedPaths: [],
        },
        {
          id: "optional",
          text: "Optional",
          priority: "OPTIONAL" as const,
          source: "original" as const,
          addedInVersion: 1,
          status: "UNKNOWN" as const,
          evidenceRevision: -1,
          allowedPaths: [],
        },
      ],
      lanes: [
        {
          taskId: "proven",
          nativeRunId: "a",
          agent: "a",
          authority: "writer" as const,
          state: "running" as const,
          attempt: 1,
          retryCap: 2,
          recoveryHistory: [],
          eventKeys: [],
        },
        {
          taskId: "stale",
          nativeRunId: "b",
          agent: "b",
          authority: "writer" as const,
          state: "attention" as const,
          attempt: 1,
          retryCap: 2,
          recoveryHistory: [],
          eventKeys: [],
        },
        {
          taskId: "optional",
          nativeRunId: "c",
          agent: "c",
          authority: "writer" as const,
          state: "retry-planned" as const,
          attempt: 1,
          retryCap: 2,
          recoveryHistory: [],
          eventKeys: [],
        },
        {
          taskId: "done",
          nativeRunId: "d",
          agent: "d",
          authority: "writer" as const,
          state: "accepted" as const,
          attempt: 1,
          retryCap: 2,
          recoveryHistory: [],
          eventKeys: [],
        },
        {
          taskId: "exhausted",
          nativeRunId: "e",
          agent: "e",
          authority: "writer" as const,
          state: "terminal" as const,
          failureClass: "retry-cap-exhausted",
          attempt: 2,
          retryCap: 2,
          recoveryHistory: [],
          eventKeys: [],
        },
      ],
    },
  };
  const tracker = projectTrackerStatus(goal, {
    refreshedAt: "2026-08-24T01:00:00.000Z",
  });
  assert.deepEqual(tracker.proof, { proven: 1, total: 2, open: 1 });
  assert.deepEqual(tracker.lanes, {
    active: 1,
    attention: 2,
    retryPlanned: 1,
    acceptedTerminal: 1,
    items: [
      { taskId: "proven", runId: "a", agent: "a", state: "running", attempt: 1, retryCap: 2 },
      { taskId: "stale", runId: "b", agent: "b", state: "attention", attempt: 1, retryCap: 2 },
      { taskId: "optional", runId: "c", agent: "c", state: "retry-planned", attempt: 1, retryCap: 2 },
      { taskId: "done", runId: "d", agent: "d", state: "accepted", attempt: 1, retryCap: 2 },
      {
        taskId: "exhausted",
        runId: "e",
        agent: "e",
        state: "terminal",
        attempt: 2,
        retryCap: 2,
        failureClass: "retry-cap-exhausted",
      },
    ],
  });
  assert.equal(tracker.goalRevision, 9);
  const blockedGoal = projectTrackerStatus({ ...goal, status: "blocked" });
  assert.equal(blockedGoal.state, "blocked");
  assert.equal(blockedGoal.blockedSource, "goal");
  assert.equal(blockedGoal.status, "blocked");
  assert.deepEqual(
    projectAgentProgress(tracker).find((agent) => agent.taskId === "exhausted"),
    {
      taskId: "exhausted",
      runId: "e",
      agent: "e",
      state: "terminal",
      attempt: 2,
      retryCap: 2,
      failureClass: "retry-cap-exhausted",
      percent: 0,
      progressLabel: "retry exhausted",
    },
  );
  assert.equal(projectTrackerStatus(undefined).state, "no-goal");
  assert.equal(
    projectTrackerStatus(undefined, { unavailable: true }).state,
    "unavailable",
  );
  const ledgerBlocked = projectTrackerStatus(undefined, {
    ledgerBlocked: true,
  });
  assert.equal(ledgerBlocked.state, "blocked");
  assert.equal(ledgerBlocked.blockedSource, "ledger");
});

test("dashboard renders mission control and agent communications as bounded halves", () => {
  const board = buildDeveloperBoardView(
    ledger([
      item("attention", "blocked"),
      item("ready", "queued"),
      item("active", "dispatching"),
      item("waiting", "queued", ["active"]),
      item("done", "handled"),
    ]),
  );
  const tracker = projectTrackerStatus(undefined, {
    refreshedAt: "2026-08-24T01:00:00.000Z",
  });
  const dashboard = buildDashboardView(board, tracker, {
    project: {
      name: "demo",
      root: "/tmp/demo",
      branch: "feature/elite-ui",
      worktrees: 2,
      dirty: 1,
      available: true,
    },
    agents: projectAgentProgress(tracker),
    activity: [
      {
        version: 1,
        id: "notice-1",
        timestamp: 1,
        kind: "notification",
        tone: "warning",
        summary: "reviewer → orchestrator: decision requested",
      },
    ],
    queuedMessages: { steering: 1, followUp: 2 },
    frame: 2,
  });
  const lines = renderDashboardLines(dashboard, 48, 13, 3);
  assert.match(stripAnsi(lines[0] ?? ""), /^╭─+ MISSION CONTROL ─+╮$/);
  assert.ok(
    lines.findIndex((line) => line.includes("MISSION CONTROL")) <
      lines.findIndex((line) => line.includes("AGENT COMMS")),
  );
  assert.ok(lines.some((line) => line.includes("feature/elite-ui")));
  assert.ok(lines.some((line) => line.includes("NO ACTIVE GOAL")));
  assert.ok(lines.some((line) => line.includes("reviewer")), lines.join("\n"));
  assert.ok(lines.some((line) => /esc unfocus/.test(line)));
  assert.ok(
    lines.every((line) => stripAnsi(line).length <= 48),
    lines.join("\n"),
  );
  // At a 120-column terminal the 26% persistent overlay is clamped to its
  // actual 38-column minimum width.
  const minimumLines = renderDashboardLines(dashboard, 38, 20, 3);
  const minimum = stripAnsi(minimumLines.join("\n"));
  assert.ok(minimumLines.every((line) => stripAnsi(line).length <= 38));
  assert.match(minimum, /Queue 1 steer · 2 follow-up/);
  assert.match(minimum, /Quality inactive · round 0/);
  assert.match(minimum, /Lanes 0 active · 0 alert · 0 owned/);
  assert.match(minimum, /hidden · > waiting/);
  assert.match(minimum, /01:00:00Z/);
  for (const narrowWidth of [0, 1, 2, 3, 4, 5, 18]) {
    const narrowLines = renderDashboardLines(dashboard, narrowWidth, 13, 3);
    assert.ok(
      narrowLines.every((line) => stripAnsi(line).length <= narrowWidth),
      `width ${narrowWidth}:\n${narrowLines.join("\n")}`,
    );
  }
  for (const narrowHeight of [0, 1, 2, 3, 9])
    assert.ok(
      renderDashboardLines(dashboard, 48, narrowHeight, 3).length <=
        narrowHeight,
    );

  const crowdedLines = renderDashboardLines(
    {
      ...dashboard,
      agents: Array.from({ length: 8 }, (_, index) => ({
        taskId: `task-${index}`,
        agent: `agent-${index}`,
        state: index === 7 ? "terminal" : "running",
        percent: index === 7 ? 0 : 45,
        progressLabel: index === 7 ? "retry exhausted" : "executing",
        attempt: index === 7 ? 2 : 1,
        retryCap: 2,
        ...(index === 7
          ? { failureClass: "retry-cap-exhausted" }
          : {}),
      })),
      activity: [
        ...(dashboard.activity ?? []),
        {
          version: 1,
          id: "newer-routine-event",
          timestamp: 2,
          kind: "agent",
          tone: "info",
          summary: "agent-7 started routine work",
        },
      ],
    },
    48,
    20,
  );
  assert.ok(
    crowdedLines.some((line) => line.includes("orchestrator ↔ subagent feed")),
    crowdedLines.join("\n"),
  );
  assert.ok(
    crowdedLines.some((line) => line.includes("reviewer → orchestrator")),
    crowdedLines.join("\n"),
  );
  assert.equal(
    crowdedLines.some((line) => line.includes("started routine work")),
    false,
    crowdedLines.join("\n"),
  );
  assert.ok(
    crowdedLines.some((line) => line.includes("more agents")),
    crowdedLines.join("\n"),
  );
  assert.ok(
    crowdedLines.some((line) => line.includes("retry exhausted")),
    crowdedLines.join("\n"),
  );

  const blockedLines = renderDashboardLines(
    { ...dashboard, tracker: projectTrackerStatus(undefined, { ledgerBlocked: true }) },
    48,
    20,
  );
  assert.ok(blockedLines.some((line) => line.includes("STATE BLOCKED")));
  assert.ok(
    blockedLines.some((line) => line.includes("Task state blocked")),
  );
  assert.equal(blockedLines.some((line) => line.includes("Goal blocked")), false);
  const goalBlockedLines = renderDashboardLines(
    {
      ...dashboard,
      tracker: {
        ...tracker,
        state: "blocked",
        blockedSource: "goal",
        status: "blocked",
      },
    },
    48,
    20,
  );
  assert.ok(goalBlockedLines.some((line) => line.includes("GOAL BLOCKED")));
  assert.ok(goalBlockedLines.some((line) => line.includes("Goal blocked")));
  const unavailableLines = renderDashboardLines(
    { ...dashboard, tracker: projectTrackerStatus(undefined, { unavailable: true }) },
    48,
    20,
  );
  assert.ok(
    unavailableLines.some((line) => line.includes("Goal unavailable")),
  );

  assert.equal(dashboardPersistentVisible(120, 20), true);
  assert.equal(dashboardPersistentVisible(119, 40), false);
  assert.equal(dashboardPersistentVisible(160, 19), false);
  assert.deepEqual(agentLifecycleProgress("running"), {
    percent: 45,
    label: "executing",
  });
  assert.deepEqual(agentLifecycleProgress("terminal"), {
    percent: 90,
    label: "handoff returned",
  });
  assert.deepEqual(
    agentLifecycleProgress("terminal", "retry-cap-exhausted"),
    { percent: 0, label: "retry exhausted" },
  );
  assert.deepEqual(agentLifecycleProgress("accepted"), {
    percent: 100,
    label: "handoff accepted",
  });
});

test("board projections sanitize durable content and no-goal dashboard metrics", () => {
  const unsafe = `Deploy crsr_${"a".repeat(30)}\n\x1b[31mnow`;
  const view = buildDeveloperBoardView(
    ledger([{ ...item("unsafe", "blocked"), payload: { schemaVersion: 1, summary: unsafe }, lastReason: unsafe }]),
  );
  assert.match(view.items[0]?.title ?? "", /\[redacted\]/);
  assert.equal(view.items[0]?.title.includes("\x1b"), false);
  assert.equal(view.items[0]?.blocker?.includes("\x1b"), false);
  assert.deepEqual(view.progress, { proven: 0, total: 0 });
  const boardLines = renderDeveloperBoardLines(view, 36);
  assert.equal(stripAnsi(boardLines.join("\n")).includes("\x1b"), false);
  const dashboardLines = renderDashboardLines(
    buildDashboardView(view, projectTrackerStatus(undefined), {
      activity: [{ version: 1, id: "unsafe-activity", timestamp: 1, kind: "notification", tone: "warning", summary: unsafe }],
    }),
    48,
    16,
  );
  assert.ok(dashboardLines.some((line) => line.includes("no active goal")));
  assert.equal(stripAnsi(dashboardLines.join("\n")).includes("\x1b"), false);
  assert.equal(dashboardLines.join("\n").includes(`crsr_${"a".repeat(30)}`), false);
});

test("dashboard exposes loading, refresh, current, and stale last-good states", () => {
  const board = buildDeveloperBoardView(ledger([]));
  const tracker = projectTrackerStatus(undefined);
  const lines = (options: { refreshing?: boolean; lastGood?: boolean }) =>
    renderDashboardLines(buildDashboardView(board, tracker, options), 60, 16).join("\n");
  assert.match(lines({ refreshing: true, lastGood: false }), /Loading dashboard state/);
  assert.match(lines({ refreshing: true, lastGood: true }), /Refreshing.*last known good/);
  assert.match(lines({ refreshing: false, lastGood: false }), /Dashboard current/);
  assert.match(lines({ refreshing: false, lastGood: true }), /Refresh failed.*last known good/);

  const loading = renderDashboardLines(
    buildDashboardView(
      board,
      projectTrackerStatus(undefined, {
        loading: true,
        refreshedAt: "2026-08-24T01:02:03.000Z",
      }),
      { refreshing: true, lastGood: false },
    ),
    60,
    16,
  ).join("\n");
  assert.match(loading, /LOADING STATE/);
  assert.match(loading, /Loading goal state/);
  assert.doesNotMatch(loading, /NO ACTIVE GOAL|Goal idle/);
});

function stripAnsi(value: string): string {
  return value.replace(/\x1b\[[0-9;]*m/g, "");
}

type Harness = ReturnType<typeof harness>;
function harness(
  dependencies: Parameters<typeof developerBoardExtension>[1] = {},
) {
  const commands: Record<
    string,
    { handler: (args: string, ctx: any) => unknown }
  > = {};
  const tools: Record<string, { execute: (...args: any[]) => unknown }> = {};
  const handlers: Record<string, (...args: any[]) => unknown> = {};
  const events: Record<string, (...args: any[]) => unknown> = {};
  const eventListeners = new Map<string, Set<(...args: any[]) => unknown>>();
  const sent: Array<{ message: string; options?: Record<string, unknown> }> =
    [];
  const outputs: string[] = [];
  developerBoardExtension(
    {
      registerCommand(name: string, value: (typeof commands)[string]) {
        commands[name] = value;
      },
      registerTool(value: {
        name: string;
        execute: (...args: any[]) => unknown;
      }) {
        tools[value.name] = value;
      },
      on(name: string, value: (...args: any[]) => unknown) {
        handlers[name] = value;
      },
      events: {
        on(name: string, value: (...args: any[]) => unknown) {
          const listeners = eventListeners.get(name) ?? new Set();
          eventListeners.set(name, listeners);
          listeners.add(value);
          events[name] = (...args: any[]) =>
            Promise.all([...listeners].map((listener) => listener(...args)));
          return () => {
            listeners.delete(value);
            if (listeners.size === 0) delete events[name];
          };
        },
        emit(name: string, value: unknown) {
          events[name]?.(value);
        },
      },
      sendUserMessage(message: string, options?: Record<string, unknown>) {
        sent.push({ message, options });
      },
      sendMessage(message: { content: string }) {
        outputs.push(message.content);
      },
    } as never,
    dependencies,
  );
  return { commands, tools, handlers, events, sent, outputs };
}

function context(
  cwd: string,
  mode: "tui" | "rpc" | "json" | "print",
  calls: string[],
  entries: unknown[] = [],
  sessionFile = SESSION,
) {
  return {
    cwd,
    mode,
    hasUI: mode === "tui" || mode === "rpc",
    isIdle: () => false,
    sessionManager: {
      getSessionFile: () => sessionFile,
      getSessionId: () => sessionFile,
      getEntries: () => entries,
    },
    ui: {
      setStatus(_key: string, value: string | undefined) {
        if (value) calls.push(`status:${value}`);
      },
      setWidget(_key: string, value: string[] | undefined) {
        if (value) calls.push(`widget:${value.join("|")}`);
      },
      notify(value: string) {
        calls.push(`notify:${value}`);
      },
      setEditorText(value: string) {
        calls.push(`editor:${value}`);
      },
      async custom() {
        calls.push("custom");
        return null;
      },
      async select() {
        return undefined;
      },
      async input() {
        return undefined;
      },
      async confirm() {
        return false;
      },
    },
  };
}

async function ownNativeRuns(
  cwd: string,
  sessionFile: string,
  runIds: readonly string[],
): Promise<void> {
  await writeNewGoal(cwd, "Dashboard native ownership", sessionFile);
  await updateGoalChecklist(
    cwd,
    0,
    (current) => ({
      ...current,
      revision: 1,
      lanes: runIds.map((runId) => ({
        taskId: `task-${runId}`,
        nativeRunId: runId,
        agent: "reviewer",
        authority: "read-only" as const,
        state: "running" as const,
        attempt: 1,
        retryCap: 2,
        recoveryHistory: [],
        eventKeys: [],
      })),
    }),
    sessionFile,
  );
}

test("persistent dashboard starts once without blocking and uses its exact overlay handle", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-developer-dashboard-runtime-"));
  try {
    await ownNativeRuns(cwd, SESSION, [
      "run-1",
      ...Array.from({ length: 13 }, (_, index) => `routine-${index}`),
    ]);
    const h = harness();
    const calls: string[] = [];
    const ctx = context(cwd, "tui", calls);
    const handleCalls: string[] = [];
    const unfocusArgumentCounts: number[] = [];
    let component:
      | { handleInput(data: string): void; render(width: number): string[] }
      | undefined;
    const handle = {
      hide: () => handleCalls.push("hide"),
      setHidden: (hidden: boolean) => handleCalls.push(`hidden:${hidden}`),
      isHidden: () => false,
      focus: () => handleCalls.push("focus"),
      unfocus: (...args: unknown[]) => {
        unfocusArgumentCounts.push(args.length);
        handleCalls.push("unfocus");
      },
      isFocused: () => false,
    };
    (ctx.ui as any).custom = (factory: any, options: any) => {
      calls.push("custom");
      component = factory(
        { terminal: { columns: 140, rows: 30 }, requestRender() {} },
        { fg: (_color: string, value: string) => value, bold: (value: string) => value },
        undefined,
        () => {
          throw new Error("persistent dashboard must not call done");
        },
      );
      assert.equal(options.overlay, true);
      assert.equal(options.overlayOptions.anchor, "right-center");
      assert.equal(options.overlayOptions.nonCapturing, true);
      assert.equal(options.overlayOptions.visible(120, 20), true);
      assert.equal(options.overlayOptions.visible(119, 40), false);
      options.onHandle(handle);
      return new Promise(() => {});
    };
    await h.handlers.session_start({}, ctx);
    assert.equal(
      calls.filter((call) => call === "custom").length,
      1,
      "wide TUI sessions mount exactly one passive startup dashboard",
    );
    await h.commands["developer-board"].handler("show", ctx);
    await h.commands["developer-board"].handler("show", ctx);
    await h.events["subagent:async-started"]?.({
      runId: "run-1",
      agent: "reviewer",
      taskPreview: "Review queue behavior",
    });
    await h.events["subagent:control-event"]?.({
      runId: "run-1",
      agent: "reviewer",
      reason: "supervisor_request",
      message: "Need an orchestration decision",
    });
    const attentionRendered = component?.render(42) ?? [];
    assert.ok(
      attentionRendered.some((line) => /reviewer.*35%/.test(line)),
      attentionRendered.join("\n"),
    );
    for (let index = 0; index < 13; index += 1)
      await h.events["subagent:async-started"]?.({
        runId: `routine-${index}`,
        agent: `worker-${index}`,
        taskPreview: `Routine task ${index}`,
      });
    const rendered = component?.render(42) ?? [];
    assert.ok(
      rendered.some((line) => /Need an/.test(line)),
      rendered.join("\n"),
    );
    assert.ok(
      rendered.some((line) => /reviewer.*35%/.test(line)),
      rendered.join("\n"),
    );
    assert.equal(calls.filter((call) => call === "custom").length, 1);
    await h.commands["developer-board"].handler("hide", ctx);
    await h.commands["developer-board"].handler("show", ctx);
    await h.commands["developer-board"].handler("focus", ctx);
    await h.commands["developer-board"].handler("toggle", ctx);
    await h.commands["developer-board"].handler("toggle", ctx);
    component?.handleInput("\u001b");
    await h.handlers.session_shutdown({}, ctx);
    assert.deepEqual(unfocusArgumentCounts, [0]);
    assert.deepEqual(handleCalls, [
      "hidden:false",
      "hidden:true",
      "hidden:false",
      "focus",
      "hidden:true",
      "hidden:false",
      "unfocus",
      "hide",
    ]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("one UI refresh shares a single project load across compact and persistent views", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-developer-dashboard-shared-load-"));
  try {
    let projectLoads = 0;
    const h = harness({
      async readProjectStatus(workspace: string) {
        projectLoads += 1;
        return {
          name: "shared-load",
          root: workspace,
          branch: "main",
          worktrees: 1,
          dirty: 0,
          available: true,
        };
      },
    });
    const ctx = context(cwd, "tui", []);
    (ctx.ui as any).custom = (factory: any, options: any) => {
      factory(
        { terminal: { columns: 140, rows: 30 }, requestRender() {} },
        {
          fg: (_color: string, value: string) => value,
          bold: (value: string) => value,
        },
        undefined,
        () => {},
      );
      options.onHandle({
        hide() {},
        setHidden() {},
        focus() {},
        unfocus() {},
        isHidden: () => false,
        isFocused: () => false,
      });
      return new Promise(() => {});
    };

    await h.handlers.session_start({}, ctx);
    assert.equal(projectLoads, 1);
    await h.commands["developer-board"].handler("refresh", ctx);
    assert.equal(projectLoads, 2);
    await h.handlers.session_shutdown({}, ctx);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("persistent dashboard queues focus and retains the newest control event per run", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-developer-dashboard-focus-"));
  try {
    await ownNativeRuns(cwd, SESSION, ["current", "other"]);
    const h = harness();
    const ctx = context(cwd, "tui", []);
    let capture: ((handle: any) => void) | undefined;
    let component: { render(width: number): string[] } | undefined;
    (ctx.ui as any).custom = (factory: any, options: any) => {
      component = factory(
        { terminal: { columns: 140, rows: 30 }, requestRender() {} },
        { fg: (_color: string, value: string) => value, bold: (value: string) => value },
        undefined,
        () => {},
      );
      capture = options.onHandle;
      return new Promise(() => {});
    };
    await h.handlers.session_start({}, ctx);
    await h.commands["developer-board"].handler("focus", ctx);
    const calls: string[] = [];
    capture?.({ hide() {}, setHidden() {}, focus() { calls.push("focus"); }, unfocus() {}, isHidden: () => false, isFocused: () => false });
    assert.deepEqual(calls, ["focus"]);
    await h.events["subagent:async-started"]?.({ runId: "current", agent: "reviewer", taskPreview: "review", timestamp: 10 });
    await h.events["subagent:control-event"]?.({ runId: "current", agent: "reviewer", message: "older control", timestamp: 11 });
    await h.events["subagent:control-event"]?.({ runId: "current", agent: "reviewer", message: "newest control", timestamp: 12 });
    await h.events["subagent:control-event"]?.({ runId: "current", agent: "reviewer", message: "older control", timestamp: 11 });
    await h.events["subagent:control-event"]?.({ runId: "other", agent: "other", message: "other run", timestamp: 99 });
    await h.events["subagent:control-event"]?.({ runId: "foreign", agent: "other", message: "UNOWNED-EVENT", timestamp: 100 });
    const rendered = component?.render(60).join("\n") ?? "";
    assert.match(rendered, /newest control/);
    assert.equal(rendered.includes("older control"), false);
    assert.match(rendered, /other run/);
    assert.doesNotMatch(rendered, /UNOWNED-EVENT/);

    await h.events["subagent:async-complete"]?.({
      runId: "current",
      agent: "reviewer",
      taskPreview: "review",
      timestamp: 20,
      exitCode: 1,
      error: "review failed",
    });
    await h.events["subagent:async-started"]?.({
      runId: "current",
      agent: "reviewer",
      taskPreview: "review",
      timestamp: 10,
    });
    const orderedLifecycle = component?.render(60).join("\n") ?? "";
    assert.match(orderedLifecycle, /reviewer.*0% · failed/);
    assert.doesNotMatch(orderedLifecycle, /reviewer.*45% · executing/);

    await updateGoalChecklist(
      cwd,
      1,
      (current) => ({
        ...current,
        revision: 2,
        lanes: current.lanes.map((lane) =>
          lane.nativeRunId === "current"
            ? { ...lane, state: "accepted" as const }
            : lane,
        ),
      }),
      SESSION,
    );
    await h.commands["developer-board"].handler("refresh", ctx);
    const accepted = component?.render(60).join("\n") ?? "";
    assert.match(accepted, /reviewer.*100% · handoff accepted/);
    assert.doesNotMatch(accepted, /reviewer.*0% · failed/);
    assert.doesNotMatch(accepted, /reviewer failed review/);
    await h.handlers.session_shutdown({}, ctx);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("dashboard event subscriptions stay extension-bound and ignore closed sessions", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-developer-dashboard-events-"));
  try {
    await ownNativeRuns(cwd, SESSION, ["one", "two"]);
    const h = harness();
    const ctx = context(cwd, "tui", []);
    let renders = 0;
    (ctx.ui as any).custom = (factory: any, options: any) => {
      factory(
        { terminal: { columns: 140, rows: 30 }, requestRender() { renders += 1; } },
        { fg: (_color: string, value: string) => value, bold: (value: string) => value }, undefined, () => {},
      );
      options.onHandle({ hide() {}, setHidden() {}, focus() {}, unfocus() {}, isHidden: () => false, isFocused: () => false });
      return new Promise(() => {});
    };
    await h.handlers.session_start({}, ctx);
    await h.events["subagent:async-started"]?.({ runId: "one", agent: "a", taskPreview: "first" });
    const afterFirst = renders;
    await h.handlers.session_shutdown({}, ctx);
    await h.events["subagent:async-started"]?.({ runId: "one", agent: "a", taskPreview: "ignored" });
    assert.equal(renders, afterFirst);
    await h.handlers.session_start({}, ctx);
    const beforeSecondEvent = renders;
    await h.events["subagent:async-started"]?.({ runId: "two", agent: "b", taskPreview: "second" });
    assert.equal(renders, beforeSecondEvent + 1);
    await h.handlers.session_shutdown({}, ctx);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("dashboards isolate managers sharing one durable session and survive another manager shutdown", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-developer-dashboard-live-id-"));
  try {
    const h = harness();
    const callsA: string[] = [];
    const callsB: string[] = [];
    const ctxA = context(cwd, "tui", callsA, [], "/tmp/dashboard-shared.jsonl");
    const ctxB = context(cwd, "tui", callsB, [], "/tmp/dashboard-shared.jsonl");
    const freshCtxB = { ...ctxB, sessionManager: ctxB.sessionManager };
    (ctxA.ui as any).custom = () => {
      callsA.push("custom-a");
      return new Promise(() => undefined);
    };
    (ctxB.ui as any).custom = () => {
      callsB.push("custom-b");
      return new Promise(() => undefined);
    };
    (freshCtxB.ui as any).custom = (ctxB.ui as any).custom;

    await h.handlers.session_start({}, ctxA);
    await h.handlers.session_start({}, ctxB);
    assert.equal(callsA.filter((call) => call === "custom-a").length, 1);
    assert.equal(callsB.filter((call) => call === "custom-b").length, 1);

    await h.handlers.session_shutdown({}, ctxA);
    await h.handlers.session_start({}, freshCtxB);
    assert.equal(
      callsB.filter((call) => call === "custom-b").length,
      1,
      "a fresh context for B must reuse B's manager-owned dashboard",
    );
    await h.handlers.session_shutdown({}, freshCtxB);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("one live manager retires its prior workspace dashboard and transient state", async () => {
  const cwdA = await mkdtemp(join(tmpdir(), "pi-developer-dashboard-workspace-a-"));
  const cwdB = await mkdtemp(join(tmpdir(), "pi-developer-dashboard-workspace-b-"));
  const session = "/tmp/dashboard-workspace-switch.jsonl";
  try {
    await ownNativeRuns(cwdA, session, ["run-a"]);
    await ownNativeRuns(cwdB, session, ["run-b"]);
    const h = harness();
    const ctxA = context(cwdA, "tui", [], [], session);
    const ctxB = context(cwdB, "tui", [], [], session);
    ctxB.sessionManager = ctxA.sessionManager;
    let componentA: { render(width: number): string[] } | undefined;
    let componentB: { render(width: number): string[] } | undefined;
    let hiddenA = 0;
    const mount = (
      ctx: ReturnType<typeof context>,
      capture: (component: { render(width: number): string[] }) => void,
      onHide: () => void,
    ) => {
      (ctx.ui as any).custom = (factory: any, options: any) => {
        capture(
          factory(
            { terminal: { columns: 140, rows: 30 }, requestRender() {} },
            {
              fg: (_color: string, value: string) => value,
              bold: (value: string) => value,
            },
            undefined,
            () => {},
          ),
        );
        options.onHandle({
          hide: onHide,
          setHidden() {},
          focus() {},
          unfocus() {},
          isHidden: () => false,
          isFocused: () => false,
        });
        return new Promise(() => {});
      };
    };
    mount(ctxA, (component) => (componentA = component), () => {
      hiddenA += 1;
    });
    mount(ctxB, (component) => (componentB = component), () => {});

    await h.handlers.session_start({}, ctxA);
    await h.events["subagent:async-started"]?.({
      runId: "run-a",
      agent: "writer-a",
      taskPreview: "WORKSPACE-A-TRANSIENT",
    });
    assert.match(componentA?.render(60).join("\n") ?? "", /WORKSPACE-A-TRANSIENT/);

    await h.handlers.session_start({}, ctxB);
    assert.equal(hiddenA, 1, "switching workspaces must retire the prior overlay");
    assert.ok(componentB, "the new workspace must mount its own dashboard");
    assert.doesNotMatch(
      componentB?.render(60).join("\n") ?? "",
      /WORKSPACE-A-TRANSIENT/,
    );
    await h.handlers.session_shutdown({}, ctxB);
  } finally {
    await rm(cwdA, { recursive: true, force: true });
    await rm(cwdB, { recursive: true, force: true });
  }
});

test("a delayed native ownership read cannot update a dashboard retired by workspace rebind", async () => {
  const cwdA = await mkdtemp(
    join(tmpdir(), "pi-developer-dashboard-stale-route-a-"),
  );
  const cwdB = await mkdtemp(
    join(tmpdir(), "pi-developer-dashboard-stale-route-b-"),
  );
  const session = "/tmp/dashboard-stale-route.jsonl";
  try {
    await ownNativeRuns(cwdA, session, ["delayed-run"]);
    await ownNativeRuns(cwdB, session, ["current-run"]);
    let releaseRead = () => {};
    let markReadStarted = () => {};
    const readStarted = new Promise<void>((resolveReadStarted) => {
      markReadStarted = resolveReadStarted;
    });
    const readRelease = new Promise<void>((resolveReadRelease) => {
      releaseRead = resolveReadRelease;
    });
    const h = harness({
      async readGoalChecklist(workspace, currentSession) {
        markReadStarted();
        await readRelease;
        return readGoalChecklist(workspace, currentSession);
      },
    });
    const ctxA = context(cwdA, "tui", [], [], session);
    const ctxB = context(cwdB, "tui", [], [], session);
    ctxB.sessionManager = ctxA.sessionManager;
    let componentA: { render(width: number): string[] } | undefined;
    let componentB: { render(width: number): string[] } | undefined;
    const mount = (
      ctx: ReturnType<typeof context>,
      capture: (component: { render(width: number): string[] }) => void,
    ) => {
      (ctx.ui as any).custom = (factory: any, options: any) => {
        capture(
          factory(
            { terminal: { columns: 140, rows: 30 }, requestRender() {} },
            {
              fg: (_color: string, value: string) => value,
              bold: (value: string) => value,
            },
            undefined,
            () => {},
          ),
        );
        options.onHandle({
          hide() {},
          setHidden() {},
          focus() {},
          unfocus() {},
          isHidden: () => false,
          isFocused: () => false,
        });
        return new Promise(() => {});
      };
    };
    mount(ctxA, (component) => (componentA = component));
    mount(ctxB, (component) => (componentB = component));
    await h.handlers.session_start({}, ctxA);

    const pendingRoute = h.events["subagent:async-started"]?.({
      runId: "delayed-run",
      agent: "writer",
      taskPreview: "STALE-DASHBOARD-UPDATE",
    });
    await readStarted;
    await h.handlers.session_start({}, ctxB);
    releaseRead();
    await pendingRoute;

    assert.doesNotMatch(
      componentA?.render(60).join("\n") ?? "",
      /STALE-DASHBOARD-UPDATE/,
    );
    assert.doesNotMatch(
      componentB?.render(60).join("\n") ?? "",
      /STALE-DASHBOARD-UPDATE/,
    );
    await h.handlers.session_shutdown({}, ctxB);
  } finally {
    await rm(cwdA, { recursive: true, force: true });
    await rm(cwdB, { recursive: true, force: true });
  }
});

test("one board extension keeps session dashboards and native ownership isolated", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-developer-dashboard-sessions-"));
  const otherWorkspace = await mkdtemp(
    join(tmpdir(), "pi-developer-dashboard-other-workspace-"),
  );
  const sessionA = "/tmp/pi-developer-dashboard-a.jsonl";
  const sessionB = "/tmp/pi-developer-dashboard-b.jsonl";
  const sessionC = "/tmp/pi-developer-dashboard-c.jsonl";
  try {
    const sharedWorkspace = await realpath(cwd);
    await writeNewGoal(cwd, "Session A board", sessionA);
    await writeNewGoal(cwd, "Session B board", sessionB);
    await writeNewGoal(otherWorkspace, "Session C board", sessionC);
    for (const session of [sessionA, sessionB])
      await updateGoalChecklist(
        cwd,
        0,
        (current) => ({
          ...current,
          revision: 1,
          lanes: [
            {
              taskId: `task-${session === sessionA ? "a" : "b"}`,
              nativeRunId: "duplicate-run",
              agent: "reviewer",
              authority: "read-only",
              state: "running",
              attempt: 1,
              retryCap: 2,
              recoveryHistory: [],
              eventKeys: [],
            },
            ...(session === sessionA
              ? [
                  {
                    taskId: "task-a-unique",
                    nativeRunId: "run-a",
                    agent: "worker",
                    authority: "writer" as const,
                    state: "running" as const,
                    attempt: 1,
                    retryCap: 2,
                    recoveryHistory: [],
                    eventKeys: [],
                  },
                ]
              : []),
            ...(session === sessionB
              ? [
                  {
                    taskId: "task-b-unique",
                    nativeRunId: "run-b",
                    agent: "worker",
                    authority: "writer" as const,
                    state: "running" as const,
                    attempt: 1,
                    retryCap: 2,
                    recoveryHistory: [],
                    eventKeys: [],
                  },
                ]
              : []),
          ],
        }),
        session,
      );
    await updateGoalChecklist(
      otherWorkspace,
      0,
      (current) => ({
        ...current,
        revision: 1,
        lanes: [
          {
            taskId: "task-c-unique",
            nativeRunId: "run-c",
            agent: "worker",
            authority: "writer",
            state: "running",
            attempt: 1,
            retryCap: 2,
            recoveryHistory: [],
            eventKeys: [],
          },
        ],
      }),
      sessionC,
    );

    const h = harness();
    const callsA: string[] = [];
    const callsB: string[] = [];
    const ctxA = context(cwd, "tui", callsA, [], sessionA);
    const ctxB = context(cwd, "tui", callsB, [], sessionB);
    const ctxC = context(otherWorkspace, "tui", [], [], sessionC);
    let componentA: { render(width: number): string[] } | undefined;
    let componentB: { render(width: number): string[] } | undefined;
    let componentC: { render(width: number): string[] } | undefined;
    const handleCallsA: string[] = [];
    const handleCallsB: string[] = [];
    const mount = (
      ctx: ReturnType<typeof context>,
      capture: (component: { render(width: number): string[] }) => void,
      handleCalls: string[],
    ) => {
      (ctx.ui as any).custom = (factory: any, options: any) => {
        capture(
          factory(
            { terminal: { columns: 140, rows: 30 }, requestRender() {} },
            {
              fg: (_color: string, value: string) => value,
              bold: (value: string) => value,
            },
            undefined,
            () => {},
          ),
        );
        options.onHandle({
          hide() {
            handleCalls.push("hide");
          },
          setHidden() {},
          focus() {},
          unfocus() {},
          isHidden: () => false,
          isFocused: () => false,
        });
        return new Promise(() => {});
      };
    };
    mount(ctxA, (component) => (componentA = component), handleCallsA);
    mount(ctxB, (component) => (componentB = component), handleCallsB);
    mount(ctxC, (component) => (componentC = component), []);

    await h.handlers.session_start({}, ctxA);
    await h.handlers.session_start({}, ctxB);
    await h.handlers.session_start({}, ctxC);
    assert.deepEqual(handleCallsA, [], "starting B must not tear down A");

    await h.events["subagent:async-started"]?.({
      runId: "run-b",
      sessionId: sessionB,
      agent: "worker",
      taskPreview: "B-only native work",
    });
    assert.doesNotMatch(componentA?.render(60).join("\n") ?? "", /B-only native work/);
    assert.match(componentB?.render(60).join("\n") ?? "", /B-only native work/);

    await h.events["subagent:control-event"]?.({
      runId: "run-a",
      sessionId: sessionA,
      workspace: sharedWorkspace,
      agent: "worker",
      message: "GOOD-SHARED-A",
    });
    assert.match(componentA?.render(60).join("\n") ?? "", /GOOD-SHARED-A/);
    assert.doesNotMatch(componentB?.render(60).join("\n") ?? "", /GOOD-SHARED-A/);

    await h.events["subagent:control-event"]?.({
      runId: "run-a",
      sessionId: sessionA,
      agent: "worker",
      message: "TOP-A-ONLY",
      modelContent: {
        runId: "run-b",
        agent: "nested-b",
        taskPreview: "NESTED-B-MODEL-CONTENT",
      },
    });
    assert.match(componentA?.render(60).join("\n") ?? "", /TOP-A-ONLY/);
    assert.doesNotMatch(
      `${componentA?.render(60).join("\n")}\n${componentB?.render(60).join("\n")}`,
      /NESTED-B-MODEL-CONTENT|nested-b/,
    );

    await h.events["subagent:control-event"]?.({
      runId: "run-a",
      sessionId: sessionA,
      agent: "worker",
      message: "TOP-A-WITH-AGGREGATE",
      results: [
        {
          runId: "run-b",
          sessionId: sessionB,
          agent: "nested-b",
          message: "BAD-NESTED-OWNER",
        },
      ],
    });
    assert.doesNotMatch(
      `${componentA?.render(60).join("\n")}\n${componentB?.render(60).join("\n")}`,
      /BAD-NESTED-OWNER/,
    );

    await h.events["subagent:control-event"]?.({
      runId: "run-a",
      sessionId: sessionB,
      agent: "worker",
      message: "contradictory ownership must fail closed",
    });
    assert.doesNotMatch(
      `${componentA?.render(60).join("\n")}\n${componentB?.render(60).join("\n")}`,
      /contradictory ownership must fail closed/,
    );

    await h.events["subagent:control-event"]?.({
      runId: "run-a",
      sessionId: sessionA,
      ownerSessionId: sessionB,
      agent: "worker",
      message: "BAD-SESSION",
    });
    const allBoards = () =>
      `${componentA?.render(60).join("\n")}\n${componentB?.render(60).join("\n")}\n${componentC?.render(60).join("\n")}`;
    assert.doesNotMatch(allBoards(), /BAD-SESSION/);
    await h.events["subagent:control-event"]?.({
      runId: "run-a",
      sessionId: sessionA,
      workspace: otherWorkspace,
      agent: "worker",
      message: "BAD-WORKSPACE",
    });
    assert.doesNotMatch(allBoards(), /BAD-WORKSPACE/);

    await h.events["subagent:control-event"]?.({
      runId: "duplicate-run",
      agent: "reviewer",
      message: "ambiguous must fail closed",
    });
    assert.doesNotMatch(
      `${componentA?.render(60).join("\n")}\n${componentB?.render(60).join("\n")}`,
      /ambiguous must fail closed/,
    );

    await h.handlers.session_shutdown({}, ctxA);
    assert.deepEqual(handleCallsA, ["hide"]);
    assert.deepEqual(handleCallsB, []);
    await h.events["subagent:async-complete"]?.({
      runId: "run-b",
      sessionId: sessionB,
      agent: "worker",
      taskPreview: "B survives A shutdown",
      ok: true,
    });
    assert.match(componentB?.render(60).join("\n") ?? "", /B survives A shutdown/);
    await h.handlers.session_shutdown({}, ctxB);
    await h.handlers.session_shutdown({}, ctxC);
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(otherWorkspace, { recursive: true, force: true });
  }
});

test("persistent dashboard catches startup rejection and permits a later startup", async () => {
  const cwd = await mkdtemp(
    join(tmpdir(), "pi-developer-dashboard-rejection-"),
  );
  try {
    const h = harness();
    const calls: string[] = [];
    const ctx = context(cwd, "tui", calls);
    (ctx.ui as any).custom = () => {
      calls.push("custom:reject");
      return Promise.reject(new Error("factory rejected"));
    };
    await h.handlers.session_start({}, ctx);
    await new Promise((resolve) => setImmediate(resolve));
    (ctx.ui as any).custom = () => {
      calls.push("custom:retry");
      return new Promise(() => {});
    };
    await h.commands["developer-board"].handler("show", ctx);
    assert.deepEqual(
      calls.filter((call) => call.startsWith("custom:")),
      ["custom:reject", "custom:retry"],
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("startup recovery failure renders blocked dashboard state", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-developer-dashboard-blocked-"));
  try {
    const path = taskLedgerPath(cwd, SESSION);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "{not valid JSON");
    const h = harness();
    const calls: string[] = [];
    const ctx = context(cwd, "tui", calls);
    let component: { render(width: number): string[] } | undefined;
    (ctx.ui as any).custom = (factory: any) => {
      component = factory(
        { terminal: { columns: 140, rows: 30 }, requestRender() {} },
        {
          fg: (_color: string, value: string) => value,
          bold: (value: string) => value,
        },
        undefined,
        () => {},
      );
      return new Promise(() => {});
    };
    await h.handlers.session_start({}, ctx);
    const rendered = component?.render(42) ?? [];
    assert.ok(rendered.some((line) => line.includes("STATE BLOCKED")));
    assert.ok(rendered.some((line) => line.includes("Task state blocked")));
    assert.equal(rendered.some((line) => line.includes("Goal blocked")), false);
    assert.equal(rendered.some((line) => line.includes("Goal idle")), false);
    assert.ok(calls.some((line) => line.includes("state blocked")));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("persistent dashboard excludes non-TUI sessions and hides stale captured handles", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-developer-dashboard-stale-"));
  try {
    const h = harness();
    const rpcCalls: string[] = [];
    await h.handlers.session_start({}, context(cwd, "rpc", rpcCalls));
    assert.equal(rpcCalls.includes("custom"), false);

    const tuiCalls: string[] = [];
    const ctx = context(cwd, "tui", tuiCalls);
    let capture: ((handle: any) => void) | undefined;
    (ctx.ui as any).custom = (_factory: any, options: any) => {
      tuiCalls.push("custom");
      capture = options.onHandle;
      return new Promise(() => {});
    };
    await h.handlers.session_start({}, ctx);
    assert.equal(tuiCalls.filter((call) => call === "custom").length, 1);
    await h.commands["developer-board"].handler("show", ctx);
    await h.handlers.session_shutdown({}, ctx);
    const staleCalls: string[] = [];
    capture?.({
      hide: () => staleCalls.push("hide"),
      setHidden() {},
      focus() {},
      unfocus() {},
      isHidden: () => false,
      isFocused: () => false,
    });
    assert.deepEqual(staleCalls, ["hide"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("developer-queue uses distinct UUID-backed request IDs within one timestamp", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-developer-board-uuid-"));
  try {
    const h = harness();
    const ctx = context(cwd, "rpc", []);
    const originalNow = Date.now;
    Date.now = () => 1_725_000_000_000;
    try {
      await Promise.all([
        h.commands["developer-queue"].handler("follow-up Continue first", ctx),
        h.commands["developer-queue"].handler("follow-up Continue second", ctx),
      ]);
    } finally {
      Date.now = originalNow;
    }
    const entries = (
      await (
        await import("../extensions/shared/task-manager.ts")
      ).readTaskLedger(cwd, SESSION)
    ).items;
    assert.equal(entries.length, 2);
    assert.equal(new Set(entries.map((entry) => entry.requestId)).size, 2);
    assert.ok(
      entries.every((entry) =>
        /^command-[a-z0-9]+-[0-9a-f-]{36}$/.test(entry.requestId),
      ),
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("forged workspace bindings block board mutations outside a canonical Git root", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-developer-board-binding-"));
  const outside = await mkdtemp(join(tmpdir(), "pi-developer-board-outside-"));
  execFileSync("git", ["init", "--quiet"], { cwd: outside });
  try {
    const h = harness();
    const ctx = context(
      cwd,
      "rpc",
      [],
      [
        {
          type: "custom",
          customType: "goal-workspace-binding",
          data: {
            version: 1,
            sessionId: SESSION,
            workspace: outside,
            requestId: "forged-request",
          },
        },
      ],
    );
    await assert.rejects(
      Promise.resolve(
        h.tools.developer_board.execute(
          "forged-binding",
          {
            action: "enqueue",
            requestId: "forged-binding",
            mode: "task",
            summary: "Must not escape",
          },
          undefined,
          undefined,
          ctx,
        ),
      ),
      /binding is invalid|Git/i,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("Developer Board ignores an active goal owned by another session", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-developer-board-session-isolation-"));
  const owner = "/tmp/pi-developer-board-owner.jsonl";
  const observer = "/tmp/pi-developer-board-observer.jsonl";
  const originalWrite = process.stdout.write;
  let printed = "";
  try {
    await writeNewGoal(cwd, "Owner session active goal", owner);
    const h = harness();
    const observerContext = context(cwd, "print", [], [], observer);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      printed += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    await h.handlers.session_start({}, observerContext);
    await h.commands["developer-board"].handler("status", observerContext);
    assert.match(printed, /No active goal|Planning work/);
    assert.doesNotMatch(printed, /Owner session active goal|foreign|blocked/i);
  } finally {
    process.stdout.write = originalWrite;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("print board commands emit visible session output instead of no-op notifications", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-developer-board-print-"));
  const originalWrite = process.stdout.write;
  let printed = "";
  try {
    const h = harness();
    process.stdout.write = ((chunk: string | Uint8Array) => {
      printed += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    await h.commands["developer-board"].handler(
      "status",
      context(cwd, "print", []),
    );
    assert.equal(h.outputs.length, 0);
    assert.match(printed, /No active goal or tracked ledger tasks/);
  } finally {
    process.stdout.write = originalWrite;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("RPC/text board fallback never invokes custom TUI and tool results stay structured", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-developer-board-rpc-"));
  try {
    const h = harness();
    const calls: string[] = [];
    const ctx = context(cwd, "rpc", calls);
    await h.commands["developer-board"].handler("open", ctx);
    assert.equal(calls.includes("custom"), false);
    assert.ok(calls.some((call) => /No active goal or tracked ledger tasks/.test(call)));

    const queued = (await h.tools.developer_board.execute(
      "queue",
      {
        action: "enqueue",
        requestId: "board-task",
        mode: "task",
        summary: "Implement board",
        dependsOn: [],
      },
      undefined,
      undefined,
      ctx,
    )) as {
      details: { item: { id: string; modeLabel: string }; summary: string };
    };
    assert.equal(queued.details.item.id, "board-task");
    assert.equal(queued.details.item.modeLabel, "Track as work");
    assert.match(queued.details.summary, /1 tracked ledger task; no active goal/);

    const listed = (await h.tools.developer_board.execute(
      "list",
      { action: "list" },
      undefined,
      undefined,
      ctx,
    )) as {
      details: { items: Array<{ id: string }>; progress: { total: number } };
    };
    assert.deepEqual(
      listed.details.items.map((entry) => entry.id),
      ["board-task"],
    );
    assert.deepEqual(listed.details.progress, { proven: 0, total: 0 });

    await h.tools.developer_board.execute(
      "queue-dependency-root",
      {
        action: "enqueue",
        requestId: "dependency-root",
        mode: "task",
        summary: "Dependency root",
      },
      undefined,
      undefined,
      ctx,
    );
    await h.tools.developer_board.execute(
      "queue-dependent-follow-up",
      {
        action: "enqueue",
        requestId: "dependent-follow-up",
        mode: "follow-up",
        summary: "Wait for dependency",
        dependsOn: ["dependency-root"],
      },
      undefined,
      undefined,
      ctx,
    );
    await assert.rejects(
      Promise.resolve(
        h.tools.developer_board.execute(
          "attempt-too-early",
          { action: "attempt", itemId: "dependent-follow-up" },
          undefined,
          undefined,
          ctx,
        ),
      ),
      /dependenc|not ready/i,
    );
    assert.deepEqual(h.sent, []);
    await h.tools.developer_board.execute(
      "handle-dependency",
      {
        action: "reconcile",
        itemId: "dependency-root",
        reconciliation: "handled",
        reason: "Dependency proof accepted",
      },
      undefined,
      undefined,
      ctx,
    );
    await h.tools.developer_board.execute(
      "attempt-after-dependency",
      { action: "attempt", itemId: "dependent-follow-up" },
      undefined,
      undefined,
      ctx,
    );

    await h.tools.developer_board.execute(
      "queue-follow-up",
      {
        action: "enqueue",
        requestId: "board-follow-up",
        mode: "follow-up",
        summary: "Continue after current work",
      },
      undefined,
      undefined,
      ctx,
    );
    await h.tools.developer_board.execute(
      "attempt-follow-up",
      { action: "attempt", itemId: "board-follow-up" },
      undefined,
      undefined,
      ctx,
    );
    assert.deepEqual(h.sent, [
      {
        message: "Wait for dependency",
        options: { deliverAs: "followUp" },
      },
      {
        message: "Continue after current work",
        options: { deliverAs: "followUp" },
      },
    ]);

    await assert.rejects(
      Promise.resolve(
        h.tools.developer_board.execute(
          "control-with-asserted-confirmation",
          {
            action: "enqueue",
            requestId: "board-control",
            mode: "control",
            summary: "Stop current work",
            target: "goal:current",
            confirmed: true,
          },
          undefined,
          undefined,
          ctx,
        ),
      ),
      /not confirmed/i,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
