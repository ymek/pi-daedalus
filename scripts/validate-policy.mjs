#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
let policy = {};
try {
  policy = JSON.parse(
    fs.readFileSync(
      path.join(root, "policies", "engineering-policy.example.json"),
      "utf8",
    ),
  );
} catch (error) {
  failures.push(`engineering policy is invalid JSON: ${error.message}`);
}

if (policy.version !== 2) failures.push("engineering policy version must be 2");
if (policy.orchestration?.kernel !== "pi-subagents")
  failures.push("pi-subagents must be sole kernel");
if (policy.orchestration?.nestedDelegation !== false)
  failures.push("nested delegation must be false");
if (policy.orchestration?.nestedSwarm !== false)
  failures.push("nested swarm must be false");
if (policy.orchestration?.defaultEnclosingMission !== false)
  failures.push("lean default workflows must not create enclosing missions");
if (policy.orchestration?.nestedChildMissions !== false)
  failures.push("nested child missions must be false");
if (policy.workspace?.default !== "shared")
  failures.push("shared workspace must be the default");
if (policy.workspace?.dirtyRepositoryForcesWorktree !== false)
  failures.push("dirty state alone must not force a worktree");
if (policy.workspace?.laneBoardRequired !== true)
  failures.push("parallel writers require a lane board");
if (policy.workspace?.parallelWritersRequireWorktrees !== true)
  failures.push("parallel writers must require managed worktrees");
if (policy.workspace?.dirtyParallelFallback !== "serial-shared-writer")
  failures.push(
    "dirty parallel work must downgrade to one serial shared writer",
  );
if (policy.workspace?.teamBoard !== "subagents-fleet")
  failures.push("FleetView must be the live team board");
if (policy.workspace?.messaging !== "native-supervisor")
  failures.push("native supervisor messaging must be authoritative");
if (
  policy.workspace?.preserveDirtyWorktrees !== true ||
  policy.workspace?.cleanupAuthority !== "parent" ||
  policy.workspace?.managedCleanupRuntime !== "pi-subagents"
)
  failures.push("worktree cleanup authority/preservation mismatch");
if (policy.workspace?.singleIntegrator !== "software-worktree-integrator")
  failures.push("serial integrator mismatch");
const reasons = new Set(policy.workspace?.allowedWorktreeReasons ?? []);
for (const reason of [
  "parallel-writers",
  "risk-isolation",
  "explicit-user-request",
]) {
  if (!reasons.has(reason)) failures.push(`missing worktree reason ${reason}`);
}
if (
  !policy.validation?.freshReviewerRequired ||
  !policy.validation?.aggregateDoubleCheckRequired
) {
  failures.push("fresh review/final double-check required");
}
for (const action of [
  "deploy",
  "publish",
  "push",
  "force-git",
  "destructive-delete",
  "production-data-write",
  "credential-change",
  "external-message",
  "purchase",
  "trade",
]) {
  if (!policy.approval?.alwaysRequireExplicitApproval?.includes(action))
    failures.push(`missing hard gate ${action}`);
}
process.stdout.write(
  `${JSON.stringify({ failures, profile: policy.profile }, null, 2)}\n`,
);
if (failures.length) process.exit(1);
