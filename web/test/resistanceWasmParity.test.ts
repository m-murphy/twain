import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as wasm from "../../ts/wasm/twain_wasm.js";
import { disposeQueryWorker, queryResistanceBundle } from "../src/engine/queryWorker";
import { buildResistanceExportCohort, projectRunExport } from "../src/engine/runner";
import {
  BUILTIN_EXPORT_PROFILES,
  exportSettingsToProjectOptions,
  normalizeExportSettings,
} from "../src/lib/exportProfiles";
import { computeAllelePrevalence } from "../src/lib/resistance/aggregate";
import { buildResistanceQueryInputs } from "../src/lib/resistance/bundleInputs";
import {
  buildProfileInspectorModel,
  computeMultiLocusProfiles,
  computePhasedWindowGroups,
} from "../src/lib/resistance/haplotypes";
import type { ResistanceBundle } from "../src/lib/resistanceBundle";
import {
  BUILTIN_RESISTANCE_PROFILES,
  DEFAULT_RESISTANCE_SETTINGS,
  resistanceSettingsToExportSettings,
  resistanceSettingsToFilterPolicyJson,
  type ResistanceFilterSettings,
} from "../src/lib/resistanceProfiles";
import { DEFAULT_RUN_OPTIONS, type RunRecord, type SampleMeta, type SampleQcRow } from "../src/types";
import { createRealWasmWorkerClass, initTestWasm } from "./resistanceFixtures";

const AA_CALLS_HEADER =
  "sample\tgene\tgene_id\taa_position\ttarget\thap_id\tref_codon\tcodon\tref_aa\tsensitive_aa\taa\teffect\tupstream_fs\treads\tshare\taln_status\tflags\tsensitive_effect\n";

// S1 crt:76 spans two overlapping targets: T_crt_R1 (K:80, T:20; WSAF 0.20) & T_crt_R2 (K:30, T:20; WSAF 0.40).
// sum_reads -> 40/150 = 0.2667, equal_target_weight -> 0.3000, max_depth_target -> 0.2000.
const AA_CALLS_TSV =
  AA_CALLS_HEADER +
  "S1\tcrt\t0709000\t76\tT_crt_R1\th1\tAAA\tAAA\tK\tK\tK\tref\tfalse\t80\t0.8000\tok\t\twt\n" +
  "S1\tcrt\t0709000\t76\tT_crt_R1\th2\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t20\t0.2000\tok\t\tnonsyn\n" +
  "S1\tcrt\t0709000\t76\tT_crt_R2\th3\tAAA\tAAA\tK\tK\tK\tref\tfalse\t30\t0.6000\tok\t\twt\n" +
  "S1\tcrt\t0709000\t76\tT_crt_R2\th4\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t20\t0.4000\tok\t\tnonsyn\n" +
  "S1\tk13\t1343700\t469\tT_k13\th5\tTGC\tTAC\tC\tC\tY\tnonsyn\tfalse\t40\t0.6154\tok\t\tnonsyn\n" +
  "S1\tk13\t1343700\t469\tT_k13\th6\tTGC\tTTC\tC\tC\tF\tnonsyn\tfalse\t25\t0.3846\tok\t\tnonsyn\n" +
  "S1\tcsp\t0304600\t318\tT_csp\th7\tAAA\tGAA\tK\tK\tE\tnonsyn\tfalse\t60\t1.0000\tok\t\tnonsyn\n" +
  "S1\tmdr2\t1447900\t492\tT_mdr2\th8\tATC\tGTC\tI\tI\tV\tnonsyn\tfalse\t50\t1.0000\tok\t\tnonsyn\n" +
  "S2\tcrt\t0709000\t76\tT_crt_R1\th1\tAAA\tAAA\tK\tK\tK\tref\tfalse\t200\t0.9217\tok\t\twt\n" +
  "S2\tcrt\t0709000\t76\tT_crt_R1\th2\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t2\t0.0092\tok\t\tnonsyn\n" +
  "S2\tcrt\t0709000\t76\tT_crt_R1\th9\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t15\t0.0691\tok\tstutter\tnonsyn\n" +
  "S2\tdhfr\t0417200\t108\tT_dhfr_1\th10\tAGC\tAGC\tS\tS\tS\tref\tfalse\t60\t1.0000\tok\t\twt\n" +
  "S2\tdhfr\t0417200\t108\tT_dhfr_2\th11\tAGC\tAAC\tS\tS\tN\tnonsyn\tfalse\t55\t1.0000\tok\t\tnonsyn\n" +
  "S2\tk13\t1343700\t580\tT_k13_2\th12\tTGT\tTGT\tC\tC\tC\tref\ttrue\t70\t1.0000\tok\t\twt\n" +
  "S3\tcrt\t0709000\t76\tT_crt_R1\th2\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t80\t1.0000\tok\t\tnonsyn\n" +
  "CTRL_3D7\tcrt\t0709000\t76\tT_crt_R1\th1\tAAA\tAAA\tK\tK\tK\tref\tfalse\t120\t0.8000\tok\t\twt\n" +
  "CTRL_3D7\tcrt\t0709000\t76\tT_crt_R1\th_ch\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t30\t0.2000\tok\tchimera\tnonsyn\n";

