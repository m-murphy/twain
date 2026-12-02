import { BatchEtaTracker } from "../lib/eta";
import { detectRoleFromName } from "../lib/fastqMatch";
import { parseDemuxSummary } from "../lib/demuxSummary";
import { computeRunQc } from "../lib/qc";
import type { MergedPanelPayload } from "../panels/catalog";
import { saveRun } from "../storage/db";
import {
  deleteRunEvidence,
  ensureRunOutputsDir,
  readRunOutputText,
  requestPersistentStorage,
} from "../storage/opfs";
import type {
  ActiveRunProgress,
  CallSummary,
  ContamSummary,
  DemuxSummary,
  FastqMeta,
  MatchedFastqPair,
  PriorDbRecord,
  RunOptions,
  RunOutputIndex,
  RunRecord,
  SampleMeta,
} from "../types";
import type { PwaWorkerPayload } from "./worker";

const WORKER_RECYCLE_BYTES = 160 * 1024 * 1024; // recycle worker if WASM memory > 160 MB

interface WorkerReply {
  id: number;
  ok?: boolean;
  progress?: boolean;
  bytesRead?: number;
  error?: string;
  wasmMemoryBytes?: number;
  ms?: number;
  [key: string]: unknown;
}

class ManagedWorker {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<
    number,
    {
      resolve: (r: WorkerReply) => void;
      reject: (e: Error) => void;
      onProgress?: (bytesRead: number) => void;
    }
  >();

  constructor() {
    this.worker = this.spawn();
  }

  private spawn(): Worker {
    const w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (ev: MessageEvent<WorkerReply>) => {
      const p = this.pending.get(ev.data.id);
      if (!p) return;
      if (ev.data.progress) {
        p.onProgress?.(Number(ev.data.bytesRead ?? 0));
        return;
      }
      this.pending.delete(ev.data.id);
      if (ev.data.ok) p.resolve(ev.data);
      else p.reject(new Error(ev.data.error ?? "Worker failed"));
    };
    w.onerror = (err) => {
      for (const p of this.pending.values()) {
        p.reject(new Error(err.message || "Worker runtime error"));
      }
      this.pending.clear();
    };
    return w;
  }

  send(req: PwaWorkerPayload, onProgress?: (bytesRead: number) => void): Promise<WorkerReply> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject, onProgress });
      this.worker.postMessage({ id, ...req });
    });
  }

  recycle(): void {
    this.worker.terminate();
    this.pending.clear();
    this.worker = this.spawn();
  }

  terminate(): void {
    this.worker.terminate();
    this.pending.clear();
  }
}

class Pool {
  readonly workers: ManagedWorker[];
  peakWasmBytes = 0;

  constructor(count: number) {
    this.workers = Array.from({ length: Math.max(1, count) }, () => new ManagedWorker());
  }

  async runOn(
    index: number,
    req: PwaWorkerPayload,
    allowRecycle = false,
    onProgress?: (bytesRead: number) => void
  ): Promise<WorkerReply> {
    const mw = this.workers[index % this.workers.length]!;
    const reply = await mw.send(req, onProgress);
    const mem = Number(reply.wasmMemoryBytes ?? 0);
    if (mem > this.peakWasmBytes) this.peakWasmBytes = mem;
    if (allowRecycle && mem > WORKER_RECYCLE_BYTES) {
      mw.recycle();
    }
    return reply;
  }

  async mapParallel<T, R>(
    items: readonly T[],
    signal: AbortSignal | undefined,
    fn: (item: T, itemIdx: number, workerIdx: number) => Promise<R>
  ): Promise<R[]> {
    let cursor = 0;
    const out = new Array<R>(items.length);
    const active = Math.min(this.workers.length, items.length);
    await Promise.all(
      Array.from({ length: active }, async (_, wi) => {
        while (cursor < items.length) {
          if (signal?.aborted) throw new DOMException("Run cancelled", "AbortError");
          const idx = cursor++;
          out[idx] = await fn(items[idx]!, idx, wi);
        }
      })
    );
    return out;
  }

