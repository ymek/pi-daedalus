import * as path from "node:path";
import { AtomicLockCoordinator, type AtomicLockLease } from "./atomic-lock-coordinator.js";
import { canonicalStoragePath } from "./canonical-storage-path.js";

const MUTATION_WAIT_MS = 5_000;
const MUTATION_STALE_MS = 300_000;

export interface MemoryMutationFence {
  signal?: AbortSignal;
  isLive?: () => boolean;
  /** Fail-closed storage identity check supplied by the owning store. */
  assertAttached?: () => Promise<void>;
}

export class MemoryMutationCancelled extends Error {
  constructor() {
    super("Memory mutation cancelled because its session is no longer live.");
    this.name = "MemoryMutationCancelled";
  }
}

export function isMemoryMutationLive(fence: MemoryMutationFence = {}): boolean {
  return !fence.signal?.aborted && (!fence.isLive || fence.isLive());
}

export function assertMemoryMutationLive(fence: MemoryMutationFence = {}): void {
  if (!isMemoryMutationLive(fence)) {
    throw new MemoryMutationCancelled();
  }
}

async function assertMemoryMutationBoundary(fence: MemoryMutationFence = {}): Promise<void> {
  assertMemoryMutationLive(fence);
  await fence.assertAttached?.();
  assertMemoryMutationLive(fence);
}

export async function canonicalMarkdownIdentity(filePath: string): Promise<string> {
  return canonicalStoragePath(filePath);
}

export async function acquireMarkdownMutationLock(
  filePath: string,
  fence: MemoryMutationFence = {},
): Promise<AtomicLockLease> {
  await assertMemoryMutationBoundary(fence);
  const identity = await canonicalMarkdownIdentity(filePath);
  await assertMemoryMutationBoundary(fence);
  const coordinatorDir = path.dirname(path.dirname(identity));
  const coordinator = AtomicLockCoordinator.shared(path.join(coordinatorDir, ".pi-hermes-locks.sqlite"));
  const lockKey = `mutation:${identity}`;
  const deadline = Date.now() + MUTATION_WAIT_MS;
  let lease = coordinator.tryAcquire(lockKey, { staleMs: MUTATION_STALE_MS });

  while (!lease) {
    await assertMemoryMutationBoundary(fence);
    if (Date.now() >= deadline) {
      throw new Error(`Memory mutation already in progress for ${identity}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    lease = coordinator.tryAcquire(lockKey, { staleMs: MUTATION_STALE_MS });
  }

  try {
    await assertMemoryMutationBoundary(fence);
  } catch (error) {
    lease.release();
    throw error;
  }

  return lease;
}

export async function withMarkdownMutationLock<T>(
  filePath: string,
  operation: () => Promise<T> | T,
  fence: MemoryMutationFence = {},
): Promise<T> {
  const lease = await acquireMarkdownMutationLock(filePath, fence);
  try {
    await assertMemoryMutationBoundary(fence);
    return await operation();
  } finally {
    lease.release();
  }
}
