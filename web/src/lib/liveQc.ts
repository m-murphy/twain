import { SlidingRate } from "./downloadRate";
import { detectRoleFromName } from "./fastqMatch";
import type { OdpFailureReason, SampleTransport } from "./sraTransport";
import { median, naturalCompare } from "./qc";
import { DEFAULT_QC_THRESHOLDS, type QcThresholds } from "./qcThresholds";
import type {
  CallSummary,
  DemuxSummary,
  FunnelTotals,
  LivePoolStat,
  LiveRunTelemetry,
  LiveSampleTelemetry,
  LiveTracePoint,
  LiveWorkerSlot,
  SampleMeta,
} from "../types";

export interface SampleCallsQuickStats {
  medianDepth: number;
  poolCovered: Record<string, number>;
  poolMedianDepth: Record<string, number>;
}

/**
 * Parses a single sample's `callsRows` (from `WasmCaller.call_sample`) to extract its
 * median per-locus read depth and per-pool coverage/depth, matching `qc.ts` semantics
 * (reads summed per locus across alleles).
 */
export function parseSampleCallsStats(
  callsHeader: string,
  callsRows: string,
  locusToPool: Record<string, string>
): SampleCallsQuickStats {
  if (!callsRows) {
    return { medianDepth: 0, poolCovered: {}, poolMedianDepth: {} };
  }
  const hdr = callsHeader.trim().split("\t");
  const iLocus = hdr.indexOf("locus") >= 0 ? hdr.indexOf("locus") : 1;
  const iReads = hdr.indexOf("reads") >= 0 ? hdr.indexOf("reads") : 3;

  const locusDepth = new Map<string, number>();
  const lines = callsRows.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = line.split("\t");
    const locus = cols[iLocus];
    if (!locus) continue;
    const reads = Number(cols[iReads] ?? 0);
    if (!Number.isFinite(reads)) continue;
    locusDepth.set(locus, (locusDepth.get(locus) ?? 0) + reads);
  }

  if (locusDepth.size === 0) {
    return { medianDepth: 0, poolCovered: {}, poolMedianDepth: {} };
  }

  const allDepths = Array.from(locusDepth.values());
  const medDepth = Math.round(median(allDepths));

  const poolDepths = new Map<string, number[]>();
  for (const [locus, depth] of locusDepth.entries()) {
    const pool = locusToPool[locus];
    if (!pool) continue;
    let arr = poolDepths.get(pool);
    if (!arr) {
      arr = [];
      poolDepths.set(pool, arr);
    }
    arr.push(depth);
  }

  const poolCovered: Record<string, number> = {};
  const poolMedianDepth: Record<string, number> = {};
  for (const [pool, depths] of poolDepths.entries()) {
    poolCovered[pool] = depths.length;
    poolMedianDepth[pool] = Math.round(median(depths));
  }

  return { medianDepth: medDepth, poolCovered, poolMedianDepth };
}

/** How a sample's current attempt is downloading (`startDemux`). */
export interface DemuxAttemptInfo {
  transport?: SampleTransport | null;
  /** The sample already fell back to ENA FASTQ: why. */
  fallbackReason?: OdpFailureReason;
  /** When the attempt started (the download rate's zero point). */
  atMs?: number;
}

/** A worker progress message's download fields (`progressDemux`). */
export interface DemuxDownloadProgress {
  /** Raw bytes received so far by the current attempt. */
  downloadBytes: number;
  /** Still downloading (false once the worker reads the file back to demux it). */
  downloading: boolean;
  atMs: number;
}

export interface LiveTelemetryCollectorArgs {
  samples: Array<{ sample: string; totalBytes: number; chemistrySource?: string }>;
  sampleMeta: Record<string, SampleMeta>;
  negativePatterns: string[];
  targetCount: number;
  locusToPool: Record<string, string>;
  workerCount: number;
  startedAt: number;
  isRecall?: boolean;
  initialDemuxSummaries?: DemuxSummary[];
}

const MAX_TRACE_POINTS = 180;
const TRACE_SAMPLE_INTERVAL_MS = 350;

export class LiveTelemetryCollector {
  private readonly targetCount: number;
  private readonly locusToPool: Record<string, string>;
  private readonly poolNames: string[];
  private readonly poolLociTotal: Record<string, number>;
  private readonly startedAt: number;
  private readonly isRecall: boolean;

