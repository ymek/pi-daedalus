#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const temporary = mkdtempSync(join(tmpdir(), "pi-history-audit-"));
try {
  const scans = {};
  for (const [name, args] of [
    ["history", ["git", ".", "--log-opts=--all"]],
    ["worktree", ["dir", "."]],
  ]) {
    const report = join(temporary, `${name}.json`);
    const result = spawnSync(
      "gitleaks",
      [...args, "--redact", "--report-format=json", `--report-path=${report}`, "--no-banner"],
      { cwd: root, encoding: "utf8" },
    );
    let findings = [];
    try {
      findings = JSON.parse(readFileSync(report, "utf8"));
    } catch {
      findings = [];
    }
    scans[name] = { exitCode: result.status ?? 1, findings: findings.length };
  }
  const history = execFileSync(
    "git",
    ["log", "--all", "-p", "--no-ext-diff", "--no-textconv"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const patterns = {
    machinePathMentions: /\/Users\/jacobfox|\/home\/jacobfox/g,
    authFilenameMentions: /auth\.json|credentials\.json|id_rsa|id_ed25519/g,
    credentialUrl: /https?:\/\/[^\s/@:]+:[^\s/@]+@/g,
    privateKey: /BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY/g,
    assignedSecret:
      /(?:api[_-]?key|token|password|secret)\s*[:=]\s*["'][^$<{][^"']{7,}/gi,
  };
  const targeted = Object.fromEntries(
    Object.entries(patterns).map(([name, pattern]) => [
      name,
      history.match(pattern)?.length ?? 0,
    ]),
  );
  const failures = [];
  for (const [name, scan] of Object.entries(scans))
    if (scan.exitCode !== 0 || scan.findings !== 0)
      failures.push(`${name} gitleaks findings=${scan.findings} exit=${scan.exitCode}`);
  for (const key of ["credentialUrl", "privateKey", "assignedSecret"])
    if (targeted[key] !== 0) failures.push(`${key}=${targeted[key]}`);
  process.stdout.write(
    `${JSON.stringify({ scans, targeted, disclosedHistoricalPathOnly: targeted.machinePathMentions > 0, failures }, null, 2)}\n`,
  );
  if (failures.length > 0) process.exitCode = 1;
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
