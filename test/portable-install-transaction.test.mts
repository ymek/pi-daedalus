import assert from "node:assert/strict";
import { symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acquirePortableInstallLock,
  failPortableInstallTransaction,
  inspectPortableInstallLock,
  portableOwnerIsLive,
  publishOwnedPortableReceipt,
  rollbackPublishedFiles,
} from "../scripts/lib/portable-install-transaction.mjs";

test("portable lock never steals an old lock from its live process owner", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-live-lock-"));
  const lockPath = join(directory, "install.lock");
  try {
    const first = await acquirePortableInstallLock(lockPath, {
      timeoutMs: 100,
      delayMs: 5,
      staleMs: 1,
    });
    const old = new Date(Date.now() - 60_000);
    await utimes(lockPath, old, old);
    assert.equal(inspectPortableInstallLock(lockPath).state, "live");
    await assert.rejects(
      acquirePortableInstallLock(lockPath, {
        timeoutMs: 30,
        delayMs: 5,
        staleMs: 1,
      }),
      /Timed out acquiring portable install lock/,
    );
    assert.equal(inspectPortableInstallLock(lockPath).owner?.token, first.token);
    await first.release();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("portable lock reclaims a stale owner from a dead process incarnation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-dead-lock-"));
  const lockPath = join(directory, "install.lock");
  try {
    await mkdir(lockPath, { recursive: true });
    await writeFile(
      join(lockPath, "dead-candidate.json"),
      `${JSON.stringify({
        version: 2,
        token: "dead-token",
        transactionId: "dead-transaction",
        pid: 999_999_999,
        processStartedAt: { kind: "ps", value: "dead-incarnation" },
        createdAt: Date.now() - 60_000,
        createdOrder: "00000000000000000001",
      })}\n`,
    );
    const old = new Date(Date.now() - 60_000);
    await utimes(join(lockPath, "dead-candidate.json"), old, old);
    const acquired = await acquirePortableInstallLock(lockPath, {
      timeoutMs: 100,
      delayMs: 5,
      staleMs: 1,
    });
    assert.notEqual(acquired.token, "dead-token");
    assert.equal(inspectPortableInstallLock(lockPath).state, "live");
    await acquired.release();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("two dead-owner reclaimers elect one stable live winner without split brain", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-election-race-"));
  const lockPath = join(directory, "install.lock");
  try {
    await mkdir(lockPath);
    await writeFile(
      join(lockPath, "dead-candidate.json"),
      `${JSON.stringify({
        version: 2,
        token: "dead-token",
        transactionId: "dead-transaction",
        pid: 999_999_999,
        processStartedAt: { kind: "ps", value: "dead-incarnation" },
        createdAt: 1,
        createdOrder: "00000000000000000001",
      })}\n`,
    );
    const firstPromise = acquirePortableInstallLock(lockPath, {
      timeoutMs: 2_000,
      delayMs: 5,
      staleMs: 1,
    }).then((ownership) => ({ contender: "first", ownership }));
    const secondPromise = acquirePortableInstallLock(lockPath, {
      timeoutMs: 2_000,
      delayMs: 5,
      staleMs: 1,
    }).then((ownership) => ({ contender: "second", ownership }));
    const winner = await Promise.race([firstPromise, secondPromise]);
    const before = inspectPortableInstallLock(lockPath);
    assert.equal(before.state, "live");
    assert.equal(before.owner?.token, winner.ownership.token);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    const after = inspectPortableInstallLock(lockPath);
    assert.equal(after.state, "live");
    assert.equal(
      after.owner?.token,
      winner.ownership.token,
      "a concurrent reclaimer must not remove or replace the elected live owner",
    );
    await winner.ownership.release();
    const loser = await (winner.contender === "first" ? secondPromise : firstPromise);
    assert.notEqual(loser.ownership.token, winner.ownership.token);
    assert.equal(
      inspectPortableInstallLock(lockPath).owner?.token,
      loser.ownership.token,
    );
    await loser.ownership.release();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a transient incarnation lookup failure never makes a live PID reclaimable", () => {
  const owner = {
    version: 2,
    token: "live-token",
    transactionId: "live-transaction",
    pid: process.pid,
    processStartedAt: { kind: "ps", value: "stable-incarnation" },
    createdAt: Date.now(),
    createdOrder: "00000000000000000001",
  };
  assert.equal(
    portableOwnerIsLive(owner, {
      processExists: () => true,
      processStartedAt: () => undefined,
    }),
    true,
  );
  assert.equal(
    portableOwnerIsLive(owner, {
      processExists: () => true,
      processStartedAt: () => ({ kind: "ps", value: "stable-incarnation" }),
    }),
    true,
  );
  assert.equal(
    portableOwnerIsLive(
      { ...owner, processStartedAt: { kind: "estimated", value: "one" } },
      {
        processExists: () => true,
        processStartedAt: () => ({ kind: "ps", value: "two" }),
      },
    ),
    true,
    "incomparable incarnation representations must fail closed as live",
  );
});

test("rollback restores exact prior bytes only while this transaction still owns its publication", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-cas-"));
  const cleanPath = join(directory, "clean.json");
  const changedPath = join(directory, "changed.json");
  const createdPath = join(directory, "created.json");
  try {
    const before = Buffer.from('{"value":"before"}\n');
    const published = Buffer.from('{"value":"published"}\n');
    const newer = Buffer.from('{"value":"newer"}\n');
    await writeFile(cleanPath, published);
    await writeFile(changedPath, newer);
    await writeFile(createdPath, published);

    const conflicts = rollbackPublishedFiles([
      { path: cleanPath, before, published, written: true },
      { path: changedPath, before, published, written: true },
      { path: createdPath, before: undefined, published, written: true },
      {
        path: join(directory, "untouched.json"),
        before: Buffer.from("untouched"),
        published: Buffer.from("untouched"),
        written: false,
      },
    ]);

    assert.deepEqual(await readFile(cleanPath), before);
    assert.deepEqual(await readFile(changedPath), newer);
    await assert.rejects(readFile(createdPath), /ENOENT/);
    assert.deepEqual(conflicts, [
      {
        path: changedPath,
        reason: "current bytes differ from this transaction's publication",
      },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rollback preserves bytes replaced after its initial ownership check", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-cas-late-"));
  const targetPath = join(directory, "settings.json");
  try {
    const before = Buffer.from('{"value":"before"}\n');
    const published = Buffer.from('{"value":"published"}\n');
    const newer = Buffer.from('{"value":"newer"}\n');
    await writeFile(targetPath, published);

    const conflicts = rollbackPublishedFiles(
      [{ path: targetPath, before, published, written: true }],
      {
        fault(path: string) {
          assert.equal(path, targetPath);
          writeFileSync(path, newer, { mode: 0o600 });
        },
      },
    );

    assert.deepEqual(await readFile(targetPath), newer);
    assert.deepEqual(conflicts, [
      {
        path: targetPath,
        reason: "current bytes differ from this transaction's publication",
      },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rollback never overwrites a newer writer that appears after the rollback claim", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-cas-post-claim-"));
  const targetPath = join(directory, "settings.json");
  try {
    const before = Buffer.from('{"value":"before"}\n');
    const published = Buffer.from('{"value":"published"}\n');
    const newer = Buffer.from('{"value":"newer"}\n');
    await writeFile(targetPath, published);

    const conflicts = rollbackPublishedFiles(
      [{ path: targetPath, before, published, written: true }],
      {
        faultAfterClaim({ path }: { path: string }) {
          assert.equal(path, targetPath);
          writeFileSync(path, newer, { mode: 0o600, flag: "wx" });
        },
      },
    );

    assert.deepEqual(await readFile(targetPath), newer);
    assert.deepEqual(conflicts, [
      {
        path: targetPath,
        reason: "public target was replaced after rollback claim",
      },
    ]);
    assert.deepEqual(
      (await readdir(directory)).filter((entry) =>
        /\.(?:claim|stage)\.rollback\./.test(entry),
      ),
      [],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a rollback restore failure republishes its owned bytes without overwriting", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-restore-failure-"));
  const targetPath = join(directory, "settings.json");
  try {
    const before = Buffer.from('{"value":"before"}\n');
    const published = Buffer.from('{"value":"published"}\n');
    await writeFile(targetPath, published);

    const conflicts = rollbackPublishedFiles(
      [{ path: targetPath, before, published, written: true }],
      {
        faultBeforeRestore() {
          throw new Error("injected restore failure");
        },
      },
    );

    assert.deepEqual(await readFile(targetPath), published);
    assert.equal(conflicts.length, 1);
    assert.match(conflicts[0]?.reason ?? "", /injected restore failure/);
    assert.deepEqual(
      (await readdir(directory)).filter((entry) =>
        /\.(?:claim|stage)\.rollback\./.test(entry),
      ),
      [],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rollback never deletes a newer created-file writer that appears after the rollback claim", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-delete-post-claim-"));
  const targetPath = join(directory, "created.json");
  try {
    const published = Buffer.from('{"value":"published"}\n');
    const newer = Buffer.from('{"value":"newer"}\n');
    await writeFile(targetPath, published);

    const conflicts = rollbackPublishedFiles(
      [{ path: targetPath, before: undefined, published, written: true }],
      {
        faultAfterClaim({ path }: { path: string }) {
          assert.equal(path, targetPath);
          writeFileSync(path, newer, { mode: 0o600, flag: "wx" });
        },
      },
    );

    assert.deepEqual(await readFile(targetPath), newer);
    assert.deepEqual(conflicts, [
      {
        path: targetPath,
        reason: "public target was replaced after rollback claim",
      },
    ]);
    assert.deepEqual(
      (await readdir(directory)).filter((entry) =>
        /\.(?:claim|stage)\.rollback\./.test(entry),
      ),
      [],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rollback preserves non-owned claimed bytes when another writer already owns the public path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-preserve-claim-"));
  const targetPath = join(directory, "settings.json");
  try {
    const before = Buffer.from('{"value":"before"}\n');
    const published = Buffer.from('{"value":"published"}\n');
    const claimedNewer = Buffer.from('{"value":"claimed-newer"}\n');
    const publicNewest = Buffer.from('{"value":"public-newest"}\n');
    await writeFile(targetPath, published);

    const conflicts = rollbackPublishedFiles(
      [{ path: targetPath, before, published, written: true }],
      {
        fault(path: string) {
          writeFileSync(path, claimedNewer, { mode: 0o600 });
        },
        faultAfterClaim({ path }: { path: string }) {
          writeFileSync(path, publicNewest, { mode: 0o600, flag: "wx" });
        },
      },
    );

    assert.deepEqual(await readFile(targetPath), publicNewest);
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0]?.path, targetPath);
    assert.match(
      conflicts[0]?.reason ?? "",
      /current bytes differ.*claimed bytes preserved at/i,
    );
    const artifacts = await readdir(directory);
    const preserved = artifacts.filter((entry) =>
      entry.startsWith("settings.json.rollback-conflict."),
    );
    assert.equal(preserved.length, 1);
    assert.deepEqual(await readFile(join(directory, preserved[0]!)), claimedNewer);
    assert.deepEqual(
      artifacts.filter((entry) => /\.(?:claim|stage)\.rollback\./.test(entry)),
      [],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rollback never follows or replaces a symlink published after its claim", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-rollback-symlink-"));
  const targetPath = join(directory, "settings.json");
  const externalPath = join(directory, "external.json");
  try {
    const before = Buffer.from('{"value":"before"}\n');
    const published = Buffer.from('{"value":"published"}\n');
    const external = Buffer.from('{"value":"external"}\n');
    await Promise.all([
      writeFile(targetPath, published),
      writeFile(externalPath, external),
    ]);

    const conflicts = rollbackPublishedFiles(
      [
        {
          path: targetPath,
          before,
          published,
          written: true,
          allowedRoot: directory,
        },
      ],
      {
        faultAfterClaim({ path }: { path: string }) {
          symlinkSync(externalPath, path);
        },
      },
    );

    assert.equal(conflicts.length, 1);
    assert.match(conflicts[0]?.reason ?? "", /symlinked path/i);
    assert.deepEqual(await readFile(targetPath), external);
    assert.deepEqual(await readFile(externalPath), external);
    assert.deepEqual(
      (await readdir(directory)).filter((entry) =>
        /\.(?:claim|stage)\.rollback\./.test(entry),
      ),
      [],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a failed transaction records a rollback conflict without overwriting the newer bytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-failed-receipt-"));
  const receiptPath = join(directory, "portable-install-state.json");
  const settingsPath = join(directory, "settings.json");
  try {
    const pending = {
      version: 2,
      status: "pending",
      transactionId: "transaction-a",
      fencingToken: "fence-a",
      package: "package-a",
      startedAt: new Date().toISOString(),
    };
    const pendingBytes = Buffer.from(`${JSON.stringify(pending)}\n`);
    const before = Buffer.from('{"state":"before"}\n');
    const published = Buffer.from('{"state":"transaction-a"}\n');
    const newer = Buffer.from('{"state":"transaction-b"}\n');
    await writeFile(receiptPath, pendingBytes);
    await writeFile(settingsPath, newer);

    const failure = failPortableInstallTransaction({
      receiptPath,
      pending,
      pendingBytes,
      error: new Error("injected failure after publication"),
      publications: [
        { path: settingsPath, before, published, written: true },
      ],
    });

    assert.deepEqual(await readFile(settingsPath), newer);
    assert.equal(failure.status, "failed");
    assert.equal(failure.transactionId, "transaction-a");
    assert.equal(failure.fencingToken, "fence-a");
    assert.deepEqual(failure.rollbackConflicts, [
      {
        path: settingsPath,
        reason: "current bytes differ from this transaction's publication",
      },
    ]);
    assert.deepEqual(
      JSON.parse(await readFile(receiptPath, "utf8")),
      failure,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("receipt promotion requires the exact pending bytes and preserves an external replacement", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-receipt-cas-"));
  const receiptPath = join(directory, "portable-install-state.json");
  try {
    const pendingBytes = Buffer.from('{"status":"pending","fence":"a"}\n');
    const externalBytes = Buffer.from('{"status":"complete","fence":"external"}\n');
    const completedBytes = Buffer.from('{"status":"complete","fence":"a"}\n');
    await writeFile(receiptPath, externalBytes);
    const replacedBeforeClaim = publishOwnedPortableReceipt(
      receiptPath,
      pendingBytes,
      completedBytes,
      { transactionId: "transaction-before-claim" },
    );
    assert.equal(replacedBeforeClaim.published, false);
    assert.deepEqual(await readFile(receiptPath), externalBytes);
    assert.deepEqual(
      await readFile(replacedBeforeClaim.conflictSidecar),
      completedBytes,
    );

    await writeFile(receiptPath, pendingBytes);
    assert.equal(
      publishOwnedPortableReceipt(
        receiptPath,
        pendingBytes,
        completedBytes,
        { transactionId: "transaction-owned" },
      ).published,
      true,
    );
    assert.deepEqual(await readFile(receiptPath), completedBytes);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("receipt promotion never overwrites a replacement created after the pending claim", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-receipt-claim-"));
  const receiptPath = join(directory, "portable-install-state.json");
  try {
    const pendingBytes = Buffer.from('{"status":"pending","fence":"a"}\n');
    const externalBytes = Buffer.from('{"status":"complete","fence":"external"}\n');
    const completedBytes = Buffer.from('{"status":"complete","fence":"a"}\n');
    await writeFile(receiptPath, pendingBytes);

    const result = publishOwnedPortableReceipt(
      receiptPath,
      pendingBytes,
      completedBytes,
      {
        transactionId: "transaction-after-claim",
        fault(stage: string) {
          assert.equal(stage, "after-claim-verified");
          writeFileSync(receiptPath, externalBytes, {
            mode: 0o600,
            flag: "wx",
          });
        },
      },
    );

    assert.equal(result.published, false);
    assert.equal(result.reason, "public receipt was replaced before publication");
    assert.deepEqual(await readFile(receiptPath), externalBytes);
    assert.deepEqual(await readFile(result.conflictSidecar), completedBytes);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a thrown post-claim hook restores the public pending receipt and cleans temporary artifacts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-receipt-hook-failure-"));
  const receiptPath = join(directory, "portable-install-state.json");
  try {
    const pendingBytes = Buffer.from('{"status":"pending","fence":"a"}\n');
    const completedBytes = Buffer.from('{"status":"complete","fence":"a"}\n');
    await writeFile(receiptPath, pendingBytes);

    assert.throws(
      () =>
        publishOwnedPortableReceipt(receiptPath, pendingBytes, completedBytes, {
          transactionId: "transaction-hook-failure",
          fault() {
            throw new Error("injected post-claim failure");
          },
        }),
      /injected post-claim failure/i,
    );

    assert.deepEqual(await readFile(receiptPath), pendingBytes);
    assert.deepEqual(
      (await readdir(directory)).filter((name) => name !== "portable-install-state.json"),
      [],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a tampered claimed receipt never recreates a public symlink", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-receipt-claim-symlink-"));
  const receiptPath = join(directory, "portable-install-state.json");
  const externalPath = join(directory, "external.json");
  try {
    const pendingBytes = Buffer.from('{"status":"pending","fence":"a"}\n');
    const completedBytes = Buffer.from('{"status":"complete","fence":"a"}\n');
    await Promise.all([
      writeFile(receiptPath, pendingBytes),
      writeFile(externalPath, '{"external":true}\n'),
    ]);

    assert.throws(
      () =>
        publishOwnedPortableReceipt(receiptPath, pendingBytes, completedBytes, {
          transactionId: "transaction-claim-symlink",
          faultAfterClaimRename(paths?: { claimPath?: string }) {
            assert.equal(typeof paths?.claimPath, "string");
            unlinkSync(paths.claimPath!);
            symlinkSync(externalPath, paths.claimPath!);
          },
        }),
      /symlinked claimed receipt/i,
    );

    await assert.rejects(readFile(receiptPath), /ENOENT/);
    assert.deepEqual(await readFile(externalPath), Buffer.from('{"external":true}\n'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("failed publication preserves a replaced pending receipt and writes a fenced conflict receipt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-replaced-pending-"));
  const receiptPath = join(directory, "portable-install-state.json");
  try {
    const pending = {
      version: 2,
      status: "pending",
      transactionId: "transaction-a",
      fencingToken: "fence-a",
      package: "package-a",
      startedAt: new Date().toISOString(),
    };
    const pendingBytes = Buffer.from(`${JSON.stringify(pending)}\n`);
    const external = {
      version: 2,
      status: "complete",
      transactionId: "transaction-external",
      fencingToken: "fence-external",
      package: "package-a",
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    };
    const externalBytes = Buffer.from(`${JSON.stringify(external)}\n`);
    await writeFile(receiptPath, externalBytes);

    const failed = failPortableInstallTransaction({
      receiptPath,
      pending,
      pendingBytes,
      error: new Error("receipt fence changed"),
      publications: [],
    });

    assert.deepEqual(await readFile(receiptPath), externalBytes);
    assert.deepEqual(failed.rollbackConflicts, [
      {
        path: receiptPath,
        reason: "install receipt no longer belongs to this transaction",
      },
    ]);
    assert.deepEqual(
      JSON.parse(
        await readFile(failed.conflictSidecar, "utf8"),
      ),
      failed,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rollback records one target failure, restores the rest, and still writes a failed receipt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-portable-rollback-errors-"));
  const receiptPath = join(directory, "portable-install-state.json");
  const firstPath = join(directory, "first.json");
  const secondPath = join(directory, "second.json");
  try {
    const pending = {
      version: 2,
      status: "pending",
      transactionId: "rollback-transaction",
      fencingToken: "rollback-fence",
      package: "package-a",
      installed: false,
      startedAt: new Date().toISOString(),
    };
    const pendingBytes = Buffer.from(`${JSON.stringify(pending)}\n`);
    const before = Buffer.from("before\n");
    const published = Buffer.from("published\n");
    await Promise.all([
      writeFile(receiptPath, pendingBytes),
      writeFile(firstPath, published),
      writeFile(secondPath, published),
    ]);
    const failed = failPortableInstallTransaction({
      receiptPath,
      pending,
      pendingBytes,
      error: new Error("injected publication failure"),
      publications: [
        { path: firstPath, before, published, written: true },
        { path: secondPath, before, published, written: true },
      ],
      rollbackOptions: {
        fault(path: string) {
          if (path === secondPath) throw new Error("injected rollback failure");
        },
      },
    });
    assert.deepEqual(await readFile(firstPath), before);
    assert.deepEqual(await readFile(secondPath), published);
    assert.match(
      failed.rollbackConflicts.find((item: { path: string }) => item.path === secondPath)?.reason ?? "",
      /rollback failed.*injected rollback failure/i,
    );
    assert.equal(
      JSON.parse(await readFile(receiptPath, "utf8")).status,
      "failed",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
