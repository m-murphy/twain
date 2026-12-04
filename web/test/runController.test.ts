/**
 * Run controller lifecycle with a fake runner, the in-memory checkpoint store, in-memory Web Locks
 * shared between simulated tabs, and the real OPFS helpers over an in-memory OPFS.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecuteNewRunArgs, NewRunOutcome } from "../src/engine/runner";
import { abortError } from "../src/lib/abort";
import { createRunController, RunInputsMissingError, type NewRunJob, type RunControllerDeps } from "../src/lib/runController";
import { checkpointProgress, type RunCheckpoint } from "../src/lib/runCheckpoint";
import { readDirectory, rebindFromDirectoryHandle } from "../src/lib/localFolder";
import { createRunLeases } from "../src/lib/runLease";
import { rebindLocal, rebindPresigned } from "../src/lib/runRecovery";
import { presignedDescriptor } from "../src/lib/cloud/presignedDescriptors";
import { createPresignedLinkStore } from "../src/lib/remote/presignedLinkStore";
import type { MergedPanelPayload } from "../src/panels/catalog";
import { createMemoryCheckpointStore, type MemoryCheckpointStore } from "../src/storage/checkpointStore";
import * as opfs from "../src/storage/opfs";
import { DEFAULT_RUN_OPTIONS, type DemuxSummary, type EnaRemoteFastq, type MatchedFastqPair, type RunRecord } from "../src/types";
import { memoryFolder } from "./fixtures/memoryFolder";
import { memoryLockRegistry } from "./fixtures/memoryLocks";
import { memoryOpfs, type MemoryOpfs } from "./fixtures/memoryOpfs";

const panel: MergedPanelPayload = {
  ampliconInfo: "",
  referenceFasta: "",
  targetCount: 1,
  duplicateCount: 0,
  locusToPool: {},
  selection: { id: "p", label: "Panel", pools: ["1A"], targetCount: 1, isCustom: false },
};

const localPair = (sample: string): MatchedFastqPair => {
  const r1 = new File([new Uint8Array(3)], `${sample}_R1.fastq.gz`, { lastModified: 11 });
  const r2 = new File([new Uint8Array(4)], `${sample}_R2.fastq.gz`, { lastModified: 12 });
  return { sample, r1, r2, totalBytes: 7, detectedRole: "sample" };
};

const job = (runId: string, extra: Partial<NewRunJob> = {}): NewRunJob => ({
  runId,
  runName: `Run ${runId}`,
  pairs: [localPair("S1"), localPair("S2")],
  panel,
  prior: {
    id: "prior_1", name: "Lab prior", fileName: "db.tsv", contentHash: "abc", rowCount: 1, byteSize: 1,
    compressedBytes: 1, runs: [], headerLines: [], createdAt: 0,
  },
  sampleMeta: { S1: { sample: "S1", well: "A1" } },
  sampleSheetSources: [{ kind: "csv", label: "sheet.csv", rowsMatched: 1 }],
  options: { ...DEFAULT_RUN_OPTIONS, keepEvidence: false },
  ...extra,
});

const demux = (sample: string) => ({ sample, evidence_bytes: 9 }) as DemuxSummary;
const record = (id: string) => ({ id }) as RunRecord;

/** A runner the test drives by hand: it records args and waits for `finish`/`pause`/`fail`. */
function fakeRunner() {
  const calls: Array<{ args: ExecuteNewRunArgs; finish(): Promise<void>; pause(): void; fail(err: Error): void }> = [];
  const run = (args: ExecuteNewRunArgs) =>
    new Promise<NewRunOutcome>((resolve, reject) => {
      calls.push({
        args,
        finish: async () => {
          // What the real runner does at the end: save, then remove the checkpoint.
          saved.add(args.runId);
          await args.checkpoint!.remove();
          resolve({ status: "completed", record: record(args.runId) });
        },
        // What the real runner does once a soft stop has drained: return without a record.
        pause: () => resolve({ status: "paused" }),
        fail: reject,
      });
    });
  const saved = new Set<string>();
  return { run, calls, saved };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

let fs: MemoryOpfs;
beforeEach(() => {
  fs = memoryOpfs();
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => fs.root } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function tabOver(
  store: MemoryCheckpointStore,
  locks: ReturnType<ReturnType<typeof memoryLockRegistry>["tab"]> | undefined,
  saved = new Set<string>(),
  extra: Partial<RunControllerDeps> = {}
) {
  const runner = fakeRunner();
  const deps: RunControllerDeps = {
    store,
    leases: createRunLeases({ locks, heartbeat: (id) => store.touch(id) }),
    runNewRun: runner.run,
    files: opfs,
    savedRunIds: async () => new Set([...saved, ...runner.saved]),
    resolveRun: async () => ({ panel, prior: null }),
    online: () => true,
    capabilities: () => ({ directoryHandles: true, reconnectable: new Set(["basespace", "gdrive", "s3"]) }),
    ...extra,
  };
  return { controller: createRunController(deps), runner };
}

async function stored(store: MemoryCheckpointStore, runId: string): Promise<RunCheckpoint | undefined> {
  const e = await store.get(runId);
  return e?.ok ? e.checkpoint : undefined;
}

describe("run controller", () => {
  it("takes the run's lease before writing its active checkpoint, so no tab sees it as interrupted", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const heldAtWrite: boolean[] = [];
    const put = store.put.bind(store);
    store.put = async (cp) => {
      if (cp.status === "active") heldAtWrite.push(registry.heldNames().includes(`twain-run:${cp.runId}`));
      await put(cp);
    };
    const { controller, runner } = tabOver(store, registry.tab());
    const done = controller.startNewRun(job("run_l1"), { onProgress: () => {} });
    await tick();
    expect(heldAtWrite).toEqual([true]);
    await runner.calls[0]!.finish();
    await done;
  });

  it("lists checkpointed runs and runs any tab holds as in use (for the orphan sweep)", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const other = tabOver(store, registry.tab());
    const here = tabOver(store, registry.tab());
    await here.controller.submit([job("run_queued")]);
    // Another tab holds a run whose checkpoint is already gone (its record is being saved).
    const lease = await createRunLeases({ locks: registry.tab(), heartbeat: async () => {} }).acquire("run_saving");
    expect((await other.controller.inUseRunIds()).sort()).toEqual(["run_queued", "run_saving"]);
    await lease.release();
  });

  it("re-checks leases per run directory when cleaning temp downloads", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const deleted: string[] = [];
    const files = {
      ...opfs,
      listRunDirIds: async () => ["run_free", "run_started_meanwhile"],
      deleteRunTempFastqs: async (id: string) => {
        deleted.push(id);
        // While the sweep runs, another tab starts the next run.
        if (id === "run_free") await createRunLeases({ locks: registry.tab(), heartbeat: async () => {} }).acquire("run_started_meanwhile");
      },
    };
    const { controller } = tabOver(store, registry.tab(), new Set(), { files });
    await controller.recover();
    expect(deleted).toEqual(["run_free"]);
  });

  it("writes an active checkpoint with the run's config before running, and removes it after saving", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const { controller, runner } = tabOver(store, registry.tab());
    const done = controller.startNewRun(job("run_a"), { onProgress: () => {} });
    await tick();

    const cp = await stored(store, "run_a");
    expect(cp).toMatchObject({
      status: "active",
      job: "new-run",
      stage: "demux",
      runName: "Run run_a",
      panel: panel.selection,
      prior: { id: "prior_1", name: "Lab prior", contentHash: "abc" },
      options: { keepEvidence: false },
      sampleMeta: { S1: { sample: "S1", well: "A1" } },
      sampleSheetSources: [{ kind: "csv", label: "sheet.csv", rowsMatched: 1 }],
      pairs: [
        {
          sample: "S1",
          r1: { kind: "local", name: "S1_R1.fastq.gz", size: 3, lastModified: 11 },
          r2: { kind: "local", name: "S1_R2.fastq.gz", size: 4, lastModified: 12 },
        },
        { sample: "S2" },
      ],
    });
    expect(registry.heldNames()).toEqual(["twain-run:run_a"]);
    expect(runner.calls[0]!.args.runId).toBe("run_a");

    await runner.calls[0]!.finish();
    expect(await done).toEqual({ status: "completed", record: record("run_a") });
    expect(await store.get("run_a")).toBeUndefined();
    expect(registry.heldNames()).toEqual([]);
  });

  it("a tab that dies mid-run leaves an interrupted checkpoint with the right N/M; another tab sees it running until then", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const tab1Locks = registry.tab();
    const tab1 = tabOver(store, tab1Locks);
    const tab2 = tabOver(store, registry.tab());

    void tab1.controller.startNewRun(job("run_b"), { onProgress: () => {} });
    await tick();
    await tab1.runner.calls[0]!.args.checkpoint!.patchCompleted("S1", { demux: demux("S1"), evidenceByteLength: 9 });

    const [elsewhere] = await tab2.controller.list();
    expect(elsewhere).toMatchObject({ runId: "run_b", state: "running-elsewhere" });

    tab1Locks.kill();
    const [dead] = await tab2.controller.list();
    expect(dead?.state).toBe("interrupted");
    expect(checkpointProgress(dead!.checkpoint!)).toEqual({ completed: 1, failed: 0, total: 2 });
  });

  it("without Web Locks, a running tab's heartbeat keeps its run live for other tabs", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(1_000_000);
    const store = createMemoryCheckpointStore();
    const tab1 = tabOver(store, undefined);
    const tab2 = tabOver(store, undefined);
    void tab1.controller.startNewRun(job("run_c"), { onProgress: () => {} });
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await tab2.controller.list())[0]?.state).toBe("running-elsewhere");
    expect((await stored(store, "run_c"))?.updatedAt).toBeGreaterThanOrEqual(1_000_000 + 50_000);
  });

  it("cancelling a run discards its checkpoint and files", async () => {
    const store = createMemoryCheckpointStore();
    const { controller, runner } = tabOver(store, memoryLockRegistry().tab());
    const done = controller.startNewRun(job("run_d"), { onProgress: () => {} });
    await tick();
    fs.put("twain-pwa/runs/run_d/evidence/S1.tpe1", new Uint8Array(9));
    runner.calls[0]!.fail(abortError());
    await expect(done).rejects.toThrow();
    expect(await store.get("run_d")).toBeUndefined();
    expect(fs.list("twain-pwa/runs")).toEqual([]);
  });

  it("a run that fails here keeps its checkpoint as paused with the error, so it never auto-resumes", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const { controller, runner } = tabOver(store, registry.tab());
    const done = controller.startNewRun(job("run_e"), { onProgress: () => {} });
    await tick();
    runner.calls[0]!.fail(new Error("Every sample failed to download:\n https://bucket.example/x.fastq.gz?X-Amz-Signature=abc"));
    await expect(done).rejects.toThrow(/Every sample failed/);
    expect((await controller.list())[0]).toMatchObject({ runId: "run_e", state: "paused" });
    expect(await stored(store, "run_e")).toMatchObject({
      status: "paused",
      lastError: "Every sample failed to download: https://bucket.example/x.fastq.gz",
    });
    expect(registry.heldNames()).toEqual([]);

    // After a reload it waits for the user instead of failing again on every open.
    const reopened = tabOver(store, registry.tab());
    await reopened.controller.recover();
    expect(await reopened.controller.autoResumable()).toEqual([]);
    expect(await reopened.controller.queueAutoResumes()).toEqual([]);
  });

  it("retrying a failed run clears its error once it runs again", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const enaJob = job("run_f", {
      pairs: [
        {
          sample: "E1",
          r1: { kind: "ena", name: "E1_1.fastq.gz", url: "https://ftp.sra.ebi.ac.uk/vol1/fastq/E1_1.fastq.gz", runAccession: "E1", mate: 1, size: 5 },
          r2: { kind: "ena", name: "E1_2.fastq.gz", url: "https://ftp.sra.ebi.ac.uk/vol1/fastq/E1_2.fastq.gz", runAccession: "E1", mate: 2, size: 5 },
          totalBytes: 10,
          detectedRole: "sample",
        },
      ],
    });
    const { controller, runner } = tabOver(store, registry.tab());
    const failed = controller.startNewRun(enaJob, { onProgress: () => {} });
    await tick();
    runner.calls[0]!.fail(new Error("calibrate failed"));
    await expect(failed).rejects.toThrow();

    const retry = controller.resume("run_f", { onProgress: () => {} });
    for (let i = 0; i < 5; i++) await tick();
    expect(await stored(store, "run_f")).toMatchObject({ status: "active" });
    expect(await stored(store, "run_f")).not.toHaveProperty("lastError");
    await runner.calls[1]!.finish();
    expect((await retry).status).toBe("completed");
  });
});

