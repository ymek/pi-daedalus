#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseFrontmatter,
  parseFrontmatterList,
} from "./lib/pi-subagent-frontmatter.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
const packageManifest = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf8"),
);

function walk(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? walk(path.join(dir, entry.name))
        : [path.join(dir, entry.name)],
    );
}

const agents = walk(path.join(root, "agents"))
  .filter((file) => file.endsWith(".md"))
  .map((file) => {
    const relative = path.relative(root, file).replaceAll(path.sep, "/");
    const category = relative.split("/")[1];
    const { frontmatter } = parseFrontmatter(fs.readFileSync(file, "utf8"));
    const tools = parseFrontmatterList(frontmatter.tools) ?? [];
    return {
      name: frontmatter.name,
      category,
      path: relative,
      description: frontmatter.description,
      aliases: parseFrontmatterList(frontmatter.aliases) ?? [],
      acceptanceRole: frontmatter.acceptanceRole ?? null,
      defaultContext: frontmatter.defaultContext ?? null,
      thinking: frontmatter.thinking ?? null,
      requiresPiWebAccess: tools.some((tool) =>
        ["web_search", "fetch_content", "get_search_content"].includes(tool),
      ),
      tools,
    };
  })
  .sort((left, right) => left.name.localeCompare(right.name));

const categories = Object.fromEntries(
  [...new Set(agents.map((agent) => agent.category))]
    .sort()
    .map((category) => [
      category,
      agents.filter((agent) => agent.category === category).length,
    ]),
);

const catalog = {
  schemaVersion: "1.1.0",
  package: packageManifest.name,
  agentCount: agents.length,
  categories,
  requirements: {
    "pi-subagents": "required",
    "pi-web-access": "required for agents where requiresPiWebAccess is true",
  },
  agents,
};
const json = `${JSON.stringify(catalog, null, 2)}\n`;

const markdown = [
  "# Specialist Agent Catalog",
  "",
  `Generated from \`agents/**/*.md\`. Total: **${agents.length}** agents.`,
  "",
  "| Agent | Category | Authority | Context | Thinking | Web access | Description |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ...agents.map(
    (agent) =>
      `| \`${agent.name}\` | ${agent.category} | ${agent.acceptanceRole ?? "unspecified"} | ${agent.defaultContext ?? "default"} | ${agent.thinking ?? "default"} | ${agent.requiresPiWebAccess ? "yes" : "no"} | ${agent.description.replaceAll("|", "\\|")} |`,
  ),
  "",
  "Regenerate with `npm run generate:catalog`. Verify committed output with `npm run check:catalog`.",
  "",
].join("\n");

const outputs = [
  [path.join(root, "catalog.json"), json],
  [path.join(root, "CATALOG.md"), markdown],
];

let mismatch = false;
for (const [file, content] of outputs) {
  if (check) {
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== content) {
      process.stderr.write(`${path.relative(root, file)} is stale\n`);
      mismatch = true;
    }
  } else {
    fs.writeFileSync(file, content);
    process.stdout.write(`wrote ${path.relative(root, file)}\n`);
  }
}
if (mismatch) process.exit(1);
