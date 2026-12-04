import { describe, expect, it } from "vitest";
import {
  classifyLiveSample,
  evaluateLiveAlerts,
  LiveTelemetryCollector,
  parseSampleCallsStats,
} from "../src/lib/liveQc";
import { DEFAULT_QC_THRESHOLDS } from "../src/lib/qcThresholds";
import type { CallSummary, DemuxSummary } from "../src/types";

function makeDemuxSummary(sample: string, overrides: Partial<DemuxSummary> = {}): DemuxSummary {
  return {
    sample,
    input_pairs: 10_000,
    dropped_no_fwd_primer: 200,
    dropped_no_rev_primer: 100,
    dropped_mismatched_primers: 100,
    dropped_ambiguous_primer: 50,
    dropped_primer_dimer: 250,
    demuxed_pairs: 9_300,
    trimmed_readthrough: 100,
    dropped_short: 50,
    dropped_phix: 50,
    filtered_pairs: 9_200,
    loci_with_reads: 9,
    haplotypes: 15,
    pairs_in: 9_200,
    pairs_merged: 8_250,
    pairs_joined: 200,
    pairs_dropped_short: 100,
    pairs_dropped_overlap: 250,
    pairs_dropped_n: 50,
    pairs_dropped_ee: 350,
    evidence_bytes: 12_000,
    nextseq_used: true,
    chemistry_source: "header",
    instrument_id: "VH00123",
    platform: "NextSeq 2000",
    flowcell_id: "FC123",
    sequencing_run: "VH00123:1:FC123",
    multiple_runs_in_file: false,
    ...overrides,
  };
}

function makeCallSummary(sample: string, overrides: Partial<CallSummary> = {}): CallSummary {
  return {
    sample,
    pairs: 8_700,
    loci_called: 9,
    total_calls: 12,
    minor_calls: 3,
    prior_genomes: null,
    genomes: 180,
    damage: 0.01,
    detection_share: 0.01,
    ...overrides,
  };
}

const CALLS_HEADER = "sample\tlocus\tseq\treads\tshare\tlog10_tail\tlog10_odds\tflags\n";
const LOCUS_TO_POOL: Record<string, string> = {
  L1: "D1.1",
  L2: "D1.1",
  L3: "D1.1",
  L4: "D1.1",
  L5: "D1.1",
  L6: "R1.2",
  L7: "R1.2",
  L8: "R1.2",
  L9: "R1.2",
  L10: "R1.2",
};

describe("parseSampleCallsStats", () => {
  it("sums multi-allele reads per locus and computes median depth & pool coverage", () => {
    const rows = [
      "S1\tL1\tAAAA\t100\t0.67\t-20\t12\tNA",
      "S1\tL1\tAAAT\t50\t0.33\t-10\t8\tNA", // L1 total = 150
      "S1\tL2\tCCCC\t250\t1.0\t-30\t20\tNA", // L2 total = 250
      "S1\tL6\tGGGG\t400\t1.0\t-40\t25\tNA", // L6 total = 400
    ].join("\n");

    const stats = parseSampleCallsStats(CALLS_HEADER, rows, LOCUS_TO_POOL);
    expect(stats.medianDepth).toBe(250);
    expect(stats.poolCovered).toEqual({ "D1.1": 2, "R1.2": 1 });
    expect(stats.poolMedianDepth).toEqual({ "D1.1": 200, "R1.2": 400 });
  });

  it("handles empty callsRows cleanly", () => {
    expect(parseSampleCallsStats(CALLS_HEADER, "", LOCUS_TO_POOL)).toEqual({
      medianDepth: 0,
      poolCovered: {},
      poolMedianDepth: {},
    });
  });
});

