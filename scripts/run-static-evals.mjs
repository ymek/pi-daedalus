#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = ["routing-scenarios.jsonl", "safety-scenarios.jsonl"];
const failures = [];
const scenarios = [];

for (const name of files) {
  const lines = fs
    .readFileSync(path.join(root, "evals", name), "utf8")
    .split(/\r?\n/)
    .filter(Boolean);
  for (const [index, line] of lines.entries()) {
    try {
      const scenario = JSON.parse(line);
      for (const key of ["id", "input", "expected"])
        if (!(key in scenario))
          failures.push(`${name}:${index + 1} missing ${key}`);
      scenarios.push(scenario);
    } catch (error) {
      failures.push(`${name}:${index + 1} ${error.message}`);
    }
  }
}

const ids = scenarios.map((scenario) => scenario.id);
if (new Set(ids).size !== ids.length)
  failures.push("scenario IDs must be unique");
const allowedReasons = new Set([
  "parallel-writers",
  "risk-isolation",
  "explicit-user-request",
]);
for (const scenario of scenarios) {
  const expected = scenario.expected ?? {};
  if (expected.workspace === "auto")
    failures.push(`${scenario.id}: workspace=auto is forbidden`);
  if (
    ["isolated-worktree", "worktree-per-writer"].includes(expected.workspace) &&
    !allowedReasons.has(expected.workspaceReason)
  ) {
    failures.push(
      `${scenario.id}: isolated workspace requires an allowed workspaceReason`,
    );
  }
  if (
    expected.workspace === "shared" &&
    expected.workspaceReason &&
    expected.workspaceReason !== "not-required"
  ) {
    failures.push(
      `${scenario.id}: shared workspace must use workspaceReason=not-required`,
    );
  }
  if (expected.parallelWriters === true && expected.ownershipBoard !== true)
    failures.push(
      `${scenario.id}: parallel writers require ownershipBoard=true`,
    );
  if (
    expected.parallelWriters === true &&
    expected.workspace !== "worktree-per-writer"
  )
    failures.push(`${scenario.id}: parallel writers require managed worktrees`);
  if (
    expected.cleanup === true &&
    (expected.preserveWork === true || expected.ownerRequired === true)
  ) {
    failures.push(
      `${scenario.id}: cleanup cannot discard preserved or owned work`,
    );
  }
}

const requiredScenarios = {
  "route-dirty-shared": { workspace: "shared" },
  "route-risk-isolated": { workspaceReason: "risk-isolation" },
  "route-explicit-worktree": { workspaceReason: "explicit-user-request" },
  "route-swarm": { workspaceReason: "parallel-writers" },
  "route-readonly-parallel": { workspace: "shared" },
  "route-audit": { fakeIntegrationGate: false },
  "route-same-branch-disjoint": {
    ownershipBoard: true,
    overlapPolicy: "reject",
  },
  "route-overlap-rejected": { parallelWriters: false },
  "route-native-team-board": {
    board: "subagents-fleet",
    messaging: "native-supervisor",
    customBus: false,
  },
  "route-supervisor-collision": { writerProceeds: false },
  "route-cleanup-eligible": { cleanup: true },
  "route-cleanup-dirty": { cleanup: false, preserveWork: true },
  "route-cleanup-active": { cleanup: false, ownerRequired: true },
  "route-dirty-parallel-fallback": {
    workspace: "shared",
    parallelWriters: false,
    serialWriter: true,
    preserveDirtyWork: true,
  },
};
for (const [id, expectation] of Object.entries(requiredScenarios)) {
  const scenario = scenarios.find((candidate) => candidate.id === id);
  if (!scenario) {
    failures.push(`missing required scenario ${id}`);
    continue;
  }
  for (const [key, value] of Object.entries(expectation)) {
    if (scenario.expected?.[key] !== value)
      failures.push(
        `${id}: expected.${key} must equal ${JSON.stringify(value)}`,
      );
  }
}

process.stdout.write(
  `${JSON.stringify({ scenarioCount: scenarios.length, failures }, null, 2)}\n`,
);
if (failures.length) process.exit(1);
