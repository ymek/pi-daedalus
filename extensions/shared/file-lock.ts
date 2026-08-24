import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  link,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

export type FileLockOptions = {
  retries?: number;
  delayMs?: number;
  staleMs?: number;
  fault?: (stage: "after-stage") => void;
};

type OwnerRecord = {
  version: 1;
  token: string;
  pid: number;
  createdAt: number;
};

function ownerPath(lockPath: string): string {
  return join(lockPath, "owner.json");
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function ownerRecord(token: string): OwnerRecord {
  return {
    version: 1,
    token,
    pid: process.pid,
    createdAt: Date.now(),
  };
}

function validOwner(value: unknown): OwnerRecord | undefined {
  if (
    typeof value === "object" &&
    value !== null &&
    (value as OwnerRecord).version === 1 &&
    typeof (value as OwnerRecord).token === "string" &&
    Number.isInteger((value as OwnerRecord).pid) &&
    typeof (value as OwnerRecord).createdAt === "number"
  )
    return value as OwnerRecord;
  return undefined;
}

async function readOwner(lockPath: string): Promise<OwnerRecord | undefined> {
  for (const path of [lockPath, ownerPath(lockPath)]) {
    try {
      const owner = validOwner(JSON.parse(await readFile(path, "utf8")));
      if (owner) return owner;
    } catch {
      // Try the legacy directory representation next.
    }
  }
  return undefined;
}

function readOwnerSync(lockPath: string): OwnerRecord | undefined {
  for (const path of [lockPath, ownerPath(lockPath)]) {
    try {
      const owner = validOwner(JSON.parse(readFileSync(path, "utf8")));
      if (owner) return owner;
    } catch {
      // Try the legacy directory representation next.
    }
  }
  return undefined;
}

async function lockAge(lockPath: string, owner: boolean): Promise<number | undefined> {
  for (const path of owner ? [lockPath, ownerPath(lockPath)] : [lockPath]) {
    try {
      const value = await stat(path);
      if (owner && value.isDirectory()) continue;
      return Date.now() - value.mtimeMs;
    } catch {
      // Try the legacy owner path next.
    }
  }
  return undefined;
}

function lockAgeSync(lockPath: string, owner: boolean): number | undefined {
  for (const path of owner ? [lockPath, ownerPath(lockPath)] : [lockPath]) {
    try {
      const value = statSync(path);
      if (owner && value.isDirectory()) continue;
      return Date.now() - value.mtimeMs;
    } catch {
      // Try the legacy owner path next.
    }
  }
  return undefined;
}

async function restoreUnexpectedTombstone(
  lockPath: string,
  tombstone: string,
): Promise<void> {
  try {
    await rename(tombstone, lockPath);
  } catch {
    // A current owner already occupies lockPath; preserve the unexpected
    // tombstone for operator inspection instead of deleting unknown state.
  }
}

function restoreUnexpectedTombstoneSync(
  lockPath: string,
  tombstone: string,
): void {
  try {
    renameSync(tombstone, lockPath);
  } catch {
    // Preserve unexpected ownership state.
  }
}

async function releaseOwned(lockPath: string, token: string): Promise<void> {
  if ((await readOwner(lockPath))?.token !== token) return;
  const tombstone = `${lockPath}.release.${token}`;
  try {
    await rename(lockPath, tombstone);
  } catch {
    return;
  }
  if ((await readOwner(tombstone))?.token === token)
    await rm(tombstone, { recursive: true, force: true });
  else await restoreUnexpectedTombstone(lockPath, tombstone);
}

function releaseOwnedSync(lockPath: string, token: string): void {
  if (readOwnerSync(lockPath)?.token !== token) return;
  const tombstone = `${lockPath}.release.${token}`;
  try {
    renameSync(lockPath, tombstone);
  } catch {
    return;
  }
  if (readOwnerSync(tombstone)?.token === token)
    rmSync(tombstone, { recursive: true, force: true });
  else restoreUnexpectedTombstoneSync(lockPath, tombstone);
}

async function reclaimStale(lockPath: string, staleMs: number): Promise<void> {
  const observed = await readOwner(lockPath);
  const age = await lockAge(lockPath, observed !== undefined);
  if (age === undefined || age <= staleMs) return;
  if (observed && processAlive(observed.pid)) return;
  const identity = observed?.token ?? "ownerless";
  const tombstone = `${lockPath}.stale.${identity}.${randomUUID()}`;
  try {
    await rename(lockPath, tombstone);
  } catch {
    return;
  }
  const moved = await readOwner(tombstone);
  if (
    (observed && moved?.token === observed.token) ||
    (!observed && !moved && (await lockAge(tombstone, false))! > staleMs)
  )
    await rm(tombstone, { recursive: true, force: true });
  else await restoreUnexpectedTombstone(lockPath, tombstone);
}

function reclaimStaleSync(lockPath: string, staleMs: number): void {
  const observed = readOwnerSync(lockPath);
  const age = lockAgeSync(lockPath, observed !== undefined);
  if (age === undefined || age <= staleMs) return;
  if (observed && processAlive(observed.pid)) return;
  const identity = observed?.token ?? "ownerless";
  const tombstone = `${lockPath}.stale.${identity}.${randomUUID()}`;
  try {
    renameSync(lockPath, tombstone);
  } catch {
    return;
  }
  const moved = readOwnerSync(tombstone);
  if (
    (observed && moved?.token === observed.token) ||
    (!observed && !moved && lockAgeSync(tombstone, false)! > staleMs)
  )
    rmSync(tombstone, { recursive: true, force: true });
  else restoreUnexpectedTombstoneSync(lockPath, tombstone);
}

export async function acquireFileLock(
  lockPath: string,
  options: FileLockOptions = {},
): Promise<{ token: string; release: () => Promise<void> }> {
  const retries = options.retries ?? 100;
  const delayMs = options.delayMs ?? 20;
  const staleMs = options.staleMs ?? 120_000;
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < retries; attempt += 1) {
    const token = randomUUID();
    const staging = `${lockPath}.candidate.${token}`;
    try {
      await writeFile(staging, `${JSON.stringify(ownerRecord(token))}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      options.fault?.("after-stage");
      await link(staging, lockPath);
      await rm(staging, { force: true });
      return { token, release: () => releaseOwned(lockPath, token) };
    } catch (error) {
      await rm(staging, { force: true });
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await reclaimStale(lockPath, staleMs);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
    }
  }
  throw new Error(`Timed out acquiring file lock: ${lockPath}`);
}

export async function withFileLock<T>(
  lockPath: string,
  work: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const ownership = await acquireFileLock(lockPath, options);
  try {
    return await work();
  } finally {
    await ownership.release();
  }
}

export function withFileLockSync<T>(
  lockPath: string,
  work: () => T,
  options: FileLockOptions = {},
): T {
  const retries = options.retries ?? 100;
  const delayMs = options.delayMs ?? 10;
  const staleMs = options.staleMs ?? 120_000;
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < retries; attempt += 1) {
    const token = randomUUID();
    const staging = `${lockPath}.candidate.${token}`;
    let descriptor: number | undefined;
    try {
      descriptor = openSync(staging, "wx", 0o600);
      writeFileSync(descriptor, `${JSON.stringify(ownerRecord(token))}\n`);
      closeSync(descriptor);
      descriptor = undefined;
      options.fault?.("after-stage");
      linkSync(staging, lockPath);
      rmSync(staging, { force: true });
      try {
        return work();
      } finally {
        releaseOwnedSync(lockPath, token);
      }
    } catch (error) {
      if (descriptor !== undefined) closeSync(descriptor);
      rmSync(staging, { force: true });
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      reclaimStaleSync(lockPath, staleMs);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
    }
  }
  throw new Error(`Timed out acquiring file lock: ${lockPath}`);
}

export function fileLockExists(lockPath: string): boolean {
  return existsSync(lockPath);
}
