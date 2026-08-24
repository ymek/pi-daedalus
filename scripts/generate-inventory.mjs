#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
if (process.argv.slice(2).some((arg) => arg !== "--check"))
  throw new Error("Usage: node scripts/generate-inventory.mjs [--check]");

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Invalid JSON at ${path}: ${String(error)}`);
  }
}

const pkg = readJson(join(root, "package.json"));
const workSafe = existsSync(
  join(root, "policies", "work-safe-endpoints.json"),
);
const profile = workSafe ? "work-safe" : "personal";
const lockPath = join(root, "package-lock.json");
const lockBytes = readFileSync(lockPath);
const lock = readJson(lockPath);
const directNames = new Set(pkg.bundledDependencies);
const directNetworkClass = {
  "pi-free": "model-provider",
  "pi-black": "model-provider",
  "pi-web-access": "general-web-tool",
  "pi-chrome": "local-browser-control",
  "context-mode": "local-and-opt-in-hosted-network",
};
const resourceKinds = ["extensions", "skills", "prompts", "themes"];
const lockEntries = Object.entries(lock.packages ?? {})
  .filter(([installPath, entry]) => {
    if (!installPath.startsWith("node_modules/")) return false;
    const packagePath = join(root, installPath, "package.json");
    if (!existsSync(packagePath)) return false;
    const name = readJson(packagePath).name;
    return entry.inBundle === true || directNames.has(name);
  })
  .sort(([left], [right]) => left.localeCompare(right));

const packages = lockEntries.map(([installPath, lockEntry]) => {
  const manifestPath = join(root, installPath, "package.json");
  const dependency = readJson(manifestPath);
  const direct = directNames.has(dependency.name);
  const resources = {};
  for (const kind of resourceKinds)
    resources[kind] = direct
      ? (pkg.pi?.[kind] ?? []).filter((path) =>
          path.includes(`/node_modules/${dependency.name}/`),
        )
      : [];
  const lifecycleScripts = Object.fromEntries(
    Object.entries(dependency.scripts ?? {}).filter(([script]) =>
      /^(?:preinstall|install|postinstall|prepare|prepublishOnly)$/i.test(script),
    ),
  );
  const nativeRisk =
    Object.keys(lifecycleScripts).length > 0 ||
    Object.keys(dependency.dependencies ?? {}).some((name) =>
      /(?:node-gyp|prebuild|bindings|napi|native)/i.test(name),
    );
  let networkClass = "transitive-local-library";
  if (direct)
    networkClass = directNetworkClass[dependency.name] ?? "local-runtime";
  else if (nativeRisk) networkClass = "transitive-install-or-native-risk";
  return {
    name: dependency.name,
    version: dependency.version,
    installPath,
    direct,
    source: direct
      ? pkg.dependencies[dependency.name]
      : (lockEntry.resolved ?? "transitive-lock-entry"),
    resolved: lockEntry.resolved ?? null,
    integrity: lockEntry.integrity ?? null,
    license: dependency.license ?? "UNKNOWN",
    networkClass,
    nativeRisk,
    lifecycleScripts,
    resources,
  };
});
const inventory = {
  schemaVersion: 1,
  profile,
  package: `${pkg.name}@${pkg.version}`,
  lockSha256: createHash("sha256").update(lockBytes).digest("hex"),
  piCoreBundled: false,
  authenticationBundled: false,
  directPackageCount: directNames.size,
  packageCount: packages.length,
  packages,
};
const output = `${JSON.stringify(inventory, null, 2)}\n`;
const destination = join(
  root,
  "portable",
  `inventory.${workSafe ? "work-safe" : "personal"}.json`,
);
if (check) {
  if (!existsSync(destination) || readFileSync(destination, "utf8") !== output)
    throw new Error(`portable/inventory.${profile}.json is stale`);
  process.stdout.write(
    `${profile} inventory current: ${directNames.size} direct / ${packages.length} payload packages\n`,
  );
} else {
  writeFileSync(destination, output);
  process.stdout.write(
    `generated ${profile} inventory: ${directNames.size} direct / ${packages.length} payload packages\n`,
  );
}
