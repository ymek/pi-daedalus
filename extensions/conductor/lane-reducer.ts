import type { GoalChecklist, GoalLane } from "../goal/state.ts";

export type LaneEvent = {
  eventKey: string;
  taskId: string;
  type:
    | "started"
    | "attention"
    | "failed"
    | "retry-planned"
    | "accepted"
    | "terminal";
  nativeRunId?: string;
  agent?: string;
  authority?: "read-only" | "writer";
  leaseId?: string;
  releaseLease?: boolean;
  worktree?: string;
  branch?: string;
  model?: string;
  thinking?: "low" | "medium" | "high";
  retryCap?: number;
  failureClass?: string;
  recovery?: "steer" | "resume" | "relaunch";
  handoffArtifact?: string;
  acceptedRevision?: number;
  promptArtifact?: string;
  promptDigest?: string;
};

function nextEventKeys(lane: GoalLane | undefined, key: string): string[] {
  return [...new Set([...(lane?.eventKeys ?? []), key])].slice(-100);
}

export function reduceLaneEvent(
  checklist: GoalChecklist,
  event: LaneEvent,
): GoalChecklist {
  if (!event.eventKey || !event.taskId)
    throw new Error("Lane events require eventKey and taskId.");
  const task = checklist.items.find((item) => item.id === event.taskId);
  if (!task) throw new Error(`Unknown goal task: ${event.taskId}.`);
  const index = checklist.lanes.findIndex(
    (lane) => lane.taskId === event.taskId,
  );
  const current = index >= 0 ? checklist.lanes[index] : undefined;
  if (current?.eventKeys.includes(event.eventKey)) return checklist;
  if (
    event.type === "started" &&
    current?.state === "running" &&
    event.nativeRunId === current.nativeRunId
  ) {
    const lanes = [...checklist.lanes];
    lanes[index] = {
      ...current,
      eventKeys: nextEventKeys(current, event.eventKey),
    };
    return { ...checklist, revision: checklist.revision + 1, lanes };
  }

  let next: GoalLane;
  if (event.type === "started") {
    if (!event.nativeRunId || !event.agent || !event.authority)
      throw new Error(
        "A started lane requires native run, agent, and authority.",
      );
    if (current?.authority === "writer" && current.leaseId)
      throw new Error(`Writer lease is already active for ${event.taskId}.`);
    if (
      current &&
      !(current.state === "retry-planned" && current.recovery === "relaunch")
    )
      throw new Error(
        `An existing ${current.state} lane requires an approved relaunch before another native run can start.`,
      );
    if (event.authority === "writer" && !event.leaseId)
      throw new Error("Writer lanes require an ownership lease.");
    next = {
      taskId: event.taskId,
      nativeRunId: event.nativeRunId,
      agent: event.agent,
      authority: event.authority,
      state: "running",
      attempt: (current?.attempt ?? 0) + 1,
      retryCap: event.retryCap ?? current?.retryCap ?? 2,
      ...(event.leaseId ? { leaseId: event.leaseId } : {}),
      ...(event.worktree ? { worktree: event.worktree } : {}),
      ...(event.branch ? { branch: event.branch } : {}),
      ...(event.model ? { model: event.model } : {}),
      ...(event.thinking ? { thinking: event.thinking } : {}),
      ...(task.promptArtifact ? { promptArtifact: task.promptArtifact } : {}),
      ...(task.promptDigest ? { promptDigest: task.promptDigest } : {}),
      recoveryHistory: current?.recoveryHistory ?? [],
      eventKeys: nextEventKeys(current, event.eventKey),
    };
  } else {
    if (!current) throw new Error(`Lane ${event.taskId} has not started.`);
    next = { ...current, eventKeys: nextEventKeys(current, event.eventKey) };
    if (
      ["attention", "failed"].includes(event.type) &&
      current.nativeRunId &&
      event.nativeRunId !== current.nativeRunId
    )
      throw new Error(
        `${event.type} native run ID must match the lane's current native run ID.`,
      );
    if (event.type === "attention") {
      // Native control notices are informational only after a lane has failed
      // or completed. Reopening those states would let a delayed completion
      // become fresh terminal evidence.
      if (current.state === "running") next.state = "attention";
      else return checklist;
    }
    if (event.type === "failed") {
      if (!["running", "attention", "retry-planned"].includes(current.state))
        return checklist;
      next.state = "failed";
      next.failureClass = event.failureClass ?? "unknown";
    }
    if (event.type === "retry-planned") {
      if (!["attention", "failed"].includes(current.state))
        throw new Error(
          `A ${current.state} lane cannot enter retry-planned recovery.`,
        );
      if (!event.recovery)
        throw new Error("Retry planning requires a recovery method.");
      if (current.attempt >= current.retryCap) {
        next.state = "terminal";
        next.failureClass = "retry-cap-exhausted";
      } else {
        if (
          event.recovery === "relaunch" &&
          current.authority === "writer" &&
          !current.recoveryHistory.some((item) =>
            ["steer", "resume"].includes(item),
          )
        )
          throw new Error(
            "Owned writer relaunch requires a recorded steer/resume attempt first.",
          );
        if (
          event.recovery === "relaunch" &&
          current.authority === "writer" &&
          current.leaseId &&
          !event.releaseLease
        )
          throw new Error("Writer lease must be released before relaunch.");
        if (current.failureClass === "acceptance") {
          const freshPrompt =
            event.thinking === "high" &&
            Boolean(event.promptArtifact && event.promptDigest) &&
            event.promptArtifact === task.promptArtifact &&
            event.promptDigest === task.promptDigest &&
            event.promptDigest !== current.promptDigest;
          if (!freshPrompt)
            throw new Error(
              "Failed acceptance requires high thinking and a new content-addressed task prompt.",
            );
        }
        next.state = "retry-planned";
        next.recovery = event.recovery;
        next.recoveryHistory = [
          ...current.recoveryHistory,
          event.recovery,
        ].slice(-10);
        if (event.releaseLease) delete next.leaseId;
        if (event.thinking) next.thinking = event.thinking;
        if (event.promptArtifact) next.promptArtifact = event.promptArtifact;
        if (event.promptDigest) next.promptDigest = event.promptDigest;
      }
    }
    if (event.type === "accepted") {
      if (
        current.nativeRunId &&
        event.nativeRunId !== current.nativeRunId
      )
        throw new Error(
          "Accepted native run ID must match the lane's current native run ID.",
        );
      if (
        !["running", "attention", "terminal"].includes(current.state) ||
        Boolean(current.failureClass)
      )
        throw new Error(
          "Only nonfailed running, attention, or successful terminal lanes can become accepted handoffs.",
        );
      if (
        event.acceptedRevision === undefined ||
        !event.handoffArtifact ||
        !event.promptArtifact ||
        !event.promptDigest ||
        event.promptArtifact !== task.promptArtifact ||
        event.promptDigest !== task.promptDigest ||
        event.promptArtifact !== current.promptArtifact ||
        event.promptDigest !== current.promptDigest
      )
        throw new Error(
          "Accepted lanes require handoff, source revision, and the exact dispatched prompt receipt.",
        );
      next.state = "accepted";
      next.acceptedRevision = event.acceptedRevision;
      next.handoffArtifact = event.handoffArtifact;
      delete next.leaseId;
    }
    if (event.type === "terminal") {
      if (!["running", "attention"].includes(current.state))
        throw new Error(
          `A ${current.state} native lane cannot transition to terminal completion.`,
        );
      if (
        !event.nativeRunId ||
        !next.nativeRunId ||
        event.nativeRunId !== next.nativeRunId
      )
        throw new Error(
          "Terminal native run ID must match the lane's started native run ID.",
        );
      next.state = "terminal";
      next.failureClass = event.failureClass ?? next.failureClass;
      delete next.leaseId;
    }
  }

  const lanes = [...checklist.lanes];
  if (index >= 0) lanes[index] = next;
  else lanes.push(next);
  return { ...checklist, revision: checklist.revision + 1, lanes };
}