const AA_HAPLOTYPES_TSV =
  "sample\tgene\tgene_id\ttarget\thap_id\tpositions\tref_mhap\tmhap\teffect\treads\tshare\taln_status\tflags\tsensitive_mhap\tsensitive_effect\n" +
  "S1\tcrt\t0709000\tT_crt_R1\th1\t72/73/74/75/76\tC/V/M/N/K\tC/V/M/N/K\tref\t80\t0.8000\tok\t\tC/V/M/N/K\twt\n" +
  "S1\tcrt\t0709000\tT_crt_R1\th2\t72/73/74/75/76\tC/V/M/N/K\tC/V/I/E/T\talt\t20\t0.2000\tok\t\tC/V/M/N/K\talt\n" +
  "CTRL_3D7\tcrt\t0709000\tT_crt_R1\th1\t72/73/74/75/76\tC/V/M/N/K\tC/V/M/N/K\tref\t120\t0.8000\tok\t\tC/V/M/N/K\twt\n" +
  "CTRL_3D7\tcrt\t0709000\tT_crt_R1\th_ch\t72/73/74/75/76\tC/V/M/N/K\tC/V/I/E/T\talt\t30\t0.2000\tok\tchimera\tC/V/M/N/K\talt\n";

// S1 T_crt_R1 h2 has weak log10_tail (-4) so maxLog10Tail=-10 drops it while keeping h1 (-50) & T_crt_R2 h4 (-40).
const ALLELES_TSV =
  "sample\tlocus\thap_id\tcore_id\tpool\taln_status\treads\tshare\tlog10_tail\tlog10_odds\tflags\tchimera_score\tcrosstalk_p\tplate_match_frac\tdamage_delta\tsingle_read_ratio\tstutter_rate\n" +
  "S1\tT_crt_R1\th1\tc1\tR1.2\tok\t80\t0.8\t-50\t10\t\t0\t0\t0\t0\t0\t0\n" +
  "S1\tT_crt_R1\th2\tc2\tR1.2\tok\t20\t0.2\t-4\t2\t\t0\t0\t0\t0\t0\t0\n" +
  "S1\tT_crt_R2\th3\tc3\tR2.1\tok\t30\t0.6\t-45\t10\t\t0\t0\t0\t0\t0\t0\n" +
  "S1\tT_crt_R2\th4\tc4\tR2.1\tok\t20\t0.4\t-40\t10\t\t0\t0\t0\t0\t0\t0\n" +
  "S2\tT_crt_R1\th1\tc1\tR1.2\tok\t200\t0.92\t-80\t10\t\t0\t0\t0\t0\t0\t0\n";

const HAPLOTYPES_TSV =
  "locus\thap_id\tcore_id\tasv\tcore_asv\tpseudocigar\tcore_pseudocigar\tvariants\tcore_variants\trepeat_variants\taln_status\taln_score\taln_identity\tannot_flags\tpool\n" +
  "T_crt_R1\th1\tc1\tACGT\tACGT\t.\t.\t\t\t\tok\t100\t1.0\t\tR1.2\n" +
  "T_crt_R1\th2\tc2\tACCT\tACCT\t3C\t3C\tSNP:3:G>C\tSNP:3:G>C\t\tok\t95\t0.98\t\tR1.2\n" +
  "T_crt_R2\th3\tc3\tACGT\tACGT\t.\t.\t\t\t\tok\t100\t1.0\t\tR2.1\n" +
  "T_crt_R2\th4\tc4\tACCT\tACCT\t3C\t3C\tSNP:3:G>C\tSNP:3:G>C\t\tok\t95\t0.98\t\tR2.1\n";

const SAMPLE_META: Record<string, SampleMeta> = {
  S1: { sample: "S1", plate: "P1", well: "A1", role: "sample", attributes: { site: "Kisumu", arm: "AL" } },
  S2: { sample: "S2", plate: "P1", well: "A2", role: "sample", attributes: { site: "Mombasa", arm: "DP" } },
  S3: { sample: "S3", plate: "P1", well: "A3", role: "sample", attributes: { site: "Kisumu", arm: "AL" } },
  CTRL_3D7: { sample: "CTRL_3D7", plate: "P1", well: "H1", role: "pos", strain: "3D7" },
};

const QC_SAMPLES: SampleQcRow[] = [
  { sample: "S1", role: "sample", status: "pass" } as SampleQcRow,
  { sample: "S2", role: "sample", status: "warn" } as SampleQcRow,
  { sample: "S3", role: "sample", status: "fail" } as SampleQcRow,
  { sample: "CTRL_3D7", role: "pos", status: "pos-ok", strain: "3D7" } as SampleQcRow,
];

const opfs = new Map<string, string>();
let workersSpawned = 0;

