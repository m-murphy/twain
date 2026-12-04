import { describe, expect, it } from "vitest";
import {
  buildReadCountsByStage,
  ensurePoolColumn,
  MemoryEvidenceStore,
  parseCallsTsv,
  parseContaminationTsv,
  parseDemuxSummary,
  parseDensities,
  parseSamplesTsv,
  type DemuxSummary,
  sampleIdFromFilename,
} from "../src/index.js";
import { serializeDemuxOptions } from "../src/options.js";

const FULL_SUMMARY_JSON =
  '{"input_pairs":1200,"dropped_no_fwd_primer":40,"dropped_no_rev_primer":30,' +
  '"dropped_mismatched_primers":15,"dropped_ambiguous_primer":5,"dropped_primer_dimer":10,"demuxed_pairs":1100,' +
  '"trimmed_readthrough":75,"dropped_short":25,"dropped_phix":15,"filtered_pairs":1060,' +
  '"loci_with_reads":3,"haplotypes":9,"pairs_in":1060,"pairs_merged":900,"pairs_joined":60,' +
  '"pairs_dropped_short":35,"pairs_dropped_overlap":25,"pairs_dropped_n":15,"pairs_dropped_ee":25,' +
  '"evidence_bytes":512,"nextseq_used":true,"chemistry_source":"header","instrument_id":"VH00123",' +
  '"platform":"NextSeq 2000","flowcell_id":"AAAH3FWM5","sequencing_run":"VH00123_42_AAAH3FWM5",' +
  '"multiple_runs_in_file":false}';

const FULL_SUMMARY: DemuxSummary = {
  sample: "S1",
  inputPairs: 1200,
  droppedNoFwdPrimer: 40,
  droppedNoRevPrimer: 30,
  droppedMismatchedPrimers: 15,
  droppedAmbiguousPrimer: 5,
  droppedPrimerDimer: 10,
  demuxedPairs: 1100,
  trimmedReadthrough: 75,
  droppedShort: 25,
  droppedPhix: 15,
  filteredPairs: 1060,
  lociWithReads: 3,
  haplotypes: 9,
  pairsIn: 1060,
  pairsMerged: 900,
  pairsJoined: 60,
  pairsDroppedShort: 35,
  pairsDroppedOverlap: 25,
  pairsDroppedN: 15,
  pairsDroppedEe: 25,
  evidenceBytes: 512,
  nextseqUsed: true,
  chemistrySource: "header",
  instrumentId: "VH00123",
  platform: "NextSeq 2000",
  flowcellId: "AAAH3FWM5",
  sequencingRun: "VH00123_42_AAAH3FWM5",
  multipleRunsInFile: false,
};

describe("parsers and helpers", () => {
  it("extracts sample IDs like cutadapt_process.sh", () => {
    expect(sampleIdFromFilename("S1_L001_R1_001.fastq.gz")).toBe("S1_L001");
    expect(sampleIdFromFilename("/path/to/RunA_Plate07_1A_R2.fastq.gz")).toBe("RunA_Plate07_1A");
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
      [FULL_SUMMARY],
      "sample\tlocus\tasv\treads\tshare\tlog10_tail\tlog10_odds\tneeds_prior\texpected_templates\tchimera_score\tstutter_rate\tdamage_delta\tsingle_read_ratio\tcrosstalk_p\tplate_match_frac\tflags\n" +
        "S1\tL1\tACGT\t500\t0.9500\tmajor\t0.000\tfalse\t95.00\t0.00\t0.00e0\t0.000\t0.00\tNA\tNA\t\n" +
        "S1\tL1\tACGA\t25\t0.0500\t-6.250\t0.000\tfalse\t5.00\t0.00\t0.00e0\t0.000\t0.00\tNA\tNA\t\n"
    );
    expect(stages).toEqual([
      { sample: "S1", inputPairs: 1200, demuxedPairs: 1100, filteredPairs: 1060, keptPairs: 960, calledPairs: 525 },
    ]);
  });

  it("parses every demux summary key and rejects a missing counter", () => {
    expect(parseDemuxSummary("S1", FULL_SUMMARY_JSON)).toEqual(FULL_SUMMARY);

    const nullMeta = JSON.parse(FULL_SUMMARY_JSON) as Record<string, unknown>;
    for (const k of ["instrument_id", "platform", "flowcell_id", "sequencing_run"]) nullMeta[k] = null;
    const parsed = parseDemuxSummary("S1", JSON.stringify(nullMeta));
    expect([parsed.instrumentId, parsed.platform, parsed.flowcellId, parsed.sequencingRun]).toEqual([
      null,
      null,
      null,
      null,
    ]);

    const missing = JSON.parse(FULL_SUMMARY_JSON) as Record<string, unknown>;
    delete missing["pairs_dropped_ee"];
    expect(() => parseDemuxSummary("S1", JSON.stringify(missing))).toThrow("demux summary missing pairs_dropped_ee");

    const missingDimer = JSON.parse(FULL_SUMMARY_JSON) as Record<string, unknown>;
    delete missingDimer["dropped_primer_dimer"];
    expect(() => parseDemuxSummary("S1", JSON.stringify(missingDimer))).toThrow(
      "demux summary missing dropped_primer_dimer"
    );

    const badDimer = JSON.parse(FULL_SUMMARY_JSON) as Record<string, unknown>;
    badDimer["dropped_primer_dimer"] = "10";
    expect(() => parseDemuxSummary("S1", JSON.stringify(badDimer))).toThrow(
      "demux summary missing dropped_primer_dimer"
    );
  });

  it("serializes demux options to fixed-order snake_case keys, omitting undefined", () => {
    expect(serializeDemuxOptions()).toBeUndefined();
    expect(serializeDemuxOptions({})).toBeUndefined();
    expect(serializeDemuxOptions({ chemistry: "2colour", primerErrors: 0.1, maxEe: 4 })).toBe(
      '{"chemistry":"2colour","primer_errors":0.1,"max_ee":4}'
    );
    expect(
      serializeDemuxOptions({ keepPhix: true, maxEe: 3, minLen: 40, quality: 15, primerErrors: 0, chemistry: "auto" })
    ).toBe('{"chemistry":"auto","primer_errors":0,"quality":15,"min_len":40,"max_ee":3,"keep_phix":true}');
  });

  it("round-trips bytes through MemoryEvidenceStore", async () => {
    const store = new MemoryEvidenceStore();
    await store.write("S1", new Uint8Array([1, 2, 3, 4]));
    expect(Array.from(await store.read("S1"))).toEqual([1, 2, 3, 4]);
    await store.remove("S1");
    await expect(store.read("S1")).rejects.toThrow(/S1/);
  });
});
