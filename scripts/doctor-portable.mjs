#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readPackageJson } from "./lib/package-profile.mjs";
import {
  assertSafeManagedPath,
  inspectPortableInstallLock,
} from "./lib/portable-install-transaction.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`invalid ${label} JSON at ${path}: ${String(error)}`);
  }
}
const manifest = readJson(
  join(root, "portable", "manifest.json"),
  "portable manifest",
);
const workSafe = manifest.profile === "work-safe";
const releaseManifest = readJson(join(root, "portable", "release-manifest.json"), "portable release manifest");
const template = readJson(
  join(root, "portable", "settings.template.json"),
  "portable settings template",
);
readJson(
  join(root, manifest.runtimePreferences),
  "runtime preferences template",
);
const keybindingsTemplate = manifest.keybindings
  ? readJson(join(root, manifest.keybindings), "keybindings template")
  : undefined;
const agentDir =
  process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const defaultAgentDir = resolve(join(homedir(), ".pi", "agent"));
const settingsPath = join(agentDir, "settings.json");
const receiptPath = join(agentDir, "portable-install-state.json");
const lockPath = join(agentDir, ".portable-install.lock");
const piLensConfigPath =
  resolve(agentDir) === defaultAgentDir
    ? join(homedir(), ".pi-lens", "config.json")
    : join(agentDir, "pi-lens-config.json");
