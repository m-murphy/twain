import { abortError, isAbortError, throwIfAborted } from "../lib/abort";
import { BatchEtaTracker } from "../lib/eta";
import { detectRoleFromName } from "../lib/fastqMatch";
import { parseDemuxSummary } from "../lib/demuxSummary";
import { LiveTelemetryCollector } from "../lib/liveQc";
import { computeRunQc } from "../lib/qc";
import type { MergedPanelPayload } from "../panels/catalog";
import { saveRun } from "../storage/db";
import type { RunCheckpointSink } from "../storage/checkpointStore";
import type { FailedSample, ResumablePair, RunResume } from "../lib/runCheckpoint";
import { NOT_PROCESSED_MESSAGE } from "../lib/runCancel";
import {
  deleteRunEvidence,
  deleteRunTempDownloads,
  ensureRunOutputsDir,
  readRunOutputText,
  requestPersistentStorage,
} from "../storage/opfs";
import {
  isRemoteFastq,
  normalizeRemoteFastq,
  type FastqInput,
} from "../types";
import type {
  ActiveRunProgress,
  CallSummary,
  ContamSummary,
  DemuxSummary,
  FastqMeta,
  InputSourceRecord,
  LiveRunTelemetry,
  MatchedFastqPair,
  PriorDbRecord,
  RunOptions,
  RunOutputIndex,
  RunRecord,
  SampleMeta,
  SampleQcRow,
  SampleSheetSourceRef,
} from "../types";
import { resolverRegistry, type ResolverRegistry } from "../lib/remote/resolverRegistry";
import { buildInputSources, inputSourcesProvenanceJson } from "../lib/inputSources";
import { chemistrySourceLabel } from "../lib/ena/chemistry";
import { CredentialError, isCredentialError, type ContainerVerification, type FetchPlan } from "../lib/remote/fetchPlan";
import { sraProxyBaseUrl } from "../lib/sraProxy";
import {
  createFastPathBreaker,
  enaPairRunAccession,
  isSampleTransport,
  odpSraFetchPlan,
  planTransport,
  type SampleTransport,
  type SampleTransportResult,
} from "../lib/sraTransport";
import { OdpTransportError, isOdpFailureReason, type OdpFailureReason } from "./sraDemux";
import { isSampleMetaColumn, spliceSampleMetaColumns } from "../lib/exportProfiles";
import type {
  ResistanceCohortConfig,
  ResistanceExportFormat,
  ResistanceSampleContext,
  ResistanceUniverse,
} from "../lib/resistanceBundle";
import {
  DEFAULT_RESISTANCE_SETTINGS,
  resistanceSettingsToFilterPolicyJson,
  type CohortScope,
  type DiscordanceAction,
  type MarkerCategory,
  type OverlapResolution,
  type ProfileDenominator,
  type StructuralVariantHandling,
  type UpstreamFsHandling,
} from "../lib/resistanceProfiles";
import { invalidateQueryCache, queryProjectAlleles, queryProjectResistance } from "./queryWorker";
import { dispatchWithResolvers, type DispatchContext, type DispatchInput, type PausedState } from "./remoteDispatch";
import { DOWNLOAD_ORIGIN_LIMITS, cappedConcurrency, originOf } from "./originLimiter";
import type {
  DemuxMateResult,
  PlanRequestMessage,
  PwaWorkerPayload,
  WorkerProgressMessage,
  SerializedWorkerError,
  WorkerControlMessage,
} from "./worker";

export type { PausedState } from "./remoteDispatch";

/** Policy for the persisted default `resistance_summary.tsv`: the Standard calling profile. */
const STANDARD_RESISTANCE_POLICY_JSON = resistanceSettingsToFilterPolicyJson(DEFAULT_RESISTANCE_SETTINGS);

const WORKER_RECYCLE_BYTES = 160 * 1024 * 1024; // recycle worker if WASM memory > 160 MB

/** A worker's final reply to one request (`ok`, or an error), with request-specific fields. */
interface WorkerResultReply {
  id: number;
  planRequest?: undefined;
  progress?: undefined;
  ok?: boolean;
  error?: string;
  errorInfo?: SerializedWorkerError;
  wasmMemoryBytes?: number;
  ms?: number;
  [key: string]: unknown;
}

/** Everything a worker posts back: byte progress, a fresh-plan request, or the final reply. */
type WorkerReplyMessage = WorkerProgressMessage | PlanRequestMessage | WorkerResultReply;

/** A worker progress message's payload. */
export type WorkerProgress = Omit<WorkerProgressMessage, "id" | "progress" | "planRequest">;

/** Reads a progress message defensively (it crossed a worker boundary). */
function workerProgressOf(msg: WorkerProgressMessage): WorkerProgress {
  const out: WorkerProgress = {
    bytesRead: Number(msg.bytesRead ?? 0),
    wasmMemoryBytes: typeof msg.wasmMemoryBytes === "number" ? msg.wasmMemoryBytes : 0,
  };
  if (typeof msg.downloadBytes === "number") out.downloadBytes = msg.downloadBytes;
  if (typeof msg.downloading === "boolean") out.downloading = msg.downloading;
  if (isSampleTransport(msg.transport)) out.transport = msg.transport;
  if (typeof msg.containerBytes === "number" && msg.containerBytes > 0) out.containerBytes = msg.containerBytes;
  return out;
}

/**
 * A sample's progress in its pair's bytes (`totalBytes`, the ENA FASTQ sizes), which the bar and
 * ETA count in. An ODP sample's worker counts in `.sra` bytes, so they are scaled by the file's
 * size once known; the download/demux split stays the same as for FASTQ.
 */
function progressInPairBytes(p: WorkerProgress, pairTotalBytes: number): number {
  if (p.transport !== "aws-odp-sra" || !p.containerBytes || pairTotalBytes <= 0) return p.bytesRead;
  return (p.bytesRead / p.containerBytes) * pairTotalBytes;
}

/** One pooled Web Worker and its in-flight requests. Exported for tests. */
export class ManagedWorker {
  private worker: Worker;
  private nextId = 1;
  private terminated = false;
  private pending = new Map<
    number,
    {
      resolve: (r: WorkerResultReply) => void;
      reject: (e: Error) => void;
      onProgress?: (p: WorkerProgress) => void;
      remote?: RemoteSendOptions;
    }
  >();

  constructor() {
    this.worker = this.spawn();
  }

  private spawn(): Worker {
    const w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (ev: MessageEvent<WorkerReplyMessage>) => {
      const msg = ev.data;
      const p = this.pending.get(msg.id);
      if (!p) return;
      if (msg.planRequest === true) {
        this.answerPlanRequest(w, msg, p.remote);
        return;
      }
      if (msg.progress === true) {
        p.onProgress?.(workerProgressOf(msg));
        return;
      }
      this.pending.delete(msg.id);
      if (msg.ok) p.resolve(msg);
      else p.reject(workerError(msg));
    };
    w.onerror = (err) => {
      for (const p of this.pending.values()) {
        p.reject(new Error(err.message || "Worker runtime error"));
      }
      this.pending.clear();
    };
    return w;
  }

  /** Answers a worker's fresh-plan request through the same resolver path as the dispatch. */
  private answerPlanRequest(w: Worker, req: PlanRequestMessage, remote: RemoteSendOptions | undefined): void {
    const reply = (msg: WorkerControlMessage) => {
      if (this.worker === w) w.postMessage(msg);
    };
    if (!remote) {
      reply({ type: "plan_reply", requestId: req.requestId, error: { message: "No resolver available for retry" } });
      return;
    }
    remote.freshPlan(req.index).then(
      (plan) => reply({ type: "plan_reply", requestId: req.requestId, plan }),
      (err: unknown) => reply({ type: "plan_reply", requestId: req.requestId, error: serializeForWorker(err) })
    );
  }

