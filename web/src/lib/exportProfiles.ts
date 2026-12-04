import type { ExportColumnSpec, ProjectRunOptions } from "../engine/runner";
import type {
  CohortScope,
  DiscordanceAction,
  MarkerCategory,
  MixedConvention,
  OverlapResolution,
  ProfileDenominator,
  ResistanceFilterSettings,
  ResistanceProfile,
  StructuralVariantHandling,
  UpstreamFsHandling,
} from "./resistanceProfiles";
import type { SampleMeta } from "../types";

export type ExportDatasetId = "alleles" | "resistance";
export type ExportCollapseId = "core" | "exact" | "masked";
export type ExportGranularity = "collapsed" | "uncollapsed";
export type ResistanceExportOutputFormat =
  | "summary"
  | "allele_prev"
  | "haplotype_prev"
  | "matrix"
  | "resmarker"
  | "resmarker_mhap";

export interface ResistanceProfileLink {
  profileId: string;
  profileName: string;
}

export const RESISTANCE_EXPORT_FORMATS: readonly ResistanceExportOutputFormat[] = [
  "summary",
  "allele_prev",
  "haplotype_prev",
  "matrix",
  "resmarker",
  "resmarker_mhap",
];

const OVERLAP_VALUES: readonly OverlapResolution[] = ["sum_reads", "equal_target_weight", "max_depth_target"];
const UPSTREAM_FS_VALUES: readonly UpstreamFsHandling[] = ["artefact", "no_call", "flag"];
const STRUCTURAL_VALUES: readonly StructuralVariantHandling[] = ["artefact_status", "no_call"];
const DISCORDANCE_VALUES: readonly DiscordanceAction[] = ["flag", "no_call"];
const DENOM_VALUES: readonly ProfileDenominator[] = ["complete_only", "all_resolved"];
const COHORT_VALUES: readonly CohortScope[] = ["passing_clinical", "pass_warn_clinical", "all_clinical"];
const MIXED_VALUES: readonly MixedConvention[] = ["carrier", "pure_only", "exclude_mixed"];
const CATEGORY_VALUES: readonly MarkerCategory[] = ["drug_resistance", "vaccine_antigen", "background"];

export interface ColumnCatalogEntry {
  source: string;
  label: string;
  group:
    | "Core"
    | "Sequence & Variants"
    | "Alignment & Support"
    | "Artifact Scores"
    | "Resistance"
    | "Sample Metadata";
  detail: string;
}

export const ALLELE_COLUMN_CATALOG: ColumnCatalogEntry[] = [
  { source: "sample", label: "sample", group: "Core", detail: "Sample identifier." },
  { source: "locus", label: "locus", group: "Core", detail: "Amplicon / target name." },
  {
    source: "allele_id",
    label: "allele_id",
    group: "Core",
    detail: "16-hex allele hash for the active mode (Core/Exact share hashes when no repeat indels occur; Masked hashes masked sequence+pseudocigar—do not join across modes).",
  },
  { source: "reads", label: "reads", group: "Core", detail: "Supporting read count (summed across collapsed haplotypes)." },
  { source: "share", label: "share", group: "Core", detail: "Post-filter within-sample read fraction at this locus (0–1)." },
  { source: "pool", label: "pool", group: "Core", detail: "Primer pool(s) covering this target (;-joined if shared across pools)." },
  { source: "n_exact", label: "n_exact", group: "Core", detail: "Number of exact haplotypes merged into this row." },
  {
    source: "asv",
    label: "asv",
    group: "Sequence & Variants",
    detail: "Exact unmasked ASV sequence (representative ASV when collapsed).",
  },
  {
    source: "pseudocigar",
    label: "pseudocigar",
    group: "Sequence & Variants",
    detail: "Exact unmasked pseudo-CIGAR string (representative when collapsed).",
  },
  {
    source: "core_asv",
    label: "core_asv",
    group: "Sequence & Variants",
    detail: "Repeat-normalized Core DNA sequence (HP/STR length indels reverted to reference length, unmasked).",
  },
  {
    source: "core_pseudocigar",
    label: "core_pseudocigar",
    group: "Sequence & Variants",
    detail: "Pseudo-CIGAR of the repeat-normalized Core sequence (unmasked).",
  },
  {
    source: "asv_masked",
    label: "asv_masked",
    group: "Sequence & Variants",
    detail: "MAD4HatTeR TRF + homopolymer N-masked sequence (Masked mode only; contains lowercase n runs).",
  },
  {
    source: "pseudocigar_masked",
    label: "pseudocigar_masked",
    group: "Sequence & Variants",
    detail: "Pseudo-CIGAR computed against the N-masked reference (Masked mode only; contains +NN blocks).",
  },
  { source: "variants", label: "variants", group: "Sequence & Variants", detail: "All exact typed variants (SNP / INDEL / HP / STR / COMPLEX)." },
  { source: "core_variants", label: "core_variants", group: "Sequence & Variants", detail: "Non-repeat Core variants (SNP / INDEL / COMPLEX)." },
  { source: "repeat_variants", label: "repeat_variants", group: "Sequence & Variants", detail: "HP / STR repeat tract length changes relative to reference." },
  { source: "hap_id", label: "hap_id", group: "Sequence & Variants", detail: "Exact haplotype hash (representative hap_id when collapsed)." },
  { source: "core_id", label: "core_id", group: "Sequence & Variants", detail: "Repeat-collapsed core haplotype hash." },
  { source: "aln_status", label: "aln_status", group: "Alignment & Support", detail: "Alignment status (ok or junction)." },
  { source: "aln_identity", label: "aln_identity", group: "Alignment & Support", detail: "Fraction of aligned bases matching reference (0–1)." },
  { source: "aln_score", label: "aln_score", group: "Alignment & Support", detail: "Pairwise alignment score against panel reference." },
  { source: "log10_tail", label: "log10_tail", group: "Alignment & Support", detail: "Pass-2 statistical tail p-value (more negative = stronger support)." },
  { source: "log10_odds", label: "log10_odds", group: "Alignment & Support", detail: "Empirical prior log10 odds applied during Pass-2 calling." },
  { source: "flags", label: "flags", group: "Artifact Scores", detail: "Surviving caller/contamination flags (;-joined)." },
  { source: "annot_flags", label: "annot_flags", group: "Artifact Scores", detail: "Annotation flags (e.g. edge_indel, repeat_complex, junction)." },
  { source: "chimera_score", label: "chimera_score", group: "Artifact Scores", detail: "Pass-2 two-parent chimera evidence score (0 = none)." },
  { source: "crosstalk_p", label: "crosstalk_p", group: "Artifact Scores", detail: "Poisson cross-talk p-value for alleles major elsewhere on plate." },
  { source: "plate_match_frac", label: "plate_match_frac", group: "Artifact Scores", detail: "Fraction of loci matching another plate sample's major alleles." },
  { source: "damage_delta", label: "damage_delta", group: "Artifact Scores", detail: "Pass-2 DNA-damage log10 tail shift." },
  { source: "single_read_ratio", label: "single_read_ratio", group: "Artifact Scores", detail: "Single-coverage error rate ratio vs class floor." },
  { source: "stutter_rate", label: "stutter_rate", group: "Artifact Scores", detail: "Calibrated HP/STR stutter error rate from parent haplotype." },
];