describe("startup recovery", () => {
  async function seed(store: MemoryCheckpointStore, runId: string, keepEvidence = false) {
    const tab = tabOver(store, memoryLockRegistry().tab());
    void tab.controller.startNewRun(job(runId, { options: { ...DEFAULT_RUN_OPTIONS, keepEvidence } }), { onProgress: () => {} });
    await tick();
    fs.put(`twain-pwa/runs/${runId}/evidence/S1.tpe1`, new Uint8Array(9));
    fs.put(`twain-pwa/runs/${runId}/temp-fastq/S2_R1.fastq.gz`, new Uint8Array(5));
  }

  it("cleans up a checkpoint left next to a saved record without listing it", async () => {
    const store = createMemoryCheckpointStore();
    await seed(store, "run_saved");
    const { controller } = tabOver(store, memoryLockRegistry().tab(), new Set(["run_saved"]));
    expect(await controller.recover()).toEqual([]);
    expect(await store.get("run_saved")).toBeUndefined();
    expect(fs.list("twain-pwa/runs/run_saved")).toEqual([]);
  });

  it("keeps a saved run's evidence when it asked to keep it", async () => {
    const store = createMemoryCheckpointStore();
    await seed(store, "run_kept", true);
    const { controller } = tabOver(store, memoryLockRegistry().tab(), new Set(["run_kept"]));
    await controller.recover();
    expect(fs.list("twain-pwa/runs/run_kept/evidence")).toEqual(["S1.tpe1"]);
  });

  it("deletes temp FASTQs only for runs no tab holds, and keeps evidence", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const tab1 = tabOver(store, registry.tab());
    void tab1.controller.startNewRun(job("run_live"), { onProgress: () => {} });
    await tick();
    fs.put("twain-pwa/runs/run_live/temp-fastq/S1_R1.fastq.gz", new Uint8Array(5));
    await seed(store, "run_dead");
    fs.put("twain-pwa/runs/run_old/temp-fastq/X_R1.fastq.gz", new Uint8Array(5));

    const tab2 = tabOver(store, registry.tab());
    const listed = await tab2.controller.recover();
    expect(Object.fromEntries(listed.map((c) => [c.runId, c.state]))).toEqual({
      run_live: "running-elsewhere",
      run_dead: "interrupted",
    });
    expect(fs.list("twain-pwa/runs/run_live")).toEqual(["temp-fastq"]);
    expect(fs.list("twain-pwa/runs/run_dead")).toEqual(["evidence"]);
    expect(fs.list("twain-pwa/runs/run_old")).toEqual([]);
  });

  it("lists an unreadable record as can't-resume, and Discard removes it", async () => {
    const store = createMemoryCheckpointStore();
    store.putRaw("run_bad", { version: 99, runId: "run_bad" });
    fs.put("twain-pwa/runs/run_bad/evidence/S1.tpe1", new Uint8Array(9));
    const { controller } = tabOver(store, memoryLockRegistry().tab());
    expect(await controller.recover()).toEqual([expect.objectContaining({ runId: "run_bad", state: "unreadable" })]);
    await controller.discard("run_bad");
    expect(await store.list()).toEqual([]);
    expect(fs.list("twain-pwa/runs")).toEqual([]);
  });

  it("Discard frees the run's OPFS directory, its checkpoint and its directory handle", async () => {
    const store = createMemoryCheckpointStore();
    await seed(store, "run_x");
    await store.putDirHandle("run_x", fs.root);
    const { controller } = tabOver(store, memoryLockRegistry().tab());
    await controller.discard("run_x");
    expect(await store.get("run_x")).toBeUndefined();
    expect(await store.getDirHandle("run_x")).toBeUndefined();
    expect(fs.list("twain-pwa/runs")).toEqual([]);
  });

  it("Discard holds the run's lease and deletes the checkpoint before the evidence", async () => {
    const store = createMemoryCheckpointStore();
    await seed(store, "run_y");
    await store.putDirHandle("run_y", fs.root);
    const registry = memoryLockRegistry();
    const seen: Array<{ checkpoint: boolean; handle: boolean; held: string[] }> = [];
    const { controller } = tabOver(store, registry.tab(), new Set(), {
      files: {
        ...opfs,
        deleteRunFiles: async (runId) => {
          seen.push({ checkpoint: Boolean(await store.get(runId)), handle: Boolean(await store.getDirHandle(runId)), held: registry.heldNames() });
          await opfs.deleteRunFiles(runId);
        },
      },
    });
    await controller.discard("run_y");
    expect(seen).toEqual([{ checkpoint: false, handle: false, held: ["twain-run:run_y"] }]);
    expect(registry.heldNames()).toEqual([]);
    expect(fs.list("twain-pwa/runs")).toEqual([]);
  });

  it("won't discard a run another tab is executing", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const tab1 = tabOver(store, registry.tab());
    void tab1.controller.startNewRun(job("run_busy"), { onProgress: () => {} });
    await tick();
    const tab2 = tabOver(store, registry.tab());
    await expect(tab2.controller.discard("run_busy")).rejects.toThrow(/another tab/);
    expect(await store.get("run_busy")).toBeDefined();
  });

  it("reports every checkpoint's run ID so the orphan sweep keeps their evidence", async () => {
    const store = createMemoryCheckpointStore();
    await seed(store, "run_k");
    store.putRaw("run_bad", null);
    const { controller } = tabOver(store, memoryLockRegistry().tab());
    expect((await controller.checkpointRunIds()).sort()).toEqual(["run_bad", "run_k"]);
    await opfs.sweepOrphanedTwainStorage([], [], await controller.checkpointRunIds());
    expect(fs.list("twain-pwa/runs/run_k/evidence")).toEqual(["S1.tpe1"]);
  });
});

