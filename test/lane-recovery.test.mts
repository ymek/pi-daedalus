import assert from "node:assert/strict";
import test from "node:test";
import { reduceLaneEvent } from "../extensions/conductor/lane-reducer.ts";
import type { GoalChecklist } from "../extensions/goal/state.ts";

function checklist(): GoalChecklist {
  return {
    schemaVersion: 1,
    revision: 1,
    items: [
      {
        id: "task-1",
        text: "Implement one isolated lane",
        priority: "MUST",
        source: "original",
        addedInVersion: 1,
        status: "UNKNOWN",
        evidenceRevision: -1,
        allowedPaths: ["src/**"],
      },
    ],
    lanes: [],
  };
}

test("duplicate native lane events are idempotent", () => {
  const started = reduceLaneEvent(checklist(), {
    eventKey: "event-1",
    taskId: "task-1",
    type: "started",
    nativeRunId: "run-1",
    agent: "software-implementer",
    authority: "writer",
    leaseId: "lease-1",
    worktree: "/tmp/worktree",
    branch: "lane/task-1",
    model: "openai-codex/gpt-5.6-terra",
    thinking: "high",
  });
  assert.equal(started.lanes[0]?.attempt, 1);
  assert.deepEqual(reduceLaneEvent(started, {
    eventKey: "event-1",
    taskId: "task-1",
    type: "started",
    nativeRunId: "run-1",
    agent: "software-implementer",
    authority: "writer",
    leaseId: "lease-1",
  }), started);
});

test("owned writer resumes before relaunch and must transfer its lease", () => {
  const started = reduceLaneEvent(checklist(), {
    eventKey: "start",
    taskId: "task-1",
    type: "started",
    nativeRunId: "run-1",
    agent: "software-implementer",
    authority: "writer",
    leaseId: "lease-1",
  });
  assert.throws(
    () =>
      reduceLaneEvent(started, {
        eventKey: "stale-attention",
        taskId: "task-1",
        type: "attention",
        nativeRunId: "older-run",
      }),
    /must match the lane's current native run ID/i,
  );
  const attention = reduceLaneEvent(started, {
    eventKey: "attention",
    taskId: "task-1",
    type: "attention",
    nativeRunId: "run-1",
  });
  const resume = reduceLaneEvent(attention, {
    eventKey: "resume",
    taskId: "task-1",
    type: "retry-planned",
    recovery: "resume",
  });
  assert.equal(resume.lanes[0]?.recovery, "resume");
  assert.equal(resume.lanes[0]?.leaseId, "lease-1");
  assert.throws(
    () =>
      reduceLaneEvent(attention, {
        eventKey: "bad-relaunch",
        taskId: "task-1",
        type: "retry-planned",
        recovery: "relaunch",
      }),
    /steer\/resume attempt/,
  );
  assert.throws(
    () =>
      reduceLaneEvent(attention, {
        eventKey: "premature-relaunch",
        taskId: "task-1",
        type: "retry-planned",
        recovery: "relaunch",
        releaseLease: true,
      }),
    /steer\/resume attempt/,
  );
  const resumeFailed = reduceLaneEvent(resume, {
    eventKey: "resume-failed",
    taskId: "task-1",
    type: "failed",
    nativeRunId: "run-1",
    failureClass: "provider",
  });
  assert.throws(
    () =>
      reduceLaneEvent(resumeFailed, {
        eventKey: "lease-not-released",
        taskId: "task-1",
        type: "retry-planned",
        recovery: "relaunch",
      }),
    /lease must be released/,
  );
  const relaunch = reduceLaneEvent(resumeFailed, {
    eventKey: "relaunch",
    taskId: "task-1",
    type: "retry-planned",
    recovery: "relaunch",
    releaseLease: true,
  });
  assert.equal(relaunch.lanes[0]?.leaseId, undefined);
});

test("failed acceptance requires a fresh prompt and high thinking", () => {
  const initial = checklist();
  initial.items[0] = {
    ...initial.items[0],
    promptArtifact: ".pi/goal/sessions/current/artifacts/prompt-old.md",
    promptDigest: "a".repeat(64),
  };
  const started = reduceLaneEvent(initial, {
    eventKey: "start",
    taskId: "task-1",
    type: "started",
    nativeRunId: "run-1",
    agent: "software-implementer",
    authority: "read-only",
    thinking: "medium",
  });
  const failed = reduceLaneEvent(started, {
    eventKey: "failed",
    taskId: "task-1",
    type: "failed",
    nativeRunId: "run-1",
    failureClass: "acceptance",
  });
  assert.throws(
    () =>
      reduceLaneEvent(failed, {
        eventKey: "weak-retry",
        taskId: "task-1",
        type: "retry-planned",
        recovery: "relaunch",
        thinking: "medium",
        promptArtifact: ".pi/goal/sessions/current/artifacts/prompt-old.md",
        promptDigest: "a".repeat(64),
      }),
    /high thinking and a new content-addressed task prompt/,
  );
  const revised = {
    ...failed,
    items: failed.items.map((item) => ({
      ...item,
      promptArtifact: ".pi/goal/sessions/current/artifacts/prompt-new.md",
      promptDigest: "b".repeat(64),
    })),
  };
  const retry = reduceLaneEvent(revised, {
    eventKey: "strong-retry",
    taskId: "task-1",
    type: "retry-planned",
    recovery: "relaunch",
    thinking: "high",
    promptArtifact: ".pi/goal/sessions/current/artifacts/prompt-new.md",
    promptDigest: "b".repeat(64),
  });
  assert.equal(retry.lanes[0]?.state, "retry-planned");
  assert.equal(retry.lanes[0]?.thinking, "high");
  assert.throws(
    () =>
      reduceLaneEvent(retry, {
        eventKey: "accept-before-restart",
        taskId: "task-1",
        type: "accepted",
        nativeRunId: "run-1",
      }),
    /Only nonfailed running, attention, or successful terminal lanes/i,
  );
});

