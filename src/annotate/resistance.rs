//! Unified Rust resistance projection engine (`project_resistance_bundle`).
//!
//! Single source of truth shared by the Resistance tab (WASM), Export Studio (WASM), and CLI
//! (`twain export --table resistance`). Computes:
//! - Per-target read classification, thresholding, overlap resolution (`sum_reads`,
//!   `equal_target_weight`, `max_depth_target`), 5-state `concordance`, `NO_CALL` reasons,
//!   and exact read accounting (`pre_filter_reads = total_reads + artefact_reads + no_call_reads`).
//! - Curated physically phased within-amplicon windows (deduplicated across overlapping targets,
//!   baseline-anchored, chimera/flag/metric/threshold-filtered, plus dynamic `k13_cis_double`).
//! - Honest 4-state cross-amplicon multi-locus profiles (`CONFIRMED`, `POSSIBLE`, `ABSENT`,
//!   `INCOMPLETE`) and OR rollups (`k13_who_validated_any`, `k13_who_candidate_any`, `crt_ppq_any`).
//! - Per-allele prevalence with Wilson 95% CIs, naive allele frequencies, filtered novel CDS
//!   variants, control strain expected-vs-observed validation, and deterministic TSV formatters.

use crate::annotate::aa::{compute_sensitive_effect, default_sensitive_aa};
use crate::annotate::catalog::{
    bundled_catalog, ClinicalTier, DrugGroup, MarkerCategory, ProfileKind, ResistanceCatalog,
    SelectiveDirection,
};
use crate::annotate::project::{
    cell, check_metric_thresholds, opt_cell, parse_flag_tokens, parse_opt_f64,
    write_header_from_specs, ColumnSpec, DiscordanceAction, ExportReport, FilterPolicy,
    OverlapStrategy, ProfileDenominator, RowMetricValues, StructuralVariantHandling,
    UpstreamFsHandling, KNOWN_FLAGS,
};
use crate::annotate::v1::{column_named, read_tsv_str};
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt::Write as _;

pub const RESISTANCE_BUNDLE_SCHEMA_VERSION: u32 = 2;

/// `resistance_summary.tsv` v2 header: exact 16 legacy columns + 8 appended v2 columns.
pub const RESISTANCE_SUMMARY_V2_HEADER: &str = "sample\tgene\tgene_id\taa_position\tref_aa\t\
    sensitive_aa\tgenotype\tstatus\taa_counts\ttotal_reads\tno_call_reads\tmutant_wsaf\t\
    n_targets\ttargets\tconcordant\tflags\t\
    no_call_reason\tconcordance\tmax_delta_wsaf\tartefact_reads\ttarget_breakdown\tcategory\tgroup\ttier\n";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum CallStatus {
    Wt,
    Syn,
    Mut,
    PolyMut,
    Mixed,
    Artefact,
    NoCall,
}

