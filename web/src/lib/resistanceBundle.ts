/**
 * TypeScript mirror of the Rust `ResistanceBundle` JSON (`src/annotate/resistance.rs`) returned by
 * `project_resistance_bundle_wasm`, plus its optional universe / cohort inputs.
 */
export type CallStatus = "WT" | "SYN" | "MUT" | "POLY_MUT" | "MIXED" | "ARTEFACT" | "NO_CALL";
export type ConcordanceState = "single_target" | "concordant" | "partial" | "discordant" | "na";
export type ProfileState = "CONFIRMED" | "POSSIBLE" | "ABSENT" | "INCOMPLETE";

export interface ResistanceCall {
  sample: string;
  gene: string;
  gene_id: string;
  plasmodb_id: string;
  aa_position: number;
  ref_aa: string;
  sensitive_aa: string;
  genotype: string;
  status: CallStatus;
  aa_counts: string;
  allele_freqs: Record<string, number>;
  allele_reads: Record<string, number>;
  total_reads: number;
  artefact_reads: number;
  no_call_reads: number;
  pre_filter_reads: number;
  mutant_wsaf: number | null;
  n_targets: number;
  targets: string[];
  concordant: boolean;
  concordance: ConcordanceState;
  max_delta_wsaf: number | null;
  wsaf_divergent: boolean;
  no_call_reason: string;
  target_breakdown: string;
  flags: string[];
  category: string;
  group: string;
  tier: string;
}

export interface PhasedWindowCall {
  sample: string;
  window_id: string;
  label: string;
  gene: string;
  gene_id: string;
  positions: number[];
  sensitive_haplotype: string;
  status: CallStatus;
  haplotypes: Record<string, number>;
  haplotype_reads: Record<string, number>;
  haplotype_labels: Record<string, string>;
  top_haplotype: string;
  total_reads: number;
  artefact_reads: number;
  no_call_reads: number;
  pre_filter_reads: number;
  mutant_wsaf: number | null;
  n_targets: number;
  targets: string[];
  concordance: ConcordanceState;
  concordant: boolean;
  max_delta_wsaf: number | null;
  wsaf_divergent: boolean;
  no_call_reason: string;
  target_breakdown: string;
  flags: string[];
}

export interface SampleProfileCall {
  sample: string;
  profile_id: string;
  label: string;
  drug_group: string;
  kind: string;
  state: ProfileState;
  phasing_basis: string;
  is_complete: boolean;
  w_min_cis: number | null;
  w_max_cis: number | null;
  n_units: number;
  n_mixed_units: number;
  missing_units: string[];
  component_wsafs: Record<string, number | null>;
  flags: string[];
}

export interface AllelePrevalenceRow {
  stratum_key: string;
  stratum_value: string;
  gene: string;
  gene_id: string;
  plasmodb_id: string;
  aa_position: number;
  variant: string;
  ref_aa: string;
  sensitive_aa: string;
  allele: string;
  allele_role: string;
  category: string;
  group: string;
  tier: string;
  direction: string;
  n_eligible: number;
  n_genotyped: number;
  n_artefact: number;
  n_no_call: number;
  call_rate: number | null;
  k_any: number;
  prev_any: number | null;
  any_lo: number | null;
  any_hi: number | null;
  k_pure: number;
  prev_pure: number | null;
  pure_lo: number | null;
  pure_hi: number | null;
  k_mixed: number;
  prev_mixed: number | null;
  k_other: number;
  k_wt: number;
  n_single: number;
  k_pure_single: number;
  prev_excl_mix: number | null;
  excl_lo: number | null;
  excl_hi: number | null;
  mean_wsaf: number | null;
  n_mono: number;
  monoclonal_freq: number | null;
  monoclonal_rule: string;
  median_depth: number | null;
  discordant_n: number;
}

