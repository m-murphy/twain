/** Prior demux throughput per worker: ~5.5 MiB compressed FASTQ/s (empirical WASM median on MADHatTeR). */
export const DEMUX_PRIOR_BYTES_PER_SEC = 5.5 * 1024 * 1024;

export type PipelinePhase = "demux" | "calibrate" | "call" | "contam" | "annotate" | "saving";

export interface EtaSnapshot {
  percent: number;
  etaSeconds: number | null;
  demuxRateMBps: number | null;
}

/**
 * Byte-weighted, straggler-aware ETA & progress tracker for the WASM pipeline.
 *
 * Avoids the classic pitfalls of sample-count ETAs (where 20 KB negative controls and
 * 114 MB deep libraries differ by >1,000x):
 * - Tracks live compressed FASTQ bytes streamed across all workers (not just finished sample count).
 * - Blends measured throughput with a realistic prior over the first few MB so tiny initial reads
 *   never cause 10x ETA spikes.
 * - Estimates Pass-2 (calibrate / call / contam / annotate) time from empirical WASM scaling with
 *   accumulated Pass-1 `.tpe1` evidence bytes and sample count.
 */
export class BatchEtaTracker {
  private readonly totalDemuxBytes: number;
  private readonly sampleCount: number;
  private readonly workerCount: number;
  private readonly demuxWorkerCount: number;
  private readonly hasPriorDb: boolean;
  private readonly runContam: boolean;
  private readonly runAnnotate: boolean;

  private readonly startMs: number;
  private demuxStartMs: number;
  private callStartMs: number | null = null;
  private demuxBytesDone = 0;
  /** Bytes an earlier session already demuxed (a resume): done, but not part of this session's rate. */
  private readonly baselineBytes: number;
  private demuxSamplesDone = 0;
  private evidenceBytesSoFar = 0;
  private totalEvidenceBytes: number | null = null;
  private smoothedEta: number | null = null;
  private lastPercent = 1;

  constructor(opts: {
    totalDemuxBytes: number;
    sampleCount: number;
    workerCount: number;
    /** Workers that can demux at once when downloads are capped below the pool; defaults to `workerCount`. */
    demuxWorkerCount?: number;
    hasPriorDb: boolean;
    runContam: boolean;
    runAnnotate: boolean;
    nowMs?: number;
    /** What earlier sessions finished, on a resume. Counted as done; this session's rate excludes it. */
    alreadyDone?: { bytes: number; samples: number; evidenceBytes: number };
  }) {
    this.totalDemuxBytes = Math.max(1, opts.totalDemuxBytes);
    this.sampleCount = Math.max(1, opts.sampleCount);
    this.workerCount = Math.max(1, opts.workerCount);
    this.demuxWorkerCount = Math.max(1, Math.min(this.workerCount, opts.demuxWorkerCount ?? this.workerCount));
    this.hasPriorDb = opts.hasPriorDb;
    this.runContam = opts.runContam;
    this.runAnnotate = opts.runAnnotate;
    this.startMs = opts.nowMs ?? performance.now();
    this.demuxStartMs = this.startMs;
    this.baselineBytes = Math.min(this.totalDemuxBytes, Math.max(0, opts.alreadyDone?.bytes ?? 0));
    this.demuxBytesDone = this.baselineBytes;
    this.demuxSamplesDone = opts.alreadyDone?.samples ?? 0;
    this.evidenceBytesSoFar = opts.alreadyDone?.evidenceBytes ?? 0;
  }

  /** Expected Pass-2 stage durations (seconds) based on measured WASM benchmarks. */
  private estimatePass2Seconds(totalEvBytes: number): {
    calibrate: number;
    call: number;
    contam: number;
    annotate: number;
  } {
    const evMB = Math.max(0.1, totalEvBytes / (1024 * 1024));
    // Slightly conservative versions of measured rates on ~1.5 MB evidence: calibrate ~6.5 MB/s,
    // call ~4.3 MB/s per worker, contam ~27 MB/s, annotate ~0.085 s/sample.
    const calibrate = Math.max(0.15, evMB / 6.0);
    const dbInit = this.hasPriorDb ? 0.25 : 0.02;
    const call = dbInit + Math.max(0.15, evMB / (4.2 * this.workerCount));
    const contam = this.runContam ? Math.max(0.05, evMB / 24.0) : 0;
    const annotate = this.runAnnotate ? Math.max(0.15, this.sampleCount * 0.085) : 0;
    return { calibrate, call, contam, annotate };
  }

  private projectedEvidenceBytes(): number {
    if (this.totalEvidenceBytes !== null) return this.totalEvidenceBytes;
    if (this.demuxSamplesDone > 0 && this.evidenceBytesSoFar > 0) {
      // Scale observed bytes per sample, damped slightly toward 400 KB/sample default
      const obsPerSample = this.evidenceBytesSoFar / this.demuxSamplesDone;
      const weight = Math.min(1, this.demuxSamplesDone / 4);
      const blended = weight * obsPerSample + (1 - weight) * 400 * 1024;
      return blended * this.sampleCount;
    }
    return this.sampleCount * 400 * 1024;
  }