  private readonly sampleMap = new Map<string, LiveSampleTelemetry>();
  private readonly sampleOrder: LiveSampleTelemetry[] = [];
  private readonly workers: LiveWorkerSlot[];
  private readonly funnel: FunnelTotals = {
    input: 0,
    kept: 0,
    noPrimer: 0,
    primerDimers: 0,
    primerMismatch: 0,
    shortOrPhix: 0,
    lowQuality: 0,
    unmerged: 0,
  };
  private readonly trace: LiveTracePoint[] = [];

  private readonly poolCovSum = new Map<string, number>();
  private readonly poolDepthSamples = new Map<string, number[]>();
  private calledNonNegCount = 0;

  private demuxDone = 0;
  private callDone = 0;
  private finishedDemuxBytes = 0;
  private finishedDemuxInputPairs = 0;
  private finishedDemuxKeptPairs = 0;
  private detectedChemistry: string | null = null;
  private detectedPlatform: string | null = null;
  private lastCompletedSample: string | null = null;
  private lastTraceMs = -Infinity;
  /** Per in-flight sample: its current attempt's download rate and whether it is still downloading. */
  private readonly downloads = new Map<string, { rate: SlidingRate; bytes: number; downloading: boolean }>();
  /** Every byte any attempt received (bytes taken back from failed attempts aren't subtracted). */
  private readonly runDownload = new SlidingRate();
  private runDownloadBytes = 0;
  private fastPathOff = false;

  constructor(args: LiveTelemetryCollectorArgs) {
    this.targetCount = Math.max(1, args.targetCount);
    this.locusToPool = args.locusToPool;
    this.startedAt = args.startedAt;
    this.isRecall = Boolean(args.isRecall);

    const poolCounts = new Map<string, number>();
    for (const pool of Object.values(args.locusToPool)) {
      if (!pool) continue;
      poolCounts.set(pool, (poolCounts.get(pool) ?? 0) + 1);
    }
    this.poolNames = Array.from(poolCounts.keys()).sort(naturalCompare);
    this.poolLociTotal = Object.fromEntries(poolCounts.entries());
    for (const pool of this.poolNames) {
      this.poolCovSum.set(pool, 0);
      this.poolDepthSamples.set(pool, []);
    }

    for (const item of args.samples) {
      const meta = args.sampleMeta[item.sample];
      const role = meta?.role ?? detectRoleFromName(item.sample, args.negativePatterns).role;
      const entry: LiveSampleTelemetry = {
        sample: item.sample,
        role,
        plate: meta?.plate,
        well: meta?.well,
        totalBytes: Math.max(0, item.totalBytes),
        bytesRead: 0,
        stage: "queued",
        workerIdx: null,
      };
      if (item.chemistrySource) entry.chemistrySource = item.chemistrySource;
      this.sampleMap.set(item.sample, entry);
      this.sampleOrder.push(entry);
    }

    this.workers = Array.from({ length: Math.max(1, args.workerCount) }, (_, wi) => ({
      workerIdx: wi,
      sample: null,
      phase: "idle",
      progress: 0,
      wasmBytes: 0,
    }));

    if (args.initialDemuxSummaries && args.initialDemuxSummaries.length > 0) {
      for (const s of args.initialDemuxSummaries) {
        this.applyDemuxSummary(s);
      }
    }
  }

  private applyDemuxSummary(summary: DemuxSummary): void {
    const entry = this.sampleMap.get(summary.sample);
    if (!entry) return;
    const kept = summary.pairs_merged + summary.pairs_joined;
    entry.stage = "demuxed";
    entry.workerIdx = null;
    entry.bytesRead = entry.totalBytes;
    entry.inputPairs = summary.input_pairs;
    entry.keptPairs = kept;
    entry.mergeRate = summary.input_pairs > 0 ? kept / summary.input_pairs : 0;
    entry.lociWithReads = summary.loci_with_reads;
    entry.chemistry = summary.nextseq_used ? "2-colour" : "4-colour";

    this.demuxDone += 1;
    this.finishedDemuxBytes += entry.totalBytes;
    this.finishedDemuxInputPairs += summary.input_pairs;
    this.finishedDemuxKeptPairs += kept;

    this.funnel.input += summary.input_pairs;
    this.funnel.kept += kept;
    this.funnel.noPrimer += summary.dropped_no_fwd_primer + summary.dropped_no_rev_primer;
    this.funnel.primerDimers += summary.dropped_primer_dimer ?? 0;
    this.funnel.primerMismatch += summary.dropped_mismatched_primers + summary.dropped_ambiguous_primer;
    this.funnel.shortOrPhix += summary.dropped_short + summary.dropped_phix;
    this.funnel.lowQuality += summary.pairs_dropped_ee + summary.pairs_dropped_n;
    this.funnel.unmerged += summary.pairs_dropped_short + summary.pairs_dropped_overlap;

    if (!this.detectedChemistry) {
      this.detectedChemistry = summary.nextseq_used ? "2-colour" : "4-colour";
    }
    if (!this.detectedPlatform && summary.platform) {
      this.detectedPlatform = summary.platform;
    }
  }

