#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workSafe = existsSync(join(root, "policies", "work-safe-endpoints.json"));
const personalOnly = new Set([
  "model-auto-extension.test.mts",
  "model-router.test.mts",
  "portable-bootstrap.test.mts",
  "privacy-inventory.test.mts",
  "umbrella-install.test.mts",
]);
const files = readdirSync(join(root, "test"))
  .filter((name) => name.endsWith(".test.mts"))
  .filter((name) => !workSafe || !personalOnly.has(name))
  .map((name) => join("test", name))
  .sort();
const result = spawnSync(
  process.execPath,
  ["--experimental-strip-types", "--test", ...files],
  {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, PI_SUBAGENT_CHILD: "0" },
  },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
