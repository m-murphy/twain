/**
 * Run controller lifecycle with a fake runner, the in-memory checkpoint store, in-memory Web Locks
 * shared between simulated tabs, and the real OPFS helpers over an in-memory OPFS.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecuteNewRunArgs } from "../src/engine/runner";
import { abortError } from "../src/lib/abort";
import { createRunController, type NewRunJob, type RunControllerDeps } from "../src/lib/runController";
import { checkpointProgress, type RunCheckpoint } from "../src/lib/runCheckpoint";
import { createRunLeases } from "../src/lib/runLease";
import type { MergedPanelPayload } from "../src/panels/catalog";
import { createMemoryCheckpointStore, type MemoryCheckpointStore } from "../src/storage/checkpointStore";
import * as opfs from "../src/storage/opfs";
import { DEFAULT_RUN_OPTIONS, type DemuxSummary, type MatchedFastqPair, type RunRecord } from "../src/types";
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

/** A runner the test drives by hand: it records args and waits for `finish`/`fail`. */
function fakeRunner() {
  const calls: Array<{ args: ExecuteNewRunArgs; finish(): Promise<void>; fail(err: Error): void }> = [];
  const run = (args: ExecuteNewRunArgs) =>
    new Promise<RunRecord>((resolve, reject) => {
      calls.push({
        args,
        finish: async () => {
          // What the real runner does at the end: save, then remove the checkpoint.
          saved.add(args.runId);
          await args.checkpoint!.remove();
          resolve(record(args.runId));
        },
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

function tabOver(store: MemoryCheckpointStore, locks: ReturnType<ReturnType<typeof memoryLockRegistry>["tab"]> | undefined, saved = new Set<string>()) {
  const runner = fakeRunner();
  const deps: RunControllerDeps = {
    store,
    leases: createRunLeases({ locks, heartbeat: (id) => store.touch(id) }),
    runNewRun: runner.run,
    files: opfs,
    savedRunIds: async () => new Set([...saved, ...runner.saved]),
  };
  return { controller: createRunController(deps), runner };
}

async function stored(store: MemoryCheckpointStore, runId: string): Promise<RunCheckpoint | undefined> {
  const e = await store.get(runId);
  return e?.ok ? e.checkpoint : undefined;
}

describe("run controller", () => {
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
    expect(await done).toEqual(record("run_a"));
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

  it("a run that fails keeps its checkpoint so it can be recovered", async () => {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const { controller, runner } = tabOver(store, registry.tab());
    const done = controller.startNewRun(job("run_e"), { onProgress: () => {} });
    await tick();
    runner.calls[0]!.fail(new Error("worker crashed"));
    await expect(done).rejects.toThrow(/worker crashed/);
    expect((await controller.list())[0]).toMatchObject({ runId: "run_e", state: "interrupted" });
    expect(registry.heldNames()).toEqual([]);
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
