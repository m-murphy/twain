/**
 * Ready-to-run `nf-core/plasmodiumdrugres` ZIP bundle generator.
 *
 * Packages 7 verified, referentially consistent files into `<run>_plasmodiumdrugres.zip` using
 * Twain's zero-dependency STORE ZIP builder (`buildZipBlob`), requiring zero manual reformatting
 * before launching `nf-core/plasmodiumdrugres` (`PGEcore` / `DCIFER` COI-aware modeling):
 *
 * 1. `allele_table.tsv`          — unmasked `core_asv` alleles projected under active Resistance policy & cohort
 * 2. `panel_info.bed`            — frame-exact 7-col BED accounting for 1-bp pre-trimmed MAD4HatTeR references
 * 3. `loci_of_interest.bed`      — 9-col BED with `.1` PlasmoDB transcript IDs covered by `panel_info.bed`
 * 4. `loci_groups.tsv`           — standard multi-locus groups strictly filtered against `loci_of_interest.bed`
 * 5. `population_assignment.tsv` — 1:1 specimen-to-population map covering 100% of `allele_table.tsv`
 * 6. `run_plasmodiumdrugres.sh`  — ready-to-run Nextflow command wired to all 5 files & overlap strategy
 * 7. `report.json`               — provenance manifest (Twain version, profile, fingerprint, policy, counts)
 */
import type { ExportReportJson, ProjectRunOptions, ProjectRunResult } from "../../engine/runner";
import type { MergedPanelPayload } from "../../panels/catalog";
import { EMBEDDED_MARKERS_TSV } from "../../panels/embeddedData";
import { getMarkerMeta } from "../../panels/resistanceCatalog";
import type { RunRecord } from "../../types";
import { resolveCohort, type CohortSampleInput } from "../resistance/aggregate";
import {
  fingerprintResistanceSettings,
  normalizeResistanceSettings,
  resistanceSettingsToFilterPolicyJson,
  type ResistanceFilterSettings,
  type ResolvedResistance,
} from "../resistanceProfiles";
import { stratumValue } from "../sampleAttributes";
import { BUILD_INFO, type BuildInfo } from "../version";
import { buildZipBlob } from "../zip";

export const PLASMODIUMDRUGRES_FILES = [
  "allele_table.tsv",
  "panel_info.bed",
  "loci_of_interest.bed",
  "loci_groups.tsv",
  "population_assignment.tsv",
  "run_plasmodiumdrugres.sh",
  "report.json",
] as const;

export type PlasmodiumDrugResFileName = (typeof PLASMODIUMDRUGRES_FILES)[number];

export interface PlasmodiumDrugResBundleInput {
  run: Pick<RunRecord, "id" | "name" | "panel" | "sampleMeta">;
  panel: Pick<MergedPanelPayload, "ampliconInfo" | "referenceFasta" | "markersTsv">;
  /** Resolved Resistance calling profile & settings. */
  resistance: ResolvedResistance;
  /** QC-evaluated sample rows under the active QC profile. */
  qcSamples: readonly CohortSampleInput[];
  /** Active QC profile display name (recorded in `report.json`). */
  qcProfileName?: string;
  /** Active sample brush (empty / null = full QC-scoped clinical cohort). */
  brushedSamples?: ReadonlySet<string> | null;
  /** Active `Group by` metadata field (`plate`, `project`, or `attributes.<key>`), or `null`. */
  groupBy?: string | null;
  /** Warm query-worker allele projection callback (routes through `QueryWorkerClient`). */
  projectAlleles: (opts: ProjectRunOptions) => Promise<ProjectRunResult>;
  /** Optional clock override for deterministic `exported_at`. */
  now?: () => Date;
  /** Optional build metadata override for deterministic provenance. */
  build?: Pick<BuildInfo, "appVersion" | "engineVersion" | "commit">;
}