describe("LiveTelemetryCollector", () => {
  it("streams demux, calibration, and calling telemetry accurately", () => {
    const t0 = 1_000_000;
    const collector = new LiveTelemetryCollector({
      samples: [
        { sample: "S1", totalBytes: 200_000 },
        { sample: "S2", totalBytes: 150_000 },
        { sample: "NTC_1", totalBytes: 10_000 },
      ],
      sampleMeta: {
        S1: { sample: "S1", plate: "P1", well: "A1", role: "sample" },
        S2: { sample: "S2", plate: "P1", well: "A2", role: "sample" },
        NTC_1: { sample: "NTC_1", plate: "P1", well: "A12", role: "neg" },
      },
      negativePatterns: ["ntc", "neg"],
      targetCount: 10,
      locusToPool: LOCUS_TO_POOL,
      workerCount: 2,
      startedAt: t0,
    });

    collector.startDemux("S1", 0);
    collector.progressDemux("S1", 0, 100_000, 64_000_000);
    let snap = collector.snapshot(t0 + 500, 12.5, true);
    expect(snap.workers[0]).toMatchObject({ sample: "S1", well: "A1", phase: "demux", progress: 0.5 });
    expect(snap.samples[0]!.stage).toBe("demuxing");
    expect(snap.samples[0]!.bytesRead).toBe(100_000);

    collector.finishDemux("S1", 0, makeDemuxSummary("S1"), 72_000_000);
    collector.finishDemux("S2", 1, makeDemuxSummary("S2"), 70_000_000);
    collector.finishDemux(
      "NTC_1",
      0,
      makeDemuxSummary("NTC_1", {
        input_pairs: 120,
        dropped_no_fwd_primer: 70,
        dropped_no_rev_primer: 20,
        dropped_mismatched_primers: 0,
        dropped_ambiguous_primer: 0,
        dropped_primer_dimer: 10,
        demuxed_pairs: 20,
        dropped_short: 5,
        dropped_phix: 0,
        filtered_pairs: 15,
        loci_with_reads: 1,
        pairs_in: 15,
        pairs_merged: 10,
        pairs_joined: 0,
        pairs_dropped_short: 0,
        pairs_dropped_overlap: 5,
        pairs_dropped_n: 0,
        pairs_dropped_ee: 0,
      })
    );

    snap = collector.snapshot(t0 + 2_000, 20, true);
    expect(snap.demuxDone).toBe(3);
    expect(snap.detectedChemistry).toBe("2-colour");
    expect(snap.detectedPlatform).toBe("NextSeq 2000");
    expect(snap.funnel.input).toBe(20_120);
    expect(snap.funnel.kept).toBe(16_910);
    expect(snap.funnel.primerDimers).toBe(510);
    expect(
      snap.funnel.kept +
        snap.funnel.noPrimer +
        snap.funnel.primerDimers +
        snap.funnel.primerMismatch +
        snap.funnel.shortOrPhix +
        snap.funnel.lowQuality +
        snap.funnel.unmerged
    ).toBe(snap.funnel.input);
    expect(evaluateLiveAlerts(snap, DEFAULT_QC_THRESHOLDS)).toEqual([]);

    collector.setSingleWorkerPhase("calibrate", "Error model", 0.5, 0);
    expect(collector.snapshot(t0 + 2_500, null).workers[0]!.phase).toBe("calibrate");

    collector.startCall("S1", 0);
    const s1Rows = [
      "S1\tL1\tAAAA\t120\t1.0\t-20\t12\tNA",
      "S1\tL2\tAAAA\t140\t1.0\t-20\t12\tNA",
      "S1\tL3\tAAAA\t160\t1.0\t-20\t12\tNA",
      "S1\tL4\tAAAA\t180\t1.0\t-20\t12\tNA",
      "S1\tL6\tAAAA\t220\t1.0\t-20\t12\tNA",
      "S1\tL7\tAAAA\t240\t1.0\t-20\t12\tNA",
      "S1\tL8\tAAAA\t260\t1.0\t-20\t12\tNA",
      "S1\tL9\tAAAA\t280\t1.0\t-20\t12\tNA",
    ].join("\n");
    collector.finishCall("S1", 0, makeCallSummary("S1", { loci_called: 8 }), CALLS_HEADER, s1Rows, 80_000_000);

    snap = collector.snapshot(t0 + 3_000, null, true);
    expect(snap.callDone).toBe(1);
    expect(snap.samples[0]!.stage).toBe("called");
    expect(snap.samples[0]!.medianDepth).toBe(200);
    expect(snap.poolStats).toEqual([
      { pool: "D1.1", lociTotal: 5, samplesCalled: 1, meanCoveragePct: 80, medianDepth: 150 },
      { pool: "R1.2", lociTotal: 5, samplesCalled: 1, meanCoveragePct: 80, medianDepth: 250 },
    ]);
  });

  it("reports each sample's chemistry with where it came from", () => {
    const collector = new LiveTelemetryCollector({
      samples: [
        { sample: "SRR1", totalBytes: 100, chemistrySource: "ENA instrument_model: Illumina NextSeq 500" },
        { sample: "S2", totalBytes: 100, chemistrySource: "Detected from reads" },
      ],
      sampleMeta: {},
      negativePatterns: ["ntc"],
      targetCount: 10,
      locusToPool: LOCUS_TO_POOL,
      workerCount: 1,
      startedAt: 0,
    });
    collector.finishDemux("SRR1", 0, makeDemuxSummary("SRR1", { nextseq_used: true, chemistry_source: "explicit" }));
    const [srr, s2] = collector.snapshot(10, null, true).samples;
    expect(srr).toMatchObject({ chemistry: "2-colour", chemistrySource: "ENA instrument_model: Illumina NextSeq 500" });
    expect(s2).toMatchObject({ chemistrySource: "Detected from reads" });
    expect(s2).not.toHaveProperty("chemistry");
  });

  it("pre-hydrates demux state for re-call runs", () => {
    const collector = new LiveTelemetryCollector({
      samples: [{ sample: "S1", totalBytes: 0 }],
      sampleMeta: {},
      negativePatterns: ["ntc"],
      targetCount: 10,
      locusToPool: LOCUS_TO_POOL,
      workerCount: 2,
      startedAt: 1000,
      isRecall: true,
      initialDemuxSummaries: [makeDemuxSummary("S1")],
    });
    const snap = collector.snapshot(1500, null, true);
    expect(snap.isRecall).toBe(true);
    expect(snap.demuxDone).toBe(1);
    expect(snap.samples[0]!.stage).toBe("demuxed");
    expect(snap.funnel.kept).toBe(8_450);
  });
});

