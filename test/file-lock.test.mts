import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acquireFileLock,
  fileLockExists,
  withFileLock,
  withFileLockSync,
} from "../extensions/shared/file-lock.ts";

test("stale owner release cannot delete a newer lock holder", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-file-lock-"));
  const lock = join(cwd, "state.lock");
  try {
    const first = await acquireFileLock(lock);
    const abandoned = JSON.parse(await readFile(lock, "utf8"));
    abandoned.pid = 999_999_999;
    await writeFile(lock, JSON.stringify(abandoned), "utf8");
    const old = new Date(Date.now() - 10_000);
    await utimes(lock, old, old);
    const second = await acquireFileLock(lock, {
      staleMs: 1,
      retries: 10,
      delayMs: 1,
    });
    assert.equal(fileLockExists(lock), true);
    await first.release();
    assert.equal(
      fileLockExists(lock),
      true,
      "old owner must not remove the replacement owner lock",
    );
    await second.release();
    assert.equal(fileLockExists(lock), false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a live owner is never reclaimed only because its lease is old", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-file-lock-live-"));
  const lock = join(cwd, "state.lock");
  try {
    const first = await acquireFileLock(lock);
    const old = new Date(Date.now() - 10_000);
    await utimes(lock, old, old);
    await assert.rejects(
      acquireFileLock(lock, { staleMs: 1, retries: 2, delayMs: 1 }),
      /Timed out acquiring file lock/,
    );
    assert.equal(fileLockExists(lock), true);
    await first.release();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("staging failures never expose an ownerless fixed lock", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-file-lock-stage-"));
  try {
    const asyncLock = join(cwd, "async.lock");
    await assert.rejects(
      acquireFileLock(asyncLock, {
        fault: () => {
          throw new Error("simulated crash after complete staging");
        },
      }),
      /simulated crash/,
    );
    assert.equal(fileLockExists(asyncLock), false);

    const syncLock = join(cwd, "sync.lock");
    assert.throws(
      () =>
        withFileLockSync(syncLock, () => "unreachable", {
          fault: () => {
            throw new Error("simulated sync crash after complete staging");
          },
        }),
      /simulated sync crash/,
    );
    assert.equal(fileLockExists(syncLock), false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("async and sync acquisitions reclaim stale malformed ownerless locks", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-file-lock-ownerless-"));
  const old = new Date(Date.now() - 10_000);
  try {
    const asyncLock = join(cwd, "async.lock");
    await mkdir(asyncLock);
    await utimes(asyncLock, old, old);
    const ownership = await acquireFileLock(asyncLock, {
      staleMs: 1,
      retries: 10,
      delayMs: 1,
    });
    assert.equal(fileLockExists(asyncLock), true);
    await ownership.release();
    assert.equal(fileLockExists(asyncLock), false);

    const syncLock = join(cwd, "sync.lock");
    await mkdir(syncLock);
    await utimes(syncLock, old, old);
    assert.equal(
      withFileLockSync(syncLock, () => "ok", {
        staleMs: 1,
        retries: 10,
        delayMs: 1,
      }),
      "ok",
    );
    assert.equal(fileLockExists(syncLock), false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("async and sync wrappers release only their own lock", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-file-lock-wrappers-"));
  try {
    const asyncLock = join(cwd, "async.lock");
    assert.equal(await withFileLock(asyncLock, async () => "ok"), "ok");
    assert.equal(fileLockExists(asyncLock), false);
    const syncLock = join(cwd, "sync.lock");
    assert.equal(withFileLockSync(syncLock, () => "ok"), "ok");
    assert.equal(fileLockExists(syncLock), false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
