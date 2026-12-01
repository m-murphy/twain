import {
  canonicalizeDensities,
  normalizeDensities,
  serializeAnnotateOptions,
  serializeCallOptions,
  serializeContamOptions,
  serializeDemuxOptions,
  throwIfAborted,
} from "./options.js";
import { ensurePoolColumn } from "./parsers.js";
import type {
  AnnotateOptions,
  AnnotateResult,
  CallOptions,
  CallSummary,
  ContamOptions,
  ContamSummary,
  DemuxOptions,
  DemuxSummary,
  FastqSource,
  PlateProvenance,
  PlateResult,
  PlateRunOptions,
  PlateSession,
  RecallOptions,
  TwainRunner,
} from "./types.js";
import type { WorkerRequest } from "./worker.js";

export interface BrowserRunnerOptions {
  /** Number of parallel Web Workers. Defaults to `clamp(hardwareConcurrency - 1, 1, 8)`. */
  workers?: number;
  /** Optional custom factory for constructing the module Worker (e.g. for custom bundlers). */
  createWorker?: () => Worker;
  /** Prefix for OPFS scratch namespaces. Default: `"twain-ts"`. */
  opfsPrefix?: string;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

class WorkerPool {
  private readonly workers: Worker[];
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: WorkerResponse) => void; reject: (e: Error) => void }>();

  constructor(count: number, createWorker: () => Worker) {
    this.workers = Array.from({ length: Math.max(1, count) }, () => {
      const w = createWorker();
      w.onmessage = (ev: MessageEvent<WorkerResponse>) => {
        const data = ev.data;
        const p = this.pending.get(data.id);
        if (!p) return;
        this.pending.delete(data.id);
        if (data.ok) p.resolve(data);
        else p.reject(new Error(data.error ?? "Worker task failed"));
      };
      w.onerror = (err) => {
        for (const p of this.pending.values()) {
          p.reject(new Error(err.message || "Worker runtime error"));
        }
        this.pending.clear();
      };
      return w;
    });
  }

  runOn(workerIndex: number, req: Omit<WorkerRequest, "id">): Promise<WorkerResponse> {
    const w = this.workers[workerIndex % this.workers.length]!;
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      w.postMessage({ id, ...req });
    });
  }

  async mapParallel<T, R>(
    items: readonly T[],
    signal: AbortSignal | undefined,
    fn: (item: T, index: number, exec: (req: Omit<WorkerRequest, "id">) => Promise<WorkerResponse>) => Promise<R>
  ): Promise<R[]> {
    let cursor = 0;
    const results = new Array<R>(items.length);
    const active = Math.min(this.workers.length, items.length);
    await Promise.all(
      Array.from({ length: active }, async (_, wi) => {
        while (cursor < items.length) {
          throwIfAborted(signal);
          const idx = cursor++;
          results[idx] = await fn(items[idx]!, idx, (req) => this.runOn(wi, req));
        }
      })
    );
    return results;
  }

  terminate(): void {
    for (const w of this.workers) {
      w.terminate();
    }
    this.pending.clear();
  }
}

function assertBrowserFastq(src: FastqSource): Blob | Uint8Array {
  if (src instanceof Uint8Array || (typeof Blob !== "undefined" && src instanceof Blob)) {
    return src;
  }
  throw new Error("BrowserRunner requires File/Blob or Uint8Array FASTQ inputs (transferable to Web Workers)");
}

/**
 * Multi-worker local-first browser runner using `FileReaderSync` streaming and OPFS scratch storage.
 * Works out of the box with Vite (`new Worker(new URL('./worker.js', import.meta.url))`) with no
 * SharedArrayBuffer or COOP/COEP headers required.
 */