  terminate(): void {
    for (const w of this.workers) w.terminate();
  }
}

/** Returns true when a completed run has either a saved `db_bundle.tsv` or cached Pass-1 evidence. */
export function canRunBeUsedAsPrior(run: RunRecord): boolean {
  if (run.status !== "completed" || run.sampleNames.length === 0) return false;
  return (
    run.outputs.some((o) => o.fileName === "db_bundle.tsv") ||
    run.hasEvidenceCache
  );
}

/** Excludes negative & positive controls when building an allele prior bundle from a run. */
function clinicalSamplesForBundle(
  sampleNames: string[],
  sampleMeta: Record<string, SampleMeta>,
  negativePatterns: string[]
): string[] {
  const nonControls = sampleNames.filter((s) => {
    const role = sampleMeta[s]?.role ?? detectRoleFromName(s, negativePatterns).role;
    return role === "sample";
  });
  return nonControls.length > 0 ? nonControls : sampleNames;
}

/**
 * Compiles one or more completed local runs into a canonical `db.tsv` allele prior snapshot
 * using `twain`'s exact Level-1 `EvidenceBundleBuilder` + `compile_snapshot_from_bundles` in WASM.
 *
 * Uses each run's saved `db_bundle.tsv` when present (instant), or builds it on-the-fly from
 * cached OPFS Pass-1 `.tpe1` blobs for older runs created before bundle persistence was added.
 */
export async function compilePriorFromRuns(runs: RunRecord[]): Promise<string> {
  if (runs.length === 0) {
    throw new Error("Select at least one completed run to build a prior.");
  }
  const pool = new Pool(1);
  try {
    const bundleTsvs: string[] = [];
    for (const run of runs) {
      const existingBundle = run.outputs.find((o) => o.fileName === "db_bundle.tsv");
      if (existingBundle) {
        bundleTsvs.push(await readRunOutputText(run.id, existingBundle.opfsKey));
        continue;
      }
      if (!run.hasEvidenceCache) {
        throw new Error(
          `Run '${run.name}' has no saved evidence bundle and its Pass-1 cache was pruned.`
        );
      }
      const samples = clinicalSamplesForBundle(
        run.sampleNames,
        run.sampleMeta,
        run.options.negativePatterns
      );
      const reply = await pool.runOn(0, {
        type: "build_bundle",
        runId: run.id,
        runName: run.name,
        panelLabel: run.panel.label,
        samples,
      });
      bundleTsvs.push(String(reply.bundleTsv));
    }

    const compiled = await pool.runOn(0, {
      type: "compile_prior",
      bundleTsvs,
    });
    return String(compiled.dbTsv);
  } finally {
    pool.terminate();
  }
}

/** Demux options for the WASM (§C9). The WASM rejects unknown keys, so send only `chemistry`. */
export function buildDemuxOptionsJson(opts: RunOptions): string {
  return JSON.stringify({ chemistry: opts.chemistry ?? "auto" });
}

/**
 * Fast pre-flight probe on dropped R1 FASTQ files using `twain-wasm`'s exact Rust detector.
 * Reads only the first record when an Illumina/AVITI/MGI header is present (or up to 500 reads
 * for stripped SRA headers) to report per-file platform, chemistry, and canonical `sequencing_run`.
 */
export async function probeFastqPairs(
  pairs: readonly MatchedFastqPair[],
  workerCount = 4
): Promise<Record<string, FastqMeta>> {
  if (pairs.length === 0) return {};
  const pool = new Pool(Math.min(Math.max(1, workerCount), pairs.length, 4));
  try {
    const results = await pool.mapParallel(pairs, undefined, async (pair, _idx, wi) => {
      const reply = await pool.runOn(wi, {
        type: "probe_fastq",
        sample: pair.sample,
        r1: pair.r1,
      });
      return [pair.sample, JSON.parse(String(reply.metaJson)) as FastqMeta] as const;
    });
    return Object.fromEntries(results);
  } finally {
    pool.terminate();
  }
}

