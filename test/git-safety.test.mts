import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { classifyGitCommand } from "../extensions/git-safety/policy.ts";

const cases: Array<{
  command: string;
  branch?: string;
  originUrl?: string;
  allowed: boolean;
  reason?: RegExp;
}> = [
  { command: "git push origin main", allowed: true },
  { command: "git push origin HEAD:main", allowed: true },
  { command: "git push --force origin feature:feature", allowed: true },
  {
    command: "git push --force origin main",
    allowed: false,
    reason: /force.*origin\/main/i,
  },
  {
    command: "git -C /tmp/repo push --force origin main",
    allowed: false,
    reason: /force.*origin\/main/i,
  },
  {
    command: "git push --force-with-lease origin HEAD:main",
    allowed: false,
    reason: /force.*origin\/main/i,
  },
  {
    command: "git push origin +HEAD:main",
    allowed: false,
    reason: /force.*origin\/main/i,
  },
  {
    command: "git push --force --no-verify origin HEAD",
    branch: "main",
    allowed: false,
    reason: /force.*origin\/main/i,
  },
  {
    command: "/usr/bin/git push --force origin main",
    allowed: false,
    reason: /force.*origin\/main/i,
  },
  {
    command: 'git push --force origin "$(printf main)"',
    allowed: false,
    reason: /ambiguous/i,
  },
  {
    command: "git push --no-verify origin +refs/heads/*:refs/heads/*",
    allowed: false,
    reason: /ambiguous|protected/i,
  },
  {
    command: "git -c alias.ship=push ship --no-verify --force origin main",
    allowed: false,
    reason: /alias/i,
  },
  {
    command: "git -C /tmp/other-main reset --hard HEAD~1",
    branch: "feature",
    allowed: false,
    reason: /alternate repository/i,
  },
  {
    command:
      "git --git-dir=/tmp/other/.git --work-tree=/tmp/other reset --hard HEAD~1",
    branch: "feature",
    allowed: false,
    reason: /alternate repository/i,
  },
  {
    command: "sh -c 'git clean -fdx'",
    branch: "feature",
    allowed: false,
    reason: /indirect/i,
  },
  {
    command: 'G=git; "$G" clean -fdx',
    branch: "feature",
    allowed: false,
    reason: /indirect|ambiguous/i,
  },
  {
    command: 'G=g"it"; "$G" push --force --no-verify origin main',
    branch: "feature",
    allowed: false,
    reason: /indirect|ambiguous/i,
  },
  {
    command: "node -e \"require('node:child_process').execFileSync('g'+'it',['pu'+'sh','--force','origin','main'])\"",
    branch: "feature",
    // Arbitrary interpreter code cannot be proven safe or unsafe from a shell
    // string. The controller's active-tool allowlist is the enforcement layer;
    // Git safety no longer blocks every node/python invocation globally.
    allowed: true,
  },
  {
    command:
      "git push --force --no-verify https://github.com/TradeWithCash2025/Pi-Agent-setup.git HEAD:main",
    branch: "feature",
    allowed: false,
    reason: /force.*origin\/main/i,
  },
  {
    command: "git -C /tmp/other push --force origin HEAD",
    branch: "feature",
    allowed: false,
    reason: /ambiguous/i,
  },
  {
    command: "git push --force --no-verify --repo=origin HEAD:main",
    branch: "feature",
    allowed: false,
    reason: /force.*origin\/main/i,
  },
  {
    command: "git push --force --no-verify --repo origin HEAD:main",
    branch: "feature",
    allowed: false,
    reason: /force.*origin\/main/i,
  },
  {
    command: "git push -fv origin main",
    branch: "feature",
    allowed: false,
    reason: /force.*origin\/main/i,
  },
  {
    command: "git push -fd origin main",
    branch: "feature",
    allowed: false,
    reason: /delet|force/i,
  },
  {
    command: "git push --no-verify upstream HEAD:main",
    branch: "feature",
    allowed: false,
    reason: /protected|bypass/i,
  },
  {
    command:
      "git push --force --no-verify https://github.com/TradeWithCash2025/Pi-Agent-setup.git/ main",
    branch: "feature",
    allowed: false,
    reason: /force.*origin\/main/i,
  },
  {
    command: "git worktree remove --force /tmp/lane",
    branch: "main",
    allowed: false,
    reason: /cleanup|handoff/i,
  },
  {
    command: "git branch -D pi-parallel-run-0",
    branch: "main",
    allowed: false,
    reason: /cleanup|deletion/i,
  },
  {
    command: "git stash push -u",
    branch: "main",
    allowed: false,
    reason: /stash|approval/i,
  },
  {
    command: "git worktree remove -f /tmp/lane",
    branch: "main",
    allowed: false,
    reason: /cleanup|handoff/i,
  },
  {
    command: "git branch --delete --force pi-parallel-run-0",
    branch: "main",
    allowed: false,
    reason: /cleanup|deletion/i,
  },
  {
    command: "git stash -u",
    branch: "main",
    allowed: false,
    reason: /stash|approval/i,
  },
  {
    command: "git branch -df pi-parallel-run-0",
    branch: "main",
    allowed: false,
    reason: /cleanup|deletion/i,
  },
  {
    command: "git branch -d -f pi-parallel-run-0",
    branch: "main",
    allowed: false,
    reason: /cleanup|deletion/i,
  },
  {
    command: "git worktree remove -ff /tmp/lane",
    branch: "main",
    allowed: false,
    reason: /cleanup|handoff/i,
  },
  {
    command: "git push --mirror origin",
    allowed: false,
    reason: /mirror.*origin/i,
  },
  {
    command: "git push origin --delete main",
    allowed: false,
    reason: /delet.*origin\/main/i,
  },
  {
    command: "git push origin :refs/heads/main",
    allowed: false,
    reason: /delet.*origin\/main/i,
  },
  { command: "git push --force", allowed: false, reason: /ambiguous/i },
  {
    command: "git reset HEAD~1",
    branch: "main",
    allowed: false,
    reason: /checked-out main/i,
  },
  {
    command: "git checkout -f HEAD",
    branch: "main",
    allowed: false,
    reason: /checked-out main/i,
  },
  {
    command: "git reset --hard HEAD~1",
    branch: "main",
    allowed: false,
    reason: /checked-out main/i,
  },
  {
    command: "git clean -fd",
    branch: "main",
    allowed: false,
    reason: /checked-out main/i,
  },
  {
    command: "git rebase origin/main",
    branch: "main",
    allowed: false,
    reason: /checked-out main/i,
  },
  { command: "git branch -d feature", branch: "main", allowed: false, reason: /mutating|deletion/i },
  { command: "git branch -m renamed", branch: "main", allowed: true },
  { command: "git tag release", branch: "main", allowed: false, reason: /mutating/i },
  { command: "git tag -d release", branch: "main", allowed: false, reason: /mutating/i },
  { command: "git format-patch HEAD~1", branch: "main", allowed: false, reason: /file-emitting|mutating|unresolved/i },
  { command: "git diff --output=/tmp/diff", branch: "main", allowed: false, reason: /file-emitting|mutating/i },
  { command: "git -c diff.external=/tmp/program diff --ext-diff", branch: "main", allowed: false, reason: /configuration override/i },
  { command: "git --config-env=core.pager=PAGER status", branch: "main", allowed: false, reason: /configuration override/i },
  { command: "git reset --hard HEAD~1", branch: "feature", allowed: true },
  { command: "git restore --staged README.md", branch: "main", allowed: true },
  { command: "git status --short", branch: "main", allowed: true },
  { command: "git branch --list", branch: "main", allowed: true },
  { command: "git tag --list", branch: "main", allowed: true },
  { command: "git push fork --force main", allowed: true },
  { command: "rg -n git README.md", allowed: true },
  { command: "printf '%s\\n' git push", allowed: true },
  { command: "rg git README.md | head -20", allowed: true },
  { command: "npm test -- git", allowed: true },
];