export function createBrowserRunner(config: BrowserRunnerOptions = {}): TwainRunner {
  const hw = typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 4 : 4;
  const workerCount = config.workers ?? Math.min(Math.max(1, hw - 1), 8);
  const createWorker =
    config.createWorker ?? (() => new Worker(new URL("./worker.js", import.meta.url), { type: "module" }));
  const opfsPrefix = config.opfsPrefix ?? "twain-ts";

  let pool: WorkerPool | null = null;
  let sessionSeq = 0;

  function ensurePool(sampleCount: number): WorkerPool {
    if (!pool) {
      pool = new WorkerPool(Math.min(workerCount, Math.max(1, sampleCount)), createWorker);
    }
    return pool;
  }

  async function runPass2(
    activePool: WorkerPool,
    namespace: string,
    runName: string,
    sampleNames: string[],
    calibrationTsv: string,
    calibrationPinned: boolean,
    ampliconInfoTsv: string,
    referenceFasta: string,
    trfMaskFasta: string | undefined,
    demuxOpts: DemuxOptions | undefined,
    demuxSummaries: DemuxSummary[],
    demuxMs: number,
    calMs: number,
    densities: ReadonlyMap<string, number>,
    dbTsv: string | undefined,
    callOpts: CallOptions | undefined,
    contamOpt: boolean | ContamOptions | undefined,
    annotateOpt: boolean | AnnotateOptions | undefined,
    onProgress: PlateRunOptions["onProgress"],
    signal: AbortSignal | undefined,
    tStart: number
  ): Promise<PlateResult> {
    // Stage 3: Parallel R7 calling
    const tCall0 = performance.now();
    const callOptionsJson = serializeCallOptions(callOpts);
    let completed = 0;
    const callOutputs = await activePool.mapParallel(sampleNames, signal, async (sample, _i, exec) => {
      const res = await exec({
        type: "call",
        namespace,
        sample,
        calibrationTsv,
        dbTsv,
        density: densities.get(sample),
        optionsJson: callOptionsJson,
      } as Omit<WorkerRequest, "id">);
      completed += 1;
      onProgress?.({
        stage: "call",
        completed,
        total: sampleNames.length,
        sample,
        elapsedMs: performance.now() - tCall0,
      });
      return res;
    });
    const callMs = performance.now() - tCall0;

    const firstHeaders = (callOutputs[0]?.["headers"] ?? {
      clusters: "sampleID\tlocus\tasv\treads\tallele\tnorm.reads.locus\tn.alleles\n",
      calls:
        "sample\tlocus\tasv\treads\tshare\tlog10_tail\tlog10_odds\tneeds_prior\texpected_templates\tchimera_score\tstutter_rate\tdamage_delta\tsingle_read_ratio\tcrosstalk_p\tplate_match_frac\tflags\n",
      samples: "sample\tpairs\tloci_called\tprior_genomes\tgenomes\tdamage\tdetection_share\n",
    }) as { clusters: string; calls: string; samples: string };

    const perSampleCallsRows = callOutputs.map((r) => String(r["callsRows"] ?? ""));
    const clustersTsv = firstHeaders.clusters + callOutputs.map((r) => String(r["clustersRows"] ?? "")).join("");
    let callsTsv = firstHeaders.calls + perSampleCallsRows.join("");
    const samplesTsv = firstHeaders.samples + callOutputs.map((r) => String(r["sampleRow"] ?? "")).join("");
    const callSummaries: CallSummary[] = callOutputs.map((r) => {
      const raw = JSON.parse(String(r["summaryJson"])) as {
        sample: string;
        pairs: number;
        loci_called: number;
        total_calls: number;
        minor_calls: number;
        prior_genomes: number | null;
        genomes: number;
        damage: number;
        detection_share: number;
      };
      return {
        sample: raw.sample,
        pairs: raw.pairs,
        lociCalled: raw.loci_called,
        totalCalls: raw.total_calls,
        minorCalls: raw.minor_calls,
        priorGenomes: raw.prior_genomes,
        genomes: raw.genomes,
        damage: raw.damage,
        detectionShare: raw.detection_share,
      };
    });

    // Stage 4 (optional): Plate-level contamination
    let flagsTsv: string | null = null;
    let contaminationTsv: string | null = null;
    let contamSummary: ContamSummary | null = null;
    let contamMs = 0;

    if (contamOpt) {
      throwIfAborted(signal);
      const tContam0 = performance.now();
      const opts = typeof contamOpt === "object" ? contamOpt : undefined;
      const res = await activePool.runOn(0, {
        type: "contam",
        namespace,
        samples: sampleNames,
        perSampleCallsRows,
        optionsJson: serializeContamOptions(opts),
      } as Omit<WorkerRequest, "id">);
      callsTsv = String(res["callsTsv"] ?? callsTsv);
      flagsTsv = String(res["flagsTsv"] ?? "");
      contaminationTsv = String(res["contaminationTsv"] ?? "");
      const raw = JSON.parse(String(res["summaryJson"])) as { rate: number; negatives: number; n_flags: number };
      contamSummary = { rate: raw.rate, negatives: raw.negatives, nFlags: raw.n_flags };
      contamMs = performance.now() - tContam0;
      onProgress?.({ stage: "contamination", completed: 1, total: 1, elapsedMs: contamMs });
    }

    // Stage 5 (optional, default true): Annotate
    let annotateResult: AnnotateResult | null = null;
    let annotateMs = 0;
    if (annotateOpt !== false) {
      throwIfAborted(signal);
      const tAnn0 = performance.now();
      const opts = typeof annotateOpt === "object" ? annotateOpt : undefined;
      const res = await activePool.runOn(0, {
        type: "annotate",
        clustersTsv,
        referenceFasta,
        ampliconInfo: ampliconInfoTsv,
        trfMaskFasta,
        optionsJson: serializeAnnotateOptions(opts),
      } as Omit<WorkerRequest, "id">);
      annotateResult = {
        alleleDataTsv: String(res["alleleDataTsv"] ?? ""),
        alleleDataCollapsedTsv: String(res["alleleDataCollapsedTsv"] ?? ""),
        alignmentsFilename: String(res["alignmentsFilename"] ?? "masked.alignments.txt"),
        alignmentsTsv: String(res["alignmentsTsv"] ?? ""),
      };
      annotateMs = performance.now() - tAnn0;
      onProgress?.({ stage: "annotate", completed: 1, total: 1, elapsedMs: annotateMs });
    }

    const provRes = await activePool.runOn(0, {
      type: "provenance",
      runName,
      ampliconInfo: ampliconInfoTsv,
      referenceFasta,
      trfMaskFasta,
      densitiesCanonical: canonicalizeDensities(densities),
      calibrationTsv,
      calibrationPinned,
      dbTsv,
      demuxOptionsJson: serializeDemuxOptions(demuxOpts),
      callOptionsJson: serializeCallOptions(callOpts),
      contamEnabled: Boolean(contamOpt),
      contamOptionsJson: typeof contamOpt === "object" ? serializeContamOptions(contamOpt) : undefined,
      annotateEnabled: annotateOpt !== false,
      annotateOptionsJson: typeof annotateOpt === "object" ? serializeAnnotateOptions(annotateOpt) : undefined,
    } as Omit<WorkerRequest, "id">);
    const provenance = JSON.parse(String(provRes["provenanceJson"])) as PlateProvenance;

    return {
      runName,
      samples: sampleNames,
      calibrationTsv,
      clustersTsv,
      callsTsv,
      samplesTsv,
      flagsTsv,
      contaminationTsv,
      contamSummary,
      annotate: annotateResult,
      demuxSummaries,
      callSummaries,
      provenance,
      timingsMs: {
        demux: demuxMs,
        calibrate: calMs,
        call: callMs,
        contamination: contamMs,
        annotate: annotateMs,
        total: performance.now() - tStart,
      },
    };
  }

  return {
    async runPlate(options: PlateRunOptions): Promise<PlateSession> {
      const tStart = performance.now();
      const runName = options.runName ?? "WEB_RUN";
      const namespace = `${opfsPrefix}-${Date.now()}-${++sessionSeq}`;
      const ampliconInfoTsv = ensurePoolColumn(options.panel.ampliconInfoTsv);
      const referenceFasta = options.panel.referenceFasta;
      const trfMaskFasta = options.panel.trfMaskFasta;

      const sorted = [...options.samples].sort((a, b) => a.sample.localeCompare(b.sample));
      const sampleNames = sorted.map((s) => s.sample);
      const baseDensities = new Map<string, number>();
      for (const s of sorted) {
        if (s.density !== undefined && Number.isFinite(s.density) && s.density > 0) {
          baseDensities.set(s.sample, s.density);
        }
      }

      const activePool = ensurePool(sorted.length);

      // Stage 1: Parallel streaming demux + Pass 1 into OPFS
      const tDemux0 = performance.now();
      const demuxOptionsJson = serializeDemuxOptions(options.demux);
      let demuxCompleted = 0;
      const demuxSummaries = await activePool.mapParallel(sorted, options.signal, async (pair, _i, exec) => {
        const res = await exec({
          type: "demux",
          namespace,
          sample: pair.sample,
          r1: assertBrowserFastq(pair.r1),
          r2: assertBrowserFastq(pair.r2),
          ampliconInfo: ampliconInfoTsv,
          referenceFasta,
          optionsJson: demuxOptionsJson,
        } as Omit<WorkerRequest, "id">);
        const raw = JSON.parse(String(res["summaryJson"])) as {
          input_pairs: number;
          no_dimers: number;
          amplicon_pairs: number;
          filtered_pairs: number;
          loci_with_reads: number;
          merged_pairs: number;
          dropped_pairs: number;
          evidence_bytes: number;
        };
        demuxCompleted += 1;
        options.onProgress?.({
          stage: "demux",
          completed: demuxCompleted,
          total: sorted.length,
          sample: pair.sample,
          elapsedMs: performance.now() - tDemux0,
        });
        return {
          sample: pair.sample,
          inputPairs: raw.input_pairs,
          noDimers: raw.no_dimers,
          ampliconPairs: raw.amplicon_pairs,
          filteredPairs: raw.filtered_pairs,
          lociWithReads: raw.loci_with_reads,
          mergedPairs: raw.merged_pairs,
          droppedPairs: raw.dropped_pairs,
          evidenceBytes: raw.evidence_bytes,
        };
      });
      const demuxMs = performance.now() - tDemux0;

      // Stage 2: Two-pass streaming calibration from OPFS
      const calibrationPinned = Boolean(options.calibrationTsv);
      let calibrationTsv = options.calibrationTsv ?? "";
      let calMs = 0;
      if (!calibrationTsv) {
        throwIfAborted(options.signal);
        const tCal0 = performance.now();
        const res = await activePool.runOn(0, {
          type: "calibrate",
          namespace,
          runName,
          samples: sampleNames,
          minParent: options.call?.minParent ?? 50,
        } as Omit<WorkerRequest, "id">);
        calibrationTsv = String(res["calibrationTsv"] ?? "");
        calMs = performance.now() - tCal0;
        options.onProgress?.({ stage: "calibrate", completed: 1, total: 1, elapsedMs: calMs });
      }

      let currentResult = await runPass2(
        activePool,
        namespace,
        runName,
        sampleNames,
        calibrationTsv,
        calibrationPinned,
        ampliconInfoTsv,
        referenceFasta,
        trfMaskFasta,
        options.demux,
        demuxSummaries,
        demuxMs,
        calMs,
        baseDensities,
        options.dbTsv,
        options.call,
        options.contamination,
        options.annotate,
        options.onProgress,
        options.signal,
        tStart
      );

      return {
        get result(): PlateResult {
          return currentResult;
        },
        async recall(recallOpts: RecallOptions): Promise<PlateResult> {
          const t0 = performance.now();
          const dens = recallOpts.densities ? normalizeDensities(recallOpts.densities) : baseDensities;
          const db = recallOpts.dbTsv === undefined ? options.dbTsv : (recallOpts.dbTsv ?? undefined);
          currentResult = await runPass2(
            activePool,
            namespace,
            runName,
            sampleNames,
            calibrationTsv,
            calibrationPinned,
            ampliconInfoTsv,
            referenceFasta,
            trfMaskFasta,
            options.demux,
            demuxSummaries,
            0,
            0,
            dens,
            db,
            recallOpts.call ?? options.call,
            recallOpts.contamination ?? options.contamination,
            recallOpts.annotate ?? options.annotate,
            recallOpts.onProgress,
            recallOpts.signal,
            t0
          );
          return currentResult;
        },
        async dispose(): Promise<void> {
          if (pool) {
            await pool.runOn(0, { type: "clear", namespace } as Omit<WorkerRequest, "id">);
          }
        },
      };
    },
    terminate(): void {
      pool?.terminate();
      pool = null;
    },
  };
}