export const RESISTANCE_COLUMN_CATALOG: ColumnCatalogEntry[] = [
  { source: "sample", label: "sample", group: "Resistance", detail: "Sample identifier." },
  { source: "gene", label: "gene", group: "Resistance", detail: "Resistance gene symbol (e.g. crt, k13, dhfr, dhps, mdr1)." },
  { source: "gene_id", label: "gene_id", group: "Resistance", detail: "Short gene identifier (e.g. 0709000)." },
  { source: "aa_position", label: "aa_position", group: "Resistance", detail: "1-based amino-acid codon position." },
  { source: "ref_aa", label: "ref_aa", group: "Resistance", detail: "3D7 reference amino acid." },
  { source: "sensitive_aa", label: "sensitive_aa", group: "Resistance", detail: "Drug-sensitive baseline amino acid (e.g. A at dhps 437)." },
  { source: "genotype", label: "genotype", group: "Resistance", detail: "Formatted call (e.g. K76T, K76K/T, C580, NA)." },
  { source: "status", label: "status", group: "Resistance", detail: "Call category: WT, SYN, MUT, POLY_MUT, MIXED, ARTEFACT, or NO_CALL." },
  { source: "aa_counts", label: "aa_counts", group: "Resistance", detail: "Per-amino-acid read counts (e.g. K:60;T:40)." },
  { source: "total_reads", label: "total_reads", group: "Resistance", detail: "Total surviving genotyped reads across targets." },
  { source: "no_call_reads", label: "no_call_reads", group: "Resistance", detail: "Reads failing codon resolution, filters, or depth thresholds." },
  { source: "mutant_wsaf", label: "mutant_wsaf", group: "Resistance", detail: "Within-sample non-sensitive allele frequency (0–1, or NA when uncallable)." },
  { source: "n_targets", label: "n_targets", group: "Resistance", detail: "Number of callable amplicon targets supporting the call." },
  { source: "targets", label: "targets", group: "Resistance", detail: "Amplicon target names (;-joined)." },
  { source: "concordant", label: "concordant", group: "Resistance", detail: "Legacy boolean: true unless overlapping targets are discordant." },
  { source: "flags", label: "flags", group: "Resistance", detail: "Surviving caller flags, wsaf_divergent, and unlisted_allele indicators." },
  { source: "no_call_reason", label: "no_call_reason", group: "Resistance", detail: "Explicit NO_CALL reason (no_coverage, alignment_status, all_filtered, low_depth, upstream_fs, discordant; '.' when called)." },
  { source: "concordance", label: "concordance", group: "Resistance", detail: "5-state multi-target concordance: single_target, concordant, partial, discordant, or na." },
  { source: "max_delta_wsaf", label: "max_delta_wsaf", group: "Resistance", detail: "Maximum pairwise |Δwsaf| across overlapping callable targets (NA for single target)." },
  { source: "artefact_reads", label: "artefact_reads", group: "Resistance", detail: "Surviving reads classified as structural or upstream-frameshift artefacts." },
  { source: "target_breakdown", label: "target_breakdown", group: "Resistance", detail: "Per-amplicon read evidence and per-target NO_CALL reasons." },
  { source: "category", label: "category", group: "Resistance", detail: "Marker category: drug_resistance, vaccine_antigen, or background." },
  { source: "group", label: "group", group: "Resistance", detail: "Antimalarial drug class (e.g. artemisinin, cq_aq, sp, lumefantrine, piperaquine)." },
  { source: "tier", label: "tier", group: "Resistance", detail: "Clinical curation tier (who_validated, who_candidate, associated, benign, exploratory)." },
  { source: "pre_filter_reads", label: "pre_filter_reads", group: "Resistance", detail: "Total observed reads before calling filters (total_reads + artefact_reads + no_call_reads)." },
  { source: "plasmodb_id", label: "plasmodb_id", group: "Resistance", detail: "Full PlasmoDB transcript ID with .1 suffix (e.g. PF3D7_0709000.1)." },
];

export const CORE_ALLELE_COLUMNS: ExportColumnSpec[] = [
  { source: "sample" },
  { source: "locus" },
  { source: "core_asv" },
  { source: "core_pseudocigar" },
  { source: "reads" },
  { source: "pool" },
];

export const CORE_UNCOLLAPSED_COLUMNS: ExportColumnSpec[] = [
  { source: "sample" },
  { source: "locus" },
  { source: "asv" },
  { source: "pseudocigar" },
  { source: "core_asv" },
  { source: "core_pseudocigar" },
  { source: "reads" },
  { source: "pool" },
];

export const EXACT_ALLELE_COLUMNS: ExportColumnSpec[] = [
  { source: "sample" },
  { source: "locus" },
  { source: "asv" },
  { source: "pseudocigar" },
  { source: "reads" },
  { source: "pool" },
];

export const MAD4HATTER_MASKED_COLUMNS: ExportColumnSpec[] = [
  { source: "sample", header: "sample_name" },
  { source: "locus", header: "target_name" },
  { source: "asv_masked" },
  { source: "pseudocigar_masked" },
  { source: "reads" },
  { source: "pool" },
];

export const MAD4HATTER_MASKED_UNCOLLAPSED_COLUMNS: ExportColumnSpec[] = [
  { source: "sample", header: "sample_name" },
  { source: "locus", header: "target_name" },
  { source: "asv" },
  { source: "pseudocigar", header: "pseudocigar_unmasked" },
  { source: "asv_masked" },
  { source: "pseudocigar_masked" },
  { source: "reads" },
  { source: "pool" },
];

export const COMPACT_ALLELE_COLUMNS: ExportColumnSpec[] = [
  { source: "sample" },
  { source: "locus" },
  { source: "allele_id" },
  { source: "reads" },
  { source: "share" },
];

export const RICH_ALLELE_COLUMNS: ExportColumnSpec[] = [
  { source: "sample" },
  { source: "locus" },
  { source: "allele_id" },
  { source: "core_asv" },
  { source: "core_variants" },
  { source: "reads" },
  { source: "share" },
  { source: "n_exact" },
  { source: "aln_identity" },
  { source: "log10_tail" },
  { source: "flags" },
  { source: "pool" },
];

/** Default 24 columns matching Rust `RESISTANCE_SUMMARY_V2_HEADER` (16 legacy + 8 v2 columns). */
export const DEFAULT_RESISTANCE_COLUMNS: ExportColumnSpec[] = RESISTANCE_COLUMN_CATALOG.slice(0, 24).map((c) => ({
  source: c.source,
}));

export const ALL_RESISTANCE_COLUMNS: ExportColumnSpec[] = RESISTANCE_COLUMN_CATALOG.map((c) => ({
  source: c.source,
}));

export const COMPACT_RESISTANCE_COLUMNS: ExportColumnSpec[] = [
  { source: "sample" },
  { source: "gene" },
  { source: "aa_position" },
  { source: "genotype" },
  { source: "status" },
  { source: "total_reads" },
  { source: "mutant_wsaf" },
  { source: "concordance" },
  { source: "no_call_reason" },
  { source: "flags" },
];

