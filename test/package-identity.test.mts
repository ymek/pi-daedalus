import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

async function json(path: string): Promise<any> {
  return JSON.parse(await readFile(join(root, path), "utf8"));
}

test("brand-facing package identity is neutral while hosted and internal identities stay compatible", async () => {
  const packageJson = await json("package.json");
  const lock = await json("package-lock.json");
  const catalog = await json("catalog.json");
  const inventory = await json("portable/inventory.personal.json");
  const release = await json("portable/release-manifest.json");
  const portable = await json("portable/manifest.json");
  const readme = await readFile(join(root, "README.md"), "utf8");

  assert.equal(packageJson.name, "pi-developer-packages");
  assert.equal(packageJson.version, "4.4.0");
  assert.equal(lock.name, "pi-developer-packages");
  assert.equal(lock.version, "4.4.0");
  assert.equal(lock.packages[""].name, "pi-developer-packages");
  assert.equal(lock.packages[""].version, "4.4.0");
  assert.equal(
    packageJson.repository.url,
    "https://github.com/TradeWithCash2025/Pi-Agent-setup.git",
  );
  assert.ok(
    packageJson.pi.extensions.includes("./extensions/developer-board/index.ts"),
  );
  assert.ok(
    packageJson.pi.extensions.includes("./extensions/setup-reconciler/index.ts"),
  );
  assert.equal(packageJson.pi.extensions.length, 12);
  assert.equal(
    packageJson.pi.extensions.at(-1),
    "./extensions/conductor/index.ts",
    "Conductor must reconcile the final initial active-tool surface after every package extension loads",
  );
  assert.equal(catalog.package, "pi-developer-packages");
  assert.equal(inventory.package, "pi-developer-packages@4.4.0");
  assert.equal(release.version, "4.4.0");
  assert.equal(release.releaseStatus, "published");
  assert.equal(release.plannedTag, "v4.4.0");
  assert.equal(release.personal.tag, "v4.4.0", "published personal tag is immutable");
  assert.equal(release.personal.commit, "74e271d47730330b9920f969c3cd8c8caee0ba4a");
  assert.equal(
    release.personal.lockSha256,
    "7db7029f9bd3a4bf784815d37496314e4d546089544ced4d6fcf0b80e35c0138",
    "published metadata must bind the immutable v4.4.0 lock bytes, not this working tree",
  );
  assert.equal(
    release.candidate.inventoryLockSha256,
    createHash("sha256").update(await readFile(join(root, "package-lock.json"))).digest("hex"),
    "candidate inventory provenance remains separate from the published tag",
  );
  assert.equal(portable.candidateVersion, "4.4.0");
  assert.match(
    portable.selfPackage,
    /@v4\.4\.0$/,
    "portable install source pins the published tag",
  );
  assert.match(readme.split("\n")[0] ?? "", /Pi Developer Packages/);
  assert.match(readme, /post-`v4\.4\.0` lean-runtime branch candidate/i);
  assert.match(readme, /published `v4\.4\.0` tag remains immutable/i);

  const stableSources = {
    goal_gate: "extensions/goal/index.ts",
    engineering_gate: "extensions/engineering-controller/index.ts",
    conductor: "extensions/conductor/index.ts",
  } as const;
  for (const [stable, source] of Object.entries(stableSources)) {
    assert.match(
      await readFile(join(root, source), "utf8"),
      new RegExp(`name:\\s*["']${stable}["']`),
    );
  }
});

test("checksum generation excludes Git directories and worktree pointer files", async () => {
  const source = await readFile(
    join(root, "scripts/generate-checksums.mjs"),
    "utf8",
  );
  const checksums = await readFile(join(root, "SHA256SUMS"), "utf8");
  assert.match(
    source,
    /excludedFiles\s*=\s*new Set\(\["\.DS_Store", "\.git", "SHA256SUMS"\]\)/,
  );
  assert.doesNotMatch(checksums, /  \.\/\.git$/m);
});

test("work-safe payload policy is versioned, default-deny, and bounded", async () => {
  const policy = await json("policies/work-safe-payload.json");
  assert.equal(policy.schemaVersion, 1);
  assert.equal(policy.profile, "work-safe");
  assert.equal(policy.default, "deny");
  assert.deepEqual(policy.allowedFields, [
    "summary",
    "target",
    "allowedPaths",
    "acceptance",
    "provenance",
    "confirmed",
  ]);
  assert.equal(policy.limits.summary, 512);
  assert.equal(policy.limits.allowedPaths, 20);
  assert.ok(policy.deniedFields.includes("credentials"));
  assert.ok(policy.deniedFields.includes("fullHistory"));
  assert.ok(policy.deniedFields.includes("providerErrorBody"));
  assert.ok(policy.deniedFields.includes("crossLanePayload"));
});