function makeFixtureRun(id = "run-parity"): RunRecord {
  const files: Record<string, string> = {
    "aa_calls.tsv": AA_CALLS_TSV,
    "aa_haplotypes.tsv": AA_HAPLOTYPES_TSV,
    "alleles.tsv": ALLELES_TSV,
    "haplotypes.tsv": HAPLOTYPES_TSV,
  };
  const outputs = Object.entries(files).map(([fileName, text]) => {
    const opfsKey = `${fileName}.gz`;
    opfs.set(`${id}/${opfsKey}`, text);
    return { fileName, opfsKey, rawBytes: text.length, compressedBytes: Math.max(1, Math.floor(text.length / 2)) };
  });
  return {
    id,
    name: "ParityPlate01",
    status: "completed",
    createdAt: 1,
    updatedAt: 1,
    panel: { id: "mad4hatter", label: "MAD4HatTeR", pools: ["R1.2", "R2.1"], targetCount: 10, isCustom: false },
    prior: null,
    options: DEFAULT_RUN_OPTIONS,
    sampleNames: Object.keys(SAMPLE_META),
    sampleMeta: SAMPLE_META,
    demuxSummaries: [],
    callSummaries: [],
    contamSummary: null,
    qc: { samples: QC_SAMPLES } as unknown as RunRecord["qc"],
    outputs,
    timingsMs: { demux: 0, calibrate: 0, call: 0, contam: 0, annotate: 0, total: 10 },
    hasEvidenceCache: false,
    evidenceBytes: 0,
    peakWasmMemoryBytes: 0,
    recallCount: 0,
  };
}

function parseTsvObjects(tsv: string): { headers: string[]; rows: Record<string, string>[] } {
  const lines = tsv.trim().split(/\r?\n/).filter(Boolean);
  const headers = lines[0]!.split("\t");
  const rows = lines.slice(1).map((line) => {
    const cells = line.split("\t");
    return Object.fromEntries(headers.map((h, i) => [h, cells[i] ?? ""]));
  });
  return { headers, rows };
}

beforeAll(async () => {
  await initTestWasm(wasm);
});

beforeEach(() => {
  vi.stubGlobal(
    "Worker",
    createRealWasmWorkerClass((runId, key) => opfs.get(`${runId}/${key}`), wasm, () => {
      workersSpawned++;
    })
  );
  opfs.clear();
  workersSpawned = 0;
});

afterEach(() => {
  disposeQueryWorker();
  vi.unstubAllGlobals();
});

describe("WASM FilterPolicy acceptance", () => {
  it("accepts every built-in preset and every quantitative metric cutoff", () => {
    const allMetrics: ResistanceFilterSettings = {
      ...DEFAULT_RESISTANCE_SETTINGS,
      keepJunction: true,
      wsafDivergenceWarn: null,
      pigeonholeMinCis: null,
      minAlnIdentityPct: 95,
      minAlnScore: 100,
      maxLog10Tail: -10,
      maxChimeraScore: 1,
      maxCrosstalkP: 0.001,
      maxPlateMatchPct: 80,
      maxDamageDelta: 0.5,
      maxSingleReadRatio: 2,
      maxStutterRate: 0.2,
    };
    const miniTsv =
      AA_CALLS_HEADER +
      "S1\tcrt\tPF3D7_0709000\t76\tR1\th1\tAAA\tAAA\tK\tK\tK\tsynonymous\tfalse\t97\t0.97\tok\t\tref\n" +
      "S1\tcrt\tPF3D7_0709000\t76\tR1\th2\tAAA\tACA\tK\tK\tT\tmissense\tfalse\t3\t0.03\tok\t\tmissense\n";
    for (const s of [...BUILTIN_RESISTANCE_PROFILES.map((p) => p.settings), allMetrics]) {
      const policy = resistanceSettingsToFilterPolicyJson(s);
      expect(() => wasm.project_resistance_tsv(miniTsv, policy)).not.toThrow();
      expect(() => wasm.project_resistance_bundle_wasm(miniTsv, null, null, null, policy, null, null)).not.toThrow();
    }
    expect(JSON.parse(resistanceSettingsToFilterPolicyJson(allMetrics))).toMatchObject({
      allowed_aln_status: ["ok", "junction"],
      wsaf_divergence_warn: null,
      pigeonhole_min_cis: null,
      min_aln_identity: 0.95,
      max_plate_match_frac: 0.8,
      max_stutter_rate: 0.2,
    });
  });
});