impl CallStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Wt => "WT",
            Self::Syn => "SYN",
            Self::Mut => "MUT",
            Self::PolyMut => "POLY_MUT",
            Self::Mixed => "MIXED",
            Self::Artefact => "ARTEFACT",
            Self::NoCall => "NO_CALL",
        }
    }

    pub fn is_genotyped(self) -> bool {
        matches!(self, Self::Wt | Self::Syn | Self::Mut | Self::PolyMut | Self::Mixed)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConcordanceState {
    SingleTarget,
    Concordant,
    Partial,
    Discordant,
    Na,
}

impl ConcordanceState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SingleTarget => "single_target",
            Self::Concordant => "concordant",
            Self::Partial => "partial",
            Self::Discordant => "discordant",
            Self::Na => "na",
        }
    }

    /// Legacy boolean concordance: true for everything except `discordant`.
    pub fn legacy_concordant(self) -> bool {
        self != Self::Discordant
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ProfileState {
    Confirmed,
    Possible,
    Absent,
    Incomplete,
}

impl ProfileState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Confirmed => "CONFIRMED",
            Self::Possible => "POSSIBLE",
            Self::Absent => "ABSENT",
            Self::Incomplete => "INCOMPLETE",
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct UniverseMarker {
    pub gene: String,
    pub gene_id: String,
    pub aa_position: i64,
    pub ref_aa: Option<String>,
    pub sensitive_aa: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ResistanceUniverse {
    pub samples: Vec<String>,
    pub markers: Vec<UniverseMarker>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct SampleContextEntry {
    /// `"clinical"` (default), `"positive"`, or `"negative"`.
    pub role: Option<String>,
    pub strain: Option<String>,
    /// `true` by default when omitted.
    pub qc_pass: Option<bool>,
    /// Optional explicit QC status (`"pass"`, `"warn"`, or `"fail"`), preserving `WARN`
    /// distinctly from `PASS`/`FAIL` in matrix exports.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qc_status: Option<String>,
    /// `true` by default when omitted.
    pub brushed: Option<bool>,
    pub plate: Option<String>,
    pub well: Option<String>,
    pub project: Option<String>,
    /// Arbitrary study metadata attributes (`site`, `district`, `arm`, `day`, etc.).
    pub attributes: BTreeMap<String, String>,
    /// Optional run-level COI estimate for monoclonal frequency computation.
    pub coi: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct CohortConfig {
    pub samples: BTreeMap<String, SampleContextEntry>,
    /// Optional stratification column (`plate`, `project`, or key in `attributes`).
    pub stratify_by: Option<String>,
    /// Exclude samples with `qc_pass == Some(false)` from prevalence denominators (default `true`).
    pub exclude_qc_fail: Option<bool>,
    /// `"separate"` (default: clinical only in prevalence) or `"include"`.
    pub controls: Option<String>,
    /// `"all"` (default) or `"brushed"` (restrict to `brushed == Some(true)`).
    pub scope: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResistanceCall {
    pub sample: String,
    pub gene: String,
    pub gene_id: String,
    pub plasmodb_id: String,
    pub aa_position: i64,
    pub ref_aa: String,
    pub sensitive_aa: String,
    pub genotype: String,
    pub status: CallStatus,
    pub aa_counts: String,
    pub allele_freqs: BTreeMap<String, f64>,
    pub allele_reads: BTreeMap<String, i64>,
    pub total_reads: i64,
    pub artefact_reads: i64,
    pub no_call_reads: i64,
    pub pre_filter_reads: i64,
    pub mutant_wsaf: Option<f64>,
    pub n_targets: usize,
    pub targets: Vec<String>,
    pub concordant: bool,
    pub concordance: ConcordanceState,
    pub max_delta_wsaf: Option<f64>,
    pub wsaf_divergent: bool,
    pub no_call_reason: String,
    pub target_breakdown: String,
    pub flags: Vec<String>,
    pub category: String,
    pub group: String,
    pub tier: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PhasedWindowCall {
    pub sample: String,
    pub window_id: String,
    pub label: String,
    pub gene: String,
    pub gene_id: String,
    pub positions: Vec<i64>,
    pub sensitive_haplotype: String,
    pub status: CallStatus,
    pub haplotypes: BTreeMap<String, f64>,
    pub haplotype_reads: BTreeMap<String, i64>,
    pub haplotype_labels: BTreeMap<String, String>,
    pub top_haplotype: String,
    pub total_reads: i64,
    pub artefact_reads: i64,
    pub no_call_reads: i64,
    pub pre_filter_reads: i64,
    pub mutant_wsaf: Option<f64>,
    pub n_targets: usize,
    pub targets: Vec<String>,
    pub concordance: ConcordanceState,
    pub concordant: bool,
    pub max_delta_wsaf: Option<f64>,
    pub wsaf_divergent: bool,
    pub no_call_reason: String,
    pub target_breakdown: String,
    pub flags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SampleProfileCall {
    pub sample: String,
    pub profile_id: String,
    pub label: String,
    pub drug_group: String,
    pub kind: String,
    pub state: ProfileState,
    pub phasing_basis: String,
    pub is_complete: bool,
    pub w_min_cis: Option<f64>,
    pub w_max_cis: Option<f64>,
    pub n_units: usize,
    pub n_mixed_units: usize,
    pub missing_units: Vec<String>,
    pub component_wsafs: BTreeMap<String, Option<f64>>,
    pub flags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AllelePrevalenceRow {
    pub stratum_key: String,
    pub stratum_value: String,
    pub gene: String,
    pub gene_id: String,
    pub plasmodb_id: String,
    pub aa_position: i64,
    pub variant: String,
    pub ref_aa: String,
    pub sensitive_aa: String,
    pub allele: String,
    pub allele_role: String,
    pub category: String,
    pub group: String,
    pub tier: String,
    pub direction: String,
    pub n_eligible: usize,
    pub n_genotyped: usize,
    pub n_artefact: usize,
    pub n_no_call: usize,
    pub call_rate: Option<f64>,
    pub k_any: usize,
    pub prev_any: Option<f64>,
    pub any_lo: Option<f64>,
    pub any_hi: Option<f64>,
    pub k_pure: usize,
    pub prev_pure: Option<f64>,
    pub pure_lo: Option<f64>,
    pub pure_hi: Option<f64>,
    pub k_mixed: usize,
    pub prev_mixed: Option<f64>,
    pub k_other: usize,
    pub k_wt: usize,
    pub n_single: usize,
    pub k_pure_single: usize,
    pub prev_excl_mix: Option<f64>,
    pub excl_lo: Option<f64>,
    pub excl_hi: Option<f64>,
    pub mean_wsaf: Option<f64>,
    pub n_mono: usize,
    pub monoclonal_freq: Option<f64>,
    pub monoclonal_rule: String,
    pub median_depth: Option<f64>,
    pub discordant_n: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HaplotypePrevalenceRow {
    pub stratum_key: String,
    pub stratum_value: String,
    pub haplotype_kind: String,
    pub group_id: String,
    pub label: String,
    pub group: String,
    pub loci: String,
    pub haplotype: String,
    pub is_sensitive: bool,
    pub n_eligible: usize,
    pub n_complete: usize,
    pub n_confirmed: usize,
    pub n_confirmed_partial: usize,
    pub n_possible: usize,
    pub n_absent: usize,
    pub n_absent_partial: usize,
    pub n_incomplete: usize,
    pub prev_lower: Option<f64>,
    pub lower_lo: Option<f64>,
    pub lower_hi: Option<f64>,
    pub prev_upper: Option<f64>,
    pub upper_lo: Option<f64>,
    pub upper_hi: Option<f64>,
    pub mean_wsaf: Option<f64>,
    pub denominator_rule: String,
    pub pigeonhole_min_cis: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NovelVariantCall {
    pub sample: String,
    pub gene: String,
    pub gene_id: String,
    pub aa_position: i64,
    pub ref_codon: String,
    pub codon: String,
    pub ref_aa: String,
    pub sensitive_aa: String,
    pub aa: String,
    pub effect: String,
    pub sensitive_effect: String,
    pub target: String,
    pub reads: i64,
    pub share: f64,
    pub category: String,
    pub group: String,
    pub in_k13_propeller: bool,
    pub in_positive_control: bool,
    pub flags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ControlValidationRow {
    pub sample: String,
    pub strain: String,
    pub kind: String,
    pub target_key: String,
    pub expected: String,
    pub observed: String,
    pub status: String,
    pub verdict: String,
    pub total_reads: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NegativeControlLeak {
    pub sample: String,
    pub gene: String,
    pub aa_position: i64,
    pub genotype: String,
    pub status: CallStatus,
    pub total_reads: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResistanceBundle {
    pub schema_version: u32,
    pub catalog_version: u32,
    pub calls: Vec<ResistanceCall>,
    pub phased_windows: Vec<PhasedWindowCall>,
    pub sample_profiles: Vec<SampleProfileCall>,
    pub allele_prevalence: Vec<AllelePrevalenceRow>,
    pub haplotype_prevalence: Vec<HaplotypePrevalenceRow>,
    pub novel_variants: Vec<NovelVariantCall>,
    pub control_validations: Vec<ControlValidationRow>,
    pub negative_control_leaks: Vec<NegativeControlLeak>,
    pub report: ExportReport,
}

pub struct ResistanceProjectInput<'a> {
    pub aa_calls_tsv: &'a str,
    pub aa_variants_tsv: Option<&'a str>,
    pub alleles_tsv: Option<&'a str>,
    pub haplotypes_tsv: Option<&'a str>,
    pub catalog: Option<&'a ResistanceCatalog>,
    pub universe: Option<&'a ResistanceUniverse>,
    pub cohort: Option<&'a CohortConfig>,
}

impl<'a> ResistanceProjectInput<'a> {
    pub fn from_aa_calls(aa_calls_tsv: &'a str) -> Self {
        Self {
            aa_calls_tsv,
            aa_variants_tsv: None,
            alleles_tsv: None,
            haplotypes_tsv: None,
            catalog: None,
            universe: None,
            cohort: None,
        }
    }
}

fn marker_category_str(c: MarkerCategory) -> &'static str {
    match c {
        MarkerCategory::DrugResistance => "drug_resistance",
        MarkerCategory::VaccineAntigen => "vaccine_antigen",
        MarkerCategory::Background => "background",
    }
}

fn drug_group_str(g: DrugGroup) -> &'static str {
    match g {
        DrugGroup::Artemisinin => "artemisinin",
        DrugGroup::CqAq => "cq_aq",
        DrugGroup::Lumefantrine => "lumefantrine",
        DrugGroup::Piperaquine => "piperaquine",
        DrugGroup::Sp => "sp",
        DrugGroup::Atovaquone => "atovaquone",
        DrugGroup::VaccineCsp => "vaccine_csp",
        DrugGroup::Background => "background",
    }
}

fn clinical_tier_str(t: ClinicalTier) -> &'static str {
    match t {
        ClinicalTier::WhoValidated => "who_validated",
        ClinicalTier::WhoCandidate => "who_candidate",
        ClinicalTier::Associated => "associated",
        ClinicalTier::Benign => "benign",
        ClinicalTier::Exploratory => "exploratory",
    }
}

#[allow(dead_code)]
fn selective_direction_str(d: SelectiveDirection) -> &'static str {
    match d {
        SelectiveDirection::Resistance => "resistance",
        SelectiveDirection::ReducedSusceptibility => "reduced_susceptibility",
        SelectiveDirection::IncreasedSusceptibility => "increased_susceptibility",
        SelectiveDirection::Neutral => "neutral",
    }
}

fn is_structural_artefact_token(
    catalog: &ResistanceCatalog,
    gene: &str,
    pos: i64,
    aa: &str,
    sens_effect: &str,
) -> bool {
    // Catalog escape hatch: explicitly curated indel alleles are treated as callable amino-acid tokens.
    if catalog.allele(gene, pos, aa).is_some() {
        return false;
    }
    aa == "FS"
        || aa == "*"
        || aa == "-"
        || aa.len() > 1
        || matches!(sens_effect, "frameshift" | "stop" | "codon_indel")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum NoCallReason {
    NoCoverage = 0,
    AlignmentStatus = 1,
    AllFiltered = 2,
    UpstreamFs = 3,
    LowDepth = 4,
}

impl NoCallReason {
    fn as_str(self) -> &'static str {
        match self {
            Self::NoCoverage => "no_coverage",
            Self::AlignmentStatus => "alignment_status",
            Self::AllFiltered => "all_filtered",
            Self::UpstreamFs => "upstream_fs",
            Self::LowDepth => "low_depth",
        }
    }
}

#[derive(Default)]
struct TargetAccum {
    raw_reads: i64,
    status_dropped_reads: i64,
    flag_dropped_reads: i64,
    metric_dropped_reads: i64,
    uncallable_reads: i64,
    upstream_fs_dropped_reads: i64,
    structural_dropped_reads: i64,
    /// Callable amino-acid reads: `aa -> (total_reads, syn_reads, wt_reads)`.
    callable_reads: BTreeMap<String, (i64, i64, i64)>,
    /// Artefact token reads (`FS`, `*`, `-`, multi-AA indel, `FS↑`).
    artefact_reads: BTreeMap<String, i64>,
    flags: BTreeSet<String>,
}

#[derive(Default)]
struct MarkerAccum {
    gene_id: String,
    ref_aa: String,
    sensitive_aa: String,
    targets: BTreeMap<String, TargetAccum>,
}

struct MetricIndex<'a> {
    hap_metrics: HashMap<(&'a str, &'a str), (Option<f64>, Option<f64>)>,
    allele_metrics: HashMap<(&'a str, &'a str, &'a str), RowMetricValues>,
}

impl<'a> MetricIndex<'a> {
    fn build(alleles_tsv: Option<&'a str>, haplotypes_tsv: Option<&'a str>) -> Self {
        let mut hap_metrics: HashMap<(&'a str, &'a str), (Option<f64>, Option<f64>)> = HashMap::new();
        // Store owned strings? We parse via split on raw &str slices so lifetimes borrow directly!
        if let Some(htsv) = haplotypes_tsv {
            let mut lines = htsv.lines();
            if let Some(hdr_line) = lines.next() {
                let hdr: Vec<&str> = hdr_line.trim_end_matches('\r').split('\t').collect();
                let c_loc = hdr.iter().position(|&x| x == "locus");
                let c_id = hdr.iter().position(|&x| x == "hap_id");
                let c_score = hdr.iter().position(|&x| x == "aln_score");
                let c_ident = hdr.iter().position(|&x| x == "aln_identity");
                if let (Some(cl), Some(ci)) = (c_loc, c_id) {
                    for line in lines {
                        let line = line.trim_end_matches('\r');
                        if line.is_empty() {
                            continue;
                        }
                        let cols: Vec<&str> = line.split('\t').collect();
                        let loc = cols.get(cl).copied().unwrap_or("");
                        let id = cols.get(ci).copied().unwrap_or("");
                        if loc.is_empty() || id.is_empty() {
                            continue;
                        }
                        let sc = c_score.and_then(|k| cols.get(k)).and_then(|s| parse_opt_f64(s));
                        let idn = c_ident.and_then(|k| cols.get(k)).and_then(|s| parse_opt_f64(s));
                        hap_metrics.insert((loc, id), (idn, sc));
                    }
                }
            }
        }

        let mut allele_metrics: HashMap<(&'a str, &'a str, &'a str), RowMetricValues> = HashMap::new();
        if let Some(atsv) = alleles_tsv {
            let mut lines = atsv.lines();
            if let Some(hdr_line) = lines.next() {
                let hdr: Vec<&str> = hdr_line.trim_end_matches('\r').split('\t').collect();
                let c_samp = hdr.iter().position(|&x| x == "sample");
                let c_loc = hdr.iter().position(|&x| x == "locus");
                let c_id = hdr.iter().position(|&x| x == "hap_id");
                let c_tail = hdr.iter().position(|&x| x == "log10_tail");
                let c_ch = hdr.iter().position(|&x| x == "chimera_score");
                let c_st = hdr.iter().position(|&x| x == "stutter_rate");
                let c_dd = hdr.iter().position(|&x| x == "damage_delta");
                let c_sr = hdr.iter().position(|&x| x == "single_read_ratio");
                let c_xp = hdr.iter().position(|&x| x == "crosstalk_p");
                let c_pm = hdr.iter().position(|&x| x == "plate_match_frac");
                if let (Some(cs), Some(cl), Some(ci)) = (c_samp, c_loc, c_id) {
                    for line in lines {
                        let line = line.trim_end_matches('\r');
                        if line.is_empty() {
                            continue;
                        }
                        let cols: Vec<&str> = line.split('\t').collect();
                        let sample = cols.get(cs).copied().unwrap_or("");
                        let loc = cols.get(cl).copied().unwrap_or("");
                        let id = cols.get(ci).copied().unwrap_or("");
                        if sample.is_empty() || loc.is_empty() || id.is_empty() {
                            continue;
                        }
                        let (aln_identity, aln_score) =
                            hap_metrics.get(&(loc, id)).copied().unwrap_or((None, None));
                        allele_metrics.insert(
                            (sample, loc, id),
                            RowMetricValues {
                                aln_identity,
                                aln_score,
                                log10_tail: c_tail.and_then(|k| cols.get(k)).and_then(|s| parse_opt_f64(s)),
                                chimera_score: c_ch.and_then(|k| cols.get(k)).and_then(|s| parse_opt_f64(s)),
                                crosstalk_p: c_xp.and_then(|k| cols.get(k)).and_then(|s| parse_opt_f64(s)),
                                plate_match_frac: c_pm.and_then(|k| cols.get(k)).and_then(|s| parse_opt_f64(s)),
                                damage_delta: c_dd.and_then(|k| cols.get(k)).and_then(|s| parse_opt_f64(s)),
                                single_read_ratio: c_sr.and_then(|k| cols.get(k)).and_then(|s| parse_opt_f64(s)),
                                stutter_rate: c_st.and_then(|k| cols.get(k)).and_then(|s| parse_opt_f64(s)),
                            },
                        );
                    }
                }
            }
        }
        Self { hap_metrics, allele_metrics }
    }

    fn lookup(&self, sample: &str, locus: &str, hap_id: &str) -> RowMetricValues {
        if let Some(&v) = self.allele_metrics.get(&(sample, locus, hap_id)) {
            return v;
        }
        let (aln_identity, aln_score) = self.hap_metrics.get(&(locus, hap_id)).copied().unwrap_or((None, None));
        RowMetricValues { aln_identity, aln_score, ..Default::default() }
    }
}

fn marker_category(catalog: &ResistanceCatalog, gene: &str, pos: i64) -> &'static str {
    let cat_m = catalog.marker(gene, pos);
    let cat_g = catalog.genes.iter().find(|g| g.gene.eq_ignore_ascii_case(gene));
    cat_m
        .map(|cm| marker_category_str(cm.category))
        .or_else(|| cat_g.map(|cg| marker_category_str(cg.default_category)))
        .unwrap_or("background")
}

fn marker_max_tier(catalog: &ResistanceCatalog, gene: &str, pos: i64) -> &'static str {
    catalog
        .alleles
        .iter()
        .filter(|a| a.gene.eq_ignore_ascii_case(gene) && a.aa_position == pos)
        .map(|a| a.tier)
        .min()
        .map(clinical_tier_str)
        .unwrap_or(".")
}

struct EvaluatedTarget {
    name: String,
    raw_reads: i64,
    callable: BTreeMap<String, (i64, i64, i64)>,
    artefacts: BTreeMap<String, i64>,
    d_t: i64,
    x_t: i64,
    is_callable: bool,
    is_artefact_only: bool,
    no_call_reason: Option<NoCallReason>,
    flags: BTreeSet<String>,
}

fn evaluate_target(
    name: String,
    mut t: TargetAccum,
    policy: &FilterPolicy,
    report: &mut ExportReport,
) -> EvaluatedTarget {
    let denom_t: i64 =
        t.callable_reads.values().map(|v| v.0).sum::<i64>() + t.artefact_reads.values().sum::<i64>();
    let mut below_threshold_reads: i64 = 0;

    if policy.min_reads > 0 || policy.min_share > 0.0 {
        t.callable_reads.retain(|_, &mut (r, _, _)| {
            let share = if denom_t > 0 { r as f64 / denom_t as f64 } else { 0.0 };
            let ok_r = policy.min_reads == 0 || r >= policy.min_reads;
            let ok_s = policy.min_share <= 0.0 || share >= policy.min_share;
            if !ok_r {
                report.dropped_min_reads += 1;
                below_threshold_reads += r;
            } else if !ok_s {
                report.dropped_min_share += 1;
                below_threshold_reads += r;
            }
            ok_r && ok_s
        });
        t.artefact_reads.retain(|_, &mut r| {
            let share = if denom_t > 0 { r as f64 / denom_t as f64 } else { 0.0 };
            let ok_r = policy.min_reads == 0 || r >= policy.min_reads;
            let ok_s = policy.min_share <= 0.0 || share >= policy.min_share;
            if !ok_r {
                report.dropped_min_reads += 1;
                below_threshold_reads += r;
            } else if !ok_s {
                report.dropped_min_share += 1;
                below_threshold_reads += r;
            }
            ok_r && ok_s
        });
    }
    if below_threshold_reads > 0 {
        *report.dropped_reads_by_bucket.entry("below_threshold".to_string()).or_default() +=
            below_threshold_reads;
    }

    let d_t: i64 = t.callable_reads.values().map(|v| v.0).sum();
    let x_t: i64 = t.artefact_reads.values().sum();
    let is_callable = d_t > 0 && d_t >= policy.min_locus_reads;
    let is_artefact_only = !is_callable && x_t > 0 && (d_t + x_t) >= policy.min_locus_reads;

    let no_call_reason = if is_callable || is_artefact_only {
        None
    } else if d_t > 0 || x_t > 0 {
        report.dropped_min_locus_reads += 1;
        *report.dropped_reads_by_bucket.entry("low_depth".to_string()).or_default() += d_t + x_t;
        Some(NoCallReason::LowDepth)
    } else if t.upstream_fs_dropped_reads > 0
        && t.upstream_fs_dropped_reads
            >= t.flag_dropped_reads
                + t.metric_dropped_reads
                + below_threshold_reads
                + t.structural_dropped_reads
    {
        Some(NoCallReason::UpstreamFs)
    } else if t.flag_dropped_reads > 0
        || t.metric_dropped_reads > 0
        || below_threshold_reads > 0
        || t.structural_dropped_reads > 0
        || t.upstream_fs_dropped_reads > 0
    {
        Some(NoCallReason::AllFiltered)
    } else if t.status_dropped_reads > 0 {
        Some(NoCallReason::AlignmentStatus)
    } else {
        Some(NoCallReason::NoCoverage)
    };

    EvaluatedTarget {
        name,
        raw_reads: t.raw_reads,
        callable: t.callable_reads,
        artefacts: t.artefact_reads,
        d_t,
        x_t,
        is_callable,
        is_artefact_only,
        no_call_reason,
        flags: t.flags,
    }
}

#[derive(Clone)]
struct HapPositionObs {
    aa: String,
    sens_aa: String,
    sens_eff: String,
    bucket: HapPosBucket,
    flags: Vec<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum HapPosBucket {
    Callable,
    Artefact,
    StatusDropped,
    FlagDropped,
    MetricDropped,
    Uncallable,
    UpstreamFsDropped,
    StructuralDropped,
}

#[derive(Default)]
struct HapObs {
    reads: i64,
    gene_id: String,
    positions: BTreeMap<i64, HapPositionObs>,
}

#[allow(clippy::too_many_arguments)]
fn build_phased_window_call(
    sample: &str,
    window_id: &str,
    label: &str,
    gene: &str,
    gene_id: &str,
    positions: &[i64],
    sensitive_haplotype: &str,
    named_haplotypes: &BTreeMap<String, String>,
    targets_for_gene: &BTreeMap<String, BTreeMap<String, HapObs>>,
    policy: &FilterPolicy,
) -> Option<PhasedWindowCall> {
    let mut target_accums: BTreeMap<String, TargetAccum> = BTreeMap::new();

    for (target_name, haps) in targets_for_gene {
        // Check if this target has observations covering ALL positions of the window on at least one hap_id.
        let covers_window = haps
            .values()
            .any(|h| positions.iter().all(|p| h.positions.contains_key(p)));
        if !covers_window {
            continue;
        }
        let t_acc = target_accums.entry(target_name.clone()).or_default();
        for h in haps.values() {
            if !positions.iter().all(|p| h.positions.contains_key(p)) {
                continue;
            }
            let r = h.reads;
            t_acc.raw_reads += r;

            // Classify the haplotype across all window positions in strict waterfall order.
            let mut worst_drop: Option<HapPosBucket> = None;
            let mut any_artefact = false;
            let mut hap_str = String::with_capacity(positions.len());
            let mut art_str = String::new();
            let mut all_syn = true;
            let mut any_syn = false;
            let mut hap_flags: BTreeSet<String> = BTreeSet::new();

            for &pos in positions {
                let obs = &h.positions[&pos];
                for f in &obs.flags {
                    hap_flags.insert(f.clone());
                }
                match obs.bucket {
                    HapPosBucket::StatusDropped => {
                        worst_drop = Some(HapPosBucket::StatusDropped);
                        break;
                    }
                    HapPosBucket::FlagDropped => {
                        if worst_drop != Some(HapPosBucket::StatusDropped) {
                            worst_drop = Some(HapPosBucket::FlagDropped);
                        }
                    }
                    HapPosBucket::MetricDropped => {
                        if !matches!(worst_drop, Some(HapPosBucket::StatusDropped | HapPosBucket::FlagDropped)) {
                            worst_drop = Some(HapPosBucket::MetricDropped);
                        }
                    }
                    HapPosBucket::Uncallable => {
                        if worst_drop.is_none() {
                            worst_drop = Some(HapPosBucket::Uncallable);
                        }
                    }
                    HapPosBucket::UpstreamFsDropped => {
                        if worst_drop.is_none() {
                            worst_drop = Some(HapPosBucket::UpstreamFsDropped);
                        }
                    }
                    HapPosBucket::StructuralDropped => {
                        if worst_drop.is_none() {
                            worst_drop = Some(HapPosBucket::StructuralDropped);
                        }
                    }
                    HapPosBucket::Artefact => {
                        any_artefact = true;
                        if art_str.is_empty() {
                            art_str = obs.aa.clone();
                        }
                    }
                    HapPosBucket::Callable => {
                        hap_str.push_str(&obs.aa);
                        if obs.sens_eff == "syn" || obs.sens_eff == "sensitive_syn" {
                            any_syn = true;
                        } else {
                            all_syn = false;
                        }
                    }
                }
            }

            if let Some(drop_b) = worst_drop {
                match drop_b {
                    HapPosBucket::StatusDropped => t_acc.status_dropped_reads += r,
                    HapPosBucket::FlagDropped => t_acc.flag_dropped_reads += r,
                    HapPosBucket::MetricDropped => t_acc.metric_dropped_reads += r,
                    HapPosBucket::Uncallable => t_acc.uncallable_reads += r,
                    HapPosBucket::UpstreamFsDropped => t_acc.upstream_fs_dropped_reads += r,
                    HapPosBucket::StructuralDropped => t_acc.structural_dropped_reads += r,
                    HapPosBucket::Callable | HapPosBucket::Artefact => {}
                }
                continue;
            }
            for f in hap_flags {
                t_acc.flags.insert(f);
            }
            if any_artefact {
                *t_acc.artefact_reads.entry(art_str).or_default() += r;
            } else {
                let ce = t_acc.callable_reads.entry(hap_str.clone()).or_default();
                ce.0 += r;
                if hap_str == sensitive_haplotype {
                    if any_syn && all_syn {
                        ce.1 += r;
                    } else {
                        ce.2 += r;
                    }
                }
            }
        }
    }

    if target_accums.is_empty() {
        return None;
    }

    let mut dummy_rep = ExportReport::default();
    let evals: Vec<EvaluatedTarget> = target_accums
        .into_iter()
        .map(|(tname, tacc)| evaluate_target(tname, tacc, policy, &mut dummy_rep))
        .collect();

    let pre_filter_reads: i64 = evals.iter().map(|t| t.raw_reads).sum();
    let target_breakdown = format_target_breakdown(&evals);
    let t_obs_count = evals.len();
    let callable_idxs: Vec<usize> = evals
        .iter()
        .enumerate()
        .filter_map(|(i, t)| t.is_callable.then_some(i))
        .collect();
    let artefact_idxs: Vec<usize> = evals
        .iter()
        .enumerate()
        .filter_map(|(i, t)| t.is_artefact_only.then_some(i))
        .collect();

    let concordance = match callable_idxs.len() {
        0 => ConcordanceState::Na,
        1 if t_obs_count <= 1 => ConcordanceState::SingleTarget,
        1 => ConcordanceState::Partial,
        _ => {
            let first_set: BTreeSet<&str> =
                evals[callable_idxs[0]].callable.keys().map(String::as_str).collect();
            let all_eq = callable_idxs[1..].iter().all(|&idx| {
                let s: BTreeSet<&str> = evals[idx].callable.keys().map(String::as_str).collect();
                s == first_set
            });
            if all_eq {
                ConcordanceState::Concordant
            } else {
                ConcordanceState::Discordant
            }
        }
    };

    let (max_delta_wsaf, wsaf_divergent) = if callable_idxs.len() >= 2 {
        let mut min_w = f64::INFINITY;
        let mut max_w = f64::NEG_INFINITY;
        for &idx in &callable_idxs {
            let t = &evals[idx];
            let s_reads = t.callable.get(sensitive_haplotype).map(|v| v.0).unwrap_or(0);
            let w = if t.d_t > 0 { (t.d_t - s_reads) as f64 / t.d_t as f64 } else { 0.0 };
            min_w = min_w.min(w);
            max_w = max_w.max(w);
        }
        let delta = (max_w - min_w).max(0.0);
        let div = policy.wsaf_divergence_warn.is_some_and(|thr| delta > thr);
        (Some(delta), div)
    } else {
        (None, false)
    };

    let mut flags: BTreeSet<String> = BTreeSet::new();
    if wsaf_divergent {
        flags.insert("wsaf_divergent".to_string());
    }
    if callable_idxs.len() >= 2 && t_obs_count > callable_idxs.len() {
        flags.insert("target_uncallable".to_string());
    }

    if callable_idxs.is_empty() {
        if !artefact_idxs.is_empty() {
            let used_a: Vec<usize> = match policy.overlap_strategy {
                OverlapStrategy::MaxDepthTarget => {
                    let best = *artefact_idxs
                        .iter()
                        .max_by(|&&a, &&b| {
                            evals[a].x_t.cmp(&evals[b].x_t).then_with(|| evals[b].name.cmp(&evals[a].name))
                        })
                        .unwrap();
                    vec![best]
                }
                OverlapStrategy::SumReads | OverlapStrategy::EqualTargetWeight => artefact_idxs.clone(),
            };
            let mut art_counts: BTreeMap<String, i64> = BTreeMap::new();
            let mut artefact_reads_used: i64 = 0;
            for &idx in &used_a {
                for f in &evals[idx].flags {
                    flags.insert(f.clone());
                }
                for (tok, &r) in &evals[idx].artefacts {
                    *art_counts.entry(tok.clone()).or_default() += r;
                    artefact_reads_used += r;
                }
            }
            let top_art = art_counts
                .iter()
                .max_by(|a, b| a.1.cmp(b.1).then_with(|| b.0.cmp(a.0)))
                .map(|(k, _)| k.clone())
                .unwrap_or_else(|| "FS".to_string());
            let targets: Vec<String> = used_a.iter().map(|&i| evals[i].name.clone()).collect();
            return Some(PhasedWindowCall {
                sample: sample.to_string(),
                window_id: window_id.to_string(),
                label: label.to_string(),
                gene: gene.to_string(),
                gene_id: gene_id.to_string(),
                positions: positions.to_vec(),
                sensitive_haplotype: sensitive_haplotype.to_string(),
                status: CallStatus::Artefact,
                haplotypes: BTreeMap::new(),
                haplotype_reads: BTreeMap::new(),
                haplotype_labels: BTreeMap::new(),
                top_haplotype: top_art,
                total_reads: 0,
                artefact_reads: artefact_reads_used,
                no_call_reads: pre_filter_reads - artefact_reads_used,
                pre_filter_reads,
                mutant_wsaf: None,
                n_targets: targets.len(),
                targets,
                concordance,
                concordant: concordance.legacy_concordant(),
                max_delta_wsaf: None,
                wsaf_divergent: false,
                no_call_reason: ".".to_string(),
                target_breakdown,
                flags: flags.into_iter().collect(),
            });
        } else {
            let reason = evals
                .iter()
                .filter_map(|t| t.no_call_reason)
                .max()
                .unwrap_or(NoCallReason::NoCoverage);
            let targets: Vec<String> = evals.iter().map(|t| t.name.clone()).collect();
            return Some(PhasedWindowCall {
                sample: sample.to_string(),
                window_id: window_id.to_string(),
                label: label.to_string(),
                gene: gene.to_string(),
                gene_id: gene_id.to_string(),
                positions: positions.to_vec(),
                sensitive_haplotype: sensitive_haplotype.to_string(),
                status: CallStatus::NoCall,
                haplotypes: BTreeMap::new(),
                haplotype_reads: BTreeMap::new(),
                haplotype_labels: BTreeMap::new(),
                top_haplotype: "NA".to_string(),
                total_reads: 0,
                artefact_reads: 0,
                no_call_reads: pre_filter_reads,
                pre_filter_reads,
                mutant_wsaf: None,
                n_targets: targets.len(),
                targets,
                concordance,
                concordant: concordance.legacy_concordant(),
                max_delta_wsaf: None,
                wsaf_divergent: false,
                no_call_reason: reason.as_str().to_string(),
                target_breakdown,
                flags: flags.into_iter().collect(),
            });
        }
    }

    if concordance == ConcordanceState::Discordant && policy.discordance_action == DiscordanceAction::NoCall {
        let targets: Vec<String> = callable_idxs.iter().map(|&i| evals[i].name.clone()).collect();
        return Some(PhasedWindowCall {
            sample: sample.to_string(),
            window_id: window_id.to_string(),
            label: label.to_string(),
            gene: gene.to_string(),
            gene_id: gene_id.to_string(),
            positions: positions.to_vec(),
            sensitive_haplotype: sensitive_haplotype.to_string(),
            status: CallStatus::NoCall,
            haplotypes: BTreeMap::new(),
            haplotype_reads: BTreeMap::new(),
            haplotype_labels: BTreeMap::new(),
            top_haplotype: "NA".to_string(),
            total_reads: 0,
            artefact_reads: 0,
            no_call_reads: pre_filter_reads,
            pre_filter_reads,
            mutant_wsaf: None,
            n_targets: targets.len(),
            targets,
            concordance,
            concordant: false,
            max_delta_wsaf,
            wsaf_divergent,
            no_call_reason: "discordant".to_string(),
            target_breakdown,
            flags: flags.into_iter().collect(),
        });
    }

    let used_idxs: Vec<usize> = match policy.overlap_strategy {
        OverlapStrategy::MaxDepthTarget => {
            let best = *callable_idxs
                .iter()
                .max_by(|&&a, &&b| {
                    evals[a].d_t.cmp(&evals[b].d_t).then_with(|| evals[b].name.cmp(&evals[a].name))
                })
                .unwrap();
            vec![best]
        }
        OverlapStrategy::SumReads => callable_idxs.clone(),
        OverlapStrategy::EqualTargetWeight => {
            if callable_idxs.len() >= 2 {
                flags.insert("weighted".to_string());
            }
            callable_idxs.clone()
        }
    };

    let mut haplotype_reads: BTreeMap<String, i64> = BTreeMap::new();
    let mut haplotypes: BTreeMap<String, f64> = BTreeMap::new();
    let mut total_reads_used: i64 = 0;
    let mut artefact_reads_used: i64 = 0;
    let mut sens_syn_reads: i64 = 0;
    let mut sens_wt_reads: i64 = 0;

    for &idx in &used_idxs {
        let t = &evals[idx];
        total_reads_used += t.d_t;
        artefact_reads_used += t.x_t;
        for f in &t.flags {
            flags.insert(f.clone());
        }
        for tok in t.artefacts.keys() {
            flags.insert(format!("artefact_minor:{tok}"));
        }
        for (hap, &(r, syn_r, wt_r)) in &t.callable {
            *haplotype_reads.entry(hap.clone()).or_default() += r;
            if hap == sensitive_haplotype {
                sens_syn_reads += syn_r;
                sens_wt_reads += wt_r;
            }
        }
    }

    match policy.overlap_strategy {
        OverlapStrategy::SumReads | OverlapStrategy::MaxDepthTarget => {
            for (hap, &r) in &haplotype_reads {
                let f = if total_reads_used > 0 { r as f64 / total_reads_used as f64 } else { 0.0 };
                haplotypes.insert(hap.clone(), f);
            }
        }
        OverlapStrategy::EqualTargetWeight => {
            let k = used_idxs.len() as f64;
            for &idx in &used_idxs {
                let t = &evals[idx];
                for (hap, &(r, _, _)) in &t.callable {
                    let ft = if t.d_t > 0 { r as f64 / t.d_t as f64 } else { 0.0 };
                    *haplotypes.entry(hap.clone()).or_default() += ft / k;
                }
            }
        }
    }

    let mut ordered: Vec<(String, f64, i64)> = haplotypes
        .iter()
        .map(|(h, &f)| (h.clone(), f, haplotype_reads.get(h).copied().unwrap_or(0)))
        .collect();
    ordered.sort_by(|a, b| {
        b.1.total_cmp(&a.1)
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| a.0.cmp(&b.0))
    });

    let non_sens: Vec<&(String, f64, i64)> = ordered
        .iter()
        .filter(|(h, _, _)| h != sensitive_haplotype)
        .collect();
    let has_sens = haplotypes.contains_key(sensitive_haplotype);

    let (status, mutant_wsaf) = if non_sens.is_empty() {
        let st = if sens_syn_reads > 0 && sens_wt_reads == 0 {
            CallStatus::Syn
        } else {
            CallStatus::Wt
        };
        (st, Some(0.0))
    } else if !has_sens {
        if non_sens.len() == 1 {
            (CallStatus::Mut, Some(1.0))
        } else {
            (CallStatus::PolyMut, Some(1.0))
        }
    } else {
        let wsaf = non_sens.iter().map(|(_, f, _)| *f).sum::<f64>().clamp(0.0, 1.0);
        (CallStatus::Mixed, Some(wsaf))
    };

    let top_haplotype = ordered.first().map(|(h, _, _)| h.clone()).unwrap_or_else(|| "NA".to_string());
    let mut haplotype_labels: BTreeMap<String, String> = BTreeMap::new();
    for h in haplotypes.keys() {
        if let Some(lbl) = named_haplotypes.get(h) {
            haplotype_labels.insert(h.clone(), lbl.clone());
        }
    }
    let targets: Vec<String> = used_idxs.iter().map(|&i| evals[i].name.clone()).collect();
    let no_call_reads = pre_filter_reads - total_reads_used - artefact_reads_used;

    Some(PhasedWindowCall {
        sample: sample.to_string(),
        window_id: window_id.to_string(),
        label: label.to_string(),
        gene: gene.to_string(),
        gene_id: gene_id.to_string(),
        positions: positions.to_vec(),
        sensitive_haplotype: sensitive_haplotype.to_string(),
        status,
        haplotypes,
        haplotype_reads,
        haplotype_labels,
        top_haplotype,
        total_reads: total_reads_used,
        artefact_reads: artefact_reads_used,
        no_call_reads,
        pre_filter_reads,
        mutant_wsaf,
        n_targets: targets.len(),
        targets,
        concordance,
        concordant: concordance.legacy_concordant(),
        max_delta_wsaf,
        wsaf_divergent,
        no_call_reason: ".".to_string(),
        target_breakdown,
        flags: flags.into_iter().collect(),
    })
}

fn project_novel_variants(
    aa_variants_tsv: &str,
    catalog: &ResistanceCatalog,
    metric_idx: Option<&MetricIndex<'_>>,
    cohort: Option<&CohortConfig>,
    policy: &FilterPolicy,
) -> Result<Vec<NovelVariantCall>> {
    let (h, rows) = read_tsv_str(aa_variants_tsv);
    if h.is_empty() || rows.is_empty() {
        return Ok(Vec::new());
    }
    let c_sample = column_named(&h, "sample", "aa_variants.tsv")?;
    let c_gene = column_named(&h, "gene", "aa_variants.tsv")?;
    let c_gid = column_named(&h, "gene_id", "aa_variants.tsv")?;
    let c_pos = column_named(&h, "aa_position", "aa_variants.tsv")?;
    let c_target = column_named(&h, "target", "aa_variants.tsv")?;
    let c_hap_id = h.iter().position(|x| x == "hap_id");
    let c_ref_codon = h.iter().position(|x| x == "ref_codon");
    let c_codon = h.iter().position(|x| x == "codon");
    let c_ref_aa = column_named(&h, "ref_aa", "aa_variants.tsv")?;
    let c_aa = column_named(&h, "aa", "aa_variants.tsv")?;
    let c_eff = column_named(&h, "effect", "aa_variants.tsv")?;
    let c_known = column_named(&h, "known_marker", "aa_variants.tsv")?;
    let c_reads = column_named(&h, "reads", "aa_variants.tsv")?;
    let c_share = h.iter().position(|x| x == "share");
    let c_status = column_named(&h, "aln_status", "aa_variants.tsv")?;
    let c_flags = column_named(&h, "flags", "aa_variants.tsv")?;
    let c_sens_aa = h.iter().position(|x| x == "sensitive_aa");
    let c_sens_eff = h.iter().position(|x| x == "sensitive_effect");

    let drop_set = policy.effective_drop_flags();

    #[derive(Default)]
    struct NovelAccum {
        gene_id: String,
        ref_codon: String,
        codon: String,
        ref_aa: String,
        sensitive_aa: String,
        effect: String,
        sensitive_effect: String,
        reads: i64,
        share: f64,
        est_locus_depth: i64,
        flags: BTreeSet<String>,
    }

    // Group by (sample, gene, pos, target, aa)
    let mut acc: BTreeMap<(String, String, i64, String, String), NovelAccum> = BTreeMap::new();

    for row in &rows {
        if cell(row, c_known).eq_ignore_ascii_case("true") {
            continue;
        }
        let status = cell(row, c_status);
        if !policy.allows_aln_status(status) {
            continue;
        }
        let tokens = parse_flag_tokens(cell(row, c_flags));
        if tokens.iter().any(|&tok| drop_set.contains(tok)) {
            continue;
        }
        let sample = cell(row, c_sample);
        let target = cell(row, c_target);
        let hap_id = opt_cell(row, c_hap_id);
        if let Some(midx) = metric_idx {
            let mv = midx.lookup(sample, target, hap_id);
            if check_metric_thresholds(policy, mv).is_some() {
                continue;
            }
        }

        let gene = cell(row, c_gene);
        let pos: i64 = cell(row, c_pos).parse().unwrap_or(0);
        let ref_aa = cell(row, c_ref_aa);
        let ref_aa_ch = ref_aa.chars().next().unwrap_or('?');
        let aa = cell(row, c_aa);
        if aa.is_empty() || aa == "NA" {
            continue;
        }
        let eff = cell(row, c_eff);
        let raw_sens = opt_cell(row, c_sens_aa);
        let sens_ch = if !raw_sens.is_empty() {
            raw_sens.chars().next().unwrap_or(ref_aa_ch)
        } else {
            catalog
                .sensitive_aa(gene, pos)
                .unwrap_or_else(|| default_sensitive_aa(gene, pos, ref_aa_ch))
        };
        let raw_se = opt_cell(row, c_sens_eff);
        let sens_eff = if !raw_se.is_empty() {
            raw_se
        } else {
            let rc = opt_cell(row, c_ref_codon);
            let cd = opt_cell(row, c_codon);
            compute_sensitive_effect(eff, ref_aa_ch, rc, sens_ch, catalog.sensitive_codon(gene, pos), aa, cd)
        };
        if !matches!(sens_eff, "nonsyn" | "stop" | "codon_indel" | "frameshift") {
            continue;
        }

        let reads: i64 = cell(row, c_reads).parse().unwrap_or(0).max(0);
        let share: f64 = parse_opt_f64(opt_cell(row, c_share)).unwrap_or(1.0);
        let est_depth = if share > 1e-9 {
            ((reads as f64) / share).round() as i64
        } else {
            reads
        };

        let entry = acc
            .entry((sample.to_string(), gene.to_string(), pos, target.to_string(), aa.to_string()))
            .or_insert_with(|| NovelAccum {
                gene_id: cell(row, c_gid).to_string(),
                ref_codon: opt_cell(row, c_ref_codon).to_string(),
                codon: opt_cell(row, c_codon).to_string(),
                ref_aa: ref_aa.to_string(),
                sensitive_aa: sens_ch.to_string(),
                effect: eff.to_string(),
                sensitive_effect: sens_eff.to_string(),
                ..Default::default()
            });
        entry.reads += reads;
        entry.share = (entry.share + share).min(1.0);
        entry.est_locus_depth = entry.est_locus_depth.max(est_depth);
        for tok in tokens {
            entry.flags.insert(tok.to_string());
        }
    }

    let pos_controls: BTreeSet<&str> = cohort
        .map(|c| {
            c.samples
                .iter()
                .filter(|(_, e)| e.role.as_deref().is_some_and(|r| r.eq_ignore_ascii_case("positive")))
                .map(|(s, _)| s.as_str())
                .collect()
        })
        .unwrap_or_default();

    let mut out: Vec<NovelVariantCall> = Vec::new();
    let mut pos_ctrl_variants: BTreeSet<(String, i64, String)> = BTreeSet::new();

    for ((sample, gene, pos, target, aa), v) in acc {
        if policy.min_reads > 0 && v.reads < policy.min_reads {
            continue;
        }
        if policy.min_share > 0.0 && v.share < policy.min_share {
            continue;
        }
        if policy.min_locus_reads > 0 && v.est_locus_depth < policy.min_locus_reads {
            continue;
        }
        if pos_controls.contains(sample.as_str()) {
            pos_ctrl_variants.insert((gene.clone(), pos, aa.clone()));
        }
        let cat_g = catalog.genes.iter().find(|g| g.gene.eq_ignore_ascii_case(&gene));
        let category = cat_g
            .map(|cg| marker_category_str(cg.default_category))
            .unwrap_or("background")
            .to_string();
        if !policy.allows_category(&category) {
            continue;
        }
        let group = cat_g
            .map(|cg| drug_group_str(cg.default_drug_group))
            .unwrap_or("background")
            .to_string();
        let in_k13_propeller = gene.eq_ignore_ascii_case("k13") && (440..=680).contains(&pos);
        out.push(NovelVariantCall {
            sample,
            gene,
            gene_id: v.gene_id,
            aa_position: pos,
            ref_codon: v.ref_codon,
            codon: v.codon,
            ref_aa: v.ref_aa,
            sensitive_aa: v.sensitive_aa,
            aa,
            effect: v.effect,
            sensitive_effect: v.sensitive_effect,
            target,
            reads: v.reads,
            share: v.share,
            category,
            group,
            in_k13_propeller,
            in_positive_control: false,
            flags: v.flags.into_iter().collect(),
        });
    }

    for item in &mut out {
        if pos_ctrl_variants.contains(&(item.gene.clone(), item.aa_position, item.aa.clone())) {
            item.in_positive_control = true;
        }
    }

    // Prioritize k13 propeller variants at the top, then deterministic (gene, pos, aa, sample, target).
    out.sort_by(|a, b| {
        b.in_k13_propeller
            .cmp(&a.in_k13_propeller)
            .then_with(|| a.gene.cmp(&b.gene))
            .then_with(|| a.aa_position.cmp(&b.aa_position))
            .then_with(|| a.aa.cmp(&b.aa))
            .then_with(|| a.sample.cmp(&b.sample))
            .then_with(|| a.target.cmp(&b.target))
    });
    Ok(out)
}

fn format_target_breakdown(targets: &[EvaluatedTarget]) -> String {
    if targets.is_empty() {
        return ".".to_string();
    }
    let mut parts: Vec<String> = Vec::with_capacity(targets.len());
    for t in targets {
        if t.is_callable || t.is_artefact_only {
            let mut toks: Vec<(&str, i64)> = t
                .callable
                .iter()
                .map(|(a, &(r, _, _))| (a.as_str(), r))
                .chain(t.artefacts.iter().map(|(a, &r)| (a.as_str(), r)))
                .collect();
            toks.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));
            let joined = toks.into_iter().map(|(a, r)| format!("{a}:{r}")).collect::<Vec<_>>().join(",");
            parts.push(format!("{}={joined}", t.name));
        } else {
            let rsn = t.no_call_reason.unwrap_or(NoCallReason::NoCoverage).as_str();
            parts.push(format!("{}=NO_CALL:{rsn}", t.name));
        }
    }
    parts.join(";")
}

pub fn project_resistance_bundle(
    input: &ResistanceProjectInput<'_>,
    policy: &FilterPolicy,
) -> Result<ResistanceBundle> {
    let catalog: &ResistanceCatalog = match input.catalog {
        Some(c) => c,
        None => bundled_catalog(),
    };
    let (h, rows) = read_tsv_str(input.aa_calls_tsv);
    let mut report = ExportReport { input_rows: rows.len(), ..Default::default() };

    let mut acc: BTreeMap<(String, String, i64), MarkerAccum> = BTreeMap::new();
    // Per-(sample, gene) -> target -> hap_id -> HapObs for curated physically phased windows & k13 cis doubles.
    let mut hap_store: BTreeMap<(String, String), BTreeMap<String, BTreeMap<String, HapObs>>> =
        BTreeMap::new();
    let mut observed_samples: BTreeSet<String> = BTreeSet::new();
    // (gene, aa_position) -> (gene_id, ref_aa, sensitive_aa)
    let mut observed_markers: BTreeMap<(String, i64), (String, String, String)> = BTreeMap::new();

    // Pre-register explicit universe if provided.
    if let Some(univ) = input.universe {
        for s in &univ.samples {
            if !s.trim().is_empty() {
                observed_samples.insert(s.clone());
            }
        }
        for m in &univ.markers {
            let cat_m = catalog.marker(&m.gene, m.aa_position);
            let gid = if !m.gene_id.is_empty() {
                m.gene_id.clone()
            } else {
                cat_m.map(|cm| cm.gene_id.clone()).unwrap_or_else(|| m.gene.clone())
            };
            let sens = m
                .sensitive_aa
                .clone()
                .or_else(|| cat_m.map(|cm| cm.sensitive_aa.to_string()))
                .or_else(|| m.ref_aa.clone())
                .unwrap_or_else(|| "?".to_string());
            let ref_aa = m.ref_aa.clone().unwrap_or_else(|| sens.clone());
            observed_markers.insert((m.gene.clone(), m.aa_position), (gid, ref_aa, sens));
        }
    }

    // Lazy quantitative metric join ONLY when metric cutoffs are active.
    let metric_idx = if policy.has_metric_thresholds()
        && (input.alleles_tsv.is_some() || input.haplotypes_tsv.is_some())
    {
        Some(MetricIndex::build(input.alleles_tsv, input.haplotypes_tsv))
    } else {
        None
    };

    if !h.is_empty() && !rows.is_empty() {
        let c_sample = column_named(&h, "sample", "aa_calls.tsv")?;
        let c_gene = column_named(&h, "gene", "aa_calls.tsv")?;
        let c_gid = column_named(&h, "gene_id", "aa_calls.tsv")?;
        let c_pos = column_named(&h, "aa_position", "aa_calls.tsv")?;
        let c_target = column_named(&h, "target", "aa_calls.tsv")?;
        let c_hap_id = h.iter().position(|x| x == "hap_id");
        let c_ref_codon = h.iter().position(|x| x == "ref_codon");
        let c_codon = h.iter().position(|x| x == "codon");
        let c_ref_aa = column_named(&h, "ref_aa", "aa_calls.tsv")?;
        let c_sens_aa = h.iter().position(|x| x == "sensitive_aa");
        let c_aa = column_named(&h, "aa", "aa_calls.tsv")?;
        let c_eff = column_named(&h, "effect", "aa_calls.tsv")?;
        let c_upstream_fs = h.iter().position(|x| x == "upstream_fs");
        let c_reads = column_named(&h, "reads", "aa_calls.tsv")?;
        let c_status = column_named(&h, "aln_status", "aa_calls.tsv")?;
        let c_flags = column_named(&h, "flags", "aa_calls.tsv")?;
        let c_sens_eff = h.iter().position(|x| x == "sensitive_effect");

        let drop_set = policy.effective_drop_flags();

        for row in &rows {
            let sample = cell(row, c_sample);
            let gene = cell(row, c_gene);
            let pos: i64 = cell(row, c_pos).parse().unwrap_or(0);
            if sample.is_empty() || gene.is_empty() {
                continue;
            }
            let gid = cell(row, c_gid);
            let ref_aa = cell(row, c_ref_aa);
            let ref_aa_ch = ref_aa.chars().next().unwrap_or('?');
            let raw_sens = opt_cell(row, c_sens_aa);
            let sens_ch = if !raw_sens.is_empty() {
                raw_sens.chars().next().unwrap_or(ref_aa_ch)
            } else {
                catalog
                    .sensitive_aa(gene, pos)
                    .unwrap_or_else(|| default_sensitive_aa(gene, pos, ref_aa_ch))
            };
            let sens_str = sens_ch.to_string();

            observed_samples.insert(sample.to_string());
            observed_markers
                .entry((gene.to_string(), pos))
                .or_insert_with(|| (gid.to_string(), ref_aa.to_string(), sens_str.clone()));

            let entry = acc
                .entry((sample.to_string(), gene.to_string(), pos))
                .or_insert_with(|| MarkerAccum {
                    gene_id: gid.to_string(),
                    ref_aa: ref_aa.to_string(),
                    sensitive_aa: sens_str.clone(),
                    targets: BTreeMap::new(),
                });

            let target = cell(row, c_target);
            let hap_id = opt_cell(row, c_hap_id);
            let reads: i64 = cell(row, c_reads).parse().unwrap_or(0).max(0);
            let status = cell(row, c_status);
            let flags_raw = cell(row, c_flags);
            let eff = cell(row, c_eff);
            let aa = cell(row, c_aa);
            let upstream_fs = c_upstream_fs.is_some_and(|ci| cell(row, ci).eq_ignore_ascii_case("true"));

            let t_acc = entry.targets.entry(target.to_string()).or_default();
            t_acc.raw_reads += reads;

            let mut record_hap_pos = |bucket: HapPosBucket, aa_tok: &str, se: &str, flgs: &[String]| {
                if !hap_id.is_empty() {
                    let ho = hap_store
                        .entry((sample.to_string(), gene.to_string()))
                        .or_default()
                        .entry(target.to_string())
                        .or_default()
                        .entry(hap_id.to_string())
                        .or_insert_with(|| HapObs {
                            reads,
                            gene_id: gid.to_string(),
                            positions: BTreeMap::new(),
                        });
                    ho.reads = reads;
                    ho.positions.insert(
                        pos,
                        HapPositionObs {
                            aa: aa_tok.to_string(),
                            sens_aa: sens_str.clone(),
                            sens_eff: se.to_string(),
                            bucket,
                            flags: flgs.to_vec(),
                        },
                    );
                }
            };

            // Bucket 1: alignment status drop
            if !policy.allows_aln_status(status) {
                report.dropped_aln_status += 1;
                t_acc.status_dropped_reads += reads;
                *report.dropped_reads_by_bucket.entry("alignment_status".to_string()).or_default() += reads;
                record_hap_pos(HapPosBucket::StatusDropped, aa, eff, &[]);
                continue;
            }

            // Bucket 2: flag drop
            let tokens = parse_flag_tokens(flags_raw);
            let mut dropped_tok: Option<&str> = None;
            for &tok in &tokens {
                if !KNOWN_FLAGS.contains(&tok) {
                    *report.unknown_flags.entry(tok.to_string()).or_default() += 1;
                }
                if dropped_tok.is_none() && drop_set.contains(tok) {
                    dropped_tok = Some(tok);
                }
            }
            if let Some(tok) = dropped_tok {
                *report.dropped_by_flag.entry(tok.to_string()).or_default() += 1;
                t_acc.flag_dropped_reads += reads;
                *report.dropped_reads_by_bucket.entry(format!("flag:{tok}")).or_default() += reads;
                record_hap_pos(HapPosBucket::FlagDropped, aa, eff, &[]);
                continue;
            }

            // Bucket 3: quantitative metric drop
            if let Some(midx) = &metric_idx {
                let mv = midx.lookup(sample, target, hap_id);
                if let Some(m) = check_metric_thresholds(policy, mv) {
                    *report.dropped_by_metric.entry(m.to_string()).or_default() += 1;
                    t_acc.metric_dropped_reads += reads;
                    *report.dropped_reads_by_bucket.entry(format!("metric:{m}")).or_default() += reads;
                    record_hap_pos(HapPosBucket::MetricDropped, aa, eff, &[]);
                    continue;
                }
            }

            report.surviving_pre_collapse_rows += 1;

            // Bucket 4: uncallable codon
            if eff == "no_call" || aa == "NA" || aa.is_empty() {
                t_acc.uncallable_reads += reads;
                *report.dropped_reads_by_bucket.entry("uncallable".to_string()).or_default() += reads;
                record_hap_pos(HapPosBucket::Uncallable, "NA", "no_call", &[]);
                continue;
            }

            // Derive baseline-normalized sensitive_effect (v2 column or legacy fallback).
            let raw_se = opt_cell(row, c_sens_eff);
            let sens_eff: &str = if !raw_se.is_empty() {
                raw_se
            } else {
                let ref_codon = opt_cell(row, c_ref_codon);
                let codon = opt_cell(row, c_codon);
                let sens_codon = catalog.sensitive_codon(gene, pos);
                if !ref_codon.is_empty() && !codon.is_empty() {
                    compute_sensitive_effect(eff, ref_aa_ch, ref_codon, sens_ch, sens_codon, aa, codon)
                } else {
                    match eff {
                        "no_call" => "no_call",
                        "frameshift" => "frameshift",
                        "codon_indel" => "codon_indel",
                        "stop" => "stop",
                        _ if aa.len() == 1 && aa.as_bytes()[0] as char == sens_ch => {
                            if eff == "syn" && ref_aa_ch == sens_ch {
                                "syn"
                            } else {
                                "wt"
                            }
                        }
                        _ => "nonsyn",
                    }
                }
            };

            let mut row_flags: Vec<String> = tokens.iter().map(|t| (*t).to_string()).collect();

            // Bucket 5: upstream_fs handling
            if upstream_fs {
                match policy.upstream_fs_handling {
                    UpstreamFsHandling::NoCall => {
                        t_acc.upstream_fs_dropped_reads += reads;
                        *report.dropped_reads_by_bucket.entry("upstream_fs".to_string()).or_default() += reads;
                        record_hap_pos(HapPosBucket::UpstreamFsDropped, "FS↑", "frameshift", &[]);
                        continue;
                    }
                    UpstreamFsHandling::Artefact => {
                        if policy.structural_variant_handling == StructuralVariantHandling::NoCall {
                            t_acc.upstream_fs_dropped_reads += reads;
                            *report.dropped_reads_by_bucket.entry("upstream_fs".to_string()).or_default() +=
                                reads;
                            record_hap_pos(HapPosBucket::UpstreamFsDropped, "FS↑", "frameshift", &[]);
                        } else {
                            row_flags.push("upstream_fs".to_string());
                            for f in &row_flags {
                                t_acc.flags.insert(f.clone());
                            }
                            *t_acc.artefact_reads.entry("FS↑".to_string()).or_default() += reads;
                            record_hap_pos(HapPosBucket::Artefact, "FS↑", "frameshift", &row_flags);
                        }
                        continue;
                    }
                    UpstreamFsHandling::Flag => {
                        row_flags.push("upstream_fs".to_string());
                        t_acc.flags.insert("upstream_fs".to_string());
                    }
                }
            }

            // Bucket 6: structural artefact (`FS`, `*`, `-`, multi-AA indel)
            if is_structural_artefact_token(catalog, gene, pos, aa, sens_eff) {
                if policy.structural_variant_handling == StructuralVariantHandling::NoCall {
                    t_acc.structural_dropped_reads += reads;
                    *report.dropped_reads_by_bucket.entry("structural_artefact".to_string()).or_default() +=
                        reads;
                    record_hap_pos(HapPosBucket::StructuralDropped, aa, sens_eff, &[]);
                } else {
                    for f in &row_flags {
                        t_acc.flags.insert(f.clone());
                    }
                    *t_acc.artefact_reads.entry(aa.to_string()).or_default() += reads;
                    record_hap_pos(HapPosBucket::Artefact, aa, sens_eff, &row_flags);
                }
                continue;
            }

            // Bucket 7: callable amino-acid token
            for f in &row_flags {
                t_acc.flags.insert(f.clone());
            }
            let ce = t_acc.callable_reads.entry(aa.to_string()).or_default();
            ce.0 += reads;
            if aa == sens_str {
                if sens_eff == "syn" || sens_eff == "sensitive_syn" {
                    ce.1 += reads;
                } else {
                    ce.2 += reads;
                }
            }
            record_hap_pos(HapPosBucket::Callable, aa, sens_eff, &row_flags);
        }
    }

    // Ensure rectangular universe: every (sample, marker) in observed_samples × observed_markers exists.
    for sample in &observed_samples {
        for ((gene, pos), (gid, ref_aa, sens_aa)) in &observed_markers {
            acc.entry((sample.clone(), gene.clone(), *pos)).or_insert_with(|| MarkerAccum {
                gene_id: gid.clone(),
                ref_aa: ref_aa.clone(),
                sensitive_aa: sens_aa.clone(),
                targets: BTreeMap::new(),
            });
        }
    }

    let mut calls: Vec<ResistanceCall> = Vec::with_capacity(acc.len());
    for ((sample, gene, pos), m) in acc {
        let cat_m = catalog.marker(&gene, pos);
        let cat_g = catalog.genes.iter().find(|g| g.gene.eq_ignore_ascii_case(&gene));
        let category = cat_m
            .map(|cm| marker_category_str(cm.category))
            .or_else(|| cat_g.map(|cg| marker_category_str(cg.default_category)))
            .unwrap_or("background")
            .to_string();
        if !policy.allows_category(&category) {
            continue;
        }
        let group = cat_m
            .map(|cm| drug_group_str(cm.drug_group))
            .or_else(|| cat_g.map(|cg| drug_group_str(cg.default_drug_group)))
            .unwrap_or("background")
            .to_string();
        let plasmodb_id = cat_m
            .map(|cm| cm.plasmodb_id.clone())
            .or_else(|| cat_g.map(|cg| cg.plasmodb_id.clone()))
            .unwrap_or_else(|| m.gene_id.clone());
        let tier = marker_max_tier(catalog, &gene, pos).to_string();

        let evals: Vec<EvaluatedTarget> = m
            .targets
            .into_iter()
            .map(|(tname, tacc)| evaluate_target(tname, tacc, policy, &mut report))
            .collect();

        let pre_filter_reads: i64 = evals.iter().map(|t| t.raw_reads).sum();
        let target_breakdown = format_target_breakdown(&evals);
        let t_obs_count = evals.len();
        let callable_idxs: Vec<usize> = evals
            .iter()
            .enumerate()
            .filter_map(|(i, t)| t.is_callable.then_some(i))
            .collect();
        let artefact_idxs: Vec<usize> = evals
            .iter()
            .enumerate()
            .filter_map(|(i, t)| t.is_artefact_only.then_some(i))
            .collect();

        let sens = m.sensitive_aa.as_str();

        // Concordance across callable targets C.
        let concordance = match callable_idxs.len() {
            0 => ConcordanceState::Na,
            1 if t_obs_count <= 1 => ConcordanceState::SingleTarget,
            1 => ConcordanceState::Partial,
            _ => {
                let first_set: BTreeSet<&str> =
                    evals[callable_idxs[0]].callable.keys().map(String::as_str).collect();
                let all_eq = callable_idxs[1..].iter().all(|&idx| {
                    let s: BTreeSet<&str> =
                        evals[idx].callable.keys().map(String::as_str).collect();
                    s == first_set
                });
                if all_eq {
                    ConcordanceState::Concordant
                } else {
                    ConcordanceState::Discordant
                }
            }
        };

        // Per-target WSAF and max_delta_wsaf across C.
        let (max_delta_wsaf, wsaf_divergent) = if callable_idxs.len() >= 2 {
            let mut min_w = f64::INFINITY;
            let mut max_w = f64::NEG_INFINITY;
            for &idx in &callable_idxs {
                let t = &evals[idx];
                let s_reads = t.callable.get(sens).map(|v| v.0).unwrap_or(0);
                let w = if t.d_t > 0 { (t.d_t - s_reads) as f64 / t.d_t as f64 } else { 0.0 };
                min_w = min_w.min(w);
                max_w = max_w.max(w);
            }
            let delta = (max_w - min_w).max(0.0);
            let div = policy.wsaf_divergence_warn.is_some_and(|thr| delta > thr);
            (Some(delta), div)
        } else {
            (None, false)
        };

        let mut flags: BTreeSet<String> = BTreeSet::new();
        if wsaf_divergent {
            flags.insert("wsaf_divergent".to_string());
        }
        if callable_idxs.len() >= 2 && t_obs_count > callable_idxs.len() {
            flags.insert("target_uncallable".to_string());
        }

        // Branch 1 & 2: #C == 0 (ARTEFACT or NO_CALL)
        if callable_idxs.is_empty() {
            if !artefact_idxs.is_empty() {
                // ARTEFACT call
                let used_a: Vec<usize> = match policy.overlap_strategy {
                    OverlapStrategy::MaxDepthTarget => {
                        let best = *artefact_idxs
                            .iter()
                            .max_by(|&&a, &&b| {
                                evals[a].x_t.cmp(&evals[b].x_t).then_with(|| evals[b].name.cmp(&evals[a].name))
                            })
                            .unwrap();
                        vec![best]
                    }
                    OverlapStrategy::SumReads | OverlapStrategy::EqualTargetWeight => artefact_idxs.clone(),
                };
                let mut art_counts: BTreeMap<String, i64> = BTreeMap::new();
                let mut artefact_reads_used: i64 = 0;
                for &idx in &used_a {
                    for f in &evals[idx].flags {
                        flags.insert(f.clone());
                    }
                    for (tok, &r) in &evals[idx].artefacts {
                        *art_counts.entry(tok.clone()).or_default() += r;
                        artefact_reads_used += r;
                    }
                }
                let top_art = art_counts
                    .iter()
                    .max_by(|a, b| a.1.cmp(b.1).then_with(|| b.0.cmp(a.0)))
                    .map(|(k, _)| k.as_str())
                    .unwrap_or("FS");
                let targets: Vec<String> = used_a.iter().map(|&i| evals[i].name.clone()).collect();
                let no_call_reads = pre_filter_reads - artefact_reads_used;
                calls.push(ResistanceCall {
                    sample,
                    gene,
                    gene_id: m.gene_id,
                    plasmodb_id,
                    aa_position: pos,
                    ref_aa: m.ref_aa,
                    sensitive_aa: m.sensitive_aa.clone(),
                    genotype: format!("{sens}{pos}{top_art}"),
                    status: CallStatus::Artefact,
                    aa_counts: ".".to_string(),
                    allele_freqs: BTreeMap::new(),
                    allele_reads: BTreeMap::new(),
                    total_reads: 0,
                    artefact_reads: artefact_reads_used,
                    no_call_reads,
                    pre_filter_reads,
                    mutant_wsaf: None,
                    n_targets: targets.len(),
                    targets,
                    concordant: concordance.legacy_concordant(),
                    concordance,
                    max_delta_wsaf: None,
                    wsaf_divergent: false,
                    no_call_reason: ".".to_string(),
                    target_breakdown,
                    flags: flags.into_iter().collect(),
                    category,
                    group,
                    tier,
                });
            } else {
                // NO_CALL: pick winning reason by precedence (low_depth > upstream_fs > all_filtered > alignment_status > no_coverage).
                let reason = evals
                    .iter()
                    .filter_map(|t| t.no_call_reason)
                    .max()
                    .unwrap_or(NoCallReason::NoCoverage);
                let targets: Vec<String> = evals.iter().map(|t| t.name.clone()).collect();
                calls.push(ResistanceCall {
                    sample,
                    gene,
                    gene_id: m.gene_id,
                    plasmodb_id,
                    aa_position: pos,
                    ref_aa: m.ref_aa,
                    sensitive_aa: m.sensitive_aa.clone(),
                    genotype: "NA".to_string(),
                    status: CallStatus::NoCall,
                    aa_counts: ".".to_string(),
                    allele_freqs: BTreeMap::new(),
                    allele_reads: BTreeMap::new(),
                    total_reads: 0,
                    artefact_reads: 0,
                    no_call_reads: pre_filter_reads,
                    pre_filter_reads,
                    mutant_wsaf: None,
                    n_targets: targets.len(),
                    targets,
                    concordant: concordance.legacy_concordant(),
                    concordance,
                    max_delta_wsaf: None,
                    wsaf_divergent: false,
                    no_call_reason: reason.as_str().to_string(),
                    target_breakdown,
                    flags: flags.into_iter().collect(),
                    category,
                    group,
                    tier,
                });
            }
            continue;
        }

        // Branch 3: discordant + discordance_action == NoCall
        if concordance == ConcordanceState::Discordant && policy.discordance_action == DiscordanceAction::NoCall {
            let targets: Vec<String> = callable_idxs.iter().map(|&i| evals[i].name.clone()).collect();
            calls.push(ResistanceCall {
                sample,
                gene,
                gene_id: m.gene_id,
                plasmodb_id,
                aa_position: pos,
                ref_aa: m.ref_aa,
                sensitive_aa: m.sensitive_aa.clone(),
                genotype: "NA".to_string(),
                status: CallStatus::NoCall,
                aa_counts: ".".to_string(),
                allele_freqs: BTreeMap::new(),
                allele_reads: BTreeMap::new(),
                total_reads: 0,
                artefact_reads: 0,
                no_call_reads: pre_filter_reads,
                pre_filter_reads,
                mutant_wsaf: None,
                n_targets: targets.len(),
                targets,
                concordant: false,
                concordance,
                max_delta_wsaf,
                wsaf_divergent,
                no_call_reason: "discordant".to_string(),
                target_breakdown,
                flags: flags.into_iter().collect(),
                category,
                group,
                tier,
            });
            continue;
        }

        // Combine callable targets C according to overlap_strategy.
        let used_idxs: Vec<usize> = match policy.overlap_strategy {
            OverlapStrategy::MaxDepthTarget => {
                let best = *callable_idxs
                    .iter()
                    .max_by(|&&a, &&b| {
                        evals[a].d_t.cmp(&evals[b].d_t).then_with(|| evals[b].name.cmp(&evals[a].name))
                    })
                    .unwrap();
                vec![best]
            }
            OverlapStrategy::SumReads => callable_idxs.clone(),
            OverlapStrategy::EqualTargetWeight => {
                if callable_idxs.len() >= 2 {
                    flags.insert("weighted".to_string());
                }
                callable_idxs.clone()
            }
        };

        let mut allele_reads: BTreeMap<String, i64> = BTreeMap::new();
        let mut allele_freqs: BTreeMap<String, f64> = BTreeMap::new();
        let mut total_reads_used: i64 = 0;
        let mut artefact_reads_used: i64 = 0;
        let mut sens_syn_reads: i64 = 0;
        let mut sens_wt_reads: i64 = 0;

        for &idx in &used_idxs {
            let t = &evals[idx];
            total_reads_used += t.d_t;
            artefact_reads_used += t.x_t;
            for f in &t.flags {
                flags.insert(f.clone());
            }
            for tok in t.artefacts.keys() {
                flags.insert(format!("artefact_minor:{tok}"));
            }
            for (aa, &(r, syn_r, wt_r)) in &t.callable {
                *allele_reads.entry(aa.clone()).or_default() += r;
                if aa == sens {
                    sens_syn_reads += syn_r;
                    sens_wt_reads += wt_r;
                }
            }
        }

        match policy.overlap_strategy {
            OverlapStrategy::SumReads | OverlapStrategy::MaxDepthTarget => {
                for (aa, &r) in &allele_reads {
                    let f = if total_reads_used > 0 { r as f64 / total_reads_used as f64 } else { 0.0 };
                    allele_freqs.insert(aa.clone(), f);
                }
            }
            OverlapStrategy::EqualTargetWeight => {
                let k = used_idxs.len() as f64;
                for &idx in &used_idxs {
                    let t = &evals[idx];
                    for (aa, &(r, _, _)) in &t.callable {
                        let ft = if t.d_t > 0 { r as f64 / t.d_t as f64 } else { 0.0 };
                        *allele_freqs.entry(aa.clone()).or_default() += ft / k;
                    }
                }
            }
        }

        // Sort surviving alleles by frequency desc, then reads desc, then AA asc.
        let mut ordered: Vec<(String, f64, i64)> = allele_freqs
            .iter()
            .map(|(a, &f)| (a.clone(), f, allele_reads.get(a).copied().unwrap_or(0)))
            .collect();
        ordered.sort_by(|a, b| {
            b.1.total_cmp(&a.1)
                .then_with(|| b.2.cmp(&a.2))
                .then_with(|| a.0.cmp(&b.0))
        });

        let non_sens: Vec<&(String, f64, i64)> = ordered.iter().filter(|(a, _, _)| a != sens).collect();
        let has_sens = allele_freqs.contains_key(sens);

        // Tag unlisted alleles when marker is curated in the catalog.
        if cat_m.is_some() {
            for (a, _, _) in &non_sens {
                if catalog.allele(&gene, pos, a).is_none() {
                    flags.insert("unlisted_allele".to_string());
                }
            }
        }

        let (genotype, status, mutant_wsaf) = if non_sens.is_empty() {
            let st = if sens_syn_reads > 0 && sens_wt_reads == 0 {
                CallStatus::Syn
            } else {
                if sens_syn_reads > 0 {
                    flags.insert("syn_minor".to_string());
                }
                CallStatus::Wt
            };
            (format!("{sens}{pos}"), st, Some(0.0))
        } else if !has_sens {
            if non_sens.len() == 1 {
                (format!("{sens}{pos}{}", non_sens[0].0), CallStatus::Mut, Some(1.0))
            } else {
                let joined = ordered.iter().map(|(a, _, _)| a.as_str()).collect::<Vec<_>>().join("/");
                (format!("{sens}{pos}{joined}"), CallStatus::PolyMut, Some(1.0))
            }
        } else {
            let joined = ordered.iter().map(|(a, _, _)| a.as_str()).collect::<Vec<_>>().join("/");
            let wsaf = non_sens.iter().map(|(_, f, _)| *f).sum::<f64>().clamp(0.0, 1.0);
            (format!("{sens}{pos}{joined}"), CallStatus::Mixed, Some(wsaf))
        };

        let aa_counts = ordered
            .iter()
            .map(|(a, _, r)| format!("{a}:{r}"))
            .collect::<Vec<_>>()
            .join(";");
        let targets: Vec<String> = used_idxs.iter().map(|&i| evals[i].name.clone()).collect();
        let no_call_reads = pre_filter_reads - total_reads_used - artefact_reads_used;

        calls.push(ResistanceCall {
            sample,
            gene,
            gene_id: m.gene_id,
            plasmodb_id,
            aa_position: pos,
            ref_aa: m.ref_aa,
            sensitive_aa: m.sensitive_aa.clone(),
            genotype,
            status,
            aa_counts,
            allele_freqs,
            allele_reads,
            total_reads: total_reads_used,
            artefact_reads: artefact_reads_used,
            no_call_reads,
            pre_filter_reads,
            mutant_wsaf,
            n_targets: targets.len(),
            targets,
            concordant: concordance.legacy_concordant(),
            concordance,
            max_delta_wsaf,
            wsaf_divergent,
            no_call_reason: ".".to_string(),
            target_breakdown,
            flags: flags.into_iter().collect(),
            category,
            group,
            tier,
        });
    }

    report.output_rows = calls.len();
    report.collapsed_rows = calls.len();

    // Curated physically phased within-amplicon windows (deduplicated across overlapping targets,
    // suppressing fallback_for windows when parent window is covered on the same sample).
    let mut phased_windows: Vec<PhasedWindowCall> = Vec::new();
    for sample in &observed_samples {
        let mut emitted_primary: BTreeSet<String> = BTreeSet::new();
        // Pass 1: primary windows (fallback_for == None)
        for w in catalog.windows.iter().filter(|w| w.fallback_for.is_none()) {
            if !w
                .positions
                .iter()
                .all(|&p| policy.allows_category(marker_category(catalog, &w.gene, p)))
            {
                continue;
            }
            let Some(targets_for_gene) = hap_store.get(&(sample.clone(), w.gene.clone())) else {
                continue;
            };
            let gene_id = catalog
                .genes
                .iter()
                .find(|g| g.gene == w.gene)
                .map(|g| g.gene_id.as_str())
                .unwrap_or(&w.gene);
            if let Some(pw) = build_phased_window_call(
                sample,
                &w.window_id,
                &w.label,
                &w.gene,
                gene_id,
                &w.positions,
                &w.sensitive_haplotype,
                &w.named_haplotypes,
                targets_for_gene,
                policy,
            ) {
                emitted_primary.insert(w.window_id.clone());
                phased_windows.push(pw);
            }
        }
        // Pass 2: fallback windows (only when parent window was NOT emitted for this sample)
        for w in catalog.windows.iter().filter(|w| w.fallback_for.is_some()) {
            if !w
                .positions
                .iter()
                .all(|&p| policy.allows_category(marker_category(catalog, &w.gene, p)))
            {
                continue;
            }
            if let Some(parent) = &w.fallback_for {
                if emitted_primary.contains(parent) {
                    continue;
                }
            }
            let Some(targets_for_gene) = hap_store.get(&(sample.clone(), w.gene.clone())) else {
                continue;
            };
            let gene_id = catalog
                .genes
                .iter()
                .find(|g| g.gene == w.gene)
                .map(|g| g.gene_id.as_str())
                .unwrap_or(&w.gene);
            if let Some(pw) = build_phased_window_call(
                sample,
                &w.window_id,
                &w.label,
                &w.gene,
                gene_id,
                &w.positions,
                &w.sensitive_haplotype,
                &w.named_haplotypes,
                targets_for_gene,
                policy,
            ) {
                phased_windows.push(pw);
            }
        }

        // Dynamic `k13_cis_double`: emit ONLY when >=2 nonsynonymous k13 variants co-occur on the same
        // surviving (target, hap_id) passing per-target min_reads / min_share / min_locus_reads.
        if policy.allows_category("drug_resistance") {
        if let Some(k13_targets) = hap_store.get(&(sample.clone(), "k13".to_string())) {
            let mut cis_positions: BTreeSet<i64> = BTreeSet::new();
            let mut sens_by_pos: BTreeMap<i64, String> = BTreeMap::new();
            let mut k13_gid = "1343700".to_string();

            for haps in k13_targets.values() {
                // Compute surviving (callable+artefact) denominator for this target.
                let mut target_denom: i64 = 0;
                let mut target_callable_surv: i64 = 0;
                let mut hap_surviving: Vec<(&HapObs, Vec<(i64, &HapPositionObs)>)> = Vec::new();
                for h in haps.values() {
                    if !h.gene_id.is_empty() {
                        k13_gid = h.gene_id.clone();
                    }
                    let has_any_valid = h
                        .positions
                        .values()
                        .any(|o| matches!(o.bucket, HapPosBucket::Callable | HapPosBucket::Artefact));
                    if has_any_valid {
                        target_denom += h.reads;
                    }
                }
                for h in haps.values() {
                    let ok_r = policy.min_reads == 0 || h.reads >= policy.min_reads;
                    let share = if target_denom > 0 { h.reads as f64 / target_denom as f64 } else { 0.0 };
                    let ok_s = policy.min_share <= 0.0 || share >= policy.min_share;
                    if !ok_r || !ok_s {
                        continue;
                    }
                    let callable_pos: Vec<(i64, &HapPositionObs)> = h
                        .positions
                        .iter()
                        .filter(|(_, o)| o.bucket == HapPosBucket::Callable)
                        .map(|(&p, o)| (p, o))
                        .collect();
                    if !callable_pos.is_empty() {
                        target_callable_surv += h.reads;
                        hap_surviving.push((h, callable_pos));
                    }
                }
                if target_callable_surv < policy.min_locus_reads {
                    continue;
                }
                for (_, callable_pos) in hap_surviving {
                    let nonsyn_pos: Vec<(i64, &str)> = callable_pos
                        .iter()
                        .filter(|(_, o)| o.aa != o.sens_aa)
                        .map(|&(p, o)| (p, o.sens_aa.as_str()))
                        .collect();
                    if nonsyn_pos.len() >= 2 {
                        for (p, sa) in nonsyn_pos {
                            cis_positions.insert(p);
                            sens_by_pos.insert(p, sa.to_string());
                        }
                    }
                }
            }

            if cis_positions.len() >= 2 {
                let positions: Vec<i64> = cis_positions.into_iter().collect();
                let sens_hap: String = positions
                    .iter()
                    .map(|p| sens_by_pos.get(p).map(String::as_str).unwrap_or("?"))
                    .collect();
                let pos_lbl = positions.iter().map(i64::to_string).collect::<Vec<_>>().join("/");
                let label = format!("k13 {pos_lbl} (cis double)");
                let empty_named = BTreeMap::new();
                if let Some(pw) = build_phased_window_call(
                    sample,
                    "k13_cis_double",
                    &label,
                    "k13",
                    &k13_gid,
                    &positions,
                    &sens_hap,
                    &empty_named,
                    k13_targets,
                    policy,
                ) {
                    phased_windows.push(pw);
                }
            }
        }
        }
    }

    // Scope observed markers to policy.categories so prevalence & profile rollups respect categories.
    let scoped_markers: BTreeMap<(String, i64), (String, String, String)> = observed_markers
        .into_iter()
        .filter(|((gene, pos), _)| policy.allows_category(marker_category(catalog, gene, *pos)))
        .collect();

    // Filtered novel CDS variants (when aa_variants_tsv is supplied).
    let novel_variants = if let Some(vtsv) = input.aa_variants_tsv {
        project_novel_variants(vtsv, catalog, metric_idx.as_ref(), input.cohort, policy)?
    } else {
        Vec::new()
    };

    // Cross-amplicon multi-locus profiles & OR rollups.
    let sample_profiles = evaluate_sample_profiles(
        &observed_samples,
        &scoped_markers,
        &calls,
        &phased_windows,
        catalog,
        policy,
    );

    // Cohort strata for prevalence calculations.
    let strata = resolve_strata(&observed_samples, input.cohort);

    // Per-allele prevalence with Wilson 95% CIs and naive allele frequencies.
    let allele_prevalence = compute_allele_prevalence(
        &strata,
        &scoped_markers,
        &calls,
        catalog,
        input.cohort,
    );

    // Phased-window & multi-locus profile prevalence.
    let haplotype_prevalence = compute_haplotype_prevalence(
        &strata,
        &phased_windows,
        &sample_profiles,
        catalog,
        policy,
    );

    // Positive control validation & negative control leak checks.
    let (control_validations, negative_control_leaks) =
        evaluate_controls(&calls, &phased_windows, catalog, input.cohort);

    Ok(ResistanceBundle {
        schema_version: RESISTANCE_BUNDLE_SCHEMA_VERSION,
        catalog_version: catalog.catalog_version,
        calls,
        phased_windows,
        sample_profiles,
        allele_prevalence,
        haplotype_prevalence,
        novel_variants,
        control_validations,
        negative_control_leaks,
        report,
    })
}

pub fn format_resistance_summary_tsv(
    bundle: &ResistanceBundle,
    columns: &[ColumnSpec],
) -> Result<String> {
    let mut out = String::new();
    if columns.is_empty() {
        out.push_str(RESISTANCE_SUMMARY_V2_HEADER);
    } else {
        write_header_from_specs(&mut out, columns);
    }

    for c in &bundle.calls {
        let targets = c.targets.join(";");
        let flags = c.flags.join(";");
        let wsaf_str = match c.mutant_wsaf {
            Some(v) => format!("{v:.4}"),
            None => "NA".to_string(),
        };
        let delta_str = match c.max_delta_wsaf {
            Some(v) => format!("{v:.4}"),
            None => "NA".to_string(),
        };

        if columns.is_empty() {
            writeln!(
                out,
                "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                c.sample,
                c.gene,
                c.gene_id,
                c.aa_position,
                c.ref_aa,
                c.sensitive_aa,
                c.genotype,
                c.status.as_str(),
                c.aa_counts,
                c.total_reads,
                c.no_call_reads,
                wsaf_str,
                c.n_targets,
                targets,
                c.concordant,
                flags,
                c.no_call_reason,
                c.concordance.as_str(),
                delta_str,
                c.artefact_reads,
                c.target_breakdown,
                c.category,
                c.group,
                c.tier,
            )?;
        } else {
            for (ci, col) in columns.iter().enumerate() {
                if ci > 0 {
                    out.push('\t');
                }
                match col.source.as_str() {
                    "sample" => out.push_str(&c.sample),
                    "gene" => out.push_str(&c.gene),
                    "gene_id" => out.push_str(&c.gene_id),
                    "plasmodb_id" => out.push_str(&c.plasmodb_id),
                    "aa_position" => write!(out, "{}", c.aa_position)?,
                    "ref_aa" => out.push_str(&c.ref_aa),
                    "sensitive_aa" => out.push_str(&c.sensitive_aa),
                    "genotype" => out.push_str(&c.genotype),
                    "status" => out.push_str(c.status.as_str()),
                    "aa_counts" => out.push_str(&c.aa_counts),
                    "total_reads" => write!(out, "{}", c.total_reads)?,
                    "artefact_reads" => write!(out, "{}", c.artefact_reads)?,
                    "no_call_reads" => write!(out, "{}", c.no_call_reads)?,
                    "pre_filter_reads" => write!(out, "{}", c.pre_filter_reads)?,
                    "mutant_wsaf" => out.push_str(&wsaf_str),
                    "n_targets" => write!(out, "{}", c.n_targets)?,
                    "targets" => out.push_str(&targets),
                    "concordant" => write!(out, "{}", c.concordant)?,
                    "concordance" => out.push_str(c.concordance.as_str()),
                    "max_delta_wsaf" => out.push_str(&delta_str),
                    "no_call_reason" => out.push_str(&c.no_call_reason),
                    "target_breakdown" => out.push_str(&c.target_breakdown),
                    "flags" => out.push_str(&flags),
                    "category" => out.push_str(&c.category),
                    "group" => out.push_str(&c.group),
                    "tier" => out.push_str(&c.tier),
                    other => bail!("unknown resistance export column '{other}'"),
                }
            }
            out.push('\n');
        }
    }
    Ok(out)
}

pub const WILSON_Z_95: f64 = 1.959_963_984_540_054;

/// Exact Wilson score 95% confidence interval (`n == 0 -> None`).
pub fn wilson_ci_95(k: usize, n: usize) -> Option<(f64, f64)> {
    if n == 0 {
        return None;
    }
    let nf = n as f64;
    let p = (k as f64) / nf;
    let z = WILSON_Z_95;
    let z2 = z * z;
    let d = 1.0 + z2 / nf;
    let center = (p + z2 / (2.0 * nf)) / d;
    let half = (z * (p * (1.0 - p) / nf + z2 / (4.0 * nf * nf)).sqrt()) / d;
    Some(((center - half).max(0.0), (center + half).min(1.0)))
}

fn median_i64(values: &mut [i64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    values.sort_unstable();
    let mid = values.len() / 2;
    if values.len() % 2 == 1 {
        Some(values[mid] as f64)
    } else {
        Some((values[mid - 1] + values[mid]) as f64 / 2.0)
    }
}

fn evaluate_sample_profiles(
    samples: &BTreeSet<String>,
    observed_markers: &BTreeMap<(String, i64), (String, String, String)>,
    calls: &[ResistanceCall],
    phased_windows: &[PhasedWindowCall],
    catalog: &ResistanceCatalog,
    policy: &FilterPolicy,
) -> Vec<SampleProfileCall> {
    let call_map: HashMap<(&str, &str, i64), &ResistanceCall> = calls
        .iter()
        .map(|c| ((c.sample.as_str(), c.gene.as_str(), c.aa_position), c))
        .collect();
    let win_map: HashMap<(&str, &str), &PhasedWindowCall> = phased_windows
        .iter()
        .map(|w| ((w.sample.as_str(), w.window_id.as_str()), w))
        .collect();

    let mut out: Vec<SampleProfileCall> = Vec::new();
    for prof in &catalog.profiles {
        // Emit a profile iff its component categories are allowed and at least one component marker is present.
        if !prof
            .components
            .iter()
            .all(|c| policy.allows_category(marker_category(catalog, &c.gene, c.aa_position)))
        {
            continue;
        }
        let any_in_panel = prof
            .components
            .iter()
            .any(|c| observed_markers.contains_key(&(c.gene.clone(), c.aa_position)));
        if !any_in_panel {
            continue;
        }
        let kind_str = match prof.kind {
            ProfileKind::And => "and",
            ProfileKind::Any => "any",
        };
        let dg_str = drug_group_str(prof.drug_group).to_string();

        for sample in samples {
            let mut component_wsafs: BTreeMap<String, Option<f64>> = BTreeMap::new();
            for comp in &prof.components {
                let key = format!("{}:{}:{}", comp.gene, comp.aa_position, comp.aa);
                let w = call_map
                    .get(&(sample.as_str(), comp.gene.as_str(), comp.aa_position))
                    .filter(|c| c.status.is_genotyped())
                    .map(|c| c.allele_freqs.get(&comp.aa).copied().unwrap_or(0.0));
                component_wsafs.insert(key, w);
            }

            match prof.kind {
                ProfileKind::And => {
                    // Partition components into independent phasing units (preferring curated physically phased windows).
                    struct UnitEval {
                        label: String,
                        genotyped: bool,
                        w: f64,
                    }
                    let mut assigned: Vec<bool> = vec![false; prof.components.len()];
                    let mut units: Vec<UnitEval> = Vec::new();

                    for wid in &prof.preferred_windows {
                        let Some(wdef) = catalog.window(wid) else { continue };
                        let matching_idxs: Vec<usize> = prof
                            .components
                            .iter()
                            .enumerate()
                            .filter(|&(i, c)| {
                                !assigned[i]
                                    && c.gene.eq_ignore_ascii_case(&wdef.gene)
                                    && wdef.positions.contains(&c.aa_position)
                            })
                            .map(|(i, _)| i)
                            .collect();
                        if matching_idxs.len() < 2 {
                            continue;
                        }
                        if let Some(pw) = win_map.get(&(sample.as_str(), wid.as_str())) {
                            if pw.status.is_genotyped() {
                                // Sum frequencies of phased haplotypes carrying ALL required alleles in cis.
                                let mut w_u = 0.0_f64;
                                for (hap, &freq) in &pw.haplotypes {
                                    let bytes = hap.as_bytes();
                                    let ok = matching_idxs.iter().all(|&ci| {
                                        let comp = &prof.components[ci];
                                        wdef.positions
                                            .iter()
                                            .position(|&p| p == comp.aa_position)
                                            .and_then(|pi| bytes.get(pi))
                                            .is_some_and(|&b| comp.aa.len() == 1 && b == comp.aa.as_bytes()[0])
                                    });
                                    if ok {
                                        w_u += freq;
                                    }
                                }
                                for &ci in &matching_idxs {
                                    assigned[ci] = true;
                                }
                                units.push(UnitEval {
                                    label: wid.clone(),
                                    genotyped: true,
                                    w: w_u.clamp(0.0, 1.0),
                                });
                            }
                        }
                    }

                    for (i, comp) in prof.components.iter().enumerate() {
                        if assigned[i] {
                            continue;
                        }
                        let lbl = format!("{}:{}", comp.gene, comp.aa_position);
                        match call_map.get(&(sample.as_str(), comp.gene.as_str(), comp.aa_position)) {
                            Some(c) if c.status.is_genotyped() => {
                                let w_u = c.allele_freqs.get(&comp.aa).copied().unwrap_or(0.0);
                                units.push(UnitEval {
                                    label: lbl,
                                    genotyped: true,
                                    w: w_u.clamp(0.0, 1.0),
                                });
                            }
                            _ => {
                                units.push(UnitEval {
                                    label: lbl,
                                    genotyped: false,
                                    w: 0.0,
                                });
                            }
                        }
                    }

                    let missing_units: Vec<String> =
                        units.iter().filter(|u| !u.genotyped).map(|u| u.label.clone()).collect();
                    let any_missing = !missing_units.is_empty();
                    let any_zero = units.iter().any(|u| u.genotyped && u.w <= 1e-12);
                    let n_units = units.len();
                    let n_mixed = units
                        .iter()
                        .filter(|u| u.genotyped && u.w > 1e-12 && u.w < 1.0 - 1e-12)
                        .count();

                    let mut flags: Vec<String> = Vec::new();
                    let (state, phasing_basis, is_complete, w_min_cis, w_max_cis) = if any_zero {
                        (ProfileState::Absent, "absent", !any_missing, Some(0.0), Some(0.0))
                    } else if any_missing {
                        (ProfileState::Incomplete, "incomplete", false, None, None)
                    } else {
                        let sum_w: f64 = units.iter().map(|u| u.w).sum();
                        let w_min = (sum_w - (n_units as f64 - 1.0)).max(0.0);
                        let w_max = units.iter().map(|u| u.w).fold(1.0_f64, f64::min);
                        if n_mixed == 0 {
                            (ProfileState::Confirmed, "monoclonal", true, Some(w_min), Some(w_max))
                        } else if n_mixed == 1 {
                            (ProfileState::Confirmed, "single_mixed_unit", true, Some(w_min), Some(w_max))
                        } else if policy
                            .pigeonhole_min_cis
                            .is_some_and(|tau| w_min > 0.0 && w_min >= tau - 1e-12)
                        {
                            flags.push("pigeonhole".to_string());
                            (ProfileState::Confirmed, "pigeonhole", true, Some(w_min), Some(w_max))
                        } else {
                            (ProfileState::Possible, "ambiguous", true, Some(w_min), Some(w_max))
                        }
                    };

                    out.push(SampleProfileCall {
                        sample: sample.clone(),
                        profile_id: prof.profile_id.clone(),
                        label: prof.label.clone(),
                        drug_group: dg_str.clone(),
                        kind: kind_str.to_string(),
                        state,
                        phasing_basis: phasing_basis.to_string(),
                        is_complete,
                        w_min_cis,
                        w_max_cis,
                        n_units,
                        n_mixed_units: n_mixed,
                        missing_units,
                        component_wsafs,
                        flags,
                    });
                }
                ProfileKind::Any => {
                    // Group components by unique marker (gene, aa_position).
                    let mut all_markers: BTreeMap<(&str, i64), Vec<&str>> = BTreeMap::new();
                    for comp in &prof.components {
                        all_markers
                            .entry((comp.gene.as_str(), comp.aa_position))
                            .or_default()
                            .push(comp.aa.as_str());
                    }
                    let total_catalog_markers = all_markers.len();
                    let by_marker: BTreeMap<(&str, i64), Vec<&str>> = all_markers
                        .into_iter()
                        .filter(|((g, pos), _)| observed_markers.contains_key(&((*g).to_string(), *pos)))
                        .collect();
                    let n_units = by_marker.len();
                    let mut missing_units: Vec<String> = Vec::new();
                    let mut max_w = 0.0_f64;
                    let mut sum_w = 0.0_f64;
                    let mut n_mixed = 0usize;
                    let mut any_carrier = false;

                    for ((g, pos), req_aas) in &by_marker {
                        match call_map.get(&(sample.as_str(), *g, *pos)) {
                            Some(c) if c.status.is_genotyped() => {
                                let w: f64 = req_aas
                                    .iter()
                                    .map(|a| c.allele_freqs.get(*a).copied().unwrap_or(0.0))
                                    .sum();
                                if w > 1e-12 {
                                    any_carrier = true;
                                    max_w = max_w.max(w);
                                    sum_w += w;
                                    if w < 1.0 - 1e-12 {
                                        n_mixed += 1;
                                    }
                                }
                            }
                            _ => {
                                missing_units.push(format!("{g}:{pos}"));
                            }
                        }
                    }

                    let any_missing = !missing_units.is_empty();
                    let (state, phasing_basis, is_complete, w_min_cis, w_max_cis) = if any_carrier {
                        (
                            ProfileState::Confirmed,
                            "or_carrier",
                            !any_missing,
                            Some(max_w.min(1.0)),
                            Some(sum_w.min(1.0)),
                        )
                    } else if any_missing {
                        (ProfileState::Incomplete, "incomplete", false, None, None)
                    } else {
                        (ProfileState::Absent, "or_non_carrier", true, Some(0.0), Some(0.0))
                    };
                    let mut flags = Vec::new();
                    if n_units < total_catalog_markers {
                        flags.push(format!("panel_partial_coverage:{n_units}/{total_catalog_markers}"));
                    }

                    out.push(SampleProfileCall {
                        sample: sample.clone(),
                        profile_id: prof.profile_id.clone(),
                        label: prof.label.clone(),
                        drug_group: dg_str.clone(),
                        kind: kind_str.to_string(),
                        state,
                        phasing_basis: phasing_basis.to_string(),
                        is_complete,
                        w_min_cis,
                        w_max_cis,
                        n_units,
                        n_mixed_units: n_mixed,
                        missing_units,
                        component_wsafs,
                        flags,
                    });
                }
            }
        }
    }
    out
}

/// Filters `observed_samples` to the active cohort scope (clinical/controls, QC pass, and optional brush).
fn resolve_eligible_samples(
    observed_samples: &BTreeSet<String>,
    cohort: Option<&CohortConfig>,
) -> Vec<String> {
    let exclude_qc_fail = cohort.and_then(|c| c.exclude_qc_fail).unwrap_or(true);
    let include_controls = cohort
        .and_then(|c| c.controls.as_deref())
        .is_some_and(|s| s.eq_ignore_ascii_case("include"));
    let brushed_only = cohort
        .and_then(|c| c.scope.as_deref())
        .is_some_and(|s| s.eq_ignore_ascii_case("brushed"));

    let mut eligible: Vec<String> = Vec::new();
    for s in observed_samples {
        let entry = cohort.and_then(|c| c.samples.get(s));
        let role = entry.and_then(|e| e.role.as_deref()).unwrap_or("clinical");
        if !include_controls && !role.eq_ignore_ascii_case("clinical") {
            continue;
        }
        if exclude_qc_fail && entry.and_then(|e| e.qc_pass) == Some(false) {
            continue;
        }
        if brushed_only && entry.and_then(|e| e.brushed) != Some(true) {
            continue;
        }
        eligible.push(s.clone());
    }
    eligible
}

/// Resolves eligible sample lists per stratum `(stratum_key, stratum_value, samples)`.
fn resolve_strata(
    observed_samples: &BTreeSet<String>,
    cohort: Option<&CohortConfig>,
) -> Vec<(String, String, Vec<String>)> {
    let eligible = resolve_eligible_samples(observed_samples, cohort);

    let stratify_key = cohort
        .and_then(|c| c.stratify_by.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let Some(skey) = stratify_key else {
        return vec![("all".to_string(), "all".to_string(), eligible)];
    };

    let mut grouped: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for s in &eligible {
        let entry = cohort.and_then(|c| c.samples.get(s));
        let val = entry
            .and_then(|e| match skey {
                "plate" => e.plate.as_deref(),
                "project" => e.project.as_deref(),
                other => e.attributes.get(other).map(String::as_str),
            })
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .unwrap_or("Unassigned");
        grouped.entry(val.to_string()).or_default().push(s.clone());
    }

    let mut out: Vec<(String, String, Vec<String>)> = grouped
        .into_iter()
        .map(|(val, samps)| (skey.to_string(), val, samps))
        .collect();
    out.push(("all".to_string(), "all".to_string(), eligible));
    out
}

fn compute_allele_prevalence(
    strata: &[(String, String, Vec<String>)],
    observed_markers: &BTreeMap<(String, i64), (String, String, String)>,
    calls: &[ResistanceCall],
    catalog: &ResistanceCatalog,
    cohort: Option<&CohortConfig>,
) -> Vec<AllelePrevalenceRow> {
    let call_map: HashMap<(&str, &str, i64), &ResistanceCall> = calls
        .iter()
        .map(|c| ((c.sample.as_str(), c.gene.as_str(), c.aa_position), c))
        .collect();

    // Panel-proxy polyclonal detector: sample is polyclonal if MIXED or POLY_MUT at any genotyped marker.
    let mut panel_polyclonal: BTreeSet<&str> = BTreeSet::new();
    for c in calls {
        if matches!(c.status, CallStatus::Mixed | CallStatus::PolyMut) {
            panel_polyclonal.insert(c.sample.as_str());
        }
    }

    let mut out: Vec<AllelePrevalenceRow> = Vec::new();
    for (stratum_key, stratum_value, samples) in strata {
        for ((gene, pos), (gid, ref_aa, sens_aa)) in observed_markers {
            let cat_m = catalog.marker(gene, *pos);
            let cat_g = catalog.genes.iter().find(|g| g.gene.eq_ignore_ascii_case(gene));
            let plasmodb_id = cat_m
                .map(|cm| cm.plasmodb_id.clone())
                .or_else(|| cat_g.map(|cg| cg.plasmodb_id.clone()))
                .unwrap_or_else(|| gid.clone());
            let category = cat_m
                .map(|cm| marker_category_str(cm.category))
                .or_else(|| cat_g.map(|cg| marker_category_str(cg.default_category)))
                .unwrap_or("background")
                .to_string();
            let group = cat_m
                .map(|cm| drug_group_str(cm.drug_group))
                .or_else(|| cat_g.map(|cg| drug_group_str(cg.default_drug_group)))
                .unwrap_or("background")
                .to_string();

            let n_eligible = samples.len();
            let mut genotyped_calls: Vec<&ResistanceCall> = Vec::new();
            let mut n_artefact = 0usize;
            let mut n_no_call = 0usize;
            let mut discordant_n = 0usize;
            let mut depths: Vec<i64> = Vec::new();
            let mut allele_set: BTreeSet<String> = BTreeSet::new();

            // Include curated alleles for this marker (including sensitive alleles like mdr1 N86).
            for a in catalog
                .alleles
                .iter()
                .filter(|a| a.gene.eq_ignore_ascii_case(gene) && a.aa_position == *pos)
            {
                allele_set.insert(a.aa.clone());
            }

            for s in samples {
                match call_map.get(&(s.as_str(), gene.as_str(), *pos)) {
                    Some(&c) if c.status.is_genotyped() => {
                        genotyped_calls.push(c);
                        depths.push(c.total_reads);
                        if c.concordance == ConcordanceState::Discordant {
                            discordant_n += 1;
                        }
                        for a in c.allele_freqs.keys() {
                            allele_set.insert(a.clone());
                        }
                    }
                    Some(&c) if c.status == CallStatus::Artefact => n_artefact += 1,
                    _ => n_no_call += 1,
                }
            }

            // Always include sensitive_aa if no other alleles were listed/observed.
            if allele_set.is_empty() {
                allele_set.insert(sens_aa.clone());
            }

            let n_genotyped = genotyped_calls.len();
            let call_rate = if n_eligible > 0 {
                Some(n_genotyped as f64 / n_eligible as f64)
            } else {
                None
            };
            let n_single = genotyped_calls.iter().filter(|c| c.allele_freqs.len() == 1).count();
            let median_depth = median_i64(&mut depths);

            // Determine monoclonal rule & monoclonal sample subset M ⊆ G.
            let all_have_coi = n_genotyped > 0
                && genotyped_calls.iter().all(|c| {
                    cohort
                        .and_then(|ch| ch.samples.get(&c.sample))
                        .and_then(|e| e.coi)
                        .is_some()
                });
            let monoclonal_rule = if all_have_coi { "coi" } else { "panel_proxy" };
            let mono_calls: Vec<&ResistanceCall> = genotyped_calls
                .iter()
                .copied()
                .filter(|c| {
                    if let Some(coi) = cohort.and_then(|ch| ch.samples.get(&c.sample)).and_then(|e| e.coi) {
                        coi <= 1.0 + 1e-9
                    } else {
                        !panel_polyclonal.contains(c.sample.as_str())
                    }
                })
                .collect();
            let n_mono = mono_calls.len();

            for allele in allele_set {
                let is_sens = allele == *sens_aa;
                let cat_a = catalog.allele(gene, *pos, &allele);
                let allele_role = if is_sens {
                    "sensitive"
                } else if cat_a.is_some() {
                    "listed"
                } else {
                    "unlisted"
                };
                let tier = cat_a.map(|a| clinical_tier_str(a.tier)).unwrap_or(".").to_string();
                let direction = cat_a
                    .map(|a| selective_direction_str(a.direction))
                    .unwrap_or("neutral")
                    .to_string();

                let mut k_pure = 0usize;
                let mut k_mixed = 0usize;
                let mut k_other = 0usize;
                let mut k_wt = 0usize;
                let mut k_pure_single = 0usize;
                let mut wsaf_sum = 0.0_f64;

                for c in &genotyped_calls {
                    let f_a = c.allele_freqs.get(&allele).copied().unwrap_or(0.0);
                    let f_s = c.allele_freqs.get(sens_aa).copied().unwrap_or(0.0);
                    wsaf_sum += f_a;
                    let is_single_a = c.allele_freqs.len() == 1 && f_a > 0.0;
                    if is_single_a {
                        k_pure_single += 1;
                    }
                    let is_wt_only = matches!(c.status, CallStatus::Wt | CallStatus::Syn);
                    if is_sens {
                        if is_wt_only {
                            k_pure += 1;
                        } else if f_s > 0.0 {
                            k_mixed += 1;
                        } else {
                            k_other += 1;
                        }
                    } else if f_a > 0.0 && f_s <= 0.0 {
                        // Single-allele MUT or 100%-mutant POLY_MUT carrying `allele`.
                        k_pure += 1;
                    } else if f_a > 0.0 && f_s > 0.0 {
                        // MIXED carrying `allele` alongside sensitive `s`.
                        k_mixed += 1;
                    } else if is_wt_only {
                        k_wt += 1;
                    } else {
                        // Genotyped carrying only other non-sensitive alleles.
                        k_other += 1;
                    }
                }

                let k_any = k_pure + k_mixed;
                let prev_any = (n_genotyped > 0).then(|| k_any as f64 / n_genotyped as f64);
                let (any_lo, any_hi) = wilson_ci_95(k_any, n_genotyped).map_or((None, None), |(l, h)| (Some(l), Some(h)));
                let prev_pure = (n_genotyped > 0).then(|| k_pure as f64 / n_genotyped as f64);
                let (pure_lo, pure_hi) = wilson_ci_95(k_pure, n_genotyped).map_or((None, None), |(l, h)| (Some(l), Some(h)));
                let prev_mixed = (n_genotyped > 0).then(|| k_mixed as f64 / n_genotyped as f64);
                let prev_excl_mix = (n_single > 0).then(|| k_pure_single as f64 / n_single as f64);
                let (excl_lo, excl_hi) = wilson_ci_95(k_pure_single, n_single).map_or((None, None), |(l, h)| (Some(l), Some(h)));
                let mean_wsaf = (n_genotyped > 0).then(|| wsaf_sum / n_genotyped as f64);
                let k_mono = mono_calls
                    .iter()
                    .filter(|c| c.allele_freqs.len() == 1 && c.allele_freqs.contains_key(&allele))
                    .count();
                let monoclonal_freq = (n_mono > 0).then(|| k_mono as f64 / n_mono as f64);

                out.push(AllelePrevalenceRow {
                    stratum_key: stratum_key.clone(),
                    stratum_value: stratum_value.clone(),
                    gene: gene.clone(),
                    gene_id: gid.clone(),
                    plasmodb_id: plasmodb_id.clone(),
                    aa_position: *pos,
                    variant: format!("{plasmodb_id}:{pos}:{allele}"),
                    ref_aa: ref_aa.clone(),
                    sensitive_aa: sens_aa.clone(),
                    allele,
                    allele_role: allele_role.to_string(),
                    category: category.clone(),
                    group: group.clone(),
                    tier,
                    direction,
                    n_eligible,
                    n_genotyped,
                    n_artefact,
                    n_no_call,
                    call_rate,
                    k_any,
                    prev_any,
                    any_lo,
                    any_hi,
                    k_pure,
                    prev_pure,
                    pure_lo,
                    pure_hi,
                    k_mixed,
                    prev_mixed,
                    k_other,
                    k_wt,
                    n_single,
                    k_pure_single,
                    prev_excl_mix,
                    excl_lo,
                    excl_hi,
                    mean_wsaf,
                    n_mono,
                    monoclonal_freq,
                    monoclonal_rule: monoclonal_rule.to_string(),
                    median_depth,
                    discordant_n,
                });
            }
        }
    }
    out
}

fn compute_haplotype_prevalence(
    strata: &[(String, String, Vec<String>)],
    phased_windows: &[PhasedWindowCall],
    sample_profiles: &[SampleProfileCall],
    catalog: &ResistanceCatalog,
    policy: &FilterPolicy,
) -> Vec<HaplotypePrevalenceRow> {
    let denom_str = match policy.profile_denominator {
        ProfileDenominator::CompleteOnly => "complete_only",
        ProfileDenominator::AllResolved => "all_resolved",
    };

    let win_by_id_sample: HashMap<(&str, &str), &PhasedWindowCall> = phased_windows
        .iter()
        .map(|w| ((w.window_id.as_str(), w.sample.as_str()), w))
        .collect();
    let prof_by_id_sample: HashMap<(&str, &str), &SampleProfileCall> = sample_profiles
        .iter()
        .map(|p| ((p.profile_id.as_str(), p.sample.as_str()), p))
        .collect();

    let distinct_windows: BTreeMap<String, (String, String, String, String)> = phased_windows
        .iter()
        .map(|w| {
            let loci = w
                .positions
                .iter()
                .map(|p| format!("{}:{p}", w.gene))
                .collect::<Vec<_>>()
                .join(",");
            let dg = catalog
                .genes
                .iter()
                .find(|g| g.gene.eq_ignore_ascii_case(&w.gene))
                .map(|g| drug_group_str(g.default_drug_group))
                .unwrap_or("background")
                .to_string();
            (
                w.window_id.clone(),
                (w.label.clone(), dg, loci, w.sensitive_haplotype.clone()),
            )
        })
        .collect();

    let distinct_profiles: BTreeSet<String> = sample_profiles
        .iter()
        .map(|p| p.profile_id.clone())
        .collect();

    let mut out: Vec<HaplotypePrevalenceRow> = Vec::new();

    for (stratum_key, stratum_value, samples) in strata {
        let n_eligible = samples.len();

        // 1. Physically phased within-amplicon windows (possible_n == 0 always).
        for (wid, (label, group, loci, sens_hap)) in &distinct_windows {
            let mut genotyped: Vec<&PhasedWindowCall> = Vec::new();
            let mut n_incomplete = 0usize;
            let mut hap_set: BTreeSet<String> = BTreeSet::new();
            for s in samples {
                match win_by_id_sample.get(&(wid.as_str(), s.as_str())) {
                    Some(&w) if w.status.is_genotyped() => {
                        genotyped.push(w);
                        for h in w.haplotypes.keys() {
                            hap_set.insert(h.clone());
                        }
                    }
                    _ => n_incomplete += 1,
                }
            }
            let n_complete = genotyped.len();
            for hap in hap_set {
                let mut n_confirmed = 0usize;
                let mut wsaf_sum = 0.0_f64;
                for w in &genotyped {
                    let f = w.haplotypes.get(&hap).copied().unwrap_or(0.0);
                    wsaf_sum += f;
                    if f > 0.0 {
                        n_confirmed += 1;
                    }
                }
                let n_absent = n_complete.saturating_sub(n_confirmed);
                let prev = (n_complete > 0).then(|| n_confirmed as f64 / n_complete as f64);
                let (lo, hi) = wilson_ci_95(n_confirmed, n_complete).map_or((None, None), |(l, h)| (Some(l), Some(h)));
                let mean_wsaf = (n_complete > 0).then(|| wsaf_sum / n_complete as f64);
                out.push(HaplotypePrevalenceRow {
                    stratum_key: stratum_key.clone(),
                    stratum_value: stratum_value.clone(),
                    haplotype_kind: "phased_window".to_string(),
                    group_id: wid.clone(),
                    label: label.clone(),
                    group: group.clone(),
                    loci: loci.clone(),
                    haplotype: hap.clone(),
                    is_sensitive: hap == *sens_hap,
                    n_eligible,
                    n_complete,
                    n_confirmed,
                    n_confirmed_partial: 0,
                    n_possible: 0,
                    n_absent,
                    n_absent_partial: 0,
                    n_incomplete,
                    prev_lower: prev,
                    lower_lo: lo,
                    lower_hi: hi,
                    prev_upper: prev,
                    upper_lo: lo,
                    upper_hi: hi,
                    mean_wsaf,
                    denominator_rule: denom_str.to_string(),
                    pigeonhole_min_cis: policy.pigeonhole_min_cis,
                });
            }
        }

        // 2. Cross-amplicon multi-locus profiles & OR rollups.
        for pid in &distinct_profiles {
            let Some(pdef) = catalog.profile(pid) else { continue };
            let loci = pdef
                .components
                .iter()
                .map(|c| format!("{}:{}:{}", c.gene, c.aa_position, c.aa))
                .collect::<Vec<_>>()
                .join(",");
            let group = drug_group_str(pdef.drug_group).to_string();
            let kind_label = match pdef.kind {
                ProfileKind::And => "multilocus_profile",
                ProfileKind::Any => "or_rollup",
            };

            let mut n_confirmed_complete = 0usize;
            let mut n_confirmed_partial = 0usize;
            let mut n_possible = 0usize;
            let mut n_absent_complete = 0usize;
            let mut n_absent_partial = 0usize;
            let mut n_incomplete = 0usize;

            for s in samples {
                match prof_by_id_sample.get(&(pid.as_str(), s.as_str())) {
                    Some(&p) => match p.state {
                        ProfileState::Confirmed => {
                            if p.is_complete {
                                n_confirmed_complete += 1;
                            } else {
                                n_confirmed_partial += 1;
                            }
                        }
                        ProfileState::Possible => n_possible += 1,
                        ProfileState::Absent => {
                            if p.is_complete {
                                n_absent_complete += 1;
                            } else {
                                n_absent_partial += 1;
                            }
                        }
                        ProfileState::Incomplete => n_incomplete += 1,
                    },
                    None => n_incomplete += 1,
                }
            }

            let (n_denom, k_conf) = match (pdef.kind, policy.profile_denominator) {
                (ProfileKind::And, ProfileDenominator::CompleteOnly) => {
                    (n_confirmed_complete + n_possible + n_absent_complete, n_confirmed_complete)
                }
                (ProfileKind::And, ProfileDenominator::AllResolved) => (
                    n_confirmed_complete + n_possible + n_absent_complete + n_absent_partial,
                    n_confirmed_complete,
                ),
                (ProfileKind::Any, ProfileDenominator::CompleteOnly) => {
                    (n_confirmed_complete + n_absent_complete, n_confirmed_complete)
                }
                (ProfileKind::Any, ProfileDenominator::AllResolved) => (
                    n_confirmed_complete + n_confirmed_partial + n_absent_complete,
                    n_confirmed_complete + n_confirmed_partial,
                ),
            };
            let k_upper = k_conf + n_possible;
            let prev_lower = (n_denom > 0).then(|| k_conf as f64 / n_denom as f64);
            let (lower_lo, lower_hi) = wilson_ci_95(k_conf, n_denom).map_or((None, None), |(l, h)| (Some(l), Some(h)));
            let prev_upper = (n_denom > 0).then(|| k_upper as f64 / n_denom as f64);
            let (upper_lo, upper_hi) = wilson_ci_95(k_upper, n_denom).map_or((None, None), |(l, h)| (Some(l), Some(h)));

            out.push(HaplotypePrevalenceRow {
                stratum_key: stratum_key.clone(),
                stratum_value: stratum_value.clone(),
                haplotype_kind: kind_label.to_string(),
                group_id: pid.clone(),
                label: pdef.label.clone(),
                group,
                loci,
                haplotype: pdef.label.clone(),
                is_sensitive: false,
                n_eligible,
                n_complete: n_denom,
                n_confirmed: k_conf,
                n_confirmed_partial,
                n_possible,
                n_absent: n_absent_complete,
                n_absent_partial,
                n_incomplete,
                prev_lower,
                lower_lo,
                lower_hi,
                prev_upper,
                upper_lo,
                upper_hi,
                mean_wsaf: None,
                denominator_rule: denom_str.to_string(),
                pigeonhole_min_cis: policy.pigeonhole_min_cis,
            });
        }
    }
    out
}

fn evaluate_controls(
    calls: &[ResistanceCall],
    phased_windows: &[PhasedWindowCall],
    catalog: &ResistanceCatalog,
    cohort: Option<&CohortConfig>,
) -> (Vec<ControlValidationRow>, Vec<NegativeControlLeak>) {
    let Some(ch) = cohort else {
        return (Vec::new(), Vec::new());
    };
    let call_map: HashMap<(&str, &str, i64), &ResistanceCall> = calls
        .iter()
        .map(|c| ((c.sample.as_str(), c.gene.as_str(), c.aa_position), c))
        .collect();
    let win_map: HashMap<(&str, &str), &PhasedWindowCall> = phased_windows
        .iter()
        .map(|w| ((w.sample.as_str(), w.window_id.as_str()), w))
        .collect();

    let mut validations: Vec<ControlValidationRow> = Vec::new();
    let mut leaks: Vec<NegativeControlLeak> = Vec::new();

    for (sample, entry) in &ch.samples {
        let role = entry.role.as_deref().unwrap_or("clinical");
        if role.eq_ignore_ascii_case("positive") {
            let Some(strain_name) = entry.strain.as_deref() else { continue };
            let Some(strain_def) = catalog.control_strain(strain_name) else { continue };
            for (mk, exp_aa) in &strain_def.expected_markers {
                let Some((gene, pos_s)) = mk.split_once(':') else { continue };
                let Ok(pos) = pos_s.parse::<i64>() else { continue };
                let Some(&c) = call_map.get(&(sample.as_str(), gene, pos)) else { continue };
                let (observed, verdict) = if !c.status.is_genotyped() {
                    (c.genotype.clone(), "no_call")
                } else if c.allele_freqs.len() == 1 && c.allele_freqs.contains_key(exp_aa) {
                    (exp_aa.clone(), "match")
                } else if c.allele_freqs.contains_key(exp_aa) {
                    (c.genotype.clone(), "mixed_unexpected")
                } else {
                    (c.genotype.clone(), "mismatch")
                };
                validations.push(ControlValidationRow {
                    sample: sample.clone(),
                    strain: strain_def.strain.clone(),
                    kind: "marker".to_string(),
                    target_key: mk.clone(),
                    expected: exp_aa.clone(),
                    observed,
                    status: c.status.as_str().to_string(),
                    verdict: verdict.to_string(),
                    total_reads: c.total_reads,
                });
            }
            for (wid, exp_hap) in &strain_def.expected_windows {
                let Some(&w) = win_map.get(&(sample.as_str(), wid.as_str())) else { continue };
                let (observed, verdict) = if !w.status.is_genotyped() {
                    (w.top_haplotype.clone(), "no_call")
                } else if w.haplotypes.len() == 1 && w.haplotypes.contains_key(exp_hap) {
                    (exp_hap.clone(), "match")
                } else if w.haplotypes.contains_key(exp_hap) {
                    (w.haplotypes.keys().cloned().collect::<Vec<_>>().join("/"), "mixed_unexpected")
                } else {
                    (w.top_haplotype.clone(), "mismatch")
                };
                validations.push(ControlValidationRow {
                    sample: sample.clone(),
                    strain: strain_def.strain.clone(),
                    kind: "window".to_string(),
                    target_key: wid.clone(),
                    expected: exp_hap.clone(),
                    observed,
                    status: w.status.as_str().to_string(),
                    verdict: verdict.to_string(),
                    total_reads: w.total_reads,
                });
            }
        } else if role.eq_ignore_ascii_case("negative") {
            for c in calls.iter().filter(|c| c.sample == *sample && c.status.is_genotyped()) {
                leaks.push(NegativeControlLeak {
                    sample: sample.clone(),
                    gene: c.gene.clone(),
                    aa_position: c.aa_position,
                    genotype: c.genotype.clone(),
                    status: c.status,
                    total_reads: c.total_reads,
                });
            }
        }
    }
    (validations, leaks)
}

fn fmt_opt_f64_4(v: Option<f64>) -> String {
    match v {
        Some(x) => format!("{x:.4}"),
        None => "NA".to_string(),
    }
}

fn fmt_opt_f64_1(v: Option<f64>) -> String {
    match v {
        Some(x) => format!("{x:.1}"),
        None => "NA".to_string(),
    }
}

pub fn format_allele_prevalence_tsv(bundle: &ResistanceBundle) -> Result<String> {
    let mut out = String::from(
        "stratum_key\tstratum_value\tgene\tgene_id\taa_position\tvariant\tref_aa\tsensitive_aa\t\
         allele\tallele_role\tcategory\tgroup\ttier\tdirection\tn_eligible\tn_genotyped\tn_artefact\t\
         n_no_call\tcall_rate\tk_any\tprev_any\tany_lo\tany_hi\tk_pure\tprev_pure\tpure_lo\tpure_hi\t\
         k_mixed\tprev_mixed\tk_other\tk_wt\tn_single\tprev_excl_mix\texcl_lo\texcl_hi\t\
         mean_wsaf_naive\tn_mono\tmonoclonal_freq_naive\tmonoclonal_rule\tmedian_depth\tdiscordant_n\n",
    );
    for r in &bundle.allele_prevalence {
        writeln!(
            out,
            "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            r.stratum_key,
            r.stratum_value,
            r.gene,
            r.gene_id,
            r.aa_position,
            r.variant,
            r.ref_aa,
            r.sensitive_aa,
            r.allele,
            r.allele_role,
            r.category,
            r.group,
            r.tier,
            r.direction,
            r.n_eligible,
            r.n_genotyped,
            r.n_artefact,
            r.n_no_call,
            fmt_opt_f64_4(r.call_rate),
            r.k_any,
            fmt_opt_f64_4(r.prev_any),
            fmt_opt_f64_4(r.any_lo),
            fmt_opt_f64_4(r.any_hi),
            r.k_pure,
            fmt_opt_f64_4(r.prev_pure),
            fmt_opt_f64_4(r.pure_lo),
            fmt_opt_f64_4(r.pure_hi),
            r.k_mixed,
            fmt_opt_f64_4(r.prev_mixed),
            r.k_other,
            r.k_wt,
            r.n_single,
            fmt_opt_f64_4(r.prev_excl_mix),
            fmt_opt_f64_4(r.excl_lo),
            fmt_opt_f64_4(r.excl_hi),
            fmt_opt_f64_4(r.mean_wsaf),
            r.n_mono,
            fmt_opt_f64_4(r.monoclonal_freq),
            r.monoclonal_rule,
            fmt_opt_f64_1(r.median_depth),
            r.discordant_n,
        )?;
    }
    Ok(out)
}

pub fn format_haplotype_prevalence_tsv(bundle: &ResistanceBundle) -> Result<String> {
    let mut out = String::from(
        "stratum_key\tstratum_value\thaplotype_kind\tgroup_id\tlabel\tgroup\tloci\thaplotype\t\
         is_sensitive\tn_eligible\tn_complete\tn_confirmed\tn_confirmed_partial\tn_possible\t\
         n_absent\tn_absent_partial\tn_incomplete\tprev_lower\tlower_lo\tlower_hi\t\
         prev_upper\tupper_lo\tupper_hi\tmean_wsaf_naive\tdenominator_rule\tpigeonhole_min_cis\n",
    );
    for r in &bundle.haplotype_prevalence {
        writeln!(
            out,
            "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            r.stratum_key,
            r.stratum_value,
            r.haplotype_kind,
            r.group_id,
            r.label,
            r.group,
            r.loci,
            r.haplotype,
            r.is_sensitive,
            r.n_eligible,
            r.n_complete,
            r.n_confirmed,
            r.n_confirmed_partial,
            r.n_possible,
            r.n_absent,
            r.n_absent_partial,
            r.n_incomplete,
            fmt_opt_f64_4(r.prev_lower),
            fmt_opt_f64_4(r.lower_lo),
            fmt_opt_f64_4(r.lower_hi),
            fmt_opt_f64_4(r.prev_upper),
            fmt_opt_f64_4(r.upper_lo),
            fmt_opt_f64_4(r.upper_hi),
            fmt_opt_f64_4(r.mean_wsaf),
            r.denominator_rule,
            fmt_opt_f64_4(r.pigeonhole_min_cis),
        )?;
    }
    Ok(out)
}

pub fn format_sample_profiles_tsv(bundle: &ResistanceBundle) -> Result<String> {
    let mut out = String::from(
        "sample\tprofile_id\tlabel\tkind\tstate\tphasing_basis\tis_complete\tw_min_cis\tw_max_cis\t\
         n_units\tn_mixed_units\tmissing_units\tcomponent_wsafs\tflags\n",
    );
    for p in &bundle.sample_profiles {
        let missing = if p.missing_units.is_empty() {
            ".".to_string()
        } else {
            p.missing_units.join(";")
        };
        let comp_wsafs = p
            .component_wsafs
            .iter()
            .map(|(k, v)| format!("{k}={}", fmt_opt_f64_4(*v)))
            .collect::<Vec<_>>()
            .join(";");
        let flags = p.flags.join(";");
        writeln!(
            out,
            "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            p.sample,
            p.profile_id,
            p.label,
            p.kind,
            p.state.as_str(),
            p.phasing_basis,
            p.is_complete,
            fmt_opt_f64_4(p.w_min_cis),
            fmt_opt_f64_4(p.w_max_cis),
            p.n_units,
            p.n_mixed_units,
            missing,
            comp_wsafs,
            flags,
        )?;
    }
    Ok(out)
}

pub fn format_genotype_matrix_tsv(
    bundle: &ResistanceBundle,
    cohort: Option<&CohortConfig>,
    wsaf_mode: bool,
) -> Result<String> {
    let mut all_samples: BTreeSet<String> = BTreeSet::new();
    let mut markers: BTreeMap<(&str, i64), &str> = BTreeMap::new();
    let mut call_map: HashMap<(&str, &str, i64), &ResistanceCall> = HashMap::new();
    for c in &bundle.calls {
        all_samples.insert(c.sample.clone());
        markers.entry((c.gene.as_str(), c.aa_position)).or_insert(c.sensitive_aa.as_str());
        call_map.insert((c.sample.as_str(), c.gene.as_str(), c.aa_position), c);
    }

    let samples: Vec<String> = if let Some(ch) = cohort {
        resolve_eligible_samples(&all_samples, Some(ch))
    } else {
        all_samples.into_iter().collect()
    };

    let mut attr_keys: BTreeSet<String> = BTreeSet::new();
    if let Some(ch) = cohort {
        for e in ch.samples.values() {
            for k in e.attributes.keys() {
                attr_keys.insert(k.clone());
            }
        }
    }

    let mut out = String::from("sample\trole\tqc_status\tplate\twell");
    for k in &attr_keys {
        out.push('\t');
        out.push_str(k);
    }
    for ((gene, pos), sens) in &markers {
        write!(out, "\t{gene}_{sens}{pos}")?;
    }
    out.push('\n');

    for s in &samples {
        let entry = cohort.and_then(|c| c.samples.get(s.as_str()));
        let role = entry.and_then(|e| e.role.as_deref()).unwrap_or("clinical");
        let qc = match entry.and_then(|e| e.qc_status.as_deref()) {
            Some(st) if st.eq_ignore_ascii_case("pass") => "PASS",
            Some(st) if st.eq_ignore_ascii_case("warn") => "WARN",
            Some(st) if st.eq_ignore_ascii_case("fail") => "FAIL",
            Some(st) if !st.trim().is_empty() => st.trim(),
            _ => match entry.and_then(|e| e.qc_pass) {
                Some(true) => "PASS",
                Some(false) => "FAIL",
                None => ".",
            },
        };
        let plate = entry.and_then(|e| e.plate.as_deref()).unwrap_or(".");
        let well = entry.and_then(|e| e.well.as_deref()).unwrap_or(".");
        write!(out, "{s}\t{role}\t{qc}\t{plate}\t{well}")?;
        for k in &attr_keys {
            let v = entry.and_then(|e| e.attributes.get(k)).map(String::as_str).unwrap_or(".");
            out.push('\t');
            out.push_str(v);
        }
        for &(gene, pos) in markers.keys() {
            out.push('\t');
            match call_map.get(&(s.as_str(), gene, pos)) {
                Some(c) if wsaf_mode => out.push_str(&fmt_opt_f64_4(c.mutant_wsaf)),
                Some(c) => out.push_str(&c.genotype),
                None => out.push_str("NA"),
            }
        }
        out.push('\n');
    }
    Ok(out)
}

pub fn format_novel_variants_tsv(bundle: &ResistanceBundle) -> Result<String> {
    let mut out = String::from(
        "sample\tgene\tgene_id\taa_position\tref_codon\tcodon\tref_aa\tsensitive_aa\taa\teffect\t\
         sensitive_effect\ttarget\treads\tshare\tcategory\tgroup\tin_k13_propeller\tin_positive_control\tflags\n",
    );
    for v in &bundle.novel_variants {
        writeln!(
            out,
            "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{:.4}\t{}\t{}\t{}\t{}\t{}",
            v.sample,
            v.gene,
            v.gene_id,
            v.aa_position,
            v.ref_codon,
            v.codon,
            v.ref_aa,
            v.sensitive_aa,
            v.aa,
            v.effect,
            v.sensitive_effect,
            v.target,
            v.reads,
            v.share,
            v.category,
            v.group,
            v.in_k13_propeller,
            v.in_positive_control,
            v.flags.join(";"),
        )?;
    }
    Ok(out)
}

/// MAD4HatTeR-compatible `resmarker_table.txt` (14 columns), filtered through `FilterPolicy`.
pub fn format_mad4hatter_resmarker_tsv(
    aa_calls_tsv: &str,
    alleles_tsv: Option<&str>,
    haplotypes_tsv: Option<&str>,
    policy: &FilterPolicy,
) -> Result<String> {
    let mut out = String::from(
        "sample_name\tgene_id\tgene\taa_position\tref_codon\tcodon\tcodon_ref_alt\tref_aa\taa\t\
         aa_ref_alt\tfollows_indel\tcodon_masked\tmultiple_loci\treads\n",
    );
    let (h, rows) = read_tsv_str(aa_calls_tsv);
    if h.is_empty() || rows.is_empty() {
        return Ok(out);
    }

    let c_sample = column_named(&h, "sample", "aa_calls.tsv")?;
    let c_gene = column_named(&h, "gene", "aa_calls.tsv")?;
    let c_gid = column_named(&h, "gene_id", "aa_calls.tsv")?;
    let c_pos = column_named(&h, "aa_position", "aa_calls.tsv")?;
    let c_target = column_named(&h, "target", "aa_calls.tsv")?;
    let c_hap_id = h.iter().position(|x| x == "hap_id");
    let c_ref_codon = column_named(&h, "ref_codon", "aa_calls.tsv")?;
    let c_codon = column_named(&h, "codon", "aa_calls.tsv")?;
    let c_ref_aa = column_named(&h, "ref_aa", "aa_calls.tsv")?;
    let c_aa = column_named(&h, "aa", "aa_calls.tsv")?;
    let c_eff = column_named(&h, "effect", "aa_calls.tsv")?;
    let c_upstream_fs = h.iter().position(|x| x == "upstream_fs");
    let c_reads = column_named(&h, "reads", "aa_calls.tsv")?;
    let c_status = column_named(&h, "aln_status", "aa_calls.tsv")?;
    let c_flags = column_named(&h, "flags", "aa_calls.tsv")?;

    let drop_set = policy.effective_drop_flags();
    let metric_idx = if policy.has_metric_thresholds() && (alleles_tsv.is_some() || haplotypes_tsv.is_some()) {
        Some(MetricIndex::build(alleles_tsv, haplotypes_tsv))
    } else {
        None
    };

    // First group per (sample, gene, pos, target) to apply per-target thresholds identically.
    type CodonKey = (String, String, String, String, String, bool);
    // (gene_id, ref_codon, codon, ref_aa, aa, upstream_fs)
    let mut per_target: BTreeMap<(String, String, i64, String), BTreeMap<CodonKey, i64>> = BTreeMap::new();

    for row in &rows {
        if !policy.allows_aln_status(cell(row, c_status)) {
            continue;
        }
        let tokens = parse_flag_tokens(cell(row, c_flags));
        if tokens.iter().any(|&t| drop_set.contains(t)) {
            continue;
        }
        let sample = cell(row, c_sample);
        let target = cell(row, c_target);
        let hap_id = opt_cell(row, c_hap_id);
        if let Some(midx) = &metric_idx {
            if check_metric_thresholds(policy, midx.lookup(sample, target, hap_id)).is_some() {
                continue;
            }
        }
        let eff = cell(row, c_eff);
        let aa = cell(row, c_aa);
        if eff == "no_call" || aa == "NA" || aa.is_empty() {
            continue;
        }
        let upstream_fs = c_upstream_fs.is_some_and(|ci| cell(row, ci).eq_ignore_ascii_case("true"));
        if upstream_fs && policy.upstream_fs_handling == UpstreamFsHandling::NoCall {
            continue;
        }
        let reads: i64 = cell(row, c_reads).parse().unwrap_or(0).max(0);
        let pos: i64 = cell(row, c_pos).parse().unwrap_or(0);
        let ck: CodonKey = (
            cell(row, c_gid).to_string(),
            cell(row, c_ref_codon).to_string(),
            cell(row, c_codon).to_string(),
            cell(row, c_ref_aa).to_string(),
            aa.to_string(),
            upstream_fs,
        );
        *per_target
            .entry((sample.to_string(), cell(row, c_gene).to_string(), pos, target.to_string()))
            .or_default()
            .entry(ck)
            .or_default() += reads;
    }

    // Apply per-target min_reads / min_share / min_locus_reads, then aggregate across targets.
    type AggKey = (String, String, String, i64, String, String, String, String);
    let mut agg: BTreeMap<AggKey, (i64, bool, BTreeSet<String>)> = BTreeMap::new();

    for ((sample, gene, pos, target), mut cmap) in per_target {
        let denom: i64 = cmap.values().sum();
        if policy.min_reads > 0 || policy.min_share > 0.0 {
            cmap.retain(|_, &mut r| {
                let share = if denom > 0 { r as f64 / denom as f64 } else { 0.0 };
                (policy.min_reads == 0 || r >= policy.min_reads)
                    && (policy.min_share <= 0.0 || share >= policy.min_share)
            });
        }
        let tot: i64 = cmap.values().sum();
        if tot == 0 || tot < policy.min_locus_reads {
            continue;
        }
        for ((gid, ref_codon, codon, ref_aa, aa, up_fs), r) in cmap {
            let entry = agg
                .entry((sample.clone(), gid, gene.clone(), pos, ref_codon, codon, ref_aa, aa))
                .or_insert_with(|| (0, false, BTreeSet::new()));
            entry.0 += r;
            entry.1 |= up_fs;
            entry.2.insert(target.clone());
        }
    }

    for ((sample, gid, gene, pos, ref_codon, codon, ref_aa, aa), (reads, up_fs, targets)) in agg {
        let codon_ref_alt = if codon == "NA" || codon.len() != 3 || codon.contains('-') {
            "X"
        } else if codon == ref_codon {
            "REF"
        } else {
            "ALT"
        };
        let aa_ref_alt = if aa == "NA" || aa == "FS" || aa == "-" || aa == "*" || aa.len() > 1 {
            "X"
        } else if aa == ref_aa {
            "REF"
        } else {
            "ALT"
        };
        let follows = if up_fs { "True" } else { "False" };
        let mult = if targets.len() > 1 { "True" } else { "False" };
        writeln!(
            out,
            "{sample}\t{gid}\t{gene}\t{pos}\t{ref_codon}\t{codon}\t{codon_ref_alt}\t{ref_aa}\t{aa}\t{aa_ref_alt}\t{follows}\tFalse\t{mult}\t{reads}"
        )?;
    }
    Ok(out)
}

/// MAD4HatTeR-compatible `resmarker_microhaplotype_table.txt` (9 columns), filtered through `FilterPolicy`.
pub fn format_mad4hatter_mhap_tsv(
    aa_calls_tsv: &str,
    aa_haplotypes_tsv: Option<&str>,
    alleles_tsv: Option<&str>,
    haplotypes_tsv: Option<&str>,
    policy: &FilterPolicy,
) -> Result<String> {
    let mut out = String::from(
        "sample_name\tgene_id\tgene\ttarget_name\tmhap_aa_positions\tref_mhap\tmhap\tmhap_ref_alt\treads\n",
    );
    let drop_set = policy.effective_drop_flags();
    let metric_idx = if policy.has_metric_thresholds() && (alleles_tsv.is_some() || haplotypes_tsv.is_some()) {
        Some(MetricIndex::build(alleles_tsv, haplotypes_tsv))
    } else {
        None
    };

    // Group per (sample, gene_id, gene, target, positions, ref_mhap) -> mhap -> reads.
    type TargetMeta = (String, String, String, String, String, String);
    let mut per_target: BTreeMap<TargetMeta, BTreeMap<String, i64>> = BTreeMap::new();

    if let Some(htsv) = aa_haplotypes_tsv.filter(|s| !s.trim().is_empty()) {
        let (h, rows) = read_tsv_str(htsv);
        if !h.is_empty() && !rows.is_empty() {
            let c_sample = column_named(&h, "sample", "aa_haplotypes.tsv")?;
            let c_gene = column_named(&h, "gene", "aa_haplotypes.tsv")?;
            let c_gid = column_named(&h, "gene_id", "aa_haplotypes.tsv")?;
            let c_target = column_named(&h, "target", "aa_haplotypes.tsv")?;
            let c_hap_id = h.iter().position(|x| x == "hap_id");
            let c_positions = column_named(&h, "positions", "aa_haplotypes.tsv")?;
            let c_ref_mhap = column_named(&h, "ref_mhap", "aa_haplotypes.tsv")?;
            let c_mhap = column_named(&h, "mhap", "aa_haplotypes.tsv")?;
            let c_reads = column_named(&h, "reads", "aa_haplotypes.tsv")?;
            let c_status = column_named(&h, "aln_status", "aa_haplotypes.tsv")?;
            let c_flags = column_named(&h, "flags", "aa_haplotypes.tsv")?;

            for row in &rows {
                if !policy.allows_aln_status(cell(row, c_status)) {
                    continue;
                }
                let tokens = parse_flag_tokens(cell(row, c_flags));
                if tokens.iter().any(|&t| drop_set.contains(t)) {
                    continue;
                }
                let sample = cell(row, c_sample);
                let target = cell(row, c_target);
                let hap_id = opt_cell(row, c_hap_id);
                if let Some(midx) = &metric_idx {
                    if check_metric_thresholds(policy, midx.lookup(sample, target, hap_id)).is_some() {
                        continue;
                    }
                }
                let reads: i64 = cell(row, c_reads).parse().unwrap_or(0).max(0);
                let meta: TargetMeta = (
                    sample.to_string(),
                    cell(row, c_gid).to_string(),
                    cell(row, c_gene).to_string(),
                    target.to_string(),
                    cell(row, c_positions).to_string(),
                    cell(row, c_ref_mhap).to_string(),
                );
                *per_target
                    .entry(meta)
                    .or_default()
                    .entry(cell(row, c_mhap).to_string())
                    .or_default() += reads;
            }
        }
    } else {
        // Synthesize per-(sample, gene, target, hap_id) microhaplotypes directly from aa_calls_tsv.
        let (h, rows) = read_tsv_str(aa_calls_tsv);
        if !h.is_empty() && !rows.is_empty() {
            let c_sample = column_named(&h, "sample", "aa_calls.tsv")?;
            let c_gene = column_named(&h, "gene", "aa_calls.tsv")?;
            let c_gid = column_named(&h, "gene_id", "aa_calls.tsv")?;
            let c_pos = column_named(&h, "aa_position", "aa_calls.tsv")?;
            let c_target = column_named(&h, "target", "aa_calls.tsv")?;
            let c_hap_id = h.iter().position(|x| x == "hap_id");
            let c_ref_aa = column_named(&h, "ref_aa", "aa_calls.tsv")?;
            let c_aa = column_named(&h, "aa", "aa_calls.tsv")?;
            let c_reads = column_named(&h, "reads", "aa_calls.tsv")?;
            let c_status = column_named(&h, "aln_status", "aa_calls.tsv")?;
            let c_flags = column_named(&h, "flags", "aa_calls.tsv")?;

            // (sample, gid, gene, target, hap_id) -> (reads, BTreeMap<pos, (ref_aa, aa)>)
            let mut haps: BTreeMap<(String, String, String, String, String), (i64, BTreeMap<i64, (String, String)>)> =
                BTreeMap::new();
            for row in &rows {
                if !policy.allows_aln_status(cell(row, c_status)) {
                    continue;
                }
                let tokens = parse_flag_tokens(cell(row, c_flags));
                if tokens.iter().any(|&t| drop_set.contains(t)) {
                    continue;
                }
                let sample = cell(row, c_sample);
                let target = cell(row, c_target);
                let hap_id = opt_cell(row, c_hap_id);
                if let Some(midx) = &metric_idx {
                    if check_metric_thresholds(policy, midx.lookup(sample, target, hap_id)).is_some() {
                        continue;
                    }
                }
                let reads: i64 = cell(row, c_reads).parse().unwrap_or(0).max(0);
                let pos: i64 = cell(row, c_pos).parse().unwrap_or(0);
                let e = haps
                    .entry((
                        sample.to_string(),
                        cell(row, c_gid).to_string(),
                        cell(row, c_gene).to_string(),
                        target.to_string(),
                        hap_id.to_string(),
                    ))
                    .or_insert_with(|| (reads, BTreeMap::new()));
                e.0 = reads;
                e.1.insert(pos, (cell(row, c_ref_aa).to_string(), cell(row, c_aa).to_string()));
            }
            for ((sample, gid, gene, target, _), (reads, pmap)) in haps {
                if pmap.is_empty() {
                    continue;
                }
                let positions = pmap.keys().map(i64::to_string).collect::<Vec<_>>().join("/");
                let ref_mhap = pmap.values().map(|(r, _)| r.as_str()).collect::<Vec<_>>().join("/");
                let mhap = pmap.values().map(|(_, a)| a.as_str()).collect::<Vec<_>>().join("/");
                *per_target
                    .entry((sample, gid, gene, target, positions, ref_mhap))
                    .or_default()
                    .entry(mhap)
                    .or_default() += reads;
            }
        }
    }

    for ((sample, gid, gene, target, positions, ref_mhap), mut mmap) in per_target {
        let denom: i64 = mmap.values().sum();
        if policy.min_reads > 0 || policy.min_share > 0.0 {
            mmap.retain(|_, &mut r| {
                let share = if denom > 0 { r as f64 / denom as f64 } else { 0.0 };
                (policy.min_reads == 0 || r >= policy.min_reads)
                    && (policy.min_share <= 0.0 || share >= policy.min_share)
            });
        }
        let tot: i64 = mmap.values().sum();
        if tot == 0 || tot < policy.min_locus_reads {
            continue;
        }
        let mut ordered: Vec<(String, i64)> = mmap.into_iter().collect();
        ordered.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        for (mhap, reads) in ordered {
            let ref_alt = if mhap.split('/').any(|t| matches!(t, "NA" | "FS" | "-" | "*") || t.len() > 1) {
                "X"
            } else if mhap == ref_mhap {
                "REF"
            } else {
                "ALT"
            };
            writeln!(
                out,
                "{sample}\t{gid}\t{gene}\t{target}\t{positions}\t{ref_mhap}\t{mhap}\t{ref_alt}\t{reads}"
            )?;
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::annotate::project::{
        CollapseMode, DiscordanceAction, OverlapStrategy, PolicyPreset, ProfileDenominator,
        StructuralVariantHandling, UpstreamFsHandling,
    };

    const V2_AA_HEADER: &str = "sample\tgene\tgene_id\taa_position\ttarget\thap_id\tref_codon\tcodon\tref_aa\tsensitive_aa\taa\teffect\tupstream_fs\treads\tshare\taln_status\tflags\tsensitive_effect\n";
    const LEGACY_AA_HEADER: &str = "sample\tgene\tgene_id\taa_position\ttarget\thap_id\tref_codon\tcodon\tref_aa\tsensitive_aa\taa\teffect\treads\tshare\taln_status\tflags\n";

    #[test]
    fn filter_policy_additive_defaults_and_unknown_field_rejection() {
        // Backward-compat: old JSON without new fields deserializes cleanly with defaults.
        let p = FilterPolicy::from_json_with_preset_defaults(r#"{"preset":"default","collapse":"core"}"#).unwrap();
        assert_eq!(p.overlap_strategy, OverlapStrategy::SumReads);
        assert_eq!(p.upstream_fs_handling, UpstreamFsHandling::Artefact);
        assert_eq!(p.structural_variant_handling, StructuralVariantHandling::ArtefactStatus);
        assert_eq!(p.discordance_action, DiscordanceAction::Flag);
        assert_eq!(p.wsaf_divergence_warn, Some(0.20));
        assert_eq!(p.pigeonhole_min_cis, Some(0.50));
        assert_eq!(p.profile_denominator, ProfileDenominator::CompleteOnly);
        assert!(!p.has_metric_thresholds());

        // Explicit overrides and null disables work.
        let p2 = FilterPolicy::from_json_with_preset_defaults(
            r#"{
                "overlap_strategy": "equal_target_weight",
                "upstream_fs_handling": "no_call",
                "structural_variant_handling": "no_call",
                "discordance_action": "no_call",
                "wsaf_divergence_warn": null,
                "pigeonhole_min_cis": null,
                "profile_denominator": "all_resolved",
                "max_log10_tail": -10.0
            }"#,
        )
        .unwrap();
        assert_eq!(p2.overlap_strategy, OverlapStrategy::EqualTargetWeight);
        assert_eq!(p2.upstream_fs_handling, UpstreamFsHandling::NoCall);
        assert_eq!(p2.structural_variant_handling, StructuralVariantHandling::NoCall);
        assert_eq!(p2.discordance_action, DiscordanceAction::NoCall);
        assert_eq!(p2.wsaf_divergence_warn, None);
        assert_eq!(p2.pigeonhole_min_cis, None);
        assert_eq!(p2.profile_denominator, ProfileDenominator::AllResolved);
        assert!(p2.has_metric_thresholds());

        // Unknown keys are rejected loudly (deny_unknown_fields).
        assert!(FilterPolicy::from_json_with_preset_defaults(r#"{"bogus_key":123}"#).is_err());
    }

    #[test]
    fn golden_call_states_stray_read_artefact_no_call_and_read_accounting() {
        // Exercises WT, SYN, MUT, POLY_MUT, MIXED, ARTEFACT (FS, -, *), NO_CALL (low_depth),
        // K:4998;T:1 under Standard vs Raw, mutant_wsaf = NA on NO_CALL/ARTEFACT, and exact read accounting.
        let aa_calls = format!(
            "{V2_AA_HEADER}\
            S1\tcrt\t0709000\t76\tT1\th1\tAAA\tAAA\tK\tK\tK\tref\tfalse\t4998\t0.9998\tok\t\twt\n\
            S1\tcrt\t0709000\t76\tT1\th2\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t1\t0.0002\tok\t\tnonsyn\n\
            S1\tk13\t1343700\t580\tT2\th1\tTGT\tTGC\tC\tC\tC\tsyn\tfalse\t80\t1.0000\tok\t\tsyn\n\
            S1\tk13\t1343700\t469\tT3\th1\tTGC\tTAC\tC\tC\tY\tnonsyn\tfalse\t40\t0.6154\tok\t\tnonsyn\n\
            S1\tk13\t1343700\t469\tT3\th2\tTGC\tTTC\tC\tC\tF\tnonsyn\tfalse\t25\t0.3846\tok\t\tnonsyn\n\
            S1\tdhps\t0810800\t613\tT4\th1\tGCC\tGCC\tA\tA\tA\tref\tfalse\t30\t0.6000\tok\t\twt\n\
            S1\tdhps\t0810800\t613\tT4\th2\tGCC\tACC\tA\tA\tT\tnonsyn\tfalse\t20\t0.4000\tok\t\tnonsyn\n\
            S1\tdhfr\t0417200\t108\tT5\th1\tAGC\tAAC\tS\tS\tN\tnonsyn\tfalse\t60\t1.0000\tok\t\tnonsyn\n\
            S1\tk13\t1343700\t561\tT6\th1\tCGT\tCG\tR\tR\tFS\tframeshift\tfalse\t80\t1.0000\tok\t\tframeshift\n\
            S1\tcrt\t0709000\t72\tT7\th1\tTGT\t---\tC\tC\t-\tcodon_indel\tfalse\t50\t1.0000\tok\t\tcodon_indel\n\
            S1\tcrt\t0709000\t74\tT8\th1\tATG\tTAA\tM\tM\t*\tstop\tfalse\t40\t1.0000\tok\t\tstop\n\
            S1\tmdr1\t0523000\t86\tT9\th1\tAAT\tAAT\tN\tN\tN\tref\tfalse\t15\t1.0000\tok\t\twt\n"
        );

        let std_pol = FilterPolicy::resistance_standard();
        let bundle = project_resistance_bundle(&ResistanceProjectInput::from_aa_calls(&aa_calls), &std_pol).unwrap();
        let by_marker = |gene: &str, pos: i64| -> &ResistanceCall {
            bundle
                .calls
                .iter()
                .find(|c| c.sample == "S1" && c.gene == gene && c.aa_position == pos)
                .unwrap_or_else(|| panic!("missing S1 {gene}:{pos}"))
        };

        // K:4998;T:1 -> WT under Standard (T dropped by min_reads=5 & min_share=0.01)
        let crt76 = by_marker("crt", 76);
        assert_eq!(crt76.status, CallStatus::Wt);
        assert_eq!(crt76.genotype, "K76");
        assert_eq!(crt76.mutant_wsaf, Some(0.0));
        assert_eq!(crt76.total_reads, 4998);
        assert_eq!(crt76.no_call_reads, 1);
        assert_eq!(crt76.pre_filter_reads, 4999);

        // SYN
        let k580 = by_marker("k13", 580);
        assert_eq!(k580.status, CallStatus::Syn);
        assert_eq!(k580.genotype, "C580");
        assert_eq!(k580.mutant_wsaf, Some(0.0));

        // POLY_MUT (Y:40 + F:25, zero sensitive C -> mutant_wsaf = 1.0)
        let k469 = by_marker("k13", 469);
        assert_eq!(k469.status, CallStatus::PolyMut);
        assert_eq!(k469.genotype, "C469Y/F");
        assert_eq!(k469.mutant_wsaf, Some(1.0));

        // MIXED (A:30 + T:20 -> mutant_wsaf = 0.4)
        let dhps613 = by_marker("dhps", 613);
        assert_eq!(dhps613.status, CallStatus::Mixed);
        assert_eq!(dhps613.genotype, "A613A/T");
        assert!((dhps613.mutant_wsaf.unwrap() - 0.4).abs() < 1e-9);

        // MUT
        let dhfr108 = by_marker("dhfr", 108);
        assert_eq!(dhfr108.status, CallStatus::Mut);
        assert_eq!(dhfr108.genotype, "S108N");
        assert_eq!(dhfr108.mutant_wsaf, Some(1.0));

        // ARTEFACT (FS, -, *): mutant_wsaf = None, genotype shows top artefact token, total_reads = 0, artefact_reads > 0
        let k561 = by_marker("k13", 561);
        assert_eq!(k561.status, CallStatus::Artefact);
        assert_eq!(k561.genotype, "R561FS");
        assert_eq!(k561.mutant_wsaf, None);
        assert_eq!(k561.total_reads, 0);
        assert_eq!(k561.artefact_reads, 80);

        let crt72 = by_marker("crt", 72);
        assert_eq!(crt72.status, CallStatus::Artefact);
        assert_eq!(crt72.genotype, "C72-");
        assert_eq!(crt72.mutant_wsaf, None);

        let crt74 = by_marker("crt", 74);
        assert_eq!(crt74.status, CallStatus::Artefact);
        assert_eq!(crt74.genotype, "M74*");
        assert_eq!(crt74.mutant_wsaf, None);

        // NO_CALL (low_depth: 15 < 20)
        let mdr86 = by_marker("mdr1", 86);
        assert_eq!(mdr86.status, CallStatus::NoCall);
        assert_eq!(mdr86.genotype, "NA");
        assert_eq!(mdr86.mutant_wsaf, None);
        assert_eq!(mdr86.no_call_reason, "low_depth");
        assert_eq!(mdr86.total_reads, 0);
        assert_eq!(mdr86.no_call_reads, 15);

        // Exact read-accounting invariant on EVERY row
        for c in &bundle.calls {
            assert_eq!(
                c.pre_filter_reads,
                c.total_reads + c.artefact_reads + c.no_call_reads,
                "read accounting mismatch on {} {}:{}",
                c.sample,
                c.gene,
                c.aa_position
            );
        }

        // TSV emits NA for NO_CALL and ARTEFACT mutant_wsaf (never 0.0000)
        let tsv = format_resistance_summary_tsv(&bundle, &[]).unwrap();
        assert!(tsv.starts_with(RESISTANCE_SUMMARY_V2_HEADER));
        let k561_line = tsv.lines().find(|l| l.starts_with("S1\tk13\t1343700\t561\t")).unwrap();
        assert!(k561_line.contains("\tR561FS\tARTEFACT\t.\t0\t0\tNA\t"), "got: {k561_line}");
        let mdr86_line = tsv.lines().find(|l| l.starts_with("S1\tmdr1\t0523000\t86\t")).unwrap();
        assert!(mdr86_line.contains("\tNA\tNO_CALL\t.\t0\t15\tNA\t"), "got: {mdr86_line}");
        assert!(mdr86_line.contains("\tlow_depth\tna\tNA\t0\t"), "got: {mdr86_line}");

        // Under Raw / Unfiltered (Preset::None: 0/0/0), K:4998;T:1 becomes MIXED!
        let raw_pol = FilterPolicy::from_preset(PolicyPreset::None, CollapseMode::Exact);
        let raw_bundle = project_resistance_bundle(&ResistanceProjectInput::from_aa_calls(&aa_calls), &raw_pol).unwrap();
        let raw_crt76 = raw_bundle.calls.iter().find(|c| c.gene == "crt" && c.aa_position == 76).unwrap();
        assert_eq!(raw_crt76.status, CallStatus::Mixed);
        assert!((raw_crt76.mutant_wsaf.unwrap() - (1.0 / 4999.0)).abs() < 1e-6);

        // structural_variant_handling = no_call converts FS / - / * to NO_CALL
        let mut sv_no_call = std_pol.clone();
        sv_no_call.structural_variant_handling = StructuralVariantHandling::NoCall;
        let sv_bundle = project_resistance_bundle(&ResistanceProjectInput::from_aa_calls(&aa_calls), &sv_no_call).unwrap();
        let sv_k561 = sv_bundle.calls.iter().find(|c| c.gene == "k13" && c.aa_position == 561).unwrap();
        assert_eq!(sv_k561.status, CallStatus::NoCall);
        assert_eq!(sv_k561.mutant_wsaf, None);
        assert_eq!(sv_k561.no_call_reads, 80);
    }

    #[test]
    fn no_call_reason_precedence_universe_emission_upstream_fs_and_legacy_fallback() {
        // Test completely filtered pairs, alignment_status, no_coverage, upstream_fs, and universe rows.
        let aa_calls = format!(
            "{V2_AA_HEADER}\
            S1\tk13\t1343700\t580\tT1\th1\tTGT\tTGT\tC\tC\tC\tref\tfalse\t80\t1.0\tlow_score\t\twt\n\
            S1\tcrt\t0709000\t76\tT2\th1\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t90\t1.0\tok\tchimera\tnonsyn\n\
            S1\tdhfr\t0417200\t51\tT3\th1\tAAT\tAAT\tN\tN\tN\tref\ttrue\t70\t1.0\tok\t\twt\n"
        );
        let universe = ResistanceUniverse {
            samples: vec!["S1".into(), "S2".into()],
            markers: vec![
                UniverseMarker { gene: "k13".into(), gene_id: "1343700".into(), aa_position: 580, ref_aa: Some("C".into()), sensitive_aa: Some("C".into()) },
                UniverseMarker { gene: "crt".into(), gene_id: "0709000".into(), aa_position: 76, ref_aa: Some("K".into()), sensitive_aa: Some("K".into()) },
                UniverseMarker { gene: "dhfr".into(), gene_id: "0417200".into(), aa_position: 51, ref_aa: Some("N".into()), sensitive_aa: Some("N".into()) },
            ],
        };
        let mut pol = FilterPolicy::resistance_standard();
        pol.upstream_fs_handling = UpstreamFsHandling::NoCall;
        let input = ResistanceProjectInput {
            aa_calls_tsv: &aa_calls,
            universe: Some(&universe),
            ..ResistanceProjectInput::from_aa_calls(&aa_calls)
        };
        let bundle = project_resistance_bundle(&input, &pol).unwrap();
        assert_eq!(bundle.calls.len(), 6); // 2 samples x 3 markers

        let find = |s: &str, g: &str, p: i64| bundle.calls.iter().find(|c| c.sample == s && c.gene == g && c.aa_position == p).unwrap();
        assert_eq!(find("S1", "k13", 580).no_call_reason, "alignment_status");
        assert_eq!(find("S1", "k13", 580).no_call_reads, 80);
        assert_eq!(find("S1", "crt", 76).no_call_reason, "all_filtered");
        assert_eq!(find("S1", "crt", 76).no_call_reads, 90);
        assert_eq!(find("S1", "dhfr", 51).no_call_reason, "upstream_fs");
        assert_eq!(find("S1", "dhfr", 51).no_call_reads, 70);
        assert_eq!(find("S2", "crt", 76).no_call_reason, "no_coverage");
        assert_eq!(find("S2", "crt", 76).pre_filter_reads, 0);

        // Legacy pre-redesign aa_calls (no sensitive_effect, no upstream_fs) works cleanly on dhps 437.
        let legacy = format!(
            "{LEGACY_AA_HEADER}\
            S1\tdhps\t0810800\t437\tT1\th1\tGGT\tGCT\tG\tA\tA\tnonsyn\t60\t0.6\tok\t\n\
            S1\tdhps\t0810800\t437\tT1\th2\tGGT\tGGT\tG\tA\tG\tref\t40\t0.4\tok\t\n\
            S2\tdhps\t0810800\t437\tT1\th3\tGGT\tGCC\tG\tA\tA\tnonsyn\t50\t1.0\tok\t\n"
        );
        let leg_bundle = project_resistance_bundle(&ResistanceProjectInput::from_aa_calls(&legacy), &FilterPolicy::resistance_standard()).unwrap();
        let s1_437 = leg_bundle.calls.iter().find(|c| c.sample == "S1" && c.aa_position == 437).unwrap();
        assert_eq!(s1_437.status, CallStatus::Mixed);
        assert!((s1_437.mutant_wsaf.unwrap() - 0.4).abs() < 1e-9);
        let s2_437 = leg_bundle.calls.iter().find(|c| c.sample == "S2" && c.aa_position == 437).unwrap();
        // Legacy GCC vs curated sensitive_codon GCT -> detects SYN even on pre-redesign table!
        assert_eq!(s2_437.status, CallStatus::Syn);
    }

    #[test]
    fn overlap_strategies_five_concordance_states_wsaf_divergent_and_metric_join() {
        // Fixture: crt 76 R1.2 K:60/T:40, R2.1 K:50 -> 0.2667 / 0.2000 / 0.4000 across the 3 overlap strategies.
        let aa_calls = format!(
            "{V2_AA_HEADER}\
            S1\tcrt\t0709000\t76\tR1.2_crt\th1\tAAA\tAAA\tK\tK\tK\tref\tfalse\t60\t0.60\tok\t\twt\n\
            S1\tcrt\t0709000\t76\tR1.2_crt\th2\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t40\t0.40\tok\t\tnonsyn\n\
            S1\tcrt\t0709000\t76\tR2.1_crt\th3\tAAA\tAAA\tK\tK\tK\tref\tfalse\t50\t1.00\tok\t\twt\n\
            S1\tk13\t1343700\t580\tT_a\th1\tTGT\tTGT\tC\tC\tC\tref\tfalse\t95\t0.95\tok\t\twt\n\
            S1\tk13\t1343700\t580\tT_a\th2\tTGT\tTAT\tC\tC\tY\tnonsyn\tfalse\t5\t0.05\tok\t\tnonsyn\n\
            S1\tk13\t1343700\t580\tT_b\th3\tTGT\tTGT\tC\tC\tC\tref\tfalse\t55\t0.55\tok\t\twt\n\
            S1\tk13\t1343700\t580\tT_b\th4\tTGT\tTAT\tC\tC\tY\tnonsyn\tfalse\t45\t0.45\tok\t\tnonsyn\n\
            S1\tk13\t1343700\t580\tT_c\th5\tTGT\tTGT\tC\tC\tC\tref\tfalse\t4\t1.00\tok\t\twt\n\
            S1\tdhfr\t0417200\t51\tT_only\th1\tAAT\tATT\tN\tN\tI\tnonsyn\tfalse\t80\t0.90\tok\t\tnonsyn\n\
            S1\tdhfr\t0417200\t51\tT_only\th2\tAAT\tAA\tN\tN\tFS\tframeshift\tfalse\t9\t0.10\tok\t\tframeshift\n\
            S1\tdhfr\t0417200\t59\tT_p1\th1\tTGT\tCGT\tC\tC\tR\tnonsyn\tfalse\t80\t1.00\tok\t\tnonsyn\n\
            S1\tdhfr\t0417200\t59\tT_p2\th2\tTGT\tCGT\tC\tC\tR\tnonsyn\tfalse\t5\t1.00\tok\t\tnonsyn\n\
            S1\tk13\t1343700\t469\tT_un\th1\tTGC\tTGG\tC\tC\tW\tnonsyn\tfalse\t60\t1.00\tok\t\tnonsyn\n"
        );

        let std_pol = FilterPolicy::resistance_standard();
        let b_sum = project_resistance_bundle(&ResistanceProjectInput::from_aa_calls(&aa_calls), &std_pol).unwrap();
        let c76_sum = b_sum.calls.iter().find(|c| c.gene == "crt" && c.aa_position == 76).unwrap();
        assert_eq!(c76_sum.concordance, ConcordanceState::Discordant);
        assert!(!c76_sum.concordant);
        assert_eq!(format!("{:.4}", c76_sum.mutant_wsaf.unwrap()), "0.2667");
        assert_eq!(c76_sum.total_reads, 150);
        assert_eq!(c76_sum.no_call_reads, 0);
        assert_eq!(format!("{:.4}", c76_sum.max_delta_wsaf.unwrap()), "0.4000");
        assert!(c76_sum.wsaf_divergent);
        assert!(c76_sum.flags.contains(&"wsaf_divergent".to_string()));
        assert!(c76_sum.target_breakdown.contains("R1.2_crt=K:60,T:40"));
        assert!(c76_sum.target_breakdown.contains("R2.1_crt=K:50"));

        // EqualTargetWeight -> 0.2000 + weighted flag
        let mut eq_pol = std_pol.clone();
        eq_pol.overlap_strategy = OverlapStrategy::EqualTargetWeight;
        let b_eq = project_resistance_bundle(&ResistanceProjectInput::from_aa_calls(&aa_calls), &eq_pol).unwrap();
        let c76_eq = b_eq.calls.iter().find(|c| c.gene == "crt" && c.aa_position == 76).unwrap();
        assert_eq!(format!("{:.4}", c76_eq.mutant_wsaf.unwrap()), "0.2000");
        assert!(c76_eq.flags.contains(&"weighted".to_string()));
        assert_eq!(c76_eq.total_reads, 150);

        // MaxDepthTarget -> R1.2 (100 > 50) -> 0.4000, unused R2.1's 50 reads go to no_call_reads
        let mut max_pol = std_pol.clone();
        max_pol.overlap_strategy = OverlapStrategy::MaxDepthTarget;
        let b_max = project_resistance_bundle(&ResistanceProjectInput::from_aa_calls(&aa_calls), &max_pol).unwrap();
        let c76_max = b_max.calls.iter().find(|c| c.gene == "crt" && c.aa_position == 76).unwrap();
        assert_eq!(format!("{:.4}", c76_max.mutant_wsaf.unwrap()), "0.4000");
        assert_eq!(c76_max.total_reads, 100);
        assert_eq!(c76_max.no_call_reads, 50);
        assert_eq!(c76_max.pre_filter_reads, 150);

        // Concordant with wsaf_divergent (5% vs 45% -> delta 0.40 > 0.20) + target_uncallable (T_c low depth)
        let k580 = b_sum.calls.iter().find(|c| c.gene == "k13" && c.aa_position == 580).unwrap();
        assert_eq!(k580.concordance, ConcordanceState::Concordant);
        assert!(k580.concordant);
        assert!(k580.wsaf_divergent);
        assert_eq!(format!("{:.4}", k580.max_delta_wsaf.unwrap()), "0.4000");
        assert!(k580.flags.contains(&"wsaf_divergent".to_string()));
        assert!(k580.flags.contains(&"target_uncallable".to_string()));

        // SingleTarget + minor artefact on callable call (artefact_minor:FS, artefact_reads=9, wsaf stays 1.0)
        let dhfr51 = b_sum.calls.iter().find(|c| c.gene == "dhfr" && c.aa_position == 51).unwrap();
        assert_eq!(dhfr51.concordance, ConcordanceState::SingleTarget);
        assert!(dhfr51.concordant);
        assert_eq!(dhfr51.status, CallStatus::Mut);
        assert_eq!(dhfr51.mutant_wsaf, Some(1.0));
        assert_eq!(dhfr51.total_reads, 80);
        assert_eq!(dhfr51.artefact_reads, 9);
        assert_eq!(dhfr51.pre_filter_reads, 89);
        assert!(dhfr51.flags.contains(&"artefact_minor:FS".to_string()));

        // Partial concordance (T_p1 callable, T_p2 low_depth)
        let dhfr59 = b_sum.calls.iter().find(|c| c.gene == "dhfr" && c.aa_position == 59).unwrap();
        assert_eq!(dhfr59.concordance, ConcordanceState::Partial);
        assert!(dhfr59.concordant);

        // Unlisted allele flag (k13 469 W is not in curated alleles)
        let k469 = b_sum.calls.iter().find(|c| c.gene == "k13" && c.aa_position == 469).unwrap();
        assert_eq!(k469.status, CallStatus::Mut);
        assert_eq!(k469.genotype, "C469W");
        assert!(k469.flags.contains(&"unlisted_allele".to_string()));

        // discordance_action = no_call turns crt 76 into NO_CALL (reason=discordant, wsaf=None)
        let mut disc_nc = std_pol.clone();
        disc_nc.discordance_action = DiscordanceAction::NoCall;
        let b_disc = project_resistance_bundle(&ResistanceProjectInput::from_aa_calls(&aa_calls), &disc_nc).unwrap();
        let c76_disc = b_disc.calls.iter().find(|c| c.gene == "crt" && c.aa_position == 76).unwrap();
        assert_eq!(c76_disc.status, CallStatus::NoCall);
        assert_eq!(c76_disc.no_call_reason, "discordant");
        assert_eq!(c76_disc.mutant_wsaf, None);
        assert_eq!(c76_disc.no_call_reads, 150);

        // Quantitative metric join from alleles.tsv + haplotypes.tsv (drops h2 on R1.2_crt by log10_tail > -10)
        let haplotypes_tsv = "hap_id\tlocus\taln_score\taln_identity\n\
            h1\tR1.2_crt\t200.0\t0.99\n\
            h2\tR1.2_crt\t180.0\t0.85\n\
            h3\tR2.1_crt\t200.0\t0.99\n";
        let alleles_tsv = "sample\tlocus\thap_id\tlog10_tail\tchimera_score\tcrosstalk_p\n\
            S1\tR1.2_crt\th1\t-30.0\t0.0\tNA\n\
            S1\tR1.2_crt\th2\t-3.0\t0.0\tNA\n\
            S1\tR2.1_crt\th3\t-30.0\t0.0\tNA\n";
        let mut metric_pol = std_pol.clone();
        metric_pol.max_log10_tail = Some(-10.0);
        let metric_input = ResistanceProjectInput {
            aa_calls_tsv: &aa_calls,
            alleles_tsv: Some(alleles_tsv),
            haplotypes_tsv: Some(haplotypes_tsv),
            ..ResistanceProjectInput::from_aa_calls(&aa_calls)
        };
        let b_met = project_resistance_bundle(&metric_input, &metric_pol).unwrap();
        let c76_met = b_met.calls.iter().find(|c| c.gene == "crt" && c.aa_position == 76).unwrap();
        // h2 (T:40) dropped by log10_tail -> R1.2 (K:60) & R2.1 (K:50) now CONCORDANT WT!
        assert_eq!(c76_met.status, CallStatus::Wt);
        assert_eq!(c76_met.concordance, ConcordanceState::Concordant);
        assert_eq!(c76_met.total_reads, 110);
        assert_eq!(c76_met.no_call_reads, 40);
        assert_eq!(b_met.report.dropped_by_metric.get("log10_tail"), Some(&1));
    }

    #[test]
    fn curated_phased_windows_dedup_chimera_drop_dhps_isa_and_dynamic_k13_cis_double() {
        // 1. crt 72-76 on R1.2 (CVMNK:60 + CVIET:40 + chimera SVMNT:25) & R2.1 (CVMNK:50) -> deduplicated 1 window!
        // 2. dhps 431/436/437 anchored to ISA (ISG = MUT, ISA = WT)
        // 3. k13: S1 has cis double C469Y + A675V on same hap_id -> emits k13_cis_double;
        //    S2 has C469Y on h1 and A675V on h2 (trans only) -> does NOT emit k13_cis_double!
        let aa_calls = format!(
            "{V2_AA_HEADER}\
            S1\tcrt\t0709000\t72\tR1.2_crt\th1\tTGT\tTGT\tC\tC\tC\tref\tfalse\t60\t0.48\tok\t\twt\n\
            S1\tcrt\t0709000\t73\tR1.2_crt\th1\tGTA\tGTA\tV\tV\tV\tref\tfalse\t60\t0.48\tok\t\twt\n\
            S1\tcrt\t0709000\t74\tR1.2_crt\th1\tATG\tATG\tM\tM\tM\tref\tfalse\t60\t0.48\tok\t\twt\n\
            S1\tcrt\t0709000\t75\tR1.2_crt\th1\tAAT\tAAT\tN\tN\tN\tref\tfalse\t60\t0.48\tok\t\twt\n\
            S1\tcrt\t0709000\t76\tR1.2_crt\th1\tAAA\tAAA\tK\tK\tK\tref\tfalse\t60\t0.48\tok\t\twt\n\
            S1\tcrt\t0709000\t72\tR1.2_crt\th2\tTGT\tTGT\tC\tC\tC\tref\tfalse\t40\t0.32\tok\t\twt\n\
            S1\tcrt\t0709000\t73\tR1.2_crt\th2\tGTA\tGTA\tV\tV\tV\tref\tfalse\t40\t0.32\tok\t\twt\n\
            S1\tcrt\t0709000\t74\tR1.2_crt\th2\tATG\tATT\tM\tM\tI\tnonsyn\tfalse\t40\t0.32\tok\t\tnonsyn\n\
            S1\tcrt\t0709000\t75\tR1.2_crt\th2\tAAT\tGAA\tN\tN\tE\tnonsyn\tfalse\t40\t0.32\tok\t\tnonsyn\n\
            S1\tcrt\t0709000\t76\tR1.2_crt\th2\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t40\t0.32\tok\t\tnonsyn\n\
            S1\tcrt\t0709000\t72\tR1.2_crt\th3\tTGT\tAGT\tC\tC\tS\tnonsyn\tfalse\t25\t0.20\tok\tchimera\tnonsyn\n\
            S1\tcrt\t0709000\t73\tR1.2_crt\th3\tGTA\tGTA\tV\tV\tV\tref\tfalse\t25\t0.20\tok\tchimera\twt\n\
            S1\tcrt\t0709000\t74\tR1.2_crt\th3\tATG\tATG\tM\tM\tM\tref\tfalse\t25\t0.20\tok\tchimera\twt\n\
            S1\tcrt\t0709000\t75\tR1.2_crt\th3\tAAT\tAAT\tN\tN\tN\tref\tfalse\t25\t0.20\tok\tchimera\twt\n\
            S1\tcrt\t0709000\t76\tR1.2_crt\th3\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t25\t0.20\tok\tchimera\tnonsyn\n\
            S1\tcrt\t0709000\t72\tR2.1_crt\th4\tTGT\tTGT\tC\tC\tC\tref\tfalse\t50\t1.00\tok\t\twt\n\
            S1\tcrt\t0709000\t73\tR2.1_crt\th4\tGTA\tGTA\tV\tV\tV\tref\tfalse\t50\t1.00\tok\t\twt\n\
            S1\tcrt\t0709000\t74\tR2.1_crt\th4\tATG\tATG\tM\tM\tM\tref\tfalse\t50\t1.00\tok\t\twt\n\
            S1\tcrt\t0709000\t75\tR2.1_crt\th4\tAAT\tAAT\tN\tN\tN\tref\tfalse\t50\t1.00\tok\t\twt\n\
            S1\tcrt\t0709000\t76\tR2.1_crt\th4\tAAA\tAAA\tK\tK\tK\tref\tfalse\t50\t1.00\tok\t\twt\n\
            S1\tdhps\t0810800\t431\tT_dhps\th1\tATA\tATA\tI\tI\tI\tref\tfalse\t80\t1.00\tok\t\twt\n\
            S1\tdhps\t0810800\t436\tT_dhps\th1\tTCT\tTCT\tS\tS\tS\tref\tfalse\t80\t1.00\tok\t\twt\n\
            S1\tdhps\t0810800\t437\tT_dhps\th1\tGGT\tGGT\tG\tA\tG\tref\tfalse\t80\t1.00\tok\t\tnonsyn\n\
            S2\tdhps\t0810800\t431\tT_dhps\th2\tATA\tATA\tI\tI\tI\tref\tfalse\t80\t1.00\tok\t\twt\n\
            S2\tdhps\t0810800\t436\tT_dhps\th2\tTCT\tTCT\tS\tS\tS\tref\tfalse\t80\t1.00\tok\t\twt\n\
            S2\tdhps\t0810800\t437\tT_dhps\th2\tGGT\tGCT\tG\tA\tA\tnonsyn\tfalse\t80\t1.00\tok\t\twt\n\
            S1\tk13\t1343700\t469\tT_k13\th1\tTGC\tTAC\tC\tC\tY\tnonsyn\tfalse\t60\t1.00\tok\t\tnonsyn\n\
            S1\tk13\t1343700\t580\tT_k13\th1\tTGT\tTAT\tC\tC\tY\tnonsyn\tfalse\t60\t1.00\tok\t\tnonsyn\n\
            S2\tk13\t1343700\t469\tT_k13\th1\tTGC\tTAC\tC\tC\tY\tnonsyn\tfalse\t50\t0.50\tok\t\tnonsyn\n\
            S2\tk13\t1343700\t580\tT_k13\th1\tTGT\tTGT\tC\tC\tC\tref\tfalse\t50\t0.50\tok\t\twt\n\
            S2\tk13\t1343700\t469\tT_k13\th2\tTGC\tTGC\tC\tC\tC\tref\tfalse\t50\t0.50\tok\t\twt\n\
            S2\tk13\t1343700\t580\tT_k13\th2\tTGT\tTAT\tC\tC\tY\tnonsyn\tfalse\t50\t0.50\tok\t\tnonsyn\n"
        );

        let std_pol = FilterPolicy::resistance_standard();
        let b = project_resistance_bundle(&ResistanceProjectInput::from_aa_calls(&aa_calls), &std_pol).unwrap();

        // crt_72_76 deduplicated into 1 window for S1, chimera SVMNT excluded!
        let crt_wins: Vec<_> = b.phased_windows.iter().filter(|w| w.sample == "S1" && w.window_id == "crt_72_76").collect();
        assert_eq!(crt_wins.len(), 1);
        let w = crt_wins[0];
        assert_eq!(w.status, CallStatus::Mixed);
        assert_eq!(w.concordance, ConcordanceState::Discordant);
        assert_eq!(w.total_reads, 150);
        assert_eq!(w.haplotype_reads.get("CVMNK"), Some(&110));
        assert_eq!(w.haplotype_reads.get("CVIET"), Some(&40));
        assert!(!w.haplotype_reads.contains_key("SVMNT"), "chimera must be excluded");
        assert_eq!(format!("{:.4}", w.mutant_wsaf.unwrap()), "0.2667");

        // dhps_431_436_437 anchored to ISA (and fallback dhps_436_437 suppressed because parent exists!)
        assert!(b.phased_windows.iter().all(|w| w.window_id != "dhps_436_437"));
        let s1_dhps = b.phased_windows.iter().find(|w| w.sample == "S1" && w.window_id == "dhps_431_436_437").unwrap();
        assert_eq!(s1_dhps.sensitive_haplotype, "ISA");
        assert_eq!(s1_dhps.status, CallStatus::Mut);
        assert_eq!(s1_dhps.top_haplotype, "ISG");
        assert_eq!(s1_dhps.mutant_wsaf, Some(1.0));
        let s2_dhps = b.phased_windows.iter().find(|w| w.sample == "S2" && w.window_id == "dhps_431_436_437").unwrap();
        assert_eq!(s2_dhps.status, CallStatus::Wt);
        assert_eq!(s2_dhps.top_haplotype, "ISA");
        assert_eq!(s2_dhps.mutant_wsaf, Some(0.0));

        // Dynamic k13_cis_double emitted ONLY for S1 (cis double Y/Y on h1), NOT for S2 (trans only)!
        let k13_doubles: Vec<_> = b.phased_windows.iter().filter(|w| w.window_id == "k13_cis_double").collect();
        assert_eq!(k13_doubles.len(), 1);
        assert_eq!(k13_doubles[0].sample, "S1");
        assert_eq!(k13_doubles[0].positions, vec![469, 580]);
        assert_eq!(k13_doubles[0].sensitive_haplotype, "CC");
        assert_eq!(k13_doubles[0].top_haplotype, "YY");
        assert_eq!(k13_doubles[0].status, CallStatus::Mut);
    }

    #[test]
    fn filtered_novel_cds_variants_respect_policy_k13_propeller_priority_and_positive_control_flag() {
        let aa_calls = format!(
            "{V2_AA_HEADER}S1\tk13\t1343700\t580\tT1\th1\tTGT\tTGT\tC\tC\tC\tref\tfalse\t100\t1.0\tok\t\twt\n"
        );
        let aa_variants = "\
sample\tgene\tgene_id\taa_position\ttarget\thap_id\tref_codon\tcodon\tref_aa\taa\teffect\tknown_marker\treads\tshare\taln_status\tflags\tsensitive_aa\tsensitive_effect\n\
S1\tk13\t1343700\t600\tT1\th1\tGCT\tGTT\tA\tV\tnonsyn\tfalse\t40\t0.40\tok\t\tA\tnonsyn\n\
S1\tk13\t1343700\t601\tT1\th2\tGCT\tGTT\tA\tV\tnonsyn\tfalse\t30\t0.30\tok\tchimera\tA\tnonsyn\n\
S1\tk13\t1343700\t602\tT1\th3\tGCT\tGCC\tA\tA\tsyn\tfalse\t50\t0.50\tok\t\tA\tsyn\n\
S1\tk13\t1343700\t580\tT1\th4\tTGT\tTAT\tC\tY\tnonsyn\ttrue\t50\t0.50\tok\t\tC\tnonsyn\n\
S1\tcsp\t0304600\t320\tT2\th5\tGAA\tAAA\tE\tK\tnonsyn\tfalse\t45\t0.45\tok\t\tE\tnonsyn\n\
POS1\tk13\t1343700\t600\tT1\th1\tGCT\tGTT\tA\tV\tnonsyn\tfalse\t50\t0.50\tok\t\tA\tnonsyn\n";

        let mut cohort = CohortConfig::default();
        cohort.samples.insert(
            "POS1".into(),
            SampleContextEntry { role: Some("positive".into()), strain: Some("3D7".into()), ..Default::default() },
        );
        let input = ResistanceProjectInput {
            aa_calls_tsv: &aa_calls,
            aa_variants_tsv: Some(aa_variants),
            cohort: Some(&cohort),
            ..ResistanceProjectInput::from_aa_calls(&aa_calls)
        };
        let b = project_resistance_bundle(&input, &FilterPolicy::resistance_standard()).unwrap();
        // Surviving novel nonsyn variants: S1 k13:600 (in propeller, also in POS1!), POS1 k13:600, S1 csp:320.
        // Dropped: k13:601 (chimera), k13:602 (syn), k13:580 (known_marker=true).
        assert_eq!(b.novel_variants.len(), 3);
        // k13 propeller prioritized first!
        assert_eq!(b.novel_variants[0].gene, "k13");
        assert_eq!(b.novel_variants[0].aa_position, 600);
        assert!(b.novel_variants[0].in_k13_propeller);
        assert!(b.novel_variants[0].in_positive_control);
        let csp = b.novel_variants.iter().find(|v| v.gene == "csp").unwrap();
        assert_eq!(csp.category, "vaccine_antigen");
        assert!(!csp.in_k13_propeller);
        assert!(!csp.in_positive_control);
    }

    #[test]
    fn wilson_95_ci_matches_exact_reference_values() {
        assert_eq!(wilson_ci_95(0, 0), None);
        let cases: &[(usize, usize, &str, &str)] = &[
            (0, 10, "0.0000", "0.2775"),
            (5, 10, "0.2366", "0.7634"),
            (10, 10, "0.7225", "1.0000"),
            (3, 40, "0.0258", "0.1986"),
            (1, 1, "0.2065", "1.0000"),
            (0, 1, "0.0000", "0.7935"),
        ];
        for &(k, n, exp_lo, exp_hi) in cases {
            let (lo, hi) = wilson_ci_95(k, n).unwrap();
            assert_eq!(format!("{lo:.4}"), exp_lo, "lo mismatch for {k}/{n}");
            assert_eq!(format!("{hi:.4}"), exp_hi, "hi mismatch for {k}/{n}");
        }
    }

    #[test]
    fn multilocus_phasing_four_states_pigeonhole_denominators_and_or_rollups() {
        // Construct 6 samples testing SP quintuple (dhfr 51I, 59R, 108N + dhps 437G, 540E)
        // on SEPARATE targets so all 5 codons are independent units (testing exact opus worked example!):
        // - S_MONO: all 5 fixed -> CONFIRMED (m=0, monoclonal)
        // - S_ONE_MIX: 4 fixed + dhps 540E 0.6 -> CONFIRMED (m=1, single_mixed_unit)
        // - S_PIGEON: 51I 0.9, 59R 0.8, 108N 1.0, 437G 1.0, 540E 0.7 -> U=5, m=3, sum=4.4, w_min_cis=0.4
        //             -> POSSIBLE at default 0.5, CONFIRMED at pigeonhole_min_cis=0.3!
        // - S_ABS_FULL: all 5 genotyped, dhps 540 is K (WT) -> ABSENT (complete)
        // - S_ABS_PART: dhps 540 is K (WT), dhfr 51 missing -> ABSENT (partial -> excluded in complete_only!)
        // - S_INCOMP: dhfr 51I fixed, others missing -> INCOMPLETE
        // Also test k13_who_validated_any (OR rollup): S_MONO carries k13 C580Y (complete if all 13 covered, else partial).
        let row = |s: &str, g: &str, gid: &str, pos: i64, t: &str, h: &str, ra: &str, sa: &str, aa: &str, r: i64| {
            let se = if aa == sa { "wt" } else { "nonsyn" };
            let ef = if aa == ra { "ref" } else { "nonsyn" };
            format!("{s}\t{g}\t{gid}\t{pos}\t{t}\t{h}\tAAA\tACA\t{ra}\t{sa}\t{aa}\t{ef}\tfalse\t{r}\t0.5\tok\t\t{se}\n")
        };
        let mut aa_calls = String::from(V2_AA_HEADER);
        // S_MONO: all 5 fixed
        aa_calls.push_str(&row("S_MONO", "dhfr", "0417200", 51, "T51", "h1", "N", "N", "I", 100));
        aa_calls.push_str(&row("S_MONO", "dhfr", "0417200", 59, "T59", "h1", "C", "C", "R", 100));
        aa_calls.push_str(&row("S_MONO", "dhfr", "0417200", 108, "T108", "h1", "S", "S", "N", 100));
        aa_calls.push_str(&row("S_MONO", "dhps", "0810800", 437, "T437", "h1", "G", "A", "G", 100));
        aa_calls.push_str(&row("S_MONO", "dhps", "0810800", 540, "T540", "h1", "K", "K", "E", 100));
        // S_ONE_MIX: 4 fixed + 540E 60/40
        aa_calls.push_str(&row("S_ONE_MIX", "dhfr", "0417200", 51, "T51", "h1", "N", "N", "I", 100));
        aa_calls.push_str(&row("S_ONE_MIX", "dhfr", "0417200", 59, "T59", "h1", "C", "C", "R", 100));
        aa_calls.push_str(&row("S_ONE_MIX", "dhfr", "0417200", 108, "T108", "h1", "S", "S", "N", 100));
        aa_calls.push_str(&row("S_ONE_MIX", "dhps", "0810800", 437, "T437", "h1", "G", "A", "G", 100));
        aa_calls.push_str(&row("S_ONE_MIX", "dhps", "0810800", 540, "T540", "h1", "K", "K", "E", 60));
        aa_calls.push_str(&row("S_ONE_MIX", "dhps", "0810800", 540, "T540", "h2", "K", "K", "K", 40));
        // S_PIGEON: 51I 0.9, 59R 0.8, 108N 1.0, 437G 1.0, 540E 0.7 -> w_min_cis = 0.4, w_max_cis = 0.7
        aa_calls.push_str(&row("S_PIGEON", "dhfr", "0417200", 51, "T51", "h1", "N", "N", "I", 90));
        aa_calls.push_str(&row("S_PIGEON", "dhfr", "0417200", 51, "T51", "h2", "N", "N", "N", 10));
        aa_calls.push_str(&row("S_PIGEON", "dhfr", "0417200", 59, "T59", "h1", "C", "C", "R", 80));
        aa_calls.push_str(&row("S_PIGEON", "dhfr", "0417200", 59, "T59", "h2", "C", "C", "C", 20));
        aa_calls.push_str(&row("S_PIGEON", "dhfr", "0417200", 108, "T108", "h1", "S", "S", "N", 100));
        aa_calls.push_str(&row("S_PIGEON", "dhps", "0810800", 437, "T437", "h1", "G", "A", "G", 100));
        aa_calls.push_str(&row("S_PIGEON", "dhps", "0810800", 540, "T540", "h1", "K", "K", "E", 70));
        aa_calls.push_str(&row("S_PIGEON", "dhps", "0810800", 540, "T540", "h2", "K", "K", "K", 30));
        // S_ABS_FULL: all 5 genotyped, 540 is K
        aa_calls.push_str(&row("S_ABS_FULL", "dhfr", "0417200", 51, "T51", "h1", "N", "N", "I", 100));
        aa_calls.push_str(&row("S_ABS_FULL", "dhfr", "0417200", 59, "T59", "h1", "C", "C", "R", 100));
        aa_calls.push_str(&row("S_ABS_FULL", "dhfr", "0417200", 108, "T108", "h1", "S", "S", "N", 100));
        aa_calls.push_str(&row("S_ABS_FULL", "dhps", "0810800", 437, "T437", "h1", "G", "A", "G", 100));
        aa_calls.push_str(&row("S_ABS_FULL", "dhps", "0810800", 540, "T540", "h1", "K", "K", "K", 100));
        // S_ABS_PART: 540 is K, other 4 missing
        aa_calls.push_str(&row("S_ABS_PART", "dhps", "0810800", 540, "T540", "h1", "K", "K", "K", 100));
        // S_INCOMP: 51 is I, others missing
        aa_calls.push_str(&row("S_INCOMP", "dhfr", "0417200", 51, "T51", "h1", "N", "N", "I", 100));

        // Add crt_ppq_any (5 codons: 93, 145, 218, 343, 353) on S_MONO (carries F145I, all 5 covered -> complete carrier)
        // and S_ONE_MIX (all 5 WT -> complete non-carrier) and S_INCOMP (carries T93S only, others missing -> partial carrier!)
        for &(pos, sa) in &[(93, "T"), (145, "F"), (218, "I"), (343, "M"), (353, "G")] {
            let aa_mono = if pos == 145 { "I" } else { sa };
            aa_calls.push_str(&row("S_MONO", "crt", "0709000", pos, &format!("Tc{pos}"), "h1", sa, sa, aa_mono, 100));
            aa_calls.push_str(&row("S_ONE_MIX", "crt", "0709000", pos, &format!("Tc{pos}"), "h1", sa, sa, sa, 100));
        }
        aa_calls.push_str(&row("S_INCOMP", "crt", "0709000", 93, "Tc93", "h1", "T", "T", "S", 100));

        let pol = FilterPolicy::resistance_standard(); // pigeonhole_min_cis=0.5, complete_only
        let b = project_resistance_bundle(&ResistanceProjectInput::from_aa_calls(&aa_calls), &pol).unwrap();
        let prof = |s: &str, pid: &str| {
            b.sample_profiles
                .iter()
                .find(|p| p.sample == s && p.profile_id == pid)
                .unwrap_or_else(|| panic!("missing profile {pid} for {s}"))
        };

        assert_eq!(prof("S_MONO", "sp_quintuple").state, ProfileState::Confirmed);
        assert_eq!(prof("S_MONO", "sp_quintuple").phasing_basis, "monoclonal");
        assert_eq!(prof("S_ONE_MIX", "sp_quintuple").state, ProfileState::Confirmed);
        assert_eq!(prof("S_ONE_MIX", "sp_quintuple").phasing_basis, "single_mixed_unit");
        let pig = prof("S_PIGEON", "sp_quintuple");
        assert_eq!(pig.state, ProfileState::Possible);
        assert_eq!(pig.n_units, 5);
        assert_eq!(pig.n_mixed_units, 3);
        assert!((pig.w_min_cis.unwrap() - 0.4).abs() < 1e-6);
        assert!((pig.w_max_cis.unwrap() - 0.7).abs() < 1e-6);
        assert_eq!(prof("S_ABS_FULL", "sp_quintuple").state, ProfileState::Absent);
        assert!(prof("S_ABS_FULL", "sp_quintuple").is_complete);
        assert_eq!(prof("S_ABS_PART", "sp_quintuple").state, ProfileState::Absent);
        assert!(!prof("S_ABS_PART", "sp_quintuple").is_complete);
        assert_eq!(prof("S_INCOMP", "sp_quintuple").state, ProfileState::Incomplete);

        // complete_only denominator for sp_quintuple: S_MONO + S_ONE_MIX + S_PIGEON + S_ABS_FULL = 4 (excludes S_ABS_PART & S_INCOMP)
        let sp_prev = b
            .haplotype_prevalence
            .iter()
            .find(|r| r.group_id == "sp_quintuple")
            .unwrap();
        assert_eq!(sp_prev.n_complete, 4);
        assert_eq!(sp_prev.n_confirmed, 2);
        assert_eq!(sp_prev.n_possible, 1);
        assert_eq!(sp_prev.n_absent, 1);
        assert_eq!(sp_prev.n_absent_partial, 1);
        assert_eq!(sp_prev.n_incomplete, 1);
        assert!((sp_prev.prev_lower.unwrap() - 0.50).abs() < 1e-9);
        assert!((sp_prev.prev_upper.unwrap() - 0.75).abs() < 1e-9);

        // OR rollup crt_ppq_any: S_MONO complete carrier, S_ONE_MIX complete non-carrier, S_INCOMP partial carrier excluded under complete_only!
        let ppq_prev = b.haplotype_prevalence.iter().find(|r| r.group_id == "crt_ppq_any").unwrap();
        assert_eq!(ppq_prev.n_complete, 2);
        assert_eq!(ppq_prev.n_confirmed, 1);
        assert_eq!(ppq_prev.n_confirmed_partial, 1);
        assert!((ppq_prev.prev_lower.unwrap() - 0.50).abs() < 1e-9);

        // Lower pigeonhole_min_cis to 0.3 & switch to all_resolved:
        let mut pol2 = pol.clone();
        pol2.pigeonhole_min_cis = Some(0.3);
        pol2.profile_denominator = ProfileDenominator::AllResolved;
        let b2 = project_resistance_bundle(&ResistanceProjectInput::from_aa_calls(&aa_calls), &pol2).unwrap();
        let pig2 = b2.sample_profiles.iter().find(|p| p.sample == "S_PIGEON" && p.profile_id == "sp_quintuple").unwrap();
        assert_eq!(pig2.state, ProfileState::Confirmed);
        assert_eq!(pig2.phasing_basis, "pigeonhole");
        let sp_prev2 = b2.haplotype_prevalence.iter().find(|r| r.group_id == "sp_quintuple").unwrap();
        assert_eq!(sp_prev2.n_complete, 5); // includes S_ABS_PART under all_resolved!
        assert_eq!(sp_prev2.n_confirmed, 3);
        assert!((sp_prev2.prev_lower.unwrap() - 0.60).abs() < 1e-9);
    }

    #[test]
    fn allele_prevalence_invariants_stratification_controls_and_tsv_formatters() {
        let aa_calls = format!(
            "{V2_AA_HEADER}\
            S1\tk13\t1343700\t469\tT1\th1\tTGC\tTAC\tC\tC\tY\tnonsyn\tfalse\t40\t0.615\tok\t\tnonsyn\n\
            S1\tk13\t1343700\t469\tT1\th2\tTGC\tTTC\tC\tC\tF\tnonsyn\tfalse\t25\t0.385\tok\t\tnonsyn\n\
            S2\tk13\t1343700\t469\tT1\th1\tTGC\tTGC\tC\tC\tC\tref\tfalse\t60\t0.600\tok\t\twt\n\
            S2\tk13\t1343700\t469\tT1\th2\tTGC\tTAC\tC\tC\tY\tnonsyn\tfalse\t40\t0.400\tok\t\tnonsyn\n\
            S3\tk13\t1343700\t469\tT1\th1\tTGC\tTGC\tC\tC\tC\tref\tfalse\t100\t1.000\tok\t\twt\n\
            S4\tk13\t1343700\t469\tT1\th1\tTGC\tTG\tC\tC\tFS\tframeshift\tfalse\t80\t1.000\tok\t\tframeshift\n\
            S5\tk13\t1343700\t469\tT1\th1\tTGC\tTTC\tC\tC\tF\tnonsyn\tfalse\t100\t1.000\tok\t\tnonsyn\n\
            POS_3D7\tk13\t1343700\t469\tT1\th1\tTGC\tTGC\tC\tC\tC\tref\tfalse\t100\t1.000\tok\t\twt\n\
            POS_3D7\tcrt\t0709000\t76\tT2\th1\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t100\t1.000\tok\t\tnonsyn\n\
            NTC_1\tk13\t1343700\t469\tT1\th1\tTGC\tTGC\tC\tC\tC\tref\tfalse\t35\t1.000\tok\t\twt\n"
        );
        let mut cohort = CohortConfig {
            stratify_by: Some("site".into()),
            exclude_qc_fail: Some(true),
            controls: Some("separate".into()),
            scope: Some("all".into()),
            samples: BTreeMap::new(),
        };
        cohort.samples.insert("S1".into(), SampleContextEntry { attributes: BTreeMap::from([("site".into(), "North".into())]), ..Default::default() });
        cohort.samples.insert("S2".into(), SampleContextEntry { attributes: BTreeMap::from([("site".into(), "North".into())]), ..Default::default() });
        cohort.samples.insert("S3".into(), SampleContextEntry { attributes: BTreeMap::from([("site".into(), "South".into())]), ..Default::default() });
        cohort.samples.insert("S4".into(), SampleContextEntry { attributes: BTreeMap::from([("site".into(), "North".into())]), ..Default::default() });
        // S5 has no site attribute -> must land in "Unassigned" stratum!
        cohort.samples.insert("S5".into(), SampleContextEntry::default());
        cohort.samples.insert("POS_3D7".into(), SampleContextEntry { role: Some("positive".into()), strain: Some("3D7".into()), ..Default::default() });
        cohort.samples.insert("NTC_1".into(), SampleContextEntry { role: Some("negative".into()), ..Default::default() });

        let input = ResistanceProjectInput {
            aa_calls_tsv: &aa_calls,
            cohort: Some(&cohort),
            ..ResistanceProjectInput::from_aa_calls(&aa_calls)
        };
        let b = project_resistance_bundle(&input, &FilterPolicy::resistance_standard()).unwrap();

        // Strict Pure + Mixed + Other + WT == Genotyped invariant on EVERY prevalence row!
        assert!(!b.allele_prevalence.is_empty());
        for r in &b.allele_prevalence {
            assert_eq!(
                r.k_pure + r.k_mixed + r.k_other + r.k_wt,
                r.n_genotyped,
                "invariant broken on {}:{} allele {} stratum {}",
                r.gene,
                r.aa_position,
                r.allele,
                r.stratum_value
            );
            assert_eq!(r.k_any, r.k_pure + r.k_mixed);
        }

        // North stratum for k13:469 Y: S1(POLY_MUT Y/F -> k_pure), S2(MIXED C/Y -> k_mixed), S4(ARTEFACT -> excluded from Genotyped!)
        let north_y = b
            .allele_prevalence
            .iter()
            .find(|r| r.stratum_value == "North" && r.gene == "k13" && r.aa_position == 469 && r.allele == "Y")
            .unwrap();
        assert_eq!(north_y.n_eligible, 3); // S1, S2, S4 (POS_3D7 & NTC_1 excluded!)
        assert_eq!(north_y.n_genotyped, 2); // S1, S2 (S4 ARTEFACT excluded!)
        assert_eq!(north_y.n_artefact, 1);
        assert_eq!(north_y.k_pure, 1); // S1 POLY_MUT
        assert_eq!(north_y.k_mixed, 1); // S2 MIXED
        assert_eq!(north_y.k_other, 0);
        assert_eq!(north_y.k_wt, 0);
        assert_eq!(north_y.variant, "PF3D7_1343700.1:469:Y");
        assert_eq!(north_y.tier, "who_validated");

        // Unassigned stratum has S5 (k13:469 F pure)
        let unass_f = b
            .allele_prevalence
            .iter()
            .find(|r| r.stratum_value == "Unassigned" && r.gene == "k13" && r.aa_position == 469 && r.allele == "F")
            .unwrap();
        assert_eq!(unass_f.n_genotyped, 1);
        assert_eq!(unass_f.k_pure, 1);

        // Positive control validation: 3D7 crt:76 expected K, observed T -> mismatch!
        let ctrl_crt76 = b
            .control_validations
            .iter()
            .find(|c| c.sample == "POS_3D7" && c.target_key == "crt:76")
            .unwrap();
        assert_eq!(ctrl_crt76.expected, "K");
        assert_eq!(ctrl_crt76.verdict, "mismatch");
        // Negative control leak detected on NTC_1 k13:469!
        assert_eq!(b.negative_control_leaks.len(), 1);
        assert_eq!(b.negative_control_leaks[0].sample, "NTC_1");
        assert_eq!(b.negative_control_leaks[0].total_reads, 35);

        // Check TSV formatters headers & content
        let sl_tsv = format_allele_prevalence_tsv(&b).unwrap();
        assert!(sl_tsv.starts_with("stratum_key\tstratum_value\tgene\tgene_id\taa_position\tvariant\t"));
        let ml_tsv = format_haplotype_prevalence_tsv(&b).unwrap();
        assert!(ml_tsv.starts_with("stratum_key\tstratum_value\thaplotype_kind\tgroup_id\t"));
        let sp_tsv = format_sample_profiles_tsv(&b).unwrap();
        assert!(sp_tsv.starts_with("sample\tprofile_id\tlabel\tkind\tstate\t"));
        let mat_tsv = format_genotype_matrix_tsv(&b, Some(&cohort), false).unwrap();
        assert!(mat_tsv.starts_with("sample\trole\tqc_status\tplate\twell\tsite\t"));
        assert!(mat_tsv.contains("k13_C469"));
        let mad_res = format_mad4hatter_resmarker_tsv(&aa_calls, None, None, &FilterPolicy::resistance_standard()).unwrap();
        assert_eq!(
            mad_res.lines().next().unwrap().split('\t').count(),
            14,
            "MAD4HatTeR resmarker_table.txt must have 14 columns"
        );
        let mad_mhap = format_mad4hatter_mhap_tsv(&aa_calls, None, None, None, &FilterPolicy::resistance_standard()).unwrap();
        assert_eq!(
            mad_mhap.lines().next().unwrap().split('\t').count(),
            9,
            "MAD4HatTeR resmarker_microhaplotype_table.txt must have 9 columns"
        );
    }

    #[test]
    fn physical_window_unit_collapsing_cis_vs_trans_mdr1_n86_coi_monoclonal_and_mad4hatter_chimera_drop() {
        // S_CIS: dhfr 51+59 on SAME amplicon T_dhfr: h1=IR (60), h2=NC (40); dhfr 108N fixed (100).
        //        Because 51+59 collapse into 1 window unit (w_u=0.6) and 108N is fixed (w_u=1.0), m=1 -> CONFIRMED!
        // S_TRANS: dhfr 51+59 on SAME amplicon T_dhfr: h1=IC (50), h2=NR (50); dhfr 108N fixed (100).
        //        Single-locus WSAFs are both 0.5, yet ZERO haplotypes carry IR in cis -> w_u=0 -> ABSENT!
        // Also verify mdr1 N86 sensitive allele row + COI monoclonal_freq rule + MAD4HatTeR mhap chimera drop.
        let aa_calls = format!(
            "{V2_AA_HEADER}\
            S_CIS\tdhfr\t0417200\t51\tT_dhfr\th1\tAAT\tATT\tN\tN\tI\tnonsyn\tfalse\t60\t0.60\tok\t\tnonsyn\n\
            S_CIS\tdhfr\t0417200\t59\tT_dhfr\th1\tTGT\tCGT\tC\tC\tR\tnonsyn\tfalse\t60\t0.60\tok\t\tnonsyn\n\
            S_CIS\tdhfr\t0417200\t51\tT_dhfr\th2\tAAT\tAAT\tN\tN\tN\tref\tfalse\t40\t0.40\tok\t\twt\n\
            S_CIS\tdhfr\t0417200\t59\tT_dhfr\th2\tTGT\tTGT\tC\tC\tC\tref\tfalse\t40\t0.40\tok\t\twt\n\
            S_CIS\tdhfr\t0417200\t108\tT_108\th3\tAGC\tAAC\tS\tS\tN\tnonsyn\tfalse\t100\t1.00\tok\t\tnonsyn\n\
            S_CIS\tmdr1\t0523000\t86\tT_mdr1\th1\tAAT\tAAT\tN\tN\tN\tref\tfalse\t100\t1.00\tok\t\twt\n\
            S_TRANS\tdhfr\t0417200\t51\tT_dhfr\th1\tAAT\tATT\tN\tN\tI\tnonsyn\tfalse\t50\t0.50\tok\t\tnonsyn\n\
            S_TRANS\tdhfr\t0417200\t59\tT_dhfr\th1\tTGT\tTGT\tC\tC\tC\tref\tfalse\t50\t0.50\tok\t\twt\n\
            S_TRANS\tdhfr\t0417200\t51\tT_dhfr\th2\tAAT\tAAT\tN\tN\tN\tref\tfalse\t50\t0.50\tok\t\twt\n\
            S_TRANS\tdhfr\t0417200\t59\tT_dhfr\th2\tTGT\tCGT\tC\tC\tR\tnonsyn\tfalse\t50\t0.50\tok\t\tnonsyn\n\
            S_TRANS\tdhfr\t0417200\t108\tT_108\th3\tAGC\tAAC\tS\tS\tN\tnonsyn\tfalse\t100\t1.00\tok\t\tnonsyn\n\
            S_TRANS\tmdr1\t0523000\t86\tT_mdr1\th1\tAAT\tTAT\tN\tN\tY\tnonsyn\tfalse\t100\t1.00\tok\t\tnonsyn\n"
        );
        let mut cohort = CohortConfig::default();
        cohort.samples.insert("S_CIS".into(), SampleContextEntry { coi: Some(2.0), ..Default::default() });
        cohort.samples.insert("S_TRANS".into(), SampleContextEntry { coi: Some(1.0), ..Default::default() });

        let input = ResistanceProjectInput {
            aa_calls_tsv: &aa_calls,
            cohort: Some(&cohort),
            ..ResistanceProjectInput::from_aa_calls(&aa_calls)
        };
        let b = project_resistance_bundle(&input, &FilterPolicy::resistance_standard()).unwrap();

        let p_cis = b.sample_profiles.iter().find(|p| p.sample == "S_CIS" && p.profile_id == "dhfr_triple").unwrap();
        assert_eq!(p_cis.n_units, 2, "dhfr 51+59 must collapse into 1 window unit + 108");
        assert_eq!(p_cis.n_mixed_units, 1);
        assert_eq!(p_cis.state, ProfileState::Confirmed);
        assert_eq!(p_cis.phasing_basis, "single_mixed_unit");

        let p_trans = b.sample_profiles.iter().find(|p| p.sample == "S_TRANS" && p.profile_id == "dhfr_triple").unwrap();
        assert_eq!(p_trans.n_units, 2);
        assert_eq!(p_trans.state, ProfileState::Absent, "trans-only I/C + N/R must be ABSENT, never POSSIBLE!");

        // mdr1 N86 sensitive allele row + COI monoclonal_rule
        let n86 = b
            .allele_prevalence
            .iter()
            .find(|r| r.gene == "mdr1" && r.aa_position == 86 && r.allele == "N")
            .unwrap();
        assert_eq!(n86.allele_role, "sensitive");
        assert_eq!(n86.k_pure, 1);
        assert_eq!(n86.k_other, 1);
        assert_eq!(n86.k_wt, 0);
        assert_eq!(n86.k_pure + n86.k_mixed + n86.k_other + n86.k_wt, n86.n_genotyped);
        assert_eq!(n86.monoclonal_rule, "coi");
        assert_eq!(n86.n_mono, 1); // only S_TRANS has coi=1.0 (and carries Y, so N mono freq = 0.0)
        assert_eq!(n86.monoclonal_freq, Some(0.0));

        // MAD4HatTeR microhaplotype formatter drops chimera rows from aa_haplotypes.tsv!
        let aa_haps = "\
sample\tgene\tgene_id\ttarget\thap_id\tpositions\tref_mhap\tmhap\teffect\treads\tshare\taln_status\tflags\tsensitive_mhap\tsensitive_effect\n\
S_CIS\tdhfr\t0417200\tT_dhfr\th1\t51/59\tN/C\tI/R\talt\t60\t0.50\tok\t\tN/C\talt\n\
S_CIS\tdhfr\t0417200\tT_dhfr\th2\t51/59\tN/C\tI/C\talt\t60\t0.50\tok\tchimera\tN/C\talt\n";
        let mhap_tsv = format_mad4hatter_mhap_tsv(
            &aa_calls,
            Some(aa_haps),
            None,
            None,
            &FilterPolicy::resistance_standard(),
        )
        .unwrap();
        assert!(mhap_tsv.contains("I/R\tALT\t60"));
        assert!(!mhap_tsv.contains("I/C"), "chimera mhap must be excluded");
    }

    #[test]
    fn policy_categories_scopes_summary_prevalence_haplotypes_and_matrix() {
        let aa_calls = format!(
            "{V2_AA_HEADER}\
            S1\tcrt\t0709000\t72\tT_crt\th1\tTGT\tTGT\tC\tC\tC\tref\tfalse\t80\t1.000\tok\t\twt\n\
            S1\tcrt\t0709000\t73\tT_crt\th1\tGTA\tGTA\tV\tV\tV\tref\tfalse\t80\t1.000\tok\t\twt\n\
            S1\tcrt\t0709000\t74\tT_crt\th1\tATG\tATT\tM\tM\tI\tnonsyn\tfalse\t80\t1.000\tok\t\tnonsyn\n\
            S1\tcrt\t0709000\t75\tT_crt\th1\tAAT\tGAA\tN\tN\tE\tnonsyn\tfalse\t80\t1.000\tok\t\tnonsyn\n\
            S1\tcrt\t0709000\t76\tT_crt\th1\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t80\t1.000\tok\t\tnonsyn\n\
            S1\tcsp\t0304600\t318\tT_csp\th2\tAAA\tGAA\tK\tK\tE\tnonsyn\tfalse\t60\t1.000\tok\t\tnonsyn\n\
            S1\tmdr2\t1447900\t492\tT_mdr2\th3\tATC\tGTC\tI\tI\tV\tnonsyn\tfalse\t50\t1.000\tok\t\tnonsyn\n"
        );
        // Default None keeps all 3 categories (backward-compatible)
        let pol_all = FilterPolicy::from_json_with_preset_defaults(r#"{"min_reads":5,"min_locus_reads":20}"#).unwrap();
        assert!(pol_all.categories.is_none());
        let b_all = project_resistance_bundle(&ResistanceProjectInput::from_aa_calls(&aa_calls), &pol_all).unwrap();
        assert!(b_all.calls.iter().any(|c| c.gene == "csp"));
        assert!(b_all.calls.iter().any(|c| c.gene == "mdr2"));
        assert!(b_all.calls.iter().any(|c| c.gene == "crt"));

        // drug_resistance excludes csp (vaccine_antigen) and mdr2 (background) across all formatters
        let pol_dr = FilterPolicy::from_json_with_preset_defaults(
            r#"{"min_reads":5,"min_locus_reads":20,"categories":["drug_resistance"]}"#,
        )
        .unwrap();
        let b_dr = project_resistance_bundle(&ResistanceProjectInput::from_aa_calls(&aa_calls), &pol_dr).unwrap();
        assert!(b_dr.calls.iter().all(|c| c.category == "drug_resistance"));
        assert!(!format_resistance_summary_tsv(&b_dr, &[]).unwrap().contains("\tcsp\t"));
        assert!(!format_allele_prevalence_tsv(&b_dr).unwrap().contains("\tmdr2\t"));
        assert!(!format_genotype_matrix_tsv(&b_dr, None, false).unwrap().contains("csp_"));
        assert!(b_dr.phased_windows.iter().any(|w| w.window_id == "crt_72_76"));
        assert!(b_dr.haplotype_prevalence.iter().any(|h| h.group_id == "crt_72_76"));

        // vaccine_antigen keeps only csp and drops drug-resistance windows/profiles
        let pol_vax = FilterPolicy::from_json_with_preset_defaults(
            r#"{"min_reads":5,"min_locus_reads":20,"categories":["vaccine_antigen"]}"#,
        )
        .unwrap();
        let b_vax = project_resistance_bundle(&ResistanceProjectInput::from_aa_calls(&aa_calls), &pol_vax).unwrap();
        assert_eq!(b_vax.calls.len(), 1);
        assert_eq!(b_vax.calls[0].gene, "csp");
        assert!(b_vax.phased_windows.is_empty());
        assert!(b_vax.sample_profiles.is_empty());
        assert!(b_vax.haplotype_prevalence.is_empty());
        assert!(format_genotype_matrix_tsv(&b_vax, None, false).unwrap().contains("csp_K318"));
        assert!(!format_genotype_matrix_tsv(&b_vax, None, false).unwrap().contains("crt_K76"));
    }

    #[test]
    fn genotype_matrix_preserves_warn_qc_status_and_scopes_to_cohort_and_brush() {
        let aa_calls = format!(
            "{V2_AA_HEADER}\
            S_PASS\tcrt\t0709000\t76\tT1\th1\tAAA\tAAA\tK\tK\tK\tref\tfalse\t80\t1.0\tok\t\twt\n\
            S_WARN\tcrt\t0709000\t76\tT1\th1\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t80\t1.0\tok\t\tnonsyn\n\
            S_FAIL\tcrt\t0709000\t76\tT1\th1\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t80\t1.0\tok\t\tnonsyn\n\
            POS_3D7\tcrt\t0709000\t76\tT1\th1\tAAA\tAAA\tK\tK\tK\tref\tfalse\t80\t1.0\tok\t\twt\n"
        );
        let mut cohort = CohortConfig {
            exclude_qc_fail: Some(true),
            controls: Some("separate".into()),
            scope: Some("all".into()),
            ..Default::default()
        };
        cohort.samples.insert(
            "S_PASS".into(),
            SampleContextEntry { qc_pass: Some(true), qc_status: Some("pass".into()), brushed: Some(true), ..Default::default() },
        );
        cohort.samples.insert(
            "S_WARN".into(),
            SampleContextEntry { qc_pass: Some(true), qc_status: Some("warn".into()), brushed: Some(false), ..Default::default() },
        );
        cohort.samples.insert(
            "S_FAIL".into(),
            SampleContextEntry { qc_pass: Some(false), qc_status: Some("fail".into()), brushed: Some(true), ..Default::default() },
        );
        cohort.samples.insert(
            "POS_3D7".into(),
            SampleContextEntry { role: Some("positive".into()), strain: Some("3D7".into()), qc_pass: Some(true), qc_status: Some("pass".into()), ..Default::default() },
        );

        let b = project_resistance_bundle(
            &ResistanceProjectInput { cohort: Some(&cohort), ..ResistanceProjectInput::from_aa_calls(&aa_calls) },
            &FilterPolicy::resistance_standard(),
        )
        .unwrap();

        // Full pass+warn clinical cohort: S_PASS=PASS, S_WARN=WARN; S_FAIL and POS_3D7 excluded.
        let mat_all = format_genotype_matrix_tsv(&b, Some(&cohort), false).unwrap();
        let rows_all: Vec<&str> = mat_all.lines().skip(1).collect();
        assert_eq!(rows_all.len(), 2);
        assert!(rows_all.iter().any(|r| r.starts_with("S_PASS\tclinical\tPASS\t")));
        assert!(rows_all.iter().any(|r| r.starts_with("S_WARN\tclinical\tWARN\t")));
        assert!(!mat_all.contains("S_FAIL"));
        assert!(!mat_all.contains("POS_3D7"));

        // Brushed scope: only S_PASS (S_WARN unbrushed, S_FAIL excluded by QC).
        let brushed_cohort = CohortConfig { scope: Some("brushed".into()), ..cohort.clone() };
        let mat_brushed = format_genotype_matrix_tsv(&b, Some(&brushed_cohort), false).unwrap();
        let rows_brushed: Vec<&str> = mat_brushed.lines().skip(1).collect();
        assert_eq!(rows_brushed.len(), 1);
        assert!(rows_brushed[0].starts_with("S_PASS\tclinical\tPASS\t"));

        // All-clinical cohort where S_WARN has qc_pass=false (e.g. passing_clinical turned off):
        // WARN must still print WARN, never FAIL!
        let mut all_clin = cohort.clone();
        all_clin.exclude_qc_fail = Some(false);
        all_clin.samples.get_mut("S_WARN").unwrap().qc_pass = Some(false);
        let mat_clin = format_genotype_matrix_tsv(&b, Some(&all_clin), false).unwrap();
        assert!(mat_clin.contains("S_WARN\tclinical\tWARN\t"));
        assert!(mat_clin.contains("S_FAIL\tclinical\tFAIL\t"));
    }
}