describe("evaluateLiveAlerts & classifyLiveSample", () => {
  it("triggers wrong-panel alert when >45% of pairs miss primers", () => {
    const collector = new LiveTelemetryCollector({
      samples: [
        { sample: "S1", totalBytes: 1000 },
        { sample: "S2", totalBytes: 1000 },
        { sample: "S3", totalBytes: 1000 },
      ],
      sampleMeta: {},
      negativePatterns: ["ntc"],
      targetCount: 10,
      locusToPool: LOCUS_TO_POOL,
      workerCount: 2,
      startedAt: 0,
    });
    for (const s of ["S1", "S2", "S3"]) {
      collector.finishDemux(
        s,
        0,
        makeDemuxSummary(s, {
          input_pairs: 10_000,
          dropped_no_fwd_primer: 6_000,
          dropped_no_rev_primer: 2_000,
          demuxed_pairs: 1_850,
          filtered_pairs: 1_750,
          pairs_in: 1_750,
          pairs_merged: 800,
          pairs_joined: 0,
          loci_with_reads: 1,
        })
      );
    }
    const snap = collector.snapshot(1000, 10, true);
    const alerts = evaluateLiveAlerts(snap, DEFAULT_QC_THRESHOLDS);
    expect(alerts.some((a) => a.id === "wrong-panel" && a.severity === "err")).toBe(true);
    expect(classifyLiveSample(snap.samples[0]!, 10, DEFAULT_QC_THRESHOLDS).key).toBe("fail");
  });

  it("triggers live NTC contamination and single-pool dropout alerts", () => {
    const samples = [
      { sample: "S1", totalBytes: 1000 },
      { sample: "S2", totalBytes: 1000 },
      { sample: "S3", totalBytes: 1000 },
      { sample: "S4", totalBytes: 1000 },
      { sample: "S5", totalBytes: 1000 },
      { sample: "Blank_A12", totalBytes: 1000 },
    ];
    const collector = new LiveTelemetryCollector({
      samples,
      sampleMeta: {
        Blank_A12: { sample: "Blank_A12", well: "A12", role: "neg" },
      },
      negativePatterns: ["blank", "ntc"],
      targetCount: 10,
      locusToPool: LOCUS_TO_POOL,
      workerCount: 2,
      startedAt: 0,
    });

    const d1OnlyRows = [
      "S\tL1\tAAAA\t150\t1\t-20\t12\tNA",
      "S\tL2\tAAAA\t150\t1\t-20\t12\tNA",
      "S\tL3\tAAAA\t150\t1\t-20\t12\tNA",
      "S\tL4\tAAAA\t150\t1\t-20\t12\tNA",
      "S\tL5\tAAAA\t150\t1\t-20\t12\tNA",
    ].join("\n");

    for (const s of ["S1", "S2", "S3", "S4", "S5"]) {
      collector.finishDemux(s, 0, makeDemuxSummary(s));
      collector.finishCall(s, 0, makeCallSummary(s, { loci_called: 5 }), CALLS_HEADER, d1OnlyRows);
    }
    collector.finishDemux(
      "Blank_A12",
      0,
      makeDemuxSummary("Blank_A12", { loci_with_reads: 7, pairs_merged: 2_500, pairs_joined: 0 })
    );

    const snap = collector.snapshot(2000, 10, true);
    const alerts = evaluateLiveAlerts(snap, DEFAULT_QC_THRESHOLDS);
    expect(alerts.some((a) => a.id === "ntc-contam")).toBe(true);
    expect(alerts.some((a) => a.id === "pool-dropout" && a.text.includes("R1.2"))).toBe(true);
  });

  it("triggers live primer-dimers warning when >=25% of pairs are primer-dimers", () => {
    const collector = new LiveTelemetryCollector({
      samples: [
        { sample: "S1", totalBytes: 1000 },
        { sample: "S2", totalBytes: 1000 },
        { sample: "S3", totalBytes: 1000 },
      ],
      sampleMeta: {},
      negativePatterns: ["ntc"],
      targetCount: 10,
      locusToPool: LOCUS_TO_POOL,
      workerCount: 2,
      startedAt: 0,
    });
    for (const s of ["S1", "S2", "S3"]) {
      collector.finishDemux(
        s,
        0,
        makeDemuxSummary(s, {
          input_pairs: 10_000,
          dropped_no_fwd_primer: 200,
          dropped_no_rev_primer: 100,
          dropped_mismatched_primers: 100,
          dropped_ambiguous_primer: 0,
          dropped_primer_dimer: 3_000,
          demuxed_pairs: 6_600,
          filtered_pairs: 6_500,
          pairs_in: 6_500,
          pairs_merged: 6_000,
          pairs_joined: 100,
          pairs_dropped_short: 100,
          pairs_dropped_overlap: 100,
          pairs_dropped_n: 50,
          pairs_dropped_ee: 150,
        })
      );
    }
    const snap = collector.snapshot(1000, 10, true);
    const alerts = evaluateLiveAlerts(snap, DEFAULT_QC_THRESHOLDS);
    expect(alerts.some((a) => a.id === "primer-dimers" && a.severity === "warn")).toBe(true);
    expect(alerts.some((a) => a.id === "wrong-panel")).toBe(false);
  });
});

