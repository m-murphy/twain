import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  demux_and_merge_stream,
  demux_sra_stream,
  probe_sra_meta,
  project_resistance_bundle_wasm,
  project_resistance_export_wasm,
  project_resistance_tsv,
  resistance_catalog_json,
} from "../wasm/twain_wasm.js";
import { parseDemuxSummary, parseSraMeta, sraErrorCode, type SraErrorCode } from "../src/index.js";
import { initNodeWasm } from "../src/node.js";

const REPO = path.resolve(import.meta.dirname, "../..");

function resolveNativeBin(): string | null {
  const probe = (base: string): string | null => {
    const rel = path.join(base, "release", "twain");
    const dbg = path.join(base, "debug", "twain");
    const hasRel = fs.existsSync(rel);
    const hasDbg = fs.existsSync(dbg);
    if (hasRel && hasDbg) {
      return fs.statSync(rel).mtimeMs >= fs.statSync(dbg).mtimeMs ? rel : dbg;
    }
    return hasRel ? rel : hasDbg ? dbg : null;
  };
  for (const base of [process.env["CARGO_TARGET_DIR"], path.join(REPO, "target")]) {
    if (base) {
      const hit = probe(base);
      if (hit) return hit;
    }
  }
  try {
    const meta = JSON.parse(
      execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], { cwd: REPO, encoding: "utf8" })
    ) as { target_directory?: string };
    if (meta.target_directory) return probe(meta.target_directory);
  } catch {
    // ignore
  }
  return null;
}

const NATIVE_BIN = resolveNativeBin();

const AMPLICON_INFO = "target_name\tfwd_primer\trev_primer\tpool\nLOC1\tACGTACGTACGT\tTGCATGCATGCA\t1A\n";

function emptyReader(): (offset: number, length: number) => Uint8Array {
  return () => new Uint8Array(0);
}

function runDemux(optionsJson: string | null) {
  const out = demux_and_merge_stream(emptyReader(), emptyReader(), "S1", AMPLICON_INFO, null, optionsJson);
  try {
    return parseDemuxSummary("S1", out.summary_json);
  } finally {
    out.free();
  }
}

describe("WASM demux options contract", () => {
  it("rejects removed option keys (deny_unknown_fields reaches TS callers)", async () => {
    await initNodeWasm();
    expect(() => runDemux('{"nextseq":true}')).toThrow(/nextseq/);
  });

  it("accepts the documented option keys and returns a summary parseDemuxSummary accepts", async () => {
    await initNodeWasm();
    const summary = runDemux(
      '{"chemistry":"4colour","primer_errors":1,"quality":20,"min_len":50,"max_ee":3,"keep_phix":false}'
    );
    expect(summary.inputPairs).toBe(0);
    expect(summary.nextseqUsed).toBe(false);
    expect(summary.chemistrySource).toBe("explicit");
  });
});

