#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Value } from "typebox/value";
import {
  parseFrontmatter,
  parseFrontmatterList,
} from "./lib/pi-subagent-frontmatter.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
const warnings = [];

function walk(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? walk(path.join(dir, entry.name))
        : [path.join(dir, entry.name)],
    );
}

function read(relative) {
  return fs.readFileSync(path.join(root, relative), "utf8");
}

function readJson(relative) {
  try {
    return JSON.parse(read(relative));
  } catch (error) {
    failures.push(`${relative}: invalid JSON: ${error.message}`);
    return {};
  }
}

const agentFiles = walk(path.join(root, "agents")).filter((file) =>
  file.endsWith(".md"),
);
const names = new Map();
for (const file of agentFiles) {
  const relative = path.relative(root, file);
  const source = fs.readFileSync(file, "utf8");
  const { frontmatter, body } = parseFrontmatter(source);
  const name = frontmatter.name?.trim();
  if (!name) failures.push(`${relative}: missing name`);
  else if (names.has(name))
    failures.push(`${relative}: duplicate name ${name}`);
  else names.set(name, relative);
  if (!frontmatter.description?.trim())
    failures.push(`${relative}: missing description`);
  if (!source.match(/^description:\s*>-/m))
    failures.push(`${relative}: description must use folded scalar syntax`);
  if (frontmatter.inheritSkills !== "false")
    failures.push(`${relative}: inheritSkills must be false`);
  if (frontmatter.async !== "false")
    failures.push(`${relative}: agents must default to foreground (async=false)`);
  if (frontmatter.defaultProgress !== "false")
    failures.push(`${relative}: defaultProgress must be false`);

  const tools = parseFrontmatterList(frontmatter.tools) ?? [];
  if (tools.length === 0)
    failures.push(`${relative}: tools did not parse through pi-subagents`);
  const aliases = parseFrontmatterList(frontmatter.aliases) ?? [];
  if (source.match(/^aliases:\s*$/m) && aliases.length === 0)
    failures.push(`${relative}: aliases did not parse through pi-subagents`);
  const writer = tools.includes("edit") || tools.includes("write");
  if (!tools.includes("contact_supervisor"))
    failures.push(`${relative}: missing contact_supervisor`);
  if (writer && frontmatter.acceptanceRole !== "writer")
    failures.push(`${relative}: mutation tools require acceptanceRole=writer`);
  if (!writer && frontmatter.acceptanceRole !== "read-only")
    failures.push(
      `${relative}: read-only tools require acceptanceRole=read-only`,
    );
  if (!writer && tools.includes("bash") && frontmatter.completionGuard !== "false")
    failures.push(
      `${relative}: Bash-enabled read-only agents require completionGuard=false`,
    );
  for (const ambientTool of ["web_search", "fetch_content", "get_search_content"])
    if (tools.includes(ambientTool))
      failures.push(
        `${relative}: ${ambientTool} requires an ambient child extension; parent must supply web evidence instead`,
      );
  if (writer && frontmatter.defaultContext !== "fork")
    failures.push(`${relative}: writers must default to fork context`);
  if (!writer && frontmatter.defaultContext !== "fresh")
    failures.push(
      `${relative}: read-only agents must default to fresh context`,
    );
  if (
    writer &&
    !(
      tools.includes("edit") &&
      tools.includes("write") &&
      tools.includes("bash")
    )
  ) {
    failures.push(`${relative}: writer missing bash/edit/write`);
  }
  if (writer && frontmatter.turnBudget !== undefined)
    failures.push(`${relative}: writer has a hard turnBudget`);
  if (frontmatter.turnBudget !== undefined) {
    try {
      JSON.parse(frontmatter.turnBudget);
    } catch (error) {
      failures.push(`${relative}: turnBudget is not JSON: ${error.message}`);
    }
  }
  if (!body.trim()) failures.push(`${relative}: empty body`);
}

if (agentFiles.length !== 45)
  failures.push(`expected 45 agent files, found ${agentFiles.length}`);
for (const required of [
  "software-debugger",
  "software-worktree-integrator",
  "prompt-engineering-expert",
  "domain-genius",
]) {
  if (!names.has(required)) failures.push(`missing ${required}`);
}

for (const obsolete of ["docs/legacy-prompt-templates", "vendor"])
  if (fs.existsSync(path.join(root, obsolete)))
    failures.push(`obsolete resource still present: ${obsolete}`);

for (const relative of [
  "PRIVACY.md",
  "THIRD_PARTY_NOTICES.md",
  "skills/double-check/SKILL.md",
  "skills/elite-engineering-harness/SKILL.md",
  "skills/goal/SKILL.md",
  "skills/harden-pi-package-runtime/SKILL.md",
  "skills/prompt-writing-council/SKILL.md",
  "skills/worktree-orchestration/SKILL.md",
  "extensions/setup-reconciler/index.ts",
  "extensions/git-safety/index.ts",
  "extensions/engineering-controller/index.ts",
  "extensions/conductor/index.ts",
  "extensions/conductor/lane-reducer.ts",
  "extensions/developer-board/index.ts",
  "extensions/shared/file-lock.ts",
  "extensions/shared/task-manager.ts",
  "extensions/goal/index.ts",
  "extensions/goal/state.ts",
  "extensions/subagent-model-randomizer/index.ts",
  "schemas/goal-state.schema.json",
  "schemas/goal-checklist.schema.json",
  "schemas/goal-gate.schema.json",
  "schemas/package-inventory.schema.json",
  "schemas/release-manifest.schema.json",
  "schemas/work-safe-endpoints.schema.json",
  "schemas/work-safe-payload.schema.json",
  "schemas/task-manager.schema.json",
  "schemas/task-contract.schema.json",
  "schemas/lane-contract.schema.json",
  "schemas/handoff.schema.json",
  "schemas/evidence.schema.json",
  "schemas/defect-manifest.schema.json",
  "schemas/ui-handoff.schema.json",
  "policies/engineering-policy.example.json",
  "policies/work-safe-payload.json",
  "profiles/elite-local/model-routing.json",
  "portable/manifest.json",
  "portable/inventory.personal.json",
  "portable/release-manifest.json",
  "portable/settings.template.json",
  "portable/runtime-preferences.template.json",
  "docs/DEVELOPER_BOARD.md",
  "portable/install.sh",
  "portable/install.ps1",
  "scripts/audit-history.mjs",
  "scripts/generate-inventory.mjs",
  "scripts/hash-goal-artifact.mjs",
  "scripts/run-unit-tests.mjs",
  "scripts/test-portable-runtime.mjs",
  "scripts/verify-release-topology.mjs",
  ".githooks/pre-commit",
  ".githooks/pre-push",
]) {
  if (!fs.existsSync(path.join(root, relative)))
    failures.push(`missing ${relative}`);
}

