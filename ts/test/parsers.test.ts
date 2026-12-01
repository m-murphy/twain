import { describe, expect, it } from "vitest";
import {
  buildReadCountsByStage,
  ensurePoolColumn,
  MemoryEvidenceStore,
  parseCallsTsv,
  parseContaminationTsv,
  parseDensities,
  parseSamplesTsv,
  sampleIdFromFilename,
} from "../src/index.js";

describe("parsers and helpers", () => {
  it("extracts sample IDs like cutadapt_process.sh", () => {
    expect(sampleIdFromFilename("S1_L001_R1_001.fastq.gz")).toBe("S1_L001");
    expect(sampleIdFromFilename("/path/to/Zanz_MH_07_1A_R2.fastq.gz")).toBe("Zanz_MH_07_1A");
    expect(sampleIdFromFilename("AB_R1.fq")).toBe("AB");
    expect(sampleIdFromFilename("unpaired.fastq.gz")).toBeNull();
  });

  it("appends pool column only when absent", () => {
    const raw = "target_name\tfwd_primer\trev_primer\nL1\tACGT\tTGCA\n";
    expect(ensurePoolColumn(raw, "D1.1")).toBe("target_name\tfwd_primer\trev_primer\tpool\nL1\tACGT\tTGCA\tD1.1\n");
    const withPool = "target_name\tfwd_primer\trev_primer\tpool\nL1\tACGT\tTGCA\tR1.2\n";
    expect(ensurePoolColumn(withPool, "D1.1")).toBe(withPool);
  });

  it("parses densities TSV skipping comments and headers", () => {
    const d = parseDensities("# comment\nsample\tdensity\nS1\t1000\nS2\t0\nS3\t25.5\n");
    expect(d.get("S1")).toBe(1000);
    expect(d.has("S2")).toBe(false);
    expect(d.get("S3")).toBe(25.5);
  });

  it("parses calls.tsv including major/NA fields and flags", () => {
    const tsv = [
      "sample\tlocus\tasv\treads\tshare\tlog10_tail\tlog10_odds\tneeds_prior\texpected_templates\tchimera_score\tstutter_rate\tdamage_delta\tsingle_read_ratio\tcrosstalk_p\tplate_match_frac\tflags",
      "S1\tL1\tACGT\t500\t0.9500\tmajor\t0.000\tfalse\t95.00\t0.00\t0.00e0\t0.000\t0.00\tNA\tNA\t",
      "S1\tL1\tACGA\t25\t0.0500\t-6.250\t1.301\tfalse\t5.00\t0.00\t1.20e-4\t0.750\t0.00\t2.40e-3\t0.650\tdamage;cross_talk(expected 0.12 pairs)",
    ].join("\n");
    const rows = parseCallsTsv(tsv);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.log10Tail).toBeNull();
    expect(rows[0]!.crosstalkP).toBeNull();
    expect(rows[0]!.plateMatchFrac).toBeNull();
    expect(rows[0]!.flags).toEqual([]);
    expect(rows[1]!.log10Tail).toBe(-6.25);
    expect(rows[1]!.crosstalkP).toBeCloseTo(2.4e-3);
    expect(rows[1]!.plateMatchFrac).toBeCloseTo(0.65);
    expect(rows[1]!.flags).toEqual(["damage", "cross_talk(expected 0.12 pairs)"]);
  });

  it("parses samples.tsv, contamination.tsv, and builds read counts by stage", () => {
    const samples = parseSamplesTsv(
      "sample\tpairs\tloci_called\tprior_genomes\tgenomes\tdamage\tdetection_share\nS1\t10000\t165\tNA\t42.5\t1.00e-4\t0.0235\n"
    );
    expect(samples[0]).toEqual({
      sample: "S1",
      pairs: 10000,
      lociCalled: 165,
      priorGenomes: null,
      genomes: 42.5,
      damage: 1e-4,
      detectionShare: 0.0235,
    });

    const contam = parseContaminationTsv(
      "# cross-talk rate 1.000e-5 from 0 negative controls\nsample\tbest_match\tmatch_fraction\tinformative_loci\nS1\tS2\t0.125\t40\nS2\t\t\t\n"
    );
    expect(contam).toEqual([
      { sample: "S1", bestMatch: "S2", matchFraction: 0.125, informativeLoci: 40 },
      { sample: "S2", bestMatch: null, matchFraction: null, informativeLoci: null },
    ]);

    const stages = buildReadCountsByStage(
      [
        {
          sample: "S1",
          inputPairs: 1200,
          noDimers: 1150,
          ampliconPairs: 1100,
          filteredPairs: 1050,
          lociWithReads: 1,
          mergedPairs: 1000,
          droppedPairs: 50,
          evidenceBytes: 512,
        },
      ],
      "sample\tlocus\tasv\treads\tshare\tlog10_tail\tlog10_odds\tneeds_prior\texpected_templates\tchimera_score\tstutter_rate\tdamage_delta\tsingle_read_ratio\tcrosstalk_p\tplate_match_frac\tflags\n" +
        "S1\tL1\tACGT\t500\t0.9500\tmajor\t0.000\tfalse\t95.00\t0.00\t0.00e0\t0.000\t0.00\tNA\tNA\t\n" +
        "S1\tL1\tACGA\t25\t0.0500\t-6.250\t0.000\tfalse\t5.00\t0.00\t0.00e0\t0.000\t0.00\tNA\tNA\t\n"
    );
    expect(stages[0]!.calledPairs).toBe(525);
  });

  it("round-trips bytes through MemoryEvidenceStore", async () => {
    const store = new MemoryEvidenceStore();
    await store.write("S1", new Uint8Array([1, 2, 3, 4]));
    expect(Array.from(await store.read("S1"))).toEqual([1, 2, 3, 4]);
    await store.remove("S1");
    await expect(store.read("S1")).rejects.toThrow(/S1/);
  });
});
