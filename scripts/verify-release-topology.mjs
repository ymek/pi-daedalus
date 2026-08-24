#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const value = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
let release;
try {
  release = JSON.parse(
    readFileSync(join(root, "portable", "release-manifest.json"), "utf8"),
  );
} catch (error) {
  throw new Error(`Invalid release manifest: ${String(error)}`);
}
const personalRef = value("--personal-ref", release.personal?.tag);
const workRef = value("--work-ref", release.workSafe?.tag);
const ymekRef = value("--ymek-ref", "");
if (args.some((arg) => arg.startsWith("--") && !["--personal-ref", "--work-ref", "--ymek-ref"].includes(arg)))
  throw new Error("Usage: verify-release-topology.mjs [--personal-ref ref] [--work-ref ref] [--ymek-ref ref]");
function git(...command) {
  try {
    return execFileSync("git", command, { cwd: root, encoding: "utf8" }).trim();
  } catch (error) {
    throw new Error(`Release validation requires local ref '${command.at(-1)}'; it is unavailable. This checkout is missing externally managed release authority: ${String(error)}`);
  }
}

function refFile(ref, file) {
  try {
    return execFileSync("git", ["show", `${ref}:${file}`], { cwd: root });
  } catch (error) {
    throw new Error(`Release validation cannot read ${ref}:${file}: ${String(error)}`);
  }
}

function matches(path, pattern) {
  if (pattern.endsWith("/**")) {
    const prefix = pattern.slice(0, -3);
    return path === prefix || path.startsWith(`${prefix}/`);
  }
  return path === pattern;
}

if (!personalRef || !workRef)
  throw new Error("Release manifest must name personal and work-safe immutable refs.");
const personalCommit = git("rev-parse", `${personalRef}^{commit}`);
const workCommit = git("rev-parse", `${workRef}^{commit}`);
const workDeltaBaseRef = release.workDeltaBaseRef ?? personalRef;
const workDeltaBaseCommit = git("rev-parse", `${workDeltaBaseRef}^{commit}`);
const publishedLockSha256 = createHash("sha256")
  .update(refFile(personalRef, "package-lock.json"))
  .digest("hex");
const workPublishedLockSha256 = createHash("sha256")
  .update(refFile(workRef, "package-lock.json"))
  .digest("hex");
const personalTree = git("rev-parse", `${personalCommit}^{tree}`);
const workTree = git("rev-parse", `${workCommit}^{tree}`);
const changes = git("diff", "--name-status", workDeltaBaseCommit, workCommit)
  .split("\n")
  .filter(Boolean)
  .map((line) => {
    const [status, ...paths] = line.split("\t");
    return { status, paths };
  });
const failures = [];
if (release.personal.commit && release.personal.commit !== personalCommit)
  failures.push(`personal commit ${personalCommit} != manifest ${release.personal.commit}`);
if (publishedLockSha256 !== release.personal.lockSha256)
  failures.push(`published lock SHA-256 ${publishedLockSha256} != manifest ${release.personal.lockSha256}`);
if (workPublishedLockSha256 !== release.workSafe.lockSha256)
  failures.push(`work-safe lock SHA-256 ${workPublishedLockSha256} != manifest ${release.workSafe.lockSha256}`);
if (release.candidate?.inventoryLockSha256) {
  const candidate = JSON.parse(readFileSync(join(root, release.candidate.inventory), "utf8"));
  const currentCandidateLockSha256 = createHash("sha256")
    .update(readFileSync(join(root, "package-lock.json")))
    .digest("hex");
  if (candidate.lockSha256 !== release.candidate.inventoryLockSha256)
    failures.push("candidate inventory lock SHA-256 does not match its declared candidate record");
  if (currentCandidateLockSha256 !== release.candidate.inventoryLockSha256)
    failures.push("candidate inventory lock SHA-256 does not match current package-lock.json bytes");
}
for (const change of changes)
  for (const path of change.paths)
    if (!release.workDeltaAllowlist.some((pattern) => matches(path, pattern)))
      failures.push(`unapproved work delta: ${change.status} ${path}`);
let ymekTree;
if (ymekRef) {
  ymekTree = git("rev-parse", `${ymekRef}^{tree}`);
  if (ymekTree !== personalTree)
    failures.push(`ymek tree ${ymekTree} != personal tree ${personalTree}`);
}
process.stdout.write(
  `${JSON.stringify({ personalRef, personalCommit, personalTree, publishedLockSha256, workRef, workCommit, workTree, workPublishedLockSha256, workDeltaBaseRef, workDeltaBaseCommit, ymekRef: ymekRef || null, ymekTree: ymekTree || null, changedPaths: changes.flatMap((item) => item.paths), failures }, null, 2)}\n`,
);
if (failures.length > 0) process.exitCode = 1;