  startDemux(sample: string, workerIdx: number, attempt: DemuxAttemptInfo = {}): void {
    const entry = this.sampleMap.get(sample);
    if (entry) {
      entry.stage = "demuxing";
      entry.workerIdx = workerIdx;
      entry.bytesRead = 0;
      entry.downloadBytes = 0;
      if (attempt.transport) entry.transport = attempt.transport;
      else delete entry.transport;
      if (attempt.fallbackReason) entry.fallbackReason = attempt.fallbackReason;
      else delete entry.fallbackReason;
    }
    const rate = new SlidingRate();
    if (attempt.atMs !== undefined) rate.record(0, attempt.atMs);
    this.downloads.set(sample, { rate, bytes: 0, downloading: true });
    const slot = this.workers[workerIdx % this.workers.length];
    if (slot) {
      slot.sample = sample;
      slot.well = entry?.well;
      slot.phase = "demux";
      slot.progress = 0.01;
    }
  }

  progressDemux(
    sample: string,
    workerIdx: number,
    bytesRead: number,
    wasmBytes?: number,
    download?: DemuxDownloadProgress
  ): void {
    const entry = this.sampleMap.get(sample);
    const clamped = entry && entry.totalBytes > 0 ? Math.min(entry.totalBytes, bytesRead) : bytesRead;
    if (entry) {
      entry.bytesRead = clamped;
    }
    if (download) this.recordDownload(sample, download);
    const slot = this.workers[workerIdx % this.workers.length];
    if (slot) {
      slot.sample = sample;
      slot.well = entry?.well;
      slot.phase = "demux";
      slot.progress =
        entry && entry.totalBytes > 0 ? Math.max(0.01, Math.min(0.99, clamped / entry.totalBytes)) : 0.5;
      if (typeof wasmBytes === "number" && wasmBytes > 0) {
        slot.wasmBytes = wasmBytes;
      }
    }
  }

  private recordDownload(sample: string, d: DemuxDownloadProgress): void {
    let state = this.downloads.get(sample);
    if (!state) {
      state = { rate: new SlidingRate(), bytes: 0, downloading: true };
      this.downloads.set(sample, state);
    }
    const bytes = Math.max(0, d.downloadBytes);
    if (bytes > state.bytes) {
      this.runDownloadBytes += bytes - state.bytes;
      this.runDownload.record(this.runDownloadBytes, d.atMs);
    }
    state.bytes = bytes;
    state.downloading = d.downloading;
    state.rate.record(bytes, d.atMs);
    const entry = this.sampleMap.get(sample);
    if (entry) entry.downloadBytes = bytes;
  }

  /** The run's fast-path breaker opened: the progress view says so in one line. */
  noteFastPathOff(): void {
    this.fastPathOff = true;
  }

  /** The sample's attempt is over: no rate from here on (its bytes stay in the run's aggregate). */
  private endDownload(sample: string): void {
    this.downloads.delete(sample);
  }

  finishDemux(sample: string, workerIdx: number, summary: DemuxSummary, wasmBytes = 0): void {
    this.endDownload(sample);
    this.applyDemuxSummary(summary);
    this.lastCompletedSample = sample;
    const slot = this.workers[workerIdx % this.workers.length];
    if (slot) {
      slot.sample = null;
      slot.well = undefined;
      slot.phase = "idle";
      slot.progress = 0;
      if (wasmBytes > 0) slot.wasmBytes = wasmBytes;
    }
  }

  /** A sample that failed to download/demux: back to `queued` (it won't be called) and free the slot. */
  failDemux(sample: string, workerIdx: number): void {
    this.endDownload(sample);
    const entry = this.sampleMap.get(sample);
    if (entry) {
      entry.stage = "queued";
      entry.bytesRead = 0;
      entry.downloadBytes = 0;
    }
    const slot = this.workers[workerIdx % this.workers.length];
    if (slot && slot.sample === sample) {
      slot.sample = null;
      slot.well = undefined;
      slot.phase = "idle";
      slot.progress = 0;
    }
  }

