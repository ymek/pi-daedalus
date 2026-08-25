import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const PACKAGE_PINS = {
  "@juicesharp/rpiv-ask-user-question": "2.7.0",
  "pi-hermes-memory": "file:packages/pi-hermes-memory",
  "pi-lens": "4.1.1",
  "pi-subagents": "0.55.0",
  "pi-web-access": "0.24.2",
} as const;

async function json(path: string): Promise<any> {
  return JSON.parse(await readFile(path, "utf8"));
}

test("umbrella declares every pinned Pi package as a bundled dependency", async () => {
  const pkg = await json(join(root, "package.json"));
  for (const [name, pin] of Object.entries(PACKAGE_PINS))
    assert.equal(pkg.dependencies?.[name], pin, `${name} pin`);
  assert.deepEqual(
    [...(pkg.bundledDependencies ?? [])].sort(),
    Object.keys(PACKAGE_PINS).sort(),
  );
});

test("install-script policy permits only pinned reviewed dependency scripts", async () => {
  const pkg = await json(join(root, "package.json"));
  const hermes = await json(join(root, "packages/pi-hermes-memory/package.json"));
  assert.equal(hermes.dependencies?.["better-sqlite3"], "^13.0.3");
  assert.deepEqual(pkg.allowScripts, {
    "@google/genai@1.52.0": true,
    "better-sqlite3@13.0.3": true,
    "protobufjs@7.6.5": true,
  });
});

test("clean-install rejects every unreviewed dependency script", async () => {
  const script = await readFile(join(root, "scripts/test-clean-install.mjs"), "utf8");
  assert.match(script, /\["ci", "--strict-allow-scripts",/);
  assert.match(script, /\[\s*"install",\s*"--strict-allow-scripts",/);
});

test("npm warning exceptions are exact, versioned, and dev-only", async () => {
  const policy = await json(join(root, "policies/npm-warning-exceptions.json"));
  assert.deepEqual(policy, {
    schemaVersion: 1,
    exceptions: [
      {
        package: "node-domexception",
        version: "1.0.0",
        message:
          "deprecated node-domexception@1.0.0: Use your platform's native DOMException instead",
        expectedOccurrences: 2,
        scope: "development-only",
        dependencyPaths: [
          "@earendil-works/pi-ai@0.84.3 > @google/genai@1.52.0 > google-auth-library > gaxios > node-fetch@3.3.2 > fetch-blob@3.2.0 > node-domexception@1.0.0",
          "@earendil-works/pi-coding-agent@0.84.2 > @earendil-works/pi-ai@0.84.2 > @google/genai@1.52.0 > google-auth-library > gaxios > node-fetch@3.3.2 > fetch-blob@3.2.0 > node-domexception@1.0.0",
        ],
        rationale:
          "Both Pi development dependencies still pin node-fetch 3 through Google authentication; the packed runtime excludes these host development packages.",
      },
    ],
  });
});

test("umbrella manifest exposes only the lean default runtime resources", async () => {
  const pkg = await json(join(root, "package.json"));
  const serialized = JSON.stringify(pkg.pi);
  for (const name of [
    "@juicesharp/rpiv-ask-user-question",
    "pi-hermes-memory",
    "pi-lens",
    "pi-subagents",
    "pi-web-access",
  ])
    assert.match(serialized, new RegExp(`node_modules/${name.replace("/", "\\/")}`));
  for (const name of [
    "context-mode",
    "pi-adaptive-thinking",
    "pi-black",
    "pi-chrome",
    "pi-clear",
    "pi-defender",
    "pi-extensions",
    "pi-free",
    "pi-superpowers",
    "pi-ui-workflow",
  ])
    assert.doesNotMatch(serialized, new RegExp(`node_modules/${name}`));
  for (const kind of ["extensions", "skills", "prompts"])
    for (const relative of pkg.pi?.[kind] ?? [])
      assert.equal(existsSync(join(root, relative)), true, `${kind}: ${relative}`);
});

test("production Git install omits host Pi peers while tests retain dev types", async () => {
  const npmrc = await readFile(join(root, ".npmrc"), "utf8");
  assert.match(npmrc, /^legacy-peer-deps=true$/m);
  const pkg = await json(join(root, "package.json"));
  const lock = await json(join(root, "package-lock.json"));
  assert.equal(pkg.peerDependencies?.["@earendil-works/pi-coding-agent"], "*");
  assert.equal(
    pkg.peerDependenciesMeta?.["@earendil-works/pi-coding-agent"]?.optional,
    true,
  );
  assert.equal(pkg.devDependencies?.["@earendil-works/pi-coding-agent"], "0.84.2");
  assert.equal(
    lock.packages?.["node_modules/@earendil-works/pi-coding-agent"]?.dev,
    true,
  );
  assert.equal(
    lock.packages?.["node_modules/@mariozechner/pi-coding-agent"],
    undefined,
  );
});

test("runtime dependency graph contains no Git or nested Pi-core packages", async () => {
  const lock = await json(join(root, "package-lock.json"));
  for (const [name, entry] of Object.entries(lock.packages ?? {})) {
    if (!name.startsWith("node_modules/")) continue;
    assert.doesNotMatch(String((entry as { resolved?: string }).resolved ?? ""), /^git\+|git@|ssh:/);
  }
  assert.equal(lock.packages?.["node_modules/@mariozechner/pi-coding-agent"], undefined);
});

test("portable installer requires but never installs Pi core", async () => {
  const script = await readFile(join(root, "portable/install.sh"), "utf8");
  assert.match(script, /command -v pi/);
  assert.match(script, /pi --version/);
  assert.doesNotMatch(script, /npm install --global|pi update --self/);
  const powershell = await readFile(join(root, "portable/install.ps1"), "utf8");
  assert.match(powershell, /Get-Command pi/);
  assert.match(powershell, /pi --version/);
  assert.doesNotMatch(powershell, /npm install|pi update --self/i);
});

test("portable manifest installs only the umbrella source", async () => {
  const manifest = await json(join(root, "portable/manifest.json"));
  assert.deepEqual(manifest.packages, [manifest.selfPackage]);
  assert.equal(Array.isArray(manifest.umbrellaPackages), true);
  assert.deepEqual(
    [...manifest.umbrellaPackages].sort(),
    Object.keys(PACKAGE_PINS).sort(),
  );
});
