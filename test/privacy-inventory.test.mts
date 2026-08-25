import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const root = new URL("..", import.meta.url).pathname;

async function json(relative: string): Promise<any> {
  return JSON.parse(await readFile(join(root, relative), "utf8"));
}

test("personal inventory is lock-bound and excludes Pi/auth bundling", async () => {
  const inventory = await json("portable/inventory.personal.json");
  const lock = await readFile(join(root, "package-lock.json"));
  assert.equal(inventory.schemaVersion, 1);
  assert.equal(inventory.profile, "personal");
  assert.equal(inventory.directPackageCount, 5);
  assert.equal(inventory.packageCount > inventory.directPackageCount, true);
  assert.equal(inventory.piCoreBundled, false);
  assert.equal(inventory.authenticationBundled, false);
  assert.equal(
    inventory.lockSha256,
    createHash("sha256").update(lock).digest("hex"),
  );
  assert.equal(
    inventory.packages.filter((item: any) => item.direct).length,
    5,
  );
  assert.equal(
    inventory.packages.some(
      (item: any) => item.name === "@ast-grep/napi" && item.nativeRisk,
    ),
    true,
  );
  assert.equal(
    inventory.packages.some((item: any) =>
      /pi-coding-agent$/.test(item.name),
    ),
    false,
  );
  for (const removed of ["context-mode", "pi-black", "pi-free", "pi-superpowers"])
    assert.equal(
      inventory.packages.some((item: any) => item.name === removed),
      false,
      `${removed} must not remain in the runtime dependency graph`,
    );
});

test("privacy documents disclose normal traces without embedding secrets", async () => {
  const privacy = await readFile(join(root, "PRIVACY.md"), "utf8");
  assert.match(privacy, /normal local traces/i);
  assert.match(privacy, /does not hide|not hide/i);
  assert.match(privacy, /historical documentation/i);
  assert.match(privacy, /zero secrets/i);
  assert.doesNotMatch(privacy, /(?:sk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9]{12,}/);
});

test("current and historical path names contain no credential artifacts", () => {
  const paths = execFileSync(
    "git",
    ["log", "--all", "--name-only", "--pretty=format:"],
    { cwd: root, encoding: "utf8" },
  )
    .split("\n")
    .filter(Boolean);
  const forbidden = paths.filter((path) =>
    /(^|\/)(auth\.json|credentials?(?:\.json)?|\.env(?:\.|$)|id_(?:rsa|ed25519)|.*\.(?:db|sqlite)|sessions?|cache|logs?)(\/|$)/i.test(path),
  );
  assert.deepEqual(forbidden, []);
});

test("release manifest records the immutable published personal ref", async () => {
  const release = await json("portable/release-manifest.json");
  assert.equal(release.version, "4.4.0");
  assert.equal(release.releaseStatus, "published");
  assert.equal(release.plannedTag, "v4.4.0");
  assert.equal(release.personal.tag, "v4.4.0");
  assert.equal(release.workSafe.branch, "retired");
  assert.equal(release.workSafe.tag, "v4.3.1-work-safe");
  assert.equal(release.workDeltaBaseRef, "v4.3.1");
  assert.equal(release.candidate.status, "published-to-authorized-branches");
  assert.match(release.candidate.note, /TradeWithCash2025\/Pi-Agent-setup.*main/);
  assert.match(release.candidate.note, /ymek\/pi-daedalus.*pi-global-lean-runtime-20260824/);
  assert.equal(release.workDeltaAllowlist.includes("package.json"), true);
  assert.equal(release.workDeltaAllowlist.includes("extensions/work-provider-policy/index.ts"), true);
});