  private smoothEta(rawSeconds: number, nowMs: number): number | null {
    const clamped = Math.max(0, rawSeconds);
    // Don't show a noisy number in the first 600 ms
    if (nowMs - this.startMs < 600 && this.sessionBytes() < 2 * 1024 * 1024) {
      return null;
    }
    if (this.smoothedEta === null) {
      this.smoothedEta = clamped;
    } else {
      // Exponential moving average: responsive to real slowdowns, smooth against jitter
      this.smoothedEta = this.smoothedEta * 0.65 + clamped * 0.35;
    }
    return Math.ceil(this.smoothedEta);
  }

  private sessionBytes(): number {
    return this.demuxBytesDone - this.baselineBytes;
  }

  private monoPercent(raw: number): number {
    const clamped = Math.max(1, Math.min(99, Math.round(raw)));
    if (clamped > this.lastPercent) this.lastPercent = clamped;
    return this.lastPercent;
  }

  updateDemux(args: {
    bytesReadTotal: number;
    samplesDone: number;
    evidenceBytesSoFar: number;
    nowMs?: number;
  }): EtaSnapshot {
    const now = args.nowMs ?? performance.now();
    this.demuxBytesDone = Math.min(this.totalDemuxBytes, Math.max(this.demuxBytesDone, args.bytesReadTotal));
    this.demuxSamplesDone = args.samplesDone;
    this.evidenceBytesSoFar = args.evidenceBytesSoFar;

    const elapsedS = Math.max(0.05, (now - this.demuxStartMs) / 1000);
    const priorRateBps = DEMUX_PRIOR_BYTES_PER_SEC * this.demuxWorkerCount;
    // Bayesian blend: prior worth 6 MB * workers so tiny initial reads don't spike ETA
    const priorBytes = 6 * 1024 * 1024 * this.demuxWorkerCount;
    const priorTime = priorBytes / priorRateBps;
    const effectiveRateBps = (this.sessionBytes() + priorBytes) / (elapsedS + priorTime);

    const remBytes = Math.max(0, this.totalDemuxBytes - this.demuxBytesDone);
    const remDemuxS = remBytes / Math.max(100_000, effectiveRateBps);
    const totalDemuxS = this.totalDemuxBytes / Math.max(100_000, effectiveRateBps);

    const p2 = this.estimatePass2Seconds(this.projectedEvidenceBytes());
    const totalPass2S = p2.calibrate + p2.call + p2.contam + p2.annotate;
    const totalEstS = Math.max(0.5, totalDemuxS + totalPass2S);
    const doneS = Math.max(0, totalDemuxS - remDemuxS);

    const rawPct = (doneS / totalEstS) * 98;
    const measuredMBps =
      elapsedS >= 0.4 && this.sessionBytes() > 0
        ? this.sessionBytes() / (1024 * 1024) / elapsedS
        : null;

    return {
      percent: this.monoPercent(rawPct),
      etaSeconds: this.smoothEta(remDemuxS + totalPass2S, now),
      demuxRateMBps: measuredMBps,
    };
  }

  finishDemux(totalEvidenceBytes: number): void {
    this.demuxBytesDone = this.totalDemuxBytes;
    this.totalEvidenceBytes = Math.max(1, totalEvidenceBytes);
  }

  updatePass2(args: {
    phase: Exclude<PipelinePhase, "demux">;
    calledDone?: number;
    nowMs?: number;
  }): EtaSnapshot {
    const now = args.nowMs ?? performance.now();
    const p2 = this.estimatePass2Seconds(this.projectedEvidenceBytes());
    const demuxElapsedS = Math.max(0.1, (now - this.startMs) / 1000);
    let remS = 0;

    if (args.phase === "calibrate") {
      remS = p2.calibrate + p2.call + p2.contam + p2.annotate;
    } else if (args.phase === "call") {
      if (this.callStartMs === null) this.callStartMs = now;
      const done = args.calledDone ?? 0;
      const frac = done / this.sampleCount;
      let remCall = p2.call * (1 - frac);
      if (done >= 2) {
        const callElapsed = Math.max(0.05, (now - this.callStartMs) / 1000);
        const obsRem = (callElapsed / done) * (this.sampleCount - done);
        const w = Math.min(1, done / 8);
        remCall = w * obsRem + (1 - w) * remCall;
      }
      remS = remCall + p2.contam + p2.annotate;
    } else if (args.phase === "contam") {
      remS = p2.contam + p2.annotate;
    } else if (args.phase === "annotate") {
      remS = p2.annotate;
    } else {
      remS = 0.5;
    }

    const rawPct = (demuxElapsedS / Math.max(0.5, demuxElapsedS + remS)) * 99;
    return {
      percent: this.monoPercent(rawPct),
      etaSeconds: this.smoothEta(remS, now),
      demuxRateMBps: null,
    };
  }
}

export function formatEta(seconds: number | null): string {
  if (seconds === null) return "Estimating…";
  if (seconds <= 0) return "Almost done…";
  if (seconds < 5) return "< 5s left";
  if (seconds < 60) return `~${seconds}s left`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m < 60) return s > 0 ? `~${m}m ${s}s left` : `~${m}m left`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `~${h}h ${remM}m left`;
}
