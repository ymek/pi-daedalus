#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseFrontmatter,
  parseFrontmatterList,
} from "./lib/pi-subagent-frontmatter.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];

function walk(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? walk(path.join(dir, entry.name))
        : [path.join(dir, entry.name)],
    );
}

function readJson(relative) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, relative), "utf8"));
  } catch (error) {
    failures.push(`${relative}: invalid JSON: ${error.message}`);
    return {};
  }
}

const agentFiles = walk(path.join(root, "agents")).filter((file) =>
  file.endsWith(".md"),
);
const agents = [];
for (const file of agentFiles) {
  const relative = path.relative(root, file);
  const source = fs.readFileSync(file, "utf8");
  const { frontmatter, body } = parseFrontmatter(source);
  const name = frontmatter.name?.trim();
  const description = frontmatter.description?.trim();
  if (!name) failures.push(`${relative}: runtime parser found no name`);
  if (!description)
    failures.push(`${relative}: runtime parser found no description`);
  if (!source.match(/^description:\s*>-/m))
    failures.push(
      `${relative}: description must use a supported folded scalar`,
    );
  if (frontmatter.inheritSkills !== "false")
    failures.push(`${relative}: inheritSkills must be false`);
  if (frontmatter.async !== "false")
    failures.push(`${relative}: runtime async default must be false`);
  if (frontmatter.defaultProgress !== "false")
    failures.push(`${relative}: runtime defaultProgress must be false`);
  if (!body.trim()) failures.push(`${relative}: empty body`);
  const tools = parseFrontmatterList(frontmatter.tools) ?? [];
  if (tools.length === 0)
    failures.push(`${relative}: runtime parser found no tools`);
  const aliases = parseFrontmatterList(frontmatter.aliases) ?? [];
  if (source.match(/^aliases:\s*$/m) && aliases.length === 0)
    failures.push(`${relative}: runtime parser found no aliases`);
  const writer = tools.includes("edit") || tools.includes("write");
  if (!tools.includes("contact_supervisor"))
    failures.push(`${relative}: runtime parser found no supervisor tool`);
  if (writer && frontmatter.acceptanceRole !== "writer")
    failures.push(`${relative}: writer authority did not parse`);
  if (!writer && frontmatter.acceptanceRole !== "read-only")
    failures.push(`${relative}: read-only authority did not parse`);
  if (!writer && tools.includes("bash") && frontmatter.completionGuard !== "false")
    failures.push(`${relative}: read-only completion guard must be false`);
  if (tools.some((tool) => ["web_search", "fetch_content", "get_search_content"].includes(tool)))
    failures.push(`${relative}: child depends on an ambient web extension`);
  if (writer && frontmatter.defaultContext !== "fork")
    failures.push(`${relative}: writer context must be fork`);
  if (!writer && frontmatter.defaultContext !== "fresh")
    failures.push(`${relative}: read-only context must be fresh`);

  if (frontmatter.turnBudget !== undefined) {
    try {
      const budget = JSON.parse(frontmatter.turnBudget);
      if (!Number.isInteger(budget.maxTurns) || budget.maxTurns < 1)
        failures.push(`${relative}: invalid turnBudget.maxTurns`);
      if (
        budget.graceTurns !== undefined &&
        (!Number.isInteger(budget.graceTurns) || budget.graceTurns < 0)
      ) {
        failures.push(`${relative}: invalid turnBudget.graceTurns`);
      }
      const extras = Object.keys(budget).filter(
        (key) => !["maxTurns", "graceTurns"].includes(key),
      );
      if (extras.length)
        failures.push(
          `${relative}: unsupported turnBudget keys: ${extras.join(", ")}`,
        );
    } catch (error) {
      failures.push(
        `${relative}: turnBudget is not runtime JSON: ${error.message}`,
      );
    }
  }
  agents.push({ name, description, relative });
}

if (agents.length !== 45)
  failures.push(`expected 45 agents, found ${agents.length}`);
const names = agents.map((agent) => agent.name).filter(Boolean);
if (new Set(names).size !== names.length)
  failures.push("agent names are not unique");

const catalog = readJson("catalog.json");
const catalogNames = new Set((catalog.agents ?? []).map((agent) => agent.name));
const missingCatalog = names.filter((name) => !catalogNames.has(name));
const staleCatalog = [...catalogNames].filter((name) => !names.includes(name));
if (catalog.agentCount !== agents.length)
  failures.push(
    `catalog agentCount=${catalog.agentCount}, runtime=${agents.length}`,
  );
if (missingCatalog.length)
  failures.push(`catalog missing: ${missingCatalog.join(", ")}`);
if (staleCatalog.length)
  failures.push(`catalog stale: ${staleCatalog.join(", ")}`);

const packageJson = readJson("package.json");
for (const kind of ["skills", "prompts", "extensions"]) {
  for (const resource of packageJson.pi?.[kind] ?? []) {
    if (!fs.existsSync(path.resolve(root, resource)))
      failures.push(`manifest ${kind} path missing: ${resource}`);
  }
}
const workSafe = fs.existsSync(
  path.join(root, "policies", "work-safe-endpoints.json"),
);
for (const required of [
  "./extensions/setup-reconciler/index.ts",
  "./extensions/git-safety/index.ts",
  "./extensions/engineering-controller/index.ts",
  "./extensions/conductor/index.ts",
  "./extensions/goal/index.ts",
  workSafe
    ? "./extensions/work-provider-policy/index.ts"
    : "./extensions/subagent-model-randomizer/index.ts",
]) {
  if (!(packageJson.pi?.extensions ?? []).includes(required))
    failures.push(`manifest missing extension: ${required}`);
}

const promptNames = new Set(
  walk(path.join(root, "prompts"))
    .filter((file) => file.endsWith(".md"))
    .map((file) => path.basename(file, ".md")),
);
for (const extensionOwned of ["goal", "team-software", "audit-software"]) {
  if (promptNames.has(extensionOwned))
    failures.push(
      `prompt command collides with extension command: ${extensionOwned}`,
    );
}

const goalFiles = walk(path.join(root, "skills", "goal")).filter((file) =>
  fs.statSync(file).isFile(),
);
for (const file of goalFiles) {
  const source = fs.readFileSync(file, "utf8");
  if (/\.cursor|Cursor hooks|TodoWrite|subagent_type/.test(source)) {
    failures.push(
      `${path.relative(root, file)} contains non-Pi goal assumptions`,
    );
  }
}

const policy = readJson("policies/engineering-policy.example.json");
if (policy.workspace?.default !== "shared")
  failures.push("workspace default must be shared");
if (policy.workspace?.dirtyRepositoryForcesWorktree !== false)
  failures.push("dirty repository must not force a worktree");
const allowedReasons = new Set(policy.workspace?.allowedWorktreeReasons ?? []);
for (const reason of [
  "parallel-writers",
  "risk-isolation",
  "explicit-user-request",
]) {
  if (!allowedReasons.has(reason))
    failures.push(`missing allowed worktree reason: ${reason}`);
}

process.stdout.write(
  `${JSON.stringify(
    {
      agentCount: agents.length,
      uniqueNames: new Set(names).size,
      completeDescriptions: agents.filter((agent) => agent.description).length,
      goalFiles: goalFiles.length,
      promptCount: promptNames.size,
      extensionCount: packageJson.pi?.extensions?.length ?? 0,
      failures,
    },
    null,
    2,
  )}\n`,
);
if (failures.length) process.exit(1);
