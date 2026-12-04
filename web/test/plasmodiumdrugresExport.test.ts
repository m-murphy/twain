import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as wasm from "../../ts/wasm/twain_wasm.js";
import { buildExportStudioBundleOverride } from "../src/components/ExportModal";
import { disposeQueryWorker } from "../src/engine/queryWorker";
import { projectRunExport } from "../src/engine/runner";
import {
  PLASMODIUMDRUGRES_FILES,
  buildPlasmodiumDrugResBundle,
  plasmodiumDrugResDisabledReason,
  resolvePlasmodiumDrugResOverride,
} from "../src/lib/export/plasmodiumdrugres";
import { normalizeExportSettings } from "../src/lib/exportProfiles";
import {
  BUILTIN_RESISTANCE_PROFILES,
  DEFAULT_RESISTANCE_SETTINGS,
  fingerprintResistanceSettings,
  type ResistanceFilterSettings,
  type ResolvedResistance,
} from "../src/lib/resistanceProfiles";
import { buildEmbeddedPanel, type MergedPanelPayload } from "../src/panels/catalog";
import { DEFAULT_RUN_OPTIONS, type RunRecord, type SampleMeta, type SampleQcRow } from "../src/types";
import { readZipEntries, readZipTexts } from "./fixtures/exportRun";
import { createRealWasmWorkerClass, initTestWasm } from "./resistanceFixtures";

function parseTsv(text: string): { headers: string[]; rows: string[][] } {
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  const headers = lines[0]?.split("\t") ?? [];
  const rows = lines.slice(1).map((l) => l.split("\t"));
  return { headers, rows };
}

function parseFastaMap(fasta: string): Map<string, string> {
  const out = new Map<string, string>();
  let cur: string | null = null;
  let seq: string[] = [];
  for (const raw of fasta.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith(">")) {
      if (cur) out.set(cur, seq.join("").toUpperCase());
      cur = line.slice(1).split(/\s+/)[0] ?? null;
      seq = [];
    } else if (cur) {
      seq.push(line);
    }
  }
  if (cur) out.set(cur, seq.join("").toUpperCase());
  return out;
}

const PANEL_R12_R21: MergedPanelPayload = buildEmbeddedPanel(
  ["R1.2", "R2.1"],
  "preset:r1.2+r2.1",
  "MADHatTeR R1.2 + R2.1"
);
const REFS_R12_R21 = parseFastaMap(PANEL_R12_R21.referenceFasta);

// Real 1-bp pre-trimmed R1.2 / R2.1 amplicon targets: crt 72–76 (R1.2 & R2.1), dhfr 51/59, k13 580.
const T_CRT_R12 = "Pf3D7_07_v3-0403499-0403683";
const T_CRT_R21 = "Pf3D7_07_v3-0403507-0403717";
const T_DHFR_R12 = "Pf3D7_04_v3-0748128-0748326";
const T_K13_R12 = "Pf3D7_13_v3-1725231-1725441";

function mutateSingleBase(seq: string, idx: number, alt: string): string {
  return seq.slice(0, idx) + alt + seq.slice(idx + 1);
}

let filesByOpfsKey = new Map<string, string>();
let runRecord!: RunRecord;

const SAMPLE_META: Record<string, SampleMeta> = {
  CLIN_1: { sample: "CLIN_1", plate: "P1", well: "A1", role: "sample", attributes: { site: "Kisumu", arm: "AL" } },
  CLIN_2: { sample: "CLIN_2", plate: "P1", well: "A2", role: "sample", attributes: { site: "Mombasa", arm: "DP" } },
  CLIN_3: { sample: "CLIN_3", plate: "P1", well: "A3", role: "sample", attributes: { arm: "AL" } },
  CLIN_FAIL: { sample: "CLIN_FAIL", plate: "P1", well: "A4", role: "sample", attributes: { site: "Kisumu", arm: "AL" } },
  CTRL_3D7: { sample: "CTRL_3D7", plate: "P1", well: "H1", role: "pos", strain: "3D7" },
  NEG_1: { sample: "NEG_1", plate: "P1", well: "H2", role: "neg" },
};