  setSingleWorkerPhase(
    phase: "calibrate" | "contam" | "annotate" | "saving",
    label: string | null = null,
    progress = 0.5,
    workerIdx = 0
  ): void {
    for (let i = 0; i < this.workers.length; i++) {
      const slot = this.workers[i]!;
      if (i === workerIdx % this.workers.length) {
        slot.phase = phase;
        slot.sample = label;
        slot.well = undefined;
        slot.progress = Math.max(0, Math.min(1, progress));
      } else {
        slot.phase = "idle";
        slot.sample = null;
        slot.well = undefined;
        slot.progress = 0;
      }
    }
  }

  startCall(sample: string, workerIdx: number): void {
    const entry = this.sampleMap.get(sample);
    if (entry) {
      entry.stage = "calling";
      entry.workerIdx = workerIdx;
    }
    const slot = this.workers[workerIdx % this.workers.length];
    if (slot) {
      slot.sample = sample;
      slot.well = entry?.well;
      slot.phase = "call";
      slot.progress = 0.25;
    }
  }

  finishCall(
    sample: string,
    workerIdx: number,
    summary: CallSummary,
    callsHeader: string,
    callsRows: string,
    wasmBytes = 0
  ): void {
    const entry = this.sampleMap.get(sample);
    const stats = parseSampleCallsStats(callsHeader, callsRows, this.locusToPool);
    if (entry) {
      entry.stage = "called";
      entry.workerIdx = null;
      entry.lociCalled = summary.loci_called;
      entry.totalCalls = summary.total_calls;
      entry.minorCalls = summary.minor_calls;
      entry.medianDepth = stats.medianDepth;
      entry.genomes = summary.genomes;
      entry.damage = summary.damage;
      if (entry.role !== "neg" && this.poolNames.length > 0) {
        this.calledNonNegCount += 1;
        for (const pool of this.poolNames) {
          const totalPoolLoci = Math.max(1, this.poolLociTotal[pool] ?? 1);
          const covPct = ((stats.poolCovered[pool] ?? 0) / totalPoolLoci) * 100;
          this.poolCovSum.set(pool, (this.poolCovSum.get(pool) ?? 0) + covPct);
          const d = stats.poolMedianDepth[pool];
          if (typeof d === "number" && d > 0) {
            this.poolDepthSamples.get(pool)?.push(d);
          }
        }
      }
    }
    this.callDone += 1;
    this.lastCompletedSample = sample;

    const slot = this.workers[workerIdx % this.workers.length];
    if (slot) {
      slot.sample = null;
      slot.well = undefined;
      slot.phase = "idle";
      slot.progress = 0;
      if (wasmBytes > 0) slot.wasmBytes = wasmBytes;
    }
  }

  recordTrace(nowMs: number, mbps: number | null, force = false): void {
    if (!force && nowMs - this.lastTraceMs < TRACE_SAMPLE_INTERVAL_MS) return;
    this.lastTraceMs = nowMs;

    // Estimate in-flight pairs smoothly from finished pairs/byte ratio so the curve rises continuously
    let inFlightInput = 0;
    let inFlightKept = 0;
    if (this.finishedDemuxBytes > 0 && this.finishedDemuxInputPairs > 0) {
      const pairsPerByte = this.finishedDemuxInputPairs / this.finishedDemuxBytes;
      const keptFrac = this.finishedDemuxKeptPairs / Math.max(1, this.finishedDemuxInputPairs);
      for (const s of this.sampleOrder) {
        if (s.stage === "demuxing" && s.bytesRead > 0) {
          const estIn = s.bytesRead * pairsPerByte;
          inFlightInput += estIn;
          inFlightKept += estIn * keptFrac;
        }
      }
    }

    const point: LiveTracePoint = {
      elapsedSec: Math.max(0, (nowMs - this.startedAt) / 1000),
      inputPairs: Math.round(this.funnel.input + inFlightInput),
      keptPairs: Math.round(this.funnel.kept + inFlightKept),
      mbps: typeof mbps === "number" && Number.isFinite(mbps) ? Math.max(0, mbps) : 0,
    };

    this.trace.push(point);
    if (this.trace.length > MAX_TRACE_POINTS) {
      // Compact older half by dropping every odd index so full run timeline stays visible
      const next: LiveTracePoint[] = [];
      for (let i = 0; i < this.trace.length; i++) {
        if (i < this.trace.length / 2 ? i % 2 === 0 : true) {
          next.push(this.trace[i]!);
        }
      }
      this.trace.length = 0;
      this.trace.push(...next);
    }
  }