function buildCallOptionsJson(opts: RunOptions): string {
  return JSON.stringify({
    log10p: opts.log10p,
    db_weight: opts.dbWeight,
    kappa: opts.kappa,
    min_reads: opts.minReads,
    min_share: opts.minShare,
    min_parent: opts.minParent,
  });
}

function buildContamOptionsJson(opts: RunOptions): string {
  return JSON.stringify({
    negative_patterns: opts.negativePatterns,
    plate_match: opts.plateMatch,
  });
}

function canonicalDensities(meta: Record<string, SampleMeta>): string | null {
  const rows = Object.values(meta)
    .filter((m) => typeof m.density === "number" && Number.isFinite(m.density) && m.density > 0)
    .sort((a, b) => a.sample.localeCompare(b.sample))
    .map((m) => `${m.sample}\t${m.density}`);
  return rows.length > 0 ? rows.join("\n") + "\n" : null;
}

export interface ExecuteNewRunArgs {
  runName: string;
  pairs: MatchedFastqPair[];
  panel: MergedPanelPayload;
  prior: PriorDbRecord | null;
  sampleMeta: Record<string, SampleMeta>;
  options: RunOptions;
  signal?: AbortSignal;
  onProgress: (p: ActiveRunProgress) => void;
}

export async function executeNewRun(args: ExecuteNewRunArgs): Promise<RunRecord> {
  const { runName, pairs, panel, prior, sampleMeta, options, signal, onProgress } = args;
  const runId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const startedAt = Date.now();
  const tStart = performance.now();
  await requestPersistentStorage();

  const workerCount = Math.min(Math.max(1, options.workers), Math.max(1, pairs.length));
  const pool = new Pool(workerCount);
  const onAbort = () => pool.terminate();
  signal?.addEventListener("abort", onAbort, { once: true });

  const totalDemuxBytes = Math.max(1, pairs.reduce((acc, p) => acc + p.totalBytes, 0));
  const eta = new BatchEtaTracker({
    totalDemuxBytes,
    sampleCount: pairs.length,
    workerCount,
    hasPriorDb: Boolean(prior),
    runContam: options.contamination,
    runAnnotate: options.annotate,
  });

  const priorLabel = prior ? prior.name : "No prior";
  const emit = (
    phase: ActiveRunProgress["phase"],
    completed: number,
    total: number,
    percent: number,
    message: string,
    etaSeconds: number | null = null,
    demuxRateMBps: number | null = null
  ) => {
    onProgress({
      runId,
      runName,
      panelLabel: panel.selection.label,
      priorLabel,
      phase,
      completed,
      total,
      percent: Math.max(0, Math.min(100, Math.round(percent))),
      message,
      startedAt,
      etaSeconds,
      demuxRateMBps,
      activeWorkers: workerCount,
      peakWasmBytes: pool.peakWasmBytes,
    });
  };

  try {
    const demuxOptsJson = buildDemuxOptionsJson(options);
    const callOptsJson = buildCallOptionsJson(options);
    const contamOptsJson = buildContamOptionsJson(options);

    // 1. Demux + Pass 1 (LPT largest-first scheduling to avoid straggler tails, while
    // keeping canonical `pairs` sample order for downstream calibrate/call/outputs).
    const tDemux0 = performance.now();
    let demuxDone = 0;
    let completedBytes = 0;
    let evidenceBytesSoFar = 0;
    const inFlightBytes = new Float64Array(workerCount);
    const sumInFlight = () => {
      let s = 0;
      for (let i = 0; i < inFlightBytes.length; i++) s += inFlightBytes[i]!;
      return s;
    };

    const indexedScheduled = pairs
      .map((pair, origIdx) => ({ pair, origIdx }))
      .sort((a, b) => b.pair.totalBytes - a.pair.totalBytes);

    emit("demux", 0, pairs.length, 1, `Starting ${pairs.length} samples across ${workerCount} workers…`, null);

    const demuxByOrigIdx = new Array<DemuxSummary>(pairs.length);
    await pool.mapParallel(indexedScheduled, signal, async ({ pair, origIdx }, _idx, wi) => {
      const reply = await pool.runOn(
        wi,
        {
          type: "demux",
          runId,
          sample: pair.sample,
          r1: pair.r1,
          r2: pair.r2,
          ampliconInfo: panel.ampliconInfo,
          referenceFasta: panel.referenceFasta,
          optionsJson: demuxOptsJson,
        },
        true, // recycle worker if WASM linear memory exceeded 160 MB
        (bytesRead) => {
          inFlightBytes[wi] = Math.min(pair.totalBytes, bytesRead);
          const snap = eta.updateDemux({
            bytesReadTotal: completedBytes + sumInFlight(),
            samplesDone: demuxDone,
            evidenceBytesSoFar,
          });
          emit(
            "demux",
            demuxDone,
            pairs.length,
            snap.percent,
            `Streaming & merging (${demuxDone} / ${pairs.length} done · ${workerCount} workers)`,
            snap.etaSeconds,
            snap.demuxRateMBps
          );
        }
      );
      const parsed = parseDemuxSummary(pair.sample, String(reply.summaryJson));
      inFlightBytes[wi] = 0;
      completedBytes += pair.totalBytes;
      evidenceBytesSoFar += parsed.evidence_bytes;
      demuxDone += 1;
      const snap = eta.updateDemux({
        bytesReadTotal: completedBytes + sumInFlight(),
        samplesDone: demuxDone,
        evidenceBytesSoFar,
      });
      emit(
        "demux",
        demuxDone,
        pairs.length,
        snap.percent,
        `Streaming & merging (${demuxDone} / ${pairs.length} done · ${workerCount} workers)`,
        snap.etaSeconds,
        snap.demuxRateMBps
      );
      demuxByOrigIdx[origIdx] = parsed;
    });
    const demuxSummaries = demuxByOrigIdx;
    const tDemux = performance.now() - tDemux0;

    if (signal?.aborted) throw new DOMException("Run cancelled", "AbortError");

    const sampleNames = pairs.map((p) => p.sample);
    const evidenceBytes = demuxSummaries.reduce((acc, s) => acc + s.evidence_bytes, 0);
    eta.finishDemux(evidenceBytes);

    // 2. Calibrate-run (two-pass streaming from OPFS)
    const calSnap = eta.updatePass2({ phase: "calibrate" });
    emit(
      "calibrate",
      0,
      1,
      calSnap.percent,
      "Calibrating run error model from OPFS evidence…",
      calSnap.etaSeconds
    );
    const tCal0 = performance.now();
    const calReply = await pool.runOn(0, {
      type: "calibrate",
      runId,
      runName,
      samples: sampleNames,
      minParent: options.minParent,
    });
    const calibrationTsv = String(calReply.calibrationTsv);
    const tCal = performance.now() - tCal0;

    // 2b. Build compact, sample-ID-free Level-1 evidence bundle (`db_bundle.tsv`) so this run
    // can be used as an allele prior for future runs even if Pass-1 `.tpe1` cache is later pruned.
    const clinicalSamples = clinicalSamplesForBundle(
      sampleNames,
      sampleMeta,
      options.negativePatterns
    );
    const bundleReply = await pool.runOn(0, {
      type: "build_bundle",
      runId,
      runName,
      panelLabel: panel.selection.label,
      samples: clinicalSamples,
    });
    const dbBundleTsv = String(bundleReply.bundleTsv);

    // 3..6 shared Pass-2 + Contam + Annotate + Persist
    const pass2 = await runPass2Stages({
      pool,
      eta,
      runId,
      runName,
      sampleNames,
      calibrationTsv,
      calibrationPinned: false,
      panel,
      prior,
      sampleMeta,
      options,
      demuxOptsJson,
      callOptsJson,
      contamOptsJson,
      signal,
      emit,
    });

    pass2.outputFiles.push({ fileName: "db_bundle.tsv", text: dbBundleTsv });

    const outputs = await persistRunOutputs(pool, runId, pass2.outputFiles, signal, (done, total, remS) => {
      const pct = Math.min(99, 95 + Math.round((done / Math.max(1, total)) * 4));
      emit("saving", done, total, pct, `Saving compressed outputs (${done} / ${total})…`, remS);
    });
    if (!options.keepEvidence) {
      await deleteRunEvidence(runId);
    }

    emit("saving", pass2.outputFiles.length, pass2.outputFiles.length, 99, "Computing QA/QC summary…", 1);
    const qc = computeRunQc({
      demuxSummaries,
      callSummaries: pass2.callSummaries,
      contamSummary: pass2.contamSummary,
      contamEnabled: options.contamination,
      callsTsv: pass2.finalCallsTsv,
      locusToPool: panel.locusToPool,
      sampleMeta,
      negativePatterns: options.negativePatterns,
    });

    const record: RunRecord = {
      id: runId,
      name: runName,
      createdAt: startedAt,
      updatedAt: Date.now(),
      status: "completed",
      panel: panel.selection,
      prior: prior
        ? {
            id: prior.id,
            name: prior.name,
            contentHash: prior.contentHash,
            rowCount: prior.rowCount,
          }
        : null,
      options,
      sampleNames,
      sampleMeta,
      hasEvidenceCache: options.keepEvidence,
      evidenceBytes: options.keepEvidence ? evidenceBytes : 0,
      demuxSummaries,
      callSummaries: pass2.callSummaries,
      contamSummary: pass2.contamSummary,
      qc,
      outputs,
      timingsMs: {
        demux: Math.round(tDemux),
        calibrate: Math.round(tCal),
        call: Math.round(pass2.tCall),
        contam: Math.round(pass2.tContam),
        annotate: Math.round(pass2.tAnnot),
        total: Math.round(performance.now() - tStart),
      },
      peakWasmMemoryBytes: pool.peakWasmBytes,
      recallCount: 0,
    };

    await saveRun(record);
    emit("saving", 1, 1, 100, "Complete", 0);
    return record;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    pool.terminate();
  }
}