describe("real WASM projection identity between Resistance tab and Export Studio", () => {
  it("matches Resistance tab calls row-for-row against exported summary TSV across profiles and verifies custom rules change calls", async () => {
    const run = makeFixtureRun();
    const { universe, cohort } = buildResistanceQueryInputs(QC_SAMPLES, SAMPLE_META);

    const customLabel = "Custom Equal-Weight + Discordant NoCall + Metric Cutoff";
    const profilesToCheck: Array<{ label: string; settings: ResistanceFilterSettings }> = [
      ...BUILTIN_RESISTANCE_PROFILES.map((p) => ({ label: p.name, settings: p.settings })),
      {
        label: customLabel,
        settings: {
          ...DEFAULT_RESISTANCE_SETTINGS,
          overlapResolution: "equal_target_weight",
          discordanceAction: "no_call",
          upstreamFsHandling: "no_call",
          maxLog10Tail: -10,
          categories: ["drug_resistance", "vaccine_antigen"],
        },
      },
    ];

    for (const { label, settings } of profilesToCheck) {
      const { bundle } = await queryResistanceBundle(run, settings, { universe, cohort });
      const catSet = new Set<string>(settings.categories);
      const tabCalls = bundle.calls.filter((c) => catSet.has(c.category));

      const exportSettings = normalizeExportSettings(resistanceSettingsToExportSettings(settings));
      const exportResult = await projectRunExport(run, null, {
        ...exportSettingsToProjectOptions(exportSettings),
        universe,
        cohort,
      });
      const { rows } = parseTsvObjects(exportResult.primaryTsv);

      expect(rows.length, `${label}: row count mismatch`).toBe(tabCalls.length);
      expect(rows.length, `${label}: expected non-empty rows`).toBeGreaterThan(0);

      for (let i = 0; i < tabCalls.length; i++) {
        const call = tabCalls[i]!;
        const row = rows[i]!;
        expect(row.sample, `${label}[${i}].sample`).toBe(call.sample);
        expect(row.gene, `${label}[${i}].gene`).toBe(call.gene);
        expect(Number(row.aa_position), `${label}[${i}].aa_position`).toBe(call.aa_position);
        expect(row.genotype, `${label}[${i}].genotype`).toBe(call.genotype);
        expect(row.status, `${label}[${i}].status`).toBe(call.status);
        expect(row.aa_counts, `${label}[${i}].aa_counts`).toBe(call.aa_counts);
        expect(Number(row.total_reads), `${label}[${i}].total_reads`).toBe(call.total_reads);
        expect(Number(row.no_call_reads), `${label}[${i}].no_call_reads`).toBe(call.no_call_reads);
        expect(Number(row.artefact_reads), `${label}[${i}].artefact_reads`).toBe(call.artefact_reads);
        expect(row.mutant_wsaf, `${label}[${i}].mutant_wsaf`).toBe(
          call.mutant_wsaf === null ? "NA" : call.mutant_wsaf.toFixed(4)
        );
        expect(row.concordance, `${label}[${i}].concordance`).toBe(call.concordance);
        expect(row.no_call_reason, `${label}[${i}].no_call_reason`).toBe(call.no_call_reason);
        expect(row.target_breakdown, `${label}[${i}].target_breakdown`).toBe(call.target_breakdown);
        expect(row.flags, `${label}[${i}].flags`).toBe(call.flags.join(";"));
        expect(row.category, `${label}[${i}].category`).toBe(call.category);
      }

      // Anti-vacuity: confirm Standard vs Custom metric cutoff + discordanceAction genuinely alter calls.
      if (label === "Standard") {
        const crt76 = rows.find((r) => r.sample === "S1" && r.gene === "crt" && r.aa_position === "76")!;
        expect(crt76.mutant_wsaf).toBe("0.2667");
        const dhfr108 = rows.find((r) => r.sample === "S2" && r.gene === "dhfr" && r.aa_position === "108")!;
        expect(dhfr108.concordance).toBe("discordant");
        expect(dhfr108.status).toBe("MIXED");
      } else if (label === customLabel) {
        // maxLog10Tail=-10 drops S1 T_crt_R1 h2 (tail -4), making T_crt_R1 (K:80) & T_crt_R2 (K:30+T:20) discordant.
        const crt76 = rows.find((r) => r.sample === "S1" && r.gene === "crt" && r.aa_position === "76")!;
        expect(crt76.concordance).toBe("discordant");
        expect(crt76.status).toBe("NO_CALL");
        expect(crt76.no_call_reason).toBe("discordant");
        expect(crt76.mutant_wsaf).toBe("NA");
        const dhfr108 = rows.find((r) => r.sample === "S2" && r.gene === "dhfr" && r.aa_position === "108")!;
        expect(dhfr108.status).toBe("NO_CALL");
        expect(dhfr108.no_call_reason).toBe("discordant");
      }
    }

    expect(workersSpawned).toBe(1);
  });
});

