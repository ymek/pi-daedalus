import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

function processStartedAt(pid) {
  try {
    const value = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return value ? { kind: "ps", value } : undefined;
  } catch {
    return undefined;
  }
}

function processExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function validOwner(value) {
  const incarnation =
    typeof value?.processStartedAt === "string"
      ? { kind: "legacy", value: value.processStartedAt }
      : value?.processStartedAt;
  if (
    value &&
    typeof value === "object" &&
    (value.version === 1 || value.version === 2) &&
    typeof value.token === "string" &&
    value.token.length > 0 &&
    Number.isInteger(value.pid) &&
    value.pid > 0 &&
    incarnation &&
    typeof incarnation === "object" &&
    typeof incarnation.kind === "string" &&
    ["ps", "estimated", "legacy"].includes(incarnation.kind) &&
    typeof incarnation.value === "string" &&
    incarnation.value.length > 0 &&
    typeof value.createdAt === "number" &&
    Number.isFinite(value.createdAt) &&
    (value.createdOrder === undefined || /^\d{10,}$/.test(value.createdOrder)) &&
    (value.version === 1 ||
      (typeof value.transactionId === "string" &&
        value.transactionId.length > 0))
  )
    return {
      ...value,
      processStartedAt: incarnation,
      createdOrder:
        typeof value.createdOrder === "string"
          ? value.createdOrder
          : String(value.createdAt).padStart(24, "0"),
    };
  return undefined;
}

function currentOwner(token, transactionId) {
  return {
    version: 2,
    token,
    transactionId,
    pid: process.pid,
    processStartedAt:
      processStartedAt(process.pid) ??
      {
        kind: "estimated",
        value: `pid-${process.pid}-epoch-${Math.floor(Date.now() - process.uptime() * 1000)}`,
      },
    createdAt: Date.now(),
    createdOrder: process.hrtime.bigint().toString().padStart(24, "0"),
  };
}

function readOwnerSync(candidatePath) {
  try {
    if (lstatSync(candidatePath).isSymbolicLink()) return undefined;
    return validOwner(JSON.parse(readFileSync(candidatePath, "utf8")));
  } catch {
    return undefined;
  }
}

async function readOwner(candidatePath) {
  try {
    return validOwner(JSON.parse(await readFile(candidatePath, "utf8")));
  } catch {
    return undefined;
  }
}

export function portableOwnerIsLive(owner, dependencies = {}) {
  const exists = dependencies.processExists ?? processExists;
  const startedAt = dependencies.processStartedAt ?? processStartedAt;
  if (!owner || !exists(owner.pid)) return false;
  const activeIncarnation = startedAt(owner.pid);
  if (!activeIncarnation) return true;
  const normalizedActive =
    typeof activeIncarnation === "string"
      ? { kind: "legacy", value: activeIncarnation }
      : activeIncarnation;
  if (
    owner.processStartedAt.kind !== "ps" ||
    normalizedActive?.kind !== "ps"
  )
    return true;
  return normalizedActive.value === owner.processStartedAt.value;
}

function compareOwners(left, right) {
  return (
    left.owner.createdOrder.localeCompare(right.owner.createdOrder) ||
    left.owner.token.localeCompare(right.owner.token)
  );
}

async function candidateAge(candidatePath) {
  try {
    return Date.now() - (await stat(candidatePath)).mtimeMs;
  } catch {
    return undefined;
  }
}

async function removeCandidateIfOwned(candidatePath, token) {
  try {
    if ((await readOwner(candidatePath))?.token === token)
      await unlink(candidatePath);
  } catch {
    // Another observer already removed this immutable candidate.
  }
}

