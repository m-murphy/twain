import { describe, expect, it } from "vitest";
import {
  computeRunQc,
  naturalCompare,
  normalizeFlagName,
  parseCallsBySample,
  reapplyQcThresholds,
} from "../src/lib/qc";
import {
  BUILTIN_QC_PROFILES,
  normalizeQcThresholds,
} from "../src/lib/qcThresholds";
import type { CallSummary, DemuxSummary } from "../src/types";

function makeDemux(sample: string, inputPairs: number, mergedPairs: number): DemuxSummary {
  return {
    sample,
    input_pairs: inputPairs,
    no_dimers: inputPairs,
    amplicon_pairs: mergedPairs,
    filtered_pairs: mergedPairs,
    loci_with_reads: 10,
    merged_pairs: mergedPairs,
    dropped_pairs: inputPairs - mergedPairs,
    evidence_bytes: 1024,
    dropped_dimer: 0,
    dropped_no_fwd_primer: 0,
    dropped_no_rev_primer: 0,
    dropped_short_after_trim: 0,
    filter_dropped_short: 0,
    filter_dropped_n: 0,
    filter_dropped_ee: 0,
    filter_dropped_phix: 0,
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
});
