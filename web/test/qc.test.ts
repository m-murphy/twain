import { describe, expect, it } from "vitest";
import {
  buildCleanCallsTsv,
  classifyRerunAction,
  computeDepthSkew,
  computeRunQc,
  findContamSourcesForSample,
  hasMeaningfulGenomes,
  isSpeciesMarkerLocus,
  naturalCompare,
  normalizeFlagName,
  parseCallsBySample,
  reapplyQcThresholds,
} from "../src/lib/qc";
import {
  BUILTIN_QC_PROFILES,
  normalizeQcThresholds,
} from "../src/lib/qcThresholds";
import { buildIndexContext } from "../src/lib/indexContext";
import {
  annotateContamSources,
  bestPlateMatch,
  plateIndexHighlight,
  runIndexNote,
  sharedIndexLabel,
} from "../src/lib/qcIndexContext";
import type { CallSummary, DemuxSummary, SampleMeta } from "../src/types";

/**
 * Full §C9 summary that conserves pairs. `kept` pairs merge; the remainder is split between
 * a no-forward-primer drop (half) and an overlap failure in Pass 1 (the rest).
 */
function makeDemux(sample: string, input: number, kept: number): DemuxSummary {
  const lost = input - kept;
  const noFwd = Math.floor(lost / 2);
  const overlap = lost - noFwd;
  const demuxed = input - noFwd;
  return {
    sample,
    input_pairs: input,
    dropped_no_fwd_primer: noFwd,
    dropped_no_rev_primer: 0,
    dropped_mismatched_primers: 0,
    dropped_ambiguous_primer: 0,
    dropped_primer_dimer: 0,
    demuxed_pairs: demuxed,
    trimmed_readthrough: 0,
    dropped_short: 0,
    dropped_phix: 0,
    filtered_pairs: demuxed,
    loci_with_reads: 10,
    haplotypes: 20,
    pairs_in: demuxed,
    pairs_merged: kept,
    pairs_joined: 0,
    pairs_dropped_short: 0,
    pairs_dropped_overlap: overlap,
    pairs_dropped_n: 0,
    pairs_dropped_ee: 0,
    evidence_bytes: 1024,
    nextseq_used: false,
    chemistry_source: "header",
    instrument_id: null,
    platform: null,
    flowcell_id: null,
    sequencing_run: null,
    multiple_runs_in_file: false,
  };
}

/** A §C9 summary with every counter non-zero and distinct; conserves pairs by construction. */
function makeFullDemux(
  sample: string,
  c: {
    noFwd: number;
    noRev: number;
    mismatched: number;
    ambiguous: number;
    dimer: number;
    short: number;
    phix: number;
    merged: number;
    joined: number;
    pShort: number;
    overlap: number;
    n: number;
    ee: number;
  }
): DemuxSummary {
  const pairsIn = c.merged + c.joined + c.pShort + c.overlap + c.n + c.ee;
  const demuxed = c.short + c.phix + pairsIn;
  const input = c.noFwd + c.noRev + c.mismatched + c.ambiguous + c.dimer + demuxed;
  return {
    ...makeDemux(sample, input, c.merged),
    dropped_no_fwd_primer: c.noFwd,
    dropped_no_rev_primer: c.noRev,
    dropped_mismatched_primers: c.mismatched,
    dropped_ambiguous_primer: c.ambiguous,
    dropped_primer_dimer: c.dimer,
    demuxed_pairs: demuxed,
    trimmed_readthrough: 9,
    dropped_short: c.short,
    dropped_phix: c.phix,
    filtered_pairs: pairsIn,
    pairs_in: pairsIn,
    pairs_merged: c.merged,
    pairs_joined: c.joined,
    pairs_dropped_short: c.pShort,
    pairs_dropped_overlap: c.overlap,
    pairs_dropped_n: c.n,
    pairs_dropped_ee: c.ee,
  };
}

function makeCall(sample: string, pairs: number, lociCalled: number): CallSummary {
  return {
    sample,
    pairs,
    loci_called: lociCalled,
    total_calls: lociCalled,
    minor_calls: 0,
    prior_genomes: null,
    genomes: 500,
    damage: 0.001,
    detection_share: 0.01,
  };
}

