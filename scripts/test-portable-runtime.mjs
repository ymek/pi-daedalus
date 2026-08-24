#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Canonical package-owned command inventory for the isolated Pi RPC check.
 * It is exported so unit tests can prevent accidental omissions while the
 * executable check remains the runtime/provenance acceptance boundary.
 */
export function requiredCommandsForPortableRuntime(workSafe) {
  const commands = [
    "goal",
    "develop",
    "conductor",
    "model-auto",
    "developer-board",
    "developer-queue",
    "engineer",
    "engineer-team",
    "engineer-swarm",
    "engineer-goal",
    "engineer-debug",
    "engineer-ui",
    "engineer-audit",
    "team-software",
    "audit-software",
    "engineering-status",
    "engineering-abort",
    "engineering-approve-plan",
    "engineering-resume",
    "approval-mode",
    "memory-insights",
    "memory-skills",
    "memory-interview",
    "memory-switch-project",
    "learn-memory-tool",
    "memory-sync-markdown",
    "memory-preview-context",
    "memory-index-sessions",
    "memory-consolidate",
    "skill:goal",
    "skill:prompt-writing-council",
    "write-gold-prompt",
    "skill:harden-pi-package-runtime",
  ];
  if (workSafe) commands.push("work-policy");
  return commands;
}

export function expectedCommandSource(name) {
  if (name.startsWith("skill:")) return "skill";
  if (name === "write-gold-prompt") return "prompt";
  return "extension";
}

export function runPortableRuntimeTest() {
  const agentDir = mkdtempSync(resolve(tmpdir(), "pi-elite-runtime-"));
  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
  };
  const failures = [];
  const run = (command, args, input) =>
    spawnSync(command, args, {
      cwd: root,
      env,
      input,
      encoding: "utf8",
      timeout: 120_000,
    });

  try {
    const version = run("pi", ["--version"]);
    if (version.status !== 0 || !/^0\.84\./.test(version.stdout.trim()))
      failures.push(
        `Pi core compatibility failed: ${version.stdout}${version.stderr}`,
      );

    const install = run("pi", ["install", root]);
    if (install.status !== 0)
      failures.push(`isolated local package install failed: ${install.stderr}`);

    const rpc = run(
      "pi",
      ["--mode", "rpc", "--no-session"],
      `${JSON.stringify({ id: "commands", type: "get_commands" })}\n`,
    );
    if (rpc.status !== 0)
      failures.push(`isolated Pi RPC failed: ${rpc.stderr}`);
    const responses = rpc.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      });
    const commandResponse = responses.find(
      (item) => item.command === "get_commands",
    );
    const commands = commandResponse?.data?.commands ?? [];
    const counts = new Map();
    for (const command of commands)
      counts.set(command.name, (counts.get(command.name) ?? 0) + 1);
    const requiredCommands = requiredCommandsForPortableRuntime(
      existsSync(join(root, "policies", "work-safe-endpoints.json")),
    );
    for (const required of requiredCommands) {
      const matches = commands.filter((command) => command.name === required);
      if (matches.length !== 1) {
        failures.push(
          `${required}: expected one command, found ${matches.length}`,
        );
        continue;
      }
      const command = matches[0];
      const expectedSource = expectedCommandSource(required);
      if (command.source !== expectedSource)
        failures.push(
          `${required}: expected source ${expectedSource}, found ${command.source ?? "missing"}`,
        );
      const sourceInfo = command.sourceInfo;
      if (
        sourceInfo?.origin !== "package" ||
        sourceInfo?.baseDir !== root ||
        (typeof sourceInfo?.path !== "string" ||
          (sourceInfo.path !== root && !sourceInfo.path.startsWith(`${root}${sep}`)))
      )
        failures.push(`${required}: command provenance is outside the isolated umbrella package`);
    }
    const duplicates = [...counts].filter(([, count]) => count > 1);
    if (duplicates.length)
      failures.push(
        `duplicate commands: ${duplicates.map(([name, count]) => `${name}=${count}`).join(", ")}`,
      );
    const diagnostics = `${install.stderr}\n${rpc.stderr}`
      .split(/\r?\n/)
      .filter((line) => /(?:conflict|load error|failed to load)/i.test(line));
    failures.push(...diagnostics);
    process.stdout.write(
      `${JSON.stringify({ agentDir: "<isolated>", commandCount: commands.length, requiredCommands: requiredCommands.length, duplicates: duplicates.length, failures }, null, 2)}\n`,
    );
    return failures.length === 0 ? 0 : 1;
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = runPortableRuntimeTest();
}