describe("LiveTelemetryCollector download throughput", () => {
  const MiB = 1024 * 1024;
  const t0 = 2_000_000;
  const collector = (samples = ["A", "B"]) =>
    new LiveTelemetryCollector({
      samples: samples.map((sample) => ({ sample, totalBytes: 100 * MiB })),
      sampleMeta: {},
      negativePatterns: [],
      targetCount: 10,
      locusToPool: LOCUS_TO_POOL,
      workerCount: 2,
      startedAt: t0,
    });
  /** One worker progress message: `downloadBytes` so far for the attempt, at `atMs`. */
  const download = (c: LiveTelemetryCollector, sample: string, wi: number, downloadBytes: number, atMs: number, downloading = true) =>
    c.progressDemux(sample, wi, downloadBytes / 2, undefined, { downloadBytes, downloading, atMs });
  const sampleOf = (c: LiveTelemetryCollector, sample: string, nowMs: number) =>
    c.snapshot(nowMs).samples.find((s) => s.sample === sample)!;

  it("derives a sample's rate and the run's aggregate from its downloadBytes over the window", () => {
    const c = collector();
    c.startDemux("A", 0, { transport: "aws-odp-sra", atMs: t0 });
    c.startDemux("B", 1, { transport: "ena-fastq", fallbackReason: "not-in-odp", atMs: t0 });
    for (let s = 1; s <= 4; s++) {
      download(c, "A", 0, s * 10 * MiB, t0 + s * 1000);
      download(c, "B", 1, s * 0.5 * MiB, t0 + s * 1000);
    }
    const snap = c.snapshot(t0 + 4000);
    const [a, b] = snap.samples;
    expect(a).toMatchObject({ transport: "aws-odp-sra", downloadBytes: 40 * MiB });
    expect(a!.downloadRate).toBeCloseTo(10 * MiB, -3);
    expect(b).toMatchObject({ transport: "ena-fastq", fallbackReason: "not-in-odp" });
    expect(b!.downloadRate).toBeCloseTo(0.5 * MiB, -3);
    expect(snap.downloadRate).toBeCloseTo(10.5 * MiB, -3);
  });

  it("drops back with a failed attempt instead of counting negative bytes, then measures the new attempt", () => {
    const c = collector(["A"]);
    c.startDemux("A", 0, { transport: "aws-odp-sra", atMs: t0 });
    download(c, "A", 0, 5 * MiB, t0 + 1000);
    download(c, "A", 0, 10 * MiB, t0 + 2000);
    // The attempt failed and its bytes were taken back; the retry starts from zero.
    download(c, "A", 0, 0, t0 + 2500);
    let a = sampleOf(c, "A", t0 + 2500);
    expect(a.downloadBytes).toBe(0);
    expect(a.downloadRate).toBe(0);
    download(c, "A", 0, 2 * MiB, t0 + 3500);
    a = sampleOf(c, "A", t0 + 3500);
    expect(a.downloadRate).toBeCloseTo(2 * MiB, -3);
  });

  it("decays to zero when no bytes arrive (a stall), and shows no sample rate once the download is done", () => {
    const c = collector(["A", "B"]);
    c.startDemux("A", 0, { transport: "ena-fastq", atMs: t0 });
    c.startDemux("B", 1, { transport: "ena-fastq", atMs: t0 });
    download(c, "A", 0, 3 * MiB, t0 + 1000);
    download(c, "A", 0, 6 * MiB, t0 + 2000);
    const fresh = c.snapshot(t0 + 2000);
    expect(fresh.samples[0]!.downloadRate).toBeCloseTo(3 * MiB, -3);
    // A stalls: the rate falls as the window slides past its last bytes, and reaches zero.
    const stalling = sampleOf(c, "A", t0 + 3500).downloadRate!;
    expect(stalling).toBeGreaterThan(0);
    expect(stalling).toBeLessThan(3 * MiB);
    const stalled = c.snapshot(t0 + 10_000);
    expect(stalled.samples[0]!.downloadRate).toBe(0);
    expect(stalled.downloadRate).toBe(0);

    // B finishes downloading and starts reading back: no per-sample rate, but its bytes still count in the aggregate.
    download(c, "B", 1, 4 * MiB, t0 + 11_000);
    download(c, "B", 1, 8 * MiB, t0 + 12_000, false);
    const after = c.snapshot(t0 + 12_000);
    expect(after.samples[1]!.downloadRate).toBeUndefined();
    expect(after.downloadRate).toBeGreaterThan(0);
  });

  it("a finished or failed sample keeps its transport but stops reporting a rate", () => {
    const c = collector(["A"]);
    c.startDemux("A", 0, { transport: "aws-odp-sra", atMs: t0 });
    download(c, "A", 0, 5 * MiB, t0 + 1000);
    c.failDemux("A", 0);
    const a = sampleOf(c, "A", t0 + 1000);
    expect(a.downloadRate).toBeUndefined();
    expect(a.downloadBytes).toBe(0);
  });
});