test("lane acceptance is bound to the dispatched prompt and source revision", () => {
  const base = checklist();
  base.items[0] = {
    ...base.items[0],
    promptArtifact: ".pi/goal/sessions/current/artifacts/prompt.md",
    promptDigest: "c".repeat(64),
  };
  const started = reduceLaneEvent(base, {
    eventKey: "start",
    taskId: "task-1",
    type: "started",
    nativeRunId: "run-1",
    agent: "software-implementer",
    authority: "read-only",
  });
  assert.throws(
    () =>
      reduceLaneEvent(started, {
        eventKey: "wrong-run-acceptance",
        taskId: "task-1",
        type: "accepted",
        nativeRunId: "older-run",
      }),
    /Accepted native run ID must match/i,
  );
  assert.throws(
    () =>
      reduceLaneEvent(started, {
        eventKey: "spoofed-acceptance",
        taskId: "task-1",
        type: "accepted",
        nativeRunId: "run-1",
        acceptedRevision: 3,
        handoffArtifact: "handoff.json",
        promptArtifact: ".pi/goal/sessions/current/artifacts/other.md",
        promptDigest: "d".repeat(64),
      }),
    /exact dispatched prompt receipt/,
  );
  const accepted = reduceLaneEvent(started, {
    eventKey: "accepted",
    taskId: "task-1",
    type: "accepted",
    nativeRunId: "run-1",
    acceptedRevision: 3,
    handoffArtifact: "handoff.json",
    promptArtifact: ".pi/goal/sessions/current/artifacts/prompt.md",
    promptDigest: "c".repeat(64),
  });
  assert.equal(accepted.lanes[0]?.state, "accepted");
  assert.equal(accepted.lanes[0]?.acceptedRevision, 3);
  assert.equal(
    reduceLaneEvent(accepted, {
      eventKey: "delayed-failure",
      taskId: "task-1",
      type: "failed",
      nativeRunId: "run-1",
      failureClass: "late-provider-event",
    }),
    accepted,
  );
});

test("provider failure changes only the affected lane while its sibling runs", () => {
  const base = checklist();
  base.items.push({
    id: "task-2",
    text: "Keep sibling running",
    priority: "MUST",
    source: "original",
    addedInVersion: 1,
    status: "UNKNOWN",
    evidenceRevision: -1,
    allowedPaths: ["test/**"],
  });
  let state = reduceLaneEvent(base, {
    eventKey: "start-1",
    taskId: "task-1",
    type: "started",
    nativeRunId: "run-1",
    agent: "reviewer",
    authority: "read-only",
  });
  state = reduceLaneEvent(state, {
    eventKey: "start-2",
    taskId: "task-2",
    type: "started",
    nativeRunId: "run-2",
    agent: "reviewer",
    authority: "read-only",
  });
  state = reduceLaneEvent(state, {
    eventKey: "failed-1",
    taskId: "task-1",
    type: "failed",
    nativeRunId: "run-1",
    failureClass: "quota",
  });
  assert.equal(state.lanes.find((lane) => lane.taskId === "task-1")?.state, "failed");
  assert.equal(state.lanes.find((lane) => lane.taskId === "task-2")?.state, "running");
  assert.equal(state.lanes.find((lane) => lane.taskId === "task-2")?.attempt, 1);
});

test("retry exhaustion becomes terminal and never restarts siblings", () => {
  let state = reduceLaneEvent(checklist(), {
    eventKey: "start",
    taskId: "task-1",
    type: "started",
    nativeRunId: "run-1",
    agent: "reviewer",
    authority: "read-only",
    retryCap: 1,
  });
  state = reduceLaneEvent(state, {
    eventKey: "failed",
    taskId: "task-1",
    type: "failed",
    nativeRunId: "run-1",
    failureClass: "provider",
  });
  state = reduceLaneEvent(state, {
    eventKey: "retry",
    taskId: "task-1",
    type: "retry-planned",
    recovery: "resume",
  });
  assert.equal(state.lanes[0]?.state, "terminal");
  assert.equal(state.lanes[0]?.failureClass, "retry-cap-exhausted");
  assert.equal(state.lanes.length, 1);
  assert.throws(
    () =>
      reduceLaneEvent(state, {
        eventKey: "restart-terminal-failure",
        taskId: "task-1",
        type: "started",
        nativeRunId: "run-2",
        agent: "reviewer",
        authority: "read-only",
      }),
    /existing terminal lane requires an approved relaunch/i,
  );
  assert.throws(
    () =>
      reduceLaneEvent(state, {
        eventKey: "retry-terminal-failure",
        taskId: "task-1",
        type: "retry-planned",
        recovery: "relaunch",
      }),
    /terminal lane cannot enter retry-planned/i,
  );
  assert.throws(
    () =>
      reduceLaneEvent(state, {
        eventKey: "forged-acceptance",
        taskId: "task-1",
        type: "accepted",
        nativeRunId: "run-1",
      }),
    /Only nonfailed running, attention, or successful terminal lanes/i,
  );
});