export interface ExportProfileSettings {
  dataset: ExportDatasetId;
  collapse: ExportCollapseId;
  granularity: ExportGranularity;
  /** Optional N-masking config (used when `collapse === "masked"` or masked columns are included). */
  maskTandemRepeats: boolean;
  homopolymerThreshold: number | null;
  columns: ExportColumnSpec[];
  dropFlags: string[];
  minReads: number;
  /** Percentage 0..100 for alleles, 0..50 for resistance (converted to 0..1 fraction for Rust FilterPolicy). */
  minSharePct: number;
  minLocusReads: number;
  keepJunction: boolean;
  /** Also include `low_score`, `junction_unaligned`, `unalignable`, and `no_reference` alignments. */
  keepLowScore: boolean;
  /** In Core / Masked mode, drop `stutter`-flagged rows that don't merge into any non-stutter allele. */
  dropUncollapsedStutter: boolean;
  /** Optional quantitative pre-call thresholds (alleles, or resistance when canonical allele tables exist). */
  minAlnIdentityPct: number | null; // 0..100
  minAlnScore: number | null;
  maxLog10Tail: number | null; // negative number, e.g. -10
  maxChimeraScore: number | null; // default flag fires > 0
  maxCrosstalkP: number | null; // default flag fires > 0.001
  maxPlateMatchPct: number | null; // 0..100, default flag fires >= 80
  maxDamageDelta: number | null; // default flag fires >= 0.5
  maxSingleReadRatio: number | null; // default flag fires > 2.0
  maxStutterRate: number | null;
  // --- Resistance-specific output format, calling & aggregation fields (v4) ---
  resistanceFormat: ResistanceExportOutputFormat;
  overlapResolution: OverlapResolution;
  upstreamFsHandling: UpstreamFsHandling;
  structuralVariantHandling: StructuralVariantHandling;
  discordanceAction: DiscordanceAction;
  wsafDivergenceWarn: number | null;
  pigeonholeMinCis: number | null;
  profileDenominator: ProfileDenominator;
  cohortScope: CohortScope;
  mixedConvention: MixedConvention;
  categories: MarkerCategory[];
  /** When non-null, calling/aggregation filters mirror the linked Resistance profile (with embedded snapshot). */
  resistanceLink: ResistanceProfileLink | null;
}

export interface ExportProfile {
  id: string;
  name: string;
  description?: string;
  builtIn?: boolean;
  settings: ExportProfileSettings;
}

export interface ExportProfileStore {
  activeProfileId: string;
  customProfiles: ExportProfile[];
}

export const KNOWN_CALLER_FLAGS = [
  "chimera",
  "cross_talk",
  "stutter",
  "low_confidence",
  "damage",
  "single_read_site",
  "matches_plate_sample",
] as const;

const DEFAULT_RESISTANCE_EXPORT_FIELDS = {
  resistanceFormat: "summary" as ResistanceExportOutputFormat,
  overlapResolution: "sum_reads" as OverlapResolution,
  upstreamFsHandling: "artefact" as UpstreamFsHandling,
  structuralVariantHandling: "artefact_status" as StructuralVariantHandling,
  discordanceAction: "flag" as DiscordanceAction,
  wsafDivergenceWarn: 0.2 as number | null,
  pigeonholeMinCis: 0.5 as number | null,
  profileDenominator: "complete_only" as ProfileDenominator,
  cohortScope: "passing_clinical" as CohortScope,
  mixedConvention: "carrier" as MixedConvention,
  categories: ["drug_resistance"] as MarkerCategory[],
  resistanceLink: null as ResistanceProfileLink | null,
};

export const DEFAULT_EXPORT_SETTINGS: ExportProfileSettings = {
  dataset: "alleles",
  collapse: "core",
  granularity: "collapsed",
  maskTandemRepeats: true,
  homopolymerThreshold: 5,
  columns: CORE_ALLELE_COLUMNS.map((c) => ({ ...c })),
  dropFlags: ["chimera", "cross_talk"],
  minReads: 0,
  minSharePct: 0,
  minLocusReads: 0,
  keepJunction: false,
  keepLowScore: false,
  dropUncollapsedStutter: true,
  minAlnIdentityPct: null,
  minAlnScore: null,
  maxLog10Tail: null,
  maxChimeraScore: null,
  maxCrosstalkP: null,
  maxPlateMatchPct: null,
  maxDamageDelta: null,
  maxSingleReadRatio: null,
  maxStutterRate: null,
  ...DEFAULT_RESISTANCE_EXPORT_FIELDS,
  categories: [...DEFAULT_RESISTANCE_EXPORT_FIELDS.categories],
};

const STANDARD_RESISTANCE_BASE: ExportProfileSettings = {
  ...DEFAULT_EXPORT_SETTINGS,
  dataset: "resistance",
  collapse: "core",
  granularity: "collapsed",
  dropUncollapsedStutter: false,
  columns: DEFAULT_RESISTANCE_COLUMNS.map((c) => ({ ...c })),
  dropFlags: ["chimera", "cross_talk", "stutter"],
  minReads: 5,
  minSharePct: 1,
  minLocusReads: 20,
  keepJunction: false,
  keepLowScore: false,
  ...DEFAULT_RESISTANCE_EXPORT_FIELDS,
  categories: [...DEFAULT_RESISTANCE_EXPORT_FIELDS.categories],
};