describe("QC metrics, verdicts, pool dropouts, and flag normalization", () => {
  it("strips parenthesized flag parameters and sorts naturally", () => {
    expect(normalizeFlagName("cross_talk(expected 0.42 pairs)")).toBe("cross_talk");
    expect(normalizeFlagName("matches_plate_sample(S1, 80% of loci)")).toBe("matches_plate_sample");
    expect(["Plate 10", "Plate 2", "Plate 1"].sort(naturalCompare)).toEqual([
      "Plate 1",
      "Plate 2",
      "Plate 10",
    ]);
  });

  it("keeps verdict pass on routine minor-allele artifact flags and excludes flagged alleles from MOI", () => {
    const locusToPool: Record<string, string> = {};
    for (let i = 1; i <= 10; i++) locusToPool[`L${i}`] = "D1.1";

    const rows = ["sample\tlocus\tseq\treads\tshare\tlog10_tail\tlog10_odds\tflags"];
    for (let i = 1; i <= 10; i++) {
      rows.push(`S1\tL${i}\tAAAA${i}\t200\t0.95\t-50.0\t0.00\tNA`);
    }
    // Add 3 flagged minor artifact alleles at L1 and L2 (should NOT inflate MOI or flip verdict to warn)
    rows.push("S1\tL1\tCCCC1\t5\t0.02\t-6.1\t0.00\tcross_talk(expected 0.42 pairs)");
    rows.push("S1\tL1\tGGGG1\t4\t0.02\t-5.5\t0.00\tchimera");
    rows.push("S1\tL2\tTTTT2\t6\t0.02\t-7.2\t0.00\tcross_talk(expected 0.11 pairs)");

    const qc = computeRunQc({
      demuxSummaries: [makeDemux("S1", 2500, 2000), makeDemux("NTC_1", 10, 5)],
      callSummaries: [makeCall("S1", 2000, 10), makeCall("NTC_1", 5, 0)],
      contamSummary: { rate: 0.00002, negatives: 1, n_flags: 2 },
      contamEnabled: true,
      callsTsv: rows.join("\n") + "\n",
      locusToPool,
      sampleMeta: {},
      negativePatterns: ["ntc", "neg"],
    });

    expect(qc.verdict).toBe("pass");
    expect(qc.crosstalkStatus).toBe("measured");
    expect(qc.crosstalkNegativesUsed).toBe(1);
    expect(qc.flagBreakdown).toEqual({ cross_talk: 2, chimera: 1 });
    expect(qc.reasons?.some((r) => r.severity === "info")).toBe(true);

    const s1 = qc.samples.find((s) => s.sample === "S1")!;
    expect(s1.status).toBe("pass");
    expect(s1.moi).toBe(1); // flagged artifacts excluded
    const ntc = qc.samples.find((s) => s.sample === "NTC_1")!;
    expect(ntc.status).toBe("neg-ok");
    expect(ntc.moi).toBe(0);
  });

  it("distinguishes cross-talk not_run vs assumed vs measured", () => {
    const locusToPool = { L1: "D1.1" };
    const callsTsv = "sample\tlocus\tseq\treads\tshare\tlog10_tail\tlog10_odds\tflags\nS1\tL1\tAAAA\t100\t1.0\t-40\t0\tNA\n";

    const off = computeRunQc({
      demuxSummaries: [makeDemux("S1", 100, 100)],
      callSummaries: [makeCall("S1", 100, 1)],
      contamSummary: null,
      contamEnabled: false,
      callsTsv,
      locusToPool,
      sampleMeta: {},
      negativePatterns: ["ntc"],
    });
    expect(off.crosstalkStatus).toBe("not_run");

    const assumed = computeRunQc({
      demuxSummaries: [makeDemux("S1", 100, 100)],
      callSummaries: [makeCall("S1", 100, 1)],
      contamSummary: { rate: 0.0001, negatives: 0, n_flags: 0 },
      contamEnabled: true,
      callsTsv,
      locusToPool,
      sampleMeta: {},
      negativePatterns: ["ntc"],
    });
    expect(assumed.crosstalkStatus).toBe("assumed");
  });

  it("detects single-pool dropout and assigns accurate failure labels", () => {
    const locusToPool: Record<string, string> = {};
    for (let i = 1; i <= 6; i++) locusToPool[`A${i}`] = "D1.1";
    for (let i = 1; i <= 6; i++) locusToPool[`B${i}`] = "R1.2";

    const rows = ["sample\tlocus\tseq\treads\tshare\tlog10_tail\tlog10_odds\tflags"];
    // S_ok has both pools
    for (let i = 1; i <= 6; i++) {
      rows.push(`S_ok\tA${i}\tAAAA\t120\t1.0\t-40\t0\tNA`);
      rows.push(`S_ok\tB${i}\tTTTT\t110\t1.0\t-40\t0\tNA`);
    }
    // S_drop has all 6 of D1.1 (100%) and 0 of R1.2 (0%) -> total 50% loci, single-pool dropout!
    for (let i = 1; i <= 6; i++) {
      rows.push(`S_drop\tA${i}\tAAAA\t150\t1.0\t-40\t0\tNA`);
    }
    // S_lowloci has 4 of 12 loci (33%, 2 per pool) at high depth (200x) -> should be labeled "Low loci", NOT "Low depth"
    for (let i = 1; i <= 2; i++) {
      rows.push(`S_lowloci\tA${i}\tAAAA\t200\t1.0\t-40\t0\tNA`);
      rows.push(`S_lowloci\tB${i}\tTTTT\t200\t1.0\t-40\t0\tNA`);
    }

    const qc = computeRunQc({
      demuxSummaries: [
        makeDemux("S_ok", 2000, 1800),
        makeDemux("S_drop", 1000, 900),
        makeDemux("S_lowloci", 1000, 800),
      ],
      callSummaries: [makeCall("S_ok", 1800, 12), makeCall("S_drop", 900, 6), makeCall("S_lowloci", 800, 4)],
      contamSummary: null,
      contamEnabled: false,
      callsTsv: rows.join("\n") + "\n",
      locusToPool,
      sampleMeta: {},
      negativePatterns: ["ntc"],
    });

    const sDrop = qc.samples.find((s) => s.sample === "S_drop")!;
    expect(sDrop.poolDropouts).toEqual(["R1.2"]);
    expect(sDrop.status).toBe("warn");
    expect(sDrop.statusLabel).toBe("Pool dropout");

    const sLow = qc.samples.find((s) => s.sample === "S_lowloci")!;
    expect(sLow.status).toBe("fail");
    expect(sLow.statusLabel).toContain("Low loci");

    const r12 = qc.pools?.find((p) => p.pool === "R1.2")!;
    expect(r12.samplesWithDropout).toBe(1);
    expect(qc.reasons?.some((r) => r.text.includes("Single-pool dropout"))).toBe(true);
  });

  it("indexes calls.tsv once via parseCallsBySample with log10Tail and normalized flagNames", () => {
    const tsv = [
      "sample\tlocus\tseq\treads\tshare\tlog10_tail\tlog10_odds\tflags",
      "S1\tL1\tACGT\t50\t0.9\t-23.4\t1.25\tcross_talk(expected 0.1 pairs)",
      "S2\tL1\tTGCA\t80\t1.0\t-41.0\t0.00\tNA",
    ].join("\n");
    const map = parseCallsBySample(tsv);
    expect(map.get("S1")?.[0]?.log10Tail).toBe("-23.4");
    expect(map.get("S1")?.[0]?.flagNames).toEqual(["cross_talk"]);
    expect(map.get("S2")?.[0]?.flags).toEqual([]);
  });

  it("re-evaluates verdicts and statuses live when switching QC threshold profiles", () => {
    const locusToPool: Record<string, string> = {};
    for (let i = 1; i <= 10; i++) locusToPool[`L${i}`] = "D1.1";

    // Sample S1 has 7/10 loci (70%) at 25x depth:
    // - Fails under Strict (pass>=90%, fail<70% or depth<50x)
    // - Warns/Partial under Standard (pass>=80%, fail<50%, depth>=20x)
    // - Passes under Low-Density / DBS (pass>=60%, depth>=10x)
    const rows = ["sample\tlocus\tseq\treads\tshare\tlog10_tail\tlog10_odds\tflags"];
    for (let i = 1; i <= 7; i++) {
      rows.push(`S1\tL${i}\tAAAA${i}\t25\t1.0\t-20\t0\tNA`);
    }

    const baseQc = computeRunQc({
      demuxSummaries: [makeDemux("S1", 250, 200)],
      callSummaries: [makeCall("S1", 200, 7)],
      contamSummary: null,
      contamEnabled: false,
      callsTsv: rows.join("\n") + "\n",
      locusToPool,
      sampleMeta: {},
      negativePatterns: ["ntc"],
    });

    const standard = BUILTIN_QC_PROFILES.find((p) => p.id === "builtin:standard")!.thresholds;
    const strict = BUILTIN_QC_PROFILES.find((p) => p.id === "builtin:strict")!.thresholds;
    const dbs = BUILTIN_QC_PROFILES.find((p) => p.id === "builtin:low-density")!.thresholds;

    const qcStd = reapplyQcThresholds(baseQc, standard);
    expect(qcStd.samples[0]!.status).toBe("warn");
    expect(qcStd.verdict).toBe("fail"); // 0% clinical pass rate < 75%

    const qcStrict = reapplyQcThresholds(baseQc, strict);
    expect(qcStrict.samples[0]!.status).toBe("fail");
    expect(qcStrict.samples[0]!.statusLabel).toBe("Low depth");

    const qcDbs = reapplyQcThresholds(baseQc, dbs);
    expect(qcDbs.samples[0]!.status).toBe("pass");
    expect(qcDbs.verdict).toBe("pass");
  });

  it("normalizes and enforces ordering invariants on QC thresholds", () => {
    const norm = normalizeQcThresholds({
      samplePassLociPct: 60,
      sampleFailLociPct: 90, // invalid > pass -> clamped to 60
      locusWarnDropoutPct: 50,
      locusLowDropoutPct: 20, // invalid < warn -> clamped to 50
      runPassRateWarnPct: 80,
      runPassRateFailPct: 95, // invalid > warn -> clamped to 80
    });
    expect(norm.sampleFailLociPct).toBe(60);
    expect(norm.locusLowDropoutPct).toBe(50);
    expect(norm.runPassRateFailPct).toBe(80);
  });
  it("funnel_stages_sum_to_input: builds the seven §C10 stages from every demux and Pass-1 counter", () => {
    const qc = computeRunQc({
      demuxSummaries: [
        makeFullDemux("S1", { noFwd: 11, noRev: 7, mismatched: 3, ambiguous: 2, dimer: 8, short: 5, phix: 4, merged: 800, joined: 30, pShort: 6, overlap: 9, n: 1, ee: 13 }),
        makeFullDemux("S2", { noFwd: 21, noRev: 17, mismatched: 13, ambiguous: 12, dimer: 14, short: 15, phix: 14, merged: 600, joined: 40, pShort: 16, overlap: 19, n: 11, ee: 23 }),
        makeFullDemux("S3", { noFwd: 1, noRev: 2, mismatched: 3, ambiguous: 4, dimer: 7, short: 5, phix: 6, merged: 70, joined: 8, pShort: 9, overlap: 10, n: 11, ee: 12 }),
      ],
      callSummaries: [makeCall("S1", 830, 10), makeCall("S2", 640, 10), makeCall("S3", 78, 10)],
      contamSummary: null,
      contamEnabled: false,
      callsTsv: "sample\tlocus\tseq\treads\tshare\tlog10_tail\tlog10_odds\tflags\n",
      locusToPool: { L1: "D1.1" },
      sampleMeta: {},
      negativePatterns: ["ntc", "neg"],
    });
    const f = qc.funnel;
    expect(f).toEqual({
      input: 1862,
      kept: 1548,
      noPrimer: 59,
      primerDimers: 29,
      primerMismatch: 37,
      shortOrPhix: 49,
      lowQuality: 71,
      unmerged: 69,
    });
    expect(
      f.kept + f.noPrimer + f.primerDimers + f.primerMismatch + f.shortOrPhix + f.lowQuality + f.unmerged
    ).toBe(f.input);
  });

  it("computes the merge rate from merged plus joined pairs", () => {
    const qc = computeRunQc({
      demuxSummaries: [
        makeFullDemux("S1", { noFwd: 10, noRev: 10, mismatched: 10, ambiguous: 5, dimer: 5, short: 10, phix: 10, merged: 600, joined: 200, pShort: 40, overlap: 40, n: 30, ee: 30 }),
      ],
      callSummaries: [makeCall("S1", 777, 10)],
      contamSummary: null,
      contamEnabled: false,
      callsTsv: "sample\tlocus\tseq\treads\tshare\tlog10_tail\tlog10_odds\tflags\n",
      locusToPool: { L1: "D1.1" },
      sampleMeta: {},
      negativePatterns: ["ntc", "neg"],
    });
    const row = qc.samples.find((r) => r.sample === "S1")!;
    expect(row.inputPairs).toBe(1000);
    expect(row.mergedPairs).toBe(800);
    expect(row.mergeRate).toBeCloseTo(0.8, 10);
    expect(row.primerDimerPairs).toBe(5);
    expect(row.primerDimerRate).toBeCloseTo(0.005, 10);
  });

  it("adds a post-run primer-dimer warning reason when >=25% of input pairs are primer-dimers", () => {
    const qc = computeRunQc({
      demuxSummaries: [
        makeFullDemux("S1", { noFwd: 10, noRev: 10, mismatched: 10, ambiguous: 0, dimer: 300, short: 10, phix: 0, merged: 600, joined: 40, pShort: 10, overlap: 0, n: 5, ee: 5 }),
      ],
      callSummaries: [makeCall("S1", 640, 1)],
      contamSummary: null,
      contamEnabled: false,
      callsTsv: "sample\tlocus\tseq\treads\tshare\tlog10_tail\tlog10_odds\tflags\nS1\tL1\tACGT\t250\t1.0\t-30\t20\tNA\n",
      locusToPool: { L1: "D1.1" },
      sampleMeta: {},
      negativePatterns: ["ntc", "neg"],
    });
    expect(qc.verdict).toBe("warn");
    expect(
      qc.reasons?.some((r) => r.severity === "warn" && r.text.includes("High primer-dimer rate (30.0%"))
    ).toBe(true);
    const row = qc.samples.find((r) => r.sample === "S1")!;
    expect(row.primerDimerPairs).toBe(300);
    expect(row.primerDimerRate).toBeCloseTo(0.3, 10);
  });

  it("separates non-Pf species markers from Pf dropout alarms and floors sub-80% partial labels", () => {
    const locusToPool: Record<string, string> = {
      PKNH_12_v2_0198893: "D1.1",
      PmUG01_12_v1_1398020: "D1.1+R1.2",
    };
    for (let i = 1; i <= 212; i++) locusToPool[`Pf3D7_01_v3-${i}`] = "D1.1";

    // S_partial has 171 / 214 = 79.906% loci -> must NOT display as "Partial (80%)"
    const rows = ["sample\tlocus\tseq\treads\tshare\tlog10_tail\tlog10_odds\tflags"];
    for (let i = 1; i <= 171; i++) {
      rows.push(`S_partial\tPf3D7_01_v3-${i}\tAAAA\t100\t1.0\t-40\t0\tNA`);
    }
    rows.push("S_partial\tPmUG01_12_v1_1398020\tGGGG\t15\t1.0\t-10\t0\tNA");

    const qc = computeRunQc({
      demuxSummaries: [makeDemux("S_partial", 20000, 18000)],
      callSummaries: [makeCall("S_partial", 18000, 171)],
      contamSummary: null,
      contamEnabled: false,
      callsTsv: rows.join("\n") + "\n",
      locusToPool,
      sampleMeta: {},
      negativePatterns: ["ntc"],
    });

    const sPartial = qc.samples[0]!;
    expect(sPartial.status).toBe("warn");
    expect(sPartial.statusLabel).toBe("Partial (79%)");

    expect(isSpeciesMarkerLocus("PKNH_12_v2-0198893-0199083")).toBe(true);
    expect(isSpeciesMarkerLocus("Pf3D7_01_v3-0145420-0145630")).toBe(false);

    const pknh = qc.loci.find((l) => l.locus === "PKNH_12_v2_0198893")!;
    expect(pknh.isSpeciesMarker).toBe(true);
    expect(pknh.status).toBe("healthy");
    expect(pknh.statusLabel).toBe("Species");
    expect(qc.speciesHits?.some((h) => h.locus === "PmUG01_12_v1_1398020")).toBe(true);
  });

  it("classifies re-run actions, detects contamination sources, computes depth skew, and exports clean calls", () => {
    const locusToPool: Record<string, string> = {};
    for (let i = 1; i <= 10; i++) locusToPool[`L${i}`] = "D1.1";

    const rows = ["sample\tlocus\tseq\treads\tshare\tlog10_tail\tlog10_odds\tflags"];
    for (let i = 1; i <= 10; i++) {
      rows.push(`S_pass\tL${i}\tHAP_A_${i}\t500\t0.98\t-50\t0\tNA`);
      rows.push(`NTC_bad\tL${i}\tHAP_A_${i}\t12\t1.0\t-12\t0\tNA`);
    }
    rows.push("S_pass\tL1\tHAP_NOISE\t4\t0.01\t-5.5\t0\tstutter");
    // S_lowdepth has 8/10 loci (80%) but only 8x median depth -> re-pool / more reads
    for (let i = 1; i <= 8; i++) {
      rows.push(`S_lowdepth\tL${i}\tHAP_B_${i}\t8\t1.0\t-10\t0\tNA`);
    }

    const callsTsv = rows.join("\n") + "\n";
    const qc = computeRunQc({
      demuxSummaries: [
        makeDemux("S_pass", 6000, 5500),
        makeDemux("S_lowdepth", 200, 150),
        makeDemux("S_empty", 10, 5),
        makeDemux("NTC_bad", 300, 200),
      ],
      callSummaries: [
        makeCall("S_pass", 5500, 10),
        makeCall("S_lowdepth", 150, 8),
        { ...makeCall("S_empty", 5, 0), genomes: 2 },
        { ...makeCall("NTC_bad", 200, 10), genomes: 2 },
      ],
      contamSummary: null,
      contamEnabled: false,
      callsTsv,
      locusToPool,
      sampleMeta: {},
      negativePatterns: ["ntc"],
    });

    const sLow = qc.samples.find((s) => s.sample === "S_lowdepth")!;
    const sEmpty = qc.samples.find((s) => s.sample === "S_empty")!;
    expect(classifyRerunAction(sLow)?.action).toBe("re-pool");
    expect(classifyRerunAction(sEmpty)?.action).toBe("re-prep");
    expect(hasMeaningfulGenomes(sEmpty)).toBe(false);
    expect(hasMeaningfulGenomes(qc.samples.find((s) => s.sample === "S_pass")!)).toBe(true);

    const parsed = parseCallsBySample(callsTsv);
    const sources = findContamSourcesForSample("NTC_bad", parsed, qc.samples);
    expect(sources[0]?.sample).toBe("S_pass");
    expect(sources[0]?.overlapPct).toBe(100);

    const clean = buildCleanCallsTsv(callsTsv, qc);
    expect(clean.sampleCount).toBe(1);
    expect(clean.callCount).toBe(10);
    expect(clean.droppedFlaggedCalls).toBe(1);

    // Depth skew with 10 samples spanning 10x to 1000x
    const skewSamples = Array.from({ length: 10 }, (_, idx) => ({
      ...sLow,
      sample: `C${idx}`,
      medianDepth: idx === 9 ? 1000 : 10,
      mergedPairs: idx === 9 ? 50000 : 500,
    }));
    const skew = computeDepthSkew(skewSamples);
    expect(skew).not.toBeNull();
    expect(skew!.ratio).toBe(100);
    expect(skew!.top10ReadSharePct).toBeGreaterThan(80);
  });
});