describe("auto-resuming interrupted Pass 2 runs", () => {
  /** Starts a run in a tab, finishes Pass 1 for both samples (evidence on disk), then kills the tab. */
  async function interruptInPass2(store: MemoryCheckpointStore, registry: ReturnType<typeof memoryLockRegistry>, runId: string) {
    const locks = registry.tab();
    const tab = tabOver(store, locks);
    void tab.controller.startNewRun(job(runId), { onProgress: () => {} });
    await tick();
    const sink = tab.runner.calls[0]!.args.checkpoint!;
    for (const s of ["S1", "S2"]) {
      fs.put(`twain-pwa/runs/${runId}/evidence/${s}.tpe1`, new Uint8Array(9));
      await sink.patchCompleted(s, { demux: demux(s), evidenceByteLength: 9 });
    }
    await sink.setStage("pass2", 1234);
    locks.kill();
  }

  it("resumes straight into Pass 2 with the run's ID, stored pairs and earlier progress", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    await interruptInPass2(store, registry, "run_p2");

    const { controller, runner } = tabOver(store, registry.tab());
    await controller.recover();
    expect(await controller.autoResumable()).toEqual(["run_p2"]);
    const done = controller.resume("run_p2", { onProgress: () => {} });
    await tick();

    const args = runner.calls[0]!.args;
    expect(args.runId).toBe("run_p2");
    expect(args.pairs.map((p) => p.sample)).toEqual(["S1", "S2"]);
    expect(args.pairs[0]!.r1).toEqual({ kind: "local", name: "S1_R1.fastq.gz", size: 3, lastModified: 11 });
    expect(args.resume).toEqual({
      completed: {
        S1: { demux: expect.objectContaining({ sample: "S1", evidence_bytes: 9 }), evidenceByteLength: 9 },
        S2: { demux: expect.objectContaining({ sample: "S2", evidence_bytes: 9 }), evidenceByteLength: 9 },
      },
      failedSamples: [],
      demuxElapsedMs: 1234,
      // The record keeps when the run was first started.
      createdAt: expect.any(Number),
    });
    expect(args.options.keepEvidence).toBe(false);
    expect(registry.heldNames()).toEqual(["twain-run:run_p2"]);

    await runner.calls[0]!.finish();
    expect(await done).toEqual({ status: "completed", record: record("run_p2") });
    expect(await store.get("run_p2")).toBeUndefined();
    expect(registry.heldNames()).toEqual([]);
  });

  it("a missing or short .tpe1 sends its sample back to Pass 1 instead of resuming into Pass 2", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    await interruptInPass2(store, registry, "run_torn");
    fs.put("twain-pwa/runs/run_torn/evidence/S2.tpe1", new Uint8Array(4));

    const { controller, runner } = tabOver(store, registry.tab());
    const outcome = await controller.resume("run_torn", { onProgress: () => {} });

    expect(runner.calls).toEqual([]);
    expect(outcome).toMatchObject({ status: "needs-input", plan: { remaining: ["S2"], auto: false } });
    const cp = await stored(store, "run_torn");
    expect(cp).toMatchObject({ stage: "demux", status: "active" });
    expect(cp?.job === "new-run" && Object.keys(cp.completed)).toEqual(["S1"]);
    expect(await controller.autoResumable()).toEqual([]);
    expect((await controller.list())[0]).toMatchObject({ runId: "run_torn", state: "interrupted" });
    expect(registry.heldNames()).toEqual([]);
  });

  it("runs several eligible checkpoints one at a time, oldest first", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    vi.setSystemTime(2_000);
    await interruptInPass2(store, registry, "run_new");
    vi.setSystemTime(1_000);
    await interruptInPass2(store, registry, "run_old");
    vi.useRealTimers();

    const { controller, runner } = tabOver(store, registry.tab());
    const order = await controller.autoResumable();
    expect(order).toEqual(["run_old", "run_new"]);
    const results = order.map((id) => controller.resume(id, { onProgress: () => {} }));
    await tick();
    expect(runner.calls.map((c) => c.args.runId)).toEqual(["run_old"]);
    await runner.calls[0]!.finish();
    await tick();
    await tick();
    expect(runner.calls.map((c) => c.args.runId)).toEqual(["run_old", "run_new"]);
    await runner.calls[1]!.finish();
    expect((await Promise.all(results)).map((r) => r.status)).toEqual(["completed", "completed"]);
  });

  it("won't resume a run another tab is executing", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const tab1 = tabOver(store, registry.tab());
    void tab1.controller.startNewRun(job("run_live"), { onProgress: () => {} });
    await tick();
    const tab2 = tabOver(store, registry.tab());
    expect(await tab2.controller.autoResumable()).toEqual([]);
    await expect(tab2.controller.resume("run_live", { onProgress: () => {} })).rejects.toThrow(/another tab/);
  });
});

