import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquirePortableInstallLock } from "../scripts/lib/portable-install-transaction.mjs";

const root = new URL("..", import.meta.url).pathname;

function run(args: string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync("node", args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function rejectedOutput(error: unknown): string {
  const value = error as {
    message?: unknown;
    stdout?: unknown;
    stderr?: unknown;
  };
  return [value.message, value.stdout, value.stderr]
    .filter((item): item is string => typeof item === "string")
    .join("\n");
}

function runAsync(args: string[], env: NodeJS.ProcessEnv = {}) {
  const child = spawn("node", args, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return new Promise<{ stdout: string; stderr: string }>((resolveChild, rejectChild) => {
    child.once("error", rejectChild);
    child.once("close", (code) => {
      if (code === 0) resolveChild({ stdout, stderr });
      else rejectChild(new Error(`node ${args.join(" ")} failed (${code})\n${stdout}${stderr}`));
    });
  });
}

async function waitForFile(path: string, timeoutMs = 5_000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      await stat(path);
      return;
    } catch {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
    }
  }
  throw new Error(`Timed out waiting for ${path}`);
}

function appliedOutput(stdout: string): Record<string, unknown> {
  const start = stdout.indexOf("{");
  if (start < 0) throw new Error(`Bootstrap emitted no JSON result: ${stdout}`);
  return JSON.parse(stdout.slice(start)) as Record<string, unknown>;
}

test("slash commands stay curated while only routing skills remain model-discoverable", async () => {
  const settings = JSON.parse(
    await readFile(join(root, "portable/settings.template.json"), "utf8"),
  ) as { enableSkillCommands?: boolean };
  assert.equal(settings.enableSkillCommands, false);
  for (const relative of [
    "skills/double-check/SKILL.md",
    "skills/engineering-evidence-gates/SKILL.md",
    "skills/engineering-memory-policy/SKILL.md",
    "skills/goal/SKILL.md",
    "skills/harden-pi-package-runtime/SKILL.md",
    "skills/prompt-writing-council/SKILL.md",
    "skills/worktree-orchestration/SKILL.md",
  ]) {
    const skill = await readFile(join(root, relative), "utf8");
    assert.match(skill, /^disable-model-invocation:\s*true$/m, relative);
  }
  for (const relative of [
    "skills/elite-engineering-harness/SKILL.md",
    "skills/specialist-routing/SKILL.md",
  ]) {
    const skill = await readFile(join(root, relative), "utf8");
    assert.doesNotMatch(skill, /^disable-model-invocation:\s*true$/m, relative);
  }
});

test("portable manifest and template exclude machine state and credentials", async () => {
  for (const relative of [
    "portable/manifest.json",
    "portable/settings.template.json",
    "portable/runtime-preferences.template.json",
    "portable/keybindings.template.json",
  ]) {
    const text = await readFile(join(root, relative), "utf8");
    assert.doesNotMatch(
      text,
      /auth|token|secret|session|cache|database|node_modules|\.cursor|\/Users\//i,
    );
  }
  const manifest = JSON.parse(
    await readFile(join(root, "portable/manifest.json"), "utf8"),
  );
  assert.deepEqual(manifest.piCore, {
    package: "@earendil-works/pi-coding-agent",
    version: "0.84.2",
    install: false,
  });
  assert.equal(manifest.selfPackage.endsWith("@v4.4.0"), true);
});

test("startup profile reconciliation preserves active package authorities", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-portable-preserve-"));
  try {
    const packages = [
      "/tmp/read-only-local-runtime",
      {
        source: "git:github.com/example/private-package@approved",
        extensions: ["index.ts"],
      },
    ];
    await writeFile(
      join(agentDir, "settings.json"),
      `${JSON.stringify({ packages, unrelated: { keep: true } }, null, 2)}\n`,
    );
    run(
      [
        "scripts/bootstrap-pi.mjs",
        "--apply",
        "--skip-install",
        "--preserve-packages",
      ],
      { PI_CODING_AGENT_DIR: agentDir },
    );
    const settings = JSON.parse(
      await readFile(join(agentDir, "settings.json"), "utf8"),
    );
    const keybindings = JSON.parse(
      await readFile(join(agentDir, "keybindings.json"), "utf8"),
    );
    assert.deepEqual(settings.packages, packages);
    assert.equal(settings.unrelated.keep, true);
    assert.deepEqual(keybindings["tui.input.submit"], [
      "enter",
      "ctrl+shift+enter",
    ]);
    assert.deepEqual(keybindings["tui.input.newLine"], [
      "shift+enter",
      "ctrl+j",
    ]);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("bootstrap and doctor reject regular and dangling settings symlinks", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-portable-links-"));
  try {
    const target = join(agentDir, "target.json");
    const settings = join(agentDir, "settings.json");
    await writeFile(target, '{"packages":[]}');
    await symlink(target, settings);
    for (const script of [
      "scripts/bootstrap-pi.mjs",
      "scripts/doctor-portable.mjs",
    ]) {
      assert.throws(
        () =>
          run(script.includes("bootstrap") ? [script, "--dry-run"] : [script], {
            PI_CODING_AGENT_DIR: agentDir,
          }),
        (error) => /symlinked settings/i.test(rejectedOutput(error)),
        script,
      );
    }
    await rm(settings);
    await symlink(join(agentDir, "missing-target.json"), settings);
    for (const script of [
      "scripts/bootstrap-pi.mjs",
      "scripts/doctor-portable.mjs",
    ]) {
      assert.throws(
        () =>
          run(script.includes("bootstrap") ? [script, "--dry-run"] : [script], {
            PI_CODING_AGENT_DIR: agentDir,
          }),
        (error) => /symlinked settings/i.test(rejectedOutput(error)),
        `${script} dangling`,
      );
    }
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("bootstrap and doctor reject symlinked managed parent directories", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-portable-parent-link-"));
  try {
    const external = await mkdtemp(join(tmpdir(), "pi-portable-external-"));
    await symlink(external, join(agentDir, "extensions"), "dir");
    for (const script of [
      "scripts/bootstrap-pi.mjs",
      "scripts/doctor-portable.mjs",
    ])
      assert.throws(
        () =>
          run(script.includes("bootstrap") ? [script, "--dry-run"] : [script], {
            PI_CODING_AGENT_DIR: agentDir,
          }),
        (error) => /symlinked path|unsafe subagent config path/i.test(rejectedOutput(error)),
        script,
      );
    await rm(external, { recursive: true, force: true });
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("doctor reports unresolved claim, stage, and conflict artifacts without deleting them", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-portable-artifacts-"));
  try {
    const artifacts = [
      "portable-install-state.json.claim.transaction.nonce",
      "portable-install-state.json.stage.transaction.nonce",
      "portable-install-state.json.transaction.nonce.conflict.json",
      "portable-install-state.json.rollback-conflict.json",
    ];
    const linkedArtifact = "portable-install-state.json.claim.linked-artifact";
    for (const artifact of artifacts)
      await writeFile(join(agentDir, artifact), '{"retained":true}\n');
    await symlink(join(agentDir, "missing-claim-target"), join(agentDir, linkedArtifact));
    assert.throws(
      () =>
        run(["scripts/doctor-portable.mjs"], {
          PI_CODING_AGENT_DIR: agentDir,
        }),
      (error) => {
        const output = rejectedOutput(error);
        return [...artifacts, linkedArtifact].every((artifact) => output.includes(artifact));
      },
    );
    for (const artifact of artifacts)
      assert.equal((await readFile(join(agentDir, artifact), "utf8")).includes("retained"), true);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("doctor scans the default Pi Lens root outside the agent directory for transaction artifacts", async () => {
  const isolatedHome = await mkdtemp(join(tmpdir(), "pi-portable-default-home-"));
  const agentDir = join(isolatedHome, ".pi", "agent");
  const piLensRoot = join(isolatedHome, ".pi-lens");
  const artifact = "config.json.stage.transaction.nonce";
  try {
    await mkdir(agentDir, { recursive: true });
    await mkdir(piLensRoot, { recursive: true });
    await writeFile(join(piLensRoot, artifact), '{"retained":true}\n');
    assert.throws(
      () =>
        run(["scripts/doctor-portable.mjs"], {
          HOME: isolatedHome,
          PI_CODING_AGENT_DIR: agentDir,
        }),
      (error) => rejectedOutput(error).includes(join(piLensRoot, artifact)),
    );
    assert.equal(
      (await readFile(join(piLensRoot, artifact), "utf8")).includes("retained"),
      true,
    );
  } finally {
    await rm(isolatedHome, { recursive: true, force: true });
  }
});

test("failed package update restores settings and preferences byte-for-byte and leaves a failed receipt", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-portable-rollback-"));
  try {
    const settingsPath = join(agentDir, "settings.json");
    const preferencesPath = join(
      agentDir,
      "engineering-stack-preferences.json",
    );
    const settingsBytes = Buffer.from(
      '{"theme":"before","packages":["npm:unrelated@1.0.0"]}\n',
    );
    const preferencesBytes = Buffer.from(
      '{"approvalMode":"manual","modelAuto":true}\n',
    );
    const keybindingsPath = join(agentDir, "keybindings.json");
    const keybindingsBytes = Buffer.from('{"tui.input.submit":"f3"}\n');
    await writeFile(settingsPath, settingsBytes);
    await writeFile(preferencesPath, preferencesBytes);
    await writeFile(keybindingsPath, keybindingsBytes);
    const fakeBin = join(agentDir, "fake-bin");
    await mkdir(fakeBin);
    const fakePi = join(fakeBin, "pi");
    await writeFile(fakePi, "#!/bin/sh\nexit 17\n");
    await chmod(fakePi, 0o755);
    assert.throws(
      () =>
        run(["scripts/bootstrap-pi.mjs", "--apply"], {
          PI_CODING_AGENT_DIR: agentDir,
          PATH: `${fakeBin}:${process.env.PATH}`,
        }),
      /status 17|Command failed/i,
    );
    assert.deepEqual(await readFile(settingsPath), settingsBytes);
    assert.deepEqual(await readFile(preferencesPath), preferencesBytes);
    assert.deepEqual(await readFile(keybindingsPath), keybindingsBytes);
    const receipt = JSON.parse(
      await readFile(join(agentDir, "portable-install-state.json"), "utf8"),
    );
    assert.equal(receipt.status, "failed");
    assert.throws(
      () =>
        run(["scripts/doctor-portable.mjs"], { PI_CODING_AGENT_DIR: agentDir }),
      /pending|failed/i,
    );
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("hook failure restores settings and preferences byte-for-byte", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-portable-hook-rollback-"));
  try {
    const settingsPath = join(agentDir, "settings.json");
    const preferencesPath = join(
      agentDir,
      "engineering-stack-preferences.json",
    );
    const settingsBytes = Buffer.from('{"theme":"before"}\n');
    const preferencesBytes = Buffer.from('{"modelAuto":true}\n');
    await writeFile(settingsPath, settingsBytes);
    await writeFile(preferencesPath, preferencesBytes);
    const fakeBin = join(agentDir, "fake-bin");
    await mkdir(fakeBin);
    for (const [name, body] of [
      ["pi", "#!/bin/sh\nexit 0\n"],
      ["git", "#!/bin/sh\nexit 23\n"],
    ]) {
      const executable = join(fakeBin, name);
      await writeFile(executable, body);
      await chmod(executable, 0o755);
    }
    assert.throws(
      () =>
        run(["scripts/bootstrap-pi.mjs", "--apply"], {
          PI_CODING_AGENT_DIR: agentDir,
          PATH: `${fakeBin}:${process.env.PATH}`,
        }),
      /status 23|Command failed/i,
    );
    assert.deepEqual(await readFile(settingsPath), settingsBytes);
    assert.deepEqual(await readFile(preferencesPath), preferencesBytes);
    const receipt = JSON.parse(
      await readFile(join(agentDir, "portable-install-state.json"), "utf8"),
    );
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.externalSideEffects[0].status, "succeeded");
    assert.equal(receipt.externalSideEffects[0].settingsChanged, false);
    assert.equal(receipt.repairNeeded, true);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("a crash after a successful package command leaves its durable side-effect ledger", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-portable-command-crash-"));
  try {
    await writeFile(join(agentDir, "settings.json"), '{"packages":[]}\n');
    const fakeBin = join(agentDir, "fake-bin");
    await mkdir(fakeBin);
    await writeFile(
      join(fakeBin, "pi"),
      `#!/bin/sh
owner="$PPID"
receipt="$PI_CODING_AGENT_DIR/portable-install-state.json"
(
  attempts=0
  while ! grep -q '"status":"succeeded"' "$receipt" 2>/dev/null && [ "$attempts" -lt 50 ]; do
    attempts=$((attempts + 1))
    sleep 0.02
  done
  kill -9 "$owner"
) &
exit 0
`,
    );
    await writeFile(
      join(fakeBin, "git"),
      '#!/bin/sh\nif [ "$1" = "rev-parse" ]; then sleep 1; fi\n',
    );
    await Promise.all([
      chmod(join(fakeBin, "pi"), 0o755),
      chmod(join(fakeBin, "git"), 0o755),
    ]);
    const environment = {
      PI_CODING_AGENT_DIR: agentDir,
      PATH: `${fakeBin}:${process.env.PATH}`,
    };
    await assert.rejects(
      runAsync(["scripts/bootstrap-pi.mjs", "--apply"], environment),
      /failed \(null\)|failed/i,
    );
    const receipt = JSON.parse(
      await readFile(join(agentDir, "portable-install-state.json"), "utf8"),
    );
    assert.equal(receipt.status, "pending");
    const packageEffect = receipt.externalSideEffects.find(
      (effect: { kind?: unknown }) => effect.kind === "package-install",
    );
    assert.ok(packageEffect);
    assert.equal(packageEffect.status, "succeeded");
    assert.equal(packageEffect.succeeded, true);
    assert.throws(
      () =>
        run(["scripts/doctor-portable.mjs"], {
          PI_CODING_AGENT_DIR: agentDir,
        }),
      (error) => /dead process|abandoned pending receipt/i.test(rejectedOutput(error)),
    );
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("a second bootstrap waits past the former two-second timeout and doctor reports the live transaction", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-portable-concurrent-"));
  const fakeBin = join(agentDir, "fake-bin");
  const startedMarker = join(agentDir, "install-started");
  let first: Promise<{ stdout: string; stderr: string }> | undefined;
  try {
    await mkdir(fakeBin);
    await writeFile(
      join(fakeBin, "pi"),
      '#!/bin/sh\nprintf "started\\n" > "$PI_TEST_STARTED"\nsleep 2.4\n',
    );
    await writeFile(join(fakeBin, "git"), "#!/bin/sh\nexit 0\n");
    await Promise.all([
      chmod(join(fakeBin, "pi"), 0o755),
      chmod(join(fakeBin, "git"), 0o755),
    ]);
    const environment = {
      PI_CODING_AGENT_DIR: agentDir,
      PI_TEST_STARTED: startedMarker,
      PATH: `${fakeBin}:${process.env.PATH}`,
    };
    first = runAsync(["scripts/bootstrap-pi.mjs", "--apply"], environment);
    await waitForFile(startedMarker);

    assert.throws(
      () => run(["scripts/doctor-portable.mjs"], environment),
      (error) => {
        const output = rejectedOutput(error);
        return /installation is in progress.*retry/i.test(output) &&
          !/installation is incomplete/i.test(output);
      },
    );

    const secondStartedAt = Date.now();
    const second = runAsync(
      [
        "scripts/bootstrap-pi.mjs",
        "--apply",
        "--skip-install",
        "--preserve-packages",
      ],
      environment,
    );
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.match(firstResult.stdout, /"mode": "applied"/);
    assert.match(secondResult.stdout, /"mode": "applied"/);
    assert.ok(
      Date.now() - secondStartedAt >= 2_000,
      "the startup reconciler must wait for the live installer instead of racing or timing out",
    );
    const settings = JSON.parse(
      await readFile(join(agentDir, "settings.json"), "utf8"),
    );
    assert.equal(settings.packages.length, 1);
    const receipt = JSON.parse(
      await readFile(join(agentDir, "portable-install-state.json"), "utf8"),
    );
    assert.equal(receipt.status, "complete");
    assert.equal(typeof receipt.transactionId, "string");
    assert.equal(typeof receipt.fencingToken, "string");
  } finally {
    await first?.catch(() => undefined);
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("a bootstrap that starts after completion but before lock release no-ops against the observed owner", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-portable-complete-held-"));
  const lockPath = join(agentDir, ".portable-install.lock");
  const receiptPath = join(agentDir, "portable-install-state.json");
  const fakeBin = join(agentDir, "fake-bin");
  const installLog = join(agentDir, "install.log");
  let ownership: Awaited<ReturnType<typeof acquirePortableInstallLock>> | undefined;
  try {
    await mkdir(fakeBin);
    await writeFile(
      join(fakeBin, "pi"),
      '#!/bin/sh\nprintf "install-ran\\n" >> "$PI_TEST_LOG"\n',
    );
    await writeFile(join(fakeBin, "git"), "#!/bin/sh\nexit 0\n");
    await Promise.all([
      chmod(join(fakeBin, "pi"), 0o755),
      chmod(join(fakeBin, "git"), 0o755),
    ]);
    const environment = {
      PI_CODING_AGENT_DIR: agentDir,
      PI_TEST_LOG: installLog,
      PATH: `${fakeBin}:${process.env.PATH}`,
    };
    run(["scripts/bootstrap-pi.mjs", "--apply"], environment);
    await rm(installLog);
    ownership = await acquirePortableInstallLock(lockPath);
    const priorReceipt = JSON.parse(await readFile(receiptPath, "utf8"));
    await writeFile(
      receiptPath,
      `${JSON.stringify({
        ...priorReceipt,
        transactionId: ownership.transactionId,
        fencingToken: ownership.token,
      })}\n`,
    );

    const second = runAsync(["scripts/bootstrap-pi.mjs", "--apply"], environment);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
    await ownership.release();
    const result = appliedOutput((await second).stdout);
    assert.equal(result.concurrentNoOp, true);
    assert.equal(result.waitedForTransaction, true);
    assert.equal(result.transactionId, ownership.transactionId);
    await assert.rejects(readFile(installLog), /ENOENT/);
  } finally {
    await ownership?.release();
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("a waited predecessor with a different operation mode or changed output cannot suppress reconciliation", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-portable-fingerprint-"));
  const lockPath = join(agentDir, ".portable-install.lock");
  const receiptPath = join(agentDir, "portable-install-state.json");
  const fakeBin = join(agentDir, "fake-bin");
  const installLog = join(agentDir, "install.log");
  let ownership: Awaited<ReturnType<typeof acquirePortableInstallLock>> | undefined;
  try {
    await mkdir(fakeBin);
    await writeFile(
      join(fakeBin, "pi"),
      '#!/bin/sh\nprintf "install-ran\\n" >> "$PI_TEST_LOG"\n',
    );
    await writeFile(join(fakeBin, "git"), "#!/bin/sh\nexit 0\n");
    await Promise.all([
      chmod(join(fakeBin, "pi"), 0o755),
      chmod(join(fakeBin, "git"), 0o755),
    ]);
    const environment = {
      PI_CODING_AGENT_DIR: agentDir,
      PI_TEST_LOG: installLog,
      PATH: `${fakeBin}:${process.env.PATH}`,
    };
    run(["scripts/bootstrap-pi.mjs", "--apply"], environment);
    const priorReceipt = JSON.parse(await readFile(receiptPath, "utf8"));
    ownership = await acquirePortableInstallLock(lockPath);
    await writeFile(
      receiptPath,
      `${JSON.stringify({
        ...priorReceipt,
        transactionId: ownership.transactionId,
        fencingToken: ownership.token,
      })}\n`,
    );
    const differentMode = runAsync(
      [
        "scripts/bootstrap-pi.mjs",
        "--apply",
        "--skip-install",
        "--preserve-packages",
      ],
      environment,
    );
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
    await ownership.release();
    ownership = undefined;
    assert.equal(appliedOutput((await differentMode).stdout).concurrentNoOp, false);

    const latestReceipt = JSON.parse(await readFile(receiptPath, "utf8"));
    ownership = await acquirePortableInstallLock(lockPath);
    await writeFile(
      receiptPath,
      `${JSON.stringify({
        ...latestReceipt,
        transactionId: ownership.transactionId,
        fencingToken: ownership.token,
      })}\n`,
    );
    await writeFile(
      join(agentDir, "engineering-stack-preferences.json"),
      '{"external":"changed"}\n',
    );
    const changedOutput = runAsync(
      [
        "scripts/bootstrap-pi.mjs",
        "--apply",
        "--skip-install",
        "--preserve-packages",
      ],
      environment,
    );
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
    await ownership.release();
    ownership = undefined;
    assert.equal(appliedOutput((await changedOutput).stdout).concurrentNoOp, false);
  } finally {
    await ownership?.release();
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("package subprocess settings mutations survive failure and are merged after success", async () => {
  for (const outcome of ["failure", "success"] as const) {
    const agentDir = await mkdtemp(join(tmpdir(), `pi-portable-side-effect-${outcome}-`));
    try {
      await writeFile(join(agentDir, "settings.json"), '{"packages":[]}\n');
      const fakeBin = join(agentDir, "fake-bin");
      await mkdir(fakeBin);
      await writeFile(
        join(fakeBin, "pi"),
        `#!/bin/sh\nprintf '{"packages":[],"piMutation":"${outcome}"}\\n' > "$PI_CODING_AGENT_DIR/settings.json"\nexit ${outcome === "failure" ? 19 : 0}\n`,
      );
      await writeFile(join(fakeBin, "git"), "#!/bin/sh\nexit 0\n");
      await Promise.all([
        chmod(join(fakeBin, "pi"), 0o755),
        chmod(join(fakeBin, "git"), 0o755),
      ]);
      const environment = {
        PI_CODING_AGENT_DIR: agentDir,
        PATH: `${fakeBin}:${process.env.PATH}`,
      };
      if (outcome === "failure")
        assert.throws(
          () => run(["scripts/bootstrap-pi.mjs", "--apply"], environment),
          /status 19|Command failed/i,
        );
      else run(["scripts/bootstrap-pi.mjs", "--apply"], environment);
      const settings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
      assert.equal(settings.piMutation, outcome);
      const receipt = JSON.parse(
        await readFile(join(agentDir, "portable-install-state.json"), "utf8"),
      );
      assert.equal(Array.isArray(receipt.externalSideEffects), true);
      assert.equal(receipt.externalSideEffects[0].attempted, true);
      assert.equal(receipt.externalSideEffects[0].succeeded, outcome === "success");
      assert.equal(receipt.externalSideEffects[0].nonRollbackable, true);
      if (outcome === "failure") assert.equal(receipt.repairNeeded, true);
    } finally {
      await rm(agentDir, { recursive: true, force: true });
    }
  }
});

test("a forged complete receipt matching only the waited fence cannot suppress installation", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-portable-forged-complete-"));
  const lockPath = join(agentDir, ".portable-install.lock");
  const receiptPath = join(agentDir, "portable-install-state.json");
  const fakeBin = join(agentDir, "fake-bin");
  const installLog = join(agentDir, "install.log");
  const ownership = await acquirePortableInstallLock(lockPath);
  try {
    await mkdir(fakeBin);
    await writeFile(
      join(fakeBin, "pi"),
      '#!/bin/sh\nprintf "install-ran\\n" >> "$PI_TEST_LOG"\n',
    );
    await writeFile(join(fakeBin, "git"), "#!/bin/sh\nexit 0\n");
    await Promise.all([
      chmod(join(fakeBin, "pi"), 0o755),
      chmod(join(fakeBin, "git"), 0o755),
    ]);
    const second = runAsync(["scripts/bootstrap-pi.mjs", "--apply"], {
      PI_CODING_AGENT_DIR: agentDir,
      PI_TEST_LOG: installLog,
      PATH: `${fakeBin}:${process.env.PATH}`,
    });
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
    await writeFile(
      receiptPath,
      `${JSON.stringify({
        version: 2,
        status: "complete",
        transactionId: ownership.transactionId ?? "transaction-a",
        fencingToken: ownership.token,
        package: "forged-package",
        installed: true,
        startedAt: new Date(Date.now() - 100).toISOString(),
        completedAt: new Date().toISOString(),
      })}\n`,
    );
    await ownership.release();
    const result = appliedOutput((await second).stdout);
    assert.equal(result.concurrentNoOp, false);
    assert.notEqual(result.transactionId, ownership.transactionId);
    assert.match(await readFile(installLog, "utf8"), /install-ran/);
  } finally {
    await ownership.release();
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("doctor rejects a completed receipt missing the strict transaction schema", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-portable-forged-schema-"));
  try {
    const manifest = JSON.parse(
      await readFile(join(root, "portable/manifest.json"), "utf8"),
    );
    await writeFile(
      join(agentDir, "portable-install-state.json"),
      `${JSON.stringify({
        version: 2,
        status: "complete",
        transactionId: "forged-transaction",
        fencingToken: "forged-fence",
        package: manifest.selfPackage,
        completedAt: new Date().toISOString(),
      })}\n`,
    );
    assert.throws(
      () =>
        run(["scripts/doctor-portable.mjs"], {
          PI_CODING_AGENT_DIR: agentDir,
        }),
      (error) => /install receipt is malformed/i.test(rejectedOutput(error)),
    );
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("doctor rejects a live pending receipt whose transaction does not match the lock owner", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-portable-pending-owner-mismatch-"));
  const lockPath = join(agentDir, ".portable-install.lock");
  const ownership = await acquirePortableInstallLock(lockPath);
  try {
    const manifest = JSON.parse(
      await readFile(join(root, "portable/manifest.json"), "utf8"),
    );
    await writeFile(
      join(agentDir, "portable-install-state.json"),
      `${JSON.stringify({
        version: 2,
        status: "pending",
        transactionId: "wrong-transaction",
        fencingToken: ownership.token,
        package: manifest.selfPackage,
        installed: false,
        startedAt: new Date().toISOString(),
      })}\n`,
    );
    assert.throws(
      () =>
        run(["scripts/doctor-portable.mjs"], {
          PI_CODING_AGENT_DIR: agentDir,
        }),
      (error) => {
        const output = rejectedOutput(error);
        return /abandoned pending receipt|receipt is malformed/i.test(output) &&
          !/installation is in progress/i.test(output);
      },
    );
  } finally {
    await ownership.release();
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("backdated completion is malformed and cannot suppress a waited installation", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-portable-backdated-complete-"));
  const lockPath = join(agentDir, ".portable-install.lock");
  const fakeBin = join(agentDir, "fake-bin");
  const installLog = join(agentDir, "install.log");
  const ownership = await acquirePortableInstallLock(lockPath);
  try {
    await mkdir(fakeBin);
    await writeFile(
      join(fakeBin, "pi"),
      '#!/bin/sh\nprintf "install-ran\\n" >> "$PI_TEST_LOG"\n',
    );
    await writeFile(join(fakeBin, "git"), "#!/bin/sh\nexit 0\n");
    await Promise.all([
      chmod(join(fakeBin, "pi"), 0o755),
      chmod(join(fakeBin, "git"), 0o755),
    ]);
    const manifest = JSON.parse(
      await readFile(join(root, "portable/manifest.json"), "utf8"),
    );
    const startedAt = new Date().toISOString();
    const completedAt = new Date(Date.now() - 60_000).toISOString();
    await writeFile(
      join(agentDir, "portable-install-state.json"),
      `${JSON.stringify({
        version: 2,
        status: "complete",
        transactionId: ownership.transactionId,
        fencingToken: ownership.token,
        package: manifest.selfPackage,
        installed: true,
        startedAt,
        completedAt,
        settingsChanged: true,
        preferencesChanged: true,
        keybindingsChanged: true,
        subagentConfigChanged: true,
        piLensConfigChanged: true,
        hermesMemoryConfigChanged: true,
      })}\n`,
    );
    assert.throws(
      () =>
        run(["scripts/doctor-portable.mjs"], {
          PI_CODING_AGENT_DIR: agentDir,
        }),
      (error) => /install receipt is malformed/i.test(rejectedOutput(error)),
    );
    const second = runAsync(["scripts/bootstrap-pi.mjs", "--apply"], {
      PI_CODING_AGENT_DIR: agentDir,
      PI_TEST_LOG: installLog,
      PATH: `${fakeBin}:${process.env.PATH}`,
    });
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
    await ownership.release();
    const result = appliedOutput((await second).stdout);
    assert.equal(result.concurrentNoOp, false);
    assert.match(await readFile(installLog, "utf8"), /install-ran/);
  } finally {
    await ownership.release();
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("bootstrap dry-run leaves PI_CODING_AGENT_DIR untouched and apply preserves unrelated settings", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-portable-home-"));
  try {
    const settingsPath = join(agentDir, "settings.json");
    await writeFile(
      settingsPath,
      JSON.stringify({
        theme: "custom",
        auth: { keep: true },
        packages: [
          "npm:unrelated-private-package@1.0.0",
          "npm:pi-subagents@0.54.0",
          "git:github.com/tradewithcash2025/Pi-Agent-setup@old-ref",
        ],
        subagents: {
          customFlag: "preserve",
          agentOverrides: {
            "my-private-agent": {
              model: "private/model",
              fallbackModels: ["private/fallback"],
            },
            "software-adversary": {
              customNested: { keep: true },
            },
          },
          modelScope: { allow: ["private/*"], privateSetting: true },
        },
      }),
    );
    await writeFile(
      join(agentDir, "keybindings.json"),
      JSON.stringify({
        "app.model.select": "f2",
        "tui.input.submit": "ctrl+enter",
      }),
    );
    const dry = run(["scripts/bootstrap-pi.mjs", "--dry-run"], {
      PI_CODING_AGENT_DIR: agentDir,
    });
    assert.match(dry, /dry-run/i);
    assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
      theme: "custom",
      auth: { keep: true },
      packages: [
        "npm:unrelated-private-package@1.0.0",
        "npm:pi-subagents@0.54.0",
        "git:github.com/tradewithcash2025/Pi-Agent-setup@old-ref",
      ],
      subagents: {
        customFlag: "preserve",
        agentOverrides: {
          "my-private-agent": {
            model: "private/model",
            fallbackModels: ["private/fallback"],
          },
          "software-adversary": {
            customNested: { keep: true },
          },
        },
        modelScope: { allow: ["private/*"], privateSetting: true },
      },
    });

    const applied = run(
      ["scripts/bootstrap-pi.mjs", "--apply", "--skip-install"],
      { PI_CODING_AGENT_DIR: agentDir },
    );
    assert.match(applied, /applied/i);
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.equal(settings.theme, "dark");
    assert.equal(settings.defaultProvider, "openai-codex");
    assert.equal(settings.defaultModel, "gpt-5.6-terra");
    assert.equal(settings.defaultThinkingLevel, "medium");
    assert.equal(settings.transport, "sse");
    assert.deepEqual(settings.subagents.defaultExtensions, []);
    assert.deepEqual(settings.auth, { keep: true });
    assert.equal(settings.enableSkillCommands, false);
    assert.equal(settings.subagents.customFlag, "preserve");
    assert.equal(
      settings.subagents.agentOverrides["my-private-agent"].model,
      "private/model",
    );
    assert.equal(
      settings.subagents.agentOverrides["software-adversary"].customNested.keep,
      true,
    );
    assert.equal(settings.subagents.modelScope.privateSetting, true);
    assert.equal(
      settings.subagents.modelScope.allow.includes("private/*"),
      true,
    );
    assert.equal(settings.packages.includes("npm:pi-subagents@0.55.0"), false);
    assert.equal(settings.packages.includes("npm:pi-subagents@0.54.0"), false);
    assert.equal(
      settings.packages.includes("npm:unrelated-private-package@1.0.0"),
      true,
    );
    assert.equal(
      settings.packages.includes(
        "git:github.com/tradewithcash2025/Pi-Agent-setup@v4.4.0",
      ),
      true,
    );
    assert.equal(
      settings.packages.some((source: string) => source.endsWith("@old-ref")),
      false,
    );
    assert.deepEqual(
      JSON.parse(
        await readFile(
          join(agentDir, "engineering-stack-preferences.json"),
          "utf8",
        ),
      ),
      {
        approvalMode: "manual",
        defaultWorkspace: "",
        modelAuto: false,
        modelFailover: true,
        modelCooldowns: {},
      },
    );
    assert.deepEqual(
      JSON.parse(
        await readFile(join(agentDir, "keybindings.json"), "utf8"),
      ),
      {
        "app.model.select": "f2",
        "tui.input.submit": ["enter", "ctrl+shift+enter"],
        "tui.input.newLine": ["shift+enter", "ctrl+j"],
      },
    );
    const managedRoot = join(
      agentDir,
      "git/github.com/tradewithcash2025/Pi-Agent-setup",
    );
    await mkdir(join(managedRoot, "node_modules"), { recursive: true });
    const rootPackage = JSON.parse(
      await readFile(join(root, "package.json"), "utf8"),
    );
    await writeFile(
      join(managedRoot, "package.json"),
      JSON.stringify(rootPackage),
    );
    for (const name of rootPackage.bundledDependencies) {
      const destination = join(managedRoot, "node_modules", name);
      await mkdir(destination, { recursive: true });
      await writeFile(
        join(destination, "package.json"),
        await readFile(join(root, "node_modules", name, "package.json")),
      );
    }
    const portableManifest = JSON.parse(
      await readFile(join(root, "portable/manifest.json"), "utf8"),
    );
    for (const resource of portableManifest.requiredResources) {
      const source = join(root, resource);
      const destination = join(managedRoot, resource);
      const metadata = await stat(source);
      if (metadata.isDirectory()) await mkdir(destination, { recursive: true });
      else {
        await mkdir(join(destination, ".."), { recursive: true });
        await writeFile(destination, await readFile(source));
      }
    }
    const doctorBin = join(agentDir, "doctor-bin");
    await mkdir(doctorBin);
    const doctorGit = join(doctorBin, "git");
    await writeFile(doctorGit, "#!/bin/sh\nprintf '%s\\n' 74e271d47730330b9920f969c3cd8c8caee0ba4a\n");
    await chmod(doctorGit, 0o755);
    const doctor = run(["scripts/doctor-portable.mjs"], {
      PI_CODING_AGENT_DIR: agentDir,
      PATH: `${doctorBin}:${process.env.PATH}`,
    });
    assert.match(doctor, /"verificationRoot": "<managed-package>"/);
    assert.match(doctor, /"failures": \[\]/);

    const managedGoal = join(managedRoot, "extensions/goal/index.ts");
    const managedGoalBytes = await readFile(managedGoal);
    await rm(managedGoal);
    await symlink(join(root, "extensions/goal/index.ts"), managedGoal, "file");
    assert.throws(
      () => run(["scripts/doctor-portable.mjs"], {
        PI_CODING_AGENT_DIR: agentDir,
        PATH: `${doctorBin}:${process.env.PATH}`,
      }),
      (error) => /symlinked package-owned resource/i.test(rejectedOutput(error)),
    );
    await rm(managedGoal);
    await writeFile(managedGoal, managedGoalBytes);

    const dependencyManifest = join(
      managedRoot,
      "node_modules",
      rootPackage.bundledDependencies[0],
      "package.json",
    );
    const dependencyBytes = await readFile(dependencyManifest);
    await rm(dependencyManifest);
    await symlink(
      join(root, "node_modules", rootPackage.bundledDependencies[0], "package.json"),
      dependencyManifest,
      "file",
    );
    assert.throws(
      () => run(["scripts/doctor-portable.mjs"], {
        PI_CODING_AGENT_DIR: agentDir,
        PATH: `${doctorBin}:${process.env.PATH}`,
      }),
      (error) => /symlinked umbrella dependency/i.test(rejectedOutput(error)),
    );
    await rm(dependencyManifest);
    await writeFile(dependencyManifest, dependencyBytes);

    const preferencesPath = join(
      agentDir,
      "engineering-stack-preferences.json",
    );
    await writeFile(
      preferencesPath,
      JSON.stringify({ approvalMode: "manual", modelAuto: true }),
    );
    run(["scripts/bootstrap-pi.mjs", "--apply", "--skip-install"], {
      PI_CODING_AGENT_DIR: agentDir,
    });
    assert.deepEqual(JSON.parse(await readFile(preferencesPath, "utf8")), {
      approvalMode: "manual",
      defaultWorkspace: "",
      modelAuto: true,
      modelFailover: true,
      modelCooldowns: {},
    });
    const autoSelectedSettings = JSON.parse(
      await readFile(settingsPath, "utf8"),
    );
    autoSelectedSettings.defaultProvider = "openai-codex";
    autoSelectedSettings.defaultModel = "gpt-5.6-sol";
    await writeFile(settingsPath, JSON.stringify(autoSelectedSettings));
    const autoDoctor = run(["scripts/doctor-portable.mjs"], {
      PI_CODING_AGENT_DIR: agentDir,
      PATH: `${doctorBin}:${process.env.PATH}`,
    });
    assert.match(autoDoctor, /"failures": \[\]/);

    const publishedSource = "git:github.com/tradewithcash2025/Pi-Agent-setup@v4.4.0";
    autoSelectedSettings.packages = autoSelectedSettings.packages.map(
      (source: string) => source === publishedSource ? root : source,
    );
    await writeFile(settingsPath, JSON.stringify(autoSelectedSettings));
    const localCandidateDoctor = run(["scripts/doctor-portable.mjs"], {
      PI_CODING_AGENT_DIR: agentDir,
      PATH: `${doctorBin}:${process.env.PATH}`,
    });
    assert.match(localCandidateDoctor, /"verificationRoot": "<local-candidate>"/);
    assert.match(localCandidateDoctor, /"failures": \[\]/);
    autoSelectedSettings.packages = autoSelectedSettings.packages.map(
      (source: string) => source === root ? publishedSource : source,
    );
    await writeFile(settingsPath, JSON.stringify(autoSelectedSettings));

    const fakeBin = join(agentDir, "fake-bin");
    const piLog = join(agentDir, "pi-argv.log");
    await mkdir(fakeBin);
    const fakePi = join(fakeBin, "pi");
    await writeFile(
      fakePi,
      '#!/bin/sh\nprintf "%s\\n" "$*" >> "$PI_TEST_LOG"\n',
    );
    await chmod(fakePi, 0o755);
    run(["scripts/bootstrap-pi.mjs", "--apply"], {
      PI_CODING_AGENT_DIR: agentDir,
      PI_TEST_LOG: piLog,
      PATH: `${fakeBin}:${process.env.PATH}`,
    });
    const invocations = (await readFile(piLog, "utf8")).trim().split("\n");
    const manifest = JSON.parse(
      await readFile(join(root, "portable/manifest.json"), "utf8"),
    );
    assert.equal(invocations.length, manifest.packages.length);
    assert.equal(
      invocations.every((line) => line.startsWith("update --extension ")),
      true,
    );
    assert.equal(
      invocations.some((line) => line === "update --extensions"),
      false,
    );
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});