const managedDigestLabels = [
  "settings",
  "preferences",
  "keybindings",
  "subagentConfig",
  "piLensConfig",
  "hermesMemoryConfig",
];
const failures = [];
function verifySafePath(path, allowedRoot, label) {
  try {
    assertSafeManagedPath(path, allowedRoot, label);
  } catch (error) {
    failures.push(`unsafe ${label} path: ${String(error)}`);
    return false;
  }
  return true;
}
function isSymlink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}
function hasSymlinkComponent(base, candidate) {
  const relative = resolve(candidate).slice(resolve(base).length).split(/[\\/]+/).filter(Boolean);
  let current = resolve(base);
  if (isSymlink(current)) return true;
  for (const segment of relative) {
    current = join(current, segment);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}
let settings = {};
if (isSymlink(settingsPath)) {
  failures.push(`symlinked settings are unsafe: ${settingsPath}`);
} else if (!verifySafePath(settingsPath, agentDir, "settings")) {
  // The path failure above is the actionable diagnosis.
} else if (existsSync(settingsPath)) {
  try {
    settings = readJson(settingsPath, "Pi settings");
  } catch (error) {
    failures.push(`invalid settings JSON: ${String(error)}`);
  }
} else failures.push(`missing settings: ${settingsPath}`);
const lock = inspectPortableInstallLock(lockPath);
if (lock.state === "dead")
  failures.push(
    `portable installation lock belongs to a dead process incarnation: ${lockPath}`,
  );
else if (lock.state === "malformed")
  failures.push(`portable installation lock is malformed: ${lockPath}`);

verifySafePath(lockPath, agentDir, "portable install lock");
let receiptPresent = false;
let liveReceiptMatchesOwner = false;
if (isSymlink(receiptPath))
  failures.push(`symlinked install receipt is unsafe: ${receiptPath}`);
else if (!verifySafePath(receiptPath, agentDir, "install receipt")) {
  // The path failure above is the actionable diagnosis.
}
else if (existsSync(receiptPath)) {
  receiptPresent = true;
  try {
    const receipt = readJson(receiptPath, "portable install receipt");
    const validBase =
      receipt?.version === 2 &&
      typeof receipt.transactionId === "string" &&
      receipt.transactionId.length > 0 &&
      typeof receipt.fencingToken === "string" &&
      receipt.fencingToken.length > 0 &&
      receipt.package === manifest.selfPackage &&
      typeof receipt.operationFingerprint === "string" &&
      /^[a-f0-9]{64}$/.test(receipt.operationFingerprint) &&
      Array.isArray(receipt.externalSideEffects) &&
      receipt.externalSideEffects.every(
        (effect) =>
          effect &&
          typeof effect.kind === "string" &&
          typeof effect.command === "string" &&
          Array.isArray(effect.args) &&
          effect.args.every((argument) => typeof argument === "string") &&
          effect.attempted === true &&
          ["attempted", "succeeded", "failed"].includes(effect.status) &&
          (effect.status === "attempted"
            ? effect.succeeded === null
            : typeof effect.succeeded === "boolean") &&
          effect.nonRollbackable === true &&
          (effect.beforeSettingsDigest === null ||
            /^[a-f0-9]{64}$/.test(effect.beforeSettingsDigest)) &&
          (effect.afterSettingsDigest === null ||
            /^[a-f0-9]{64}$/.test(effect.afterSettingsDigest)) &&
          typeof effect.settingsChanged === "boolean",
      ) &&
      typeof receipt.installed === "boolean" &&
      typeof receipt.startedAt === "string" &&
      Number.isFinite(Date.parse(receipt.startedAt));
    const validComplete =
      receipt?.status === "complete" &&
      typeof receipt.completedAt === "string" &&
      Number.isFinite(Date.parse(receipt.completedAt)) &&
      Date.parse(receipt.completedAt) >= Date.parse(receipt.startedAt) &&
      receipt.outputDigests &&
      typeof receipt.outputDigests === "object" &&
      !Array.isArray(receipt.outputDigests) &&
      managedDigestLabels.every(
        (label) =>
          /^[a-f0-9]{64}$/.test(receipt.outputDigests[label]) ||
          receipt.outputDigests[label] === null,
      ) &&
      receipt.externalSideEffects.every(
        (effect) => effect.status === "succeeded" && effect.succeeded === true,
      ) &&
      [
        "settingsChanged",
        "preferencesChanged",
        "keybindingsChanged",
        "subagentConfigChanged",
        "piLensConfigChanged",
        "hermesMemoryConfigChanged",
      ].every((field) => typeof receipt[field] === "boolean");
    const validFailed =
      receipt?.status === "failed" &&
      typeof receipt.failedAt === "string" &&
      Number.isFinite(Date.parse(receipt.failedAt)) &&
      typeof receipt.error === "string" &&
      typeof receipt.repairNeeded === "boolean" &&
      Array.isArray(receipt.rollbackConflicts) &&
      receipt.rollbackConflicts.every(
        (conflict) =>
          conflict &&
          typeof conflict.path === "string" &&
          typeof conflict.reason === "string",
      );
    if (
      !validBase ||
      (receipt.status === "complete" && !validComplete) ||
      (receipt.status === "failed" && !validFailed) ||
      !["pending", "complete", "failed"].includes(receipt.status)
    )
      failures.push(`portable install receipt is malformed: ${receiptPath}`);
    else if (receipt.status === "pending") {
      if (
        lock.state !== "live" ||
        lock.owner.token !== receipt.fencingToken ||
        lock.owner.transactionId !== receipt.transactionId
      )
        failures.push(
          `portable installation has an abandoned pending receipt: ${receiptPath}`,
        );
      else liveReceiptMatchesOwner = true;
    } else if (receipt.status === "failed") {
      const conflicts = Array.isArray(receipt.rollbackConflicts)
        ? receipt.rollbackConflicts.length
        : 0;
      failures.push(
        `portable installation failed${conflicts ? ` with ${conflicts} rollback conflict(s)` : ""}: ${receiptPath}`,
      );
    } else if (lock.state === "live") {
      if (
        lock.owner.token === receipt.fencingToken &&
        lock.owner.transactionId === receipt.transactionId
      )
        liveReceiptMatchesOwner = true;
      else
        failures.push(
          `portable completed receipt does not match the live install owner: ${receiptPath}`,
        );
    }
  } catch (error) {
    failures.push(`invalid portable install receipt: ${String(error)}`);
  }
}
if (
  lock.state === "live" &&
  (!receiptPresent || liveReceiptMatchesOwner)
)
  failures.push(
    `portable installation is in progress; retry after process ${lock.owner.pid} completes`,
  );

const transactionArtifactPrefixes = [
  "settings.json",
  "engineering-stack-preferences.json",
  "keybindings.json",
  "config.json",
  "pi-lens-config.json",
  "hermes-memory-config.json",
  "portable-install-state.json",
];
function transactionArtifactName(name) {
  return transactionArtifactPrefixes.some(
    (prefix) =>
      (name.startsWith(`${prefix}.claim.`) ||
        name.startsWith(`${prefix}.stage.`) ||
        name.startsWith(`${prefix}.rollback-conflict`) ||
        name.startsWith(`${prefix}.`) && name.endsWith(".conflict.json")),
  );
}
function findTransactionArtifacts(directory, found = []) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (path === lockPath) continue;
    if (transactionArtifactName(entry.name)) found.push(path);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      findTransactionArtifacts(path, found);
      continue;
    }
  }
  return found;
}
const artifactRoots = [agentDir, dirname(piLensConfigPath)].filter(
  (path, index, roots) =>
    roots.findIndex((candidate) => resolve(candidate) === resolve(path)) === index,
);
const artifacts = new Set();
for (const artifactRoot of artifactRoots) {
  if (!verifySafePath(artifactRoot, artifactRoot, "transaction artifact root"))
    continue;
  for (const artifact of findTransactionArtifacts(artifactRoot))
    artifacts.add(resolve(artifact));
}
for (const artifact of artifacts)
  failures.push(`unresolved portable transaction artifact: ${artifact}`);
