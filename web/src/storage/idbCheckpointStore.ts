/** IndexedDB adapter for the checkpoint store (DB v2 `checkpoints` + `localDirHandles`). Kept thin. */
import { applyPatch, patches, sortEntries, toCheckpointEntry, type CheckpointPatch, type CheckpointStore } from "./checkpointStore";
import { normalizeRunCheckpoint } from "./checkpointFormat";
import { CHECKPOINTS_STORE, DIR_HANDLES_STORE, openDb, txDone } from "./db";

/**
 * Runs `patch` on one stored checkpoint inside a single readwrite transaction (read, normalise,
 * patch, normalise, write), so concurrent sample completions never overwrite each other.
 */
async function patchCheckpointTx(runId: string, patch: CheckpointPatch): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(CHECKPOINTS_STORE, "readwrite");
    const store = tx.objectStore(CHECKPOINTS_STORE);
    let failure: unknown = null;
    const req = store.get(runId);
    req.onsuccess = () => {
      try {
        store.put(applyPatch(runId, req.result, patch, Date.now()), runId);
      } catch (err) {
        failure = err;
        tx.abort();
      }
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(failure ?? tx.error ?? new Error("IndexedDB transaction aborted"));
    tx.onerror = () => reject(failure ?? tx.error ?? new Error("IndexedDB transaction failed"));
  });
}

/** The app's checkpoint store, backed by IndexedDB v2. */
export const idbCheckpointStore: CheckpointStore = {
  async put(cp) {
    const normalized = normalizeRunCheckpoint(cp);
    const db = await openDb();
    await txDone(db.transaction(CHECKPOINTS_STORE, "readwrite").objectStore(CHECKPOINTS_STORE).put(normalized, normalized.runId));
  },
  async get(runId) {
    const db = await openDb();
    const raw = await txDone<unknown>(db.transaction(CHECKPOINTS_STORE, "readonly").objectStore(CHECKPOINTS_STORE).get(runId));
    return raw === undefined ? undefined : toCheckpointEntry(runId, raw);
  },
  async list() {
    const db = await openDb();
    const store = db.transaction(CHECKPOINTS_STORE, "readonly").objectStore(CHECKPOINTS_STORE);
    const [keys, values] = await Promise.all([txDone(store.getAllKeys()), txDone<unknown[]>(store.getAll())]);
    return sortEntries(values.map((raw, i) => toCheckpointEntry(String(keys[i]), raw)));
  },
  async delete(runId) {
    const db = await openDb();
    const tx = db.transaction([CHECKPOINTS_STORE, DIR_HANDLES_STORE], "readwrite");
    await Promise.all([txDone(tx.objectStore(CHECKPOINTS_STORE).delete(runId)), txDone(tx.objectStore(DIR_HANDLES_STORE).delete(runId))]);
  },
  patchCompleted: (runId, sample, done) => patchCheckpointTx(runId, patches.completed(sample, done)),
  patchFailed: (runId, sample, error, retryable) => patchCheckpointTx(runId, patches.failed(sample, error, retryable)),
  setStage: (runId, stage, demuxElapsedMs) => patchCheckpointTx(runId, patches.stage(stage, demuxElapsedMs)),
  setStatus: (runId, status) => patchCheckpointTx(runId, patches.status(status)),
  touch: (runId) => patchCheckpointTx(runId, patches.touch()),
  async putDirHandle(runId, handle) {
    const db = await openDb();
    await txDone(db.transaction(DIR_HANDLES_STORE, "readwrite").objectStore(DIR_HANDLES_STORE).put(handle, runId));
  },
  async getDirHandle(runId) {
    const db = await openDb();
    const h = await txDone<unknown>(db.transaction(DIR_HANDLES_STORE, "readonly").objectStore(DIR_HANDLES_STORE).get(runId));
    return h && typeof h === "object" && (h as FileSystemHandle).kind === "directory" ? (h as FileSystemDirectoryHandle) : undefined;
  },
  async deleteDirHandle(runId) {
    const db = await openDb();
    await txDone(db.transaction(DIR_HANDLES_STORE, "readwrite").objectStore(DIR_HANDLES_STORE).delete(runId));
  },
};