/**
 * A contaminated negative (NTC_bad) carrying S_src's haplotypes at every locus, plus S_other
 * sharing half of them and carrying `matches_plate_sample(S_src, ...)` flags. Index fixtures
 * layer i7/i5 onto the same plate map.
 */
function contamRun(sampleMeta: Record<string, SampleMeta>) {
  const locusToPool: Record<string, string> = {};
  for (let i = 1; i <= 10; i++) locusToPool[`L${i}`] = "D1.1";
  const rows = ["sample\tlocus\tseq\treads\tshare\tlog10_tail\tlog10_odds\tflags"];
  for (let i = 1; i <= 10; i++) {
    rows.push(`S_src\tL${i}\tHAP_A_${i}\t500\t0.98\t-50\t0\tNA`);
    rows.push(`NTC_bad\tL${i}\tHAP_A_${i}\t12\t1.0\t-12\t0\tNA`);
    const otherHap = i <= 5 ? `HAP_A_${i}` : `HAP_C_${i}`;
    const otherFlag = i <= 6 ? "matches_plate_sample(S_src, 60% of loci)" : "NA";
    rows.push(`S_other\tL${i}\t${otherHap}\t400\t0.97\t-40\t0\t${otherFlag}`);
  }
  const callsTsv = rows.join("\n") + "\n";
  const qc = computeRunQc({
    demuxSummaries: [
      makeDemux("S_src", 6000, 5500),
      makeDemux("S_other", 6000, 5000),
      makeDemux("NTC_bad", 300, 200),
    ],
    callSummaries: [
      makeCall("S_src", 5500, 10),
      makeCall("S_other", 5000, 10),
      { ...makeCall("NTC_bad", 200, 10), genomes: 2 },
    ],
    contamSummary: null,
    contamEnabled: true,
    callsTsv,
    locusToPool,
    sampleMeta,
    negativePatterns: ["ntc"],
  });
  return { qc, parsed: parseCallsBySample(callsTsv) };
}