export interface HaplotypePrevalenceRow {
  stratum_key: string;
  stratum_value: string;
  haplotype_kind: string;
  group_id: string;
  label: string;
  group: string;
  loci: string;
  haplotype: string;
  is_sensitive: boolean;
  n_eligible: number;
  n_complete: number;
  n_confirmed: number;
  n_confirmed_partial: number;
  n_possible: number;
  n_absent: number;
  n_absent_partial: number;
  n_incomplete: number;
  prev_lower: number | null;
  lower_lo: number | null;
  lower_hi: number | null;
  prev_upper: number | null;
  upper_lo: number | null;
  upper_hi: number | null;
  mean_wsaf: number | null;
  denominator_rule: string;
  pigeonhole_min_cis: number | null;
}

export interface NovelVariantCall {
  sample: string;
  gene: string;
  gene_id: string;
  aa_position: number;
  ref_codon: string;
  codon: string;
  ref_aa: string;
  sensitive_aa: string;
  aa: string;
  effect: string;
  sensitive_effect: string;
  target: string;
  reads: number;
  share: number;
  category: string;
  group: string;
  in_k13_propeller: boolean;
  in_positive_control: boolean;
  flags: string[];
}

export interface ControlValidationRow {
  sample: string;
  strain: string;
  kind: string;
  target_key: string;
  expected: string;
  observed: string;
  status: string;
  verdict: string;
  total_reads: number;
}

export interface NegativeControlLeak {
  sample: string;
  gene: string;
  aa_position: number;
  genotype: string;
  status: CallStatus;
  total_reads: number;
}

/** Rust `ExportReport` (read accounting). Kept local so worker code doesn't import `runner.ts`. */
export interface ResistanceReport {
  input_rows: number;
  dropped_aln_status: number;
  dropped_by_flag: Record<string, number>;
  dropped_by_metric?: Record<string, number>;
  dropped_reads_by_bucket?: Record<string, number>;
  surviving_pre_collapse_rows: number;
  collapsed_rows: number;
  dropped_min_reads: number;
  dropped_min_share: number;
  dropped_min_locus_reads: number;
  output_rows: number;
  unknown_flags: Record<string, number>;
}

export interface ResistanceBundle {
  schema_version: number;
  catalog_version: number;
  calls: ResistanceCall[];
  phased_windows: PhasedWindowCall[];
  sample_profiles: SampleProfileCall[];
  allele_prevalence: AllelePrevalenceRow[];
  haplotype_prevalence: HaplotypePrevalenceRow[];
  novel_variants: NovelVariantCall[];
  control_validations: ControlValidationRow[];
  negative_control_leaks: NegativeControlLeak[];
  report: ResistanceReport;
}

/** Rust `ResistanceUniverse`: emit one row per (sample, marker) even when uncovered or filtered. */
export interface ResistanceUniverse {
  samples: string[];
  markers: Array<{
    gene: string;
    gene_id: string;
    aa_position: number;
    ref_aa?: string | null;
    sensitive_aa?: string | null;
  }>;
}

/** Rust `SampleContextEntry`. */
export interface ResistanceSampleContext {
  role?: "clinical" | "positive" | "negative" | null;
  strain?: string | null;
  qc_pass?: boolean | null;
  qc_status?: "pass" | "warn" | "fail" | null;
  brushed?: boolean | null;
  plate?: string | null;
  well?: string | null;
  project?: string | null;
  attributes?: Record<string, string>;
  coi?: number | null;
}

/** Rust `CohortConfig`. */
export interface ResistanceCohortConfig {
  samples: Record<string, ResistanceSampleContext>;
  stratify_by?: string | null;
  exclude_qc_fail?: boolean | null;
  controls?: "separate" | "include" | null;
  scope?: "all" | "brushed" | null;
}

/** Formats accepted by `project_resistance_export_wasm`. */
export type ResistanceExportFormat =
  | "summary"
  | "allele_prev"
  | "haplotype_prev"
  | "sample_profiles"
  | "matrix"
  | "wsaf_matrix"
  | "novel"
  | "resmarker"
  | "resmarker_mhap";