describe("resuming interrupted Pass 1 runs", () => {
  const ena = (acc: string, mate: 1 | 2): EnaRemoteFastq => ({
    kind: "ena",
    name: `${acc}_${mate}.fastq.gz`,
    url: `https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR000/${acc}/${acc}_${mate}.fastq.gz`,
    runAccession: acc,
    mate,
    size: 5,
  });
  const enaPair = (sample: string): MatchedFastqPair => ({ sample, r1: ena(sample, 1), r2: ena(sample, 2), totalBytes: 10, detectedRole: "sample" });

  /** Starts a run, finishes Pass 1 for `done` (evidence on disk), fails `failed`, then kills the tab mid-demux. */
  async function interruptInPass1(
    store: MemoryCheckpointStore,
    registry: ReturnType<typeof memoryLockRegistry>,
    runId: string,
    pairs: MatchedFastqPair[],
    done: string[],
    failed: string[] = []
  ) {
    const locks = registry.tab();
    const tab = tabOver(store, locks);
    void tab.controller.startNewRun(job(runId, { pairs }), { onProgress: () => {} });
    await tick();
    const sink = tab.runner.calls[0]!.args.checkpoint!;
    for (const s of done) {
      fs.put(`twain-pwa/runs/${runId}/evidence/${s}.tpe1`, new Uint8Array(9));
      await sink.patchCompleted(s, { demux: demux(s), evidenceByteLength: 9 });
    }
    for (const s of failed) await sink.patchFailed(s, "HTTP 404");
    locks.kill();
  }

  it("an interrupted ENA run continues on its own with the remaining samples' stored descriptors", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const pairs = ["E1", "E2", "E3", "E4", "E5"].map(enaPair);
    await interruptInPass1(store, registry, "run_ena", pairs, ["E1", "E2", "E3"], ["E4"]);

    const { controller, runner } = tabOver(store, registry.tab());
    await controller.recover();
    expect(await controller.autoResumable()).toEqual(["run_ena"]);
    const done = controller.resume("run_ena", { onProgress: () => {} });
    await tick();
    await tick();

    const args = runner.calls[0]!.args;
    expect(args.pairs.map((p) => p.sample)).toEqual(["E1", "E2", "E3", "E4", "E5"]);
    expect(args.pairs[4]!.r1).toMatchObject({ kind: "ena", url: expect.stringContaining("E5_1.fastq.gz") });
    expect(Object.keys(args.resume!.completed)).toEqual(["E1", "E2", "E3"]);
    expect(args.resume!.failedSamples).toEqual([{ sample: "E4", error: "HTTP 404" }]);
    await runner.calls[0]!.finish();
    expect(await done).toEqual({ status: "completed", record: record("run_ena") });
  });

  it("before resuming, deletes temp FASTQs under every run directory no tab holds", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    await interruptInPass1(store, registry, "run_a", ["E1", "E2"].map(enaPair), ["E1"]);
    await interruptInPass1(store, registry, "run_b", ["E1", "E2"].map(enaPair), ["E1"]);
    const busy = tabOver(store, registry.tab());
    void busy.controller.startNewRun(job("run_live", { pairs: ["E1"].map(enaPair) }), { onProgress: () => {} });
    await tick();

    const { controller, runner } = tabOver(store, registry.tab());
    await controller.recover();
    for (const id of ["run_a", "run_b", "run_live", "run_gone"]) fs.put(`twain-pwa/runs/${id}/temp-fastq/x.fastq.gz`, new Uint8Array(3));
    void controller.resume("run_a", { onProgress: () => {} });
    for (let i = 0; i < 5; i++) await tick();

    expect(runner.calls.map((c) => c.args.runId)).toEqual(["run_a"]);
    expect(fs.list("twain-pwa/runs/run_a")).toEqual(["evidence"]);
    expect(fs.list("twain-pwa/runs/run_b")).toEqual(["evidence"]);
    expect(fs.list("twain-pwa/runs/run_gone")).toEqual([]);
    expect(fs.list("twain-pwa/runs/run_live")).toEqual(["temp-fastq"]);
  });

  it("offline, an interrupted ENA run waits for the network under its lease and starts once online", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    await interruptInPass1(store, registry, "run_off", ["E1", "E2"].map(enaPair), ["E1"]);

    let online = false;
    let comeOnline!: () => void;
    const { controller, runner } = tabOver(store, registry.tab(), new Set(), {
      online: () => online,
      whenOnline: () => new Promise<void>((r) => (comeOnline = r)),
    });
    expect(await controller.autoResumable()).toEqual(["run_off"]);
    expect(await controller.plan("run_off")).toMatchObject({ requirements: [{ kind: "online" }], auto: true });
    const waiting: Array<string | null> = [];
    const done = controller.resume("run_off", { onProgress: () => {}, onWaiting: (w) => waiting.push(w) });
    for (let i = 0; i < 5; i++) await tick();

    expect(waiting).toEqual(["network"]);
    expect(runner.calls).toEqual([]);
    expect(registry.heldNames()).toEqual(["twain-run:run_off"]);
    expect(await stored(store, "run_off")).toMatchObject({ failedSamples: [] });

    online = true;
    comeOnline();
    for (let i = 0; i < 5; i++) await tick();
    expect(waiting).toEqual(["network", null]);
    expect(runner.calls.map((c) => c.args.runId)).toEqual(["run_off"]);
    await runner.calls[0]!.finish();
    expect((await done).status).toBe("completed");
  });

  it("cancelling while waiting for the network keeps the checkpoint", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    await interruptInPass1(store, registry, "run_wait", ["E1", "E2"].map(enaPair), ["E1"]);
    const { controller } = tabOver(store, registry.tab(), new Set(), {
      online: () => false,
      whenOnline: (signal) => new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(abortError()))),
    });
    const ac = new AbortController();
    const done = controller.resume("run_wait", { onProgress: () => {}, signal: ac.signal });
    await tick();
    ac.abort();
    await expect(done).rejects.toThrow(/cancelled/i);
    expect(await stored(store, "run_wait")).toBeDefined();
    expect(registry.heldNames()).toEqual([]);
  });

  it("pausing while waiting for the network saves it as paused and frees the lease", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    await interruptInPass1(store, registry, "run_hold", ["E1", "E2"].map(enaPair), ["E1"]);
    const { controller, runner } = tabOver(store, registry.tab(), new Set(), {
      online: () => false,
      whenOnline: (signal) => new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(abortError()))),
    });
    const stop = new AbortController();
    const waiting: Array<string | null> = [];
    const done = controller.resume("run_hold", { onProgress: () => {}, stopSignal: stop.signal, onWaiting: (w) => waiting.push(w) });
    await tick();
    expect(registry.heldNames()).toEqual(["twain-run:run_hold"]);
    stop.abort();
    expect(await done).toEqual({ status: "paused" });
    expect(waiting).toEqual(["network", null]);
    expect(runner.calls).toEqual([]);
    expect(await stored(store, "run_hold")).toMatchObject({ status: "paused" });
    expect(registry.heldNames()).toEqual([]);
    expect(await controller.autoResumable()).toEqual([]);
  });

  it("a deleted custom panel or prior blocks the resume and leaves only Discard", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    await interruptInPass1(store, registry, "run_gone", ["E1", "E2"].map(enaPair), ["E1"]);
    const { controller, runner } = tabOver(store, registry.tab(), new Set(), {
      resolveRun: async () => {
        throw new RunInputsMissingError("prior-missing", "Prior 'Lab prior' is no longer in local storage.");
      },
    });
    expect(await controller.autoResumable()).toEqual([]);
    expect(await controller.plan("run_gone")).toMatchObject({ requirements: [{ kind: "blocked", reason: "prior-missing" }], auto: false });
    expect(await controller.resume("run_gone", { onProgress: () => {} })).toMatchObject({
      status: "needs-input",
      unmet: [{ kind: "blocked", reason: "prior-missing" }],
    });
    expect(runner.calls).toEqual([]);
    await controller.discard("run_gone");
    expect(await store.get("run_gone")).toBeUndefined();
  });

  it("a run that needs the user isn't resumed without bindings, and runs with the live inputs it's given", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    await interruptInPass1(store, registry, "run_local", [localPair("S1"), localPair("S2"), localPair("S3")], ["S1"]);
    const { controller, runner } = tabOver(store, registry.tab());
    expect(await controller.autoResumable()).toEqual([]);

    const s2 = localPair("S2");
    const partial = await controller.resume("run_local", { onProgress: () => {} }, { inputs: new Map([["S2", s2]]) });
    expect(partial).toMatchObject({ status: "needs-input", unmet: [{ kind: "local-reselect", samples: ["S3"] }] });
    expect(runner.calls).toEqual([]);

    const s3 = localPair("S3");
    const done = controller.resume("run_local", { onProgress: () => {} }, { inputs: new Map([["S2", s2], ["S3", s3]]) });
    for (let i = 0; i < 5; i++) await tick();
    const args = runner.calls[0]!.args;
    expect(args.pairs[0]!.r1).toMatchObject({ kind: "local", name: "S1_R1.fastq.gz" });
    expect(args.pairs[1]!.r1).toBe(s2.r1);
    expect(args.pairs[2]!.r2).toBe(s3.r2);
    expect(Object.keys(args.resume!.completed)).toEqual(["S1"]);
    await runner.calls[0]!.finish();
    expect((await done).status).toBe("completed");
  });

  it("a reconnected provider meets its requirement", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const gd = (sample: string): MatchedFastqPair => ({
      sample, totalBytes: 2, detectedRole: "sample",
      r1: { kind: "gdrive", fileId: `${sample}a`, name: `${sample}_R1.fastq.gz`, size: 1 },
      r2: { kind: "gdrive", fileId: `${sample}b`, name: `${sample}_R2.fastq.gz`, size: 1 },
    });
    await interruptInPass1(store, registry, "run_gd", [gd("G1"), gd("G2")], ["G1"]);
    const { controller, runner } = tabOver(store, registry.tab());
    expect(await controller.resume("run_gd", { onProgress: () => {} })).toMatchObject({
      status: "needs-input",
      unmet: [{ kind: "reconnect", provider: "gdrive", samples: ["G2"] }],
    });
    const done = controller.resume("run_gd", { onProgress: () => {} }, { reconnected: ["gdrive"] });
    for (let i = 0; i < 5; i++) await tick();
    expect(runner.calls[0]!.args.pairs[1]!.r1).toMatchObject({ kind: "gdrive", fileId: "G2a" });
    await runner.calls[0]!.finish();
    expect((await done).status).toBe("completed");
  });

  it("never dispatches S3 samples until S3 is reconnected, and a mixed run waits for every provider", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const s3 = (sample: string): MatchedFastqPair => {
      const mate = (m: number) => ({
        kind: "s3" as const, name: `${sample}_R${m}.fastq.gz`, size: 1, connectionId: "s3c_lab", endpointHost: "s3.example.org",
        bucket: "lab", key: `runs/${sample}_R${m}.fastq.gz`, region: "us-east-1", addressing: "path" as const,
      });
      return { sample, totalBytes: 2, detectedRole: "sample", r1: mate(1), r2: mate(2) };
    };
    const bs = (sample: string): MatchedFastqPair => {
      const mate = (m: number) => ({
        kind: "basespace" as const, name: `${sample}_R${m}.fastq.gz`, size: 1, fileId: `${sample}${m}`,
        apiBase: "https://api.basespace.illumina.com", projectId: "7",
      });
      return { sample, totalBytes: 2, detectedRole: "sample", r1: mate(1), r2: mate(2) };
    };
    await interruptInPass1(store, registry, "run_mix", [s3("A1"), bs("B1"), s3("A2"), bs("B2")], ["A1", "B1"]);
    const { controller, runner } = tabOver(store, registry.tab());
    expect(await controller.autoResumable()).toEqual([]);
    expect(await controller.plan("run_mix")).toMatchObject({
      requirements: [
        { kind: "reconnect", provider: "s3", samples: ["A2"] },
        { kind: "reconnect", provider: "basespace", samples: ["B2"] },
      ],
    });

    expect(await controller.resume("run_mix", { onProgress: () => {} })).toMatchObject({ status: "needs-input" });
    expect(await controller.resume("run_mix", { onProgress: () => {} }, { reconnected: ["basespace"] })).toMatchObject({
      status: "needs-input",
      unmet: [{ kind: "reconnect", provider: "s3", samples: ["A2"] }],
    });
    expect(runner.calls).toEqual([]);
    expect(await stored(store, "run_mix")).toMatchObject({ status: "active", failedSamples: [] });

    const done = controller.resume("run_mix", { onProgress: () => {} }, { reconnected: ["basespace", "s3"] });
    for (let i = 0; i < 5; i++) await tick();
    const args = runner.calls[0]!.args;
    expect(Object.keys(args.resume!.completed)).toEqual(["A1", "B1"]);
    expect(args.pairs[2]!.r1).toMatchObject({ kind: "s3", connectionId: "s3c_lab", key: "runs/A2_R1.fastq.gz" });
    await runner.calls[0]!.finish();
    expect((await done).status).toBe("completed");
  });
});