  send(
    req: PwaWorkerPayload,
    onProgress?: (p: WorkerProgress) => void,
    remote?: RemoteSendOptions
  ): Promise<WorkerResultReply> {
    return new Promise((resolve, reject) => {
      // A stopped worker never replies: settle at once instead of waiting forever.
      if (this.terminated) return reject(abortError());
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject, onProgress, remote });
      const w = this.worker;
      w.postMessage({ id, ...req });
      if (remote?.signal) {
        const onAbort = () => {
          const cancel: WorkerControlMessage = { type: "cancel", targetId: id };
          if (this.worker === w) w.postMessage(cancel);
        };
        if (remote.signal.aborted) onAbort();
        else remote.signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  /**
   * Replaces the worker; a request still waiting on the old one (there shouldn't be any) fails.
   * A no-op once terminated, so a reply that lands after Stop can't spawn an orphan worker.
   */
  recycle(): void {
    if (this.terminated) return;
    this.worker.terminate();
    this.rejectPending(() => new Error("Worker was restarted before it replied"));
    this.worker = this.spawn();
  }

  /** Stops the worker; every request still waiting on it rejects with an AbortError. */
  terminate(): void {
    this.terminated = true;
    this.worker.terminate();
    this.rejectPending(() => abortError());
  }

  /** A terminated worker never replies, so every request still waiting on it is settled here. */
  private rejectPending(error: () => Error): void {
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const p of waiting) p.reject(error());
  }
}

/** Fresh-plan + cancellation hooks for a worker request that reads remote FASTQs. */
interface RemoteSendOptions {
  freshPlan: DispatchContext["freshPlan"];
  signal?: AbortSignal;
}

function serializeForWorker(err: unknown): SerializedWorkerError {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof CredentialError) {
    return { message, errorName: "CredentialError", credentialKind: err.kind, credentialReason: err.reason };
  }
  return { message };
}

/** Rebuilds a worker error, keeping the types the dispatch loop cares about. */
function workerError(reply: WorkerResultReply): Error {
  const info = reply.errorInfo;
  const message = info?.message ?? reply.error ?? "Worker failed";
  if (info?.errorName === "CredentialError" && info.credentialKind && info.credentialReason) {
    return new CredentialError(info.credentialKind, info.credentialReason, message);
  }
  if (info?.errorName === "AbortError") return abortError(message);
  if (info?.errorName === "OdpTransportError") {
    return new OdpTransportError(isOdpFailureReason(info.fallbackReason) ? info.fallbackReason : "sra-error", message);
  }
  const e = new Error(message);
  if (info?.errorName === "RemoteFetchError") e.name = "RemoteFetchError";
  return e;
}

/** Drops legacy secret fields (BaseSpace `accessToken`) from any remote inputs before dispatch. */
function normalizePairInputs<P extends ResumablePair>(pair: P): P {
  const norm = <T>(x: T): T => (isRemoteFastq(x) ? (normalizeRemoteFastq(x) as T) : x);
  return { ...pair, r1: norm(pair.r1), r2: norm(pair.r2) };
}

/** A pair whose mates can be read: a local `File` or a remote descriptor (not a stored fingerprint). */
function isDispatchable(pair: ResumablePair): pair is MatchedFastqPair {
  const live = (x: unknown) => isRemoteFastq(x) || (typeof File !== "undefined" && x instanceof File);
  return live(pair.r1) && live(pair.r2);
}

/**
 * Remote download failures (sanitised, already retried) fail only their sample. An ODP failure is
 * requeued as ENA FASTQ before this is asked; listing it here only keeps one that somehow isn't
 * from ending the whole run.
 */
function isRemoteFetchFailure(err: unknown): boolean {
  return err instanceof Error && (err.name === "RemoteFetchError" || err instanceof OdpTransportError);
}

/**
 * One sample in the Pass 1 dispatch. `fallbackReason` is set once its ODP attempt failed this
 * session, which keeps it on ENA FASTQ from then on.
 */
interface DemuxItem {
  pair: MatchedFastqPair;
  origIdx: number;
  fallbackReason?: OdpFailureReason;
  /**
   * The transport its inputs were prepared under: planned when the dispatch first asks for its
   * inputs (so after any breaker opening before then), cleared by a fallback to plan it again.
   */
  transport?: SampleTransport | null;
}

/** What a pair reads under `transport`: one ODP `.sra` plan, or its two mates. */
function transportInputs(pair: MatchedFastqPair, transport: SampleTransport | null, proxyBaseUrl: string | null): DispatchInput[] {
  const acc = enaPairRunAccession(pair);
  if (transport === "aws-odp-sra" && proxyBaseUrl && acc) return [odpSraFetchPlan(proxyBaseUrl, acc)];
  return [pair.r1, pair.r2];
}

/** The download origins inputs take slots on, when known before resolving. */
function inputOrigins(inputs: readonly DispatchInput[]): Array<string | null> {
  return inputs.map((x) => (!(x instanceof Blob) && "url" in x ? originOf(x.url) : null));
}

