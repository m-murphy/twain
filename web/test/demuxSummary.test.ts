import { describe, expect, it } from "vitest";
import { normalizeDemuxSummary, parseDemuxSummary } from "../src/lib/demuxSummary";

// Exactly the §C9 key order emitted by the WASM.
const WASM_JSON = `{"input_pairs":100,"dropped_no_fwd_primer":3,"dropped_no_rev_primer":2,
"dropped_mismatched_primers":1,"dropped_ambiguous_primer":1,"dropped_primer_dimer":2,"demuxed_pairs":91,
"trimmed_readthrough":7,"dropped_short":2,"dropped_phix":1,"filtered_pairs":88,
"loci_with_reads":12,"haplotypes":30,"pairs_in":88,"pairs_merged":78,"pairs_joined":4,
"pairs_dropped_short":1,"pairs_dropped_overlap":2,"pairs_dropped_n":1,"pairs_dropped_ee":2,
"evidence_bytes":4096,"nextseq_used":true,"chemistry_source":"header","instrument_id":"VH00123",
"platform":"NextSeq 2000","flowcell_id":null,"sequencing_run":null,"multiple_runs_in_file":false}`;

describe("parseDemuxSummary", () => {
  it("parses the WASM §C9 summary and attaches the sample name", () => {
    const s = parseDemuxSummary("S1", WASM_JSON);
    expect(s).toEqual({
      sample: "S1",
      input_pairs: 100,
      dropped_no_fwd_primer: 3,
      dropped_no_rev_primer: 2,
      dropped_mismatched_primers: 1,
      dropped_ambiguous_primer: 1,
      dropped_primer_dimer: 2,
      demuxed_pairs: 91,
      trimmed_readthrough: 7,
      dropped_short: 2,
      dropped_phix: 1,
      filtered_pairs: 88,
      loci_with_reads: 12,
      haplotypes: 30,
      pairs_in: 88,
      pairs_merged: 78,
      pairs_joined: 4,
      pairs_dropped_short: 1,
      pairs_dropped_overlap: 2,
      pairs_dropped_n: 1,
      pairs_dropped_ee: 2,
      evidence_bytes: 4096,
      nextseq_used: true,
      chemistry_source: "header",
      instrument_id: "VH00123",
      platform: "NextSeq 2000",
      flowcell_id: null,
      sequencing_run: null,
      multiple_runs_in_file: false,
    });
  });

  it("throws naming the sample and key when a counter is missing", () => {
    const obj = JSON.parse(WASM_JSON);
    delete obj.pairs_joined;
    expect(() => parseDemuxSummary("S1", JSON.stringify(obj))).toThrow(/S1.*pairs_joined/);
  });

  it("throws when a counter is not a non-negative integer", () => {
    const obj = JSON.parse(WASM_JSON);
    obj.dropped_phix = "1";
    expect(() => parseDemuxSummary("S1", JSON.stringify(obj))).toThrow(/dropped_phix/);

    const missingDimer = JSON.parse(WASM_JSON);
    delete missingDimer.dropped_primer_dimer;
    expect(() => parseDemuxSummary("S1", JSON.stringify(missingDimer))).toThrow(/S1.*dropped_primer_dimer/);

    const badDimer = JSON.parse(WASM_JSON);
    badDimer.dropped_primer_dimer = -1;
    expect(() => parseDemuxSummary("S1", JSON.stringify(badDimer))).toThrow(/dropped_primer_dimer/);
  });

  const SRA = { spots: 6340, schema: "NCBI:SRA:Illumina:tbl:phred:v2", quality_column: "ORIGINAL_QUALITY", blob_checksum: "none", blobs_verified: 0 };
  const withSra = (sra: unknown) => JSON.stringify({ ...JSON.parse(WASM_JSON), sra });

  it("keeps a .sra demux's trailing sra object; FASTQ summaries have none", () => {
    expect(parseDemuxSummary("S1", withSra(SRA)).sra).toEqual(SRA);
    expect(parseDemuxSummary("S1", WASM_JSON)).not.toHaveProperty("sra");
  });

  it("throws on a malformed sra object", () => {
    expect(() => parseDemuxSummary("S1", withSra({ ...SRA, blob_checksum: "sha1" }))).toThrow(/sra.blob_checksum/);
    expect(() => parseDemuxSummary("S1", withSra({ ...SRA, spots: -1 }))).toThrow(/sra.spots/);
    expect(() => parseDemuxSummary("S1", withSra("x"))).toThrow(/sra/);
  });
});

describe("normalizeDemuxSummary sra", () => {
  it("keeps a well-formed stored sra object and drops a malformed one", () => {
    const base = parseDemuxSummary("S1", WASM_JSON);
    expect(normalizeDemuxSummary({ ...base, sra: { spots: 5, schema: "s", quality_column: "QUALITY", blob_checksum: "crc32", blobs_verified: 3 } }).sra)
      .toEqual({ spots: 5, schema: "s", quality_column: "QUALITY", blob_checksum: "crc32", blobs_verified: 3 });
    expect(normalizeDemuxSummary({ ...base, sra: { spots: "5" } })).not.toHaveProperty("sra");
    expect(normalizeDemuxSummary(base)).not.toHaveProperty("sra");
  });
});