export interface RecallRunArgs {
  run: RunRecord;
  panel: MergedPanelPayload;
  prior: PriorDbRecord | null;
  options: RunOptions;
  sampleMeta?: Record<string, SampleMeta>;
  signal?: AbortSignal;
  onProgress: (p: ActiveRunProgress) => void;
}

/**
 * Instant Pass-2 Re-call from cached OPFS `.tpe1` blobs and pinned `calibration.tsv` (zero re-demuxing).
 */
export async function executeRecallRun(args: RecallRunArgs): Promise<RunRecord> {
  const { run, panel, prior, options, signal, onProgress } = args;
  if (!run.hasEvidenceCache) {
    throw new Error("Pass-1 evidence cache was pruned for this run; re-calling requires cached evidence.");
  }
  const sampleMeta = args.sampleMeta ?? run.sampleMeta;
  const calEntry = run.outputs.find((o) => o.fileName === "calibration.tsv");
  if (!calEntry) {
    throw new Error("Pinned calibration.tsv not found in local run outputs.");
  }
  const calibrationTsv = await readRunOutputText(run.id, calEntry.opfsKey);

  const startedAt = Date.now();
  const workerCount = Math.min(Math.max(1, options.workers), Math.max(1, run.sampleNames.length));
  const pool = new Pool(workerCount);
  const onAbort = () => pool.terminate();
  signal?.addEventListener("abort", onAbort, { once: true });

  const priorLabel = prior ? prior.name : "No prior";
  const emit = (
    phase: ActiveRunProgress["phase"],
    completed: number,
    total: number,
    percent: number,
    message: string,
    etaSeconds: number | null = null
  ) => {
    onProgress({
      runId: run.id,
      runName: run.name,
      panelLabel: panel.selection.label,
      priorLabel,
      phase,
      completed,
      total,
      percent: Math.max(0, Math.min(100, Math.round(percent))),
      message,
      startedAt,
      etaSeconds,
      activeWorkers: workerCount,
      peakWasmBytes: pool.peakWasmBytes,
    });
  };

  const eta = new BatchEtaTracker({
    totalDemuxBytes: 1,
    sampleCount: run.sampleNames.length,
    workerCount,
    hasPriorDb: Boolean(prior),
    runContam: options.contamination,
    runAnnotate: options.annotate,
  });
  eta.finishDemux(Math.max(1, run.evidenceBytes));

  try {
    const pass2 = await runPass2Stages({
      pool,
      eta,
      runId: run.id,
      runName: run.name,
      sampleNames: run.sampleNames,
      calibrationTsv,
      calibrationPinned: true,
      panel,
      prior,
      sampleMeta,
      options,
      demuxOptsJson: buildDemuxOptionsJson(options),
      callOptsJson: buildCallOptionsJson(options),
      contamOptsJson: buildContamOptionsJson(options),
      signal,
      emit,
    });

    const existingBundleEntry = run.outputs.find((o) => o.fileName === "db_bundle.tsv");
    if (existingBundleEntry) {
      const existingBundleText = await readRunOutputText(run.id, existingBundleEntry.opfsKey);
      pass2.outputFiles.push({ fileName: "db_bundle.tsv", text: existingBundleText });
    } else if (run.hasEvidenceCache) {
      const clinicalSamples = clinicalSamplesForBundle(
        run.sampleNames,
        sampleMeta,
        options.negativePatterns
      );
      const bundleReply = await pool.runOn(0, {
        type: "build_bundle",
        runId: run.id,
        runName: run.name,
        panelLabel: panel.selection.label,
        samples: clinicalSamples,
      });
      pass2.outputFiles.push({ fileName: "db_bundle.tsv", text: String(bundleReply.bundleTsv) });
    }

    const outputs = await persistRunOutputs(pool, run.id, pass2.outputFiles, signal, (done, total, remS) => {
      const pct = Math.min(99, 95 + Math.round((done / Math.max(1, total)) * 4));
      emit("saving", done, total, pct, `Saving compressed outputs (${done} / ${total})…`, remS);
    });

    emit("saving", pass2.outputFiles.length, pass2.outputFiles.length, 99, "Computing QA/QC summary…", 1);
    const qc = computeRunQc({
      demuxSummaries: run.demuxSummaries,
      callSummaries: pass2.callSummaries,
      contamSummary: pass2.contamSummary,
      contamEnabled: options.contamination,
      callsTsv: pass2.finalCallsTsv,
      locusToPool: panel.locusToPool,
      sampleMeta,
      negativePatterns: options.negativePatterns,
    });

    const updated: RunRecord = {
      ...run,
      updatedAt: Date.now(),
      prior: prior
        ? {
            id: prior.id,
            name: prior.name,
            contentHash: prior.contentHash,
            rowCount: prior.rowCount,
          }
        : null,
      options,
      sampleMeta,
      callSummaries: pass2.callSummaries,
      contamSummary: pass2.contamSummary,
      qc,
      outputs,
      timingsMs: {
        ...run.timingsMs,
        call: Math.round(pass2.tCall),
        contam: Math.round(pass2.tContam),
        annotate: Math.round(pass2.tAnnot),
      },
      peakWasmMemoryBytes: Math.max(run.peakWasmMemoryBytes, pool.peakWasmBytes),
      recallCount: run.recallCount + 1,
    };

    await saveRun(updated);
    emit("saving", 1, 1, 100, "Re-call complete", 0);
    return updated;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    pool.terminate();
  }
}

