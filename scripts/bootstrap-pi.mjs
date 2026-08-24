#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Invalid ${label} JSON at ${path}: ${String(error)}`);
  }
}
const manifest = readJson(
  join(root, "portable", "manifest.json"),
  "portable manifest",
);
const workSafe = manifest.profile === "work-safe";
const template = readJson(
  join(root, "portable", "settings.template.json"),
  "portable settings template",
);
const runtimePreferences = readJson(
  join(root, manifest.runtimePreferences),
  "runtime preferences template",
);
const keybindingsTemplate = manifest.keybindings
  ? readJson(join(root, manifest.keybindings), "keybindings template")
  : undefined;
const subagentConfig = manifest.subagentConfig
  ? readJson(join(root, manifest.subagentConfig), "subagent config template")
  : undefined;
const piLensConfig = manifest.piLensConfig
  ? readJson(join(root, manifest.piLensConfig), "Pi Lens config template")
  : undefined;
const hermesMemoryConfig = manifest.hermesMemoryConfig
  ? readJson(
      join(root, manifest.hermesMemoryConfig),
      "Hermes memory config template",
    )
  : undefined;
const args = new Set(process.argv.slice(2));
const apply = args.has("--apply");
const dryRun = args.has("--dry-run");
const skipInstall = args.has("--skip-install");
if (
  (apply && dryRun) ||
  (!apply && !dryRun) ||
  [...args].some(
    (arg) => !["--apply", "--dry-run", "--skip-install"].includes(arg),
  )
)
  throw new Error(
    "Usage: bootstrap-pi.mjs --dry-run | --apply [--skip-install]",
  );
if (skipInstall && !apply) throw new Error("--skip-install requires --apply");

const agentDir =
  process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const settingsPath = join(agentDir, "settings.json");
function lstatOrUndefined(path) {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}
function rejectSymlink(path, label) {
  if (lstatOrUndefined(path)?.isSymbolicLink())
    throw new Error(
      `Refusing to replace symlinked ${label}; update its approved target explicitly.`,
    );
}
rejectSymlink(settingsPath, "settings.json");
const existing = existsSync(settingsPath)
  ? readJson(settingsPath, "existing Pi settings")
  : {};

function packageIdentity(source) {
  if (
    source &&
    typeof source === "object" &&
    !Array.isArray(source) &&
    typeof source.source === "string"
  )
    return packageIdentity(source.source);
  if (typeof source !== "string") return JSON.stringify(source);
  if (source.startsWith("git:")) return source.replace(/@[^@/]+$/, "");
  if (!source.startsWith("npm:")) return source;
  const spec = source.slice(4);
  const separator = spec.lastIndexOf("@");
  if (separator <= 0) return source;
  return `npm:${spec.slice(0, separator)}`;
}

const packages = new Map();
const legacyPackageIdentities = new Set(
  (Array.isArray(manifest.legacyPackageSources)
    ? manifest.legacyPackageSources
    : []
  ).map(packageIdentity),
);
for (const source of Array.isArray(existing.packages)
  ? existing.packages
  : []) {
  const identity = packageIdentity(source);
  if (!workSafe && !legacyPackageIdentities.has(identity))
    packages.set(identity, source);
}
for (const source of manifest.packages)
  packages.set(packageIdentity(source), source);

function objectValue(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
}
function deepMerge(base, overlay) {
  const merged = { ...objectValue(base) };
  for (const [key, value] of Object.entries(objectValue(overlay))) {
    const previous = merged[key];
    merged[key] =
      previous &&
      typeof previous === "object" &&
      !Array.isArray(previous) &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
        ? deepMerge(previous, value)
        : value;
  }
  return merged;
}
const existingSubagents = objectValue(existing.subagents);
const templateSubagents = objectValue(template.subagents);
const existingModelScope = objectValue(existingSubagents.modelScope);
const templateModelScope = objectValue(templateSubagents.modelScope);
const mergedSubagents = deepMerge(existingSubagents, templateSubagents);
const resolvedSubagents = workSafe
  ? templateSubagents
  : {
      ...mergedSubagents,
      modelScope: {
        ...objectValue(mergedSubagents.modelScope),
        allow: [
          ...new Set([
            ...(Array.isArray(existingModelScope.allow)
              ? existingModelScope.allow.filter(
                  (model) =>
                    typeof model === "string" &&
                    !/^(?:kimi-coding|kilo|cline)\//.test(model),
                )
              : []),
            ...(Array.isArray(templateModelScope.allow)
              ? templateModelScope.allow
              : []),
          ]),
        ],
      },
    };