const installedPackages = new Set(
  Array.isArray(settings.packages) ? settings.packages : [],
);
const gitPackageRoot = (source) => {
  if (typeof source !== "string" || !source.startsWith("git:")) return;
  const withoutRef = source.slice(4).replace(/@[^@/]+$/, "");
  const [host, ...segments] = withoutRef.split("/");
  if (!host || segments.length < 2) return;
  return join(agentDir, "git", host.toLowerCase(), ...segments);
};
const managedPackageRoot = gitPackageRoot(manifest.selfPackage);
const canonicalPath = (path) => {
  try {
    return realpathSync(resolve(path));
  } catch {
    return resolve(path);
  }
};
const configuredLocalCandidate = [...installedPackages].some(
  (source) =>
    typeof source === "string" &&
    !source.startsWith("git:") &&
    !source.startsWith("npm:") &&
    canonicalPath(resolve(agentDir, source)) === canonicalPath(root),
);
const managedPackagePresent = Boolean(
  managedPackageRoot && existsSync(join(managedPackageRoot, "package.json")),
);
if (managedPackageRoot && isSymlink(managedPackageRoot))
  failures.push(`symlinked managed package root is unsafe: ${managedPackageRoot}`);
// Settings advertising the umbrella package are not proof it was installed.
// Never fall back to this source checkout for production-runtime verification.
if (installedPackages.has(manifest.selfPackage) && !managedPackagePresent)
  failures.push(`missing managed portable package: ${managedPackageRoot}`);
const verificationRoot = configuredLocalCandidate
  ? root
  : managedPackagePresent
    ? managedPackageRoot
    : root;
const productionVerification =
  !configuredLocalCandidate && verificationRoot === managedPackageRoot;
for (const source of manifest.packages)
  if (!installedPackages.has(source) && !configuredLocalCandidate)
    failures.push(`missing portable package: ${source}`);
const packageIdentity = (source) => {
  if (typeof source !== "string") return JSON.stringify(source);
  if (source.startsWith("git:")) return source.replace(/@[^@/]+$/, "");
  if (!source.startsWith("npm:")) return source;
  const separator = source.lastIndexOf("@");
  return separator > 4 ? source.slice(0, separator) : source;
};
const legacyIdentities = new Set(
  (manifest.legacyPackageSources ?? []).map(packageIdentity),
);
for (const source of installedPackages)
  if (legacyIdentities.has(packageIdentity(source)))
    failures.push(
      `legacy top-level package duplicates umbrella resources: ${source}`,
    );
if (
  workSafe &&
  (installedPackages.size !== manifest.packages.length ||
    manifest.packages.some((source) => !installedPackages.has(source)))
)
  failures.push("work-safe packages must exactly match the profile manifest");
