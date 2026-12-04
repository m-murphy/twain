import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  demux_and_merge_stream,
  project_resistance_bundle_wasm,
  project_resistance_export_wasm,
  project_resistance_tsv,
  resistance_catalog_json,
} from "../wasm/twain_wasm.js";
import { parseDemuxSummary } from "../src/index.js";
import { initNodeWasm } from "../src/node.js";

const REPO = path.resolve(import.meta.dirname, "../..");

function resolveNativeBin(): string | null {
  try {
    const meta = JSON.parse(
      execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], { cwd: REPO, encoding: "utf8" })
    ) as { target_directory?: string };
    const base = meta.target_directory || path.join(REPO, "target");
    for (const profile of ["debug", "release"]) {
      const p = path.join(base, profile, "twain");
      if (fs.existsSync(p)) return p;
    }
  } catch {
    // ignore
  }
  return null;
}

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
    "S2\tcrt\t0709000\t76\tR1.2_crt\th1\tAAA\tAAA\tK\tK\tK\tref\tfalse\t10\t1.00\tok\t\twt\n" +
    "S2\tk13\t1343700\t580\tT_k13\th2\tTGT\tTAT\tC\tC\tY\tnonsyn\tfalse\t90\t1.00\tok\t\tnonsyn\n";

  const AA_VARIANTS_FIXTURE =
    "sample\tgene\tgene_id\taa_position\ttarget\thap_id\tref_codon\tcodon\tref_aa\taa\teffect\tknown_marker\treads\tshare\taln_status\tflags\tsensitive_aa\tsensitive_effect\n" +
    "S1\tk13\t1343700\t600\tT_k13\th9\tGCT\tGTT\tA\tV\tnonsyn\tfalse\t40\t0.40\tok\t\tA\tnonsyn\n";

  const META_TSV = "sample\tsite\nS1\tNorth\nS2\tSouth\n";

  it("rejects unknown FilterPolicy keys and projects ResistanceBundle JSON cleanly", async () => {
    await initNodeWasm();
    expect(() => project_resistance_tsv(AA_CALLS_FIXTURE, '{"bogus_field":true}')).toThrow(/bogus_field/);
    expect(() =>
      project_resistance_bundle_wasm(AA_CALLS_FIXTURE, null, null, null, '{"bogus_field":1}', null, null)
    ).toThrow(/bogus_field/);

    const catalog = JSON.parse(resistance_catalog_json()) as { catalog_version: number; windows: unknown[] };
    expect(catalog.catalog_version).toBeGreaterThanOrEqual(2);
    expect(catalog.windows.length).toBeGreaterThanOrEqual(11);

    const policyJson = JSON.stringify({
      min_reads: 5,
      min_share: 0.01,
      min_locus_reads: 20,
      overlap_strategy: "equal_target_weight",
    });
    const bundle = JSON.parse(
      project_resistance_bundle_wasm(AA_CALLS_FIXTURE, AA_VARIANTS_FIXTURE, null, null, policyJson, null, null)
    ) as {
      schema_version: number;
      calls: Array<{ sample: string; gene: string; aa_position: number; status: string; mutant_wsaf: number | null; concordance: string }>;
      novel_variants: Array<{ gene: string; aa_position: number; in_k13_propeller: boolean }>;
    };
    expect(bundle.schema_version).toBe(2);
    const s1Crt = bundle.calls.find((c) => c.sample === "S1" && c.gene === "crt" && c.aa_position === 76)!;
    expect(s1Crt.status).toBe("MIXED");
    expect(s1Crt.concordance).toBe("discordant");
    expect(s1Crt.mutant_wsaf).toBeCloseTo(0.2, 6);
    const s1K13 = bundle.calls.find((c) => c.sample === "S1" && c.gene === "k13" && c.aa_position === 580)!;
    expect(s1K13.status).toBe("ARTEFACT");
    expect(s1K13.mutant_wsaf).toBeNull();
    const s2Crt = bundle.calls.find((c) => c.sample === "S2" && c.gene === "crt" && c.aa_position === 76)!;
    expect(s2Crt.status).toBe("NO_CALL");
    expect(s2Crt.mutant_wsaf).toBeNull();
    expect(bundle.novel_variants).toHaveLength(1);
    expect(bundle.novel_variants[0]!.in_k13_propeller).toBe(true);
  });

  it("matches native CLI `twain export --table resistance --format all` byte-for-byte across all 8 TSV outputs", async () => {
    const bin = resolveNativeBin();
    expect(bin, "native twain binary must be built for CLI<->WASM parity").not.toBeNull();
    await initNodeWasm();

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "twain-res-parity-"));
    try {
      const fromDir = path.join(tmp, "from");
      const outDir = path.join(tmp, "out");
      fs.mkdirSync(fromDir, { recursive: true });
      fs.writeFileSync(path.join(fromDir, "aa_calls.tsv"), AA_CALLS_FIXTURE);
      fs.writeFileSync(path.join(fromDir, "aa_variants.tsv"), AA_VARIANTS_FIXTURE);
      const metaPath = path.join(tmp, "meta.tsv");
      fs.writeFileSync(metaPath, META_TSV);

      execFileSync(
        bin!,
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
          "--stratify",
          `${metaPath}:site`,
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
      });
      const cohortJson = JSON.stringify({
        stratify_by: "site",
        samples: {
          S1: { attributes: { site: "North" } },
          S2: { attributes: { site: "South" } },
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
        } finally {
          wasmOut.free();
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("matches CLI --categories and --stratify meta.tsv:plate byte-for-byte with WASM", async () => {
    const bin = resolveNativeBin();
    expect(bin, "native twain binary must be built for CLI<->WASM parity").not.toBeNull();
    await initNodeWasm();

    const aaWithMultiCat =
      AA_CALLS_FIXTURE +
      "S1\tcsp\t0304600\t318\tT_csp\th7\tAAA\tGAA\tK\tK\tE\tnonsyn\tfalse\t60\t1.00\tok\t\tnonsyn\n" +
      "S1\tmdr2\t1447900\t492\tT_mdr2\th8\tATC\tGTC\tI\tI\tV\tnonsyn\tfalse\t50\t1.00\tok\t\tnonsyn\n";
    const plateMeta = "sample\tplate\nS1\tPlate1\nS2\tPlate2\n";

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "twain-res-cat-plate-"));
    try {
      const fromDir = path.join(tmp, "from");
      const outDir = path.join(tmp, "out");
      fs.mkdirSync(fromDir, { recursive: true });
      fs.writeFileSync(path.join(fromDir, "aa_calls.tsv"), aaWithMultiCat);
      const metaPath = path.join(tmp, "meta.tsv");
      fs.writeFileSync(metaPath, plateMeta);

      execFileSync(
        bin!,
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
        categories: ["drug_resistance"],
      });
      const cohortJson = JSON.stringify({
        stratify_by: "plate",
        samples: {
          S1: { plate: "Plate1", attributes: { plate: "Plate1" } },
          S2: { plate: "Plate2", attributes: { plate: "Plate2" } },
        },
      });

      for (const [fmt, fileName] of [
        ["summary", "resistance_summary.tsv"],
        ["allele_prev", "resistance_allele_prevalence.tsv"],
        ["haplotype_prev", "resistance_haplotype_prevalence.tsv"],
        ["matrix", "resistance_genotype_matrix.tsv"],
      ] as const) {
        const wasmOut = project_resistance_export_wasm(
          aaWithMultiCat,
          null,
          null,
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
          expect(cliBytes).not.toContain("csp");
          expect(cliBytes).not.toContain("mdr2");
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