/** ENA's `read_count` from the staged pair's hints: the spot count an ODP `.sra` must have. */
function expectedSpots(pair: MatchedFastqPair): number | undefined {
  const raw = pair.inputSourceHints?.read_count;
  return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : undefined;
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
    onProgress?: (p: WorkerProgress) => void,
    remote?: RemoteSendOptions
  ): Promise<WorkerResultReply> {
    const mw = this.workers[index % this.workers.length]!;
    const reply = await mw.send(
      req,
      (p) => {
        if (p.wasmMemoryBytes > this.peakWasmBytes) this.peakWasmBytes = p.wasmMemoryBytes;
        onProgress?.(p);
      },
      remote
    );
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
          throwIfAborted(signal);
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

/**
 * Builds a completed `ActiveRunProgress` snapshot for rendering the Dashboard tab of any
 * finished run (uses the persisted `run.telemetry` when available, or reconstructs an
 * equivalent snapshot from `run.qc` and summaries for older runs).
 */
export function buildCompletedProgressFromRun(run: RunRecord): ActiveRunProgress {
  const demuxBySample = new Map(run.demuxSummaries.map((d) => [d.sample, d]));
  const callBySample = new Map(run.callSummaries.map((c) => [c.sample, c]));

  const telemetry: LiveRunTelemetry =
    run.telemetry ?? {
      targetCount: run.panel.targetCount,
      poolNames: run.panel.pools,
      samples: run.qc.samples.map((s) => {
        const d = demuxBySample.get(s.sample);
        const c = callBySample.get(s.sample);
        return {
          sample: s.sample,
          role: s.role,
          plate: s.plate,
          well: s.well,
          totalBytes: 0,
          bytesRead: 0,
          stage: "called",
          workerIdx: null,
          inputPairs: s.inputPairs,
          keptPairs: s.mergedPairs,
          mergeRate: s.mergeRate ?? (s.inputPairs > 0 ? s.mergedPairs / s.inputPairs : 0),
          lociWithReads: d?.loci_with_reads ?? s.lociCalled,
          chemistry: s.chemistry ?? undefined,
          lociCalled: s.lociCalled,
          totalCalls: s.totalCalls,
          minorCalls: s.minorCalls,
          medianDepth: s.medianDepth,
          genomes: c?.genomes ?? s.genomes,
          damage: c?.damage ?? s.damage,
        };
      }),
      workers: [],
      funnel: run.qc.funnel,
      trace: [],
      poolStats: (run.qc.pools ?? []).map((p) => ({
        pool: p.pool,
        lociTotal: p.lociCount,
        samplesCalled: run.qc.samples.filter((s) => s.role === "sample").length,
        meanCoveragePct: Math.max(0, 100 - p.medianDropoutPct),
        medianDepth: p.medianDepth,
      })),
      demuxDone: run.sampleNames.length,
      callDone: run.sampleNames.length,
      detectedChemistry: run.qc.samples.find((s) => s.chemistry)?.chemistry ?? null,
      detectedPlatform: run.qc.detectedPlatforms?.[0] ?? null,
      lastCompletedSample: run.sampleNames[run.sampleNames.length - 1] ?? null,
      isRecall: run.recallCount > 0,
    };

  return {
    runId: run.id,
    runName: run.name,
    panelLabel: run.panel.label,
    priorLabel: run.prior ? run.prior.name : "No prior",
    phase: "saving",
    completed: run.sampleNames.length,
    total: run.sampleNames.length,
    percent: 100,
    message: `Complete · ${run.sampleNames.length} ${run.sampleNames.length === 1 ? "sample" : "samples"} processed`,
    startedAt: run.createdAt,
    etaSeconds: 0,
    demuxRateMBps: null,
    activeWorkers: Math.min(Math.max(1, run.options.workers), Math.max(1, run.sampleNames.length)),
    peakWasmBytes: run.peakWasmMemoryBytes,
    telemetry,
  };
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

/**
 * Demux options for the WASM. The WASM rejects unknown keys, so send only `chemistry`.
 * Under a run-level `auto`, a sample's chemistry hint (e.g. from the archive instrument model) is
 * sent as that sample's explicit chemistry; an explicit run-level choice always wins.
 */
export function buildDemuxOptionsJson(
  opts: RunOptions,
  sample: Pick<MatchedFastqPair, "chemistryHint"> = {}
): string {
  const runLevel = opts.chemistry ?? "auto";
  return JSON.stringify({ chemistry: runLevel === "auto" ? sample.chemistryHint ?? "auto" : runLevel });
}

/**
 * Fast pre-flight probe on dropped R1 FASTQ files using `twain-wasm`'s exact Rust detector.
 * Reads only the first record when an Illumina/AVITI/MGI header is present (or up to 500 reads
 * for stripped SRA headers) to report per-file platform, chemistry, and canonical `sequencing_run`.
 */
export async function probeFastqPairs(
  pairs: readonly MatchedFastqPair[],
  workerCount = 4,
  registry: ResolverRegistry = resolverRegistry,
  signal?: AbortSignal
): Promise<Record<string, FastqMeta>> {
  if (pairs.length === 0 || signal?.aborted) return {};
  const pool = new Pool(Math.min(Math.max(1, workerCount), pairs.length, 4));
  const onAbort = () => pool.terminate();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    // Probing is best-effort: a sample whose probe fails (including one whose provider needs the
    // user to re-authorise) is simply left out, and demux re-detects chemistry per file.
    const results = await dispatchWithResolvers({
      items: pairs.map(normalizePairInputs),
      concurrency: pool.workers.length,
      registry,
      purpose: "probe",
      signal,
      pauseOnUserGesture: false,
      isSampleFailure: () => true,
      inputsOf: (pair) => [pair.r1],
      run: async (pair, ctx) => {
        const reply = await pool.runOn(
          ctx.slot,
          { type: "probe_fastq", sample: pair.sample, r1: ctx.inputs[0]! },
          false,
          undefined,
          { freshPlan: ctx.freshPlan, signal: ctx.signal }
        );
        return [pair.sample, JSON.parse(String(reply.metaJson)) as FastqMeta] as const;
      },
    });
    return Object.fromEntries(results.flatMap((r) => (r.ok ? [r.value] : [])));
  } catch (err) {
    if (signal?.aborted) return {};
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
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

export { newRunId } from "../lib/runCheckpoint";

export interface ExecuteNewRunArgs {
  /** Minted by the caller (`newRunId()`); the saved record and every OPFS path use it. */
  runId: string;
  runName: string;
  /**
   * Every sample in staging order (the record's sample order). On a resume, samples `resume`
   * already completed or failed may be the checkpoint's stored pairs; the rest need live inputs.
   */
  pairs: ResumablePair[];
  panel: MergedPanelPayload;
  prior: PriorDbRecord | null;
  sampleMeta: Record<string, SampleMeta>;
  /** Sample-sheet layers that supplied `sampleMeta`, recorded on the run. */
  sampleSheetSources?: SampleSheetSourceRef[];
  options: RunOptions;
  signal?: AbortSignal;
  onProgress: (p: ActiveRunProgress) => void;
  /** Called with the paused state when a provider needs the user to re-authorise, and `null` on resume. */
  onPause?: (state: PausedState | null) => void;
  /** Defaults to the plug-in resolver directory. */
  resolvers?: ResolverRegistry;
  /**
   * The run's checkpoint. Patched after each sample's evidence lands or fails, flipped to `pass2`
   * before calibrate, and removed after the record is saved (before evidence is dropped). A write
   * that fails fails the run ("Couldn't save progress: …").
   */
  checkpoint?: RunCheckpointSink;
  /**
   * Continues a checkpointed run: completed samples aren't dispatched (their summaries, evidence and
   * provenance carry over), earlier failures stay failed, and earlier demux time is added. With
   * nothing left to dispatch the run goes straight to calibrate.
   */
  resume?: RunResume;
  /**
   * Soft stop (Pause). In Pass 1 no new samples are dispatched and in-flight ones finish (and are
   * checkpointed); in Pass 2 the run stops at once, since Pass 2 restarts from calibrate. Either way
   * the run returns `{ status: "paused" }` without saving a record. That includes a Pause while
   * outputs are being saved (`untilStopped`); only once the record itself is written is it ignored.
   */
  stopSignal?: AbortSignal;
  /**
   * `"completed-only"` (Cancel -> Call completed samples now, with `resume`): nothing is dispatched;
   * Pass 2 runs over the completed samples and every other sample is recorded in `failedSamples`
   * as `NOT_PROCESSED_MESSAGE` (`lib/runCancel.ts`).
   */
  subset?: "completed-only";
  /**
   * The SRA proxy base URL for the AWS ODP fast path; defaults to the build's `VITE_SRA_PROXY_URL`
   * (`sraProxyBaseUrl()`). `null` turns the fast path off.
   */
  sraProxyBaseUrl?: string | null;
  /** The run's fast-path switch (the ENA tab's "Fast download via AWS Open Data"). Default on. */
  sraFastPath?: boolean;
}

/** How `executeNewRun` ended: a saved record, or paused by `stopSignal` (the checkpoint holds the progress). */
export type NewRunOutcome = { status: "completed"; record: RunRecord } | { status: "paused" };

/** Thrown inside `executeNewRun` when a soft stop lands during Pass 2. */
class PausedInPass2 extends Error {}

/** Races `work` against the soft stop: rejects with `PausedInPass2` once `stop` fires. */
function untilStopped<T>(stop: AbortSignal | undefined, work: Promise<T>): Promise<T> {
  if (!stop) return work;
  return new Promise<T>((resolve, reject) => {
    const onStop = () => reject(new PausedInPass2());
    // Always observe `work`: once the pool is torn down it rejects, and that must not go unhandled.
    work.then(resolve, reject).finally(() => stop.removeEventListener("abort", onStop));
    if (stop.aborted) return onStop();
    stop.addEventListener("abort", onStop, { once: true });
  });
}

/** Runs a checkpoint write, turning its failure into a run failure with a clear message. */
async function saveProgress(write: (() => Promise<void>) | undefined): Promise<void> {
  if (!write) return;
  try {
    await write();
  } catch (err) {
    throw new Error(`Couldn't save progress: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function executeNewRun(args: ExecuteNewRunArgs): Promise<NewRunOutcome> {
  const { runId, runName, panel, prior, sampleMeta, options, signal, onProgress, checkpoint, resume, stopSignal } = args;
  const allPairs = args.pairs.map(normalizePairInputs);
  // A credential failure (`retryable`) is tried again; any other earlier failure stays failed.
  // Call completed samples now dispatches nothing, so there every earlier failure carries over.
  const carriedFailures = new Map(
    (resume?.failedSamples ?? [])
      .filter((f) => !f.retryable || args.subset === "completed-only")
      .map((f) => [f.sample, f.error])
  );
  const carriedDone = (sample: string) => !carriedFailures.has(sample) && Boolean(resume?.completed[sample]);
  if (args.subset === "completed-only") {
    for (const p of allPairs) {
      if (!carriedDone(p.sample) && !carriedFailures.has(p.sample)) carriedFailures.set(p.sample, NOT_PROCESSED_MESSAGE);
    }
  }
  // Carried failures aren't dispatched; they're merged back into `failedSamples` at the end.
  const candidatePairs = allPairs.filter((p) => !carriedFailures.has(p.sample));
  const pending: MatchedFastqPair[] = [];
  for (const p of candidatePairs) {
    if (carriedDone(p.sample)) continue;
    if (!isDispatchable(p)) throw new Error(`No FASTQ inputs for remaining sample ${p.sample}.`);
    pending.push(p);
  }
  const resumedFrom = resume
    ? { completed: candidatePairs.length - pending.length, total: allPairs.length }
    : undefined;
  const startedAt = Date.now();
  const tStart = performance.now();
  await requestPersistentStorage();

  const workerCount = Math.min(Math.max(1, options.workers), Math.max(1, candidatePairs.length));
  const pool = new Pool(workerCount);
  const onAbort = () => pool.terminate();
  signal?.addEventListener("abort", onAbort, { once: true });
  // Each remaining sample's transport: one ODP `.sra` through the proxy, or ENA FASTQ (ENA pairs only).
  const proxyBaseUrl = args.sraProxyBaseUrl === undefined ? sraProxyBaseUrl() : args.sraProxyBaseUrl;
  const transportContext = { proxyBaseUrl, fastPath: args.sraFastPath ?? true };
  // Opens after repeated proxy failures; kept in memory only, so a resumed run tries ODP again.
  const breaker = createFastPathBreaker();
  const transportOf = (item: Pick<DemuxItem, "pair" | "fallbackReason">) =>
    planTransport(item.pair, { ...transportContext, breakerOpen: breaker.open, fellBack: item.fallbackReason !== undefined });
  // Samples that can download at once under the per-origin limits (`workerCount` for local runs).
  // Pass 2 still uses the whole pool.
  const demuxWorkers = cappedConcurrency(
    pending.map((pair) => inputOrigins(transportInputs(pair, transportOf({ pair }), proxyBaseUrl))),
    workerCount,
    DOWNLOAD_ORIGIN_LIMITS
  );

  // A resume counts the carried samples' bytes as done, so the bar and ETA pick up where they were.
  const carriedPairs = candidatePairs.filter((p) => carriedDone(p.sample));
  const carriedBytes = carriedPairs.reduce((acc, p) => acc + p.totalBytes, 0);
  const carriedEvidenceBytes = carriedPairs.reduce((acc, p) => acc + resume!.completed[p.sample]!.demux.evidence_bytes, 0);
  const totalDemuxBytes = Math.max(1, carriedBytes + pending.reduce((acc, p) => acc + p.totalBytes, 0));
  const eta = new BatchEtaTracker({
    totalDemuxBytes,
    alreadyDone: { bytes: carriedBytes, samples: carriedPairs.length, evidenceBytes: carriedEvidenceBytes },
    sampleCount: candidatePairs.length,
    workerCount,
    demuxWorkerCount: demuxWorkers,
    hasPriorDb: Boolean(prior),
    runContam: options.contamination,
    runAnnotate: options.annotate,
  });

  const priorLabel = prior ? prior.name : "No prior";
  const telemetry = new LiveTelemetryCollector({
    samples: candidatePairs.map((p) => ({
      sample: p.sample,
      totalBytes: p.totalBytes,
      chemistrySource: chemistrySourceLabel({
        runChemistry: options.chemistry,
        inputSource: isRemoteFastq(p.r1) ? { provider: p.r1.kind, attributes: p.r1.sourceAttributes ?? {} } : undefined,
      }),
    })),
    sampleMeta,
    negativePatterns: options.negativePatterns,
    targetCount: panel.targetCount,
    locusToPool: panel.locusToPool,
    workerCount,
    startedAt,
    initialDemuxSummaries: candidatePairs.flatMap((p) =>
      carriedDone(p.sample) ? [resume!.completed[p.sample]!.demux] : []
    ),
  });

  let lastProgressEmitMs = 0;
  const emit = (
    phase: ActiveRunProgress["phase"],
    completed: number,
    total: number,
    percent: number,
    message: string,
    etaSeconds: number | null = null,
    demuxRateMBps: number | null = null,
    forceTrace = false
  ) => {
    const nowMs = Date.now();
    lastProgressEmitMs = nowMs;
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
      activeWorkers: phase === "demux" ? demuxWorkers : workerCount,
      peakWasmBytes: pool.peakWasmBytes,
      telemetry: telemetry.snapshot(nowMs, demuxRateMBps, forceTrace),
      ...(resumedFrom ? { resumed: resumedFrom } : {}),
    });
  };

  try {
    const demuxOptsJson = buildDemuxOptionsJson(options);
    const callOptsJson = buildCallOptionsJson(options);
    const contamOptsJson = buildContamOptionsJson(options);

    // 1. Demux + Pass 1 (LPT largest-first scheduling to avoid straggler tails, while
    // keeping canonical `pairs` sample order for downstream calibrate/call/outputs).
    const tDemux0 = performance.now();
    const pairs = candidatePairs;
    let demuxDone = candidatePairs.length - pending.length;
    let completedBytes = carriedBytes;
    let evidenceBytesSoFar = carriedEvidenceBytes;
    const inFlightBytes = new Float64Array(workerCount);
    const sumInFlight = () => {
      let s = 0;
      for (let i = 0; i < inFlightBytes.length; i++) s += inFlightBytes[i]!;
      return s;
    };

    const indexedScheduled: DemuxItem[] = pairs
      .map((pair, origIdx) => ({ pair, origIdx }))
      .filter((x): x is { pair: MatchedFastqPair; origIdx: number } => !carriedDone(x.pair.sample))
      .sort((a, b) => b.pair.totalBytes - a.pair.totalBytes);

    const demuxByOrigIdx = new Array<DemuxSummary | undefined>(pairs.length);
    // Per-mate `{ bytes, md5?, bytesVerified, md5Verified }` from each demux reply, by sample,
    // recorded on the run as input-source provenance.
    const mateVerification: Record<string, DemuxMateResult[]> = {};
    // How each ENA sample's reads arrived (and its `.sra` verification), by sample.
    const transports: Record<string, SampleTransportResult> = {};
    pairs.forEach((p, i) => {
      const done = carriedDone(p.sample) ? resume!.completed[p.sample] : undefined;
      if (!done) return;
      demuxByOrigIdx[i] = done.demux;
      if (done.mates) mateVerification[p.sample] = done.mates;
      if (done.transport) {
        transports[p.sample] = {
          transport: done.transport,
          ...(done.container ? { container: done.container } : {}),
          ...(done.fallbackReason ? { fallbackReason: done.fallbackReason } : {}),
        };
      }
    });

    if (indexedScheduled.length > 0) {
      const startSnap = eta.updateDemux({ bytesReadTotal: completedBytes, samplesDone: demuxDone, evidenceBytesSoFar });
      emit(
        "demux",
        demuxDone,
        pairs.length,
        startSnap.percent,
        resumedFrom
          ? `Resuming ${indexedScheduled.length} remaining samples across ${demuxWorkers} workers…`
          : `Starting ${pairs.length} samples across ${demuxWorkers} workers…`,
        null,
        0,
        true
      );
    }
    const registry = args.resolvers ?? resolverRegistry;
    const demuxResults = indexedScheduled.length === 0 ? [] : await dispatchWithResolvers({
      items: indexedScheduled,
      concurrency: workerCount,
      registry,
      purpose: "download",
      originLimits: DOWNLOAD_ORIGIN_LIMITS,
      signal,
      stopSignal,
      onPause: args.onPause,
      isSampleFailure: isRemoteFetchFailure,
      // Credentials that expired or were revoked mid-run aren't the sample's fault: a resume retries it.
      onItemFailed: ({ pair }, error) =>
        saveProgress(checkpoint && (() => checkpoint.patchFailed(pair.sample, error.message, isCredentialError(error)))),
      inputsOf: (item) => {
        if (item.transport === undefined) item.transport = transportOf(item);
        return transportInputs(item.pair, item.transport, proxyBaseUrl);
      },
      // A failed ODP attempt never fails the sample: it goes back to the front of the queue as ENA FASTQ.
      requeueWithFallback: (item, err) => {
        if (!(err instanceof OdpTransportError) || item.fallbackReason !== undefined) return false;
        item.fallbackReason = err.reason;
        item.transport = undefined;
        if (breaker.record(err.reason)) telemetry.noteFastPathOff();
        return true;
      },
      run: async (item, ctx) => {
        const { pair, origIdx } = item;
        const wi = ctx.slot;
        // The transport the inputs were prepared under (`inputsOf` planned it).
        const transport = item.transport ?? null;
        const odp = transport === "aws-odp-sra";
        telemetry.startDemux(pair.sample, wi, { transport, fallbackReason: item.fallbackReason, atMs: Date.now() });
        // Whatever ends an ODP worker request (bar an abort) is a fallback, even a failure outside the download.
        const asFallback = <V>(p: Promise<V>): Promise<V> =>
          !odp
            ? p
            : p.catch((err: unknown) => {
                if (err instanceof OdpTransportError || isAbortError(err) || ctx.signal.aborted) throw err;
                throw new OdpTransportError("sra-error", err instanceof Error ? err.message : String(err));
              });
        const spots = expectedSpots(pair);
        try {
          const reply = await asFallback(pool.runOn(
            wi,
            odp
              ? {
                  type: "demux-sra",
                  runId,
                  sample: pair.sample,
                  plan: ctx.inputs[0] as FetchPlan,
                  accession: enaPairRunAccession(pair)!,
                  ...(spots !== undefined ? { expectedSpots: spots } : {}),
                  ampliconInfo: panel.ampliconInfo,
                  referenceFasta: panel.referenceFasta,
                  optionsJson: buildDemuxOptionsJson(options, pair),
                }
              : {
                  type: "demux",
                  runId,
                  sample: pair.sample,
                  r1: ctx.inputs[0]!,
                  r2: ctx.inputs[1]!,
                  ampliconInfo: panel.ampliconInfo,
                  referenceFasta: panel.referenceFasta,
                  optionsJson: buildDemuxOptionsJson(options, pair),
                  ...(transport ? { transport } : {}),
                },
            true, // recycle worker if WASM linear memory exceeded 160 MB
            (p) => {
              const bytesRead = progressInPairBytes(p, pair.totalBytes);
              inFlightBytes[wi] = Math.min(pair.totalBytes, bytesRead);
              const nowMs = Date.now();
              telemetry.progressDemux(
                pair.sample,
                wi,
                bytesRead,
                p.wasmMemoryBytes,
                p.downloadBytes !== undefined
                  ? { downloadBytes: p.downloadBytes, downloading: p.downloading ?? true, atMs: nowMs }
                  : undefined
              );
              if (nowMs - lastProgressEmitMs < 150) return;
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
                `Streaming & merging (${demuxDone} / ${pairs.length} done · ${demuxWorkers} ${demuxWorkers === 1 ? "worker" : "workers"})`,
                snap.etaSeconds,
                snap.demuxRateMBps
              );
            },
            { freshPlan: ctx.freshPlan, signal: ctx.signal }
          ));
          const parsed = parseDemuxSummary(pair.sample, String(reply.summaryJson));
          const mates = Array.isArray(reply.mates) ? (reply.mates as DemuxMateResult[]) : undefined;
          const container = odp ? (reply.container as ContainerVerification) : undefined;
          if (odp) breaker.record(null);
          const arrived: SampleTransportResult | undefined = transport
            ? {
                transport,
                ...(container ? { container } : {}),
                ...(item.fallbackReason ? { fallbackReason: item.fallbackReason } : {}),
              }
            : undefined;
          // The worker replies only after the `.tpe1` is flushed, so "recorded" implies "on disk".
          await saveProgress(
            checkpoint &&
              (() =>
                checkpoint.patchCompleted(pair.sample, {
                  demux: parsed,
                  evidenceByteLength: Number(reply.evidenceByteLength ?? parsed.evidence_bytes),
                  ...(mates ? { mates } : {}),
                  ...(arrived ?? {}),
                }))
          );
          inFlightBytes[wi] = 0;
          completedBytes += pair.totalBytes;
          evidenceBytesSoFar += parsed.evidence_bytes;
          demuxDone += 1;
          telemetry.finishDemux(pair.sample, wi, parsed, Number(reply.wasmMemoryBytes ?? 0));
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
            `Streaming & merging (${demuxDone} / ${pairs.length} done · ${demuxWorkers} ${demuxWorkers === 1 ? "worker" : "workers"})`,
            snap.etaSeconds,
            snap.demuxRateMBps,
            demuxDone === pairs.length
          );
          demuxByOrigIdx[origIdx] = parsed;
          if (mates) mateVerification[pair.sample] = mates;
          if (arrived) transports[pair.sample] = arrived;
        } catch (err) {
          inFlightBytes[wi] = 0;
          telemetry.failDemux(pair.sample, wi);
          throw err;
        }
      },
    });
    if (demuxResults.some((r) => !r.ok && r.notRun)) {
      // Paused in Pass 1: finished and failed samples are already in the checkpoint.
      const elapsed = performance.now() - tDemux0 + (resume?.demuxElapsedMs ?? 0);
      await saveProgress(checkpoint && (() => checkpoint.setStage("demux", Math.round(elapsed))));
      return { status: "paused" };
    }
    const newFailures = new Map<string, string>();
    indexedScheduled.forEach(({ pair }, i) => {
      const r = demuxResults[i];
      if (r && !r.ok && r.error) newFailures.set(pair.sample, r.error.message);
    });
    // Earlier sessions' failures and this session's, in staging order.
    const failedSamples: FailedSample[] = allPairs.flatMap((p) => {
      const error = carriedFailures.get(p.sample) ?? newFailures.get(p.sample);
      return error === undefined ? [] : [{ sample: p.sample, error }];
    });
    const okIdx = pairs.flatMap((p, i) => (newFailures.has(p.sample) ? [] : [i]));
    if (okIdx.length === 0) {
      const first = failedSamples[0];
      throw new Error(
        first ? `Every sample failed to download: ${first.sample}: ${first.error}` : "This run has no samples."
      );
    }
    const keptPairs = okIdx.map((i) => pairs[i]!);
    const demuxSummaries = okIdx.map((i) => demuxByOrigIdx[i]!);
    const tDemux = performance.now() - tDemux0 + (resume?.demuxElapsedMs ?? 0);
    const inputSources = buildInputSources(keptPairs, mateVerification, registry, transports);

    throwIfAborted(signal);

    const sampleNames = keptPairs.map((p) => p.sample);
    const evidenceBytes = demuxSummaries.reduce((acc, s) => acc + s.evidence_bytes, 0);
    eta.finishDemux(evidenceBytes);
    await saveProgress(checkpoint && (() => checkpoint.setStage("pass2", Math.round(tDemux))));

    // 2. Calibrate (two-pass streaming from OPFS)
    const calSnap = eta.updatePass2({ phase: "calibrate" });
    telemetry.setSingleWorkerPhase("calibrate", "Error model", 0.35, 0);
    emit(
      "calibrate",
      0,
      1,
      calSnap.percent,
      "Calibrating run error model from OPFS evidence…",
      calSnap.etaSeconds,
      null,
      true
    );
    const tCal0 = performance.now();
    const calReply = await untilStopped(stopSignal, pool.runOn(0, {
      type: "calibrate",
      runId,
      runName,
      samples: sampleNames,
      minParent: options.minParent,
    }));
    const calibrationTsv = String(calReply.calibrationTsv);
    const tCal = performance.now() - tCal0;

    // 2b. Build compact, sample-ID-free Level-1 evidence bundle (`db_bundle.tsv`) so this run
    // can be used as an allele prior for future runs even if Pass-1 `.tpe1` cache is later pruned.
    telemetry.setSingleWorkerPhase("calibrate", "Prior bundle", 0.85, 0);
    const clinicalSamples = clinicalSamplesForBundle(
      sampleNames,
      sampleMeta,
      options.negativePatterns
    );
    const bundleReply = await untilStopped(stopSignal, pool.runOn(0, {
      type: "build_bundle",
      runId,
      runName,
      panelLabel: panel.selection.label,
      samples: clinicalSamples,
    }));
    const dbBundleTsv = String(bundleReply.bundleTsv);

    // 3..5 shared Pass 2 + Contam + Annotate; outputs are persisted below.
    const pass2 = await untilStopped(stopSignal, runPass2Stages({
      pool,
      eta,
      telemetry,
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
      inputSources,
      signal,
      emit,
    }));

    pass2.outputFiles.push({ fileName: "db_bundle.tsv", text: dbBundleTsv });

    const outputs = await untilStopped(stopSignal, persistRunOutputs(pool, runId, pass2.outputFiles, signal, (done, total, remS) => {
      const pct = Math.min(99, 95 + Math.round((done / Math.max(1, total)) * 4));
      telemetry.setSingleWorkerPhase("saving", `Outputs ${done}/${total}`, done / Math.max(1, total), 0);
      emit("saving", done, total, pct, `Saving compressed outputs (${done} / ${total})…`, remS);
    }));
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
      // A resumed run keeps when it was first started, and its total counts earlier sessions too.
      createdAt: resume?.createdAt ?? startedAt,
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
      ...(args.sampleSheetSources && args.sampleSheetSources.length > 0
        ? { sampleSheetSources: args.sampleSheetSources }
        : {}),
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
        total: Math.round(performance.now() - tStart + (resume?.demuxElapsedMs ?? 0)),
      },
      peakWasmMemoryBytes: pool.peakWasmBytes,
      recallCount: 0,
      telemetry: telemetry.snapshot(Date.now(), null, true),
    };
    if (failedSamples.length > 0) record.failedSamples = failedSamples;
    if (inputSources.length > 0) record.inputSources = inputSources;

    await saveRun(record);
    // Record saved -> checkpoint gone -> evidence dropped: every crash point lands in a state
    // startup recovery understands (a checkpoint next to a saved record is just cleaned up).
    await saveProgress(checkpoint && (() => checkpoint.remove()));
    if (!options.keepEvidence) {
      await deleteRunEvidence(runId);
    }
    emit("saving", 1, 1, 100, "Complete", 0);
    return { status: "completed", record };
  } catch (err) {
    // Pass 2 keeps nothing mid-way: the checkpoint already says `pass2`, so a resume restarts there.
    if (err instanceof PausedInPass2) return { status: "paused" };
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    pool.terminate();
    await deleteRunTempDownloads(runId);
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

/** Instant Pass-2 Re-call from cached OPFS `.tpe1` blobs and pinned `calibration.tsv` (zero re-demuxing). */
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
  const telemetry = new LiveTelemetryCollector({
    samples: run.sampleNames.map((sample) => ({
      sample,
      totalBytes: 0,
      chemistrySource: chemistrySourceLabel({
        runChemistry: run.options.chemistry,
        inputSource: run.inputSources?.find((src) => src.sample === sample),
      }),
    })),
    sampleMeta,
    negativePatterns: options.negativePatterns,
    targetCount: panel.targetCount,
    locusToPool: panel.locusToPool,
    workerCount,
    startedAt,
    isRecall: true,
    initialDemuxSummaries: run.demuxSummaries,
  });

  const emit = (
    phase: ActiveRunProgress["phase"],
    completed: number,
    total: number,
    percent: number,
    message: string,
    etaSeconds: number | null = null,
    demuxRateMBps: number | null = null,
    forceTrace = false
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
      demuxRateMBps,
      activeWorkers: workerCount,
      peakWasmBytes: pool.peakWasmBytes,
      telemetry: telemetry.snapshot(Date.now(), demuxRateMBps, forceTrace),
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
      telemetry,
      runId: run.id,
      runName: run.name,
      sampleNames: run.sampleNames,
      calibrationTsv,
      calibrationPinned: true,
      panel,
      prior,
      sampleMeta,
      options,
      // A re-call reuses the parent's Pass-1 evidence without demuxing again, so provenance keeps the
      // demux options that evidence came from.
      demuxOptsJson: buildDemuxOptionsJson(run.options),
      callOptsJson: buildCallOptionsJson(options),
      contamOptsJson: buildContamOptionsJson(options),
      // `...run` below carries the parent's input sources onto the re-call record too.
      inputSources: run.inputSources,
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
      telemetry.setSingleWorkerPhase("saving", `Outputs ${done}/${total}`, done / Math.max(1, total), 0);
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

    const recallSnap = telemetry.snapshot(Date.now(), null, true);
    const mergedTelemetry: LiveRunTelemetry = {
      ...recallSnap,
      funnel: run.qc.funnel,
      trace: run.telemetry?.trace && run.telemetry.trace.length > 0 ? run.telemetry.trace : recallSnap.trace,
      detectedChemistry: run.telemetry?.detectedChemistry ?? recallSnap.detectedChemistry,
      detectedPlatform: run.telemetry?.detectedPlatform ?? recallSnap.detectedPlatform,
    };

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
      // Chemistry is a demux option, and the re-call didn't demux again.
      options: { ...options, chemistry: run.options.chemistry },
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
      telemetry: mergedTelemetry,
    };

    await saveRun(updated);
    await invalidateQueryCache(run.id);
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
  telemetry: LiveTelemetryCollector;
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
  /** Recorded in `provenance.json` when present. */
  inputSources?: InputSourceRecord[];
  signal?: AbortSignal;
  emit: (
    phase: ActiveRunProgress["phase"],
    completed: number,
    total: number,
    percent: number,
    message: string,
    etaSeconds?: number | null,
    demuxRateMBps?: number | null,
    forceTrace?: boolean
  ) => void;
}) {
  const {
    pool,
    eta,
    telemetry,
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

  // Prepare WasmCaller once per active worker (each reads the prior DB straight from OPFS)
  const activeWorkers = Math.min(pool.workers.length, Math.max(1, sampleNames.length));
  const callerKey = `${runId}:${prior?.contentHash ?? "none"}:${callOptsJson}:${calibrationTsv.length}`;

  const prepSnap = eta.updatePass2({ phase: "call", calledDone: 0 });
  emit(
    "call",
    0,
    sampleNames.length,
    prepSnap.percent,
    prior ? `Loading prior (${prior.name}) into workers…` : "Initializing calibrated caller…",
    prepSnap.etaSeconds,
    null,
    true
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
  let lastCallEmitMs = 0;
  const perSample = await pool.mapParallel(sampleNames, signal, async (sample, _idx, wi) => {
    const density = sampleMeta[sample]?.density ?? null;
    telemetry.startCall(sample, wi);
    const reply = await pool.runOn(wi, {
      type: "call_sample",
      runId,
      sample,
      density,
    });
    const callsRows = String(reply.callsRows);
    const summary = JSON.parse(String(reply.summaryJson)) as CallSummary;
    calledDone += 1;
    telemetry.finishCall(
      sample,
      wi,
      summary,
      headers.calls,
      callsRows,
      Number(reply.wasmMemoryBytes ?? 0)
    );
    const nowMs = Date.now();
    if (nowMs - lastCallEmitMs >= 80 || calledDone === sampleNames.length || calledDone <= activeWorkers) {
      lastCallEmitMs = nowMs;
      const snap = eta.updatePass2({ phase: "call", calledDone });
      emit(
        "call",
        calledDone,
        sampleNames.length,
        snap.percent,
        `Calling haplotypes (${calledDone} / ${sampleNames.length})`,
        snap.etaSeconds,
        null,
        calledDone === sampleNames.length
      );
    }
    return {
      clustersRows: String(reply.clustersRows),
      callsRows,
      sampleRow: String(reply.sampleRow),
      summary,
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

  let contamSummary: ContamSummary | null = null;
  let tContam = 0;
  if (options.contamination) {
    const snap = eta.updatePass2({ phase: "contam" });
    telemetry.setSingleWorkerPhase("contam", "Cross-talk", 0.5, 0);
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

  // Rich canonical annotation + amino-acid / resistance marker calls + MAD4HatTeR-like projection
  let tAnnot = 0;
  if (options.annotate) {
    const snap = eta.updatePass2({ phase: "annotate" });
    telemetry.setSingleWorkerPhase("annotate", "Reference align & variants", 0.5, 0);
    emit("annotate", 0, 1, snap.percent, "Annotating haplotypes & resistance markers…", snap.etaSeconds);
    const t0 = performance.now();
    const richReply = await pool.runOn(0, {
      type: "annotate_rich",
      callsTsv: finalCallsTsv,
      referenceFasta: panel.referenceFasta,
      ampliconInfo: panel.ampliconInfo,
      markersTsv: panel.markersTsv ?? null,
      cdsTsv: panel.cdsTsv ?? null,
      optionsJson: "{}",
    });
    const haplotypesTsv = String(richReply.haplotypesTsv);
    const allelesTsv = String(richReply.allelesTsv);
    const aaCallsTsv = String(richReply.aaCallsTsv ?? "");
    const aaHaplotypesTsv = String(richReply.aaHaplotypesTsv ?? "");
    const aaVariantsTsv = String(richReply.aaVariantsTsv ?? "");

    outputFiles.push(
      { fileName: "haplotypes.tsv", text: haplotypesTsv },
      { fileName: "alleles.tsv", text: allelesTsv }
    );

    if (aaCallsTsv.trim().length > 0) {
      outputFiles.push({ fileName: "aa_calls.tsv", text: aaCallsTsv });
      if (aaHaplotypesTsv.trim().length > 0) {
        outputFiles.push({ fileName: "aa_haplotypes.tsv", text: aaHaplotypesTsv });
      }
      if (aaVariantsTsv.trim().length > 0) {
        outputFiles.push({ fileName: "aa_variants.tsv", text: aaVariantsTsv });
      }
      const resReply = await pool.runOn(0, {
        type: "project_resistance",
        aaCallsTsv,
        policyJson: STANDARD_RESISTANCE_POLICY_JSON,
      });
      outputFiles.push({ fileName: "resistance_summary.tsv", text: String(resReply.primaryTsv) });
    }
    tAnnot = performance.now() - t0;
  }

  // Provenance JSON (canonical deterministic record shared with native twain). The web app never
  // runs v1 TRF/homopolymer N-masking, so v1 `annotate` / `trf_mask` are always omitted; when
  // `options.annotate` ran, the rich canonical annotation is recorded as `richAnnotateJson`.
  const richAnnotateJson = options.annotate
    ? JSON.stringify({
        markers_tsv: panel.markersTsv ?? null,
        cds_tsv: panel.cdsTsv ?? null,
        default_projection: "on_demand",
        markers_schema_version: 2,
      })
    : null;
  const provReply = await pool.runOn(0, {
    type: "provenance",
    runName,
    ampliconInfo: panel.ampliconInfo,
    referenceFasta: panel.referenceFasta,
    trfMaskFasta: null,
    densitiesCanonical: canonicalDensities(sampleMeta),
    calibrationTsv,
    calibrationPinned,
    priorContentHash: prior?.contentHash ?? null,
    demuxOptionsJson: demuxOptsJson,
    callOptionsJson: callOptsJson,
    contamEnabled: options.contamination,
    contamOptionsJson: options.contamination ? contamOptsJson : null,
    annotateEnabled: false,
    annotateOptionsJson: null,
    inputSourcesJson: inputSourcesProvenanceJson(args.inputSources),
    richAnnotateJson,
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
  // Largest files first, in parallel across workers (sync OPFS handles + streaming gzip)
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

export interface ExportReportJson {
  input_rows: number;
  dropped_aln_status: number;
  dropped_by_flag: Record<string, number>;
  dropped_by_metric?: Record<string, number>;
  surviving_pre_collapse_rows: number;
  collapsed_rows: number;
  dropped_min_reads: number;
  dropped_min_share: number;
  dropped_min_locus_reads: number;
  output_rows: number;
  unknown_flags: Record<string, number>;
}

export interface ExportColumnSpec {
  source: string;
  header?: string;
}

export interface ProjectRunOptions {
  dataset: "alleles" | "resistance";
  collapse: "core" | "exact" | "masked";
  preset?: "default" | "strict" | "none";
  allowedAlnStatus?: string[];
  keepJunction?: boolean;
  /** Explicit caller flag tokens to drop (overrides preset default when provided). */
  dropFlags?: string[];
  /** In Core / Masked mode, drop `stutter`-flagged rows that don't merge into any non-stutter allele. */
  dropUncollapsedStutter?: boolean;
  /** Minimum post-collapse reads per allele (overrides preset default when provided). */
  minReads?: number;
  /** Minimum post-collapse within-sample locus share 0..1 (overrides preset default when provided). */
  minShare?: number;
  /** Minimum total surviving reads per sample×locus (overrides preset default when provided). */
  minLocusReads?: number;
  /** Optional quantitative pre-collapse thresholds (allele tables). */
  minAlnIdentity?: number | null;
  minAlnScore?: number | null;
  maxLog10Tail?: number | null;
  maxChimeraScore?: number | null;
  maxCrosstalkP?: number | null;
  maxPlateMatchFrac?: number | null;
  maxDamageDelta?: number | null;
  maxSingleReadRatio?: number | null;
  maxStutterRate?: number | null;
  /** Optional N-masking parameters (used when `collapse === "masked"`). */
  maskTandemRepeats?: boolean;
  homopolymerThreshold?: number | null;
  /** Optional custom ordered columns (with optional header aliases). May include `meta:<key>`. */
  columns?: ExportColumnSpec[];
  /** Resistance output format (default `"summary"`). */
  resistanceFormat?: ResistanceExportFormat;
  /** Resistance calling policy fields (forwarded when `dataset === "resistance"`). */
  overlapResolution?: OverlapResolution;
  upstreamFsHandling?: UpstreamFsHandling;
  structuralVariantHandling?: StructuralVariantHandling;
  discordanceAction?: DiscordanceAction;
  wsafDivergenceWarn?: number | null;
  pigeonholeMinCis?: number | null;
  profileDenominator?: ProfileDenominator;
  /** Optional marker category filter applied to resistance `summary` and `allele_prev` outputs. */
  categories?: MarkerCategory[];
  /** Optional universe & cohort metadata forwarded to `queryProjectResistance`. */
  universe?: ResistanceUniverse | null;
  cohort?: ResistanceCohortConfig | null;
  /** Optional warm-worker request cancellation / latest-wins channel. */
  signal?: AbortSignal;
  channel?: string;
}

export interface ProjectRunResult {
  primaryTsv: string;
  uncollapsedTsv: string;
  report: ExportReportJson | null;
}

function buildFilterPolicyJson(opts: ProjectRunOptions, rustColumns?: ExportColumnSpec[]): string {
  // Send explicit filter fields whenever provided; omitted fields fall back to Rust's
  // `FilterPolicy::from_json_with_preset_defaults`.
  const payload: Record<string, unknown> = {
    collapse: opts.collapse === "exact" ? "exact" : opts.collapse === "masked" ? "masked" : "core",
  };
  if (opts.preset !== undefined) {
    payload.preset = opts.preset;
  }
  if (opts.allowedAlnStatus !== undefined) {
    payload.allowed_aln_status = opts.allowedAlnStatus;
  } else if (opts.keepJunction !== undefined) {
    payload.keep_junction = Boolean(opts.keepJunction);
  }
  if (opts.dropFlags !== undefined) {
    payload.drop_flags = opts.dropFlags;
  }
  if (opts.dropUncollapsedStutter !== undefined) {
    payload.drop_uncollapsed_stutter = opts.dropUncollapsedStutter;
  }
  if (opts.minReads !== undefined) {
    payload.min_reads = Math.max(0, Math.floor(opts.minReads));
  }
  if (opts.minShare !== undefined) {
    payload.min_share = Math.max(0, Math.min(1, opts.minShare));
  }
  if (opts.minLocusReads !== undefined) {
    payload.min_locus_reads = Math.max(0, Math.floor(opts.minLocusReads));
  }
  if (opts.minAlnIdentity != null) payload.min_aln_identity = opts.minAlnIdentity;
  if (opts.minAlnScore != null) payload.min_aln_score = opts.minAlnScore;
  if (opts.maxLog10Tail != null) payload.max_log10_tail = opts.maxLog10Tail;
  if (opts.maxChimeraScore != null) payload.max_chimera_score = opts.maxChimeraScore;
  if (opts.maxCrosstalkP != null) payload.max_crosstalk_p = opts.maxCrosstalkP;
  if (opts.maxPlateMatchFrac != null) payload.max_plate_match_frac = opts.maxPlateMatchFrac;
  if (opts.maxDamageDelta != null) payload.max_damage_delta = opts.maxDamageDelta;
  if (opts.maxSingleReadRatio != null) payload.max_single_read_ratio = opts.maxSingleReadRatio;
  if (opts.maxStutterRate != null) payload.max_stutter_rate = opts.maxStutterRate;
  if (opts.maskTandemRepeats !== undefined) payload.mask_tandem_repeats = opts.maskTandemRepeats;
  if (opts.homopolymerThreshold !== undefined) {
    payload.homopolymer_threshold =
      opts.homopolymerThreshold != null && opts.homopolymerThreshold > 0
        ? Math.floor(opts.homopolymerThreshold)
        : null;
  }
  if (opts.dataset === "resistance") {
    if (opts.overlapResolution !== undefined) payload.overlap_strategy = opts.overlapResolution;
    if (opts.upstreamFsHandling !== undefined) payload.upstream_fs_handling = opts.upstreamFsHandling;
    if (opts.structuralVariantHandling !== undefined) {
      payload.structural_variant_handling = opts.structuralVariantHandling;
    }
    if (opts.discordanceAction !== undefined) payload.discordance_action = opts.discordanceAction;
    if (opts.wsafDivergenceWarn !== undefined) payload.wsaf_divergence_warn = opts.wsafDivergenceWarn;
    if (opts.pigeonholeMinCis !== undefined) payload.pigeonhole_min_cis = opts.pigeonholeMinCis;
    if (opts.profileDenominator !== undefined) payload.profile_denominator = opts.profileDenominator;
    if (Array.isArray(opts.categories) && opts.categories.length > 0) {
      payload.categories = [...opts.categories];
    }
  }
  const cols = rustColumns ?? opts.columns;
  if (cols && cols.length > 0) {
    payload.columns = cols.map((c) => ({
      source: c.source,
      header: c.header?.trim() ? c.header.trim() : null,
    }));
  }
  return JSON.stringify(payload);
}

const EXPORT_ROLE_MAP: Record<SampleQcRow["role"], ResistanceSampleContext["role"]> = {
  sample: "clinical",
  pos: "positive",
  neg: "negative",
};

/**
 * Builds the `ResistanceUniverse` and `ResistanceCohortConfig` for resistance exports,
 * honoring `cohortScope`, active `brushedSamples`, and `Group by` stratification.
 */
export function buildResistanceExportCohort(params: {
  samples: readonly (Pick<SampleQcRow, "sample" | "role" | "status"> & { strain?: string })[];
  sampleMeta: Readonly<Record<string, SampleMeta | undefined>>;
  cohortScope: CohortScope;
  brushedSamples?: ReadonlySet<string> | null;
  groupBy?: string | null;
}): { universe: ResistanceUniverse; cohort: ResistanceCohortConfig } {
  const hasBrush = Boolean(params.brushedSamples && params.brushedSamples.size > 0);
  const ctx: Record<string, ResistanceSampleContext> = {};
  for (const s of params.samples) {
    const meta = params.sampleMeta[s.sample];
    const qcPass =
      params.cohortScope === "pass_warn_clinical"
        ? s.status === "pass" || s.status === "warn"
        : s.status === "pass";
    const qcStatus: ResistanceSampleContext["qc_status"] =
      s.status === "pass" || s.status === "pos-ok" || s.status === "neg-ok"
        ? "pass"
        : s.status === "warn" || s.status === "pos-warn"
          ? "warn"
          : "fail";
    const entry: ResistanceSampleContext = {
      role: EXPORT_ROLE_MAP[s.role],
      qc_pass: qcPass,
      qc_status: qcStatus,
    };
    if (hasBrush) entry.brushed = params.brushedSamples!.has(s.sample);
    const strain = s.strain || meta?.strain || (s.role === "pos" ? detectRoleFromName(s.sample).strain : undefined);
    if (strain) entry.strain = strain;
    if (meta?.plate) entry.plate = meta.plate;
    if (meta?.well) entry.well = meta.well;
    if (meta?.project) entry.project = meta.project;
    if (meta?.attributes && Object.keys(meta.attributes).length > 0) {
      entry.attributes = { ...meta.attributes };
    }
    ctx[s.sample] = entry;
  }
  const stratifyBy = params.groupBy
    ? params.groupBy.startsWith("attributes.")
      ? params.groupBy.slice("attributes.".length)
      : params.groupBy
    : null;
  return {
    universe: { samples: params.samples.map((s) => s.sample), markers: [] },
    cohort: {
      samples: ctx,
      stratify_by: stratifyBy,
      exclude_qc_fail: params.cohortScope !== "all_clinical",
      controls: "separate",
      scope: hasBrush ? "brushed" : "all",
    },
  };
}

/**
 * Re-annotates an already completed run directly from its saved `calls.tsv` in OPFS (~1–2s),
 * producing canonical `haplotypes.tsv`, `alleles.tsv`, `aa_calls.tsv`, `aa_haplotypes.tsv`,
 * `aa_variants.tsv`, and `resistance_summary.tsv` without re-running Pass 1 or Pass 2.
 */
export async function executeReannotateRun(
  run: RunRecord,
  panel: MergedPanelPayload
): Promise<RunRecord> {
  const callsEntry = run.outputs.find((o) => o.fileName === "calls.tsv");
  if (!callsEntry) {
    throw new Error("calls.tsv not found in local run outputs.");
  }
  const callsTsv = await readRunOutputText(run.id, callsEntry.opfsKey);
  const pool = new Pool(1);
  try {
    const t0 = performance.now();
    const richReply = await pool.runOn(0, {
      type: "annotate_rich",
      callsTsv,
      referenceFasta: panel.referenceFasta,
      ampliconInfo: panel.ampliconInfo,
      markersTsv: panel.markersTsv ?? null,
      cdsTsv: panel.cdsTsv ?? null,
      optionsJson: "{}",
    });
    const haplotypesTsv = String(richReply.haplotypesTsv);
    const allelesTsv = String(richReply.allelesTsv);
    const aaCallsTsv = String(richReply.aaCallsTsv ?? "");
    const aaHaplotypesTsv = String(richReply.aaHaplotypesTsv ?? "");
    const aaVariantsTsv = String(richReply.aaVariantsTsv ?? "");

    const filesToSave: Array<{ fileName: string; text: string }> = [
      { fileName: "haplotypes.tsv", text: haplotypesTsv },
      { fileName: "alleles.tsv", text: allelesTsv },
    ];

    if (aaCallsTsv.trim().length > 0) {
      filesToSave.push({ fileName: "aa_calls.tsv", text: aaCallsTsv });
      if (aaHaplotypesTsv.trim().length > 0) {
        filesToSave.push({ fileName: "aa_haplotypes.tsv", text: aaHaplotypesTsv });
      }
      if (aaVariantsTsv.trim().length > 0) {
        filesToSave.push({ fileName: "aa_variants.tsv", text: aaVariantsTsv });
      }
      const resReply = await pool.runOn(0, {
        type: "project_resistance",
        aaCallsTsv,
        policyJson: STANDARD_RESISTANCE_POLICY_JSON,
      });
      filesToSave.push({ fileName: "resistance_summary.tsv", text: String(resReply.primaryTsv) });
    }

    // Update provenance.json if present so it truthfully reflects rich annotation (not v1 masking).
    const provEntry = run.outputs.find((o) => o.fileName === "provenance.json");
    if (provEntry) {
      try {
        const rawProv = JSON.parse(await readRunOutputText(run.id, provEntry.opfsKey)) as Record<string, unknown>;
        if (rawProv && typeof rawProv === "object") {
          rawProv.annotate = null;
          if (rawProv.inputs && typeof rawProv.inputs === "object") {
            (rawProv.inputs as Record<string, unknown>).trf_mask = null;
          }
          rawProv.rich_annotate = {
            input: "calls.tsv",
            default_projection: "on_demand",
            has_markers: Boolean(panel.markersTsv),
            has_cds: Boolean(panel.cdsTsv),
            markers_schema_version: 2,
          };
          filesToSave.push({ fileName: "provenance.json", text: JSON.stringify(rawProv, null, 2) + "\n" });
        }
      } catch {
      }
    }

    const saved = await persistRunOutputs(pool, run.id, filesToSave, undefined, () => {});
    const savedByName = new Map(saved.map((s) => [s.fileName, s]));
    // Drop stale v1/pre-projected allele_data files and stale AA outputs when panel has no markers.
    const dropStale = new Set<string>([
      "masked.alignments.txt",
      "filtered.alignments.txt",
      "allele_data.txt",
      "allele_data_collapsed.txt",
    ]);
    if (aaCallsTsv.trim().length === 0) {
      for (const f of ["aa_calls.tsv", "aa_haplotypes.tsv", "aa_variants.tsv", "resistance_summary.tsv"]) {
        dropStale.add(f);
      }
    }
    // Preserve original file ordering for replaced entries; append newly added files at the end.
    const mergedOutputs: RunOutputIndex[] = [];
    const seen = new Set<string>();
    for (const o of run.outputs) {
      if (dropStale.has(o.fileName) && !savedByName.has(o.fileName)) continue;
      const replacement = savedByName.get(o.fileName);
      mergedOutputs.push(replacement ?? o);
      seen.add(o.fileName);
    }
    for (const s of saved) {
      if (!seen.has(s.fileName)) mergedOutputs.push(s);
    }
    const updated: RunRecord = {
      ...run,
      outputs: mergedOutputs,
      timingsMs: {
        ...run.timingsMs,
        annotate: Math.round(performance.now() - t0),
      },
    };
    await saveRun(updated);
    await invalidateQueryCache(run.id);
    return updated;
  } finally {
    pool.terminate();
  }
}

/**
 * Pure, on-demand projection of saved canonical outputs (`alleles.tsv`, `haplotypes.tsv`,
 * `aa_calls.tsv`) into filtered allele tables (Core, Exact, or MAD4HatTeR Masked) or
 * drug-resistance summaries.
 */
export async function projectRunExport(
  run: RunRecord,
  panel: MergedPanelPayload | null,
  opts: ProjectRunOptions
): Promise<ProjectRunResult> {
  if (opts.dataset === "alleles" && opts.collapse === "masked" && !panel) {
    throw new Error("Panel reference FASTA is required for Masked allele export.");
  }

  const format: ResistanceExportFormat = opts.resistanceFormat ?? "summary";
  const supportsCustomCols = opts.dataset === "alleles" || format === "summary";
  const requestedCols = supportsCustomCols ? opts.columns : undefined;
  const hasMetaCols = Boolean(requestedCols?.some((c) => isSampleMetaColumn(c.source)));

  let rustCols: ExportColumnSpec[] | undefined = requestedCols;
  let injectedSample = false;

  if (supportsCustomCols && requestedCols && requestedCols.length > 0 && hasMetaCols) {
    rustCols = requestedCols.filter((c) => !isSampleMetaColumn(c.source));
    if (!rustCols.some((c) => c.source === "sample")) {
      rustCols.unshift({ source: "sample" });
      injectedSample = true;
    }
  }

  const policyJson = buildFilterPolicyJson(opts, supportsCustomCols ? rustCols : []);
  const reqOpts = { signal: opts.signal, channel: opts.channel };

  let res: ProjectRunResult;
  if (opts.dataset === "resistance") {
    res = await queryProjectResistance(run, { policyJson }, format, {
      ...reqOpts,
      universe: opts.universe,
      cohort: opts.cohort,
    });
  } else {
    res = await queryProjectAlleles(
      run,
      { policyJson, referenceFasta: panel?.referenceFasta ?? null, trfMaskFasta: panel?.trfMaskFasta ?? null },
      reqOpts
    );
  }

  let primaryTsv = res.primaryTsv;
  let uncollapsedTsv = res.uncollapsedTsv;
  const report = res.report;

  if (hasMetaCols && requestedCols) {
    const injectedIdx = injectedSample ? 0 : undefined;
    primaryTsv = spliceSampleMetaColumns(primaryTsv, requestedCols, run.sampleMeta ?? {}, injectedIdx);
    if (uncollapsedTsv) {
      uncollapsedTsv = spliceSampleMetaColumns(uncollapsedTsv, requestedCols, run.sampleMeta ?? {}, injectedIdx);
    }
  }

  return { primaryTsv, uncollapsedTsv, report };
}