async function scanCandidates(lockPath, staleMs, cleanDead) {
  let entries;
  try {
    entries = await readdir(lockPath, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return { live: [], dead: [], malformed: [] };
    throw error;
  }
  const live = [];
  const dead = [];
  const malformed = [];
  for (const entry of entries) {
    const candidatePath = join(lockPath, entry.name);
    const owner = entry.isFile() ? await readOwner(candidatePath) : undefined;
    if (!owner) {
      malformed.push({ path: candidatePath });
      if (cleanDead && entry.isFile() && (await candidateAge(candidatePath)) > staleMs)
        try {
          await unlink(candidatePath);
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
      continue;
    }
    const candidate = { path: candidatePath, owner };
    if (portableOwnerIsLive(owner)) live.push(candidate);
    else {
      dead.push(candidate);
      if (cleanDead) await removeCandidateIfOwned(candidatePath, owner.token);
    }
  }
  live.sort(compareOwners);
  return { live, dead, malformed };
}

export function inspectPortableInstallLock(lockPath) {
  if (!existsSync(lockPath)) return { state: "absent" };
  let entries;
  try {
    if (!lstatSync(lockPath).isDirectory()) return { state: "malformed" };
    entries = readdirSync(lockPath, { withFileTypes: true });
  } catch {
    return { state: "malformed" };
  }
  const live = [];
  const dead = [];
  let malformed = false;
  for (const entry of entries) {
    const path = join(lockPath, entry.name);
    const owner = entry.isFile() ? readOwnerSync(path) : undefined;
    if (!owner) {
      malformed = true;
      continue;
    }
    const candidate = { path, owner };
    if (portableOwnerIsLive(owner)) live.push(candidate);
    else dead.push(candidate);
  }
  live.sort(compareOwners);
  if (live.length)
    return { state: "live", owner: live[0].owner, contenders: live.length };
  if (dead.length) return { state: "dead", owner: dead.sort(compareOwners)[0].owner };
  return malformed ? { state: "malformed" } : { state: "absent" };
}

export async function acquirePortableInstallLock(lockPath, options = {}) {
  const timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
  const delayMs = options.delayMs ?? 100;
  const staleMs = options.staleMs ?? 30_000;
  const startedAt = Date.now();
  let waited = false;
  const waitedOwners = new Map();
  await mkdir(lockPath, { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const transactionId = randomUUID();
  const owner = currentOwner(token, transactionId);
  const candidatePath = join(
    lockPath,
    `${owner.createdOrder}.${owner.token}.json`,
  );
  await writeFile(candidatePath, `${JSON.stringify(owner)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  while (Date.now() - startedAt <= timeoutMs) {
    const candidates = await scanCandidates(lockPath, staleMs, true);
    const elected = candidates.live[0];
    if (elected?.owner.token === token)
      return {
        token,
        transactionId,
        waited,
        waitedOwners: [...waitedOwners.values()],
        release: () => removeCandidateIfOwned(candidatePath, token),
      };
    if (elected) {
      waited = true;
      waitedOwners.set(elected.owner.token, elected.owner);
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
  }
  await removeCandidateIfOwned(candidatePath, token);
  throw new Error(`Timed out acquiring portable install lock: ${lockPath}`);
}

function readBytes(path) {
  try {
    return readFileSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    return null;
  }
}

function sameBytes(left, right) {
  if (left === undefined || right === undefined) return left === right;
  if (left === null || right === null) return false;
  return left.equals(right);
}

export function assertSafeManagedPath(path, allowedRoot, label = path) {
  const rootPath = resolve(allowedRoot);
  const targetPath = resolve(path);
  const child = relative(rootPath, targetPath);
  if (child === ".." || child.startsWith(`..${sep}`) || child.startsWith(sep))
    throw new Error(`Refusing to publish ${label} outside ${rootPath}`);
  const components = child ? child.split(sep) : [];
  let current = rootPath;
  for (const component of ["", ...components]) {
    if (component) current = join(current, component);
    try {
      if (lstatSync(current).isSymbolicLink())
        throw new Error(`Refusing to publish through symlinked path: ${current}`);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return targetPath;
}

function atomicWrite(path, bytes, allowedRoot) {
  if (allowedRoot)
    assertSafeManagedPath(path, allowedRoot, "managed transaction artifact");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, bytes, { mode: 0o600 });
    if (allowedRoot)
      assertSafeManagedPath(path, allowedRoot, "managed transaction artifact");
    renameSync(temporary, path);
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
}

export function publishOwnedPortableReceipt(
  receiptPath,
  pendingBytes,
  nextBytes,
  options = {},
) {
  if (options.allowedRoot)
    assertSafeManagedPath(receiptPath, options.allowedRoot, "install receipt");
  const transactionId = String(options.transactionId ?? "transaction").replace(
    /[^a-zA-Z0-9_-]/g,
    "_",
  );
  const nonce = randomUUID();
  const claimPath = `${receiptPath}.claim.${transactionId}.${nonce}`;
  const stagePath = `${receiptPath}.stage.${transactionId}.${nonce}`;
  const conflictSidecar = `${receiptPath}.${transactionId}.${nonce}.conflict.json`;
  try {
    if (lstatSync(receiptPath).isSymbolicLink())
      throw new Error(`Refusing to promote symlinked install receipt: ${receiptPath}`);
  } catch (error) {
    if (error?.code === "ENOENT") {
      writeFileSync(conflictSidecar, nextBytes, { mode: 0o600, flag: "wx" });
      return {
        published: false,
        reason: "public receipt disappeared before claim",
        conflictSidecar,
      };
    }
    throw error;
  }

  try {
    if (options.allowedRoot)
      assertSafeManagedPath(receiptPath, options.allowedRoot, "install receipt");
    renameSync(receiptPath, claimPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    writeFileSync(conflictSidecar, nextBytes, { mode: 0o600, flag: "wx" });
    return {
      published: false,
      reason: "public receipt disappeared before claim",
      conflictSidecar,
    };
  }

  const restoreClaimWithoutOverwrite = () => {
    try {
      const claimed = lstatSync(claimPath);
      if (!claimed.isFile() || claimed.isSymbolicLink())
        throw new Error(
          `Refusing to restore a non-regular claimed install receipt: ${claimPath}`,
        );
      if (options.allowedRoot)
        assertSafeManagedPath(receiptPath, options.allowedRoot, "install receipt");
      linkSync(claimPath, receiptPath);
      unlinkSync(claimPath);
      return undefined;
    } catch (error) {
      if (error?.code === "EEXIST") return claimPath;
      throw error;
    }
  };
  options.faultAfterClaimRename?.({ claimPath, receiptPath });
  if (lstatSync(claimPath).isSymbolicLink()) {
    throw new Error(
      `Refusing to promote symlinked claimed receipt: ${claimPath}`,
    );
  }
  if (!sameBytes(readBytes(claimPath), pendingBytes)) {
    const claimedSidecar = restoreClaimWithoutOverwrite();
    writeFileSync(conflictSidecar, nextBytes, { mode: 0o600, flag: "wx" });
    return {
      published: false,
      reason: "claimed receipt does not match transaction pending bytes",
      conflictSidecar,
      ...(claimedSidecar ? { claimedSidecar } : {}),
    };
  }

  let staged = false;
  const removeStage = () => {
    try {
      unlinkSync(stagePath);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  };
  const discardClaim = () => {
    try {
      unlinkSync(claimPath);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  };
  try {
    writeFileSync(stagePath, nextBytes, { mode: 0o600, flag: "wx" });
    staged = true;
    options.fault?.("after-claim-verified");
    if (options.allowedRoot)
      assertSafeManagedPath(receiptPath, options.allowedRoot, "install receipt");
    linkSync(stagePath, receiptPath);
  } catch (error) {
    // A throw after the claim must not strand the only pending receipt under
    // a private name. Restore it iff nobody published a newer public receipt.
    // The caller will publish the durable failed state (or a conflict sidecar)
    // after this function rethrows.
    if (staged) {
      try {
        removeStage();
      } catch {
        // The stage has no public meaning; a later transaction must not be
        // blocked by cleanup trouble in this diagnostic artifact.
      }
    }
    let claimedSidecar;
    try {
      claimedSidecar = restoreClaimWithoutOverwrite();
      if (claimedSidecar) discardClaim();
    } catch {
      // Preserve the original error. A surviving claim is safer than
      // overwriting an unknown public receipt.
    }
    if (error?.code !== "EEXIST") {
      throw new Error(
        `Portable receipt publication failed after restoring its pending claim: ${String(error)}`,
      );
    }
    // Preserve the attempted next receipt when a concurrent writer supplied
    // the public path after our claim. The stage may already be gone after a
    // cleanup failure, in which case the caller records the failure itself.
    if (staged) {
      try {
        writeFileSync(conflictSidecar, nextBytes, { mode: 0o600, flag: "wx" });
      } catch (sidecarError) {
        if (sidecarError?.code !== "EEXIST") throw sidecarError;
      }
    }
    discardClaim();
    return {
      published: false,
      reason: "public receipt was replaced before publication",
      conflictSidecar,
    };
  }
  removeStage();
  unlinkSync(claimPath);
  return { published: true };
}

export function publishOwnedManagedFile(path, beforeBytes, nextBytes, options) {
  const allowedRoot = options.allowedRoot;
  assertSafeManagedPath(path, allowedRoot, options.label ?? "managed file");
  if (beforeBytes !== undefined)
    return publishOwnedPortableReceipt(path, beforeBytes, nextBytes, {
      ...options,
      allowedRoot,
    });

  const transactionId = String(options.transactionId).replace(
    /[^a-zA-Z0-9_-]/g,
    "_",
  );
  const stagePath = `${path}.stage.${transactionId}.${randomUUID()}`;
  const conflictSidecar = `${path}.${transactionId}.${randomUUID()}.conflict.json`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  assertSafeManagedPath(path, allowedRoot, options.label ?? "managed file");
  writeFileSync(stagePath, nextBytes, { mode: 0o600, flag: "wx" });
  try {
    assertSafeManagedPath(path, allowedRoot, options.label ?? "managed file");
    linkSync(stagePath, path);
  } catch (error) {
    if (error?.code !== "EEXIST") {
      try {
        unlinkSync(stagePath);
      } catch (cleanupError) {
        if (cleanupError?.code !== "ENOENT") throw cleanupError;
      }
      throw error;
    }
    linkSync(stagePath, conflictSidecar);
    unlinkSync(stagePath);
    return {
      published: false,
      reason: "managed target appeared before publication",
      conflictSidecar,
    };
  }
  unlinkSync(stagePath);
  return { published: true };
}

function rollbackArtifactPath(path, kind) {
  if (kind === "conflict")
    return `${path}.rollback-conflict.${process.pid}.${randomUUID()}`;
  return `${path}.${kind}.rollback.${process.pid}.${randomUUID()}`;
}

function pathExistsNoFollow(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function removeRollbackArtifact(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function preserveRollbackClaim(claimPath, publicPath, allowedRoot) {
  const conflictSidecar = rollbackArtifactPath(publicPath, "conflict");
  if (allowedRoot)
    assertSafeManagedPath(
      conflictSidecar,
      allowedRoot,
      "managed rollback conflict",
    );
  const claimed = lstatSync(claimPath);
  if (claimed.isFile() && !claimed.isSymbolicLink()) {
    linkSync(claimPath, conflictSidecar);
    unlinkSync(claimPath);
  } else {
    // A non-regular claimed artifact is never linked back into the public
    // managed path. Moving it to a unique diagnostic name preserves it
    // without dereferencing it or replacing a public writer.
    renameSync(claimPath, conflictSidecar);
  }
  return conflictSidecar;
}

function recoverNonOwnedRollbackClaim(
  claimPath,
  publicPath,
  allowedRoot,
  label,
) {
  const claimed = lstatSync(claimPath);
  if (claimed.isFile() && !claimed.isSymbolicLink()) {
    try {
      if (allowedRoot)
        assertSafeManagedPath(publicPath, allowedRoot, label);
      linkSync(claimPath, publicPath);
      unlinkSync(claimPath);
      return { restored: true };
    } catch (error) {
      if (error?.code !== "EEXIST" && error?.code !== "ELOOP") {
        const preservedPath = preserveRollbackClaim(
          claimPath,
          publicPath,
          allowedRoot,
        );
        return { restored: false, preservedPath, error };
      }
    }
  }
  const preservedPath = preserveRollbackClaim(
    claimPath,
    publicPath,
    allowedRoot,
  );
  return { restored: false, preservedPath };
}

function recoverOwnedRollbackClaim(
  claimPath,
  publicPath,
  allowedRoot,
  label,
) {
  try {
    if (allowedRoot) assertSafeManagedPath(publicPath, allowedRoot, label);
    linkSync(claimPath, publicPath);
    unlinkSync(claimPath);
    return { restored: true };
  } catch (error) {
    if (error?.code === "EEXIST" || error?.code === "ELOOP") {
      removeRollbackArtifact(claimPath);
      return { restored: false };
    }
    const preservedPath = preserveRollbackClaim(
      claimPath,
      publicPath,
      allowedRoot,
    );
    return { restored: false, preservedPath, error };
  }
}

export function rollbackPublishedFiles(publications, options = {}) {
  const conflicts = [];
  for (const publication of [...publications].reverse()) {
    if (!publication.written) continue;
    const current = readBytes(publication.path);
    if (!sameBytes(current, publication.published)) {
      conflicts.push({
        path: publication.path,
        reason: "current bytes differ from this transaction's publication",
      });
      continue;
    }
    const claimPath = rollbackArtifactPath(publication.path, "claim");
    let stagePath;
    let claimExists = false;
    let claimOwned = false;
    try {
      if (publication.allowedRoot)
        assertSafeManagedPath(
          publication.path,
          publication.allowedRoot,
          publication.label ?? "managed file rollback",
        );
      options.fault?.(publication.path);
      if (publication.allowedRoot)
        assertSafeManagedPath(
          publication.path,
          publication.allowedRoot,
          publication.label ?? "managed file rollback",
        );
      if (publication.allowedRoot)
        assertSafeManagedPath(
          claimPath,
          publication.allowedRoot,
          publication.label ?? "managed file rollback claim",
        );
      renameSync(publication.path, claimPath);
      claimExists = true;
      options.faultAfterClaim?.({
        path: publication.path,
        claimPath,
        publication,
      });
      const claimed = lstatSync(claimPath);
      if (
        !claimed.isFile() ||
        claimed.isSymbolicLink() ||
        !sameBytes(readBytes(claimPath), publication.published)
      ) {
        const recovery = recoverNonOwnedRollbackClaim(
          claimPath,
          publication.path,
          publication.allowedRoot,
          publication.label ?? "managed file rollback",
        );
        claimExists = false;
        conflicts.push({
          path: publication.path,
          reason: recovery.restored
            ? "current bytes differ from this transaction's publication"
            : `current bytes differ from this transaction's publication; claimed bytes preserved at ${recovery.preservedPath}`,
        });
        continue;
      }
      claimOwned = true;
      options.faultBeforeRestore?.({
        path: publication.path,
        claimPath,
        publication,
      });
      if (publication.before === undefined) {
        removeRollbackArtifact(claimPath);
        claimExists = false;
        if (pathExistsNoFollow(publication.path))
          conflicts.push({
            path: publication.path,
            reason: "public target was replaced after rollback claim",
          });
        continue;
      }

      stagePath = rollbackArtifactPath(publication.path, "stage");
      if (publication.allowedRoot)
        assertSafeManagedPath(
          stagePath,
          publication.allowedRoot,
          publication.label ?? "managed file rollback stage",
        );
      writeFileSync(stagePath, publication.before, {
        mode: 0o600,
        flag: "wx",
      });
      if (publication.allowedRoot)
        assertSafeManagedPath(
          publication.path,
          publication.allowedRoot,
          publication.label ?? "managed file rollback",
        );
      try {
        linkSync(stagePath, publication.path);
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        removeRollbackArtifact(stagePath);
        stagePath = undefined;
        removeRollbackArtifact(claimPath);
        claimExists = false;
        conflicts.push({
          path: publication.path,
          reason: "public target was replaced after rollback claim",
        });
        continue;
      }
      removeRollbackArtifact(stagePath);
      stagePath = undefined;
      removeRollbackArtifact(claimPath);
      claimExists = false;
    } catch (error) {
      if (stagePath) {
        try {
          removeRollbackArtifact(stagePath);
        } catch {
          // The primary failure and any surviving unique artifact are reported
          // below; cleanup must never trigger a destructive fallback.
        }
      }
      let recoveryDetail = "";
      if (claimExists) {
        try {
          if (claimOwned) {
            const recovery = recoverOwnedRollbackClaim(
              claimPath,
              publication.path,
              publication.allowedRoot,
              publication.label ?? "managed file rollback",
            );
            recoveryDetail = recovery.preservedPath
              ? `; transaction publication preserved at ${recovery.preservedPath}`
              : "";
          } else {
            const recovery = recoverNonOwnedRollbackClaim(
              claimPath,
              publication.path,
              publication.allowedRoot,
              publication.label ?? "managed file rollback",
            );
            recoveryDetail = recovery.restored
              ? ""
              : `; claimed bytes preserved at ${recovery.preservedPath}`;
          }
        } catch (recoveryError) {
          recoveryDetail = `; claim recovery failed safely at ${claimPath}: ${String(recoveryError)}`;
        }
      }
      if (
        publication.before === undefined &&
        error?.code === "ENOENT" &&
        !claimExists
      )
        continue;
      conflicts.push({
        path: publication.path,
        reason: `rollback failed: ${String(error)}${recoveryDetail}`,
      });
    }
  }
  return conflicts.reverse();
}

export function failPortableInstallTransaction({
  receiptPath,
  pending,
  pendingBytes,
  error,
  publications,
  rollbackOptions,
  allowedRoot,
}) {
  const rollbackConflicts = rollbackPublishedFiles(publications, rollbackOptions);
  const failed = {
    ...pending,
    status: "failed",
    failedAt: new Date().toISOString(),
    error: String(error),
    rollbackConflicts,
    repairNeeded: pending.repairNeeded === true || rollbackConflicts.length > 0,
  };
  const failedBytes = Buffer.from(`${JSON.stringify(failed)}\n`);
  const promotion = publishOwnedPortableReceipt(
    receiptPath,
    pendingBytes,
    failedBytes,
    { transactionId: pending.transactionId, allowedRoot },
  );
  if (!promotion.published) {
    rollbackConflicts.push({
      path: receiptPath,
      reason: "install receipt no longer belongs to this transaction",
    });
    failed.receiptPromotionConflict = promotion.reason;
    failed.conflictSidecar = promotion.conflictSidecar;
    failed.repairNeeded = true;
    atomicWrite(
      promotion.conflictSidecar,
      Buffer.from(`${JSON.stringify(failed)}\n`),
      allowedRoot,
    );
  }
  return failed;
}
