import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  auditWorktrees,
  cleanupEligibility,
} from "../scripts/audit-worktrees.mjs";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function fixture(): Promise<{ root: string; lane: string }> {
  const root = await mkdtemp(join(tmpdir(), "pi-worktree-policy-"));
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "tests@example.com"]);
  git(root, ["config", "user.name", "Tests"]);
  await writeFile(join(root, "tracked.txt"), "baseline\n");
  git(root, ["add", "tracked.txt"]);
  git(root, ["commit", "-qm", "baseline"]);
  const lane = join(root, "lane");
  git(root, ["worktree", "add", "-qb", "lane", lane]);
  return { root: await realpath(root), lane: await realpath(lane) };
}

function acceptedHandoff(lane: string) {
  return {
    path: lane,
    taskId: "task-123",
    head: git(lane, ["rev-parse", "HEAD"]),
    status: "accepted",
    ownerState: "none",
    aggregatePassed: true,
    doubleCheckPassed: true,
    parentAuthorized: true,
  };
}

test("audit reports clean merged worktrees but refuses cleanup without authoritative handoff", async () => {
  const { root, lane } = await fixture();
  try {
    const report = auditWorktrees(root, new Map());
    const row = report.worktrees.find((item) => item.path === lane);
    assert.equal(row?.dirty, false);
    assert.equal(row?.merged, true);
    assert.equal(row?.owner, "unknown");
    assert.equal(cleanupEligibility(row!).eligible, false);
    assert.match(cleanupEligibility(row!).reason, /authorization/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("accepted receipts report eligibility but audit never removes work", async () => {
  const { root, lane } = await fixture();
  try {
    const receipt = acceptedHandoff(lane);
    const report = auditWorktrees(root, new Map([[lane, receipt]]));
    const row = report.worktrees.find((item) => item.path === lane);
    assert.ok(row);
    const decision = cleanupEligibility(row);
    assert.equal(decision.eligible, true);
    assert.match(decision.reason, /never deletes/i);
    assert.equal(existsSync(lane), true);
    assert.match(git(root, ["branch", "--list"]), /\blane\b/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("audit preserves dirty and actively-owned worktrees", async () => {
  const { root, lane } = await fixture();
  try {
    await writeFile(join(lane, "tracked.txt"), "dirty\n");
    await mkdir(join(lane, ".pi", "subagents"), { recursive: true });
    await writeFile(join(lane, ".pi", "subagents", "owner.json"), "{}\n");
    const receipt = acceptedHandoff(lane);
    const report = auditWorktrees(root, new Map([[lane, receipt]]));
    const row = report.worktrees.find((item) => item.path === lane);
    assert.equal(row?.dirty, true);
    assert.equal(row?.owner, "active");
    assert.equal(cleanupEligibility(row!).eligible, false);
    assert.match(cleanupEligibility(row!).reason, /dirty/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a stale or forged head binding stays owner-unknown", async () => {
  const { root, lane } = await fixture();
  try {
    const receipt = { ...acceptedHandoff(lane), head: "0".repeat(40) };
    const report = auditWorktrees(root, new Map([[lane, receipt]]));
    const row = report.worktrees.find((item) => item.path === lane);
    assert.equal(row?.headBound, false);
    assert.equal(row?.owner, "unknown");
    assert.equal(cleanupEligibility(row!).eligible, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