export const BUILTIN_EXPORT_PROFILES: ExportProfile[] = [
  {
    id: "builtin:mad4hatter-core",
    name: "Core Alleles (Default)",
    description:
      "Unmasked, repeat-normalized Core alleles (HP/STR indels collapsed, SNPs preserved) with chimera and cross-talk removed.",
    builtIn: true,
    settings: {
      ...DEFAULT_EXPORT_SETTINGS,
      collapse: "core",
      columns: CORE_ALLELE_COLUMNS.map((c) => ({ ...c })),
      dropFlags: ["chimera", "cross_talk"],
    },
  },
  {
    id: "builtin:mad4hatter-strict",
    name: "Core Alleles (Strict)",
    description:
      "Core alleles requiring ≥10 reads, ≥1% allele share, and ≥100 total locus reads, with chimera and cross-talk removed.",
    builtIn: true,
    settings: {
      ...DEFAULT_EXPORT_SETTINGS,
      collapse: "core",
      columns: CORE_ALLELE_COLUMNS.map((c) => ({ ...c })),
      dropFlags: ["chimera", "cross_talk"],
      minReads: 10,
      minSharePct: 1,
      minLocusReads: 100,
    },
  },
  {
    id: "builtin:rich-alleles",
    name: "Rich Allele Table",
    description:
      "Detailed allele table with canonical allele IDs, typed variants, read share, alignment identity, and Pass-2 support.",
    builtIn: true,
    settings: {
      ...DEFAULT_EXPORT_SETTINGS,
      collapse: "core",
      columns: RICH_ALLELE_COLUMNS.map((c) => ({ ...c })),
      dropFlags: ["chimera", "cross_talk"],
    },
  },
  {
    id: "builtin:mad4hatter-legacy-trf",
    name: "MAD4HatTeR Masked",
    description:
      "Applies MAD4HatTeR TRF + homopolymer (>5 bp) N-masking (asv_masked, pseudocigar_masked) with chimera and cross-talk removed for merging with legacy MAD4HatTeR runs.",
    builtIn: true,
    settings: {
      ...DEFAULT_EXPORT_SETTINGS,
      collapse: "masked",
      granularity: "collapsed",
      maskTandemRepeats: true,
      homopolymerThreshold: 5,
      columns: MAD4HATTER_MASKED_COLUMNS.map((c) => ({ ...c })),
      dropFlags: ["chimera", "cross_talk"],
      dropUncollapsedStutter: true,
    },
  },
  {
    id: "builtin:resistance-summary",
    name: "Drug Resistance Summary",
    description:
      "Per-sample, per-codon resistance genotypes (WT/SYN/MUT/POLY_MUT/MIXED/ARTEFACT/NO_CALL), mutant WSAF, NO_CALL reasons, and multi-target concordance.",
    builtIn: true,
    settings: {
      ...STANDARD_RESISTANCE_BASE,
      columns: DEFAULT_RESISTANCE_COLUMNS.map((c) => ({ ...c })),
    },
  },
  {
    id: "builtin:mad4hatter-resmarker",
    name: "MAD4HatTeR Resmarker Table",
    description:
      "MAD4HatTeR-compatible 14-column resmarker_table.txt aggregated per codon with active flag and depth filtering.",
    builtIn: true,
    settings: {
      ...STANDARD_RESISTANCE_BASE,
      resistanceFormat: "resmarker",
      columns: DEFAULT_RESISTANCE_COLUMNS.map((c) => ({ ...c })),
    },
  },
  {
    id: "builtin:mad4hatter-resmarker-mhap",
    name: "MAD4HatTeR Microhaplotype Table",
    description:
      "MAD4HatTeR-compatible 9-column resmarker_microhaplotype_table.txt with active flag and depth filtering.",
    builtIn: true,
    settings: {
      ...STANDARD_RESISTANCE_BASE,
      resistanceFormat: "resmarker_mhap",
      columns: DEFAULT_RESISTANCE_COLUMNS.map((c) => ({ ...c })),
    },
  },
];

export const EXPORT_PROFILES_STORAGE_KEY = "twain-export-profiles-v4";
const LEGACY_STORAGE_KEYS = [
  "twain-export-profiles-v3",
  "twain-export-profiles-v2",
  "twain-export-profiles-v1",
];

function clampNum(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function optNum(v: unknown, min: number, max: number): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, n));
}

function optNumWithDefault(v: unknown, fallback: number | null, min: number, max: number): number | null {
  if (v === undefined) return fallback;
  return optNum(v, min, max);
}

function pickEnum<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

function roundShare(x: number): number {
  return Math.round(x * 1e12) / 1e12;
}

export const SAMPLE_META_COLUMN_PREFIX = "meta:";

export function isSampleMetaColumn(source: string): boolean {
  if (!source.startsWith(SAMPLE_META_COLUMN_PREFIX)) return false;
  const key = source.slice(SAMPLE_META_COLUMN_PREFIX.length);
  return key.length > 0 && !/[\t\r\n]/.test(key);
}

export function sampleMetaKeyFromColumn(source: string): string | null {
  return isSampleMetaColumn(source) ? source.slice(SAMPLE_META_COLUMN_PREFIX.length) : null;
}

/** Builds optional `meta:<key>` column catalog entries from `SampleMeta.attributes` across a run. */
export function sampleMetaColumnCatalog(
  sampleMeta?: Readonly<Record<string, SampleMeta | undefined>>
): ColumnCatalogEntry[] {
  if (!sampleMeta) return [];
  const keys = new Set<string>();
  for (const meta of Object.values(sampleMeta)) {
    if (!meta?.attributes) continue;
    for (const k of Object.keys(meta.attributes)) {
      if (k && !/[\t\r\n]/.test(k)) keys.add(k);
    }
  }
  return [...keys]
    .sort((a, b) => a.localeCompare(b))
    .map((key) => ({
      source: `${SAMPLE_META_COLUMN_PREFIX}${key}`,
      label: `meta:${key}`,
      group: "Sample Metadata" as const,
      detail: `Sample sheet attribute "${key}" from sample metadata.`,
    }));
}

/**
 * Splices `meta:<key>` columns from `sampleMeta` into a per-sample TSV returned by Rust.
 *
 * When `columns` includes `sample`, Rust returned all non-meta columns in `columns` order.
 * When `columns` omits `sample`, the caller injects `{ source: "sample" }` at `injectedSampleIdx`
 * (typically `0`) in the Rust query so this helper can look up `sampleMeta[sample]` and drop the
 * temporary column from the output.
 */
export function spliceSampleMetaColumns(
  tsv: string,
  columns: readonly ExportColumnSpec[],
  sampleMeta: Readonly<Record<string, SampleMeta | undefined>>,
  injectedSampleIdx?: number
): string {
  if (!columns.some((c) => isSampleMetaColumn(c.source))) return tsv;
  const hasTrailingNewline = tsv.endsWith("\n");
  const lines = tsv.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) return tsv;

  const nonMetaCols = columns.filter((c) => !isSampleMetaColumn(c.source));
  const userRequestedSample = nonMetaCols.some((c) => c.source === "sample");
  const sampleColIdx = userRequestedSample
    ? nonMetaCols.findIndex((c) => c.source === "sample")
    : (injectedSampleIdx ?? 0);

  // Map each non-meta column's source -> index in the Rust TSV row.
  const rustIndexBySource = new Map<string, number>();
  let rustCursor = 0;
  for (const col of nonMetaCols) {
    if (!userRequestedSample && rustCursor === sampleColIdx) rustCursor++;
    rustIndexBySource.set(col.source, rustCursor);
    rustCursor++;
  }

  const outLines: string[] = [columns.map((c) => c.header ?? c.source).join("\t")];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line) continue;
    const cells = line.split("\t");
    const sampleId = cells[sampleColIdx] ?? "";
    const attrs = sampleMeta[sampleId]?.attributes;
    const outRow = columns.map((col) => {
      const metaKey = sampleMetaKeyFromColumn(col.source);
      if (metaKey !== null) {
        const rawVal = attrs && Object.hasOwn(attrs, metaKey) ? attrs[metaKey] : undefined;
        return rawVal ? rawVal.replace(/[\t\r\n]+/g, " ") : "";
      }
      const idx = rustIndexBySource.get(col.source);
      return idx !== undefined ? (cells[idx] ?? "") : "";
    });
    outLines.push(outRow.join("\t"));
  }
  return outLines.join("\n") + (hasTrailingNewline ? "\n" : "");
}

export function columnCatalogFor(
  dataset: ExportDatasetId,
  collapse: ExportCollapseId = "masked",
  sampleMeta?: Readonly<Record<string, SampleMeta | undefined>>
): ColumnCatalogEntry[] {
  const base =
    dataset === "resistance"
      ? RESISTANCE_COLUMN_CATALOG
      : collapse === "masked"
        ? ALLELE_COLUMN_CATALOG
        : ALLELE_COLUMN_CATALOG.filter(
            (c) => c.source !== "asv_masked" && c.source !== "pseudocigar_masked"
          );
  const meta = sampleMetaColumnCatalog(sampleMeta);
  return meta.length > 0 ? [...base, ...meta] : base;
}

