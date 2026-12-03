/**
 * Checkpoint store: where run checkpoints and stored local-folder handles live. The runner, the run
 * controller and tests depend on this interface; `createMemoryCheckpointStore` backs tests and the
 * IndexedDB adapter (`idbCheckpointStore` in `idbCheckpointStore.ts`) backs the app. Both normalise
 * with `normalizeRunCheckpoint` (`checkpointFormat.ts`) on write and on read, and each patch is one
 * read-modify-write, so a sample's completion is atomic.
 */
import {
  withCompleted,
  withFailed,
  withStage,
  withStatus,
  type CheckpointEntry,
  type CheckpointStage,
  type CheckpointStatus,
  type CompletedSample,
  type RunCheckpoint,
} from "../lib/runCheckpoint";
import { normalizeRunCheckpoint } from "./checkpointFormat";

export interface CheckpointStore {
  put(checkpoint: RunCheckpoint): Promise<void>;
  get(runId: string): Promise<CheckpointEntry | undefined>;
  /** Every stored checkpoint, unreadable ones included, oldest `queueOrder` first. */
  list(): Promise<CheckpointEntry[]>;
  /** Deletes the checkpoint and its stored directory handle. */
  delete(runId: string): Promise<void>;
  patchCompleted(runId: string, sample: string, done: CompletedSample): Promise<void>;
  patchFailed(runId: string, sample: string, error: string, retryable?: boolean): Promise<void>;
  /** `demuxElapsedMs` (summed across sessions) is recorded alongside, when given. */
  setStage(runId: string, stage: CheckpointStage, demuxElapsedMs?: number): Promise<void>;
  setStatus(runId: string, status: CheckpointStatus): Promise<void>;
  /** Rewrites `updatedAt` (the heartbeat when Web Locks are missing). */
  touch(runId: string): Promise<void>;
  putDirHandle(runId: string, handle: FileSystemDirectoryHandle): Promise<void>;
  getDirHandle(runId: string): Promise<FileSystemDirectoryHandle | undefined>;
  deleteDirHandle(runId: string): Promise<void>;
}

/** Reads a raw stored value into an entry; a value that fails to normalise is unreadable. */
export function toCheckpointEntry(key: string, raw: unknown): CheckpointEntry {
  try {
    const checkpoint = normalizeRunCheckpoint(raw);
    return { ok: true, runId: checkpoint.runId, checkpoint };
  } catch (err) {
    return { ok: false, runId: key, error: err instanceof Error ? err.message : String(err) };
  }
}

export function sortEntries(entries: CheckpointEntry[]): CheckpointEntry[] {
  const order = (e: CheckpointEntry) => (e.ok ? e.checkpoint.queueOrder : Number.MAX_SAFE_INTEGER);
  return entries.sort((a, b) => order(a) - order(b) || a.runId.localeCompare(b.runId));
}

/** The pure update a patch applies to a readable checkpoint. */
export type CheckpointPatch = (cp: RunCheckpoint, now: number) => RunCheckpoint;

/** Applies `patch` to a stored raw value, or throws when it's missing or unreadable. */
export function applyPatch(runId: string, raw: unknown, patch: CheckpointPatch, now: number): RunCheckpoint {
  if (raw === undefined) throw new Error(`No checkpoint for run ${runId}`);
  const entry = toCheckpointEntry(runId, raw);
  if (!entry.ok) throw new Error(`Checkpoint for run ${runId} is unreadable: ${entry.error}`);
  return normalizeRunCheckpoint(patch(entry.checkpoint, now));
}

export const patches = {
  completed: (sample: string, done: CompletedSample): CheckpointPatch => (cp, now) => withCompleted(cp, sample, done, now),
  failed: (sample: string, error: string, retryable?: boolean): CheckpointPatch => (cp, now) =>
    withFailed(cp, sample, error, now, retryable),
  stage: (stage: CheckpointStage, demuxElapsedMs?: number): CheckpointPatch => (cp, now) =>
    withStage(cp, stage, now, demuxElapsedMs),
  status: (status: CheckpointStatus): CheckpointPatch => (cp, now) => withStatus(cp, status, now),
  touch: (): CheckpointPatch => (cp, now) => ({ ...cp, updatedAt: now }),
};

export interface MemoryCheckpointStore extends CheckpointStore {
  /** Stores a value as-is, skipping the normaliser (to simulate a corrupt or future record). */
  putRaw(runId: string, raw: unknown): void;
}

/** In-memory store for tests. Values are cloned so callers can't mutate what's stored. */
export function createMemoryCheckpointStore(opts: { now?: () => number } = {}): MemoryCheckpointStore {
  const now = opts.now ?? Date.now;
  const records = new Map<string, unknown>();
  const handles = new Map<string, FileSystemDirectoryHandle>();
  const patch = async (runId: string, p: CheckpointPatch) => {
    records.set(runId, structuredClone(applyPatch(runId, records.get(runId), p, now())));
  };
  return {
    putRaw: (runId, raw) => void records.set(runId, raw),
    async put(cp) {
      const normalized = normalizeRunCheckpoint(cp);
      records.set(normalized.runId, structuredClone(normalized));
    },
    async get(runId) {
      const raw = records.get(runId);
      return raw === undefined ? undefined : toCheckpointEntry(runId, structuredClone(raw));
    },
    async list() {
      return sortEntries([...records].map(([k, raw]) => toCheckpointEntry(k, structuredClone(raw))));
    },
    async delete(runId) {
      records.delete(runId);
      handles.delete(runId);
    },
    patchCompleted: (runId, sample, done) => patch(runId, patches.completed(sample, done)),
    patchFailed: (runId, sample, error, retryable) => patch(runId, patches.failed(sample, error, retryable)),
    setStage: (runId, stage, demuxElapsedMs) => patch(runId, patches.stage(stage, demuxElapsedMs)),
    setStatus: (runId, status) => patch(runId, patches.status(status)),
    touch: (runId) => patch(runId, patches.touch()),
    async putDirHandle(runId, handle) {
      handles.set(runId, handle);
    },
    async getDirHandle(runId) {
      return handles.get(runId);
    },
    async deleteDirHandle(runId) {
      handles.delete(runId);
    },
  };
}

/** The checkpoint store bound to one run, as the runner sees it. */
export interface RunCheckpointSink {
  patchCompleted(sample: string, done: CompletedSample): Promise<void>;
  /** `retryable`: a credential failure, which a resume tries again (see `FailedSample.retryable`). */
  patchFailed(sample: string, error: string, retryable?: boolean): Promise<void>;
  setStage(stage: CheckpointStage, demuxElapsedMs?: number): Promise<void>;
  /** Called once the run record is saved and before evidence is dropped. */
  remove(): Promise<void>;
}

export function checkpointSink(store: CheckpointStore, runId: string): RunCheckpointSink {
  return {
    patchCompleted: (sample, done) => store.patchCompleted(runId, sample, done),
    patchFailed: (sample, error, retryable) => store.patchFailed(runId, sample, error, retryable),
    setStage: (stage, demuxElapsedMs) => store.setStage(runId, stage, demuxElapsedMs),
    remove: () => store.delete(runId),
  };
}