export interface PlasmodiumDrugResReport {
  schema_version: 1;
  bundle_format: "nf-core/plasmodiumdrugres";
  twain_version: string;
  twain_engine_version: string;
  twain_commit: string;
  run_id: string;
  run_name: string;
  panel: {
    id: string;
    label: string;
    pools: string[];
    target_count: number;
    is_custom: boolean;
  };
  resistance_profile: {
    id: string;
    name: string;
    scope: "default" | "run";
    modified: boolean;
    orphaned: boolean;
    fingerprint: string;
  };
  filter_policy: Record<string, unknown>;
  resistance_settings: ResistanceFilterSettings;
  export_report: ExportReportJson | null;
  cohort: {
    scope: ResistanceFilterSettings["cohortScope"];
    qc_profile_name: string | null;
    clinical_total: number;
    scoped_count: number;
    eligible_count: number;
    brushed_count: number;
  };
  allele_row_count: number;
  specimen_count: number;
  target_count: number;
  panel_target_count: number;
  loci_count: number;
  group_count: number;
  group_row_count: number;
  stratify_by: string | null;
  files: readonly PlasmodiumDrugResFileName[];
  exported_at: string;
}

export interface PlasmodiumDrugResBundleResult {
  filename: string;
  blob: Blob;
  files: Record<PlasmodiumDrugResFileName, string>;
  report: PlasmodiumDrugResReport;
  counts: {
    alleleRows: number;
    specimens: number;
    targets: number;
    panelTargets: number;
    loci: number;
    groups: number;
    groupRows: number;
  };
}

/**
 * Profile provenance + calling settings passed when the ZIP bundle is triggered from Export Studio
 * (so `report.json` and `run_plasmodiumdrugres.sh` record Export Studio's effective profile rather
 * than the Resistance tab's profile when unlinked or different).
 */
export interface PlasmodiumDrugResExportOverride {
  settings: ResistanceFilterSettings;
  profileId: string;
  profileName: string;
  modified: boolean;
  orphaned?: boolean;
  scope?: "default" | "run";
}

export function resolvePlasmodiumDrugResOverride(
  base: ResolvedResistance,
  override?: PlasmodiumDrugResExportOverride | null
): ResolvedResistance {
  if (!override) return base;
  const settings = normalizeResistanceSettings(override.settings);
  return {
    profile: {
      id: override.profileId,
      name: override.profileName,
      builtIn: false,
      settings,
    },
    settings,
    scope: override.scope ?? "default",
    modified: override.modified,
    orphaned: override.orphaned ?? false,
    fingerprint: fingerprintResistanceSettings(settings),
  };
}

interface PanelBedRow {
  chrom: string;
  start: number;
  end: number;
  targetName: string;
  length: number;
  strand: "+";
  refSeq: string;
}

interface LocusBedRow {
  chrom: string;
  start: number;
  end: number;
  name: string;
  length: number;
  strand: "+" | "-";
  gene: string;
  aaPosition: number;
  geneId: string;
}

interface LociGroupRow {
  groupId: string;
  geneId: string;
  aaPosition: number;
}

/** Standard `nf-core/plasmodiumdrugres` multi-locus groups (strictly filtered to covered loci). */
const STANDARD_LOCI_GROUPS: ReadonlyArray<{
  groupId: string;
  loci: ReadonlyArray<{ geneId: string; aaPosition: number }>;
}> = [
  {
    groupId: "crt_72_76",
    loci: [72, 73, 74, 75, 76].map((aaPosition) => ({ geneId: "PF3D7_0709000.1", aaPosition })),
  },
  {
    groupId: "mdr1",
    loci: [86, 184, 1246].map((aaPosition) => ({ geneId: "PF3D7_0523000.1", aaPosition })),
  },
  {
    groupId: "dhfr",
    loci: [51, 59, 108, 164].map((aaPosition) => ({ geneId: "PF3D7_0417200.1", aaPosition })),
  },
  {
    groupId: "dhps",
    loci: [431, 436, 437, 540, 581, 613].map((aaPosition) => ({ geneId: "PF3D7_0810800.1", aaPosition })),
  },
  {
    groupId: "pfdhfr_pfdhps",
    loci: [
      ...[51, 59, 108, 164].map((aaPosition) => ({ geneId: "PF3D7_0417200.1", aaPosition })),
      ...[437, 540, 581].map((aaPosition) => ({ geneId: "PF3D7_0810800.1", aaPosition })),
    ],
  },
];

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function roundShare(x: number): number {
  return Math.round(x * 1e12) / 1e12;
}

