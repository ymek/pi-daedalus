import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
    assert.equal(
      JSON.parse(
        await readFile(join(agentDir, "portable-install-state.json"), "utf8"),
      ).status,
      "failed",
    );
  } finally {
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