  private buildPoolStats(): LivePoolStat[] {
    return this.poolNames.map((pool) => {
      const lociTotal = this.poolLociTotal[pool] ?? 0;
      const covSum = this.poolCovSum.get(pool) ?? 0;
      const depths = this.poolDepthSamples.get(pool) ?? [];
      return {
        pool,
        lociTotal,
        samplesCalled: this.calledNonNegCount,
        meanCoveragePct: this.calledNonNegCount > 0 ? covSum / this.calledNonNegCount : 0,
        medianDepth: depths.length > 0 ? Math.round(median(depths)) : 0,
      };
    });
  }

  snapshot(nowMs = Date.now(), mbps: number | null = null, forceTrace = false): LiveRunTelemetry {
    this.recordTrace(nowMs, mbps, forceTrace);
    return {
      targetCount: this.targetCount,
      poolNames: this.poolNames,
      samples: this.sampleOrder.map((s) => {
        const out: LiveSampleTelemetry = { ...s };
        const d = this.downloads.get(s.sample);
        if (d?.downloading && s.stage === "demuxing") out.downloadRate = d.rate.rate(nowMs);
        return out;
      }),
      workers: this.workers.map((w) => ({ ...w })),
      funnel: { ...this.funnel },
      trace: this.trace.slice(),
      poolStats: this.buildPoolStats(),
      demuxDone: this.demuxDone,
      callDone: this.callDone,
      detectedChemistry: this.detectedChemistry,
      detectedPlatform: this.detectedPlatform,
      lastCompletedSample: this.lastCompletedSample,
      isRecall: this.isRecall,
      downloadRate: this.runDownload.rate(nowMs),
      ...(this.fastPathOff ? { fastPathOff: true } : {}),
    };
  }
}

export interface LiveSampleStatus {
  key: "queued" | "active" | "pass" | "warn" | "fail" | "neg-ok" | "neg-fail" | "pos-ok" | "pos-warn";
  label: string;
  cls: "muted" | "brand" | "ok" | "warn" | "err";
}

export function computeLiveNegPairThreshold(
  samples: readonly LiveSampleTelemetry[],
  thresholds: QcThresholds = DEFAULT_QC_THRESHOLDS
): number {
  const nonNegKept = samples
    .filter((s) => s.role !== "neg" && typeof s.keptPairs === "number" && s.keptPairs > 0)
    .map((s) => s.keptPairs!);
  const medKept = nonNegKept.length > 0 ? median(nonNegKept) : 0;
  return Math.max(
    thresholds.negMaxPairsFloor,
    Math.min(thresholds.negMaxPairsCap, Math.round(medKept * (thresholds.negMaxPairsPctOfMedian / 100)))
  );
}

export function classifyLiveSample(
  sample: LiveSampleTelemetry,
  targetCount: number,
  thresholds: QcThresholds = DEFAULT_QC_THRESHOLDS,
  negPairThreshold = thresholds.negMaxPairsCap
): LiveSampleStatus {
  if (sample.stage === "queued") {
    return { key: "queued", label: "Queued", cls: "muted" };
  }
  if (sample.stage === "demuxing") {
    const pct = sample.totalBytes > 0 ? Math.round((sample.bytesRead / sample.totalBytes) * 100) : 0;
    return { key: "active", label: `Demux ${pct}%`, cls: "brand" };
  }
  if (sample.stage === "calling") {
    return { key: "active", label: "Calling…", cls: "brand" };
  }

  const loci = sample.stage === "called" ? (sample.lociCalled ?? 0) : (sample.lociWithReads ?? 0);
  const kept = sample.keptPairs ?? 0;
  const mergeRate = sample.mergeRate ?? 0;
  const lociPct = targetCount > 0 ? (loci / targetCount) * 100 : 0;

  if (sample.role === "neg") {
    if (loci > thresholds.negMaxLoci || kept >= negPairThreshold) {
      return { key: "neg-fail", label: "NTC Contam", cls: "err" };
    }
    return { key: "neg-ok", label: "NTC Clean", cls: "ok" };
  }

  if (sample.role === "pos") {
    const depthOk = sample.stage !== "called" || (sample.medianDepth ?? 0) >= thresholds.posMinDepth;
    if (lociPct >= thresholds.posMinLociPct && depthOk) {
      return { key: "pos-ok", label: "Pos OK", cls: "ok" };
    }
    return { key: "pos-warn", label: "Pos Low", cls: "warn" };
  }

  const depthFail = sample.stage === "called" && (sample.medianDepth ?? 0) < thresholds.sampleMinDepth;
  if (lociPct < thresholds.sampleFailLociPct || depthFail) {
    return { key: "fail", label: "Failed QC", cls: "err" };
  }
  if (lociPct < thresholds.samplePassLociPct || mergeRate * 100 < thresholds.sampleLowMergePct) {
    return { key: "warn", label: "Partial / Low", cls: "warn" };
  }
  return {
    key: "pass",
    label: sample.stage === "called" ? "Pass" : "Pass-1 OK",
    cls: "ok",
  };
}