function sanitizeSlug(raw: string): string {
  return raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function sanitizeTsvCell(raw: string): string {
  return raw.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
}

export function buildPlasmodiumDrugResFilename(runName: string): string {
  const stem = sanitizeSlug(runName) || "twain_run";
  return `${stem}_plasmodiumdrugres.zip`;
}

/**
 * Returns an informative disabled reason when the `nf-core/plasmodiumdrugres` ZIP bundle cannot be
 * generated for the current run / cohort, or `null` when enabled.
 */
export function plasmodiumDrugResDisabledReason(params: {
  hasRichOutputs: boolean;
  eligibleClinicalCount: number;
  hasProjection?: boolean;
}): string | null {
  if (params.hasProjection === false) {
    return "Projection engine is unavailable.";
  }
  if (!params.hasRichOutputs) {
    return "Requires canonical allele tables (alleles.tsv / haplotypes.tsv) — run Re-annotate first.";
  }
  if (params.eligibleClinicalCount <= 0) {
    return "No eligible clinical specimens under the active cohort scope and brush.";
  }
  return null;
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

/**
 * Builds `panel_info.bed` rows using the exact symmetric end-trim rule from Rust
 * `resolve_target_spans` (`src/annotate/aa.rs`):
 * `start = insert_start + (insert_len - ref_len) / 2`, `end = start + ref_len`.
 * Guarantees `end - start === ref_seq.length` and `length === ref_seq.length` on 1-bp pre-trimmed
 * MAD4HatTeR reference FASTAs so `PGEcore` never shifts codons by 1 bp.
 */
function buildPanelInfoRows(ampliconInfoTsv: string, referenceFasta: string): PanelBedRow[] {
  const refs = parseFastaMap(referenceFasta);
  const lines = ampliconInfoTsv.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];

  const hdr = lines[0]!.split("\t").map((c) => c.trim());
  const cTarget = hdr.indexOf("target_name");
  const cChrom = hdr.indexOf("chrom");
  const cStart = hdr.indexOf("insert_start");
  const cEnd = hdr.indexOf("insert_end");
  if (cTarget < 0 || cChrom < 0 || cStart < 0 || cEnd < 0) return [];

  const seen = new Set<string>();
  const rows: PanelBedRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i]!.split("\t");
    const targetName = (cols[cTarget] ?? "").trim();
    const chrom = (cols[cChrom] ?? "").trim();
    if (!targetName || !chrom || seen.has(targetName)) continue;

    const refSeq = refs.get(targetName);
    if (!refSeq) continue;

    const insertStart = Number((cols[cStart] ?? "").trim());
    const insertEnd = Number((cols[cEnd] ?? "").trim());
    if (!Number.isInteger(insertStart) || !Number.isInteger(insertEnd) || insertEnd <= insertStart) {
      continue;
    }

    const insertLen = insertEnd - insertStart;
    const refLen = refSeq.length;
    const overhang = insertLen - refLen;
    // Match Rust `resolve_target_spans`: symmetric even trim of 0, 2, or 4 bp only.
    if (overhang < 0 || overhang > 4 || overhang % 2 !== 0) continue;

    const trimLeft = overhang / 2;
    const start = insertStart + trimLeft;
    const end = start + refLen;
    seen.add(targetName);
    rows.push({
      chrom,
      start,
      end,
      targetName,
      length: refLen,
      strand: "+",
      refSeq,
    });
  }

  rows.sort(
    (a, b) =>
      cmpStr(a.chrom, b.chrom) ||
      a.start - b.start ||
      a.end - b.end ||
      cmpStr(a.targetName, b.targetName)
  );
  return rows;
}

function formatPanelInfoBed(rows: readonly PanelBedRow[]): string {
  const header = "#chrom\tstart\tend\ttarget_name\tlength\tstrand\tref_seq";
  const body = rows.map(
    (r) => `${r.chrom}\t${r.start}\t${r.end}\t${r.targetName}\t${r.length}\t${r.strand}\t${r.refSeq}`
  );
  return [header, ...body].join("\n") + "\n";
}

