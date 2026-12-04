/**
 * End-to-end contract tests for the `nf-core/plasmodiumdrugres` ZIP bundle export.
 *
 * Uses the real bundled MAD4HatTeR `R1.2` + `R2.1` panel (`buildEmbeddedPanel`) and the real
 * compiled WASM engine (`twain_wasm` via `annotate_rich_calls` + `handleQueryMessage` +
 * `projectRunExport`), then parses the emitted `.zip` archive bytes directly to verify every
 * contract across all 7 bundled files.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as wasm from "../../ts/wasm/twain_wasm.js";
import { RunOutputCache } from "../src/engine/queryCache";
import { handleQueryMessage, type QueryWorkerPayload } from "../src/engine/queryHandlers";
import { disposeQueryWorker } from "../src/engine/queryWorker";
import { projectRunExport } from "../src/engine/runner";
import {
  PLASMODIUMDRUGRES_FILES,
  buildPlasmodiumDrugResBundle,
  plasmodiumDrugResDisabledReason,
  resolvePlasmodiumDrugResOverride,
} from "../src/lib/export/plasmodiumdrugres";
import { buildExportStudioBundleOverride } from "../src/components/ExportModal";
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

// ---------------------------------------------------------------------------
// Minimal STORE ZIP reader (verifies local headers, central directory & EOCD)
// ---------------------------------------------------------------------------

function readZipArchive(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Locate EOCD signature 0x06054b50 at end of file (no zip comment).
  const eocdOff = bytes.byteLength - 22;
  expect(view.getUint32(eocdOff, true)).toBe(0x06054b50);
  const entryCount = view.getUint16(eocdOff + 10, true);
  const cdOffset = view.getUint32(eocdOff + 16, true);

  const dec = new TextDecoder();
  const files = new Map<string, Uint8Array>();
  let pos = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    expect(view.getUint32(pos, true)).toBe(0x02014b50); // central dir sig
    const method = view.getUint16(pos + 10, true);
    expect(method).toBe(0); // STORE
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    expect(compSize).toBe(uncompSize);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = dec.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    if (name.endsWith(".sh")) {
      expect(view.getUint16(pos + 4, true)).toBe(0x0314);
      expect(view.getUint32(pos + 38, true)).toBe((0o100755 << 16) >>> 0);
    }

    // Verify local file header at localOffset
    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
    const lNameLen = view.getUint16(localOffset + 26, true);
    const lExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    files.set(name, bytes.slice(dataStart, dataStart + uncompSize));

    pos += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

async function readZipTexts(blob: Blob): Promise<Map<string, string>> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const raw = readZipArchive(bytes);
  const dec = new TextDecoder();
  return new Map([...raw.entries()].map(([k, v]) => [k, dec.decode(v)]));
}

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

// ---------------------------------------------------------------------------
// Real WASM + fake worker harness over real bundled R1.2 + R2.1 panel data
// ---------------------------------------------------------------------------

const PANEL_R12_R21: MergedPanelPayload = buildEmbeddedPanel(
  ["R1.2", "R2.1"],
  "preset:r1.2+r2.1",
  "MADHatTeR R1.2 + R2.1"
);
const REFS_R12_R21 = parseFastaMap(PANEL_R12_R21.referenceFasta);

// Real targets in R1.2 & R2.1:
// - crt 72–76 on R1.2 (`Pf3D7_07_v3-0403499-0403683`, 1-bp pre-trimmed: insert 403499..403683, refLen 182)
// - crt 72–76 on R2.1 (`Pf3D7_07_v3-0403507-0403717`, 1-bp pre-trimmed: insert 403507..403717, refLen 208)
// - dhfr 51/59 on R1.2 (`Pf3D7_04_v3-0748128-0748326`, 1-bp pre-trimmed: insert 748128..748326, refLen 196)
// - k13 580 on R1.2 (`Pf3D7_13_v3-1725231-1725441`, 1-bp pre-trimmed: insert 1725231..1725441, refLen 208)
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
  // Intentionally missing `site` attribute to test `"Unassigned"` mapping
  CLIN_3: { sample: "CLIN_3", plate: "P1", well: "A3", role: "sample", attributes: { arm: "AL" } },
  // QC-fail clinical sample (excluded under Standard `passing_clinical`)
  CLIN_FAIL: { sample: "CLIN_FAIL", plate: "P1", well: "A4", role: "sample", attributes: { site: "Kisumu", arm: "AL" } },
  // Positive & negative controls (never included in clinical cohort)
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

class RealWasmQueryWorker {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  private cache = new RunOutputCache(async (_runId, opfsKey) => {
    const text = filesByOpfsKey.get(opfsKey);
    if (text === undefined) throw new Error(`Missing test OPFS file: ${opfsKey}`);
    return text;
  });
  private terminated = false;

  postMessage(msg: QueryWorkerPayload & { id?: number }): void {
    if (this.terminated || (msg as { type: string }).type === "cancel") return;
    const id = msg.id!;
    handleQueryMessage(msg, this.cache, wasm).then(
      (res) => {
        if (!this.terminated) this.onmessage?.({ data: { id, ok: true, ...res, wasmMemoryBytes: 1024 } } as MessageEvent);
      },
      (err: unknown) => {
        if (!this.terminated) {
          this.onmessage?.({
            data: { id, ok: false, error: err instanceof Error ? err.message : String(err) },
          } as MessageEvent);
        }
      }
    );
  }

  terminate(): void {
    this.terminated = true;
  }
}

beforeAll(async () => {
  const fs = (await import("node:fs" as string)) as { readFileSync(p: URL): Uint8Array };
  wasm.initSync({ module: fs.readFileSync(new URL("../../ts/wasm/twain_wasm_bg.wasm", import.meta.url)) });

  // Build real canonical `alleles.tsv` + `haplotypes.tsv` via WASM `annotate_rich_calls`
  // over real R1.2 + R2.1 sequences (including a 1-bp homopolymer insertion that collapses in
  // core mode, a crt K76T SNP, a chimera-flagged read, a low-read stray allele, and controls).
  const crtR12Ref = REFS_R12_R21.get(T_CRT_R12)!;
  const crtR21Ref = REFS_R12_R21.get(T_CRT_R21)!;
  const dhfrR12Ref = REFS_R12_R21.get(T_DHFR_R12)!;
  const k13R12Ref = REFS_R12_R21.get(T_K13_R12)!;

  // crt:76 is at genomic 403623..403626 (+). On R1.2 (rec_start 403500), offset = 123 (codon AAA -> ACA = K76T).
  expect(crtR12Ref.slice(123, 126)).toBe("AAA");
  const crtR12K76T = mutateSingleBase(crtR12Ref, 124, "C");
  // On R2.1 (rec_start 403508), offset = 115 (codon AAA -> ACA = K76T).
  expect(crtR21Ref.slice(115, 118)).toBe("AAA");
  const crtR21K76T = mutateSingleBase(crtR21Ref, 116, "C");
  // Create a 1-bp homopolymer extension on dhfr (contains `AAAAA` run) to confirm unmasked core_asv collapsing.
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
    // CLIN_1: clean crt WT+K76T on R1.2 & R2.1, plus a chimera row (dropped under Standard) and a 2-read stray row (dropped under Standard)
    row("CLIN_1", T_CRT_R12, crtR12Ref, 80, 0.78) +
    row("CLIN_1", T_CRT_R12, crtR12K76T, 20, 0.20, -4) +
    row("CLIN_1", T_CRT_R12, mutateSingleBase(crtR12Ref, 10, crtR12Ref[10] === "A" ? "G" : "A"), 15, 0.12, -50, "chimera") +
    row("CLIN_1", T_CRT_R12, mutateSingleBase(crtR12Ref, 20, crtR12Ref[20] === "A" ? "G" : "A"), 2, 0.015, -50, "") +
    row("CLIN_1", T_CRT_R21, crtR21Ref, 40, 0.67) +
    row("CLIN_1", T_CRT_R21, crtR21K76T, 20, 0.33) +
    // CLIN_2: dhfr ref + HP stutter (collapses to unmasked core_asv!) and k13 ref
    row("CLIN_2", T_DHFR_R12, dhfrR12Ref, 90, 0.90) +
    row("CLIN_2", T_DHFR_R12, dhfrHpStutter, 10, 0.10, -50, "stutter") +
    row("CLIN_2", T_K13_R12, k13R12Ref, 75, 1.0) +
    // CLIN_3 (missing `site` metadata): crt R1.2 K76T pure mutant
    row("CLIN_3", T_CRT_R12, crtR12K76T, 65, 1.0) +
    // CLIN_FAIL (QC fail clinical — excluded under Standard)
    row("CLIN_FAIL", T_CRT_R12, crtR12K76T, 90, 1.0) +
    // CTRL_3D7 (positive control — never in clinical cohort)
    row("CTRL_3D7", T_CRT_R12, crtR12Ref, 120, 1.0) +
    // NEG_1 (negative control — never in clinical cohort)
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
  vi.stubGlobal("Worker", RealWasmQueryWorker as unknown as typeof Worker);
});

afterEach(() => {
  disposeQueryWorker();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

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
    const zipTexts = await readZipTexts(res.blob);
    expect([...zipTexts.keys()]).toEqual([...PLASMODIUMDRUGRES_FILES]);

    // -----------------------------------------------------------------------
    // 1. panel_info.bed: exact 7 cols + exact symmetric 1-bp trim invariant
    // -----------------------------------------------------------------------
    const panelBed = parseTsv(zipTexts.get("panel_info.bed")!);
    expect(panelBed.headers).toEqual(["#chrom", "start", "end", "target_name", "length", "strand", "ref_seq"]);
    expect(panelBed.rows.length).toBe(PANEL_R12_R21.targetCount); // 47 (R1.2) + 31 (R2.1) = 78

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

    // Independent frame-accuracy check on 1-bp pre-trimmed R1.2 crt amplicon:
    // insert_start=403499, insert_end=403683 (len 184), ref_seq len=182 -> trim_left=1 -> [403500, 403682).
    const crtSpan = panelByTarget.get(T_CRT_R12)!;
    expect(crtSpan.start).toBe(403500);
    expect(crtSpan.end).toBe(403682);
    expect(crtSpan.length).toBe(182);
    // Genomic codon crt:76 is [403623, 403626) on + strand -> must slice to exact 3D7 Lysine codon "AAA"!
    expect(crtSpan.refSeq.slice(403623 - crtSpan.start, 403626 - crtSpan.start)).toBe("AAA");

    // Same check on R2.1 crt amplicon: insert [403507, 403717) -> [403508, 403716), crt:76 -> "AAA"
    const crtR21Span = panelByTarget.get(T_CRT_R21)!;
    expect(crtR21Span.start).toBe(403508);
    expect(crtR21Span.end).toBe(403716);
    expect(crtR21Span.refSeq.slice(403623 - crtR21Span.start, 403626 - crtR21Span.start)).toBe("AAA");

    // -----------------------------------------------------------------------
    // 2. loci_of_interest.bed: 9 cols, .1 PlasmoDB IDs, strictly inside panel_info.bed
    // -----------------------------------------------------------------------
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
      // Every covering panel_info.bed interval must extract the exact same in-frame non-stop codon!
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
    // Standard profile has categories=["drug_resistance"] -> excludes csp & mdr2, includes core DR genes
    expect(lociGenes.has("crt")).toBe(true);
    expect(lociGenes.has("k13")).toBe(true);
    expect(lociGenes.has("dhfr")).toBe(true);
    expect(lociGenes.has("dhps")).toBe(true);
    expect(lociGenes.has("mdr1")).toBe(true);
    expect(lociGenes.has("csp")).toBe(false);
    expect(lociGenes.has("mdr2")).toBe(false);

    // -----------------------------------------------------------------------
    // 3. loci_groups.tsv: standard multi-locus groups, strict referential integrity
    // -----------------------------------------------------------------------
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

    // -----------------------------------------------------------------------
    // 4. allele_table.tsv: unmasked core_asv, filtered by active policy & cohort
    // -----------------------------------------------------------------------
    const alleleTsv = parseTsv(zipTexts.get("allele_table.tsv")!);
    expect(alleleTsv.headers).toEqual(["specimen_name", "target_name", "seq", "reads"]);
    const alleleSpecimens = new Set<string>();
    for (const r of alleleTsv.rows) {
      expect(r).toHaveLength(4);
      const [specimen, target, seq, readsStr] = r;
      alleleSpecimens.add(specimen!);
      expect(panelByTarget.has(target!)).toBe(true);
      // Strictly unmasked DNA (never lowercase `n`-masked sequences)
      expect(seq).toMatch(/^[ACGT]+$/);
      expect(seq).not.toMatch(/n/);
      expect(Number(readsStr)).toBeGreaterThanOrEqual(DEFAULT_RESISTANCE_SETTINGS.minReads);
    }
    // Includes passing clinical samples only; excludes QC-fail and controls
    expect([...alleleSpecimens].sort()).toEqual(["CLIN_1", "CLIN_2", "CLIN_3"]);
    // CLIN_1 chimera (15 reads) and stray 2-read allele must be dropped under Standard;
    // CLIN_1 crt R1.2 should have exactly 2 rows (WT 80 + K76T 20)
    const clin1CrtR12 = alleleTsv.rows.filter((r) => r[0] === "CLIN_1" && r[1] === T_CRT_R12);
    expect(clin1CrtR12.map((r) => Number(r[3])).sort((a, b) => b - a)).toEqual([80, 20]);
    // CLIN_2 dhfr stutter-flagged HP allele dropped under Standard (`dropFlags` includes `stutter`)
    const clin2Dhfr = alleleTsv.rows.filter((r) => r[0] === "CLIN_2" && r[1] === T_DHFR_R12);
    expect(clin2Dhfr).toHaveLength(1);
    expect(Number(clin2Dhfr[0]![3])).toBe(90);

    // -----------------------------------------------------------------------
    // 5. population_assignment.tsv: 100% coverage of allele_table specimens + Unassigned
    // -----------------------------------------------------------------------
    const popTsv = parseTsv(zipTexts.get("population_assignment.tsv")!);
    expect(popTsv.headers).toEqual(["specimen_name", "population"]);
    const popMap = new Map(popTsv.rows.map((r) => [r[0]!, r[1]!]));
    expect([...popMap.keys()].sort()).toEqual([...alleleSpecimens].sort());
    expect(popMap.get("CLIN_1")).toBe("Kisumu");
    expect(popMap.get("CLIN_2")).toBe("Mombasa");
    expect(popMap.get("CLIN_3")).toBe("Unassigned");

    // -----------------------------------------------------------------------
    // 6. run_plasmodiumdrugres.sh: wired to all 5 files & active overlap strategy
    // -----------------------------------------------------------------------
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

    // -----------------------------------------------------------------------
    // 7. report.json: provenance, fingerprint, filter policy & counts
    // -----------------------------------------------------------------------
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
      maxLog10Tail: -10, // drops CLIN_1 crt R1.2 K76T (log10_tail = -4) while keeping WT (-60)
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

    // max_depth_target maps to --collapse_calls_by_summing false
    expect(zipTexts.get("run_plasmodiumdrugres.sh")!).toContain("--collapse_calls_by_summing false");

    // Unstratified population_assignment uses sanitized run name for all allele specimens (brushed subset)
    const popTsv = parseTsv(zipTexts.get("population_assignment.tsv")!);
    expect(popTsv.rows).toEqual([
      ["CLIN_1", "Kenya_Plate_01_2026"],
      ["CLIN_2", "Kenya_Plate_01_2026"],
    ]);

    // maxLog10Tail = -10 dropped CLIN_1 crt R1.2 K76T (tail -4), leaving only WT (80 reads)
    const alleleTsv = parseTsv(zipTexts.get("allele_table.tsv")!);
    const clin1CrtR12 = alleleTsv.rows.filter((r) => r[0] === "CLIN_1" && r[1] === T_CRT_R12);
    expect(clin1CrtR12).toHaveLength(1);
    expect(Number(clin1CrtR12[0]![3])).toBe(80);
    // CLIN_3 excluded by brush
    expect(alleleTsv.rows.some((r) => r[0] === "CLIN_3")).toBe(false);

    // All 3 categories active -> csp and mdr2 included in loci_of_interest.bed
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
    // CLIN_2 dhfr has 90 ref reads + 10 stutter-flagged HP-extended reads; with stutter kept and
    // collapse="core", both collapse onto the exact unmasked 196-bp reference core_asv (100 reads).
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
    // Panel containing ONLY the R1.2 crt amplicon (covers crt 72-76 + 93, no dhfr/dhps/mdr1)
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
    // allele_table.tsv also restricted to targets present in panel_info.bed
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

    // Only QC-fail clinical & controls -> 0 eligible clinical specimens under Standard (`passing_clinical`)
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

    // Linked to a different Resistance profile than the Resistance tab's active profile:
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