describe("local folders staged through a directory handle", () => {
  /** S1 and S2 in a picked folder `run1`, staged as the Local Files tab stages them. */
  async function pickedFolder() {
    const folder = memoryFolder("run1", {
      "S1_R1.fastq.gz": new File([new Uint8Array(3)], "S1_R1.fastq.gz", { lastModified: 11 }),
      "S1_R2.fastq.gz": new File([new Uint8Array(4)], "S1_R2.fastq.gz", { lastModified: 12 }),
      "sub/S2_R1.fastq.gz": new File([new Uint8Array(3)], "S2_R1.fastq.gz", { lastModified: 11 }),
      "sub/S2_R2.fastq.gz": new File([new Uint8Array(4)], "S2_R2.fastq.gz", { lastModified: 12 }),
    });
    const selection = await readDirectory(folder.handle);
    const f = (path: string) => folder.files.get(path)!;
    const pairs: MatchedFastqPair[] = [
      { sample: "S1", r1: f("S1_R1.fastq.gz"), r2: f("S1_R2.fastq.gz"), totalBytes: 7, detectedRole: "sample" },
      { sample: "S2", r1: f("sub/S2_R1.fastq.gz"), r2: f("sub/S2_R2.fastq.gz"), totalBytes: 7, detectedRole: "sample" },
    ];
    return { folder, selection, pairs };
  }

  it("stores the handle and records fingerprints with folder paths, never File objects", async () => {
    const store = createMemoryCheckpointStore();
    const { selection, pairs } = await pickedFolder();
    const { controller } = tabOver(store, memoryLockRegistry().tab());
    void controller.startNewRun(job("run_dir", { pairs, localFolder: selection }), { onProgress: () => {} });
    await tick();

    const cp = await stored(store, "run_dir");
    expect(cp).toMatchObject({
      localSource: "directory-handle",
      pairs: [
        { r1: { kind: "local", name: "S1_R1.fastq.gz", size: 3, lastModified: 11, relativePath: "run1/S1_R1.fastq.gz" } },
        { r2: { kind: "local", name: "S2_R2.fastq.gz", size: 4, lastModified: 12, relativePath: "run1/sub/S2_R2.fastq.gz" } },
      ],
    });
    expect(JSON.parse(JSON.stringify(cp))).toEqual(cp);
    expect(await store.getDirHandle("run_dir")).toBe(selection.handle);
  });

  it("keeps the plain files source when some local pair isn't under the handle", async () => {
    const store = createMemoryCheckpointStore();
    const { selection, pairs } = await pickedFolder();
    const { controller } = tabOver(store, memoryLockRegistry().tab());
    void controller.startNewRun(job("run_mixed", { pairs: [...pairs, localPair("S3")], localFolder: selection }), {
      onProgress: () => {},
    });
    await tick();
    expect(await stored(store, "run_mixed")).toMatchObject({ localSource: "files" });
    expect(await store.getDirHandle("run_mixed")).toBeUndefined();
  });

  it("an interrupted run asks for folder permission, and falls back to re-select when the handle is gone", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const { selection, pairs } = await pickedFolder();
    const locks = registry.tab();
    void tabOver(store, locks).controller.startNewRun(job("run_dir", { pairs, localFolder: selection }), {
      onProgress: () => {},
    });
    await tick();
    locks.kill();

    const { controller } = tabOver(store, registry.tab());
    expect((await controller.plan("run_dir"))?.requirements).toEqual([{ kind: "local-permission", samples: ["S1", "S2"] }]);
    expect(await controller.dirHandle("run_dir")).toBe(selection.handle);
    await store.deleteDirHandle("run_dir");
    expect((await controller.plan("run_dir"))?.requirements).toEqual([{ kind: "local-reselect", samples: ["S1", "S2"] }]);
  });

  it("after a reload, re-granting access binds the remaining samples from the folder and resumes; a denial keeps the checkpoint", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const { folder, selection, pairs } = await pickedFolder();
    const locks = registry.tab();
    const first = tabOver(store, locks);
    void first.controller.startNewRun(job("run_dir", { pairs, localFolder: selection }), { onProgress: () => {} });
    await tick();
    fs.put("twain-pwa/runs/run_dir/evidence/S1.tpe1", new Uint8Array(9));
    await first.runner.calls[0]!.args.checkpoint!.patchCompleted("S1", { demux: demux("S1"), evidenceByteLength: 9 });
    locks.kill();

    const { controller, runner } = tabOver(store, registry.tab());
    const handle = (await controller.dirHandle("run_dir"))!;
    const cp = (await stored(store, "run_dir"))!;
    if (cp.job !== "new-run") throw new Error("fixture");

    folder.onRequest = "denied";
    expect(await rebindFromDirectoryHandle(handle, cp)).toEqual({ status: "denied" });
    expect(await stored(store, "run_dir")).toBeDefined();

    folder.onRequest = "granted";
    const outcome = await rebindFromDirectoryHandle(handle, cp);
    if (outcome.status !== "read") throw new Error(outcome.status);
    expect([...outcome.result.bound.keys()]).toEqual(["S2"]);
    const done = controller.resume("run_dir", { onProgress: () => {} }, { inputs: outcome.result.bound });
    for (let i = 0; i < 5; i++) await tick();
    expect(runner.calls[0]!.args.pairs[1]!.r1).toBe(folder.files.get("sub/S2_R1.fastq.gz"));
    expect(Object.keys(runner.calls[0]!.args.resume!.completed)).toEqual(["S1"]);
    await runner.calls[0]!.finish();
    expect((await done).status).toBe("completed");
    expect(await store.getDirHandle("run_dir")).toBeUndefined();
  });
});

describe("pausing runs", () => {
  it("passes the soft stop to the runner, then saves the checkpoint as paused and frees the lease", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const tab1 = tabOver(store, registry.tab());
    const stop = new AbortController();
    const done = tab1.controller.startNewRun(job("run_pz"), { onProgress: () => {}, stopSignal: stop.signal });
    await tick();
    const call = tab1.runner.calls[0]!;
    expect(call.args.stopSignal).toBe(stop.signal);
    await call.args.checkpoint!.patchCompleted("S1", { demux: demux("S1"), evidenceByteLength: 9 });
    stop.abort();
    call.pause();
    expect(await done).toEqual({ status: "paused" });

    expect(await stored(store, "run_pz")).toMatchObject({ status: "paused", completed: { S1: {} } });
    expect(registry.heldNames()).toEqual([]);
    const tab2 = tabOver(store, registry.tab());
    expect((await tab2.controller.list())[0]).toMatchObject({ runId: "run_pz", state: "paused" });
  });

  it("a paused run stays paused after a reload and resumes with only the remaining samples", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const locks1 = registry.tab();
    const tab1 = tabOver(store, locks1);
    const done = tab1.controller.startNewRun(job("run_rl"), { onProgress: () => {}, stopSignal: AbortSignal.abort() });
    await tick();
    const call = tab1.runner.calls[0]!;
    fs.put("twain-pwa/runs/run_rl/evidence/S1.tpe1", new Uint8Array(9));
    await call.args.checkpoint!.patchCompleted("S1", { demux: demux("S1"), evidenceByteLength: 9 });
    call.pause();
    await done;
    locks1.kill(); // reload

    const tab2 = tabOver(store, registry.tab());
    expect((await tab2.controller.recover()).map((c) => [c.runId, c.state])).toEqual([["run_rl", "paused"]]);
    expect(await tab2.controller.autoResumable()).toEqual([]);
    expect(tab2.runner.calls).toEqual([]);

    // Local files died with the tab: the user re-selects S2 (S1 is done).
    const s2 = localPair("S2");
    const resumed = tab2.controller.resume("run_rl", { onProgress: () => {} }, { inputs: new Map([["S2", s2]]) });
    await tick();
    await tick();
    const args = tab2.runner.calls[0]!.args;
    expect(Object.keys(args.resume!.completed)).toEqual(["S1"]);
    expect(args.pairs.find((p) => p.sample === "S2")!.r1).toBe(s2.r1);
    expect(await stored(store, "run_rl")).toMatchObject({ status: "active" });
    await tab2.runner.calls[0]!.finish();
    expect((await resumed).status).toBe("completed");
  });

  it("a resume that is paused again goes back to paused", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const tab = tabOver(store, registry.tab());
    const first = tab.controller.startNewRun(job("run_again"), { onProgress: () => {} });
    await tick();
    tab.runner.calls[0]!.pause();
    await first;
    const s = new Map([["S1", localPair("S1")], ["S2", localPair("S2")]]);
    const again = tab.controller.resume("run_again", { onProgress: () => {} }, { inputs: s });
    await tick();
    await tick();
    tab.runner.calls[1]!.pause();
    expect(await again).toEqual({ status: "paused" });
    expect(await stored(store, "run_again")).toMatchObject({ status: "paused" });
    expect(registry.heldNames()).toEqual([]);
  });
});

describe("re-selecting local files to resume", () => {
  /** A drag-and-drop run of S1–S4 interrupted after S1 finished (no directory handle). */
  async function interruptedDragAndDrop(store: MemoryCheckpointStore, registry: ReturnType<typeof memoryLockRegistry>) {
    const locks = registry.tab();
    const tab = tabOver(store, locks);
    const pairs = ["S1", "S2", "S3", "S4"].map(localPair);
    void tab.controller.startNewRun(job("run_dd", { pairs }), { onProgress: () => {} });
    await tick();
    fs.put("twain-pwa/runs/run_dd/evidence/S1.tpe1", new Uint8Array(9));
    await tab.runner.calls[0]!.args.checkpoint!.patchCompleted("S1", { demux: demux("S1"), evidenceByteLength: 9 });
    locks.kill();
  }

  /** What the user re-selects: S1's FASTQs deleted, S3_R1 renamed, S4_R2 a different size. */
  const reselected = () => [
    new File([new Uint8Array(3)], "S2_R1.fastq.gz"),
    new File([new Uint8Array(4)], "S2_R2.fastq.gz"),
    new File([new Uint8Array(3)], "S3_R1_renamed.fastq.gz"),
    new File([new Uint8Array(4)], "S3_R2.fastq.gz"),
    new File([new Uint8Array(3)], "S4_R1.fastq.gz"),
    new File([new Uint8Array(40)], "S4_R2.fastq.gz"),
  ];

  it("asks to re-select the 3 remaining samples of an interrupted drag-and-drop run", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    await interruptedDragAndDrop(store, registry);
    const { controller } = tabOver(store, registry.tab());
    expect((await controller.plan("run_dd"))?.requirements).toEqual([{ kind: "local-reselect", samples: ["S2", "S3", "S4"] }]);
  });

  it("won't resume with unbound samples left, and records them as failed when the user resumes without them", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    await interruptedDragAndDrop(store, registry);
    const { controller, runner } = tabOver(store, registry.tab());
    const cp = (await stored(store, "run_dd"))!;
    if (cp.job !== "new-run") throw new Error("fixture");
    const files = reselected();
    const { bound } = rebindLocal(cp, files);
    expect([...bound.keys()]).toEqual(["S2"]);

    const refused = await controller.resume("run_dd", { onProgress: () => {} }, { inputs: bound });
    expect(refused).toMatchObject({ status: "needs-input", unmet: [{ kind: "local-reselect", samples: ["S3", "S4"] }] });
    expect(runner.calls).toHaveLength(0);
    expect((await stored(store, "run_dd")) as unknown).toMatchObject({ failedSamples: [] });

    const done = controller.resume("run_dd", { onProgress: () => {} }, { inputs: bound, skip: ["S3", "S4"] });
    for (let i = 0; i < 5; i++) await tick();
    const args = runner.calls[0]!.args;
    expect(args.pairs.find((p) => p.sample === "S2")!.r1).toBe(files[0]);
    expect(Object.keys(args.resume!.completed)).toEqual(["S1"]);
    const notFound = "FASTQ not found when resuming";
    expect(args.resume!.failedSamples).toEqual([
      { sample: "S3", error: notFound },
      { sample: "S4", error: notFound },
    ]);
    expect(await stored(store, "run_dd")).toMatchObject({ failedSamples: [{ sample: "S3" }, { sample: "S4" }] });
    await runner.calls[0]!.finish();
    expect((await done).status).toBe("completed");
  });

  it("ignores a skip for a sample that's bound or already done", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    await interruptedDragAndDrop(store, registry);
    const { controller, runner } = tabOver(store, registry.tab());
    const cp = (await stored(store, "run_dd"))!;
    if (cp.job !== "new-run") throw new Error("fixture");
    const { bound } = rebindLocal(cp, reselected());
    void controller.resume("run_dd", { onProgress: () => {} }, { inputs: bound, skip: ["S1", "S2", "S3", "S4"] });
    for (let i = 0; i < 5; i++) await tick();
    expect(Object.keys(runner.calls[0]!.args.resume!.completed)).toEqual(["S1"]);
    expect(runner.calls[0]!.args.resume!.failedSamples.map((f) => f.sample)).toEqual(["S3", "S4"]);
  });
});

