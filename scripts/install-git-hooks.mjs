#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hooks = resolve(root, ".githooks");
if (!existsSync(hooks)) throw new Error("missing .githooks directory");
execFileSync("git", ["rev-parse", "--git-dir"], { cwd: root, stdio: "ignore" });
for (const name of ["pre-commit", "pre-push"]) chmodSync(resolve(hooks, name), 0o755);
execFileSync("git", ["config", "--local", "core.hooksPath", ".githooks"], { cwd: root, stdio: "inherit" });
process.stdout.write("installed repository-local Git hooks\n");