async function runPass2Stages(args: {
  pool: Pool;
  eta: BatchEtaTracker;
  runId: string;
  runName: string;
  sampleNames: string[];
  calibrationTsv: string;
  calibrationPinned: boolean;
  panel: MergedPanelPayload;
  prior: PriorDbRecord | null;
  sampleMeta: Record<string, SampleMeta>;
  options: RunOptions;
  demuxOptsJson: string;
  callOptsJson: string;
  contamOptsJson: string;
  signal?: AbortSignal;
  emit: (
    phase: ActiveRunProgress["phase"],
    completed: number,
    total: number,
    percent: number,
    message: string,
    etaSeconds?: number | null,
    demuxRateMBps?: number | null
  ) => void;
}) {
  const {
    pool,
    eta,
    runId,
    runName,
    sampleNames,
    calibrationTsv,
    calibrationPinned,
    panel,
    prior,
    sampleMeta,
    options,
    demuxOptsJson,
    callOptsJson,
    contamOptsJson,
    signal,
    emit,
  } = args;

  // Prepare WasmCaller once per active worker (reads prior DB straight from OPFS!)
  const activeWorkers = Math.min(pool.workers.length, Math.max(1, sampleNames.length));
  const callerKey = `${runId}:${prior?.contentHash ?? "none"}:${callOptsJson}:${calibrationTsv.length}`;

  const prepSnap = eta.updatePass2({ phase: "call", calledDone: 0 });
  emit(
    "call",
    0,
    sampleNames.length,
    prepSnap.percent,
    prior ? `Loading prior (${prior.name}) into workers…` : "Initializing calibrated caller…",
    prepSnap.etaSeconds
  );
  const tCall0 = performance.now();
  const prepReplies = await Promise.all(
    Array.from({ length: activeWorkers }, (_, wi) =>
      pool.runOn(wi, {
        type: "prepare_caller",
        callerKey,
        calibrationTsv,
        priorContentHash: prior?.contentHash ?? null,
        optionsJson: callOptsJson,
      })
    )
  );
  const headers = prepReplies[0]!.headers as { clusters: string; calls: string; samples: string };

  let calledDone = 0;
  const perSample = await pool.mapParallel(sampleNames, signal, async (sample, _idx, wi) => {
    const density = sampleMeta[sample]?.density ?? null;
    const reply = await pool.runOn(wi, {
      type: "call_sample",
      runId,
      sample,
      density,
    });
    calledDone += 1;
    const snap = eta.updatePass2({ phase: "call", calledDone });
    emit(
      "call",
      calledDone,
      sampleNames.length,
      snap.percent,
      `Calling haplotypes (${calledDone} / ${sampleNames.length})`,
      snap.etaSeconds
    );
    return {
      clustersRows: String(reply.clustersRows),
      callsRows: String(reply.callsRows),
      sampleRow: String(reply.sampleRow),
      summary: JSON.parse(String(reply.summaryJson)) as CallSummary,
    };
  });
  const tCall = performance.now() - tCall0;

  const clustersTsv = headers.clusters + perSample.map((r) => r.clustersRows).join("");
  const samplesTsv = headers.samples + perSample.map((r) => r.sampleRow).join("");
  let finalCallsTsv = headers.calls + perSample.map((r) => r.callsRows).join("");
  const callSummaries = perSample.map((r) => r.summary);

  const outputFiles: Array<{ fileName: string; text: string }> = [
    { fileName: "calibration.tsv", text: calibrationTsv },
    { fileName: "samples.tsv", text: samplesTsv },
    { fileName: "dada2.clusters.txt", text: clustersTsv },
  ];

  // Contamination
  let contamSummary: ContamSummary | null = null;
  let tContam = 0;
  if (options.contamination) {
    const snap = eta.updatePass2({ phase: "contam" });
    emit("contam", 0, 1, snap.percent, "Running plate-level contamination check…", snap.etaSeconds);
    const t0 = performance.now();
    const reply = await pool.runOn(0, {
      type: "contam",
      runId,
      samples: sampleNames,
      perSampleCallsRows: perSample.map((r) => r.callsRows),
      optionsJson: contamOptsJson,
    });
    tContam = performance.now() - t0;
    finalCallsTsv = String(reply.callsTsv);
    contamSummary = JSON.parse(String(reply.summaryJson)) as ContamSummary;
    outputFiles.push(
      { fileName: "flags.tsv", text: String(reply.flagsTsv) },
      { fileName: "contamination.tsv", text: String(reply.contaminationTsv) }
    );
  }
  outputFiles.push({ fileName: "calls.tsv", text: finalCallsTsv });

  // Annotate
  let tAnnot = 0;
  if (options.annotate) {
    const snap = eta.updatePass2({ phase: "annotate" });
    emit("annotate", 0, 1, snap.percent, "Annotating haplotypes against panel reference…", snap.etaSeconds);
    const t0 = performance.now();
    const reply = await pool.runOn(0, {
      type: "annotate",
      clustersTsv,
      referenceFasta: panel.referenceFasta,
      ampliconInfo: panel.ampliconInfo,
      optionsJson: "{}",
    });
    tAnnot = performance.now() - t0;
    outputFiles.push(
      { fileName: "allele_data.txt", text: String(reply.alleleDataTsv) },
      { fileName: "allele_data_collapsed.txt", text: String(reply.alleleDataCollapsedTsv) },
      { fileName: String(reply.alignmentsFilename), text: String(reply.alignmentsTsv) }
    );
  }

  // Provenance JSON (canonical deterministic record shared with native twain)
  const provReply = await pool.runOn(0, {
    type: "provenance",
    runName,
    ampliconInfo: panel.ampliconInfo,
    referenceFasta: panel.referenceFasta,
    densitiesCanonical: canonicalDensities(sampleMeta),
    calibrationTsv,
    calibrationPinned,
    priorContentHash: prior?.contentHash ?? null,
    demuxOptionsJson: demuxOptsJson,
    callOptionsJson: callOptsJson,
    contamEnabled: options.contamination,
    contamOptionsJson: options.contamination ? contamOptsJson : null,
    annotateEnabled: options.annotate,
    annotateOptionsJson: options.annotate ? "{}" : null,
  });
  outputFiles.push({ fileName: "provenance.json", text: String(provReply.provenanceJson) });

  return {
    callSummaries,
    contamSummary,
    finalCallsTsv,
    outputFiles,
    tCall,
    tContam,
    tAnnot,
  };
}

