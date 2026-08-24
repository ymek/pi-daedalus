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

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temporary = mkdtempSync(join(tmpdir(), "pi-developer-clean-install-"));
const source = join(temporary, "source");
const deploy = join(temporary, "deploy");
const excludedRoots = new Set([".git", ".pi", "node_modules"]);

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: { ...process.env, PI_SUBAGENT_CHILD: "0", ...options.env },
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    stdio: options.capture ? "pipe" : "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.status})\n${result.stdout ?? ""}${result.stderr ?? ""}`,
    );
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

  run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: source });
  run("npm", ["test"], { cwd: source });
  const packed = JSON.parse(
    run("npm", ["pack", "--json"], { cwd: source, capture: true }),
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
    ["install", "--omit=dev", "--no-audit", "--no-fund", tarball],
    { cwd: deploy },
  );

  const installed = packagePath(deploy, "pi-developer-packages");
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

  const doctorAgent = join(temporary, "doctor-agent");
  run(
    process.execPath,
    ["scripts/bootstrap-pi.mjs", "--apply", "--skip-install"],
    { cwd: installed, env: { PI_CODING_AGENT_DIR: doctorAgent } },
  );
  const doctorSettingsPath = join(doctorAgent, "settings.json");
  const doctorSettings = JSON.parse(readFileSync(doctorSettingsPath, "utf8"));
  doctorSettings.packages = [installed];
  writeFileSync(
    doctorSettingsPath,
    `${JSON.stringify(doctorSettings, null, 2)}\n`,
    { mode: 0o600 },
  );
  run(process.execPath, ["scripts/doctor-portable.mjs"], {
    cwd: installed,
    env: { PI_CODING_AGENT_DIR: doctorAgent },
  });
  process.stdout.write(
    `${JSON.stringify({ cleanInstall: "passed", packedBytes: statSync(tarball).size }, null, 2)}\n`,
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