describe("re-pasting presigned links to resume", () => {
  const signed = (name: string, sig: string) =>
    `https://bucket.s3.amazonaws.com/run1/${name}?X-Amz-Signature=${sig}&X-Amz-Credential=KEY`;

  /** A presigned run of P1–P3, staged in a tab whose link store died with it; P1 finished. */
  async function interruptedPresigned(store: MemoryCheckpointStore, registry: ReturnType<typeof memoryLockRegistry>) {
    const oldLinks = createPresignedLinkStore();
    const link = (name: string) => presignedDescriptor(oldLinks, { url: signed(name, "OLDSIG"), fileName: name, size: 7 });
    const pairs: MatchedFastqPair[] = ["P1", "P2", "P3"].map((sample) => ({
      sample,
      r1: link(`${sample}_R1.fastq.gz`),
      r2: link(`${sample}_R2.fastq.gz`),
      totalBytes: 14,
      detectedRole: "sample",
    }));
    const locks = registry.tab();
    const tab = tabOver(store, locks);
    void tab.controller.startNewRun(job("run_ps", { pairs }), { onProgress: () => {} });
    await tick();
    fs.put("twain-pwa/runs/run_ps/evidence/P1.tpe1", new Uint8Array(9));
    await tab.runner.calls[0]!.args.checkpoint!.patchCompleted("P1", { demux: demux("P1"), evidenceByteLength: 9 });
    locks.kill();
  }

  it("after a reload, resumes only the remaining samples from fresh links and stores no query string", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    await interruptedPresigned(store, registry);
    const { controller, runner } = tabOver(store, registry.tab());
    expect((await controller.plan("run_ps"))?.requirements).toEqual([{ kind: "presigned-repaste", samples: ["P2", "P3"] }]);

    const links = createPresignedLinkStore();
    const cp = (await stored(store, "run_ps"))!;
    if (cp.job !== "new-run") throw new Error("fixture");
    const pasted = ["P1", "P2", "P3"].flatMap((s) => [signed(`${s}_R1.fastq.gz`, "NEWSIG"), signed(`${s}_R2.fastq.gz`, "NEWSIG")]);
    const { bound } = rebindPresigned(cp, pasted, links);
    const done = controller.resume("run_ps", { onProgress: () => {} }, { inputs: bound });
    for (let i = 0; i < 5; i++) await tick();

    const args = runner.calls[0]!.args;
    expect(Object.keys(args.resume!.completed)).toEqual(["P1"]);
    const p2 = args.pairs.find((p) => p.sample === "P2")!;
    expect(links.get((p2.r1 as { linkId: string }).linkId)).toBe(signed("P2_R1.fastq.gz", "NEWSIG"));

    const after = (await stored(store, "run_ps"))!;
    const text = JSON.stringify(after);
    expect(text).not.toContain("?");
    expect(text).not.toContain("SIG");
    expect(text).not.toContain("KEY");
    if (after.job !== "new-run") throw new Error("fixture");
    expect(after.pairs[1]!.r1).toEqual(p2.r1);
    await runner.calls[0]!.finish();
    expect((await done).status).toBe("completed");
  });

  it("resumes without samples that got no link when the user chooses to", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    await interruptedPresigned(store, registry);
    const { controller, runner } = tabOver(store, registry.tab());
    const cp = (await stored(store, "run_ps"))!;
    if (cp.job !== "new-run") throw new Error("fixture");
    const { bound } = rebindPresigned(cp, [signed("P2_R1.fastq.gz", "N"), signed("P2_R2.fastq.gz", "N")], createPresignedLinkStore());
    const refused = await controller.resume("run_ps", { onProgress: () => {} }, { inputs: bound });
    expect(refused).toMatchObject({ status: "needs-input", unmet: [{ kind: "presigned-repaste", samples: ["P3"] }] });
    void controller.resume("run_ps", { onProgress: () => {} }, { inputs: bound, skip: ["P3"] });
    for (let i = 0; i < 5; i++) await tick();
    expect(runner.calls[0]!.args.resume!.failedSamples).toEqual([{ sample: "P3", error: "FASTQ not found when resuming" }]);
  });
});

describe("cancelling runs", () => {
  /** Starts a run with S1 finished (evidence on disk) and cancels it. */
  async function cancelAfterS1(store: MemoryCheckpointStore, registry: ReturnType<typeof memoryLockRegistry>, runId: string) {
    const tab = tabOver(store, registry.tab());
    const done = tab.controller.startNewRun(job(runId), { onProgress: () => {} });
    await tick();
    const call = tab.runner.calls[0]!;
    fs.put(`twain-pwa/runs/${runId}/evidence/S1.tpe1`, new Uint8Array(9));
    await call.args.checkpoint!.patchCompleted("S1", { demux: demux("S1"), evidenceByteLength: 9 });
    call.fail(abortError());
    await expect(done).rejects.toThrow();
    return tab;
  }

  it("a cancel with completed samples keeps them for the user's choice: paused, lease freed, never auto-resumed", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const { controller } = await cancelAfterS1(store, registry, "run_cx");
    expect(await controller.completedCount("run_cx")).toBe(1);
    expect(await stored(store, "run_cx")).toMatchObject({ status: "paused" });
    expect(registry.heldNames()).toEqual([]);
    expect(await controller.autoResumable()).toEqual([]);
    expect(fs.list("twain-pwa/runs/run_cx/evidence")).toEqual(["S1.tpe1"]);
  });

  it("Call completed samples now runs Pass 2 on the finished subset under the same run ID and removes the checkpoint", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const { controller, runner } = await cancelAfterS1(store, registry, "run_call");
    const done = controller.callCompleted("run_call", { onProgress: () => {} });
    await tick();
    await tick();
    const args = runner.calls[1]!.args;
    expect(args.runId).toBe("run_call");
    expect(args.subset).toBe("completed-only");
    expect(Object.keys(args.resume!.completed)).toEqual(["S1"]);
    expect(args.pairs.map((p) => p.sample)).toEqual(["S1", "S2"]);
    expect(registry.heldNames()).toEqual(["twain-run:run_call"]);
    await runner.calls[1]!.finish();
    expect(await done).toEqual({ status: "completed", record: record("run_call") });
    expect(await store.get("run_call")).toBeUndefined();
    expect(registry.heldNames()).toEqual([]);
  });

  it("Call completed samples now works from an interrupted run's card in another tab", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const locks = registry.tab();
    const tab1 = tabOver(store, locks);
    void tab1.controller.startNewRun(job("run_int"), { onProgress: () => {} });
    await tick();
    fs.put("twain-pwa/runs/run_int/evidence/S2.tpe1", new Uint8Array(9));
    await tab1.runner.calls[0]!.args.checkpoint!.patchCompleted("S2", { demux: demux("S2"), evidenceByteLength: 9 });
    locks.kill();

    const tab2 = tabOver(store, registry.tab());
    await tab2.controller.recover();
    const done = tab2.controller.callCompleted("run_int", { onProgress: () => {} });
    await tick();
    await tick();
    expect(tab2.runner.calls[0]!.args).toMatchObject({ runId: "run_int", subset: "completed-only" });
    await tab2.runner.calls[0]!.finish();
    expect((await done).status).toBe("completed");
  });

  it("Call completed samples now refuses a run still executing in another tab", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const tab1 = tabOver(store, registry.tab());
    void tab1.controller.startNewRun(job("run_busy"), { onProgress: () => {} });
    await tick();
    await tab1.runner.calls[0]!.args.checkpoint!.patchCompleted("S1", { demux: demux("S1"), evidenceByteLength: 9 });
    const tab2 = tabOver(store, registry.tab());
    await expect(tab2.controller.callCompleted("run_busy", { onProgress: () => {} })).rejects.toThrow();
    expect(tab2.runner.calls).toEqual([]);
  });

  it("Discard after a cancel leaves no OPFS files, checkpoint or directory handle", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const { controller } = await cancelAfterS1(store, registry, "run_dx");
    await store.putDirHandle("run_dx", memoryFolder("plate", {}).handle);
    await controller.discard("run_dx");
    expect(await store.get("run_dx")).toBeUndefined();
    expect(await store.getDirHandle("run_dx")).toBeUndefined();
    expect(fs.list("twain-pwa/runs")).toEqual([]);
  });

  it("a cancel with no completed samples frees storage straight away", async () => {
    const store = createMemoryCheckpointStore();
    const { controller, runner } = tabOver(store, memoryLockRegistry().tab());
    const done = controller.startNewRun(job("run_zero"), { onProgress: () => {} });
    await tick();
    fs.put("twain-pwa/runs/run_zero/temp-fastq/S1_R1.fastq.gz", new Uint8Array(3));
    runner.calls[0]!.fail(abortError());
    await expect(done).rejects.toThrow();
    expect(await controller.completedCount("run_zero")).toBe(0);
    expect(await store.get("run_zero")).toBeUndefined();
    expect(fs.list("twain-pwa/runs")).toEqual([]);
  });

  it("samples whose evidence is gone drop out before the call; with none left the run is discarded", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const { controller, runner } = await cancelAfterS1(store, registry, "run_gone");
    await opfs.deleteRunEvidence("run_gone");
    expect(await controller.callCompleted("run_gone", { onProgress: () => {} })).toEqual({ status: "discarded" });
    expect(runner.calls).toHaveLength(1);
    expect(await store.get("run_gone")).toBeUndefined();
  });
});