const packageManifest = readPackageJson(verificationRoot);
const expectedIdentity = manifest.packageIdentity ?? {};
if (productionVerification || configuredLocalCandidate) {
  const label = productionVerification ? "managed package" : "local candidate";
  if (packageManifest.name !== expectedIdentity.name)
    failures.push(`${label} name mismatch: ${packageManifest.name}`);
  if (packageManifest.version !== expectedIdentity.version)
    failures.push(
      `${label} version mismatch: ${packageManifest.version}`,
    );
}
if (productionVerification) {
  const expectedCommit = releaseManifest.personal?.commit;
  if (typeof expectedCommit === "string" && expectedCommit) {
    try {
      const actualCommit = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: managedPackageRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (actualCommit !== expectedCommit)
        failures.push(`managed package commit mismatch: ${actualCommit} != ${expectedCommit}`);
    } catch {
      failures.push("managed package commit cannot be read for required provenance");
    }
  }
}
// Resource/dependency expectations are source-trusted, never taken from an
// arbitrary managed manifest that is being verified.
const expectedVersions = new Map();
const expectedLockPath = join(root, "package-lock.json");
if (existsSync(expectedLockPath)) {
  const expectedLock = readJson(expectedLockPath, "package lock");
  for (const name of manifest.umbrellaPackages ?? []) {
    const version = expectedLock.packages?.[`node_modules/${name}`]?.version;
    if (typeof version === "string") expectedVersions.set(name, version);
  }
} else {
  // npm intentionally excludes package-lock.json from packed packages. The
  // generated lock-bound inventory carries the same top-level version facts
  // so a production tarball remains diagnosable without weakening identity.
  const inventory = readJson(
    join(root, "portable", "inventory.personal.json"),
    "personal package inventory",
  );
  for (const item of inventory.packages ?? [])
    if (
      item?.direct === true &&
      typeof item.name === "string" &&
      typeof item.version === "string"
    )
      expectedVersions.set(item.name, item.version);
}
for (const name of manifest.umbrellaPackages ?? []) {
  const dependencyRoot = join(verificationRoot, "node_modules", name);
  const dependencyManifestPath = join(dependencyRoot, "package.json");
  if (!existsSync(dependencyManifestPath)) {
    failures.push(`missing umbrella dependency: ${name}`);
    continue;
  }
  if (productionVerification && hasSymlinkComponent(verificationRoot, dependencyManifestPath))
    failures.push(`symlinked umbrella dependency is unsafe: ${name}`);
  const dependencyManifest = readJson(dependencyManifestPath, `${name} package`);
  const expectedVersion = expectedVersions.get(name);
  if (dependencyManifest.name !== name)
    failures.push(`umbrella dependency name mismatch: ${name}`);
  if (expectedVersion && dependencyManifest.version !== expectedVersion)
    failures.push(`umbrella dependency version mismatch: ${name}`);
}
for (const resourcePath of manifest.requiredResources ?? []) {
  const resource = join(verificationRoot, resourcePath);
  if (!existsSync(resource)) {
    failures.push(`missing package-owned resource: ${resourcePath}`);
    continue;
  }
  if (productionVerification && hasSymlinkComponent(verificationRoot, resource))
    failures.push(`symlinked package-owned resource is unsafe: ${resourcePath}`);
}
if (productionVerification)
  for (const forbidden of [
    "node_modules/@earendil-works/pi-coding-agent",
    "node_modules/@mariozechner/pi-coding-agent",
  ])
    if (existsSync(join(verificationRoot, forbidden)))
      failures.push(`nested Pi core is forbidden: ${forbidden}`);
const preferencesPath = join(agentDir, "engineering-stack-preferences.json");
const keybindingsPath = join(agentDir, "keybindings.json");
let preferences = {};
if (!verifySafePath(preferencesPath, agentDir, "runtime preferences")) {
  // The path failure above is the actionable diagnosis.
} else if (isSymlink(preferencesPath))
  failures.push(`symlinked runtime preferences are unsafe: ${preferencesPath}`);
else if (!existsSync(preferencesPath))
  failures.push(`missing runtime preferences: ${preferencesPath}`);
