#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquirePortableInstallLock,
  assertSafeManagedPath,
  failPortableInstallTransaction,
  publishOwnedManagedFile,
  publishOwnedPortableReceipt,
} from "./lib/portable-install-transaction.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Invalid ${label} JSON at ${path}: ${String(error)}`);
  }
}

function parseJsonBytes(bytes, path, label) {
  try {
    return bytes ? JSON.parse(bytes.toString("utf8")) : {};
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
const preservePackages = args.has("--preserve-packages");
if (
  (apply && dryRun) ||
  (!apply && !dryRun) ||
  [...args].some(
    (arg) =>
      ![
        "--apply",
        "--dry-run",
        "--skip-install",
        "--preserve-packages",
      ].includes(arg),
  )
)
  throw new Error(
    "Usage: bootstrap-pi.mjs --dry-run | --apply [--skip-install] [--preserve-packages]",
  );
if (skipInstall && !apply) throw new Error("--skip-install requires --apply");
if (preservePackages && !apply)
  throw new Error("--preserve-packages requires --apply");
if (preservePackages && !skipInstall)
  throw new Error("--preserve-packages requires --skip-install");

const agentDir =
  process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const settingsPath = join(agentDir, "settings.json");
const preferencesPath = join(agentDir, "engineering-stack-preferences.json");
const keybindingsPath = join(agentDir, "keybindings.json");
const subagentConfigPath = join(
  agentDir,
  "extensions",
  "subagent",
  "config.json",
);
const defaultAgentDir = join(homedir(), ".pi", "agent");
const piLensConfigPath =
  resolve(agentDir) === resolve(defaultAgentDir)
    ? join(homedir(), ".pi-lens", "config.json")
    : join(agentDir, "pi-lens-config.json");
const hermesMemoryConfigPath = join(agentDir, "hermes-memory-config.json");
const receiptPath = join(agentDir, "portable-install-state.json");
const lockPath = join(agentDir, ".portable-install.lock");
const piLensRoot = dirname(piLensConfigPath);

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function digestSnapshot(bytes) {
  return bytes === undefined ? null : sha256(bytes);
}

const operationFingerprint = sha256(
  Buffer.from(
    JSON.stringify({
      skipInstall,
      preservePackages,
      manifest,
      template,
      runtimePreferences,
      keybindingsTemplate: keybindingsTemplate ?? null,
      subagentConfig: subagentConfig ?? null,
      piLensConfig: piLensConfig ?? null,
      hermesMemoryConfig: hermesMemoryConfig ?? null,
    }),
  ),
);

const managedTargets = {
  settings: settingsPath,
  preferences: preferencesPath,
  keybindings: keybindingsPath,
  subagentConfig: subagentConfigPath,
  piLensConfig: piLensConfigPath,
  hermesMemoryConfig: hermesMemoryConfigPath,
};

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

function rejectProtectedSymlinks() {
  rejectSymlink(settingsPath, "settings.json");
  rejectSymlink(preferencesPath, "engineering-stack-preferences.json");
  rejectSymlink(keybindingsPath, "keybindings.json");
  rejectSymlink(subagentConfigPath, "subagent config.json");
  rejectSymlink(piLensConfigPath, "Pi Lens config.json");
  rejectSymlink(hermesMemoryConfigPath, "Hermes memory config.json");
  rejectSymlink(receiptPath, "portable-install-state.json");
  rejectSymlink(lockPath, "portable install lock");
  for (const [label, path] of Object.entries(managedTargets))
    assertSafeManagedPath(
      path,
      label === "piLensConfig" ? piLensRoot : agentDir,
      label,
    );
  assertSafeManagedPath(receiptPath, agentDir, "install receipt");
  assertSafeManagedPath(lockPath, agentDir, "portable install lock");
}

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

function desiredSettings(existing) {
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
    if (
      preservePackages ||
      (!workSafe && !legacyPackageIdentities.has(identity))
    )
      packages.set(identity, source);
  }
  if (!preservePackages)
    for (const source of manifest.packages)
      packages.set(packageIdentity(source), source);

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
  return {
    ...existing,
    theme: template.theme,
    defaultProvider: template.defaultProvider,
    defaultModel: template.defaultModel,
    defaultThinkingLevel: template.defaultThinkingLevel,
    ...(typeof template.transport === "string"
      ? { transport: template.transport }
      : {}),
    ...(template.retry
      ? { retry: deepMerge(existing.retry, template.retry) }
      : {}),
    ...(Array.isArray(template.enabledModels)
      ? { enabledModels: template.enabledModels }
      : {}),
    enableSkillCommands: template.enableSkillCommands,
    packages:
      preservePackages && Array.isArray(existing.packages)
        ? existing.packages
        : [...packages.values()],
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
}

function snapshot(path) {
  return existsSync(path) ? readFileSync(path) : undefined;
}

function outputDigests() {
  return Object.fromEntries(
    Object.entries(managedTargets).map(([label, path]) => [
      label,
      digestSnapshot(snapshot(path)),
    ]),
  );
}

function outputDigestsMatch(expected) {
  if (!expected || typeof expected !== "object" || Array.isArray(expected))
    return false;
  const current = outputDigests();
  return Object.keys(managedTargets).every(
    (label) =>
      (typeof expected[label] === "string" || expected[label] === null) &&
      expected[label] === current[label],
  );
}

function validCompleteReceipt(receipt) {
  return (
    receipt?.version === 2 &&
    receipt.status === "complete" &&
    receipt.package === manifest.selfPackage &&
    typeof receipt.transactionId === "string" &&
    receipt.transactionId.length > 0 &&
    typeof receipt.fencingToken === "string" &&
    receipt.fencingToken.length > 0 &&
    typeof receipt.operationFingerprint === "string" &&
    /^[a-f0-9]{64}$/.test(receipt.operationFingerprint) &&
    receipt.outputDigests &&
    typeof receipt.outputDigests === "object" &&
    !Array.isArray(receipt.outputDigests) &&
    Array.isArray(receipt.externalSideEffects) &&
    receipt.externalSideEffects.every(
      (effect) =>
        effect &&
        typeof effect.kind === "string" &&
        typeof effect.command === "string" &&
        Array.isArray(effect.args) &&
        effect.args.every((argument) => typeof argument === "string") &&
        effect.attempted === true &&
        effect.status === "succeeded" &&
        effect.succeeded === true &&
        effect.nonRollbackable === true &&
        (effect.beforeSettingsDigest === null ||
          /^[a-f0-9]{64}$/.test(effect.beforeSettingsDigest)) &&
        (effect.afterSettingsDigest === null ||
          /^[a-f0-9]{64}$/.test(effect.afterSettingsDigest)) &&
        typeof effect.settingsChanged === "boolean",
    ) &&
    typeof receipt.installed === "boolean" &&
    typeof receipt.startedAt === "string" &&
    Number.isFinite(Date.parse(receipt.startedAt)) &&
    typeof receipt.completedAt === "string" &&
    Number.isFinite(Date.parse(receipt.completedAt)) &&
    Date.parse(receipt.completedAt) >= Date.parse(receipt.startedAt) &&
    [
      "settingsChanged",
      "preferencesChanged",
      "keybindingsChanged",
      "subagentConfigChanged",
      "piLensConfigChanged",
      "hermesMemoryConfigChanged",
    ].every((field) => typeof receipt[field] === "boolean")
  );
}

function completedByWaitedOwner(receipt, ownership) {
  if (!validCompleteReceipt(receipt)) return false;
  return (
    receipt.operationFingerprint === operationFingerprint &&
    outputDigestsMatch(receipt.outputDigests) &&
    ownership.waitedOwners.some(
      (owner) =>
        owner.token === receipt.fencingToken &&
        owner.transactionId === receipt.transactionId,
    )
  );
}

rejectProtectedSymlinks();
if (dryRun) {
  process.stdout.write(
    `${JSON.stringify(
      {
        mode: "dry-run",
        agentDir,
        packages: manifest.packages.length,
        install: !skipInstall,
      },
      null,
      2,
    )}\n`,
  );
  process.exit(0);
}

mkdirSync(agentDir, { recursive: true, mode: 0o700 });
const ownership = await acquirePortableInstallLock(lockPath);
let output;
try {
  rejectSymlink(settingsPath, "settings.json");
  rejectSymlink(preferencesPath, "engineering-stack-preferences.json");
  rejectSymlink(keybindingsPath, "keybindings.json");
  rejectSymlink(subagentConfigPath, "subagent config.json");
  rejectSymlink(piLensConfigPath, "Pi Lens config.json");
  rejectSymlink(hermesMemoryConfigPath, "Hermes memory config.json");
  rejectSymlink(receiptPath, "portable-install-state.json");

  const priorReceipt = snapshot(receiptPath);
  const priorReceiptValue = priorReceipt
    ? parseJsonBytes(priorReceipt, receiptPath, "existing install receipt")
    : undefined;
  if (
    completedByWaitedOwner(priorReceiptValue, ownership) &&
    (skipInstall || priorReceiptValue.installed === true)
  ) {
    output = {
      mode: "applied",
      agentDir,
      packages: manifest.packages.length,
      installed: false,
      concurrentNoOp: true,
      waitedForTransaction: true,
      transactionId: priorReceiptValue.transactionId,
      settingsChanged: false,
      preferencesChanged: false,
      keybindingsChanged: false,
      subagentConfigChanged: false,
      piLensConfigChanged: false,
      hermesMemoryConfigChanged: false,
    };
  } else {
    const initialSettings = snapshot(settingsPath);
    const priorPreferences = snapshot(preferencesPath);
    const priorKeybindings = snapshot(keybindingsPath);
    const priorSubagentConfig = snapshot(subagentConfigPath);
    const priorPiLensConfig = snapshot(piLensConfigPath);
    const priorHermesMemoryConfig = snapshot(hermesMemoryConfigPath);
    const initialSettingsValue = parseJsonBytes(
      initialSettings,
      settingsPath,
      "existing Pi settings",
    );
    const transactionId = ownership.transactionId;
    const externalSideEffects = [];
    const pending = {
      version: 2,
      status: "pending",
      transactionId,
      fencingToken: ownership.token,
      package: manifest.selfPackage,
      installed: !skipInstall,
      startedAt: new Date().toISOString(),
      operationFingerprint,
      externalSideEffects,
    };
    let ownedPendingBytes = Buffer.from(`${JSON.stringify(pending)}\n`);
    const pendingPublication = publishOwnedManagedFile(
      receiptPath,
      priorReceipt,
      ownedPendingBytes,
      { transactionId, allowedRoot: agentDir, label: "install receipt" },
    );
    if (!pendingPublication.published)
      throw new Error(
        `Portable install receipt changed before pending publication: ${pendingPublication.reason}; conflict retained at ${pendingPublication.conflictSidecar}.`,
      );
    const persistPending = () => {
      const nextPendingBytes = Buffer.from(`${JSON.stringify(pending)}\n`);
      const promotion = publishOwnedPortableReceipt(
        receiptPath,
        ownedPendingBytes,
        nextPendingBytes,
        { transactionId, allowedRoot: agentDir },
      );
      if (!promotion.published)
        throw new Error(
          `Portable install command ledger fence changed: ${promotion.reason}; conflict retained at ${promotion.conflictSidecar}.`,
        );
      ownedPendingBytes = nextPendingBytes;
    };
    const publications = [];
    const publish = (path, before, next, allowedRoot, label) => {
      const published = Buffer.isBuffer(next) ? next : Buffer.from(next);
      assertSafeManagedPath(path, allowedRoot, label);
      if (before?.equals(published)) {
        publications.push({
          path,
          before,
          published,
          written: false,
          allowedRoot,
          label,
        });
        return false;
      }
      const promotion = publishOwnedManagedFile(path, before, published, {
        transactionId,
        allowedRoot,
        label,
      });
      if (!promotion.published)
        throw new Error(
          `${label} changed before fenced publication: ${promotion.reason}; conflict retained at ${promotion.conflictSidecar}.`,
        );
      const written = true;
      publications.push({
        path,
        before,
        published,
        written,
        allowedRoot,
        label,
      });
      return written;
    };

    const runExternalCommand = (kind, command, commandArgs, options) => {
      const beforeSettingsDigest = digestSnapshot(snapshot(settingsPath));
      const effect = {
        kind,
        command,
        args: commandArgs,
        attempted: true,
        status: "attempted",
        succeeded: null,
        nonRollbackable: true,
        beforeSettingsDigest,
        afterSettingsDigest: beforeSettingsDigest,
        settingsChanged: false,
      };
      externalSideEffects.push(effect);
      persistPending();
      let commandError;
      try {
        execFileSync(command, commandArgs, options);
        effect.succeeded = true;
        effect.status = "succeeded";
      } catch (error) {
        commandError = error;
        effect.succeeded = false;
        effect.status = "failed";
      } finally {
        effect.afterSettingsDigest = digestSnapshot(snapshot(settingsPath));
        effect.settingsChanged =
          effect.afterSettingsDigest !== effect.beforeSettingsDigest;
        persistPending();
      }
      if (commandError) throw commandError;
    };

    try {
      if (!skipInstall) {
        const installedIdentities = new Set(
          (Array.isArray(initialSettingsValue.packages)
            ? initialSettingsValue.packages
            : []
          ).map(packageIdentity),
        );
        for (const source of manifest.packages) {
          const alreadyConfigured = installedIdentities.has(
            packageIdentity(source),
          );
          runExternalCommand(
            alreadyConfigured ? "package-update" : "package-install",
            "pi",
            alreadyConfigured
              ? ["update", "--extension", source]
              : ["install", source],
            {
              stdio: "inherit",
              env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
            },
          );
        }
        runExternalCommand(
          "git-hook-install",
          process.execPath,
          [join(root, "scripts", "install-git-hooks.mjs")],
          { cwd: root, stdio: "inherit" },
        );
      }

      const priorSettings = snapshot(settingsPath);
      const freshSettingsValue = parseJsonBytes(
        priorSettings,
        settingsPath,
        "settings after package subprocesses",
      );
      const settings = desiredSettings(freshSettingsValue);
      const settingsChanged = publish(
        settingsPath,
        priorSettings,
        `${JSON.stringify(settings, null, 2)}\n`,
        agentDir,
        "settings.json",
      );
      const currentPreferences = parseJsonBytes(
        priorPreferences,
        preferencesPath,
        "existing runtime preferences",
      );
      const reconciledPreferences = {
        ...runtimePreferences,
        ...currentPreferences,
        modelFailover: runtimePreferences.modelFailover,
        ...(workSafe ? { modelAuto: false } : {}),
      };
      const preferencesChanged = publish(
        preferencesPath,
        priorPreferences,
        `${JSON.stringify(reconciledPreferences, null, 2)}\n`,
        agentDir,
        "engineering-stack-preferences.json",
      );
      const keybindingsChanged = keybindingsTemplate
        ? publish(
            keybindingsPath,
            priorKeybindings,
            `${JSON.stringify(
              deepMerge(
                parseJsonBytes(
                  priorKeybindings,
                  keybindingsPath,
                  "existing keybindings",
                ),
                keybindingsTemplate,
              ),
              null,
              2,
            )}\n`,
            agentDir,
            "keybindings.json",
          )
        : false;
      const publishOwnedConfig = (path, prior, config, label) => {
        if (!config) return false;
        const merged = deepMerge(
          parseJsonBytes(prior, path, `existing ${label}`),
          config,
        );
        return publish(
          path,
          prior,
          `${JSON.stringify(merged, null, 2)}\n`,
          path === piLensConfigPath ? piLensRoot : agentDir,
          label,
        );
      };
      const subagentConfigChanged = publishOwnedConfig(
        subagentConfigPath,
        priorSubagentConfig,
        subagentConfig,
        "subagent config",
      );
      const piLensConfigChanged = publishOwnedConfig(
        piLensConfigPath,
        priorPiLensConfig,
        piLensConfig,
        "Pi Lens config",
      );
      const hermesMemoryConfigChanged = publishOwnedConfig(
        hermesMemoryConfigPath,
        priorHermesMemoryConfig,
        hermesMemoryConfig,
        "Hermes memory config",
      );
      const expectedOutputDigests = Object.fromEntries(
        Object.entries(managedTargets).map(([label, path]) => {
          const publication = publications.find((item) => item.path === path);
          return [
            label,
            publication
              ? digestSnapshot(publication.published)
              : digestSnapshot(snapshot(path)),
          ];
        }),
      );
      if (!outputDigestsMatch(expectedOutputDigests))
        throw new Error(
          "A managed output changed before the transaction could be completed.",
        );
      const completed = {
        ...pending,
        status: "complete",
        completedAt: new Date().toISOString(),
        settingsChanged,
        preferencesChanged,
        keybindingsChanged,
        subagentConfigChanged,
        piLensConfigChanged,
        hermesMemoryConfigChanged,
        operationFingerprint,
        outputDigests: expectedOutputDigests,
      };
      const completedBytes = Buffer.from(`${JSON.stringify(completed)}\n`);
      const completionPromotion = publishOwnedPortableReceipt(
        receiptPath,
        ownedPendingBytes,
        completedBytes,
        { transactionId, allowedRoot: agentDir },
      );
      if (!completionPromotion.published)
        throw new Error(
          `Portable install receipt fence changed before completion publication: ${completionPromotion.reason}; conflict retained at ${completionPromotion.conflictSidecar}.`,
        );
      output = {
        mode: "applied",
        agentDir,
        packages: manifest.packages.length,
        installed: !skipInstall,
        concurrentNoOp: false,
        waitedForTransaction: ownership.waited,
        transactionId,
        settingsChanged,
        preferencesChanged,
        keybindingsChanged,
        subagentConfigChanged,
        piLensConfigChanged,
        hermesMemoryConfigChanged,
      };
    } catch (error) {
      pending.repairNeeded = externalSideEffects.some(
        (effect) =>
          effect.succeeded === true ||
          effect.succeeded === false ||
          effect.settingsChanged,
      );
      const failed = failPortableInstallTransaction({
        receiptPath,
        pending,
        pendingBytes: ownedPendingBytes,
        error,
        publications,
        allowedRoot: agentDir,
      });
      if (failed.rollbackConflicts.length > 0)
        throw new Error(
          `${String(error)}; rollback conflicts: ${failed.rollbackConflicts
            .map((conflict) => conflict.path)
            .join(", ")}`,
        );
      throw error;
    }
  }
} finally {
  await ownership.release();
}

process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