const PLATE_META: Record<string, SampleMeta> = {
  S_src: { sample: "S_src", plate: "P1", well: "A1" },
  S_other: { sample: "S_other", plate: "P1", well: "A2" },
  NTC_bad: { sample: "NTC_bad", plate: "P1", well: "H12" },
};

function withIndexes(
  indexes: Record<string, { i7?: string; i5?: string }>
): Record<string, SampleMeta> {
  return Object.fromEntries(
    Object.entries(PLATE_META).map(([k, m]) => [k, { ...m, ...indexes[k] }])
  );
}

/** S_src and NTC_bad share an i7; S_src and S_other share an i5. */
const SHARED_INDEX_META = withIndexes({
  S_src: { i7: "ATTACTCG", i5: "TATAGCCT" },
  S_other: { i7: "TCCGGAGA", i5: "TATAGCCT" },
  NTC_bad: { i7: "ATTACTCG", i5: "CCTATCCT" },
});

describe("QC index context annotations", () => {
  it("tags contamination sources of a negative that share its i7 or i5", () => {
    const { qc, parsed } = contamRun(SHARED_INDEX_META);
    const sources = findContamSourcesForSample("NTC_bad", parsed, qc.samples);
    const annotated = annotateContamSources(
      buildIndexContext(SHARED_INDEX_META),
      "NTC_bad",
      sources
    );

    expect(annotated.map((a) => [a.sample, a.overlapPct, a.sharedIndex])).toEqual([
      ["S_src", 100, { i7: "ATTACTCG" }],
      ["S_other", 50, null],
    ]);
  });
});

