import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { goalStatePath } from "../extensions/shared/continuation.ts";
import {
  appendGoalTasks,
  artifactDigest,
  contentAddressedArtifact,
  createGoalDocument,
  materializeGoalArtifact,
  readGoalChecklist,
  readGoalSnapshot,
  updateGoalFields,
  withGoalMutationFence,
  writeNewGoal,
} from "../extensions/goal/state.ts";

const GOAL_SESSION = "/tmp/goal-state-session.jsonl";

test("new goals require a stable owning Pi session", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-owner-"));
  try {
    await assert.rejects(
      writeNewGoal(cwd, "Do not create ownerless state", ""),
      /stable Pi session identity/,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("sessions own independent active goals and CAS revisions in one workspace", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-session-scope-"));
  const firstSession = "/tmp/goal-session-first.jsonl";
  const secondSession = "/tmp/goal-session-second.jsonl";
  try {
    assert.notEqual(
      goalStatePath(cwd, firstSession),
      goalStatePath(cwd, secondSession),
    );
    const first = await writeNewGoal(cwd, "First session goal", firstSession);
    const second = await writeNewGoal(cwd, "Second session goal", secondSession);

    await updateGoalFields(cwd, first.revision, {
      phase: "research",
      last_reason: "first session only",
    }, firstSession);
    await updateGoalFields(cwd, second.revision, {
      phase: "plan",
      last_reason: "second session only",
    }, secondSession);

    const firstCurrent = await readGoalSnapshot(cwd, firstSession);
    const secondCurrent = await readGoalSnapshot(cwd, secondSession);
    assert.equal(firstCurrent.originalRequest, "First session goal");
    assert.equal(firstCurrent.phase, "research");
    assert.equal(secondCurrent.originalRequest, "Second session goal");
    assert.equal(secondCurrent.phase, "plan");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("new goal persists original input and machine phase before work", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-state-"));
  try {
    const snapshot = await writeNewGoal(cwd, "Ship the exact requested feature", GOAL_SESSION);
    assert.equal(snapshot.status, "active");
    assert.equal(snapshot.phase, "intake");
    assert.equal(snapshot.revision, 1);
    assert.equal(snapshot.originalRequest, "Ship the exact requested feature");
    assert.equal(snapshot.fields.state_version, "2");
    assert.equal(snapshot.fields.plan_approved, "false");
    assert.equal(snapshot.fields.prompt_council, "optional");
    assert.equal(snapshot.fields.review_mode, "final-only");
    assert.equal(snapshot.fields.review_round, "0");
    assert.equal(snapshot.fields.double_check_started, "false");
    assert.match(snapshot.fields.original_request_sha256, /^[0-9a-f]{64}$/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("replacing a terminal goal resets stale checklist projections", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-reset-projections-"));
  try {
    const first = await writeNewGoal(cwd, "First goal", GOAL_SESSION);
    await appendGoalTasks(
      cwd,
      0,
      [
        {
          id: "old-task",
          text: "Old terminal task",
          priority: "MUST",
          source: "original",
          allowedPaths: ["src/**"],
        },
      ],
      GOAL_SESSION,
    );
    await updateGoalFields(
      cwd,
      first.revision,
      { status: "cleared", last_reason: "replace fixture" },
      GOAL_SESSION,
    );
    const second = await writeNewGoal(cwd, "Second goal", GOAL_SESSION);
    assert.equal(second.originalRequest, "Second goal");
    assert.deepEqual(await readGoalChecklist(cwd, GOAL_SESSION), {
      schemaVersion: 1,
      revision: 0,
      items: [],
      lanes: [],
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("goal updates are compare-and-swap and preserve the contract", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-cas-"));
  try {
    await writeNewGoal(cwd, "Preserve me", GOAL_SESSION);
    const next = await updateGoalFields(cwd, 1, {
      phase: "research",
      last_gate: "contract_ready",
    }, GOAL_SESSION);
    assert.equal(next.revision, 2);
    assert.equal(next.phase, "research");
    assert.equal(next.originalRequest, "Preserve me");
    await assert.rejects(
      updateGoalFields(cwd, 1, { phase: "prompt" }, GOAL_SESSION),
      /Stale goal revision/,
    );
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).phase, "research");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("concurrent state updates serialize and reject a stale writer", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-concurrent-"));
  try {
    await writeNewGoal(cwd, "Serialize updates", GOAL_SESSION);
    const results = await Promise.allSettled([
      updateGoalFields(cwd, 1, { last_reason: "writer one" }, GOAL_SESSION),
      updateGoalFields(cwd, 1, { last_reason: "writer two" }, GOAL_SESSION),
    ]);
    assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
    assert.equal(results.filter((item) => item.status === "rejected").length, 1);
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).revision, 2);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("checklist additions are append-only and idempotent", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-checklist-"));
  try {
    const task = {
      id: "task-1",
      text: "Implement the runtime hook",
      priority: "MUST" as const,
      source: "original" as const,
      allowedPaths: ["src/**"],
    };
    await writeNewGoal(cwd, "Track immutable tasks", GOAL_SESSION);
    const first = await appendGoalTasks(cwd, 0, [task], GOAL_SESSION);
    assert.equal(first.revision, 1);
    assert.equal(first.items.length, 1);
    const duplicate = await appendGoalTasks(cwd, 1, [task], GOAL_SESSION);
    assert.equal(duplicate.items.length, 1);
    await assert.rejects(
      appendGoalTasks(
        cwd,
        2,
        [{ ...task, text: "Rewrite accepted history" }],
        GOAL_SESSION,
      ),
      /immutable/,
    );
    assert.equal(
      (await readGoalChecklist(cwd, GOAL_SESSION)).items[0]?.text,
      task.text,
    );
    await assert.rejects(
      appendGoalTasks(
        cwd,
        2,
        [
          {
            ...task,
            id: "task-unscoped",
            allowedPaths: [],
          },
        ],
        GOAL_SESSION,
      ),
      /requires at least one allowed path/,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("prompt artifacts are content addressed", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-artifact-"));
  try {
    await mkdir(join(cwd, "artifacts"), { recursive: true });
    const temporary = join(cwd, "artifacts/task.md");
    await writeFile(temporary, "exact prompt bytes");
    const digest = await artifactDigest(temporary);
    const addressed = join(cwd, `artifacts/task-${digest}.md`);
    await writeFile(addressed, await readFile(temporary));
    assert.equal(contentAddressedArtifact(addressed, digest), true);
    await writeFile(addressed, "mutated bytes");
    assert.notEqual(await artifactDigest(addressed), digest);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("stable artifact digests support large runtime-materialized evidence", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-large-artifact-digest-"));
  try {
    await writeNewGoal(cwd, "Verify a large runtime artifact", GOAL_SESSION);
    const content = "x".repeat(64 * 1024 * 1024 + 1);
    const materialized = await materializeGoalArtifact(
      cwd,
      GOAL_SESSION,
      "large-proof",
      { content },
    );
    assert.equal(
      await artifactDigest(join(cwd, materialized.artifact)),
      materialized.digest,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("existing goal artifact bytes must match their content address", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-artifact-integrity-"));
  try {
    await writeNewGoal(cwd, "Verify artifacts", GOAL_SESSION);
    const first = await materializeGoalArtifact(cwd, GOAL_SESSION, "proof", {
      content: "verified bytes",
    });
    await writeFile(join(cwd, first.artifact), "different bytes");
    await assert.rejects(
      materializeGoalArtifact(cwd, GOAL_SESSION, "proof", {
        content: "verified bytes",
      }),
      /does not match its content address/,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("retired goal fences stop lock-protected and artifact commits after awaits", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-retired-fence-"));
  try {
    const initial = await writeNewGoal(cwd, "Fence every commit", GOAL_SESSION);
    let lockChecks = 0;
    await assert.rejects(
      withGoalMutationFence(
        () => ++lockChecks < 2,
        () =>
          updateGoalFields(
            cwd,
            initial.revision,
            { last_reason: "must not publish" },
            GOAL_SESSION,
          ),
      ),
      /fenced by a retired live session/,
    );
    assert.equal((await readGoalSnapshot(cwd, GOAL_SESSION)).revision, initial.revision);

    let artifactChecks = 0;
    await assert.rejects(
      withGoalMutationFence(
        () => ++artifactChecks < 2,
        () =>
          materializeGoalArtifact(cwd, GOAL_SESSION, "proof", {
            content: "late bytes",
          }),
      ),
      /fenced by a retired live session/,
    );
    const stateDir = join(cwd, ".pi", "goal", "sessions");
    const files = await readFile(join(stateDir, "index.json"), "utf8").catch(
      () => "",
    );
    assert.equal(files, "", "artifact publication must not create a durable receipt");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("empty goal directives are rejected", () => {
  assert.throws(() => createGoalDocument("   "), /non-empty/);
});