export function defaultColumnsFor(
  dataset: ExportDatasetId,
  collapse: ExportCollapseId,
  granularity: ExportGranularity
): ExportColumnSpec[] {
  if (dataset === "resistance") return DEFAULT_RESISTANCE_COLUMNS.map((c) => ({ ...c }));
  if (collapse === "masked") {
    return (
      granularity === "uncollapsed" ? MAD4HATTER_MASKED_UNCOLLAPSED_COLUMNS : MAD4HATTER_MASKED_COLUMNS
    ).map((c) => ({ ...c }));
  }
  if (collapse === "exact") {
    return EXACT_ALLELE_COLUMNS.map((c) => ({ ...c }));
  }
  return (granularity === "uncollapsed" ? CORE_UNCOLLAPSED_COLUMNS : CORE_ALLELE_COLUMNS).map((c) => ({ ...c }));
}

export function isStandardAlleleColumnSet(cols: ExportColumnSpec[]): boolean {
  return (
    columnsEqual(cols, CORE_ALLELE_COLUMNS) ||
    columnsEqual(cols, CORE_UNCOLLAPSED_COLUMNS) ||
    columnsEqual(cols, EXACT_ALLELE_COLUMNS) ||
    columnsEqual(cols, MAD4HATTER_MASKED_COLUMNS) ||
    columnsEqual(cols, MAD4HATTER_MASKED_UNCOLLAPSED_COLUMNS)
  );
}

export function normalizeColumns(
  raw: unknown,
  dataset: ExportDatasetId,
  collapse: ExportCollapseId,
  granularity: ExportGranularity
): ExportColumnSpec[] {
  const valid = new Set(columnCatalogFor(dataset, collapse).map((c) => c.source));
  if (!Array.isArray(raw)) {
    return defaultColumnsFor(dataset, collapse, granularity);
  }
  const seen = new Set<string>();
  const out: ExportColumnSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rawSrc = (item as { source?: unknown }).source;
    if (typeof rawSrc !== "string") continue;
    // Migrate legacy `raw_asv`/`raw_pseudocigar` -> `asv`/`pseudocigar`, and prevent
    // masked-only columns from persisting outside Masked mode.
    let src = rawSrc === "raw_asv" ? "asv" : rawSrc === "raw_pseudocigar" ? "pseudocigar" : rawSrc;
    let hdr = (item as { header?: unknown }).header;
    if (dataset === "alleles" && collapse !== "masked") {
      if (src === "asv_masked") {
        src = collapse === "core" ? "core_asv" : "asv";
        if (hdr === "asv_masked") hdr = undefined;
      } else if (src === "pseudocigar_masked") {
        src = collapse === "core" ? "core_pseudocigar" : "pseudocigar";
        if (hdr === "pseudocigar_masked") hdr = undefined;
      }
    }
    const allowed = valid.has(src) || isSampleMetaColumn(src);
    if (!allowed || seen.has(src)) continue;
    seen.add(src);
    const cleanHeader = typeof hdr === "string" && hdr.trim() && hdr.trim() !== src ? hdr.trim() : undefined;
    out.push(cleanHeader ? { source: src, header: cleanHeader } : { source: src });
  }
  return out.length > 0 ? out : defaultColumnsFor(dataset, collapse, granularity);
}

function normalizeResistanceLink(raw: unknown): ResistanceProfileLink | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as { profileId?: unknown; profileName?: unknown };
  if (typeof r.profileId !== "string" || !r.profileId.trim()) return null;
  const profileId = r.profileId.trim();
  const profileName =
    typeof r.profileName === "string" && r.profileName.trim() ? r.profileName.trim() : profileId;
  return { profileId, profileName };
}

export function normalizeExportSettings(
  raw?: (Partial<Omit<ExportProfileSettings, "collapse">> & {
    collapse?: string;
    format?: string;
    mad4hatterTable?: string;
  }) | null
): ExportProfileSettings {
  const r = raw ?? {};
  const dataset: ExportDatasetId =
    r.dataset === "resistance" || r.dataset === "alleles"
      ? r.dataset
      : r.format === "resistance"
        ? "resistance"
        : "alleles";

  let collapse: ExportCollapseId =
    r.collapse === "core" || r.collapse === "exact" || r.collapse === "masked"
      ? r.collapse
      : r.collapse === "compat"
        ? "masked"
        : "core";
  if (dataset === "resistance") collapse = "core";

  const granularity: ExportGranularity =
    dataset === "resistance" || collapse === "exact"
      ? "collapsed"
      : r.granularity === "uncollapsed" || r.mad4hatterTable === "uncollapsed"
        ? "uncollapsed"
        : "collapsed";

  let rawCols: unknown = r.columns;
  if (!rawCols && r.format === "moire") {
    rawCols = [
      { source: "sample", header: "sample_id" },
      { source: "locus" },
      { source: "allele_id", header: "allele" },
      { source: "reads" },
      { source: "share" },
      { source: "n_exact" },
      { source: "flags" },
    ];
  } else if (!rawCols && r.format === "dcifer") {
    rawCols = [
      { source: "sample", header: "sampleID" },
      { source: "locus" },
      { source: "allele_id", header: "allele" },
      { source: "reads" },
    ];
  }

  const columns = normalizeColumns(rawCols, dataset, collapse, granularity);

  const knownSet = new Set<string>(KNOWN_CALLER_FLAGS);
  const rawFlags = Array.isArray(r.dropFlags) ? r.dropFlags : DEFAULT_EXPORT_SETTINGS.dropFlags;
  const dropFlags = Array.from(
    new Set(rawFlags.filter((f): f is string => typeof f === "string" && knownSet.has(f)))
  ).sort();

  const isAlleles = dataset === "alleles";
  const maskTandemRepeats = r.maskTandemRepeats === undefined ? true : Boolean(r.maskTandemRepeats);
  const rawHp: unknown = r.homopolymerThreshold === undefined ? 5 : r.homopolymerThreshold;
  const parsedHp =
    rawHp === null || rawHp === ""
      ? null
      : typeof rawHp === "number"
        ? rawHp
        : Number(rawHp);
  const homopolymerThreshold =
    parsedHp === null || !Number.isFinite(parsedHp) || parsedHp <= 0
      ? null
      : Math.min(100, Math.floor(parsedHp));
  const dropUncollapsedStutter =
    !isAlleles || collapse === "exact"
      ? false
      : r.dropUncollapsedStutter === undefined
        ? true
        : Boolean(r.dropUncollapsedStutter);

  const dRes = DEFAULT_RESISTANCE_EXPORT_FIELDS;
  const catSet = new Set(Array.isArray(r.categories) ? r.categories : []);
  const categories = CATEGORY_VALUES.filter((c) => catSet.has(c));

  return {
    dataset,
    collapse,
    granularity,
    maskTandemRepeats,
    homopolymerThreshold,
    columns,
    dropFlags,
    minReads: Math.floor(clampNum(r.minReads, 0, 0, 1_000_000)),
    minSharePct: clampNum(r.minSharePct, 0, 0, isAlleles ? 100 : 50),
    minLocusReads: Math.floor(clampNum(r.minLocusReads, 0, 0, 1_000_000)),
    keepJunction: Boolean(r.keepJunction),
    keepLowScore: Boolean(r.keepLowScore),
    dropUncollapsedStutter,
    minAlnIdentityPct: optNum(r.minAlnIdentityPct, 0, 100),
    minAlnScore: optNum(r.minAlnScore, -10000, 100000),
    maxLog10Tail: optNum(r.maxLog10Tail, -1000, 0),
    maxChimeraScore: optNum(r.maxChimeraScore, 0, 1000),
    maxCrosstalkP: optNum(r.maxCrosstalkP, 0, 1),
    maxPlateMatchPct: optNum(r.maxPlateMatchPct, 0, 100),
    maxDamageDelta: optNum(r.maxDamageDelta, 0, 1000),
    maxSingleReadRatio: optNum(r.maxSingleReadRatio, 0, 1000),
    maxStutterRate: optNum(r.maxStutterRate, 0, 1),
    resistanceFormat: isAlleles ? "summary" : pickEnum(r.resistanceFormat, RESISTANCE_EXPORT_FORMATS, dRes.resistanceFormat),
    overlapResolution: isAlleles ? dRes.overlapResolution : pickEnum(r.overlapResolution, OVERLAP_VALUES, dRes.overlapResolution),
    upstreamFsHandling: isAlleles ? dRes.upstreamFsHandling : pickEnum(r.upstreamFsHandling, UPSTREAM_FS_VALUES, dRes.upstreamFsHandling),
    structuralVariantHandling: isAlleles
      ? dRes.structuralVariantHandling
      : pickEnum(r.structuralVariantHandling, STRUCTURAL_VALUES, dRes.structuralVariantHandling),
    discordanceAction: isAlleles ? dRes.discordanceAction : pickEnum(r.discordanceAction, DISCORDANCE_VALUES, dRes.discordanceAction),
    wsafDivergenceWarn: isAlleles ? dRes.wsafDivergenceWarn : optNumWithDefault(r.wsafDivergenceWarn, dRes.wsafDivergenceWarn, 0, 1),
    pigeonholeMinCis: isAlleles ? dRes.pigeonholeMinCis : optNumWithDefault(r.pigeonholeMinCis, dRes.pigeonholeMinCis, 0, 1),
    profileDenominator: isAlleles ? dRes.profileDenominator : pickEnum(r.profileDenominator, DENOM_VALUES, dRes.profileDenominator),
    cohortScope: isAlleles ? dRes.cohortScope : pickEnum(r.cohortScope, COHORT_VALUES, dRes.cohortScope),
    mixedConvention: isAlleles ? dRes.mixedConvention : pickEnum(r.mixedConvention, MIXED_VALUES, dRes.mixedConvention),
    categories: isAlleles || categories.length === 0 ? [...dRes.categories] : categories,
    resistanceLink: isAlleles ? null : normalizeResistanceLink(r.resistanceLink),
  };
}