describe("built-in MAD4HatTeR resmarker profiles via real WASM", () => {
  it("emits exact 14-column resmarker_table.txt and 9-column resmarker_microhaplotype_table.txt with active flag filtering", async () => {
    const run = makeFixtureRun();
    const resmarkerProfile = BUILTIN_EXPORT_PROFILES.find((p) => p.id === "builtin:mad4hatter-resmarker")!;
    const mhapProfile = BUILTIN_EXPORT_PROFILES.find((p) => p.id === "builtin:mad4hatter-resmarker-mhap")!;

    const resmarkerOut = await projectRunExport(run, null, exportSettingsToProjectOptions(resmarkerProfile.settings));
    const parsedRes = parseTsvObjects(resmarkerOut.primaryTsv);
    expect(parsedRes.headers).toEqual([
      "sample_name",
      "gene_id",
      "gene",
      "aa_position",
      "ref_codon",
      "codon",
      "codon_ref_alt",
      "ref_aa",
      "aa",
      "aa_ref_alt",
      "follows_indel",
      "codon_masked",
      "multiple_loci",
      "reads",
    ]);
    expect(parsedRes.rows.some((r) => r.sample_name === "CTRL_3D7" && r.aa === "T")).toBe(false);
    expect(parsedRes.rows.some((r) => r.sample_name === "S2" && r.gene === "crt" && r.aa === "T")).toBe(false);
    const s1K = parsedRes.rows.find((r) => r.sample_name === "S1" && r.gene === "crt" && r.aa === "K")!;
    expect(s1K.multiple_loci).toBe("True");
    expect(s1K.reads).toBe("110");

    const mhapOut = await projectRunExport(run, null, exportSettingsToProjectOptions(mhapProfile.settings));
    const parsedMhap = parseTsvObjects(mhapOut.primaryTsv);
    expect(parsedMhap.headers).toEqual([
      "sample_name",
      "gene_id",
      "gene",
      "target_name",
      "mhap_aa_positions",
      "ref_mhap",
      "mhap",
      "mhap_ref_alt",
      "reads",
    ]);
    expect(parsedMhap.rows.some((r) => r.sample_name === "CTRL_3D7" && r.mhap === "C/V/I/E/T")).toBe(false);
    expect(
      parsedMhap.rows.some((r) => r.sample_name === "S1" && r.mhap === "C/V/I/E/T" && r.mhap_ref_alt === "ALT")
    ).toBe(true);

    const rawMhap = await projectRunExport(
      run,
      null,
      exportSettingsToProjectOptions({
        ...mhapProfile.settings,
        dropFlags: [],
        minReads: 0,
        minSharePct: 0,
        minLocusReads: 0,
      })
    );
    expect(
      parseTsvObjects(rawMhap.primaryTsv).rows.some((r) => r.sample_name === "CTRL_3D7" && r.mhap === "C/V/I/E/T")
    ).toBe(true);
  });
});