const settings = {
  ...existing,
  theme: template.theme,
  defaultProvider: template.defaultProvider,
  defaultModel: template.defaultModel,
  defaultThinkingLevel: template.defaultThinkingLevel,
  ...(typeof template.transport === "string"
    ? { transport: template.transport }
    : {}),
  ...(template.retry ? { retry: deepMerge(existing.retry, template.retry) } : {}),
  ...(Array.isArray(template.enabledModels)
    ? { enabledModels: template.enabledModels }
    : {}),
  enableSkillCommands: template.enableSkillCommands,
  packages: [...packages.values()],
  ...(workSafe
    ? {
        extensions: [],
        skills: [],
        prompts: [],
        themes: [],
        httpProxy: undefined,
      }
    : {}),
  subagents: resolvedSubagents,
};
if (dryRun) {
  process.stdout.write(
    `${JSON.stringify({ mode: "dry-run", agentDir, packages: manifest.packages.length, install: !skipInstall }, null, 2)}\n`,
  );
  process.exit(0);
}
mkdirSync(agentDir, { recursive: true, mode: 0o700 });
const preferencesPath = join(agentDir, "engineering-stack-preferences.json");
const keybindingsPath = join(agentDir, "keybindings.json");
const subagentConfigPath = join(
  agentDir,
  "extensions",
  "subagent",
  "config.json",
);
const defaultAgentDir = join(homedir(), ".pi", "agent");
const piLensConfigPath = resolve(agentDir) === resolve(defaultAgentDir)
  ? join(homedir(), ".pi-lens", "config.json")
  : join(agentDir, "pi-lens-config.json");
const hermesMemoryConfigPath = join(agentDir, "hermes-memory-config.json");
const receiptPath = join(agentDir, "portable-install-state.json");
rejectSymlink(preferencesPath, "engineering-stack-preferences.json");
rejectSymlink(keybindingsPath, "keybindings.json");
rejectSymlink(subagentConfigPath, "subagent config.json");
rejectSymlink(piLensConfigPath, "Pi Lens config.json");
rejectSymlink(hermesMemoryConfigPath, "Hermes memory config.json");
rejectSymlink(receiptPath, "portable-install-state.json");