describe("plate-match best match", () => {
  it("picks the sample named by the most matches_plate_sample flags and tags a shared index", () => {
    const { parsed } = contamRun(SHARED_INDEX_META);
    const ctx = buildIndexContext(SHARED_INDEX_META);

    expect(bestPlateMatch(ctx, "S_other", parsed.get("S_other") ?? [])).toEqual({
      sample: "S_src",
      flaggedCalls: 6,
      pctOfLoci: 60,
      sharedIndex: { i5: "TATAGCCT" },
    });
    expect(bestPlateMatch(ctx, "S_src", parsed.get("S_src") ?? [])).toBeNull();
  });

  it("is absent on runs without index metadata", () => {
    const { parsed } = contamRun(PLATE_META);
    expect(bestPlateMatch(buildIndexContext(PLATE_META), "S_other", parsed.get("S_other") ?? [])).toBeNull();
  });

  it("prefers the most-flagged partner, then the higher loci share, and has no shared index when none is shared", () => {
    const tsv = [
      "sample\tlocus\tseq\treads\tshare\tlog10_tail\tlog10_odds\tflags",
      "X\tL1\tA\t10\t0.1\t-5\t0\tmatches_plate_sample(Y, 90% of loci)",
      "X\tL2\tB\t10\t0.1\t-5\t0\tmatches_plate_sample(Z, 40% of loci);stutter",
      "X\tL3\tC\t10\t0.1\t-5\t0\tmatches_plate_sample(Z, 40% of loci)",
      "X\tL4\tD\t10\t0.1\t-5\t0\tmatches_plate_sample(W, 95% of loci)",
    ].join("\n");
    const calls = parseCallsBySample(tsv).get("X") ?? [];
    const ctx = buildIndexContext({
      X: { sample: "X", i7: "ATTACTCG", i5: "TATAGCCT" },
      Z: { sample: "Z", i7: "TCCGGAGA", i5: "CCTATCCT" },
    });
    expect(bestPlateMatch(ctx, "X", calls)).toEqual({
      sample: "Z",
      flaggedCalls: 2,
      pctOfLoci: 40,
      sharedIndex: null,
    });
  });
});