describe("stratified prevalence, matrix, and meta:<key> exports via real WASM", () => {
  it("stratifies allele_prev by SampleMeta.attributes and respects cohortScope & categories", async () => {
    const run = makeFixtureRun();
    const { universe, cohort } = buildResistanceExportCohort({
      samples: QC_SAMPLES,
      sampleMeta: SAMPLE_META,
      cohortScope: "pass_warn_clinical",
      groupBy: "attributes.site",
    });

    const prevSettings = normalizeExportSettings({
      ...resistanceSettingsToExportSettings({
        ...DEFAULT_RESISTANCE_SETTINGS,
        cohortScope: "pass_warn_clinical",
        categories: ["drug_resistance"],
      }),
      resistanceFormat: "allele_prev",
    });
    const out = await projectRunExport(run, null, {
      ...exportSettingsToProjectOptions(prevSettings),
      universe,
      cohort,
    });
    const { rows } = parseTsvObjects(out.primaryTsv);

    expect(rows.some((r) => r.gene === "csp" || r.gene === "mdr2")).toBe(false);
    const crt76T = rows.filter((r) => r.gene === "crt" && r.aa_position === "76" && r.allele === "T");
    const byStratum = Object.fromEntries(crt76T.map((r) => [r.stratum_value, r]));
    expect(Object.keys(byStratum).sort()).toEqual(["Kisumu", "Mombasa", "all"]);
    expect(byStratum.Kisumu!.n_genotyped).toBe("1");
    expect(byStratum.Kisumu!.k_any).toBe("1");
    expect(byStratum.Mombasa!.n_genotyped).toBe("1");
    expect(byStratum.Mombasa!.k_any).toBe("0");
    expect(byStratum.all!.n_genotyped).toBe("2");
    expect(byStratum.all!.k_any).toBe("1");
  });

  it("splices meta:<key> sample-attribute columns onto per-sample resistance summary and allele exports", async () => {
    const run = makeFixtureRun();
    const { universe, cohort } = buildResistanceQueryInputs(QC_SAMPLES, SAMPLE_META);

    // Omit `sample` from requested columns to verify temporary-sample injection.
    const resSettings = normalizeExportSettings({
      ...resistanceSettingsToExportSettings(DEFAULT_RESISTANCE_SETTINGS),
      columns: [
        { source: "meta:site", header: "site" },
        { source: "gene" },
        { source: "aa_position" },
        { source: "genotype" },
        { source: "meta:arm" },
      ],
    });
    const resOut = await projectRunExport(run, null, {
      ...exportSettingsToProjectOptions(resSettings),
      universe,
      cohort,
    });
    const parsedRes = parseTsvObjects(resOut.primaryTsv);
    expect(parsedRes.headers).toEqual(["site", "gene", "aa_position", "genotype", "meta:arm"]);
    expect(
      parsedRes.rows.some((r) => r.site === "Kisumu" && r.gene === "crt" && r.genotype === "K76K/T" && r["meta:arm"] === "AL")
    ).toBe(true);
    expect(
      parsedRes.rows.some((r) => r.site === "Mombasa" && r.gene === "crt" && r.genotype === "K76" && r["meta:arm"] === "DP")
    ).toBe(true);

    const alleleSettings = normalizeExportSettings({
      dataset: "alleles",
      collapse: "core",
      columns: [
        { source: "sample" },
        { source: "meta:site", header: "site" },
        { source: "locus" },
        { source: "reads" },
      ],
    });
    const alleleOut = await projectRunExport(run, null, exportSettingsToProjectOptions(alleleSettings));
    const parsedAlleles = parseTsvObjects(alleleOut.primaryTsv);
    expect(parsedAlleles.headers).toEqual(["sample", "site", "locus", "reads"]);
    expect(parsedAlleles.rows.find((r) => r.sample === "S1")?.site).toBe("Kisumu");
    expect(parsedAlleles.rows.find((r) => r.sample === "S2")?.site).toBe("Mombasa");
  });

  it("exports haplotype_prev and wide genotype matrix with sample metadata and brush scoping", async () => {
    const run = makeFixtureRun();
    const { universe, cohort } = buildResistanceExportCohort({
      samples: QC_SAMPLES,
      sampleMeta: SAMPLE_META,
      cohortScope: "pass_warn_clinical",
      brushedSamples: new Set(["S1"]),
      groupBy: "attributes.site",
    });

    const hapSettings = normalizeExportSettings({
      ...resistanceSettingsToExportSettings(DEFAULT_RESISTANCE_SETTINGS),
      resistanceFormat: "haplotype_prev",
    });
    const hapOut = await projectRunExport(run, null, {
      ...exportSettingsToProjectOptions(hapSettings),
      universe,
      cohort,
    });
    const parsedHap = parseTsvObjects(hapOut.primaryTsv);
    expect(parsedHap.headers).toContain("stratum_key");
    expect(parsedHap.headers).toContain("haplotype_kind");
    expect(parsedHap.headers).toContain("prev_lower");
    expect(parsedHap.headers).toContain("prev_upper");

    const matSettings = normalizeExportSettings({
      ...resistanceSettingsToExportSettings(DEFAULT_RESISTANCE_SETTINGS),
      resistanceFormat: "matrix",
    });
    const matOut = await projectRunExport(run, null, {
      ...exportSettingsToProjectOptions(matSettings),
      universe,
      cohort,
    });
    const parsedMat = parseTsvObjects(matOut.primaryTsv);
    expect(parsedMat.headers.slice(0, 7)).toEqual(["sample", "role", "qc_status", "plate", "well", "arm", "site"]);
    expect(parsedMat.rows.map((r) => r.sample)).toEqual(["S1"]);
    expect(parsedMat.headers.some((h) => h.startsWith("csp_") || h.startsWith("mdr2_"))).toBe(false);
    const s1Row = parsedMat.rows.find((r) => r.sample === "S1")!;
    expect(s1Row.qc_status).toBe("PASS");
    expect(s1Row.site).toBe("Kisumu");
    expect(s1Row.arm).toBe("AL");
    expect(s1Row.crt_K76).toBe("K76K/T");

    const allClin = buildResistanceExportCohort({
      samples: [...QC_SAMPLES, { sample: "3D7_pos_auto", role: "pos", status: "pos-ok" } as SampleQcRow],
      sampleMeta: SAMPLE_META,
      cohortScope: "all_clinical",
    });
    expect(allClin.cohort.samples["3D7_pos_auto"]?.strain).toBe("3D7");
    expect(allClin.cohort.samples.S2?.qc_status).toBe("warn");
    const matAllOut = await projectRunExport(run, null, {
      ...exportSettingsToProjectOptions(matSettings),
      universe: allClin.universe,
      cohort: allClin.cohort,
    });
    const parsedMatAll = parseTsvObjects(matAllOut.primaryTsv);
    const qcBySample = Object.fromEntries(parsedMatAll.rows.map((r) => [r.sample, r.qc_status]));
    expect(qcBySample).toEqual({ S1: "PASS", S2: "WARN", S3: "FAIL" });
  });
});