function resolvePlasmoDbId(gene: string, aaPosition: number, rawGeneId: string): string {
  const meta = getMarkerMeta(gene, aaPosition);
  if (meta?.plasmodb_id) return meta.plasmodb_id;
  if (/^\d{7}$/.test(rawGeneId)) return `PF3D7_${rawGeneId}.1`;
  if (/^PF3D7_\d{7}$/.test(rawGeneId)) return `${rawGeneId}.1`;
  return rawGeneId;
}

function buildLociOfInterestRows(
  markersTsv: string,
  panelRows: readonly PanelBedRow[],
  categories: readonly ResistanceFilterSettings["categories"][number][]
): LocusBedRow[] {
  const lines = markersTsv.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];

  const hdr = lines[0]!.split("\t").map((c) => c.trim());
  const cGid = hdr.indexOf("gene_id");
  const cGene = hdr.indexOf("gene");
  const cPos = hdr.indexOf("aa_position");
  const cChrom = hdr.indexOf("chrom");
  const cStart = hdr.indexOf("start");
  const cStop = hdr.indexOf("stop");
  const cStrand = hdr.indexOf("strand");
  if (cGene < 0 || cPos < 0 || cChrom < 0 || cStart < 0 || cStop < 0 || cStrand < 0) return [];

  const intervalsByChrom = new Map<string, Array<{ start: number; end: number }>>();
  for (const sp of panelRows) {
    const arr = intervalsByChrom.get(sp.chrom) ?? [];
    arr.push({ start: sp.start, end: sp.end });
    intervalsByChrom.set(sp.chrom, arr);
  }

  const allowedCats = new Set<string>(categories);
  const seen = new Set<string>();
  const rows: LocusBedRow[] = [];

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i]!.split("\t");
    const gene = (cols[cGene] ?? "").trim();
    const rawGeneId = cGid >= 0 ? (cols[cGid] ?? "").trim() : gene;
    const aaPosition = Number((cols[cPos] ?? "").trim());
    const chrom = (cols[cChrom] ?? "").trim();
    const start = Number((cols[cStart] ?? "").trim());
    const end = Number((cols[cStop] ?? "").trim());
    const strandRaw = (cols[cStrand] ?? "").trim();
    if (
      !gene ||
      !chrom ||
      !Number.isInteger(aaPosition) ||
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      end - start !== 3 ||
      (strandRaw !== "+" && strandRaw !== "-")
    ) {
      continue;
    }

    const meta = getMarkerMeta(gene, aaPosition);
    if (meta && !allowedCats.has(meta.category)) continue;

    const spans = intervalsByChrom.get(chrom);
    if (!spans || !spans.some((sp) => start >= sp.start && end <= sp.end)) continue;

    const geneId = resolvePlasmoDbId(gene, aaPosition, rawGeneId);
    const dedupeKey = `${geneId}:${aaPosition}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    rows.push({
      chrom,
      start,
      end,
      name: `${geneId}-AA${aaPosition}`,
      length: end - start,
      strand: strandRaw,
      gene,
      aaPosition,
      geneId,
    });
  }

  rows.sort(
    (a, b) =>
      cmpStr(a.chrom, b.chrom) ||
      a.start - b.start ||
      a.end - b.end ||
      cmpStr(a.gene, b.gene) ||
      a.aaPosition - b.aaPosition
  );
  return rows;
}

function formatLociOfInterestBed(rows: readonly LocusBedRow[]): string {
  const header = "#chrom\tstart\tend\tname\tlength\tstrand\tgene\taa_position\tgene_id";
  const body = rows.map(
    (r) =>
      `${r.chrom}\t${r.start}\t${r.end}\t${r.name}\t${r.length}\t${r.strand}\t${r.gene}\t${r.aaPosition}\t${r.geneId}`
  );
  return [header, ...body].join("\n") + "\n";
}

function buildLociGroupRows(lociRows: readonly LocusBedRow[]): { rows: LociGroupRow[]; groupCount: number } {
  const covered = new Set(lociRows.map((r) => `${r.geneId}:${r.aaPosition}`));
  const rows: LociGroupRow[] = [];
  let groupCount = 0;

  for (const def of STANDARD_LOCI_GROUPS) {
    const kept = def.loci.filter((l) => covered.has(`${l.geneId}:${l.aaPosition}`));
    // Multi-locus groups require >= 2 covered loci.
    if (kept.length < 2) continue;
    groupCount += 1;
    for (const l of kept) {
      rows.push({ groupId: def.groupId, geneId: l.geneId, aaPosition: l.aaPosition });
    }
  }
  return { rows, groupCount };
}

function formatLociGroupsTsv(rows: readonly LociGroupRow[]): string {
  const header = "group_id\tgene_id\taa_position";
  const body = rows.map((r) => `${r.groupId}\t${r.geneId}\t${r.aaPosition}`);
  return [header, ...body].join("\n") + "\n";
}

function buildAlleleProjectOptions(settings: ResistanceFilterSettings): ProjectRunOptions {
  const s = normalizeResistanceSettings(settings);
  return {
    dataset: "alleles",
    collapse: "core",
    allowedAlnStatus: s.keepJunction ? ["ok", "junction"] : ["ok"],
    dropFlags: [...s.dropFlags],
    // `stutter` is explicitly in `dropFlags` when dropped; avoid hidden drops when user kept stutter.
    dropUncollapsedStutter: false,
    minReads: s.minReads,
    minShare: roundShare(s.minSharePct / 100),
    minLocusReads: s.minLocusReads,
    minAlnIdentity: s.minAlnIdentityPct != null ? roundShare(s.minAlnIdentityPct / 100) : null,
    minAlnScore: s.minAlnScore,
    maxLog10Tail: s.maxLog10Tail,
    maxChimeraScore: s.maxChimeraScore,
    maxCrosstalkP: s.maxCrosstalkP,
    maxPlateMatchFrac: s.maxPlateMatchPct != null ? roundShare(s.maxPlateMatchPct / 100) : null,
    maxDamageDelta: s.maxDamageDelta,
    maxSingleReadRatio: s.maxSingleReadRatio,
    maxStutterRate: s.maxStutterRate,
    columns: [
      { source: "sample", header: "specimen_name" },
      { source: "locus", header: "target_name" },
      { source: "core_asv", header: "seq" },
      { source: "reads", header: "reads" },
    ],
  };
}

function filterAlleleTableTsv(
  rawTsv: string,
  cohortSamples: ReadonlySet<string>,
  panelTargetNames: ReadonlySet<string>
): {
  tsv: string;
  rowCount: number;
  specimens: string[];
  targets: string[];
} {
  const lines = rawTsv.split(/\r?\n/).filter((l) => l.length > 0);
  const header = "specimen_name\ttarget_name\tseq\treads";
  if (lines.length < 2) {
    return { tsv: header + "\n", rowCount: 0, specimens: [], targets: [] };
  }

  const cols = lines[0]!.split("\t");
  const cSpec = cols.indexOf("specimen_name");
  const cTarget = cols.indexOf("target_name");
  const cSeq = cols.indexOf("seq");
  const cReads = cols.indexOf("reads");
  if (cSpec < 0 || cTarget < 0 || cSeq < 0 || cReads < 0) {
    throw new Error("Projected allele table is missing required columns (specimen_name, target_name, seq, reads).");
  }

  const outLines: string[] = [header];
  const specimenSet = new Set<string>();
  const targetSet = new Set<string>();

  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i]!.split("\t");
    const specimen = (cells[cSpec] ?? "").trim();
    const target = (cells[cTarget] ?? "").trim();
    const seq = (cells[cSeq] ?? "").trim();
    const reads = (cells[cReads] ?? "").trim();
    if (!specimen || !target || !seq || !reads) continue;
    if (!cohortSamples.has(specimen)) continue;
    if (panelTargetNames.size > 0 && !panelTargetNames.has(target)) continue;

    specimenSet.add(specimen);
    targetSet.add(target);
    outLines.push(`${specimen}\t${target}\t${seq}\t${reads}`);
  }

  return {
    tsv: outLines.join("\n") + "\n",
    rowCount: outLines.length - 1,
    specimens: [...specimenSet].sort(cmpStr),
    targets: [...targetSet].sort(cmpStr),
  };
}

function buildPopulationAssignmentTsv(
  specimens: readonly string[],
  sampleMeta: RunRecord["sampleMeta"],
  groupBy: string | null,
  runName: string
): string {
  const header = "specimen_name\tpopulation";
  const defaultPop = sanitizeSlug(runName) || "pop1";
  const body = specimens.map((specimen) => {
    let pop: string;
    if (groupBy) {
      const raw = stratumValue(sampleMeta[specimen], groupBy);
      pop = raw ? sanitizeTsvCell(raw) || "Unassigned" : "Unassigned";
    } else {
      pop = defaultPop;
    }
    return `${specimen}\t${pop}`;
  });
  return [header, ...body].join("\n") + "\n";
}

function buildRunScript(params: {
  runName: string;
  profileName: string;
  fingerprint: string;
  overlapResolution: ResistanceFilterSettings["overlapResolution"];
  groupBy: string | null;
  exportedAt: string;
}): string {
  const collapseBySumming = params.overlapResolution === "max_depth_target" ? "false" : "true";
  const overlapNote =
    params.overlapResolution === "equal_target_weight"
      ? "# Note: Twain overlap_strategy='equal_target_weight' mapped to --collapse_calls_by_summing true (closest supported mode)."
      : `# Matched to Twain overlap_strategy='${params.overlapResolution}'.`;
  const stratNote = params.groupBy ? `stratified by '${params.groupBy}'` : "unstratified (single population)";

  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "",
    "# Ready-to-run nf-core/plasmodiumdrugres launcher generated by Twain",
    `# Run: ${sanitizeTsvCell(params.runName)}`,
    `# Resistance profile: ${sanitizeTsvCell(params.profileName)} (#${params.fingerprint})`,
    `# Population assignment: ${stratNote}`,
    `# Exported at: ${params.exportedAt}`,
    overlapNote,
    "",
    'BUNDLE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
    'OUTDIR="${1:-${BUNDLE_DIR}/results}"',
    "",
    "# Default COI-aware allele frequency estimation uses --slaf_method IDM --mlaf_method MLBM.",
    "# Alternative --slaf_method options: mhaps_freq, FEM, naive",
    "# Alternative --mlaf_method options: naive, mhaps_freq",
    "# Switch -profile docker to singularity, apptainer, or conda as needed for your HPC.",
    "nextflow run nf-core/plasmodiumdrugres \\",
    "  -profile docker \\",
    '  --allele_table "${BUNDLE_DIR}/allele_table.tsv" \\',
    '  --panel_info "${BUNDLE_DIR}/panel_info.bed" \\',
    '  --loci_of_interest "${BUNDLE_DIR}/loci_of_interest.bed" \\',
    '  --loci_groups "${BUNDLE_DIR}/loci_groups.tsv" \\',
    '  --population_assignment "${BUNDLE_DIR}/population_assignment.tsv" \\',
    `  --collapse_calls_by_summing ${collapseBySumming} \\`,
    "  --slaf_method IDM \\",
    "  --mlaf_method MLBM \\",
    '  --outdir "${OUTDIR}"',
    "",
  ].join("\n");
}