export interface LiveWatchdogAlert {
  id: "wrong-panel" | "primer-dimers" | "ntc-contam" | "pool-dropout";
  severity: "err" | "warn";
  text: string;
}

export function evaluateLiveAlerts(
  telemetry: LiveRunTelemetry,
  thresholds: QcThresholds = DEFAULT_QC_THRESHOLDS
): LiveWatchdogAlert[] {
  const alerts: LiveWatchdogAlert[] = [];
  const negPairThreshold = computeLiveNegPairThreshold(telemetry.samples, thresholds);

  // 1. Early wrong-panel / high primer miss & primer-dimer warnings
  const clinDemuxed = telemetry.samples.filter(
    (s) => s.role !== "neg" && (s.stage === "demuxed" || s.stage === "calling" || s.stage === "called")
  );
  if (clinDemuxed.length >= 3 && telemetry.funnel.input >= 10_000) {
    const noPrimerPct = (telemetry.funnel.noPrimer / telemetry.funnel.input) * 100;
    if (noPrimerPct > 45) {
      alerts.push({
        id: "wrong-panel",
        severity: "err",
        text: `${noPrimerPct.toFixed(0)}% of pairs missing panel primers — verify panel selection before waiting for the rest of the run.`,
      });
    }
    const dimerPct = ((telemetry.funnel.primerDimers ?? 0) / telemetry.funnel.input) * 100;
    if (dimerPct >= 25) {
      alerts.push({
        id: "primer-dimers",
        severity: "warn",
        text: `${dimerPct.toFixed(0)}% of pairs are primer-dimers — check bead cleanup ratio, primer concentration, or low template input.`,
      });
    }
  }

  // 2. Live NTC contamination watchdog
  const badNtcs = telemetry.samples.filter((s) => {
    if (s.role !== "neg") return false;
    if (s.stage === "queued" || s.stage === "demuxing") return false;
    return classifyLiveSample(s, telemetry.targetCount, thresholds, negPairThreshold).key === "neg-fail";
  });
  if (badNtcs.length > 0) {
    const names = badNtcs
      .slice(0, 4)
      .map((s) => {
        const loci = s.stage === "called" ? (s.lociCalled ?? 0) : (s.lociWithReads ?? 0);
        return `${s.well ? `${s.well} (${s.sample})` : s.sample}: ${loci} loci`;
      })
      .join(", ");
    const suffix = badNtcs.length > 4 ? ` +${badNtcs.length - 4} more` : "";
    alerts.push({
      id: "ntc-contam",
      severity: "warn",
      text: `NTC contamination detected live — ${names}${suffix}.`,
    });
  }

  // 3. Single-pool dropout alert once >= 5 clinical samples are called
  if (telemetry.poolStats.length > 1) {
    const calledPools = telemetry.poolStats.filter((p) => p.samplesCalled >= 5);
    if (calledPools.length > 1) {
      const hasHealthyPool = calledPools.some((p) => p.meanCoveragePct >= thresholds.poolActiveMinPct);
      const droppedPools = calledPools.filter((p) => p.meanCoveragePct < thresholds.poolDropoutMaxPct);
      if (hasHealthyPool && droppedPools.length > 0) {
        alerts.push({
          id: "pool-dropout",
          severity: "warn",
          text: `Single-pool dropout detected in ${droppedPools.map((p) => `${p.pool} (${p.meanCoveragePct.toFixed(0)}%)`).join(", ")}.`,
        });
      }
    }
  }

  return alerts;
}