describe("JS prevalence ↔ Rust allele_prevalence parity", () => {
  const row = (sample: string, gene: string, gid: string, pos: number, refAa: string, sens: string, aa: string, reads: number, hap: string) =>
    `${sample}\t${gene}\t${gid}\t${pos}\tT1\t${hap}\tAAA\tAAA\t${refAa}\t${sens}\t${aa}\t${aa === sens ? "synonymous" : "missense"}\tfalse\t${reads}\t0.5\tok\t\t${aa === sens ? "ref" : "missense"}\n`;
  const crt = (s: string, aa: string, reads: number, hap = `h${aa}`) => row(s, "crt", "PF3D7_0709000", 76, "K", "K", aa, reads, hap);
  const dhps = (s: string, aa: string, reads: number, hap = `h${aa}`) => row(s, "dhps", "PF3D7_0810800", 613, "A", "A", aa, reads, hap);

  const PREV_CALLS =
    AA_CALLS_HEADER +
    crt("S1", "K", 60) +
    crt("S1", "T", 40) +
    crt("S2", "T", 100) +
    crt("S3", "K", 100) +
    crt("S4", "K", 5) +
    dhps("S1", "S", 70) +
    dhps("S1", "T", 30) +
    dhps("S2", "A", 100) +
    dhps("S3", "S", 100) +
    crt("POS", "T", 100);

  it("matches counts, Wilson CIs and naive frequencies row for row", () => {
    const samples = [
      { sample: "S1", role: "sample" as const },
      { sample: "S2", role: "sample" as const },
      { sample: "S3", role: "sample" as const },
      { sample: "S4", role: "sample" as const },
      { sample: "S5", role: "sample" as const },
      { sample: "POS", role: "pos" as const },
    ];
    const { universe, cohort } = buildResistanceQueryInputs(samples, {});
    const policy = JSON.stringify({ min_reads: 0, min_share: 0, min_locus_reads: 20 });
    const bundle = JSON.parse(
      wasm.project_resistance_bundle_wasm(PREV_CALLS, null, null, null, policy, JSON.stringify(universe), JSON.stringify(cohort))
    ) as ResistanceBundle;

    expect(bundle.calls.find((c) => c.sample === "S1" && c.gene === "dhps")!.status).toBe("POLY_MUT");
    expect(bundle.calls.find((c) => c.sample === "S4" && c.gene === "crt")!.status).toBe("NO_CALL");

    const js = computeAllelePrevalence(bundle.calls, {
      cohort: new Set(["S1", "S2", "S3", "S4", "S5"]),
      convention: "carrier",
      categories: ["drug_resistance", "vaccine_antigen", "background"],
    });
    const rust = bundle.allele_prevalence.filter((r) => r.stratum_key === "all");
    expect(js.length).toBe(rust.length);
    expect(js.length).toBeGreaterThan(0);
    for (const r of rust) {
      const j = js.find((x) => x.gene === r.gene && x.aaPosition === r.aa_position && x.allele === r.allele);
      expect(j, `${r.gene}:${r.aa_position}:${r.allele}`).toBeDefined();
      expect([j!.nEligible, j!.nGenotyped, j!.nArtefact, j!.nNoCall]).toEqual([r.n_eligible, r.n_genotyped, r.n_artefact, r.n_no_call]);
      expect([j!.pure, j!.mixed, j!.other, j!.wt, j!.nSingle, j!.pureSingle]).toEqual([r.k_pure, r.k_mixed, r.k_other, r.k_wt, r.n_single, r.k_pure_single]);
      expect(j!.k).toBe(r.k_any);
      expect(j!.ci?.[0] ?? null).toBeCloseTo(r.any_lo ?? NaN, 9);
      expect(j!.ci?.[1] ?? null).toBeCloseTo(r.any_hi ?? NaN, 9);
      expect(j!.meanWsaf ?? null).toBeCloseTo(r.mean_wsaf ?? NaN, 9);
      expect(j!.nMono).toBe(r.n_mono);
      expect(j!.monoclonalFreq ?? null).toBeCloseTo(r.monoclonal_freq ?? NaN, 9);
      expect(j!.alleleRole).toBe(r.allele_role);
    }
  });
});

