import { describe, expect, it } from "vitest";
import { BatchEtaTracker, formatEta } from "../src/lib/eta";

describe("BatchEtaTracker", () => {
  it("stays smooth and monotonic across heterogeneous sample sizes", () => {
    const totalBytes = 100 * 1024 * 1024; // 100 MB compressed
    const tracker = new BatchEtaTracker({
      totalDemuxBytes: totalBytes,
      sampleCount: 10,
      workerCount: 4,
      hasPriorDb: false,
      runContam: true,
      runAnnotate: true,
      nowMs: 0,
    });

    // Very early tiny sample should return null (Estimating...)
    const s0 = tracker.updateDemux({
      bytesReadTotal: 20 * 1024,
      samplesDone: 1,
      evidenceBytesSoFar: 40 * 1024,
      nowMs: 100,
    });
    expect(s0.etaSeconds).toBeNull();

    // Midway at 20 MB/s across 4 workers -> 50 MB read in 2.5s -> ~2.5s demux + pass2 left
    const s1 = tracker.updateDemux({
      bytesReadTotal: 50 * 1024 * 1024,
      samplesDone: 4,
      evidenceBytesSoFar: 1.6 * 1024 * 1024,
      nowMs: 2500,
    });
    expect(s1.etaSeconds).not.toBeNull();
    expect(s1.etaSeconds!).toBeGreaterThanOrEqual(2);
    expect(s1.etaSeconds!).toBeLessThanOrEqual(10);
    expect(s1.percent).toBeGreaterThan(25);
    expect(s1.percent).toBeLessThan(70);

    // Further progress must never decrease percent
    const s2 = tracker.updateDemux({
      bytesReadTotal: 90 * 1024 * 1024,
      samplesDone: 8,
      evidenceBytesSoFar: 3.2 * 1024 * 1024,
      nowMs: 4500,
    });
    expect(s2.percent).toBeGreaterThanOrEqual(s1.percent);
    expect(s2.etaSeconds!).toBeLessThanOrEqual(s1.etaSeconds!);
  });

  it("on a resume, counts earlier sessions' bytes as done without crediting them to this session's rate", () => {
    const MB = 1024 * 1024;
    const opts = { sampleCount: 10, workerCount: 1, hasPriorDb: false, runContam: false, runAnnotate: false, nowMs: 0 };
    // A resume that brought 500 MB done and has read 100 MB more in 10 s, against a plain run of the
    // same remaining 500 MB that has read 100 MB in 10 s: both have ~400 MB left at ~10 MB/s.
    const resumed = new BatchEtaTracker({
      ...opts,
      totalDemuxBytes: 1000 * MB,
      alreadyDone: { bytes: 500 * MB, samples: 5, evidenceBytes: 2 * MB },
    });
    const sameRate = new BatchEtaTracker({ ...opts, totalDemuxBytes: 500 * MB });
    const r = resumed.updateDemux({ bytesReadTotal: 600 * MB, samplesDone: 6, evidenceBytesSoFar: 2.4 * MB, nowMs: 10_000 });
    const s = sameRate.updateDemux({ bytesReadTotal: 100 * MB, samplesDone: 1, evidenceBytesSoFar: 0.4 * MB, nowMs: 10_000 });
    expect(r.etaSeconds).not.toBeNull();
    expect(Math.abs(r.etaSeconds! - s.etaSeconds!)).toBeLessThanOrEqual(3);
    expect(r.demuxRateMBps).toBeCloseTo(10, 0);
    // And the bar starts from what's already done, not from zero.
    expect(r.percent).toBeGreaterThanOrEqual(55);
  });

  it("starts a resume's progress bar at the share already done", () => {
    const MB = 1024 * 1024;
    const t = new BatchEtaTracker({
      totalDemuxBytes: 1000 * MB, sampleCount: 10, workerCount: 1, hasPriorDb: false, runContam: false,
      runAnnotate: false, nowMs: 0, alreadyDone: { bytes: 500 * MB, samples: 5, evidenceBytes: 2 * MB },
    });
    expect(t.updateDemux({ bytesReadTotal: 500 * MB, samplesDone: 5, evidenceBytesSoFar: 2 * MB, nowMs: 50 }).percent).toBeGreaterThanOrEqual(45);
  });

  it("projects demux from the workers that can actually download, not the whole pool", () => {
    const base = {
      totalDemuxBytes: 2 * 1024 * 1024 * 1024,
      sampleCount: 24,
      workerCount: 8,
      hasPriorDb: false,
      runContam: false,
      runAnnotate: false,
      nowMs: 0,
    };
    const progress = { bytesReadTotal: 3 * 1024 * 1024, samplesDone: 0, evidenceBytesSoFar: 0, nowMs: 1000 };
    const pool = new BatchEtaTracker(base).updateDemux(progress);
    const capped = new BatchEtaTracker({ ...base, demuxWorkerCount: 3 }).updateDemux(progress);
    const threeWorkers = new BatchEtaTracker({ ...base, workerCount: 3 }).updateDemux(progress);
    expect(capped.etaSeconds!).toBeGreaterThan(2 * pool.etaSeconds!);
    // Pass 2 still runs on all 8 workers, so the capped run finishes sooner than a 3-worker pool.
    expect(capped.etaSeconds!).toBeLessThanOrEqual(threeWorkers.etaSeconds!);
  });

  it("formats ETAs into human-friendly strings", () => {
    expect(formatEta(null)).toBe("Estimating…");
    expect(formatEta(0)).toBe("Almost done…");
    expect(formatEta(3)).toBe("< 5s left");
    expect(formatEta(42)).toBe("~42s left");
    expect(formatEta(135)).toBe("~2m 15s left");
    expect(formatEta(3720)).toBe("~1h 2m left");
  });
});