if (fs.existsSync(path.join(root, "policies", "work-safe-endpoints.json")))
  for (const relative of [
    "extensions/work-provider-policy/index.ts",
    "policies/work-safe-endpoints.json",
    "profiles/work-safe/model-routing.json",
    "portable/inventory.work-safe.json",
    "docs/WORK_SAFE.md",
    "test/work-provider-policy.test.mts",
    "test/work-safe-profile.test.mts",
    "test/work-portable-bootstrap.test.mts",
  ])
    if (!fs.existsSync(path.join(root, relative)))
      failures.push(`missing ${relative}`);

for (const file of walk(path.join(root, "schemas")).filter((candidate) =>
  candidate.endsWith(".json"),
)) {
  readJson(path.relative(root, file));
}
for (const file of walk(path.join(root, "policies")).filter((candidate) =>
  candidate.endsWith(".json"),
)) {
  readJson(path.relative(root, file));
}
for (const file of walk(path.join(root, "profiles")).filter((candidate) =>
  candidate.endsWith(".json"),
)) {
  readJson(path.relative(root, file));
}

const promptFiles = walk(path.join(root, "prompts")).filter((file) =>
  file.endsWith(".md"),
);
for (const file of promptFiles) {
  const relative = path.relative(root, file);
  if (!fs.readFileSync(file, "utf8").match(/^description:\s*\S+/m))
    failures.push(`${relative}: missing prompt description`);
}
const promptNames = new Set(
  promptFiles.map((file) => path.basename(file, ".md")),
);
for (const extensionOwned of ["goal", "team-software", "audit-software"]) {
  if (promptNames.has(extensionOwned))
    failures.push(
      `active prompt collides with extension command: ${extensionOwned}`,
    );
}

const catalog = readJson("catalog.json");
const catalogNames = new Set((catalog.agents ?? []).map((agent) => agent.name));
if (catalog.agentCount !== names.size)
  failures.push(
    `catalog agentCount=${catalog.agentCount}, discovered=${names.size}`,
  );
for (const name of names.keys())
  if (!catalogNames.has(name)) failures.push(`catalog missing ${name}`);
for (const name of catalogNames)
  if (!names.has(name)) failures.push(`catalog contains missing agent ${name}`);

const goalSources = walk(path.join(root, "skills", "goal")).filter((file) =>
  fs.statSync(file).isFile(),
);
for (const file of goalSources) {
  const source = fs.readFileSync(file, "utf8");
  if (/\.cursor|Cursor hooks|TodoWrite|subagent_type/.test(source))
    failures.push(
      `${path.relative(root, file)} contains non-Pi goal assumptions`,
    );
}

const releaseManifest = readJson("portable/release-manifest.json");
const releaseSchema = readJson("schemas/release-manifest.schema.json");
if (!releaseManifest.candidate || !/^[0-9a-f]{64}$/.test(releaseManifest.candidate.inventoryLockSha256 ?? ""))
  failures.push("release manifest candidate inventory lock is invalid");
if (!/^[0-9a-f]{40}$/.test(releaseManifest.personal?.commit ?? ""))
  failures.push("release manifest personal commit is invalid");
if (releaseSchema.properties?.candidate === undefined || releaseSchema.$defs?.target?.properties?.commit === undefined)
  failures.push("release manifest schema does not describe candidate and commit fields");
if (!Value.Check(releaseSchema, releaseManifest)) {
  const issues = [...Value.Errors(releaseSchema, releaseManifest)]
    .slice(0, 5)
    .map((issue) => `${issue.path || "/"}: ${issue.message}`)
    .join("; ");
  failures.push(`release manifest does not conform to its schema: ${issues}`);
}

const policy = readJson("policies/engineering-policy.example.json");
if (policy.workspace?.default !== "shared")
  failures.push("workspace.default must be shared");
if (policy.workspace?.dirtyRepositoryForcesWorktree !== false)
  failures.push("dirtyRepositoryForcesWorktree must be false");
const taskSchema = readJson("schemas/task-contract.schema.json");
if ((taskSchema.properties?.workspace?.enum ?? []).includes("auto"))
  failures.push("task contract must not allow workspace=auto");
if ((taskSchema.properties?.approval?.enum ?? []).includes("manual"))
  failures.push("task contract must not advertise unsupported manual approval");

const report = {
  agentCount: agentFiles.length,
  uniqueNames: names.size,
  promptCount: promptFiles.length,
  goalFiles: goalSources.length,
  failures,
  warnings,
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (failures.length) process.exit(1);