describe("index metadata is context, not QC evidence", () => {
  it("leaves QC status, verdicts, and flag counts identical with and without i7/i5", () => {
    const without = contamRun(PLATE_META).qc;
    const withIdx = contamRun(SHARED_INDEX_META).qc;

    // The fixture exercises contamination: a failed negative and a plate-match flagged sample.
    expect(without.samples.find((s) => s.sample === "NTC_bad")?.status).toBe("neg-fail");
    expect(without.samples.find((s) => s.sample === "S_other")?.severeFlagCount).toBe(6);

    const summary = (qc: typeof without) => ({
      verdict: qc.verdict,
      reasons: qc.reasons,
      flaggedCalls: qc.flaggedCalls,
      severeFlaggedCalls: qc.severeFlaggedCalls,
      flagBreakdown: qc.flagBreakdown,
      samples: qc.samples.map((s) => [s.sample, s.status, s.statusLabel, s.statusReason, s.flagCount, s.severeFlagCount]),
    });
    expect(summary(withIdx)).toEqual(summary(without));
    expect(withIdx).toEqual(without);

    const strict = normalizeQcThresholds(BUILTIN_QC_PROFILES[0]!.thresholds);
    expect(reapplyQcThresholds(withIdx, strict, SHARED_INDEX_META, ["ntc"])).toEqual(
      reapplyQcThresholds(without, strict, PLATE_META, ["ntc"])
    );
  });
});

