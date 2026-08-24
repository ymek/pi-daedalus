#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

function records(root) {
  const text = git(root, ["worktree", "list", "--porcelain"]);
  return text
    .split("\n\n")
    .filter(Boolean)
    .map((block) =>
      Object.fromEntries(
        block.split("\n").map((line) => {
          const [key, ...value] = line.split(" ");
          return [key, value.join(" ")];
        }),
      ),
    )
    .filter((record) => resolve(record.worktree) !== root);
}

function isDirty(path) {
  return Boolean(git(path, ["status", "--porcelain", "--untracked-files=all"]));
}

function isMerged(root, head) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", head, "HEAD"], {
      cwd: root,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function localRuntimeOwner(path) {
  const state = join(path, ".pi", "subagents");
  return existsSync(state) && readdirSync(state).length > 0;
}

function decodeHandoff(item) {
  if (!item || typeof item !== "object" || Array.isArray(item))
    return undefined;
  const requiredStrings = ["path", "taskId", "head", "status", "ownerState"];
  if (requiredStrings.some((key) => typeof item[key] !== "string"))
    return undefined;
  if (item.status !== "accepted" || item.ownerState !== "none")
    return undefined;
  if (
    item.aggregatePassed !== true ||
    item.doubleCheckPassed !== true ||
    item.parentAuthorized !== true
  )
    return undefined;
  return {
    path: resolve(item.path),
    taskId: item.taskId,
    head: item.head,
    status: item.status,
    ownerState: item.ownerState,
    aggregatePassed: true,
    doubleCheckPassed: true,
    parentAuthorized: true,
  };
}

export function auditWorktrees(root, handoffs = new Map()) {
  const absoluteRoot = resolve(root);
  return {
    root: absoluteRoot,
    worktrees: records(absoluteRoot).map((record) => {
      const path = resolve(record.worktree);
      const handoff = handoffs.get(path);
      const runtimeOwned = localRuntimeOwner(path);
      const bound = handoff?.head === record.HEAD;
      let owner = "unknown";
      if (runtimeOwned) owner = "active";
      else if (handoff?.ownerState === "none" && bound) owner = "none";
      return {
        path,
        branch: record.branch?.replace("refs/heads/", "") ?? null,
        head: record.HEAD,
        dirty: isDirty(path),
        merged: isMerged(absoluteRoot, record.HEAD),
        owner,
        handoff: handoff?.status ?? "missing",
        taskId: handoff?.taskId,
        headBound: bound,
        aggregatePassed: handoff?.aggregatePassed === true,
        doubleCheckPassed: handoff?.doubleCheckPassed === true,
        parentAuthorized: handoff?.parentAuthorized === true,
      };
    }),
  };
}

export function cleanupEligibility(worktree) {
  if (worktree.dirty)
    return { eligible: false, reason: "refused: worktree is dirty" };
  if (worktree.owner === "active")
    return { eligible: false, reason: "refused: active owner is recorded" };
  if (!worktree.merged)
    return { eligible: false, reason: "refused: branch is not merged" };
  if (
    worktree.owner !== "none" ||
    worktree.handoff !== "accepted" ||
    !worktree.taskId ||
    !worktree.headBound ||
    !worktree.aggregatePassed ||
    !worktree.doubleCheckPassed ||
    !worktree.parentAuthorized
  )
    return {
      eligible: false,
      reason:
        "refused: authoritative task/gate/owner authorization is incomplete",
    };
  return {
    eligible: true,
    reason: "eligible for parent-executed cleanup; this audit never deletes",
  };
}

function readHandoffs(path) {
  if (!path) return new Map();
  let document;
  try {
    document = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`invalid handoff JSON at ${path}: ${String(error)}`);
  }
  if (document.version !== 1 || !Array.isArray(document.worktrees))
    throw new Error(
      "handoff document must be version 1 with a worktrees array",
    );
  const decoded = document.worktrees.map(decodeHandoff);
  if (decoded.some((item) => item === undefined))
    throw new Error(
      "handoff contains an invalid or unauthorized worktree receipt",
    );
  return new Map(decoded.map((item) => [item.path, item]));
}

function main() {
  const args = process.argv.slice(2);
  const checkCleanup = args.includes("--check-cleanup");
  const handoffIndex = args.indexOf("--handoff");
  if (
    args.filter((arg) => arg === "--handoff").length > 1 ||
    (handoffIndex >= 0 && !args[handoffIndex + 1])
  )
    throw new Error(
      "Usage: audit-worktrees.mjs [--handoff handoff.json] [--check-cleanup]",
    );
  const unexpected = args.filter(
    (arg, index) =>
      arg !== "--check-cleanup" &&
      arg !== "--handoff" &&
      index !== handoffIndex + 1,
  );
  if (unexpected.length)
    throw new Error(
      "Usage: audit-worktrees.mjs [--handoff handoff.json] [--check-cleanup]",
    );
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const report = auditWorktrees(
    root,
    readHandoffs(handoffIndex >= 0 ? args[handoffIndex + 1] : undefined),
  );
  const worktrees = report.worktrees.map((worktree) => ({
    ...worktree,
    cleanup: cleanupEligibility(worktree),
  }));
  process.stdout.write(
    `${JSON.stringify({ ...report, worktrees, mode: checkCleanup ? "check-cleanup" : "audit" }, null, 2)}\n`,
  );
  if (checkCleanup && worktrees.some((row) => !row.cleanup.eligible))
    process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) main();