export interface ResistanceExportSeed {
  source: "resistance-tab";
  /** Effective Resistance settings, including any unsaved working edits. */
  settings: ResistanceFilterSettings;
  profileId: string;
  profileName: string;
  modified: boolean;
  scope: "default" | "run";
  fingerprint?: string;
  resistanceFormat?: ResistanceExportOutputFormat;
  groupBy?: string | null;
}

function overlayResistanceFilterSettings(
  base: ExportProfileSettings,
  rs: ResistanceFilterSettings,
  link: ResistanceProfileLink | null,
  format?: ResistanceExportOutputFormat
): ExportProfileSettings {
  return normalizeExportSettings({
    ...base,
    dataset: "resistance",
    collapse: "core",
    granularity: "collapsed",
    dropUncollapsedStutter: false,
    keepLowScore: false,
    columns:
      base.dataset === "resistance"
        ? base.columns.map((c) => ({ ...c }))
        : DEFAULT_RESISTANCE_COLUMNS.map((c) => ({ ...c })),
    minReads: rs.minReads,
    minSharePct: rs.minSharePct,
    minLocusReads: rs.minLocusReads,
    dropFlags: [...rs.dropFlags],
    keepJunction: rs.keepJunction,
    minAlnIdentityPct: rs.minAlnIdentityPct,
    minAlnScore: rs.minAlnScore,
    maxLog10Tail: rs.maxLog10Tail,
    maxChimeraScore: rs.maxChimeraScore,
    maxCrosstalkP: rs.maxCrosstalkP,
    maxPlateMatchPct: rs.maxPlateMatchPct,
    maxDamageDelta: rs.maxDamageDelta,
    maxSingleReadRatio: rs.maxSingleReadRatio,
    maxStutterRate: rs.maxStutterRate,
    resistanceFormat: format ?? base.resistanceFormat,
    overlapResolution: rs.overlapResolution,
    upstreamFsHandling: rs.upstreamFsHandling,
    structuralVariantHandling: rs.structuralVariantHandling,
    discordanceAction: rs.discordanceAction,
    wsafDivergenceWarn: rs.wsafDivergenceWarn,
    pigeonholeMinCis: rs.pigeonholeMinCis,
    profileDenominator: rs.profileDenominator,
    cohortScope: rs.cohortScope,
    mixedConvention: rs.mixedConvention,
    categories: [...rs.categories],
    resistanceLink: link,
  });
}

/**
 * Resolves a linked resistance export profile against the live Resistance profile list.
 * When the linked profile still exists, its current calling & aggregation settings overlay
 * the export settings (while keeping Export Studio's columns and output format).
 * When the linked profile was deleted, the embedded snapshot is used and `orphaned: true`.
 */
export function resolveLinkedExportSettings(
  settings: ExportProfileSettings,
  resistanceProfiles: readonly ResistanceProfile[]
): { settings: ExportProfileSettings; linkedProfile: ResistanceProfile | null; orphaned: boolean } {
  const norm = normalizeExportSettings(settings);
  if (norm.dataset !== "resistance" || !norm.resistanceLink) {
    return { settings: norm, linkedProfile: null, orphaned: false };
  }
  const live = resistanceProfiles.find((p) => p.id === norm.resistanceLink!.profileId) ?? null;
  if (!live) {
    return { settings: norm, linkedProfile: null, orphaned: true };
  }
  return {
    settings: overlayResistanceFilterSettings(norm, live.settings, { profileId: live.id, profileName: live.name }),
    linkedProfile: live,
    orphaned: false,
  };
}

/**
 * Computes the initial profile and draft settings when opening Export Studio:
 * - Seeded from Resistance tab → opens in Linked mode on `dataset: "resistance"` with active settings.
 * - `aa_calls`-only run (`!hasRichOutputs && hasAaCalls`) → defaults away from allele profiles onto
 *   `builtin:resistance-summary`.
 * - Otherwise selects `initialProfileId` and resolves any linked Resistance profile.
 */