test("classifies protected git commands token-by-token", () => {
  for (const item of cases) {
    const result = classifyGitCommand(item.command, {
      currentBranch: item.branch,
      originUrl:
        item.originUrl ??
        "https://github.com/TradeWithCash2025/Pi-Agent-setup.git",
      remoteUrls: {
        upstream: "git@github.com:TradeWithCash2025/Pi-Agent-setup.git",
      },
    });
    assert.equal(result.allowed, item.allowed, item.command);
    if (item.reason)
      assert.match(result.reason ?? "", item.reason, item.command);
  }
});

test("repository hooks enforce fast-forward main publication and generated checks", async () => {
  const root = new URL("..", import.meta.url).pathname;
  const prePush = await readFile(join(root, ".githooks", "pre-push"), "utf8");
  const preCommit = await readFile(
    join(root, ".githooks", "pre-commit"),
    "utf8",
  );
  assert.match(prePush, /refs\/heads\/main/);
  assert.match(prePush, /merge-base --is-ancestor/);
  assert.match(prePush, /unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE/);
  assert.match(prePush, /npm test/);
  assert.match(preCommit, /git diff --cached --check/);
  assert.match(preCommit, /gitleaks protect --staged --redact/);
  assert.match(preCommit, /check:catalog/);
  assert.match(preCommit, /check:checksums/);
});

test("fails closed for shell-composed protected pushes", () => {
  const result = classifyGitCommand(
    "git push --force origin main && echo done",
    { currentBranch: "feature" },
  );
  assert.equal(result.allowed, false);
  assert.match(result.reason ?? "", /force.*origin\/main/i);
  const newline = classifyGitCommand(
    "git status\ngit push --force origin main",
    { currentBranch: "main" },
  );
  assert.equal(newline.allowed, false);
  assert.match(newline.reason ?? "", /force.*origin\/main/i);
});