describe("plate shared-index highlight", () => {
  it("marks wells sharing an i7 or i5 with the focus well, and its physical neighbours", () => {
    const meta = withIndexes({
      S_src: { i7: "ATTACTCG", i5: "TATAGCCT" },
      S_other: { i7: "TCCGGAGA", i5: "ATAGAGGC" },
      NTC_bad: { i7: "ATTACTCG", i5: "CCTATCCT" },
    });
    const wells = [
      ...Object.values(meta),
      { sample: "B2_far", plate: "P1", well: "B02" },
      { sample: "C1_off", plate: "P1", well: "C1" },
      { sample: "P2_A2", plate: "P2", well: "A2" },
    ];
    const hl = plateIndexHighlight(buildIndexContext(meta), "S_src", wells);

    expect(Object.fromEntries(hl)).toEqual({
      NTC_bad: { sharedIndex: { i7: "ATTACTCG" }, neighbour: false },
      S_other: { sharedIndex: null, neighbour: true },
      B2_far: { sharedIndex: null, neighbour: true },
    });
    expect(plateIndexHighlight(buildIndexContext(meta), null, wells).size).toBe(0);
  });
});

describe("shared-index wording", () => {
  it("labels a shared index as possible index hopping", () => {
    expect(sharedIndexLabel({ i7: "ATTACTCG" })).toBe("shares i7 ATTACTCG: possible index hopping");
    expect(sharedIndexLabel({ i7: "ATTACTCG", i5: "TATAGCCT" })).toBe(
      "shares i7 ATTACTCG and i5 TATAGCCT: possible index hopping"
    );
  });

  it("adds a run-level note only when the sheet has indexes", () => {
    expect(runIndexNote(buildIndexContext(PLATE_META))).toBeNull();
    expect(runIndexNote(buildIndexContext(SHARED_INDEX_META))).toEqual({
      shared: true,
      text: "Non-unique dual indexes: 1 shared i7 group and 1 shared i5 group. Contamination between samples that share an index may be index hopping.",
    });
    const udi = withIndexes({
      S_src: { i7: "ATTACTCG", i5: "TATAGCCT" },
      S_other: { i7: "TCCGGAGA", i5: "ATAGAGGC" },
      NTC_bad: { i7: "CGCTCATT", i5: "CCTATCCT" },
    });
    expect(runIndexNote(buildIndexContext(udi))).toEqual({
      shared: false,
      text: "Unique dual indexes: no sample shares an i7 or i5.",
    });
    const singleIndexed = withIndexes({
      S_src: { i7: "ATTACTCG" },
      S_other: { i7: "TCCGGAGA" },
      NTC_bad: { i7: "CGCTCATT" },
    });
    expect(runIndexNote(buildIndexContext(singleIndexed))).toEqual({
      shared: false,
      text: "No sample shares an i7 or i5.",
    });
  });
});