export function resolveInitialExportDraft(params: {
  profiles: readonly ExportProfile[];
  initialProfileId: string;
  hasRichOutputs: boolean;
  hasAaCalls: boolean;
  resistanceProfiles?: readonly ResistanceProfile[];
  seed?: ResistanceExportSeed | null;
}): { profile: ExportProfile; settings: ExportProfileSettings } {
  const resSummary =
    params.profiles.find((p) => p.id === "builtin:resistance-summary") ??
    BUILTIN_EXPORT_PROFILES.find((p) => p.id === "builtin:resistance-summary")!;
  if (params.seed) {
    const fmt = params.seed.resistanceFormat ?? "summary";
    const matchingBuiltin =
      fmt === "resmarker"
        ? params.profiles.find((p) => p.id === "builtin:mad4hatter-resmarker")
        : fmt === "resmarker_mhap"
          ? params.profiles.find((p) => p.id === "builtin:mad4hatter-resmarker-mhap")
          : resSummary;
    const baseProfile = matchingBuiltin ?? resSummary;
    return {
      profile: baseProfile,
      settings: overlayResistanceFilterSettings(
        baseProfile.settings,
        params.seed.settings,
        { profileId: params.seed.profileId, profileName: params.seed.profileName },
        fmt
      ),
    };
  }

  let profile =
    params.profiles.find((p) => p.id === params.initialProfileId) ??
    params.profiles[0] ??
    BUILTIN_EXPORT_PROFILES[0]!;
  if (!params.hasRichOutputs && params.hasAaCalls && profile.settings.dataset === "alleles") {
    profile = resSummary;
  } else if (params.hasRichOutputs && !params.hasAaCalls && profile.settings.dataset === "resistance") {
    profile = params.profiles.find((p) => p.settings.dataset === "alleles") ?? BUILTIN_EXPORT_PROFILES[0]!;
  }
  const resolved = resolveLinkedExportSettings(profile.settings, params.resistanceProfiles ?? []);
  return { profile, settings: resolved.settings };
}

function sameOptNum(a: number | null, b: number | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return Math.abs(a - b) < 1e-9;
}

function sameLink(a: ResistanceProfileLink | null, b: ResistanceProfileLink | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return a.profileId === b.profileId;
}

export function columnsEqual(a: ExportColumnSpec[], b: ExportColumnSpec[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((c, i) => c.source === b[i]?.source && (c.header ?? "") === (b[i]?.header ?? ""));
}

export function exportSettingsEqual(a: ExportProfileSettings, b: ExportProfileSettings): boolean {
  if (
    a.dataset !== b.dataset ||
    a.collapse !== b.collapse ||
    (a.dataset === "alleles" && a.granularity !== b.granularity) ||
    a.maskTandemRepeats !== b.maskTandemRepeats ||
    !sameOptNum(a.homopolymerThreshold, b.homopolymerThreshold) ||
    a.minReads !== b.minReads ||
    Math.abs(a.minSharePct - b.minSharePct) > 1e-6 ||
    a.minLocusReads !== b.minLocusReads ||
    a.keepJunction !== b.keepJunction ||
    a.keepLowScore !== b.keepLowScore ||
    a.dropUncollapsedStutter !== b.dropUncollapsedStutter ||
    !sameOptNum(a.minAlnIdentityPct, b.minAlnIdentityPct) ||
    !sameOptNum(a.minAlnScore, b.minAlnScore) ||
    !sameOptNum(a.maxLog10Tail, b.maxLog10Tail) ||
    !sameOptNum(a.maxChimeraScore, b.maxChimeraScore) ||
    !sameOptNum(a.maxCrosstalkP, b.maxCrosstalkP) ||
    !sameOptNum(a.maxPlateMatchPct, b.maxPlateMatchPct) ||
    !sameOptNum(a.maxDamageDelta, b.maxDamageDelta) ||
    !sameOptNum(a.maxSingleReadRatio, b.maxSingleReadRatio) ||
    !sameOptNum(a.maxStutterRate, b.maxStutterRate)
  ) {
    return false;
  }
  if (a.dataset === "resistance") {
    if (
      a.resistanceFormat !== b.resistanceFormat ||
      a.overlapResolution !== b.overlapResolution ||
      a.upstreamFsHandling !== b.upstreamFsHandling ||
      a.structuralVariantHandling !== b.structuralVariantHandling ||
      a.discordanceAction !== b.discordanceAction ||
      !sameOptNum(a.wsafDivergenceWarn, b.wsafDivergenceWarn) ||
      !sameOptNum(a.pigeonholeMinCis, b.pigeonholeMinCis) ||
      a.profileDenominator !== b.profileDenominator ||
      a.cohortScope !== b.cohortScope ||
      a.mixedConvention !== b.mixedConvention ||
      a.categories.length !== b.categories.length ||
      !a.categories.every((c, i) => c === b.categories[i]) ||
      !sameLink(a.resistanceLink, b.resistanceLink)
    ) {
      return false;
    }
  }
  const fa = [...a.dropFlags].sort();
  const fb = [...b.dropFlags].sort();
  if (fa.length !== fb.length || !fa.every((v, i) => v === fb[i])) return false;
  return columnsEqual(a.columns, b.columns);
}

export function getAllExportProfiles(store: ExportProfileStore): ExportProfile[] {
  return [...store.customProfiles, ...BUILTIN_EXPORT_PROFILES];
}

export function getActiveExportProfile(store: ExportProfileStore): ExportProfile {
  const all = getAllExportProfiles(store);
  return all.find((p) => p.id === store.activeProfileId) ?? BUILTIN_EXPORT_PROFILES[0]!;
}

export function loadExportProfileStore(): ExportProfileStore {
  const fallback: ExportProfileStore = {
    activeProfileId: BUILTIN_EXPORT_PROFILES[0]!.id,
    customProfiles: [],
  };
  try {
    if (typeof localStorage === "undefined") return fallback;
    let raw = localStorage.getItem(EXPORT_PROFILES_STORAGE_KEY);
    if (!raw) {
      for (const k of LEGACY_STORAGE_KEYS) {
        raw = localStorage.getItem(k);
        if (raw) break;
      }
    }
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<ExportProfileStore>;
    const customProfiles: ExportProfile[] = Array.isArray(parsed.customProfiles)
      ? parsed.customProfiles
          .filter(
            (p): p is ExportProfile =>
              Boolean(p && typeof p.id === "string" && typeof p.name === "string" && p.name.trim().length > 0)
          )
          .map((p) => ({
            id: p.id,
            name: p.name.trim(),
            description: typeof p.description === "string" && p.description.trim() ? p.description.trim() : undefined,
            builtIn: false,
            settings: normalizeExportSettings(p.settings),
          }))
      : [];
    const allIds = new Set([...customProfiles.map((p) => p.id), ...BUILTIN_EXPORT_PROFILES.map((p) => p.id)]);
    const activeProfileId =
      typeof parsed.activeProfileId === "string" && allIds.has(parsed.activeProfileId)
        ? parsed.activeProfileId
        : BUILTIN_EXPORT_PROFILES[0]!.id;
    return { activeProfileId, customProfiles };
  } catch {
    return fallback;
  }
}

export function saveExportProfileStore(store: ExportProfileStore): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(EXPORT_PROFILES_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore quota/storage errors in restricted environments
  }
}