describe("the persisted queue", () => {
  const ena = (acc: string, mate: 1 | 2): EnaRemoteFastq => ({
    kind: "ena",
    name: `${acc}_${mate}.fastq.gz`,
    url: `https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR000/${acc}/${acc}_${mate}.fastq.gz`,
    runAccession: acc,
    mate,
    size: 5,
  });
  const enaPair = (sample: string): MatchedFastqPair => ({ sample, r1: ena(sample, 1), r2: ena(sample, 2), totalBytes: 10, detectedRole: "sample" });
  const enaJob = (runId: string) => job(runId, { pairs: [enaPair("E1"), enaPair("E2")] });

  /** Takes the next startable job and runs it to completion; returns its run ID, or null when none. */
  async function drainOne(tab: ReturnType<typeof tabOver>): Promise<string | null> {
    const next = await tab.controller.next();
    if (!next) return null;
    const outcome = next.run({ onProgress: () => {} });
    await tick();
    await tick();
    await tab.runner.calls.at(-1)?.finish();
    await outcome;
    return next.runId;
  }

  it("submitting writes queued checkpoints in order, and a reloaded tab runs them in that order", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const locks = registry.tab();
    const tab1 = tabOver(store, locks);
    const ids = await tab1.controller.submit([enaJob("run_1"), enaJob("run_2"), enaJob("run_3")]);
    expect(ids).toEqual(["run_1", "run_2", "run_3"]);
    expect((await store.list()).map((e) => e.ok && [e.runId, e.checkpoint.status])).toEqual([
      ["run_1", "queued"],
      ["run_2", "queued"],
      ["run_3", "queued"],
    ]);
    locks.kill(); // reload before anything started

    const tab2 = tabOver(store, registry.tab());
    await tab2.controller.recover();
    expect((await tab2.controller.queue()).map((q) => q.runId)).toEqual(["run_1", "run_2", "run_3"]);
    const order: Array<string | null> = [];
    for (let i = 0; i < 4; i++) order.push(await drainOne(tab2));
    expect(order).toEqual(["run_1", "run_2", "run_3", null]);
    expect(tab2.runner.calls.map((c) => c.args.resume)).toEqual([undefined, undefined, undefined]);
    expect(await store.list()).toEqual([]);
    expect(registry.heldNames()).toEqual([]);
  });

  it("mints run IDs when the submission has none", async () => {
    const store = createMemoryCheckpointStore();
    const tab = tabOver(store, memoryLockRegistry().tab());
    const { runId: _drop, ...noId } = enaJob("x");
    const [id] = await tab.controller.submit([noId]);
    expect(id).toMatch(/^run_\d+_[a-z0-9]+$/);
    expect(await stored(store, id!)).toMatchObject({ status: "queued", runName: "Run x" });
  });

  it("runs a job submitted in this tab with its live local files, not a resume", async () => {
    const store = createMemoryCheckpointStore();
    const tab = tabOver(store, memoryLockRegistry().tab());
    const submitted = job("run_live");
    await tab.controller.submit([submitted]);
    const next = await tab.controller.next();
    expect(next).toMatchObject({ runId: "run_live", kind: "new-run" });
    void next!.run({ onProgress: () => {} });
    await tick();
    const args = tab.runner.calls[0]!.args;
    expect(args.pairs[0]!.r1).toBe(submitted.pairs[0]!.r1);
    expect(args.panel).toBe(panel);
    expect(args.resume).toBeUndefined();
    expect(await stored(store, "run_live")).toMatchObject({ status: "active" });
  });

  it("two tabs sharing locks never both start the same queued checkpoint", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const locksA = registry.tab();
    const a = tabOver(store, locksA);
    const b = tabOver(store, registry.tab());
    await a.controller.submit([enaJob("run_1"), enaJob("run_2")]);

    const [na, nb] = await Promise.all([a.controller.next(), b.controller.next()]);
    const taken = [na, nb].filter(Boolean);
    expect(taken.map((t) => t!.runId)).toEqual(["run_1"]);
    expect(nb).toBeNull();
    void na!.run({ onProgress: () => {} });
    await tick();
    // While A drains, B never takes anything.
    expect(await b.controller.next()).toBeNull();
    expect(b.runner.calls).toEqual([]);

    // A's tab closes mid-run: B drains what's still queued, never the run A had started.
    locksA.kill();
    expect(await drainOne(b)).toBe("run_2");
    expect(await b.controller.next()).toBeNull();
    expect(b.runner.calls.map((c) => c.args.runId)).toEqual(["run_2"]);
    expect((await b.controller.list()).map((c) => [c.runId, c.state])).toEqual([["run_1", "interrupted"]]);
  });

  it("after a reload a queued local job waits for the local resume requirement, and the jobs behind it continue", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const locks = registry.tab();
    await tabOver(store, locks).controller.submit([job("run_local"), enaJob("run_ena")]);
    locks.kill();

    const tab = tabOver(store, registry.tab());
    await tab.controller.recover();
    expect(await drainOne(tab)).toBe("run_ena");
    expect(await tab.controller.next()).toBeNull();
    expect(await tab.controller.queue()).toEqual([
      expect.objectContaining({ runId: "run_local", needsInput: true }),
    ]);
    expect(await tab.controller.plan("run_local")).toMatchObject({
      requirements: [{ kind: "local-reselect", samples: ["S1", "S2"] }],
    });

    // Re-selecting the files on its card lets it start, still from the queue.
    const reselected = job("run_local").pairs;
    const inputs = new Map(reselected.map((p) => [p.sample, { r1: p.r1, r2: p.r2 }]));
    await tab.controller.requestResume("run_local", { inputs });
    expect(await tab.controller.queue()).toEqual([expect.objectContaining({ runId: "run_local", needsInput: false })]);
    const next = await tab.controller.next();
    expect(next).toMatchObject({ runId: "run_local" });
    void next!.run({ onProgress: () => {} });
    await tick();
    await tick();
    expect(tab.runner.calls[1]!.args.pairs[0]!.r1).toBe(reselected[0]!.r1);
    expect(tab.runner.calls[1]!.args.resume).toBeUndefined();
  });

  it("removing or clearing queued runs deletes their checkpoints", async () => {
    const store = createMemoryCheckpointStore();
    const tab = tabOver(store, memoryLockRegistry().tab());
    await tab.controller.submit([enaJob("run_1"), enaJob("run_2"), enaJob("run_3")]);
    await tab.controller.removeQueued("run_2");
    expect((await store.list()).map((e) => e.runId)).toEqual(["run_1", "run_3"]);
    await tab.controller.clearQueue();
    expect(await store.list()).toEqual([]);
    expect(await tab.controller.next()).toBeNull();
  });

  it("a queued re-call survives a reload and runs; one whose target run was deleted is dropped", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const locks = registry.tab();
    const tab1 = tabOver(store, locks);
    const kept = await tab1.controller.submitRecall({ targetRunId: "run_old", runName: "Old run", priorId: "prior_1", options: DEFAULT_RUN_OPTIONS });
    const gone = await tab1.controller.submitRecall({ targetRunId: "run_gone", runName: "Gone run", priorId: null, options: DEFAULT_RUN_OPTIONS });
    locks.kill();

    const recalled: string[] = [];
    const tab2 = tabOver(store, registry.tab(), new Set(), {
      runRecall: async (cp) => {
        if (cp.targetRunId === "run_gone") throw new RunInputsMissingError("target-run-missing", "gone");
        recalled.push(`${cp.targetRunId}:${cp.priorId}`);
        return record(cp.targetRunId);
      },
    });
    await tab2.controller.recover();
    expect((await tab2.controller.queue()).map((q) => [q.runId, q.checkpoint.job])).toEqual([
      [kept, "recall"],
      [gone, "recall"],
    ]);
    const first = await tab2.controller.next();
    expect(first).toMatchObject({ runId: kept, kind: "recall", runName: "Old run" });
    expect(await first!.run({ onProgress: () => {} })).toEqual({ status: "completed", record: record("run_old") });
    const second = await tab2.controller.next();
    expect(await second!.run({ onProgress: () => {} })).toEqual({ status: "skipped", reason: "target-run-missing" });
    expect(recalled).toEqual(["run_old:prior_1"]);
    expect(await store.list()).toEqual([]);
  });

  it("interrupted runs are handled before queued ones after a reload", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const locks = registry.tab();
    const tab1 = tabOver(store, locks);
    await tab1.controller.submit([enaJob("run_first"), enaJob("run_queued")]);
    const started = await tab1.controller.next();
    void started!.run({ onProgress: () => {} });
    await tick();
    locks.kill();

    const tab2 = tabOver(store, registry.tab());
    await tab2.controller.recover();
    expect(await tab2.controller.queueAutoResumes()).toEqual(["run_first"]);
    expect((await tab2.controller.queue()).map((q) => [q.runId, q.request ?? null])).toEqual([
      ["run_first", "resume"],
      ["run_queued", null],
    ]);
    expect([await drainOne(tab2), await drainOne(tab2), await drainOne(tab2)]).toEqual(["run_first", "run_queued", null]);
    expect(tab2.runner.calls.map((c) => c.args.runId)).toEqual(["run_first", "run_queued"]);
    expect(await store.list()).toEqual([]);
  });

  it("a card's Resume runs in this tab ahead of the queued runs, and stays paused until it starts", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const tab = tabOver(store, registry.tab());
    await tab.controller.submit([job("run_p"), enaJob("run_q"), enaJob("run_r")]);
    const first = await tab.controller.next();
    const stopped = first!.run({ onProgress: () => {} });
    await tick();
    tab.runner.calls[0]!.pause();
    expect(await stopped).toEqual({ status: "paused" });

    const reselected = new Map(job("run_p").pairs.map((p) => [p.sample, { r1: p.r1, r2: p.r2 }]));
    await tab.controller.requestResume("run_p", { inputs: reselected });
    // Nothing is persisted as queued: the bindings live in this tab only.
    expect(await stored(store, "run_p")).toMatchObject({ status: "paused" });
    expect((await tab.controller.queue()).map((q) => [q.runId, q.kind])).toEqual([
      ["run_p", "resume"],
      ["run_q", "new-run"],
      ["run_r", "new-run"],
    ]);
    const next = await tab.controller.next();
    expect(next).toMatchObject({ runId: "run_p", kind: "resume" });
    void next!.run({ onProgress: () => {} });
    await tick();
    await tick();
    expect(tab.runner.calls[1]!.args.pairs[0]!.r1).toBe(reselected.get("S1")!.r1);
    expect(await stored(store, "run_p")).toMatchObject({ status: "active" });
  });

  it("another tab that owns the queue never takes a run this tab's card resumed", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const owner = tabOver(store, registry.tab());
    const here = tabOver(store, registry.tab());
    await owner.controller.submit([enaJob("run_q")]);
    expect(await owner.controller.next()).toMatchObject({ runId: "run_q" });

    // A paused local run: this tab re-selects its files and resumes it.
    void here.controller.startNewRun(job("run_p"), { onProgress: () => {} });
    await tick();
    here.runner.calls[0]!.pause();
    await tick();
    const files = new Map(job("run_p").pairs.map((p) => [p.sample, { r1: p.r1, r2: p.r2 }]));
    await here.controller.requestResume("run_p", { inputs: files });
    expect((await owner.controller.queue()).map((q) => q.runId)).toEqual(["run_q"]);
    // This tab runs it although the other tab owns the queue.
    expect(await here.controller.next()).toMatchObject({ runId: "run_p", kind: "resume" });
  });

  it("a user Pause holds this tab's queue until the user acts again; a reload drains it", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const locks = registry.tab();
    const tab = tabOver(store, locks);
    await tab.controller.submit([enaJob("run_1"), enaJob("run_2"), enaJob("run_3")]);
    const first = await tab.controller.next();
    const stopped = first!.run({ onProgress: () => {}, stopSignal: new AbortController().signal });
    await tick();
    tab.runner.calls[0]!.pause();
    await stopped;

    expect(tab.controller.queueHeld()).toBe(true);
    expect(await tab.controller.next()).toBeNull();
    expect((await tab.controller.queue()).map((q) => q.runId)).toEqual(["run_2", "run_3"]);
    expect(tab.runner.calls).toHaveLength(1);

    tab.controller.releaseQueue();
    expect(tab.controller.queueHeld()).toBe(false);
    expect(await drainOne(tab)).toBe("run_2");

    // Submitting new runs is a run action too.
    const again = await tab.controller.next();
    const pausedAgain = again!.run({ onProgress: () => {} });
    await tick();
    tab.runner.calls.at(-1)!.pause();
    await pausedAgain;
    expect(await tab.controller.next()).toBeNull();
    await tab.controller.submit([enaJob("run_4")]);
    expect(tab.controller.queueHeld()).toBe(false);

    // The hold is memory only: after a reload the queued runs drain.
    tab.controller.holdQueue();
    locks.kill();
    const reloaded = tabOver(store, registry.tab());
    await reloaded.controller.recover();
    expect(await drainOne(reloaded)).toBe("run_4");
  });

  it("a Pause in tab A frees the queue: tab B submits a run and drains it", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const a = tabOver(store, registry.tab());
    const b = tabOver(store, registry.tab());
    await a.controller.submit([job("run_a")]);
    const first = await a.controller.next();
    expect(registry.heldNames()).toContain("twain-queue-owner");
    const stopped = first!.run({ onProgress: () => {}, stopSignal: new AbortController().signal });
    await tick();
    a.runner.calls[0]!.pause();
    await stopped;
    // The app asks for the next job after every run; a held queue answers null and lets go of the lock.
    expect(await a.controller.next()).toBeNull();
    await tick();
    expect(registry.heldNames()).not.toContain("twain-queue-owner");

    await b.controller.submit([job("run_b")]);
    expect(await drainOne(b)).toBe("run_b");
    expect(b.runner.calls.map((c) => c.args.runId)).toEqual(["run_b"]);
  });

  it("after a reload, names the interrupted run that needs the user first, else the first queued one", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    // A queued local run (its files die with the tab), a paused one and an interrupted one.
    const queuedTab = registry.tab();
    await tabOver(store, queuedTab).controller.submit([job("run_queued")]);
    queuedTab.kill();
    const pausedTab = tabOver(store, registry.tab());
    const paused = pausedTab.controller.startNewRun(job("run_paused"), { onProgress: () => {} });
    await tick();
    pausedTab.runner.calls[0]!.pause();
    await paused;
    const crashedTab = registry.tab();
    void tabOver(store, crashedTab).controller.startNewRun(job("run_crashed"), { onProgress: () => {} });
    await tick();
    crashedTab.kill();

    const tab = tabOver(store, registry.tab());
    await tab.controller.recover();
    expect(await tab.controller.firstNeedingInput()).toBe("run_crashed");
    await tab.controller.discard("run_crashed");
    // A paused run waits for the user by choice; the queued local run needs its files again.
    expect(await tab.controller.firstNeedingInput()).toBe("run_queued");
    await tab.controller.discard("run_queued");
    expect(await tab.controller.firstNeedingInput()).toBeNull();
  });

  it("Call completed samples now goes ahead of queued jobs", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const tab = tabOver(store, registry.tab());
    await tab.controller.submit([job("run_c"), enaJob("run_next")]);
    const first = await tab.controller.next();
    const cancelled = first!.run({ onProgress: () => {} });
    await tick();
    fs.put("twain-pwa/runs/run_c/evidence/S1.tpe1", new Uint8Array(9));
    await tab.runner.calls[0]!.args.checkpoint!.patchCompleted("S1", { demux: demux("S1"), evidenceByteLength: 9 });
    tab.runner.calls[0]!.fail(abortError());
    await expect(cancelled).rejects.toThrow();

    tab.controller.requestCallCompleted("run_c");
    const next = await tab.controller.next();
    expect(next).toMatchObject({ runId: "run_c", kind: "call-completed" });
    void next!.run({ onProgress: () => {} });
    await tick();
    await tick();
    expect(tab.runner.calls[1]!.args).toMatchObject({ runId: "run_c", subset: "completed-only" });
  });
});

