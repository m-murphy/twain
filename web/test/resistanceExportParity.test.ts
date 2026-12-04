/**
 * Real-WASM projection-identity, MAD4HatTeR resmarker, stratified export, and meta:<key> tests.
 *
 * Uses the real compiled WASM engine (`twain_wasm`) inside the real `handleQueryMessage` +
 * `RunOutputCache` worker path to verify:
 * 1. On-screen Resistance tab calls (`queryResistanceBundle` filtered by `categories`) match
 *    Export Studio's exported per-sample summary TSV (`projectRunExport`) row-for-row under
 *    every calling profile (Standard, Strict, Sensitive, Raw, and custom overlap + metric rules).
 * 2. Built-in MAD4HatTeR resmarker profiles emit exact 14-column `resmarker_table.txt` and
 *    9-column `resmarker_microhaplotype_table.txt` headers with active flag & depth filtering.
 * 3. `allele_prev`, `haplotype_prev`, and `matrix` forward cohort QC scope, brush, and `Group by`
 *    attribute stratification cleanly, and `meta:<key>` columns splice onto per-sample exports.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as wasm from "../../ts/wasm/twain_wasm.js";
import { RunOutputCache } from "../src/engine/queryCache";
import { handleQueryMessage, type QueryWorkerPayload } from "../src/engine/queryHandlers";
import { disposeQueryWorker, queryResistanceBundle } from "../src/engine/queryWorker";
import { buildResistanceExportCohort, projectRunExport } from "../src/engine/runner";
import {
  BUILTIN_EXPORT_PROFILES,
  exportSettingsToProjectOptions,
  normalizeExportSettings,
} from "../src/lib/exportProfiles";
import { buildResistanceQueryInputs } from "../src/lib/resistance/bundleInputs";
import {
  BUILTIN_RESISTANCE_PROFILES,
  DEFAULT_RESISTANCE_SETTINGS,
  resistanceSettingsToExportSettings,
  type ResistanceFilterSettings,
} from "../src/lib/resistanceProfiles";
import { DEFAULT_RUN_OPTIONS, type RunRecord, type SampleMeta, type SampleQcRow } from "../src/types";

const AA_CALLS_HEADER =
  "sample\tgene\tgene_id\taa_position\ttarget\thap_id\tref_codon\tcodon\tref_aa\tsensitive_aa\taa\teffect\tupstream_fs\treads\tshare\taln_status\tflags\tsensitive_effect\n";

const AA_CALLS_TSV =
  AA_CALLS_HEADER +
  // S1 crt:76 on two overlapping targets: T1 has K:80 + T:20 (WSAF=0.20), T2 has K:30 + T:20 (WSAF=0.40).
  // sum_reads -> 40/150 = 0.2667, equal_target_weight -> 0.3000, max_depth_target -> 0.2000.
  "S1\tcrt\t0709000\t76\tT_crt_R1\th1\tAAA\tAAA\tK\tK\tK\tref\tfalse\t80\t0.8000\tok\t\twt\n" +
  "S1\tcrt\t0709000\t76\tT_crt_R1\th2\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t20\t0.2000\tok\t\tnonsyn\n" +
  "S1\tcrt\t0709000\t76\tT_crt_R2\th3\tAAA\tAAA\tK\tK\tK\tref\tfalse\t30\t0.6000\tok\t\twt\n" +
  "S1\tcrt\t0709000\t76\tT_crt_R2\th4\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t20\t0.4000\tok\t\tnonsyn\n" +
  // S1 k13:469 POLY_MUT (Y:40 + F:25, zero C)
  "S1\tk13\t1343700\t469\tT_k13\th5\tTGC\tTAC\tC\tC\tY\tnonsyn\tfalse\t40\t0.6154\tok\t\tnonsyn\n" +
  "S1\tk13\t1343700\t469\tT_k13\th6\tTGC\tTTC\tC\tC\tF\tnonsyn\tfalse\t25\t0.3846\tok\t\tnonsyn\n" +
  // S1 csp:318 (vaccine_antigen) and mdr2:492 (background) to verify category filtering
  "S1\tcsp\t0304600\t318\tT_csp\th7\tAAA\tGAA\tK\tK\tE\tnonsyn\tfalse\t60\t1.0000\tok\t\tnonsyn\n" +
  "S1\tmdr2\t1447900\t492\tT_mdr2\th8\tATC\tGTC\tI\tI\tV\tnonsyn\tfalse\t50\t1.0000\tok\t\tnonsyn\n" +
  // S2 crt:76: stray 2-read T + stutter-flagged T:15 + clean K:200
  "S2\tcrt\t0709000\t76\tT_crt_R1\th1\tAAA\tAAA\tK\tK\tK\tref\tfalse\t200\t0.9217\tok\t\twt\n" +
  "S2\tcrt\t0709000\t76\tT_crt_R1\th2\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t2\t0.0092\tok\t\tnonsyn\n" +
  "S2\tcrt\t0709000\t76\tT_crt_R1\th9\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t15\t0.0691\tok\tstutter\tnonsyn\n" +
  // S2 dhfr:108: discordant overlapping targets (T_dhfr_1=S, T_dhfr_2=N)
  "S2\tdhfr\t0417200\t108\tT_dhfr_1\th10\tAGC\tAGC\tS\tS\tS\tref\tfalse\t60\t1.0000\tok\t\twt\n" +
  "S2\tdhfr\t0417200\t108\tT_dhfr_2\th11\tAGC\tAAC\tS\tS\tN\tnonsyn\tfalse\t55\t1.0000\tok\t\tnonsyn\n" +
  // S2 k13:580: upstream_fs = true (ARTEFACT under Standard, WT+flag under Raw)
  "S2\tk13\t1343700\t580\tT_k13_2\th12\tTGT\tTGT\tC\tC\tC\tref\ttrue\t70\t1.0000\tok\t\twt\n" +
  // S3 (QC-fail clinical) crt:76 MUT T:80
  "S3\tcrt\t0709000\t76\tT_crt_R1\th2\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t80\t1.0000\tok\t\tnonsyn\n" +
  // CTRL_3D7 (positive control) crt:76 WT K:120 + chimera T:30
  "CTRL_3D7\tcrt\t0709000\t76\tT_crt_R1\th1\tAAA\tAAA\tK\tK\tK\tref\tfalse\t120\t0.8000\tok\t\twt\n" +
  "CTRL_3D7\tcrt\t0709000\t76\tT_crt_R1\th_ch\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t30\t0.2000\tok\tchimera\tnonsyn\n";

const AA_HAPLOTYPES_TSV =
  "sample\tgene\tgene_id\ttarget\thap_id\tpositions\tref_mhap\tmhap\teffect\treads\tshare\taln_status\tflags\tsensitive_mhap\tsensitive_effect\n" +
  "S1\tcrt\t0709000\tT_crt_R1\th1\t72/73/74/75/76\tC/V/M/N/K\tC/V/M/N/K\tref\t80\t0.8000\tok\t\tC/V/M/N/K\twt\n" +
  "S1\tcrt\t0709000\tT_crt_R1\th2\t72/73/74/75/76\tC/V/M/N/K\tC/V/I/E/T\talt\t20\t0.2000\tok\t\tC/V/M/N/K\talt\n" +
  "CTRL_3D7\tcrt\t0709000\tT_crt_R1\th1\t72/73/74/75/76\tC/V/M/N/K\tC/V/M/N/K\tref\t120\t0.8000\tok\t\tC/V/M/N/K\twt\n" +
  "CTRL_3D7\tcrt\t0709000\tT_crt_R1\th_ch\t72/73/74/75/76\tC/V/M/N/K\tC/V/I/E/T\talt\t30\t0.2000\tok\tchimera\tC/V/M/N/K\talt\n";

// Minimal canonical alleles.tsv & haplotypes.tsv so quantitative metric cutoffs (`maxLog10Tail`) and allele exports work.
// Give S1's T_crt_R1 h2 a weak log10_tail (-4) so maxLog10Tail=-10 drops it while keeping h1 (-50) & T_crt_R2 h4 (-40).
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

class RealWasmFakeWorker {
  readonly cache = new RunOutputCache(async (runId, key) => {
    const t = opfs.get(`${runId}/${key}`);
    if (t === undefined) throw new Error(`missing OPFS file ${runId}/${key}`);
    return t;
  });
  terminated = false;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { message: string }) => void) | null = null;
  constructor() {
    workersSpawned++;
  }
  postMessage(msg: QueryWorkerPayload & { id: number }) {
    if ((msg as { type: string }).type === "cancel") return;
    handleQueryMessage(msg, this.cache, wasm).then(
      (fields) => !this.terminated && this.onmessage?.({ data: { id: msg.id, ok: true, ...fields, wasmMemoryBytes: 1024 } }),
      (e: unknown) =>
        !this.terminated &&
        this.onmessage?.({ data: { id: msg.id, ok: false, error: e instanceof Error ? e.message : String(e) } })
    );
  }
  terminate() {
    this.terminated = true;
  }
}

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
  const fs = (await import("node:fs" as string)) as { readFileSync(p: URL): Uint8Array };
  wasm.initSync({ module: fs.readFileSync(new URL("../../ts/wasm/twain_wasm_bg.wasm", import.meta.url)) });
});

beforeEach(() => {
  vi.stubGlobal("Worker", RealWasmFakeWorker);
  opfs.clear();
  workersSpawned = 0;
});

afterEach(() => {
  disposeQueryWorker();
  vi.unstubAllGlobals();
});

describe("real WASM projection identity between Resistance tab and Export Studio", () => {
  it("matches Resistance tab calls row-for-row against exported per-sample summary TSV across profiles", async () => {
    const run = makeFixtureRun();
    const { universe, cohort } = buildResistanceQueryInputs(QC_SAMPLES, SAMPLE_META);

    const profilesToCheck: Array<{ label: string; settings: ResistanceFilterSettings }> = [
      ...BUILTIN_RESISTANCE_PROFILES.map((p) => ({ label: p.name, settings: p.settings })),
      {
        label: "Custom Equal-Weight + Discordant NoCall + Metric Cutoff",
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
      // Path 1: Resistance tab (`useResistanceBundle` -> `queryResistanceBundle` + category filter)
      const { bundle } = await queryResistanceBundle(run, settings, { universe, cohort });
      const catSet = new Set<string>(settings.categories);
      const tabCalls = bundle.calls.filter((c) => catSet.has(c.category));

      // Path 2: Export Studio (`resistanceSettingsToExportSettings` -> `exportSettingsToProjectOptions` -> `projectRunExport`)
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
    }

    // Verify all projections reused the single warm query worker.
    expect(workersSpawned).toBe(1);
  });

  it("verifies custom metric cutoff and discordanceAction actually change the exported calls", async () => {
    const run = makeFixtureRun();
    const { universe, cohort } = buildResistanceQueryInputs(QC_SAMPLES, SAMPLE_META);

    // Without metric cutoff, S1 crt:76 under sum_reads has 40/150 = 0.2667.
    const stdExport = await projectRunExport(run, null, {
      ...exportSettingsToProjectOptions(normalizeExportSettings(resistanceSettingsToExportSettings(DEFAULT_RESISTANCE_SETTINGS))),
      universe,
      cohort,
    });
    const stdRows = parseTsvObjects(stdExport.primaryTsv).rows;
    const stdCrt76 = stdRows.find((r) => r.sample === "S1" && r.gene === "crt" && r.aa_position === "76")!;
    expect(stdCrt76.mutant_wsaf).toBe("0.2667");
    const stdDhfr108 = stdRows.find((r) => r.sample === "S2" && r.gene === "dhfr" && r.aa_position === "108")!;
    expect(stdDhfr108.concordance).toBe("discordant");
    expect(stdDhfr108.status).toBe("MIXED");

    // With maxLog10Tail = -10 (drops S1 T_crt_R1 h2 with tail -4) and discordanceAction = no_call:
    const customSettings: ResistanceFilterSettings = {
      ...DEFAULT_RESISTANCE_SETTINGS,
      maxLog10Tail: -10,
      discordanceAction: "no_call",
    };
    const customExport = await projectRunExport(run, null, {
      ...exportSettingsToProjectOptions(normalizeExportSettings(resistanceSettingsToExportSettings(customSettings))),
      universe,
      cohort,
    });
    const customRows = parseTsvObjects(customExport.primaryTsv).rows;
    const customCrt76 = customRows.find((r) => r.sample === "S1" && r.gene === "crt" && r.aa_position === "76")!;
    // S1 T_crt_R1 now has only K:80, T_crt_R2 has K:30+T:20 -> discordant -> NO_CALL because discordanceAction=no_call!
    expect(customCrt76.concordance).toBe("discordant");
    expect(customCrt76.status).toBe("NO_CALL");
    expect(customCrt76.no_call_reason).toBe("discordant");
    expect(customCrt76.mutant_wsaf).toBe("NA");
    const customDhfr108 = customRows.find((r) => r.sample === "S2" && r.gene === "dhfr" && r.aa_position === "108")!;
    expect(customDhfr108.status).toBe("NO_CALL");
    expect(customDhfr108.no_call_reason).toBe("discordant");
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
    // Standard flags drop CTRL_3D7's chimera T:30 and S2's stutter T:15 + stray T:2
    expect(
      parsedRes.rows.some((r) => r.sample_name === "CTRL_3D7" && r.aa === "T")
    ).toBe(false);
    expect(
      parsedRes.rows.some((r) => r.sample_name === "S2" && r.gene === "crt" && r.aa === "T")
    ).toBe(false);
    // S1 crt:76 spans T_crt_R1 + T_crt_R2 -> multiple_loci = True, summed K = 110, T = 40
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
    // Chimera C/V/I/E/T on CTRL_3D7 is filtered out by Standard dropFlags
    expect(
      parsedMhap.rows.some((r) => r.sample_name === "CTRL_3D7" && r.mhap === "C/V/I/E/T")
    ).toBe(false);
    expect(
      parsedMhap.rows.some((r) => r.sample_name === "S1" && r.mhap === "C/V/I/E/T" && r.mhap_ref_alt === "ALT")
    ).toBe(true);

    // Unfiltered resmarker retains the chimera row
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

    // Categories filter removes csp (vaccine_antigen) and mdr2 (background)
    expect(rows.some((r) => r.gene === "csp" || r.gene === "mdr2")).toBe(false);
    // Stratified into Kisumu (S1 only; S3 is QC-fail), Mombasa (S2), and all (S1+S2)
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

    // Omit `sample` from requested columns to verify temporary-sample injection works too.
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

    // Also works on allele exports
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
    // Matrix respects brush scoping (only S1 brushed) & category scoping (no csp_ / mdr2_ columns)
    expect(parsedMat.rows.map((r) => r.sample)).toEqual(["S1"]);
    expect(parsedMat.headers.some((h) => h.startsWith("csp_") || h.startsWith("mdr2_"))).toBe(false);
    const s1Row = parsedMat.rows.find((r) => r.sample === "S1")!;
    expect(s1Row.qc_status).toBe("PASS");
    expect(s1Row.site).toBe("Kisumu");
    expect(s1Row.arm).toBe("AL");
    expect(s1Row.crt_K76).toBe("K76K/T");

    // Unbrushed all_clinical matrix prints PASS / WARN / FAIL accurately (never labelling WARN as FAIL)
    const allClin = buildResistanceExportCohort({
      samples: [
        ...QC_SAMPLES,
        { sample: "3D7_pos_auto", role: "pos", status: "pos-ok" } as SampleQcRow,
      ],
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