export function createCustomExportProfile(
  name: string,
  settings: ExportProfileSettings,
  description?: string
): ExportProfile {
  const id = `custom:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  return {
    id,
    name: name.trim() || "Custom Export",
    description: description?.trim() || undefined,
    builtIn: false,
    settings: normalizeExportSettings(settings),
  };
}

export function exportSettingsToProjectOptions(settings: ExportProfileSettings): ProjectRunOptions {
  const norm = normalizeExportSettings(settings);
  const allowedAlnStatus: string[] = ["ok"];
  if (norm.keepJunction) allowedAlnStatus.push("junction");
  if (norm.keepLowScore) {
    allowedAlnStatus.push("low_score", "junction_unaligned", "unalignable", "no_reference");
  }
  const base: ProjectRunOptions = {
    dataset: norm.dataset,
    collapse: norm.collapse,
    allowedAlnStatus,
    dropFlags: [...norm.dropFlags].sort(),
    dropUncollapsedStutter: norm.dropUncollapsedStutter,
    minReads: norm.minReads,
    minShare: roundShare(norm.minSharePct / 100),
    minLocusReads: norm.minLocusReads,
    minAlnIdentity: norm.minAlnIdentityPct != null ? roundShare(norm.minAlnIdentityPct / 100) : null,
    minAlnScore: norm.minAlnScore,
    maxLog10Tail: norm.maxLog10Tail,
    maxChimeraScore: norm.maxChimeraScore,
    maxCrosstalkP: norm.maxCrosstalkP,
    maxPlateMatchFrac: norm.maxPlateMatchPct != null ? roundShare(norm.maxPlateMatchPct / 100) : null,
    maxDamageDelta: norm.maxDamageDelta,
    maxSingleReadRatio: norm.maxSingleReadRatio,
    maxStutterRate: norm.maxStutterRate,
    maskTandemRepeats: norm.maskTandemRepeats,
    homopolymerThreshold: norm.homopolymerThreshold,
    columns: norm.dataset === "resistance" && norm.resistanceFormat !== "summary" ? undefined : norm.columns,
  };
  if (norm.dataset === "resistance") {
    base.resistanceFormat = norm.resistanceFormat;
    base.overlapResolution = norm.overlapResolution;
    base.upstreamFsHandling = norm.upstreamFsHandling;
    base.structuralVariantHandling = norm.structuralVariantHandling;
    base.discordanceAction = norm.discordanceAction;
    base.wsafDivergenceWarn = norm.wsafDivergenceWarn;
    base.pigeonholeMinCis = norm.pigeonholeMinCis;
    base.profileDenominator = norm.profileDenominator;
    base.categories = [...norm.categories];
  }
  return base;
}

function slugifyProfileName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
}

const RESISTANCE_FORMAT_FILE_SPEC: Record<ResistanceExportOutputFormat, { stem: string; ext: string }> = {
  summary: { stem: "resistance_summary", ext: "tsv" },
  allele_prev: { stem: "resistance_allele_prevalence", ext: "tsv" },
  haplotype_prev: { stem: "resistance_haplotype_prevalence", ext: "tsv" },
  matrix: { stem: "resistance_genotype_matrix", ext: "tsv" },
  resmarker: { stem: "resmarker_table", ext: "txt" },
  resmarker_mhap: { stem: "resmarker_microhaplotype_table", ext: "txt" },
};

export function buildExportProfileFilename(
  runName: string,
  profileName: string,
  settings: ExportProfileSettings,
  isCustomOrModified: boolean,
  fingerprint?: string | null
): string {
  const norm = normalizeExportSettings(settings);
  const slug = slugifyProfileName(profileName);
  if (norm.dataset === "resistance") {
    const spec = RESISTANCE_FORMAT_FILE_SPEC[norm.resistanceFormat];
    const tag = isCustomOrModified && slug ? `_${slug}` : "";
    const fpTag = fingerprint && /^[0-9a-f]{6,16}$/i.test(fingerprint) ? `_${fingerprint.toLowerCase()}` : "";
    return `${runName}_${spec.stem}${tag}${fpTag}.${spec.ext}`;
  }
  if (norm.collapse === "masked") {
    const base = norm.granularity === "uncollapsed" ? "allele_data" : "allele_data_collapsed";
    const tag = isCustomOrModified && slug ? `_${slug}` : "_masked";
    return `${runName}_${base}${tag}.txt`;
  }
  const tag = isCustomOrModified && slug ? slug : `${norm.collapse}${norm.granularity === "uncollapsed" ? "_uncollapsed" : ""}`;
  return `${runName}_alleles_${tag}.tsv`;
}

const RESISTANCE_FORMAT_SUMMARY_LABEL: Record<ResistanceExportOutputFormat, string | null> = {
  summary: null,
  allele_prev: "Allele prevalence",
  haplotype_prev: "Haplotypes & profiles",
  matrix: "Genotype matrix",
  resmarker: "MAD4HatTeR resmarker",
  resmarker_mhap: "MAD4HatTeR microhap",
};

export function summarizeExportSettings(settings: ExportProfileSettings): string {
  const norm = normalizeExportSettings(settings);
  const parts: string[] = [];
  if (norm.dataset === "alleles") {
    if (norm.collapse === "masked") {
      const mParts: string[] = [];
      if (norm.maskTandemRepeats) mParts.push("TRF");
      if (norm.homopolymerThreshold) mParts.push(`HP>${norm.homopolymerThreshold}`);
      const mLabel = mParts.length > 0 ? `Masked (${mParts.join("+")})` : "Masked";
      parts.push(norm.granularity === "uncollapsed" ? `${mLabel} uncollapsed` : mLabel);
    } else if (norm.collapse === "core") {
      parts.push(norm.granularity === "uncollapsed" ? "Core (uncollapsed)" : "Core");
    } else {
      parts.push("Exact");
    }
    parts.push(`${norm.columns.length} cols`);
  } else {
    const fmtLabel = RESISTANCE_FORMAT_SUMMARY_LABEL[norm.resistanceFormat];
    if (fmtLabel) parts.push(fmtLabel);
    else parts.push(`${norm.columns.length} cols`);
    if (norm.resistanceLink) parts.push(`linked: ${norm.resistanceLink.profileName}`);
  }
  if (norm.minReads > 0) parts.push(`≥${norm.minReads} reads`);
  if (norm.minSharePct > 0) parts.push(`≥${norm.minSharePct}%`);
  if (norm.minLocusReads > 0) parts.push(`locus ≥${norm.minLocusReads}`);
  const metricCount = [
    norm.minAlnIdentityPct,
    norm.minAlnScore,
    norm.maxLog10Tail,
    norm.maxChimeraScore,
    norm.maxCrosstalkP,
    norm.maxPlateMatchPct,
    norm.maxDamageDelta,
    norm.maxSingleReadRatio,
    norm.maxStutterRate,
  ].filter((x) => x !== null).length;
  if (metricCount > 0) {
    parts.push(`${metricCount} metric ${metricCount === 1 ? "cutoff" : "cutoffs"}`);
  }
  if (norm.dropFlags.length > 0) {
    parts.push(`−${norm.dropFlags.length} ${norm.dropFlags.length === 1 ? "flag" : "flags"}`);
  }
  if (norm.keepJunction) parts.push("+junction");
  return parts.join(" · ");
}