describe("WASM end-to-end phased window & multi-locus parity", () => {
  it("deduplicates crt 72–76 across pools, excludes chimera haplotypes, anchors dhps ISA, and matches Rust haplotype_prevalence", () => {
    const mk = (
      sample: string,
      gene: string,
      gid: string,
      pos: number,
      target: string,
      hapId: string,
      refAa: string,
      sensAa: string,
      aa: string,
      reads: number,
      flags = ""
    ) =>
      `${sample}\t${gene}\t${gid}\t${pos}\t${target}\t${hapId}\tAAA\tAAA\t${refAa}\t${sensAa}\t${aa}\t${
        aa === refAa ? "wt" : "nonsyn"
      }\tfalse\t${reads}\t0.5\tok\t${flags}\t${aa === sensAa ? "wt" : "nonsyn"}\n`;

    const crtHap = (sample: string, target: string, hapId: string, seq: string, reads: number, flags = "") =>
      [72, 73, 74, 75, 76]
        .map((pos, i) => mk(sample, "crt", "0709000", pos, target, hapId, "CVMNK"[i]!, "CVMNK"[i]!, seq[i]!, reads, flags))
        .join("");

    const dhpsHap = (sample: string, target: string, hapId: string, seq: string, reads: number) =>
      [431, 436, 437]
        .map((pos, i) => mk(sample, "dhps", "0810800", pos, target, hapId, "ISG"[i]!, "ISA"[i]!, seq[i]!, reads))
        .join("");

    const tsv =
      AA_CALLS_HEADER +
      crtHap("S1", "crt-R1.2", "h1", "CVIET", 60) +
      crtHap("S1", "crt-R1.2", "h_chim", "SVMNT", 25, "chimera") +
      crtHap("S1", "crt-R2.1", "h2", "CVIET", 40) +
      crtHap("S2", "crt-R1.2", "h1", "CVMNK", 50) +
      crtHap("S2", "crt-R1.2", "h2", "CVIET", 50) +
      dhpsHap("S1", "dhps-R1.2", "h1", "ISG", 80) +
      dhpsHap("S2", "dhps-R1.2", "h1", "ISA", 80) +
      mk("S1", "mdr1", "0523000", 86, "mdr1-1", "h1", "N", "N", "N", 100) +
      mk("S1", "mdr1", "0523000", 184, "mdr1-2", "h1", "Y", "Y", "F", 100) +
      mk("S1", "mdr1", "0523000", 1246, "mdr1-3", "h1", "D", "D", "D", 100) +
      mk("S2", "mdr1", "0523000", 86, "mdr1-1", "h1", "N", "N", "N", 60) +
      mk("S2", "mdr1", "0523000", 86, "mdr1-1", "h2", "N", "N", "Y", 40) +
      mk("S2", "mdr1", "0523000", 184, "mdr1-2", "h1", "Y", "Y", "F", 60) +
      mk("S2", "mdr1", "0523000", 184, "mdr1-2", "h2", "Y", "Y", "Y", 40) +
      mk("S2", "mdr1", "0523000", 1246, "mdr1-3", "h1", "D", "D", "D", 100);

    const samples = [
      { sample: "S1", role: "sample" as const },
      { sample: "S2", role: "sample" as const },
    ];
    const { universe, cohort } = buildResistanceQueryInputs(samples, {});
    const policy = JSON.stringify({
      min_reads: 5,
      min_share: 0.01,
      min_locus_reads: 20,
      drop_flags: ["chimera", "cross_talk", "stutter"],
      pigeonhole_min_cis: 0.5,
      profile_denominator: "complete_only",
    });
    const bundle = JSON.parse(
      wasm.project_resistance_bundle_wasm(tsv, null, null, null, policy, JSON.stringify(universe), JSON.stringify(cohort))
    ) as ResistanceBundle;

    const cohortSet = new Set(["S1", "S2"]);
    const groups = computePhasedWindowGroups(bundle.phased_windows, { cohort: cohortSet, convention: "carrier" });

    const crt = groups.find((g) => g.windowId === "crt_72_76")!;
    expect(crt.targets).toEqual(["crt-R1.2", "crt-R2.1"]);
    expect(crt.rows.map((r) => r.haplotype).sort()).toEqual(["CVIET", "CVMNK"]);

    const dhps = groups.find((g) => g.windowId === "dhps_431_436_437")!;
    expect(dhps.rows.find((r) => r.haplotype === "ISA")!.diff.isSensitive).toBe(true);
    expect(dhps.rows.find((r) => r.haplotype === "ISG")!.diff.nonSensitiveCount).toBe(1);

    const rustWin = bundle.haplotype_prevalence.filter((r) => r.stratum_key === "all" && r.haplotype_kind === "phased_window");
    for (const r of rustWin) {
      const grp = groups.find((g) => g.windowId === r.group_id)!;
      const row = grp.rows.find((h) => h.haplotype === r.haplotype)!;
      expect(row.n).toBe(r.n_complete);
      expect(row.k).toBe(r.n_confirmed);
      expect(row.ci?.[0] ?? null).toBeCloseTo(r.lower_lo ?? NaN, 9);
      expect(row.ci?.[1] ?? null).toBeCloseTo(r.lower_hi ?? NaN, 9);
    }

    const profiles = computeMultiLocusProfiles(bundle.sample_profiles, {
      cohort: cohortSet,
      denominator: "complete_only",
    });
    const nfd = profiles.find((p) => p.profileId === "mdr1_nfd")!;
    expect(nfd.confirmed).toBe(1);
    expect(nfd.possible).toBe(1);
    expect(nfd.rangeText).toBe("50%–100%");

    const rustNfd = bundle.haplotype_prevalence.find((r) => r.stratum_key === "all" && r.group_id === "mdr1_nfd")!;
    expect(nfd.n).toBe(rustNfd.n_complete);
    expect(nfd.lower).toBeCloseTo(rustNfd.prev_lower!, 9);
    expect(nfd.upper).toBeCloseTo(rustNfd.prev_upper!, 9);
    expect(nfd.lowerCi![0]).toBeCloseTo(rustNfd.lower_lo!, 9);
    expect(nfd.upperCi![1]).toBeCloseTo(rustNfd.upper_hi!, 9);

    // Inspector for mdr1_nfd: POSSIBLE samples must never fabricate a phased haplotype string.
    const insp = buildProfileInspectorModel("mdr1_nfd", bundle.sample_profiles, {
      cohort: cohortSet,
      denominator: "complete_only",
      pigeonholeMinCis: 0.5,
    })!;
    const s2 = insp.samples.find((s) => s.sample === "S2")!;
    expect(s2.state).toBe("POSSIBLE");
    expect(s2.phasedHaplotype).toBeNull();
    expect(s2.reason).toBe("2 mixed units, min cis share 0.20 < 0.5");
  });
});