async function persistRunOutputs(
  pool: Pool,
  runId: string,
  files: Array<{ fileName: string; text: string }>,
  signal: AbortSignal | undefined,
  onFileDone: (done: number, total: number, estRemSec: number | null) => void
): Promise<RunOutputIndex[]> {
  // Schedule largest files first in parallel across workers (using fast sync OPFS handles + streaming gzip)
  const totalChars = Math.max(1, files.reduce((a, f) => a + f.text.length, 0));
  const activeWorkers = Math.max(1, Math.min(pool.workers.length, files.length));
  const estInitSec = Math.max(1, Math.ceil(totalChars / (15 * 1024 * 1024 * activeWorkers)));
  onFileDone(0, files.length, estInitSec);

  await ensureRunOutputsDir(runId);

  const scheduled = files
    .map((f, origIdx) => ({ f, origIdx }))
    .sort((a, b) => b.f.text.length - a.f.text.length);

  let done = 0;
  let doneChars = 0;
  const t0 = performance.now();
  const results = new Array<RunOutputIndex>(files.length);

  await pool.mapParallel(scheduled, signal, async ({ f, origIdx }, _i, wi) => {
    const reply = await pool.runOn(wi, {
      type: "save_output",
      runId,
      fileName: f.fileName,
      text: f.text,
    });
    results[origIdx] = {
      fileName: f.fileName,
      opfsKey: String(reply.opfsKey),
      rawBytes: Number(reply.rawBytes),
      compressedBytes: Number(reply.compressedBytes),
    };
    done += 1;
    doneChars += f.text.length;
    const elapsedS = Math.max(0.05, (performance.now() - t0) / 1000);
    const rate = doneChars / elapsedS;
    const remS =
      done < files.length
        ? Math.max(1, Math.ceil((totalChars - doneChars) / Math.max(1, rate)))
        : 0;
    onFileDone(done, files.length, remS);
  });

  return results;
}