const QC_SAMPLES: SampleQcRow[] = [
  { sample: "CLIN_1", role: "sample", status: "pass" } as SampleQcRow,
  { sample: "CLIN_2", role: "sample", status: "pass" } as SampleQcRow,
  { sample: "CLIN_3", role: "sample", status: "pass" } as SampleQcRow,
  { sample: "CLIN_FAIL", role: "sample", status: "fail" } as SampleQcRow,
  { sample: "CTRL_3D7", role: "pos", status: "pos-ok" } as SampleQcRow,
  { sample: "NEG_1", role: "neg", status: "neg-ok" } as SampleQcRow,
];

function resolvedOf(settings: ResistanceFilterSettings, name = "Standard"): ResolvedResistance {
  return {
    profile: { id: "builtin:res-standard", name, builtIn: true, settings },
    settings,
    scope: "default",
    modified: false,
    orphaned: false,
    fingerprint: fingerprintResistanceSettings(settings),
  };
}

beforeAll(async () => {
  await initTestWasm(wasm);

  const crtR12Ref = REFS_R12_R21.get(T_CRT_R12)!;
  const crtR21Ref = REFS_R12_R21.get(T_CRT_R21)!;
  const dhfrR12Ref = REFS_R12_R21.get(T_DHFR_R12)!;
  const k13R12Ref = REFS_R12_R21.get(T_K13_R12)!;

  // crt:76 is at genomic [403623, 403626) (+): offset 123 on R1.2 (rec_start 403500), 115 on R2.1 (rec_start 403508).
  expect(crtR12Ref.slice(123, 126)).toBe("AAA");
  const crtR12K76T = mutateSingleBase(crtR12Ref, 124, "C");
  expect(crtR21Ref.slice(115, 118)).toBe("AAA");
  const crtR21K76T = mutateSingleBase(crtR21Ref, 116, "C");
  const hpIdx = dhfrR12Ref.indexOf("AAAAA");
  expect(hpIdx).toBeGreaterThanOrEqual(0);
  const dhfrHpStutter = dhfrR12Ref.slice(0, hpIdx) + "A" + dhfrR12Ref.slice(hpIdx);

  const callsHeader =
    "sample\tlocus\tasv\treads\tshare\tlog10_tail\tlog10_odds\tflags\tchimera_score\tcrosstalk_p\tplate_match_frac\tdamage_delta\tsingle_read_ratio\tstutter_rate\n";
  const row = (
    sample: string,
    locus: string,
    hap: string,
    reads: number,
    share: number,
    log10Tail = -60,
    flags = ""
  ) => `${sample}\t${locus}\t${hap}\t${reads}\t${share.toFixed(4)}\t${log10Tail}\t10\t${flags}\t0\t0\t0\t0\t0\t0\n`;

  const callsTsv =
    callsHeader +
    row("CLIN_1", T_CRT_R12, crtR12Ref, 80, 0.78) +
    row("CLIN_1", T_CRT_R12, crtR12K76T, 20, 0.20, -4) +
    row("CLIN_1", T_CRT_R12, mutateSingleBase(crtR12Ref, 10, crtR12Ref[10] === "A" ? "G" : "A"), 15, 0.12, -50, "chimera") +
    row("CLIN_1", T_CRT_R12, mutateSingleBase(crtR12Ref, 20, crtR12Ref[20] === "A" ? "G" : "A"), 2, 0.015, -50, "") +
    row("CLIN_1", T_CRT_R21, crtR21Ref, 40, 0.67) +
    row("CLIN_1", T_CRT_R21, crtR21K76T, 20, 0.33) +
    row("CLIN_2", T_DHFR_R12, dhfrR12Ref, 90, 0.90) +
    row("CLIN_2", T_DHFR_R12, dhfrHpStutter, 10, 0.10, -50, "stutter") +
    row("CLIN_2", T_K13_R12, k13R12Ref, 75, 1.0) +
    row("CLIN_3", T_CRT_R12, crtR12K76T, 65, 1.0) +
    row("CLIN_FAIL", T_CRT_R12, crtR12K76T, 90, 1.0) +
    row("CTRL_3D7", T_CRT_R12, crtR12Ref, 120, 1.0) +
    row("NEG_1", T_CRT_R12, crtR12Ref, 50, 1.0);

  const out = wasm.annotate_rich_calls(
    callsTsv,
    PANEL_R12_R21.referenceFasta,
    PANEL_R12_R21.ampliconInfo,
    PANEL_R12_R21.markersTsv ?? null,
    PANEL_R12_R21.cdsTsv ?? null,
    "{}"
  );
  const annotated = {
    haplotypes_tsv: out.haplotypes_tsv,
    alleles_tsv: out.alleles_tsv,
    aa_calls_tsv: out.aa_calls_tsv,
  };
  out.free();

  filesByOpfsKey = new Map([
    ["alleles.tsv.gz", annotated.alleles_tsv],
    ["haplotypes.tsv.gz", annotated.haplotypes_tsv],
    ["aa_calls.tsv.gz", annotated.aa_calls_tsv],
  ]);

  runRecord = {
    id: "run-pdr-01",
    name: "Kenya Plate 01 (2026)",
    status: "completed",
    createdAt: Date.UTC(2026, 5, 1),
    updatedAt: Date.UTC(2026, 5, 1),
    panel: PANEL_R12_R21.selection,
    options: DEFAULT_RUN_OPTIONS,
    prior: null,
    sampleNames: Object.keys(SAMPLE_META),
    sampleMeta: SAMPLE_META,
    demuxSummaries: [],
    callSummaries: [],
    contamSummary: null,
    qc: { samples: QC_SAMPLES } as unknown as RunRecord["qc"],
    outputs: [
      { fileName: "alleles.tsv", opfsKey: "alleles.tsv.gz", rawBytes: annotated.alleles_tsv.length, compressedBytes: 500 },
      { fileName: "haplotypes.tsv", opfsKey: "haplotypes.tsv.gz", rawBytes: annotated.haplotypes_tsv.length, compressedBytes: 500 },
      { fileName: "aa_calls.tsv", opfsKey: "aa_calls.tsv.gz", rawBytes: annotated.aa_calls_tsv.length, compressedBytes: 500 },
    ],
    timingsMs: { demux: 10, calibrate: 10, call: 40, contam: 10, annotate: 30, total: 100 },
    hasEvidenceCache: false,
    evidenceBytes: 0,
    peakWasmMemoryBytes: 0,
    recallCount: 0,
  };
});