describe("WASM resistance projection & CLI byte-for-byte parity contract", () => {
  const AA_CALLS_FIXTURE =
    "sample\tgene\tgene_id\taa_position\ttarget\thap_id\tref_codon\tcodon\tref_aa\tsensitive_aa\taa\teffect\tupstream_fs\treads\tshare\taln_status\tflags\tsensitive_effect\n" +
    "S1\tcrt\t0709000\t76\tR1.2_crt\th1\tAAA\tAAA\tK\tK\tK\tref\tfalse\t60\t0.60\tok\t\twt\n" +
    "S1\tcrt\t0709000\t76\tR1.2_crt\th2\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t40\t0.40\tok\t\tnonsyn\n" +
    "S1\tcrt\t0709000\t76\tR2.1_crt\th3\tAAA\tAAA\tK\tK\tK\tref\tfalse\t50\t1.00\tok\t\twt\n" +
    "S1\tk13\t1343700\t580\tT_k13\th1\tTGT\tTG\tC\tC\tFS\tframeshift\tfalse\t80\t1.00\tok\t\tframeshift\n" +
    "S1\tcsp\t0304600\t318\tT_csp\th7\tAAA\tGAA\tK\tK\tE\tnonsyn\tfalse\t60\t1.00\tok\t\tnonsyn\n" +
    "S1\tmdr2\t1447900\t492\tT_mdr2\th8\tATC\tGTC\tI\tI\tV\tnonsyn\tfalse\t50\t1.00\tok\t\tnonsyn\n" +
    "S2\tcrt\t0709000\t76\tR1.2_crt\th1\tAAA\tAAA\tK\tK\tK\tref\tfalse\t10\t1.00\tok\t\twt\n" +
    "S2\tk13\t1343700\t580\tT_k13\th2\tTGT\tTAT\tC\tC\tY\tnonsyn\tfalse\t90\t1.00\tok\t\tnonsyn\n";

  const AA_VARIANTS_FIXTURE =
    "sample\tgene\tgene_id\taa_position\ttarget\thap_id\tref_codon\tcodon\tref_aa\taa\teffect\tknown_marker\treads\tshare\taln_status\tflags\tsensitive_aa\tsensitive_effect\n" +
    "S1\tk13\t1343700\t600\tT_k13\th9\tGCT\tGTT\tA\tV\tnonsyn\tfalse\t40\t0.40\tok\t\tA\tnonsyn\n";

  const PLATE_META_TSV = "sample\tplate\nS1\tPlate1\nS2\tPlate2\n";

  it("enforces deny_unknown_fields and serializes ResistanceCatalog & ResistanceBundle JSON across WASM", async () => {
    await initNodeWasm();
    expect(() => project_resistance_tsv(AA_CALLS_FIXTURE, '{"bogus_field":true}')).toThrow(/bogus_field/);
    expect(() =>
      project_resistance_bundle_wasm(AA_CALLS_FIXTURE, null, null, null, '{"bogus_field":1}', null, null)
    ).toThrow(/bogus_field/);

    const catalog = JSON.parse(resistance_catalog_json()) as { catalog_version: number; windows: unknown[] };
    expect(catalog.catalog_version).toBeGreaterThanOrEqual(2);
    expect(catalog.windows.length).toBeGreaterThan(0);

    const policyJson = JSON.stringify({
      min_reads: 5,
      min_share: 0.01,
      min_locus_reads: 20,
      overlap_strategy: "equal_target_weight",
      categories: ["drug_resistance"],
    });
    const bundle = JSON.parse(
      project_resistance_bundle_wasm(AA_CALLS_FIXTURE, AA_VARIANTS_FIXTURE, null, null, policyJson, null, null)
    ) as {
      schema_version: number;
      calls: Array<{ sample: string; gene: string; status: string }>;
      novel_variants: Array<{ gene: string; aa_position: number }>;
    };
    expect(bundle.schema_version).toBe(2);
    expect(bundle.calls.length).toBeGreaterThan(0);
    expect(bundle.calls.every((c) => c.gene !== "csp" && c.gene !== "mdr2")).toBe(true);
    expect(bundle.novel_variants).toHaveLength(1);
  });

  it("matches native CLI `twain export --table resistance --format all` (with --categories & --stratify) byte-for-byte", async () => {
    expect(NATIVE_BIN, "native twain binary must be built for CLI<->WASM parity").not.toBeNull();
    await initNodeWasm();

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "twain-res-parity-"));
    try {
      const fromDir = path.join(tmp, "from");
      const outDir = path.join(tmp, "out");
      fs.mkdirSync(fromDir, { recursive: true });
      fs.writeFileSync(path.join(fromDir, "aa_calls.tsv"), AA_CALLS_FIXTURE);
      fs.writeFileSync(path.join(fromDir, "aa_variants.tsv"), AA_VARIANTS_FIXTURE);
      const metaPath = path.join(tmp, "meta.tsv");
      fs.writeFileSync(metaPath, PLATE_META_TSV);

      execFileSync(
        NATIVE_BIN!,
        [
          "export",
          "--from",
          fromDir,
          "--table",
          "resistance",
          "--format",
          "all",
          "--min-reads",
          "5",
          "--min-share",
          "0.01",
          "--min-locus-reads",
          "20",
          "--overlap-strategy",
          "equal_target_weight",
          "--categories",
          "drug_resistance",
          "--stratify",
          `${metaPath}:plate`,
          "-o",
          outDir,
        ],
        { stdio: "pipe" }
      );

      const policyJson = JSON.stringify({
        min_reads: 5,
        min_share: 0.01,
        min_locus_reads: 20,
        overlap_strategy: "equal_target_weight",
        categories: ["drug_resistance"],
      });
      const cohortJson = JSON.stringify({
        stratify_by: "plate",
        samples: {
          S1: { plate: "Plate1", attributes: { plate: "Plate1" } },
          S2: { plate: "Plate2", attributes: { plate: "Plate2" } },
        },
      });

      const formats: Array<[string, string]> = [
        ["summary", "resistance_summary.tsv"],
        ["allele_prev", "resistance_allele_prevalence.tsv"],
        ["haplotype_prev", "resistance_haplotype_prevalence.tsv"],
        ["sample_profiles", "resistance_sample_profiles.tsv"],
        ["matrix", "resistance_genotype_matrix.tsv"],
        ["novel", "resistance_novel_variants.tsv"],
        ["resmarker", "resmarker_table.txt"],
        ["resmarker_mhap", "resmarker_microhaplotype_table.txt"],
      ];
      for (const [fmt, fileName] of formats) {
        const wasmOut = project_resistance_export_wasm(
          AA_CALLS_FIXTURE,
          null,
          AA_VARIANTS_FIXTURE,
          null,
          null,
          policyJson,
          fmt,
          null,
          cohortJson
        );
        try {
          const cliBytes = fs.readFileSync(path.join(outDir, fileName), "utf8");
          expect(wasmOut.primary_tsv, `parity mismatch on ${fileName}`).toBe(cliBytes);
          if (fmt === "summary" || fmt === "allele_prev" || fmt === "matrix") {
            expect(cliBytes).not.toContain("csp");
            expect(cliBytes).not.toContain("mdr2");
          }
          if (fmt === "allele_prev") {
            expect(cliBytes).toContain("plate\tPlate1\t");
            expect(cliBytes).toContain("plate\tPlate2\t");
            expect(cliBytes).not.toContain("Unassigned");
          }
        } finally {
          wasmOut.free();
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---- `.sra` random-access bindings ------------------------------------------------------------

const SRA_DATA = path.join(REPO, "tests/data/sra");

type ReadAt = (offset: number, length: number) => Uint8Array;

/** A `(offset, len) => Uint8Array` reader over a byte array that records every call. */
function bytesReader(bytes: Uint8Array, calls: Array<[number, number]> = []): ReadAt {
  return (offset, length) => {
    calls.push([offset, length]);
    return bytes.subarray(offset, offset + length);
  };
}

function caught(f: () => unknown): Error {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(Error);
    return e as Error;
  }
  throw new Error("expected a throw");
}

function expectSraError(e: Error, code: SraErrorCode): void {
  expect(e.name).toBe("SraUnsupportedError");
  expect(e.message.startsWith(`${code}: `), e.message).toBe(true);
  expect(sraErrorCode(e)).toBe(code);
}

/** MAD4HatTeR D1 + R1 + R2 pools, the panel the SRR33216516 run was sequenced with. */
function mad4hatterPanel(): string {
  return ["D1.1", "R1.2", "R2.1"]
    .map((pool, i) => {
      const lines = fs.readFileSync(path.join(REPO, "panel", pool, `${pool}_amplicon_info.tsv`), "utf8").trimEnd();
      return lines.split("\n").slice(i > 0 ? 1 : 0).join("\n") + "\n";
    })
    .join("");
}

describe("WASM probe_sra_meta / demux_sra_stream contract", () => {
  const paired = new Uint8Array(fs.readFileSync(path.join(SRA_DATA, "paired.sra")));
  const singleEnd = new Uint8Array(fs.readFileSync(path.join(SRA_DATA, "single_end.sra")));

  it("probe_sra_meta returns SraMeta JSON for a paired archive", async () => {
    await initNodeWasm();
    const meta = parseSraMeta(probe_sra_meta(bytesReader(paired), paired.length));
    expect(meta).toEqual({
      layout: "database",
      schema: "NCBI:SRA:Illumina:tbl:phred:v2#2",
      spotCount: 3,
      firstRowId: 1,
      readLengths: [8, 8],
      qualityColumn: "ORIGINAL_QUALITY",
      spotDescriptor: "static",
      readFilter: "static",
      blobChecksum: "crc32",
    });
  });

  it("both functions throw named, code-prefixed errors for an empty reader and a single-end archive", async () => {
    await initNodeWasm();
    expectSraError(caught(() => probe_sra_meta(emptyReader(), 0)), "not-sra");
    expectSraError(
      caught(() => demux_sra_stream(emptyReader(), 0, "SRR1", "S1", AMPLICON_INFO, null, null)),
      "not-sra"
    );
    expectSraError(caught(() => probe_sra_meta(bytesReader(singleEnd), singleEnd.length)), "single-end");
    expectSraError(
      caught(() => demux_sra_stream(bytesReader(singleEnd), singleEnd.length, "SRR1", "S1", AMPLICON_INFO, null, null)),
      "single-end"
    );
  });

  it("a reader that returns too few bytes is an io error", async () => {
    await initNodeWasm();
    // Claims the full length but only serves the KAR header.
    const short = bytesReader(paired.subarray(0, 24));
    expectSraError(caught(() => probe_sra_meta(short, paired.length)), "io");
  });

  it("a reader failure during the spot stream is an io error that keeps the JS error as its cause", async () => {
    await initNodeWasm();
    const probeCalls: Array<[number, number]> = [];
    probe_sra_meta(bytesReader(paired, probeCalls), paired.length);
    let n = 0;
    const boom = new Error("disk gone");
    const failing: ReadAt = (offset, length) => {
      n += 1;
      if (n > probeCalls.length) throw boom;
      return paired.subarray(offset, offset + length);
    };
    const e = caught(() => demux_sra_stream(failing, paired.length, "SRR1", "S1", AMPLICON_INFO, null, null));
    expectSraError(e, "io");
    expect(e.message).toContain("disk gone");
    expect(e.cause).toBe(boom);
  });

  it("rejects a total_bytes that is not a byte count", async () => {
    await initNodeWasm();
    for (const bad of [-1, 1.5, Number.NaN, 2 ** 53 + 2]) {
      const e = caught(() => probe_sra_meta(bytesReader(paired), bad));
      expect(e).toBeInstanceOf(TypeError);
      expect(e.message).toMatch(/total_bytes/);
    }
  });

  it("demux_sra_stream summarises the archive in an `sra` object, and FASTQ summaries have none", async () => {
    await initNodeWasm();
    const out = demux_sra_stream(bytesReader(paired), paired.length, "SRR1", "S1", AMPLICON_INFO, null, null);
    try {
      const summary = parseDemuxSummary("S1", out.summary_json);
      expect(summary.inputPairs).toBe(3);
      expect(summary.sra).toEqual({
        spots: 3,
        schema: "NCBI:SRA:Illumina:tbl:phred:v2#2",
        qualityColumn: "ORIGINAL_QUALITY",
        blobChecksum: "crc32",
        blobsVerified: 3,
      });
    } finally {
      out.free();
    }
    expect(runDemux(null).sra).toBeUndefined();
  });

  it("gives the same evidence bytes as the run's ENA FASTQ records (real blobs cut from SRR33216516)", async () => {
    await initNodeWasm();
    const sra = new Uint8Array(fs.readFileSync(path.join(SRA_DATA, "SRR33216516_rows6340-6370.sra")));
    const fastq = (m: number) =>
      bytesReader(new Uint8Array(fs.readFileSync(path.join(SRA_DATA, `SRR33216516_rows6340-6370_${m}.fastq.gz`))));
    const panel = mad4hatterPanel();
    const opts = '{"chemistry":"auto"}';
    const fq = demux_and_merge_stream(fastq(1), fastq(2), "S", panel, null, opts);
    const sr = demux_sra_stream(bytesReader(sra), sra.length, "SRR33216516", "S", panel, null, opts);
    try {
      const fqSum = parseDemuxSummary("S", fq.summary_json);
      const srSum = parseDemuxSummary("S", sr.summary_json);
      expect(srSum.inputPairs).toBe(31);
      expect(srSum.lociWithReads).toBeGreaterThan(0);
      expect(Buffer.from(sr.evidence_bytes).equals(Buffer.from(fq.evidence_bytes))).toBe(true);
      for (const key of ["inputPairs", "demuxedPairs", "filteredPairs", "pairsMerged", "haplotypes"] as const) {
        expect(srSum[key], key).toBe(fqSum[key]);
      }
      expect(srSum.sra?.blobChecksum).toBe("none");
      expect(srSum.sra?.blobsVerified).toBe(0);
    } finally {
      fq.free();
      sr.free();
    }
  });
});
