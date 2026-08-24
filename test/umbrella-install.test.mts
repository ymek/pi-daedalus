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
