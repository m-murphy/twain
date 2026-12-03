/**
 * Run lease: proof that a tab is executing a run. Held through the Web Lock `twain-run:<runId>`
 * until `release()` or tab death. Where `navigator.locks` is missing, the owner rewrites the
 * checkpoint's `updatedAt` every 10 s instead, and readers treat a heartbeat under 45 s old as live.
 */

export const RUN_LEASE_PREFIX = "twain-run:";
/** Held by the tab that drains persisted queued checkpoints, so two tabs never drain the same queue. */
export const QUEUE_OWNER_LOCK = "twain-queue-owner";
export const HEARTBEAT_INTERVAL_MS = 10_000;
export const HEARTBEAT_STALE_MS = 45_000;
/** How often a tab rechecks leases it saw held by another tab. */
export const LEASE_RECHECK_MS = 15_000;

/** The subset of `LockManager` the lease uses (tests inject an in-memory one). */
export interface LeaseLockManager {
  request(
    name: string,
    options: { mode: "exclusive"; ifAvailable: true },
    callback: (lock: { name: string } | null) => Promise<unknown>
  ): Promise<unknown>;
  query(): Promise<{ held?: Array<{ name?: string }> }>;
}

export interface RunLease {
  readonly runId: string;
  release(): Promise<void>;
}

export class LeaseHeldError extends Error {
  constructor(public readonly runId: string) {
    super("This run is running in another tab.");
    this.name = "LeaseHeldError";
  }
}

export interface RunLeases {
  /** False when Web Locks are missing and liveness comes from checkpoint heartbeats. */
  readonly usesLocks: boolean;
  /** Takes the lease, or throws `LeaseHeldError` when another tab holds it. */
  acquire(runId: string): Promise<RunLease>;
  /** Run IDs this tab holds. */
  heldHere(): ReadonlySet<string>;
  /** Run IDs held by any tab, this one included; `null` without Web Locks (use heartbeats). */
  heldAnywhere(): Promise<ReadonlySet<string> | null>;
  /**
   * Takes `twain-queue-owner` and returns its release, or `null` when another tab holds it. Without
   * Web Locks every tab owns its queue (run leases' heartbeats still keep two tabs off one run).
   */
  acquireQueueOwner(): Promise<(() => void) | null>;
}

export interface RunLeasesDeps {
  locks?: LeaseLockManager;
  /** Rewrites the checkpoint's `updatedAt`; used only without Web Locks. */
  heartbeat(runId: string): Promise<void>;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (id: unknown) => void;
}

/** `navigator.locks` when the browser has Web Locks. */
export function browserLockManager(): LeaseLockManager | undefined {
  if (typeof navigator === "undefined") return undefined;
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  return locks && typeof locks.request === "function" ? (locks as unknown as LeaseLockManager) : undefined;
}

export function createRunLeases(deps: RunLeasesDeps): RunLeases {
  const held = new Set<string>();
  const setIv = deps.setInterval ?? ((fn, ms) => globalThis.setInterval(fn, ms));
  const clearIv = deps.clearInterval ?? ((id) => globalThis.clearInterval(id as ReturnType<typeof setInterval>));
  const locks = deps.locks;

  /** Holds the Web Lock `name` until the returned function is called; `null` when it's taken. */
  const tryLock = async (name: string): Promise<(() => void) | null> => {
    let unlock!: () => void;
    const holding = new Promise<void>((r) => (unlock = r));
    const granted = await new Promise<boolean>((resolve, reject) => {
      locks!
        .request(name, { mode: "exclusive", ifAvailable: true }, async (lock) => {
          resolve(lock !== null);
          if (lock) await holding;
        })
        .catch(reject);
    });
    return granted ? unlock : null;
  };

  const acquireLock = async (runId: string): Promise<() => void> => {
    const unlock = await tryLock(RUN_LEASE_PREFIX + runId);
    if (!unlock) throw new LeaseHeldError(runId);
    return unlock;
  };

  const startHeartbeat = (runId: string): (() => void) => {
    const id = setIv(() => void deps.heartbeat(runId).catch(() => undefined), HEARTBEAT_INTERVAL_MS);
    return () => clearIv(id);
  };

  return {
    usesLocks: Boolean(locks),
    async acquire(runId) {
      if (held.has(runId)) throw new LeaseHeldError(runId);
      const stop = locks ? await acquireLock(runId) : startHeartbeat(runId);
      held.add(runId);
      let released = false;
      return {
        runId,
        async release() {
          if (released) return;
          released = true;
          held.delete(runId);
          stop();
        },
      };
    },
    heldHere: () => new Set(held),
    async heldAnywhere() {
      if (!locks) return null;
      const snapshot = await locks.query();
      const ids = new Set<string>();
      for (const l of snapshot.held ?? []) {
        if (l.name?.startsWith(RUN_LEASE_PREFIX)) ids.add(l.name.slice(RUN_LEASE_PREFIX.length));
      }
      return ids;
    },
    acquireQueueOwner: () => (locks ? tryLock(QUEUE_OWNER_LOCK) : Promise.resolve(() => {})),
  };
}