/**
 * Generates the complete 7-file `nf-core/plasmodiumdrugres` ZIP bundle for a run under the active
 * Resistance calling settings, clinical cohort scope, optional brush, and optional `Group by`
 * metadata stratification.
 */
export async function buildPlasmodiumDrugResBundle(
  input: PlasmodiumDrugResBundleInput
): Promise<PlasmodiumDrugResBundleResult> {
  const settings = normalizeResistanceSettings(input.resistance.settings);
  const cohort = resolveCohort({
    samples: input.qcSamples,
    scope: settings.cohortScope,
    brushed: input.brushedSamples ?? null,
  });
  if (cohort.samples.size === 0) {
    throw new Error("No eligible clinical specimens under the active cohort scope and brush.");
  }

  const panelRows = buildPanelInfoRows(input.panel.ampliconInfo, input.panel.referenceFasta);
  const panelTargetNames = new Set(panelRows.map((r) => r.targetName));
  const panelInfoBed = formatPanelInfoBed(panelRows);

  const markersTsv = input.panel.markersTsv ?? EMBEDDED_MARKERS_TSV;
  const lociRows = buildLociOfInterestRows(markersTsv, panelRows, settings.categories);
  const lociOfInterestBed = formatLociOfInterestBed(lociRows);

  const { rows: groupRows, groupCount } = buildLociGroupRows(lociRows);
  const lociGroupsTsv = formatLociGroupsTsv(groupRows);

  const projected = await input.projectAlleles(buildAlleleProjectOptions(settings));
  const filteredAlleles = filterAlleleTableTsv(projected.primaryTsv, cohort.samples, panelTargetNames);
  const alleleTableTsv = filteredAlleles.tsv;

  const groupBy = input.groupBy && input.groupBy.trim().length > 0 ? input.groupBy.trim() : null;
  const populationAssignmentTsv = buildPopulationAssignmentTsv(
    filteredAlleles.specimens,
    input.run.sampleMeta,
    groupBy,
    input.run.name
  );

  const exportedAt = (input.now ?? (() => new Date()))().toISOString();
  const build = input.build ?? BUILD_INFO;

  const runScriptSh = buildRunScript({
    runName: input.run.name,
    profileName: input.resistance.profile.name,
    fingerprint: input.resistance.fingerprint,
    overlapResolution: settings.overlapResolution,
    groupBy,
    exportedAt,
  });

  const filterPolicyObj = JSON.parse(resistanceSettingsToFilterPolicyJson(settings)) as Record<string, unknown>;
  const report: PlasmodiumDrugResReport = {
    schema_version: 1,
    bundle_format: "nf-core/plasmodiumdrugres",
    twain_version: build.appVersion,
    twain_engine_version: build.engineVersion,
    twain_commit: build.commit,
    run_id: input.run.id,
    run_name: input.run.name,
    panel: {
      id: input.run.panel.id,
      label: input.run.panel.label,
      pools: [...input.run.panel.pools],
      target_count: input.run.panel.targetCount,
      is_custom: input.run.panel.isCustom,
    },
    resistance_profile: {
      id: input.resistance.profile.id,
      name: input.resistance.profile.name,
      scope: input.resistance.scope,
      modified: input.resistance.modified,
      orphaned: input.resistance.orphaned,
      fingerprint: input.resistance.fingerprint,
    },
    filter_policy: filterPolicyObj,
    resistance_settings: settings,
    export_report: projected.report,
    cohort: {
      scope: settings.cohortScope,
      qc_profile_name: input.qcProfileName ?? null,
      clinical_total: cohort.clinicalTotal,
      scoped_count: cohort.scoped.size,
      eligible_count: cohort.samples.size,
      brushed_count: cohort.brushSize,
    },
    allele_row_count: filteredAlleles.rowCount,
    specimen_count: filteredAlleles.specimens.length,
    target_count: filteredAlleles.targets.length,
    panel_target_count: panelRows.length,
    loci_count: lociRows.length,
    group_count: groupCount,
    group_row_count: groupRows.length,
    stratify_by: groupBy,
    files: PLASMODIUMDRUGRES_FILES,
    exported_at: exportedAt,
  };
  const reportJson = JSON.stringify(report, null, 2) + "\n";

  const files: Record<PlasmodiumDrugResFileName, string> = {
    "allele_table.tsv": alleleTableTsv,
    "panel_info.bed": panelInfoBed,
    "loci_of_interest.bed": lociOfInterestBed,
    "loci_groups.tsv": lociGroupsTsv,
    "population_assignment.tsv": populationAssignmentTsv,
    "run_plasmodiumdrugres.sh": runScriptSh,
    "report.json": reportJson,
  };

  const enc = new TextEncoder();
  const blob = buildZipBlob(
    PLASMODIUMDRUGRES_FILES.map((name) => ({
      name,
      data: enc.encode(files[name]),
    }))
  );

  return {
    filename: buildPlasmodiumDrugResFilename(input.run.name),
    blob,
    files,
    report,
    counts: {
      alleleRows: filteredAlleles.rowCount,
      specimens: filteredAlleles.specimens.length,
      targets: filteredAlleles.targets.length,
      panelTargets: panelRows.length,
      loci: lociRows.length,
      groups: groupCount,
      groupRows: groupRows.length,
    },
  };
}