beforeEach(() => {
  disposeQueryWorker();
  vi.stubGlobal(
    "Worker",
    createRealWasmWorkerClass((_runId, opfsKey) => filesByOpfsKey.get(opfsKey), wasm) as unknown as typeof Worker
  );
});

afterEach(() => {
  disposeQueryWorker();
  vi.unstubAllGlobals();
});

describe("nf-core/plasmodiumdrugres ZIP bundle export", () => {
  it("emits all 7 verified files in a valid ZIP archive over real R1.2 + R2.1 panel data", async () => {
    const res = await buildPlasmodiumDrugResBundle({
      run: runRecord,
      panel: PANEL_R12_R21,
      resistance: resolvedOf(DEFAULT_RESISTANCE_SETTINGS, "Standard"),
      qcSamples: QC_SAMPLES,
      qcProfileName: "Standard QC",
      groupBy: "attributes.site",
      projectAlleles: (opts) => projectRunExport(runRecord, PANEL_R12_R21, opts),
      now: () => new Date("2026-06-01T12:00:00.000Z"),
      build: { appVersion: "0.4.0", engineVersion: "0.4.0", commit: "abcdef1" },
    });

    expect(res.filename).toBe("Kenya_Plate_01_2026_plasmodiumdrugres.zip");
    const zipEntries = readZipEntries(new Uint8Array(await res.blob.arrayBuffer()));
    expect(zipEntries.get("run_plasmodiumdrugres.sh")).toMatchObject({
      versionMadeBy: 0x0314,
      externalAttrs: (0o100755 << 16) >>> 0,
    });
    const dec = new TextDecoder();
    const zipTexts = new Map([...zipEntries.entries()].map(([k, v]) => [k, dec.decode(v.data)]));
    expect([...zipTexts.keys()]).toEqual([...PLASMODIUMDRUGRES_FILES]);

    // 1. panel_info.bed: exact 7 cols + symmetric 1-bp trim invariant
    const panelBed = parseTsv(zipTexts.get("panel_info.bed")!);
    expect(panelBed.headers).toEqual(["#chrom", "start", "end", "target_name", "length", "strand", "ref_seq"]);
    expect(panelBed.rows.length).toBe(PANEL_R12_R21.targetCount);

    const panelByTarget = new Map<string, { chrom: string; start: number; end: number; length: number; strand: string; refSeq: string }>();
    for (const r of panelBed.rows) {
      expect(r).toHaveLength(7);
      const [chrom, startStr, endStr, targetName, lengthStr, strand, refSeq] = r;
      const start = Number(startStr);
      const end = Number(endStr);
      const length = Number(lengthStr);
      expect(end - start).toBe(refSeq!.length);
      expect(length).toBe(refSeq!.length);
      expect(strand).toBe("+");
      expect(refSeq).toMatch(/^[ACGTN]+$/);
      panelByTarget.set(targetName!, { chrom: chrom!, start, end, length, strand: strand!, refSeq: refSeq! });
    }

    // Frame-accuracy check: 1-bp pre-trimmed inserts slice crt:76 [403623, 403626) to exact 3D7 Lysine codon "AAA".
    const crtSpan = panelByTarget.get(T_CRT_R12)!;
    expect(crtSpan.start).toBe(403500);
    expect(crtSpan.end).toBe(403682);
    expect(crtSpan.length).toBe(182);
    expect(crtSpan.refSeq.slice(403623 - crtSpan.start, 403626 - crtSpan.start)).toBe("AAA");

    const crtR21Span = panelByTarget.get(T_CRT_R21)!;
    expect(crtR21Span.start).toBe(403508);
    expect(crtR21Span.end).toBe(403716);
    expect(crtR21Span.refSeq.slice(403623 - crtR21Span.start, 403626 - crtR21Span.start)).toBe("AAA");

    // 2. loci_of_interest.bed: 9 cols, .1 PlasmoDB IDs, in-frame inside panel_info.bed
    const lociBed = parseTsv(zipTexts.get("loci_of_interest.bed")!);
    expect(lociBed.headers).toEqual([
      "#chrom",
      "start",
      "end",
      "name",
      "length",
      "strand",
      "gene",
      "aa_position",
      "gene_id",
    ]);
    expect(lociBed.rows.length).toBeGreaterThan(40);

    const revcomp = (dna: string) =>
      dna
        .split("")
        .reverse()
        .map((b) => ({ A: "T", T: "A", C: "G", G: "C" }[b] ?? b))
        .join("");
    const STOP_CODONS = new Set(["TAA", "TAG", "TGA"]);

    const panelIntervals = [...panelByTarget.values()];
    const lociKeys = new Set<string>();
    const lociGenes = new Set<string>();
    for (const r of lociBed.rows) {
      expect(r).toHaveLength(9);
      const [chrom, startStr, endStr, name, lengthStr, strand, gene, aaPosStr, geneId] = r;
      const start = Number(startStr);
      const end = Number(endStr);
      expect(end - start).toBe(3);
      expect(Number(lengthStr)).toBe(3);
      expect(strand === "+" || strand === "-").toBe(true);
      expect(geneId).toMatch(/^PF3D7_\d{7}\.1$/);
      expect(name).toBe(`${geneId}-AA${aaPosStr}`);
      const coveringSpans = panelIntervals.filter((sp) => sp.chrom === chrom && start >= sp.start && end <= sp.end);
      expect(coveringSpans.length).toBeGreaterThan(0);
      const codons = new Set(
        coveringSpans.map((sp) => {
          const raw = sp.refSeq.slice(start - sp.start, end - sp.start);
          return strand === "-" ? revcomp(raw) : raw;
        })
      );
      expect(codons.size).toBe(1);
      const [codon] = [...codons];
      expect(codon).toMatch(/^[ACGT]{3}$/);
      expect(STOP_CODONS.has(codon!)).toBe(false);
      lociKeys.add(`${geneId}:${aaPosStr}`);
      lociGenes.add(gene!);
    }
    expect(lociGenes.has("crt")).toBe(true);
    expect(lociGenes.has("k13")).toBe(true);
    expect(lociGenes.has("dhfr")).toBe(true);
    expect(lociGenes.has("dhps")).toBe(true);
    expect(lociGenes.has("mdr1")).toBe(true);
    expect(lociGenes.has("csp")).toBe(false);
    expect(lociGenes.has("mdr2")).toBe(false);

    // 3. loci_groups.tsv: referential integrity with loci_of_interest.bed
    const groupsTsv = parseTsv(zipTexts.get("loci_groups.tsv")!);
    expect(groupsTsv.headers).toEqual(["group_id", "gene_id", "aa_position"]);
    const groupIds = new Set<string>();
    for (const r of groupsTsv.rows) {
      expect(r).toHaveLength(3);
      const [groupId, geneId, aaPosStr] = r;
      groupIds.add(groupId!);
      expect(lociKeys.has(`${geneId}:${aaPosStr}`)).toBe(true);
    }
    expect([...groupIds].sort()).toEqual(["crt_72_76", "dhfr", "dhps", "mdr1", "pfdhfr_pfdhps"]);

    // 4. allele_table.tsv: unmasked core_asv, filtered by active policy & cohort
    const alleleTsv = parseTsv(zipTexts.get("allele_table.tsv")!);
    expect(alleleTsv.headers).toEqual(["specimen_name", "target_name", "seq", "reads"]);
    const alleleSpecimens = new Set<string>();
    for (const r of alleleTsv.rows) {
      expect(r).toHaveLength(4);
      const [specimen, target, seq, readsStr] = r;
      alleleSpecimens.add(specimen!);
      expect(panelByTarget.has(target!)).toBe(true);
      expect(seq).toMatch(/^[ACGT]+$/);
      expect(seq).not.toMatch(/n/);
      expect(Number(readsStr)).toBeGreaterThanOrEqual(DEFAULT_RESISTANCE_SETTINGS.minReads);
    }
    expect([...alleleSpecimens].sort()).toEqual(["CLIN_1", "CLIN_2", "CLIN_3"]);
    const clin1CrtR12 = alleleTsv.rows.filter((r) => r[0] === "CLIN_1" && r[1] === T_CRT_R12);
    expect(clin1CrtR12.map((r) => Number(r[3])).sort((a, b) => b - a)).toEqual([80, 20]);
    const clin2Dhfr = alleleTsv.rows.filter((r) => r[0] === "CLIN_2" && r[1] === T_DHFR_R12);
    expect(clin2Dhfr).toHaveLength(1);
    expect(Number(clin2Dhfr[0]![3])).toBe(90);

    // 5. population_assignment.tsv
    const popTsv = parseTsv(zipTexts.get("population_assignment.tsv")!);
    expect(popTsv.headers).toEqual(["specimen_name", "population"]);
    const popMap = new Map(popTsv.rows.map((r) => [r[0]!, r[1]!]));
    expect([...popMap.keys()].sort()).toEqual([...alleleSpecimens].sort());
    expect(popMap.get("CLIN_1")).toBe("Kisumu");
    expect(popMap.get("CLIN_2")).toBe("Mombasa");
    expect(popMap.get("CLIN_3")).toBe("Unassigned");

    // 6. run_plasmodiumdrugres.sh
    const sh = zipTexts.get("run_plasmodiumdrugres.sh")!;
    expect(sh.startsWith("#!/usr/bin/env bash\n")).toBe(true);
    expect(sh).toContain("nextflow run nf-core/plasmodiumdrugres");
    for (const inputFile of [
      "allele_table.tsv",
      "panel_info.bed",
      "loci_of_interest.bed",
      "loci_groups.tsv",
      "population_assignment.tsv",
    ]) {
      expect(sh).toContain(inputFile);
    }
    expect(sh).toContain("--collapse_calls_by_summing true");
    expect(sh).toContain("--slaf_method IDM");
    expect(sh).toContain("--mlaf_method MLBM");
    expect(sh).toContain("mhaps_freq");
    expect(sh).toContain("FEM");
    expect(sh).toContain("naive");

    // 7. report.json
    const report = JSON.parse(zipTexts.get("report.json")!) as Record<string, unknown>;
    expect(report.twain_version).toBe("0.4.0");
    expect(report.run_id).toBe("run-pdr-01");
    expect(report.run_name).toBe("Kenya Plate 01 (2026)");
    expect(report.stratify_by).toBe("attributes.site");
    expect(report.exported_at).toBe("2026-06-01T12:00:00.000Z");
    expect(report.specimen_count).toBe(3);
    expect(report.target_count).toBe(4);
    expect(report.panel_target_count).toBe(PANEL_R12_R21.targetCount);
    expect(report.loci_count).toBe(lociBed.rows.length);
    expect((report.resistance_profile as Record<string, unknown>).fingerprint).toBe(
      fingerprintResistanceSettings(DEFAULT_RESISTANCE_SETTINGS)
    );
    expect((report.filter_policy as Record<string, unknown>).min_reads).toBe(5);
  });

  it("handles unstratified runs, max_depth_target flag, metric cutoffs, brush scoping, and Raw categories", async () => {
    const customSettings: ResistanceFilterSettings = {
      ...DEFAULT_RESISTANCE_SETTINGS,
      overlapResolution: "max_depth_target",
      maxLog10Tail: -10,
      categories: ["drug_resistance", "vaccine_antigen", "background"],
    };
    const res = await buildPlasmodiumDrugResBundle({
      run: runRecord,
      panel: PANEL_R12_R21,
      resistance: resolvedOf(customSettings, "Strict Custom"),
      qcSamples: QC_SAMPLES,
      brushedSamples: new Set(["CLIN_1", "CLIN_2"]),
      groupBy: null,
      projectAlleles: (opts) => projectRunExport(runRecord, PANEL_R12_R21, opts),
    });

    const zipTexts = await readZipTexts(res.blob);
    expect(zipTexts.get("run_plasmodiumdrugres.sh")!).toContain("--collapse_calls_by_summing false");

    const popTsv = parseTsv(zipTexts.get("population_assignment.tsv")!);
    expect(popTsv.rows).toEqual([
      ["CLIN_1", "Kenya_Plate_01_2026"],
      ["CLIN_2", "Kenya_Plate_01_2026"],
    ]);

    const alleleTsv = parseTsv(zipTexts.get("allele_table.tsv")!);
    const clin1CrtR12 = alleleTsv.rows.filter((r) => r[0] === "CLIN_1" && r[1] === T_CRT_R12);
    expect(clin1CrtR12).toHaveLength(1);
    expect(Number(clin1CrtR12[0]![3])).toBe(80);
    expect(alleleTsv.rows.some((r) => r[0] === "CLIN_3")).toBe(false);

    const lociBed = parseTsv(zipTexts.get("loci_of_interest.bed")!);
    const genes = new Set(lociBed.rows.map((r) => r[6]));
    expect(genes.has("csp")).toBe(true);
    expect(genes.has("mdr2")).toBe(true);
  });

  it("collapses repeat indels onto unmasked core_asv when stutter is retained and documents equal_target_weight", async () => {
    const sensitive = BUILTIN_RESISTANCE_PROFILES.find((p) => p.id === "builtin:res-sensitive")!;
    const settings: ResistanceFilterSettings = {
      ...sensitive.settings,
      overlapResolution: "equal_target_weight",
    };
    const res = await buildPlasmodiumDrugResBundle({
      run: runRecord,
      panel: PANEL_R12_R21,
      resistance: resolvedOf(settings, "Sensitive (Minor Clone)"),
      qcSamples: QC_SAMPLES,
      projectAlleles: (opts) => projectRunExport(runRecord, PANEL_R12_R21, opts),
    });

    const zipTexts = await readZipTexts(res.blob);
    const alleleTsv = parseTsv(zipTexts.get("allele_table.tsv")!);
    const clin2Dhfr = alleleTsv.rows.filter((r) => r[0] === "CLIN_2" && r[1] === T_DHFR_R12);
    expect(clin2Dhfr).toHaveLength(1);
    expect(clin2Dhfr[0]![2]).toBe(REFS_R12_R21.get(T_DHFR_R12)!);
    expect(clin2Dhfr[0]![2]).not.toMatch(/n/);
    expect(Number(clin2Dhfr[0]![3])).toBe(100);

    const sh = zipTexts.get("run_plasmodiumdrugres.sh")!;
    expect(sh).toContain("--collapse_calls_by_summing true");
    expect(sh).toContain("equal_target_weight");
  });

  it("drops multi-locus groups lacking >=2 covered loci on a partial panel (zero dangling references)", async () => {
    const crtOnlyAmp = [
      "chrom\tinsert_start\tinsert_end\ttarget_name\tfwd_primer\trev_primer\tpool",
      `Pf3D7_07_v3\t403499\t403683\t${T_CRT_R12}\tAAA\tTTT\tR1.2`,
    ].join("\n") + "\n";
    const crtOnlyFasta = `>${T_CRT_R12}\n${REFS_R12_R21.get(T_CRT_R12)!}\n`;
    const partialPanel = {
      ampliconInfo: crtOnlyAmp,
      referenceFasta: crtOnlyFasta,
      markersTsv: PANEL_R12_R21.markersTsv,
    };

    const res = await buildPlasmodiumDrugResBundle({
      run: runRecord,
      panel: partialPanel,
      resistance: resolvedOf(BUILTIN_RESISTANCE_PROFILES[0]!.settings, "Standard"),
      qcSamples: QC_SAMPLES,
      projectAlleles: (opts) => projectRunExport(runRecord, PANEL_R12_R21, opts),
    });

    const zipTexts = await readZipTexts(res.blob);
    const lociBed = parseTsv(zipTexts.get("loci_of_interest.bed")!);
    const lociKeys = new Set(lociBed.rows.map((r) => `${r[8]}:${r[7]}`));
    const groupsTsv = parseTsv(zipTexts.get("loci_groups.tsv")!);

    const groupIds = new Set(groupsTsv.rows.map((r) => r[0]));
    expect([...groupIds]).toEqual(["crt_72_76"]);
    for (const r of groupsTsv.rows) {
      expect(lociKeys.has(`${r[1]}:${r[2]}`)).toBe(true);
    }
    const alleleTsv = parseTsv(zipTexts.get("allele_table.tsv")!);
    expect(alleleTsv.rows.every((r) => r[1] === T_CRT_R12)).toBe(true);
  });

  it("reports informative disabled reasons and rejects zero eligible clinical specimens", async () => {
    expect(plasmodiumDrugResDisabledReason({ hasRichOutputs: false, eligibleClinicalCount: 5 })).toMatch(
      /canonical allele tables|re-annotate/i
    );
    expect(plasmodiumDrugResDisabledReason({ hasRichOutputs: true, eligibleClinicalCount: 0 })).toMatch(
      /eligible clinical/i
    );
    expect(plasmodiumDrugResDisabledReason({ hasRichOutputs: true, eligibleClinicalCount: 3 })).toBeNull();

    const noEligibleQc: SampleQcRow[] = [
      { sample: "CLIN_FAIL", role: "sample", status: "fail" } as SampleQcRow,
      { sample: "CTRL_3D7", role: "pos", status: "pos-ok" } as SampleQcRow,
    ];
    await expect(
      buildPlasmodiumDrugResBundle({
        run: runRecord,
        panel: PANEL_R12_R21,
        resistance: resolvedOf(DEFAULT_RESISTANCE_SETTINGS),
        qcSamples: noEligibleQc,
        projectAlleles: (opts) => projectRunExport(runRecord, PANEL_R12_R21, opts),
      })
    ).rejects.toThrow(/eligible clinical/i);
  });

  it("records Export Studio's unlinked or linked profile metadata in report.json and run_plasmodiumdrugres.sh", async () => {
    const tabResistance = resolvedOf(DEFAULT_RESISTANCE_SETTINGS, "Standard");
    const customExportSettings = normalizeExportSettings({
      dataset: "resistance",
      collapse: "core",
      minReads: 12,
      minSharePct: 3,
      minLocusReads: 40,
      resistanceLink: null,
    });
    const unlinkedOverride = buildExportStudioBundleOverride({
      effectiveSettings: customExportSettings,
      selectedProfile: { id: "export:custom-strict", name: "Kenya Reporting Export" },
      effectiveProfileName: "Kenya Reporting Export",
      settingsChanged: false,
      isLinked: false,
      isLinkedOrphaned: false,
      linkedProfile: null,
      linkedDisplayName: "",
      seed: null,
      seedModifiedActive: false,
    });
    const effectiveUnlinked = resolvePlasmodiumDrugResOverride(tabResistance, unlinkedOverride);

    const res = await buildPlasmodiumDrugResBundle({
      run: runRecord,
      panel: PANEL_R12_R21,
      resistance: effectiveUnlinked,
      qcSamples: QC_SAMPLES,
      projectAlleles: (opts) => projectRunExport(runRecord, PANEL_R12_R21, opts),
    });
    const zipTexts = await readZipTexts(res.blob);
    const report = JSON.parse(zipTexts.get("report.json")!) as {
      resistance_profile: { id: string; name: string; modified: boolean };
    };
    expect(report.resistance_profile.id).toBe("export:custom-strict");
    expect(report.resistance_profile.name).toBe("Kenya Reporting Export");
    expect(report.resistance_profile.name).not.toBe("Standard");
    expect(zipTexts.get("run_plasmodiumdrugres.sh")).toContain("Kenya Reporting Export");
    expect(zipTexts.get("run_plasmodiumdrugres.sh")).not.toContain("Standard");

    const strictRes = BUILTIN_RESISTANCE_PROFILES[1]!;
    const linkedSettings = normalizeExportSettings({
      dataset: "resistance",
      collapse: "core",
      resistanceLink: { profileId: strictRes.id, profileName: strictRes.name },
    });
    const linkedOverride = buildExportStudioBundleOverride({
      effectiveSettings: linkedSettings,
      selectedProfile: { id: "builtin:resistance-summary", name: "Resistance Summary" },
      effectiveProfileName: strictRes.name,
      settingsChanged: false,
      isLinked: true,
      isLinkedOrphaned: false,
      linkedProfile: strictRes,
      linkedDisplayName: strictRes.name,
      seed: null,
      seedModifiedActive: false,
    });
    const effectiveLinked = resolvePlasmodiumDrugResOverride(tabResistance, linkedOverride);
    expect(effectiveLinked.profile.id).toBe(strictRes.id);
    expect(effectiveLinked.profile.name).toBe("Strict (Clinical)");
  });
});