function atomicWrite(path, bytes) {
  const next = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (existsSync(path) && readFileSync(path).equals(next)) return false;
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, next, { mode: 0o600 });
  renameSync(temporary, path);
  return true;
}
function snapshot(path) {
  return existsSync(path) ? readFileSync(path) : undefined;
}
function restore(path, bytes) {
  if (bytes === undefined) {
    try {
      unlinkSync(path);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  } else atomicWrite(path, bytes);
}

const priorSettings = snapshot(settingsPath);
const priorPreferences = snapshot(preferencesPath);
const priorKeybindings = snapshot(keybindingsPath);
const priorSubagentConfig = snapshot(subagentConfigPath);
const priorPiLensConfig = snapshot(piLensConfigPath);
const priorHermesMemoryConfig = snapshot(hermesMemoryConfigPath);
let settingsChanged = false;
let preferencesChanged = false;
let keybindingsChanged = false;
let subagentConfigChanged = false;
let piLensConfigChanged = false;
let hermesMemoryConfigChanged = false;
const pending = {
  version: 1,
  status: "pending",
  package: manifest.selfPackage,
  startedAt: new Date().toISOString(),
};
atomicWrite(receiptPath, `${JSON.stringify(pending)}\n`);
try {
  // Do not advertise the new package until every external install/hook action
  // has succeeded. The durable pending receipt makes interruption fail closed.
  if (!skipInstall) {
    const installedIdentities = new Set(
      (Array.isArray(existing.packages) ? existing.packages : []).map(packageIdentity),
    );
    for (const source of manifest.packages) {
      const alreadyConfigured = installedIdentities.has(packageIdentity(source));
      execFileSync(
        "pi",
        alreadyConfigured ? ["update", "--extension", source] : ["install", source],
        {
          stdio: "inherit",
          env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
        },
      );
    }
    execFileSync(
      process.execPath,
      [join(root, "scripts", "install-git-hooks.mjs")],
      {
        cwd: root,
        stdio: "inherit",
      },
    );
  }
  settingsChanged = atomicWrite(
    settingsPath,
    `${JSON.stringify(settings, null, 2)}\n`,
  );
  const currentPreferences = priorPreferences
    ? readJson(preferencesPath, "existing runtime preferences")
    : {};
  const reconciledPreferences = {
    ...runtimePreferences,
    ...currentPreferences,
    // Transient failover is a package safety boundary, independent from the
    // user's opt-in parent model rotation preference.
    modelFailover: runtimePreferences.modelFailover,
    ...(workSafe ? { modelAuto: false } : {}),
  };
  const nextPreferences = Buffer.from(
    `${JSON.stringify(reconciledPreferences, null, 2)}\n`,
  );
  if (!priorPreferences || !nextPreferences.equals(priorPreferences))
    preferencesChanged = atomicWrite(preferencesPath, nextPreferences);
  if (keybindingsTemplate) {
    const currentKeybindings = priorKeybindings
      ? readJson(keybindingsPath, "existing keybindings")
      : {};
    keybindingsChanged = atomicWrite(
      keybindingsPath,
      `${JSON.stringify(deepMerge(currentKeybindings, keybindingsTemplate), null, 2)}\n`,
    );
  }
  const applyOwnedConfig = (path, prior, template, label) => {
    if (!template) return false;
    const existing = prior ? readJson(path, `existing ${label}`) : {};
    const merged = deepMerge(existing, template);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    return atomicWrite(path, `${JSON.stringify(merged, null, 2)}\n`);
  };
  subagentConfigChanged = applyOwnedConfig(
    subagentConfigPath,
    priorSubagentConfig,
    subagentConfig,
    "subagent config",
  );
  piLensConfigChanged = applyOwnedConfig(
    piLensConfigPath,
    priorPiLensConfig,
    piLensConfig,
    "Pi Lens config",
  );
  hermesMemoryConfigChanged = applyOwnedConfig(
    hermesMemoryConfigPath,
    priorHermesMemoryConfig,
    hermesMemoryConfig,
    "Hermes memory config",
  );
  // A completed receipt is unnecessary state and could otherwise mask a later
  // interrupted update. Remove it only after both promotions succeeded.
  restore(receiptPath, undefined);
} catch (error) {
  // Promotion is last, but rollback handles a write/rename failure exactly.
  restore(settingsPath, priorSettings);
  restore(preferencesPath, priorPreferences);
  restore(keybindingsPath, priorKeybindings);
  restore(subagentConfigPath, priorSubagentConfig);
  restore(piLensConfigPath, priorPiLensConfig);
  restore(hermesMemoryConfigPath, priorHermesMemoryConfig);
  atomicWrite(
    receiptPath,
    `${JSON.stringify({ ...pending, status: "failed", failedAt: new Date().toISOString() })}\n`,
  );
  throw error;
}
process.stdout.write(
  `${JSON.stringify({ mode: "applied", agentDir, packages: manifest.packages.length, installed: !skipInstall, settingsChanged, preferencesChanged, keybindingsChanged, subagentConfigChanged, piLensConfigChanged, hermesMemoryConfigChanged }, null, 2)}\n`,
);
