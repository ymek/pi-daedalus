#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
const excludedDirectories = new Set([
  ".git",
  ".pi",
  ".worktrees",
  "coverage",
  "node_modules",
]);
const excludedFiles = new Set([".DS_Store", ".git", "SHA256SUMS"]);

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isSymbolicLink()) return [];
    if (entry.isDirectory())
      return excludedDirectories.has(entry.name)
        ? []
        : walk(path.join(dir, entry.name));
    return excludedFiles.has(entry.name) ? [] : [path.join(dir, entry.name)];
  });
}

const lines = walk(root)
  .sort()
  .map((file) => {
    const hash = createHash("sha256")
      .update(fs.readFileSync(file))
      .digest("hex");
    return `${hash}  ./${path.relative(root, file).replaceAll(path.sep, "/")}`;
  });
const output = `${lines.join("\n")}\n`;
const destination = path.join(root, "SHA256SUMS");

if (check) {
  const current = fs.existsSync(destination)
    ? fs.readFileSync(destination, "utf8")
    : "";
  if (current !== output) {
    process.stderr.write(
      "SHA256SUMS is stale; run npm run generate:checksums\n",
    );
    process.exit(1);
  }
  process.stdout.write(`checksums current: ${lines.length}\n`);
} else {
  fs.writeFileSync(destination, output);
  process.stdout.write(`wrote SHA256SUMS (${lines.length} files)\n`);
}