else {
  preferences = readJson(preferencesPath, "runtime preferences");
  if (!["manual", "auto"].includes(preferences.approvalMode))
    failures.push("runtime approval preference is invalid");
  if (typeof preferences.defaultWorkspace !== "string")
    failures.push("runtime defaultWorkspace preference is invalid");
  else if (preferences.defaultWorkspace.trim()) {
    try {
      const configured = realpathSync(resolve(preferences.defaultWorkspace));
      const repository = realpathSync(
        execFileSync("git", ["rev-parse", "--show-toplevel"], {
          cwd: configured,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim(),
      );
      if (configured !== repository)
        failures.push("runtime defaultWorkspace must be a Git repository root");
    } catch {
      failures.push("runtime defaultWorkspace is not an available Git repository");
    }
  }
  if (typeof preferences.modelAuto !== "boolean")
    failures.push("runtime model-auto preference is invalid");
  if (preferences.modelFailover !== true)
    failures.push("transient model failover must remain enabled");
}
if (keybindingsTemplate) {
  if (!verifySafePath(keybindingsPath, agentDir, "keybindings")) {
    // The path failure above is the actionable diagnosis.
  } else if (isSymlink(keybindingsPath))
    failures.push(`symlinked keybindings are unsafe: ${keybindingsPath}`);
  else if (!existsSync(keybindingsPath))
    failures.push(`missing keybindings: ${keybindingsPath}`);
  else {
    const keybindings = readJson(keybindingsPath, "keybindings");
    for (const [action, binding] of Object.entries(keybindingsTemplate))
      if (JSON.stringify(keybindings[action]) !== JSON.stringify(binding))
        failures.push(`keybinding mismatch: ${action}`);
  }
}
for (const key of ["theme", "defaultThinkingLevel", "enableSkillCommands"]) {
  if (settings[key] !== template[key])
    failures.push(`portable setting mismatch: ${key}`);
}
if (
  Array.isArray(template.enabledModels) &&
  JSON.stringify(settings.enabledModels) !==
    JSON.stringify(template.enabledModels)
)
  failures.push("portable setting mismatch: enabledModels");
const selectedModel = `${settings.defaultProvider}/${settings.defaultModel}`;
const autoPool = new Set([
  "openai-codex/gpt-5.6-terra",
  "openai-codex/gpt-5.6-sol",
]);
if (workSafe && preferences.modelAuto === true)
  failures.push("work-safe profile requires deterministic modelAuto=false");
else if (preferences.modelAuto === true) {
  if (!autoPool.has(selectedModel))
    failures.push(
      `model-auto selected a model outside its pool: ${selectedModel}`,
    );
} else if (
  settings.defaultProvider !== template.defaultProvider ||
  settings.defaultModel !== template.defaultModel
)
  failures.push(
    "portable default provider/model mismatch while model-auto is off",
  );
if (settings.subagents?.maxThinking !== "high")
  failures.push("subagent maxThinking must be high");
for (const model of settings.subagents?.modelScope?.allow ?? [])
  if (/^(?:kimi-coding|kilo|cline)\//.test(model))
    failures.push(`ambient subagent provider remains enabled: ${model}`);

function verifyTemplateSubset(actual, expected, label, trail = "") {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || expected.some((value) => !actual.includes(value)))
      failures.push(`${label} mismatch: ${trail}`);
    return;
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object" || Array.isArray(actual)) {
      failures.push(`${label} mismatch: ${trail || "<root>"}`);
      return;
    }
    for (const [key, value] of Object.entries(expected))
      verifyTemplateSubset(actual[key], value, label, trail ? `${trail}.${key}` : key);
    return;
  }
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    failures.push(`${label} mismatch: ${trail}`);
}

for (const [manifestKey, path, label] of [
  ["subagentConfig", join(agentDir, "extensions", "subagent", "config.json"), "subagent config"],
  ["piLensConfig", piLensConfigPath, "Pi Lens config"],
  ["hermesMemoryConfig", join(agentDir, "hermes-memory-config.json"), "Hermes memory config"],
]) {
  if (!manifest[manifestKey]) continue;
  const allowedRoot = label === "Pi Lens config" ? dirname(path) : agentDir;
  if (!verifySafePath(path, allowedRoot, label)) continue;
  if (isSymlink(path)) failures.push(`symlinked ${label} is unsafe: ${path}`);
  else if (!existsSync(path)) failures.push(`missing ${label}: ${path}`);
  else
    verifyTemplateSubset(
      readJson(path, label),
      readJson(join(root, manifest[manifestKey]), `${label} template`),
      label,
    );
}
if (workSafe) {
  if (JSON.stringify(settings.subagents) !== JSON.stringify(template.subagents))
    failures.push(
      "work-safe subagents must exactly match the profile template",
    );
  for (const key of ["extensions", "skills", "prompts", "themes"])
    if (!Array.isArray(settings[key]) || settings[key].length !== 0)
      failures.push(`work-safe top-level ${key} must be empty`);
  if (settings.httpProxy !== undefined)
    failures.push(
      "work-safe httpProxy must be absent unless explicitly policy-approved",
    );
  if (!new Set(template.enabledModels).has(selectedModel))
    failures.push(
      `work-safe selected model is not allowlisted: ${selectedModel}`,
    );
}
process.stdout.write(
  `${JSON.stringify({ agentDir, verificationRoot: productionVerification ? "<managed-package>" : configuredLocalCandidate ? "<local-candidate>" : "<source-checkout>", expectedPackages: manifest.packages.length, installedPackages: manifest.packages.filter((source) => installedPackages.has(source)).length + (configuredLocalCandidate ? 1 : 0), failures }, null, 2)}\n`,
);
if (failures.length) process.exit(1);
