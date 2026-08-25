#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanInstallEnvironment } from "./lib/clean-install-environment.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temporary = mkdtempSync(join(tmpdir(), "pi-developer-clean-install-"));
const source = join(temporary, "source");
const deploy = join(temporary, "deploy");
const isolatedHome = join(temporary, "home");
const isolatedAgent = join(isolatedHome, ".pi", "agent");
const excludedRoots = new Set([".git", ".pi", "node_modules"]);
const npmWarningPolicy = JSON.parse(
  readFileSync(join(root, "policies", "npm-warning-exceptions.json"), "utf8"),
);

mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
writeFileSync(join(isolatedHome, ".npmrc"), "", { mode: 0o600 });
writeFileSync(join(isolatedHome, ".gitconfig"), "", { mode: 0o600 });
const isolatedEnvironment = cleanInstallEnvironment(process.env, {
  home: isolatedHome,
  agentDir: isolatedAgent,
});

function assertExpectedNpmWarnings(stderr, exceptions) {
  const warningMessages = stderr
    .split(/\r?\n/)
    .filter((line) => /^npm\s+warn\s+/i.test(line))
    .map((line) => line.replace(/^npm\s+warn\s+/i, ""));
  const expected = new Map(
    exceptions.map((exception) => [
      exception.message,
      exception.expectedOccurrences,
    ]),
  );
  const observed = new Map();
  for (const message of warningMessages) {
    if (!expected.has(message))
      throw new Error(`Unapproved npm warning: ${message}`);
    observed.set(message, (observed.get(message) ?? 0) + 1);
  }
  for (const [message, count] of expected) {
    if ((observed.get(message) ?? 0) !== count)
      throw new Error(
        `Expected npm warning ${JSON.stringify(message)} ${count} time(s), observed ${observed.get(message) ?? 0}.`,
      );
  }
}

function run(command, args, options = {}) {
  const inspectNpmWarnings = options.npmWarnings !== undefined;
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: isolatedEnvironment,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    stdio: options.capture || inspectNpmWarnings ? "pipe" : "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.status})\n${result.stdout ?? ""}${result.stderr ?? ""}`,
    );
  if (inspectNpmWarnings) {
    assertExpectedNpmWarnings(result.stderr ?? "", options.npmWarnings);
    if (!options.capture) {
      process.stdout.write(result.stdout ?? "");
      process.stderr.write(result.stderr ?? "");
    }
  }
  return result.stdout ?? "";
}

function packagePath(base, name) {
  return join(base, "node_modules", ...name.split("/"));
}

try {
  cpSync(root, source, {
    recursive: true,
    filter(path) {
      const local = relative(root, path);
      if (!local) return true;
      const first = local.split(sep)[0];
      return !excludedRoots.has(first) && !local.endsWith(".tgz");
    },
  });

  run("git", ["init", "-q"], { cwd: source });
  run("git", ["config", "user.email", "clean-test@example.invalid"], {
    cwd: source,
  });
  run("git", ["config", "user.name", "clean-install-test"], { cwd: source });
  run("git", ["add", "-A"], { cwd: source });
  run("git", ["commit", "-qm", "clean-install candidate snapshot"], {
    cwd: source,
  });

  run("npm", ["ci", "--strict-allow-scripts", "--no-audit", "--no-fund"], {
    cwd: source,
    npmWarnings: npmWarningPolicy.exceptions,
  });
  run("npm", ["test"], { cwd: source });
  const packed = JSON.parse(
    run("npm", ["pack", "--json"], {
      cwd: source,
      capture: true,
      npmWarnings: [],
    }),
  );
  const tarball = join(source, packed[0]?.filename ?? "");
  if (!existsSync(tarball)) throw new Error("npm pack produced no tarball");

  mkdirSync(deploy, { recursive: true });
  writeFileSync(
    join(deploy, "package.json"),
    `${JSON.stringify({ name: "pi-clean-install-harness", private: true })}\n`,
  );
  run(
    "npm",
    [
      "install",
      "--strict-allow-scripts",
      "--omit=dev",
      "--no-audit",
      "--no-fund",
      tarball,
    ],
    { cwd: deploy, npmWarnings: [] },
  );

  const installed = packagePath(deploy, "pi-developer-packages");
  run(
    process.execPath,
    [
      "-e",
      "const Database = require('better-sqlite3'); const database = new Database(':memory:'); const row = database.prepare('select 1 as value').get(); database.close(); if (row.value !== 1) process.exit(1);",
    ],
    { cwd: installed },
  );
  const installedManifest = JSON.parse(
    readFileSync(join(installed, "package.json"), "utf8"),
  );
  const required = installedManifest.bundledDependencies ?? [];
  for (const name of required) {
    if (
      !existsSync(packagePath(installed, name)) &&
      !existsSync(packagePath(deploy, name))
    )
      throw new Error(`packed install is missing runtime dependency: ${name}`);
  }
  for (const name of [
    "@earendil-works/pi-coding-agent",
    "@mariozechner/pi-coding-agent",
    "context-mode",
    "pi-black",
    "pi-chrome",
    "pi-free",
    "pi-superpowers",
  ]) {
    if (
      existsSync(packagePath(installed, name)) ||
      existsSync(packagePath(deploy, name))
    )
      throw new Error(`packed install contains forbidden dependency: ${name}`);
  }

  run(process.execPath, ["scripts/test-portable-runtime.mjs"], {
    cwd: installed,
  });

  run(
    process.execPath,
    ["scripts/bootstrap-pi.mjs", "--apply", "--skip-install"],
    { cwd: installed },
  );
  const doctorSettingsPath = join(isolatedAgent, "settings.json");
  const doctorSettings = JSON.parse(readFileSync(doctorSettingsPath, "utf8"));
  doctorSettings.packages = [installed];
  writeFileSync(
    doctorSettingsPath,
    `${JSON.stringify(doctorSettings, null, 2)}\n`,
    { mode: 0o600 },
  );
  run(process.execPath, ["scripts/doctor-portable.mjs"], {
    cwd: installed,
  });
  process.stdout.write(
    `${JSON.stringify({ cleanInstall: "passed", packedBytes: statSync(tarball).size }, null, 2)}\n`,
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
