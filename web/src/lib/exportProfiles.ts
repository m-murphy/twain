import type { ExportColumnSpec, ProjectRunOptions } from "../engine/runner";

export type ExportDatasetId = "alleles" | "resistance";
export type ExportCollapseId = "core" | "exact" | "masked";
export type ExportGranularity = "collapsed" | "uncollapsed";

export interface ColumnCatalogEntry {
  source: string;
  label: string;
  group: "Core" | "Sequence & Variants" | "Alignment & Support" | "Artifact Scores" | "Resistance";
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
  { source: "gene_id", label: "gene_id", group: "Resistance", detail: "PlasmoDB gene identifier." },
  { source: "aa_position", label: "aa_position", group: "Resistance", detail: "1-based amino-acid codon position." },
  { source: "ref_aa", label: "ref_aa", group: "Resistance", detail: "3D7 reference amino acid." },
  { source: "sensitive_aa", label: "sensitive_aa", group: "Resistance", detail: "Drug-sensitive baseline amino acid (e.g. A at dhps 437)." },
  { source: "genotype", label: "genotype", group: "Resistance", detail: "Formatted call (e.g. K76T, K76K/T, C580, NA)." },
  { source: "status", label: "status", group: "Resistance", detail: "Call category: WT, SYN, MUT, MIXED, FS, INDEL, or NO_CALL." },
  { source: "aa_counts", label: "aa_counts", group: "Resistance", detail: "Per-amino-acid read counts (e.g. K:60;T:40)." },
  { source: "total_reads", label: "total_reads", group: "Resistance", detail: "Total surviving genotyped reads across targets." },
  { source: "no_call_reads", label: "no_call_reads", group: "Resistance", detail: "Reads failing codon resolution or depth thresholds." },
  { source: "mutant_wsaf", label: "mutant_wsaf", group: "Resistance", detail: "Within-sample non-sensitive allele frequency (0–1)." },
  { source: "n_targets", label: "n_targets", group: "Resistance", detail: "Number of amplicon targets supporting the call." },
  { source: "targets", label: "targets", group: "Resistance", detail: "Amplicon target names (;-joined)." },
  { source: "concordant", label: "concordant", group: "Resistance", detail: "Whether overlapping targets agree on the surviving amino-acid set." },
  { source: "flags", label: "flags", group: "Resistance", detail: "Surviving caller flags and upstream_fs indicator." },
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

export const DEFAULT_RESISTANCE_COLUMNS: ExportColumnSpec[] = RESISTANCE_COLUMN_CATALOG.map((c) => ({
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
  { source: "concordant" },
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
  /** Percentage 0..100 (converted to 0..1 fraction for Rust FilterPolicy). */
  minSharePct: number;
  minLocusReads: number;
  keepJunction: boolean;
  /** Also include `low_score`, `junction_unaligned`, `unalignable`, and `no_reference` alignments. */
  keepLowScore: boolean;
  /** In Core / Masked mode, drop `stutter`-flagged rows that don't merge into any non-stutter allele. */
  dropUncollapsedStutter: boolean;
  /** Optional quantitative pre-collapse thresholds (allele dataset only). */
  minAlnIdentityPct: number | null; // 0..100
  minAlnScore: number | null;
  maxLog10Tail: number | null; // negative number, e.g. -10
  maxChimeraScore: number | null; // default flag fires > 0
  maxCrosstalkP: number | null; // default flag fires > 0.001
  maxPlateMatchPct: number | null; // 0..100, default flag fires >= 80
  maxDamageDelta: number | null; // default flag fires >= 0.5
  maxSingleReadRatio: number | null; // default flag fires > 2.0
  maxStutterRate: number | null;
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
      "Per-sample, per-codon resistance genotypes (WT/MUT/MIXED/NO_CALL), mutant WSAF, and multi-target concordance.",
    builtIn: true,
    settings: {
      ...DEFAULT_EXPORT_SETTINGS,
      dataset: "resistance",
      collapse: "core",
      granularity: "collapsed",
      dropUncollapsedStutter: false,
      columns: DEFAULT_RESISTANCE_COLUMNS.map((c) => ({ ...c })),
      dropFlags: ["chimera", "cross_talk"],
    },
  },
];

const STORAGE_KEY = "twain-export-profiles-v3";
const LEGACY_STORAGE_KEYS = ["twain-export-profiles-v2", "twain-export-profiles-v1"];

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

export function columnCatalogFor(
  dataset: ExportDatasetId,
  collapse: ExportCollapseId = "masked"
): ColumnCatalogEntry[] {
  if (dataset === "resistance") return RESISTANCE_COLUMN_CATALOG;
  if (collapse === "masked") return ALLELE_COLUMN_CATALOG;
  return ALLELE_COLUMN_CATALOG.filter(
    (c) => c.source !== "asv_masked" && c.source !== "pseudocigar_masked"
  );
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
    if (!valid.has(src) || seen.has(src)) continue;
    seen.add(src);
    const cleanHeader = typeof hdr === "string" && hdr.trim() && hdr.trim() !== src ? hdr.trim() : undefined;
    out.push(cleanHeader ? { source: src, header: cleanHeader } : { source: src });
  }
  return out.length > 0 ? out : defaultColumnsFor(dataset, collapse, granularity);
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

  return {
    dataset,
    collapse,
    granularity,
    maskTandemRepeats,
    homopolymerThreshold,
    columns,
    dropFlags,
    minReads: Math.floor(clampNum(r.minReads, 0, 0, 1_000_000)),
    minSharePct: clampNum(r.minSharePct, 0, 0, 100),
    minLocusReads: Math.floor(clampNum(r.minLocusReads, 0, 0, 1_000_000)),
    keepJunction: Boolean(r.keepJunction),
    keepLowScore: Boolean(r.keepLowScore),
    dropUncollapsedStutter,
    minAlnIdentityPct: isAlleles ? optNum(r.minAlnIdentityPct, 0, 100) : null,
    minAlnScore: isAlleles ? optNum(r.minAlnScore, -10000, 100000) : null,
    maxLog10Tail: isAlleles ? optNum(r.maxLog10Tail, -1000, 0) : null,
    maxChimeraScore: isAlleles ? optNum(r.maxChimeraScore, 0, 1000) : null,
    maxCrosstalkP: isAlleles ? optNum(r.maxCrosstalkP, 0, 1) : null,
    maxPlateMatchPct: isAlleles ? optNum(r.maxPlateMatchPct, 0, 100) : null,
    maxDamageDelta: isAlleles ? optNum(r.maxDamageDelta, 0, 1000) : null,
    maxSingleReadRatio: isAlleles ? optNum(r.maxSingleReadRatio, 0, 1000) : null,
    maxStutterRate: isAlleles ? optNum(r.maxStutterRate, 0, 1) : null,
  };
}

function sameOptNum(a: number | null, b: number | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return Math.abs(a - b) < 1e-9;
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
    let raw = localStorage.getItem(STORAGE_KEY);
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
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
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
  return {
    dataset: norm.dataset,
    collapse: norm.collapse,
    allowedAlnStatus,
    dropFlags: [...norm.dropFlags].sort(),
    dropUncollapsedStutter: norm.dropUncollapsedStutter,
    minReads: norm.minReads,
    minShare: norm.minSharePct / 100,
    minLocusReads: norm.minLocusReads,
    minAlnIdentity: norm.minAlnIdentityPct != null ? norm.minAlnIdentityPct / 100 : null,
    minAlnScore: norm.minAlnScore,
    maxLog10Tail: norm.maxLog10Tail,
    maxChimeraScore: norm.maxChimeraScore,
    maxCrosstalkP: norm.maxCrosstalkP,
    maxPlateMatchFrac: norm.maxPlateMatchPct != null ? norm.maxPlateMatchPct / 100 : null,
    maxDamageDelta: norm.maxDamageDelta,
    maxSingleReadRatio: norm.maxSingleReadRatio,
    maxStutterRate: norm.maxStutterRate,
    maskTandemRepeats: norm.maskTandemRepeats,
    homopolymerThreshold: norm.homopolymerThreshold,
    columns: norm.columns,
  };
}

function slugifyProfileName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
}

export function buildExportProfileFilename(
  runName: string,
  profileName: string,
  settings: ExportProfileSettings,
  isCustomOrModified: boolean
): string {
  const norm = normalizeExportSettings(settings);
  const slug = slugifyProfileName(profileName);
  if (norm.dataset === "resistance") {
    const tag = isCustomOrModified && slug ? `_${slug}` : "";
    return `${runName}_resistance_summary${tag}.tsv`;
  }
  if (norm.collapse === "masked") {
    const base = norm.granularity === "uncollapsed" ? "allele_data" : "allele_data_collapsed";
    const tag = isCustomOrModified && slug ? `_${slug}` : "_masked";
    return `${runName}_${base}${tag}.txt`;
  }
  const tag = isCustomOrModified && slug ? slug : `${norm.collapse}${norm.granularity === "uncollapsed" ? "_uncollapsed" : ""}`;
  return `${runName}_alleles_${tag}.tsv`;
}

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
  }
  parts.push(`${norm.columns.length} cols`);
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