describe("the persisted queue, when a job fails before it starts", () => {
  it("shows it as failed (paused, with the error) instead of picking it again", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const locks = registry.tab();
    const enaPair = (s: string): MatchedFastqPair => ({
      sample: s,
      r1: { kind: "ena", name: `${s}_1.fastq.gz`, url: `https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR000/${s}/${s}_1.fastq.gz`, runAccession: s, mate: 1, size: 5 },
      r2: { kind: "ena", name: `${s}_2.fastq.gz`, url: `https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR000/${s}/${s}_2.fastq.gz`, runAccession: s, mate: 2, size: 5 },
      totalBytes: 10,
      detectedRole: "sample",
    });
    await tabOver(store, locks).controller.submit([job("run_bad", { pairs: [enaPair("E1"), enaPair("E2")] })]);
    locks.kill();
    let calls = 0;
    const tab = tabOver(store, registry.tab(), new Set(), {
      resolveRun: async () => {
        if (calls++ > 0) throw new Error("panel catalog unavailable");
        return { panel, prior: null };
      },
    });
    const next = await tab.controller.next();
    await expect(next!.run({ onProgress: () => {} })).rejects.toThrow(/catalog/);
    expect(await tab.controller.next()).toBeNull();
    expect((await tab.controller.list()).map((c) => c.state)).toEqual(["paused"]);
    expect(await stored(store, "run_bad")).toMatchObject({ lastError: "panel catalog unavailable" });
  });

  it("fires onStart after marking a queued job active, so queue() drops it immediately", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const tab = tabOver(store, registry.tab());
    await tab.controller.submit([job("run_active_q")]);
    expect((await tab.controller.queue()).map((e) => e.runId)).toEqual(["run_active_q"]);

    const next = await tab.controller.next();
    let queueCheck: Promise<string[]> | null = null;
    let done!: ReturnType<NonNullable<typeof next>["run"]>;
    const started = new Promise<void>((resolve) => {
      done = next!.run({
        onProgress: () => {},
        onStart: () => {
          queueCheck = tab.controller.queue().then((entries) => entries.map((e) => e.runId));
          resolve();
        },
      });
    });
    await started;
    expect(await queueCheck!).toEqual([]);
    await tab.runner.calls[0]!.finish();
    await done;
  });
});
