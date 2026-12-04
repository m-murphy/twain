//! Pure, deterministic filtering & projection engine (`twain export` / browser projection).
//!
//! Takes the lossless canonical tables from [`crate::annotate::rich`] (`haplotypes.tsv`,
//! `alleles.tsv`) and [`crate::annotate::aa`] (`aa_calls.tsv`) and projects them into filtered,
//! column-selectable tables without re-running Pass 2 or re-aligning:
//! - **Allele tables** (`project_alleles` / `project_alleles_with_mask`): supports `core`
//!   (HP/STR indel-reverted, unmasked DNA), `exact` (raw ASV), and `masked` (optional MAD4HatTeR
//!   TRF + homopolymer N-masking) with customizable columns and header aliases.
//! - **Resistance summary** (`project_resistance_summary`): per-`(sample, gene, aa_position)`
//!   rollup across overlapping targets with WSAF, `no_call_reads`, and multi-target concordance.

use crate::annotate::rich::rich_pseudocigar;
use crate::annotate::trf::mask_tandem_repeats_default;
use crate::annotate::v1::{
    align_asv, column_named, homopolymer_mask, mask_hapseq, mask_refseq, n_positions, pseudocigar,
    read_fasta_str, read_tsv_str,
};
use crate::provenance::fnv1a64_hex;
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt::Write as _;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PolicyPreset {
    Default,
    Strict,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CollapseMode {
    Core,
    Exact,
    Masked,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ColumnSpec {
    pub source: String,
    #[serde(default)]
    pub header: Option<String>,
}

impl ColumnSpec {
    pub fn plain(source: &str) -> Self {
        Self { source: source.to_string(), header: None }
    }

    pub fn aliased(source: &str, header: &str) -> Self {
        Self { source: source.to_string(), header: Some(header.to_string()) }
    }
}

/// Default column layout when `FilterPolicy::columns` is empty.
///
/// Every column source has a fixed, unambiguous meaning:
/// - `asv` / `pseudocigar`: exact unmasked sequence & pseudo-CIGAR
/// - `core_asv` / `core_pseudocigar`: repeat-normalized Core sequence & pseudo-CIGAR
/// - `asv_masked` / `pseudocigar_masked`: MAD4HatTeR TRF + homopolymer N-masked sequence & pseudo-CIGAR
pub fn default_allele_columns(collapse: CollapseMode, collapsed: bool) -> Vec<ColumnSpec> {
    match (collapse, collapsed) {
        (CollapseMode::Core, true) => vec![
            ColumnSpec::plain("sample"),
            ColumnSpec::plain("locus"),
            ColumnSpec::plain("core_asv"),
            ColumnSpec::plain("core_pseudocigar"),
            ColumnSpec::plain("reads"),
            ColumnSpec::plain("pool"),
        ],
        (CollapseMode::Core, false) => vec![
            ColumnSpec::plain("sample"),
            ColumnSpec::plain("locus"),
            ColumnSpec::plain("asv"),
            ColumnSpec::plain("pseudocigar"),
            ColumnSpec::plain("core_asv"),
            ColumnSpec::plain("core_pseudocigar"),
            ColumnSpec::plain("reads"),
            ColumnSpec::plain("pool"),
        ],
        (CollapseMode::Exact, _) => vec![
            ColumnSpec::plain("sample"),
            ColumnSpec::plain("locus"),
            ColumnSpec::plain("asv"),
            ColumnSpec::plain("pseudocigar"),
            ColumnSpec::plain("reads"),
            ColumnSpec::plain("pool"),
        ],
        (CollapseMode::Masked, true) => vec![
            ColumnSpec::aliased("sample", "sample_name"),
            ColumnSpec::aliased("locus", "target_name"),
            ColumnSpec::plain("asv_masked"),
            ColumnSpec::plain("pseudocigar_masked"),
            ColumnSpec::plain("reads"),
            ColumnSpec::plain("pool"),
        ],
        (CollapseMode::Masked, false) => vec![
            ColumnSpec::aliased("sample", "sample_name"),
            ColumnSpec::aliased("locus", "target_name"),
            ColumnSpec::plain("asv"),
            ColumnSpec::aliased("pseudocigar", "pseudocigar_unmasked"),
            ColumnSpec::plain("asv_masked"),
            ColumnSpec::plain("pseudocigar_masked"),
            ColumnSpec::plain("reads"),
            ColumnSpec::plain("pool"),
        ],
    }
}

pub const ALL_ALN_STATUSES: &[&str] = &[
    "ok",
    "junction",
    "low_score",
    "junction_unaligned",
    "unalignable",
    "no_reference",
];

fn deserialize_nullable_i64<'de, D>(de: D) -> std::result::Result<Option<Option<i64>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<i64>::deserialize(de).map(Some)
}

/// Complete resolved filter & collapse policy (serializable for `export.json` provenance).
#[derive(Debug, Clone, Serialize)]
pub struct FilterPolicy {
    pub preset: PolicyPreset,
    pub collapse: CollapseMode,
    /// Alignment statuses permitted to pass into projection (e.g. `{"ok"}`, `{"ok", "junction"}`,
    /// or all statuses for `PolicyPreset::None`).
    pub allowed_aln_status: BTreeSet<String>,
    pub drop_flags: BTreeSet<String>,
    pub keep_flags: BTreeSet<String>,
    /// In `Core` / `Masked` mode when `stutter` is not dropped pre-collapse, drop any `stutter`-flagged
    /// row whose collapsed allele has no non-`stutter` supporting row in the same `(sample, locus)`.
    pub drop_uncollapsed_stutter: bool,
    pub min_reads: i64,
    pub min_share: f64,
    pub min_locus_reads: i64,
    /// Optional quantitative pre-collapse thresholds (when present in `alleles.tsv` / `haplotypes.tsv`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_aln_identity: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_aln_score: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_log10_tail: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_chimera_score: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_crosstalk_p: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_plate_match_frac: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_damage_delta: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_single_read_ratio: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_stutter_rate: Option<f64>,
    /// Optional ordered column projection (with optional custom header aliases). Empty = default layout.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub columns: Vec<ColumnSpec>,
    /// Optional MAD4HatTeR N-masking parameters (used when `collapse == Masked`).
    pub mask_tandem_repeats: bool,
    /// Strict homopolymer length cutoff (`> threshold` bp masked, plus 1 flanking base on each side;
    /// e.g. `Some(5)` masks runs of length `6+`, whereas Core reverts `≥ 5` bp HP indels).
    /// `None` (or `<= 0`) disables homopolymer masking.
    pub homopolymer_threshold: Option<i64>,
}

impl Default for FilterPolicy {
    fn default() -> Self {
        Self::from_preset(PolicyPreset::Default, CollapseMode::Core)
    }
}

impl FilterPolicy {
    pub fn from_preset(preset: PolicyPreset, collapse: CollapseMode) -> Self {
        let mut allowed_aln_status = BTreeSet::new();
        if preset == PolicyPreset::None {
            for &s in ALL_ALN_STATUSES {
                allowed_aln_status.insert(s.to_string());
            }
        } else {
            allowed_aln_status.insert("ok".to_string());
        }
        let mut drop_flags = BTreeSet::new();
        if preset != PolicyPreset::None {
            drop_flags.insert("chimera".to_string());
            drop_flags.insert("cross_talk".to_string());
            if collapse == CollapseMode::Exact {
                drop_flags.insert("stutter".to_string());
            }
        }
        let drop_uncollapsed_stutter = preset != PolicyPreset::None && collapse != CollapseMode::Exact;
        let (min_reads, min_share, min_locus_reads) = match preset {
            PolicyPreset::Strict => (10, 0.01, 100),
            PolicyPreset::Default | PolicyPreset::None => (0, 0.0, 0),
        };
        Self {
            preset,
            collapse,
            allowed_aln_status,
            drop_flags,
            keep_flags: BTreeSet::new(),
            drop_uncollapsed_stutter,
            min_reads,
            min_share,
            min_locus_reads,
            min_aln_identity: None,
            min_aln_score: None,
            max_log10_tail: None,
            max_chimera_score: None,
            max_crosstalk_p: None,
            max_plate_match_frac: None,
            max_damage_delta: None,
            max_single_read_ratio: None,
            max_stutter_rate: None,
            columns: Vec::new(),
            mask_tandem_repeats: true,
            homopolymer_threshold: Some(5),
        }
    }

    pub fn set_keep_junction(&mut self, keep: bool) {
        if keep {
            self.allowed_aln_status.insert("junction".to_string());
        } else {
            self.allowed_aln_status.remove("junction");
        }
    }

    pub fn allows_aln_status(&self, status: &str) -> bool {
        self.allowed_aln_status.contains(status)
    }

    pub fn effective_drop_flags(&self) -> BTreeSet<&str> {
        self.drop_flags
            .iter()
            .filter(|f| !self.keep_flags.contains(*f))
            .map(String::as_str)
            .collect()
    }

    /// Deserializes a partial or complete JSON policy object, starting from the resolved
    /// `from_preset(preset, collapse)` defaults so omitted fields inherit the preset instead of
    /// zeroing out `strict` thresholds or `exact` stutter drops.
    pub fn from_json_with_preset_defaults(json: &str) -> Result<Self> {
        #[derive(Deserialize, Default)]
        #[serde(default)]
        struct Patch {
            preset: Option<PolicyPreset>,
            collapse: Option<CollapseMode>,
            allowed_aln_status: Option<BTreeSet<String>>,
            keep_junction: Option<bool>,
            drop_flags: Option<BTreeSet<String>>,
            keep_flags: Option<BTreeSet<String>>,
            drop_uncollapsed_stutter: Option<bool>,
            min_reads: Option<i64>,
            min_share: Option<f64>,
            min_locus_reads: Option<i64>,
            min_aln_identity: Option<f64>,
            min_aln_score: Option<f64>,
            max_log10_tail: Option<f64>,
            max_chimera_score: Option<f64>,
            max_crosstalk_p: Option<f64>,
            max_plate_match_frac: Option<f64>,
            max_damage_delta: Option<f64>,
            max_single_read_ratio: Option<f64>,
            max_stutter_rate: Option<f64>,
            columns: Option<Vec<ColumnSpec>>,
            mask_tandem_repeats: Option<bool>,
            #[serde(default, deserialize_with = "deserialize_nullable_i64")]
            homopolymer_threshold: Option<Option<i64>>,
        }
        let p: Patch = serde_json::from_str(json)?;
        let preset = p.preset.unwrap_or(PolicyPreset::Default);
        let collapse = p.collapse.unwrap_or(CollapseMode::Core);
        let mut base = Self::from_preset(preset, collapse);
        if let Some(v) = p.allowed_aln_status {
            base.allowed_aln_status = v;
        }
        if let Some(v) = p.keep_junction {
            base.set_keep_junction(v);
        }
        if let Some(v) = p.drop_flags {
            base.drop_flags = v;
        }
        if let Some(v) = p.keep_flags {
            base.keep_flags = v;
        }
        if let Some(v) = p.drop_uncollapsed_stutter {
            base.drop_uncollapsed_stutter = v;
        } else if base.keep_flags.contains("stutter") {
            base.drop_uncollapsed_stutter = false;
        }
        if let Some(v) = p.min_reads {
            base.min_reads = v;
        }
        if let Some(v) = p.min_share {
            base.min_share = v;
        }
        if let Some(v) = p.min_locus_reads {
            base.min_locus_reads = v;
        }
        base.min_aln_identity = p.min_aln_identity;
        base.min_aln_score = p.min_aln_score;
        base.max_log10_tail = p.max_log10_tail;
        base.max_chimera_score = p.max_chimera_score;
        base.max_crosstalk_p = p.max_crosstalk_p;
        base.max_plate_match_frac = p.max_plate_match_frac;
        base.max_damage_delta = p.max_damage_delta;
        base.max_single_read_ratio = p.max_single_read_ratio;
        base.max_stutter_rate = p.max_stutter_rate;
        if let Some(v) = p.columns {
            base.columns = v;
        }
        if let Some(v) = p.mask_tandem_repeats {
            base.mask_tandem_repeats = v;
        }
        if let Some(v) = p.homopolymer_threshold {
            base.homopolymer_threshold = v.filter(|&t| t > 0);
        }
        Ok(base)
    }
}

const KNOWN_FLAGS: &[&str] = &[
    "chimera",
    "cross_talk",
    "stutter",
    "low_confidence",
    "damage",
    "single_read_site",
    "matches_plate_sample",
];

/// Extracts flag token names from a `;`- or `,`-delimited `flags` field, stripping any trailing
/// parameter list `(…)`, e.g. `"cross_talk(expected 0.42 pairs)" -> "cross_talk"`.
pub fn parse_flag_tokens(flags_str: &str) -> Vec<&str> {
    let trimmed = flags_str.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Vec::new();
    }
    // Split on `;` (calls.tsv / contam separator); handle `,` only outside parentheses.
    let mut tokens = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    let bytes = trimmed.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        match b {
            b'(' => depth += 1,
            b')' => depth = depth.saturating_sub(1),
            b';' | b',' if depth == 0 => {
                let raw = trimmed[start..i].trim();
                if !raw.is_empty() {
                    let name = raw.split('(').next().unwrap_or(raw).trim();
                    if !name.is_empty() {
                        tokens.push(name);
                    }
                }
                start = i + 1;
            }
            _ => {}
        }
    }
    let raw = trimmed[start..].trim();
    if !raw.is_empty() {
        let name = raw.split('(').next().unwrap_or(raw).trim();
        if !name.is_empty() {
            tokens.push(name);
        }
    }
    tokens
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ExportReport {
    pub input_rows: usize,
    pub dropped_aln_status: usize,
    pub dropped_by_flag: BTreeMap<String, usize>,
    #[serde(default)]
    pub dropped_by_metric: BTreeMap<String, usize>,
    pub surviving_pre_collapse_rows: usize,
    pub collapsed_rows: usize,
    pub dropped_min_reads: usize,
    pub dropped_min_share: usize,
    pub dropped_min_locus_reads: usize,
    pub output_rows: usize,
    pub unknown_flags: BTreeMap<String, usize>,
}

/// Result of projecting alleles into collapsed and uncollapsed tables.
pub struct ProjectedAlleles {
    /// Collapsed table (1 row per `(sample, locus, allele_id)`).
    pub primary_tsv: String,
    /// Uncollapsed table (1 row per surviving exact ASV belonging to a kept allele).
    pub uncollapsed_tsv: String,
    pub report: ExportReport,
}

struct HapInfo<'a> {
    asv: &'a str,
    pseudocigar: &'a str,
    core_asv: &'a str,
    core_pseudocigar: &'a str,
    masked_asv: String,
    masked_pseudocigar: String,
    masked_id: String,
    aln_score: Option<f64>,
    aln_identity: Option<f64>,
    variants: &'a str,
    repeat_variants: &'a str,
    core_variants: &'a str,
    annot_flags: &'a str,
}

#[derive(Clone)]
struct SurvivingRow<'a> {
    sample: &'a str,
    locus: &'a str,
    pool: &'a str,
    hap_id: &'a str,
    core_id: &'a str,
    aln_status: &'a str,
    reads: i64,
    flags_raw: &'a str,
    log10_tail: Option<f64>,
    log10_odds: Option<f64>,
    chimera_score: Option<f64>,
    stutter_rate: Option<f64>,
    damage_delta: Option<f64>,
    single_read_ratio: Option<f64>,
    crosstalk_p: Option<f64>,
    plate_match_frac: Option<f64>,
}

struct CollapsedGroup<'a> {
    sample: &'a str,
    locus: &'a str,
    pool: &'a str,
    key_id: &'a str,
    core_id: &'a str,
    rep_hap_id: &'a str,
    rep_reads: i64,
    aln_status: &'a str,
    reads: i64,
    share: f64,
    n_exact: usize,
    has_non_stutter: bool,
    flags: BTreeSet<&'a str>,
    log10_tail: Option<f64>,
    log10_odds: Option<f64>,
    chimera_score: Option<f64>,
    stutter_rate: Option<f64>,
    damage_delta: Option<f64>,
    single_read_ratio: Option<f64>,
    crosstalk_p: Option<f64>,
    plate_match_frac: Option<f64>,
}

fn cell(row: &[String], i: usize) -> &str {
    row.get(i).map(String::as_str).unwrap_or("")
}

fn opt_cell(row: &[String], i: Option<usize>) -> &str {
    i.and_then(|idx| row.get(idx)).map(String::as_str).unwrap_or("")
}

fn parse_opt_f64(s: &str) -> Option<f64> {
    let t = s.trim();
    if t.is_empty() || t.eq_ignore_ascii_case("na") || t == "." {
        return None;
    }
    t.parse::<f64>().ok().filter(|v| v.is_finite())
}

fn merge_min(cur: &mut Option<f64>, val: Option<f64>) {
    if let Some(v) = val {
        *cur = Some(match *cur {
            Some(c) => c.min(v),
            None => v,
        });
    }
}

fn merge_max(cur: &mut Option<f64>, val: Option<f64>) {
    if let Some(v) = val {
        *cur = Some(match *cur {
            Some(c) => c.max(v),
            None => v,
        });
    }
}

fn fmt_opt_f64(v: Option<f64>, decimals: usize) -> String {
    match v {
        Some(x) => format!("{x:.decimals$}"),
        None => "NA".to_string(),
    }
}

fn fmt_opt_sci(v: Option<f64>) -> String {
    match v {
        Some(x) => format!("{x:.2e}"),
        None => "NA".to_string(),
    }
}

fn write_header_from_specs(out: &mut String, cols: &[ColumnSpec]) {
    for (i, c) in cols.iter().enumerate() {
        if i > 0 {
            out.push('\t');
        }
        let h = c.header.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(&c.source);
        out.push_str(h);
    }
    out.push('\n');
}

fn resolve_key<'a>(
    collapse: CollapseMode,
    r: &SurvivingRow<'a>,
    hap_by_key: &'a HashMap<(&'a str, &'a str), HapInfo<'a>>,
) -> &'a str {
    match collapse {
        CollapseMode::Core => r.core_id,
        CollapseMode::Exact => r.hap_id,
        CollapseMode::Masked => hap_by_key
            .get(&(r.locus, r.hap_id))
            .map(|h| h.masked_id.as_str())
            .unwrap_or(r.hap_id),
    }
}

/// Projects `alleles.tsv` + `haplotypes.tsv` into collapsed and uncollapsed tables.
pub fn project_alleles(
    alleles_tsv: &str,
    haplotypes_tsv: &str,
    policy: &FilterPolicy,
) -> Result<ProjectedAlleles> {
    project_alleles_with_mask(alleles_tsv, haplotypes_tsv, None, None, policy)
}

/// Projects `alleles.tsv` + `haplotypes.tsv`, applying MAD4HatTeR TRF + homopolymer N-masking
/// when `policy.collapse == CollapseMode::Masked` directly to the saved `(aligned_ref, aligned_hap)`
/// alignments in `haplotypes.tsv`.
pub fn project_alleles_with_mask(
    alleles_tsv: &str,
    haplotypes_tsv: &str,
    reference_fasta: Option<&str>,
    trf_mask_fasta: Option<&str>,
    policy: &FilterPolicy,
) -> Result<ProjectedAlleles> {
    let requests_masked_cols = policy
        .columns
        .iter()
        .any(|c| matches!(c.source.as_str(), "asv_masked" | "pseudocigar_masked"));
    if requests_masked_cols && policy.collapse != CollapseMode::Masked {
        bail!("columns 'asv_masked' / 'pseudocigar_masked' require collapse = 'masked'");
    }
    let needs_mask = policy.collapse == CollapseMode::Masked;

    let (mask_sets, ref_by_locus): (HashMap<String, HashSet<usize>>, HashMap<String, String>) = if needs_mask {
        let ref_fasta = reference_fasta.ok_or_else(|| {
            anyhow::anyhow!("reference FASTA is required when N-masking is enabled")
        })?;
        let reference = read_fasta_str(ref_fasta);
        let mut positions: HashMap<String, HashSet<usize>> = HashMap::new();
        if policy.mask_tandem_repeats {
            let trf_by_locus: HashMap<String, String> = trf_mask_fasta
                .filter(|s| !s.trim().is_empty())
                .map(|s| read_fasta_str(s).into_iter().collect())
                .unwrap_or_default();
            // Per-locus TRF resolution: use shipped mask where available, auto-compute for any
            // missing/custom locus so merged custom+bundled panels never leave custom loci unmasked.
            for (name, seq) in &reference {
                let masked = match trf_by_locus.get(name) {
                    Some(s) => s.as_str(),
                    None => {
                        let auto = mask_tandem_repeats_default(seq);
                        positions.entry(name.clone()).or_default().extend(n_positions(&auto));
                        continue;
                    }
                };
                positions.entry(name.clone()).or_default().extend(n_positions(masked));
            }
        }
        if let Some(thr) = policy.homopolymer_threshold.filter(|&t| t > 0) {
            for (name, seq) in &reference {
                let hp = homopolymer_mask(seq, thr);
                positions.entry(name.clone()).or_default().extend(n_positions(&hp));
            }
        }
        let ref_map = reference.into_iter().collect();
        (positions, ref_map)
    } else {
        (HashMap::new(), HashMap::new())
    };

    let (hh, hrows) = read_tsv_str(haplotypes_tsv);
    let h_id = column_named(&hh, "hap_id", "haplotypes.tsv")?;
    let h_loc = column_named(&hh, "locus", "haplotypes.tsv")?;
    let h_asv = column_named(&hh, "asv", "haplotypes.tsv")?;
    let h_pc = column_named(&hh, "pseudocigar", "haplotypes.tsv")?;
    let h_casv = column_named(&hh, "core_asv", "haplotypes.tsv")?;
    let h_cpc = column_named(&hh, "core_pseudocigar", "haplotypes.tsv")?;
    let h_aln_status = hh.iter().position(|x| x == "aln_status");
    let h_clip_left = hh.iter().position(|x| x == "clip_left");
    let h_clip_right = hh.iter().position(|x| x == "clip_right");
    let h_uncovered = hh.iter().position(|x| x == "uncovered");
    let h_aligned_ref = hh.iter().position(|x| x == "aligned_ref");
    let h_aligned_hap = hh.iter().position(|x| x == "aligned_hap");
    let h_aln_score = hh.iter().position(|x| x == "aln_score");
    let h_aln_identity = hh.iter().position(|x| x == "aln_identity");
    let h_variants = hh.iter().position(|x| x == "variants");
    let h_repeat_variants = hh.iter().position(|x| x == "repeat_variants");
    let h_core_variants = hh.iter().position(|x| x == "core_variants");
    let h_annot_flags = hh.iter().position(|x| x == "annot_flags");

    let empty_mask: HashSet<usize> = HashSet::new();
    let mut hap_by_key: HashMap<(&str, &str), HapInfo<'_>> = HashMap::with_capacity(hrows.len());
    for row in &hrows {
        let loc = cell(row, h_loc);
        let id = cell(row, h_id);
        if loc.is_empty() || id.is_empty() {
            continue;
        }
        let asv = cell(row, h_asv);
        let pc = cell(row, h_pc);
        let (masked_asv, masked_pseudocigar, masked_id) = if needs_mask {
            let status = opt_cell(row, h_aln_status);
            let uncov = opt_cell(row, h_uncovered);
            let aref = opt_cell(row, h_aligned_ref);
            let ahap = opt_cell(row, h_aligned_hap);
            let mset = mask_sets.get(loc).unwrap_or(&empty_mask);
            let is_junction = status == "junction" || (!uncov.is_empty() && uncov != ".");
            let (ma, mp) = if is_junction && !aref.is_empty() && !ahap.is_empty() {
                let mref = mask_refseq(aref, mset);
                let mhap = mask_hapseq(aref, ahap, mset);
                let mpc = rich_pseudocigar(&mref, ahap)?;
                (mhap, mpc)
            } else if !is_junction && !aref.is_empty() && !ahap.is_empty() {
                // Re-align the clipped body with `v1::align_asv` (Biostrings DP, non-left-normalized)
                // so unmasked indel gap placement & `pseudocigar_masked` match MAD4HatTeR v1 100%.
                let (v1_ref, v1_hap) = if let Some(refseq) = ref_by_locus.get(loc) {
                    let cl = opt_cell(row, h_clip_left).len();
                    let cr = opt_cell(row, h_clip_right).len();
                    let body = if cl + cr <= asv.len() {
                        &asv[cl..asv.len() - cr]
                    } else {
                        asv
                    };
                    if !body.is_empty() && body.bytes().all(|b| b"ACGTacgt".contains(&b)) {
                        let upper = body.to_ascii_uppercase();
                        let aln = align_asv(refseq.as_bytes(), upper.as_bytes(), 0)?;
                        (aln.aligned_ref, aln.aligned_hap)
                    } else {
                        (aref.to_string(), ahap.to_string())
                    }
                } else {
                    (aref.to_string(), ahap.to_string())
                };
                let mref = mask_refseq(&v1_ref, mset);
                let mhap = mask_hapseq(&v1_ref, &v1_hap, mset);
                let mpc = pseudocigar(&mref, &v1_hap)?;
                (mhap, mpc)
            } else {
                // Unaligned / no-reference rows cannot be masked; never emit unmasked DNA as `asv_masked`.
                ("NA".to_string(), "NA".to_string())
            };
            let mid = fnv1a64_hex(format!("{loc}\0{ma}\0{mp}").as_bytes());
            (ma, mp, mid)
        } else {
            (String::new(), String::new(), String::new())
        };
        hap_by_key.insert(
            (loc, id),
            HapInfo {
                asv,
                pseudocigar: pc,
                core_asv: cell(row, h_casv),
                core_pseudocigar: cell(row, h_cpc),
                masked_asv,
                masked_pseudocigar,
                masked_id,
                aln_score: parse_opt_f64(opt_cell(row, h_aln_score)),
                aln_identity: parse_opt_f64(opt_cell(row, h_aln_identity)),
                variants: opt_cell(row, h_variants),
                repeat_variants: opt_cell(row, h_repeat_variants),
                core_variants: opt_cell(row, h_core_variants),
                annot_flags: opt_cell(row, h_annot_flags),
            },
        );
    }

    let (ah, arows) = read_tsv_str(alleles_tsv);
    let a_sample = column_named(&ah, "sample", "alleles.tsv")?;
    let a_locus = column_named(&ah, "locus", "alleles.tsv")?;
    let a_reads = column_named(&ah, "reads", "alleles.tsv")?;
    let a_flags = column_named(&ah, "flags", "alleles.tsv")?;
    let a_pool = column_named(&ah, "pool", "alleles.tsv")?;
    let a_hap_id = column_named(&ah, "hap_id", "alleles.tsv")?;
    let a_core_id = column_named(&ah, "core_id", "alleles.tsv")?;
    let a_status = column_named(&ah, "aln_status", "alleles.tsv")?;
    let a_log10_tail = ah.iter().position(|x| x == "log10_tail");
    let a_log10_odds = ah.iter().position(|x| x == "log10_odds");
    let a_chimera_score = ah.iter().position(|x| x == "chimera_score");
    let a_stutter_rate = ah.iter().position(|x| x == "stutter_rate");
    let a_damage_delta = ah.iter().position(|x| x == "damage_delta");
    let a_single_read_ratio = ah.iter().position(|x| x == "single_read_ratio");
    let a_crosstalk_p = ah.iter().position(|x| x == "crosstalk_p");
    let a_plate_match_frac = ah.iter().position(|x| x == "plate_match_frac");

    let drop_set = policy.effective_drop_flags();
    let mut report = ExportReport { input_rows: arows.len(), ..Default::default() };
    let mut surviving: Vec<SurvivingRow<'_>> = Vec::with_capacity(arows.len());

    // Step 1 & 2: Structural filter + pre-collapse flag & quantitative metric filters.
    for row in &arows {
        let status = cell(row, a_status);
        if !policy.allows_aln_status(status) {
            report.dropped_aln_status += 1;
            continue;
        }
        let flags_raw = cell(row, a_flags);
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
            continue;
        }

        let locus = cell(row, a_locus);
        let hap_id = cell(row, a_hap_id);
        let hi = hap_by_key.get(&(locus, hap_id));
        let log10_tail = parse_opt_f64(opt_cell(row, a_log10_tail));
        let log10_odds = parse_opt_f64(opt_cell(row, a_log10_odds));
        let chimera_score = parse_opt_f64(opt_cell(row, a_chimera_score));
        let stutter_rate = parse_opt_f64(opt_cell(row, a_stutter_rate));
        let damage_delta = parse_opt_f64(opt_cell(row, a_damage_delta));
        let single_read_ratio = parse_opt_f64(opt_cell(row, a_single_read_ratio));
        let crosstalk_p = parse_opt_f64(opt_cell(row, a_crosstalk_p));
        let plate_match_frac = parse_opt_f64(opt_cell(row, a_plate_match_frac));

        let mut metric_drop: Option<&'static str> = None;
        if let Some(min_id) = policy.min_aln_identity {
            if hi.and_then(|h| h.aln_identity).is_some_and(|v| v < min_id) {
                metric_drop = Some("aln_identity");
            }
        }
        if metric_drop.is_none() {
            if let Some(min_sc) = policy.min_aln_score {
                if hi.and_then(|h| h.aln_score).is_some_and(|v| v < min_sc) {
                    metric_drop = Some("aln_score");
                }
            }
        }
        if metric_drop.is_none() {
            if let Some(max_tail) = policy.max_log10_tail {
                if log10_tail.is_some_and(|v| v > max_tail) {
                    metric_drop = Some("log10_tail");
                }
            }
        }
        if metric_drop.is_none() {
            if let Some(max_ch) = policy.max_chimera_score {
                if chimera_score.is_some_and(|v| v > max_ch) {
                    metric_drop = Some("chimera_score");
                }
            }
        }
        if metric_drop.is_none() {
            if let Some(max_xp) = policy.max_crosstalk_p {
                if crosstalk_p.is_some_and(|v| v > max_xp) {
                    metric_drop = Some("crosstalk_p");
                }
            }
        }
        if metric_drop.is_none() {
            if let Some(max_pm) = policy.max_plate_match_frac {
                if plate_match_frac.is_some_and(|v| v >= max_pm) {
                    metric_drop = Some("plate_match_frac");
                }
            }
        }
        if metric_drop.is_none() {
            if let Some(max_dd) = policy.max_damage_delta {
                if damage_delta.is_some_and(|v| v > 0.0 && v >= max_dd) {
                    metric_drop = Some("damage_delta");
                }
            }
        }
        if metric_drop.is_none() {
            if let Some(max_sr) = policy.max_single_read_ratio {
                if single_read_ratio.is_some_and(|v| v > max_sr) {
                    metric_drop = Some("single_read_ratio");
                }
            }
        }
        if metric_drop.is_none() {
            if let Some(max_st) = policy.max_stutter_rate {
                if stutter_rate.is_some_and(|v| v > max_st) {
                    metric_drop = Some("stutter_rate");
                }
            }
        }
        if let Some(m) = metric_drop {
            *report.dropped_by_metric.entry(m.to_string()).or_default() += 1;
            continue;
        }

        let reads: i64 = cell(row, a_reads).parse().unwrap_or(0);
        surviving.push(SurvivingRow {
            sample: cell(row, a_sample),
            locus,
            pool: cell(row, a_pool),
            hap_id,
            core_id: cell(row, a_core_id),
            aln_status: status,
            reads,
            flags_raw,
            log10_tail,
            log10_odds,
            chimera_score,
            stutter_rate,
            damage_delta,
            single_read_ratio,
            crosstalk_p,
            plate_match_frac,
        });
    }
    report.surviving_pre_collapse_rows = surviving.len();

    // Step 3: Collapse by `(sample, locus, key_id)`.
    let mut groups: BTreeMap<(&str, &str, &str), CollapsedGroup<'_>> = BTreeMap::new();
    for r in &surviving {
        let key_id = resolve_key(policy.collapse, r, &hap_by_key);
        let entry = groups.entry((r.sample, r.locus, key_id)).or_insert_with(|| CollapsedGroup {
            sample: r.sample,
            locus: r.locus,
            pool: r.pool,
            key_id,
            core_id: r.core_id,
            rep_hap_id: r.hap_id,
            rep_reads: r.reads,
            aln_status: r.aln_status,
            reads: 0,
            share: 0.0,
            n_exact: 0,
            has_non_stutter: false,
            flags: BTreeSet::new(),
            log10_tail: None,
            log10_odds: None,
            chimera_score: None,
            stutter_rate: None,
            damage_delta: None,
            single_read_ratio: None,
            crosstalk_p: None,
            plate_match_frac: None,
        });
        entry.reads += r.reads;
        entry.n_exact += 1;
        if r.reads > entry.rep_reads || (r.reads == entry.rep_reads && r.hap_id < entry.rep_hap_id) {
            entry.rep_hap_id = r.hap_id;
            entry.rep_reads = r.reads;
            entry.aln_status = r.aln_status;
            entry.core_id = r.core_id;
            entry.pool = r.pool;
        }
        merge_min(&mut entry.log10_tail, r.log10_tail);
        merge_max(&mut entry.log10_odds, r.log10_odds);
        merge_max(&mut entry.chimera_score, r.chimera_score);
        merge_max(&mut entry.stutter_rate, r.stutter_rate);
        merge_max(&mut entry.damage_delta, r.damage_delta);
        merge_max(&mut entry.single_read_ratio, r.single_read_ratio);
        merge_max(&mut entry.crosstalk_p, r.crosstalk_p);
        merge_max(&mut entry.plate_match_frac, r.plate_match_frac);
        let row_tokens = parse_flag_tokens(r.flags_raw);
        if !row_tokens.contains(&"stutter") {
            entry.has_non_stutter = true;
        }
        for tok in row_tokens {
            entry.flags.insert(tok);
        }
    }
    let mut collapsed: Vec<CollapsedGroup<'_>> = groups.into_values().collect();
    if policy.drop_uncollapsed_stutter && policy.collapse != CollapseMode::Exact && !drop_set.contains("stutter") {
        let mut kept = Vec::with_capacity(collapsed.len());
        for g in collapsed {
            if !g.has_non_stutter && g.flags.contains("stutter") {
                *report.dropped_by_flag.entry("stutter".to_string()).or_default() += g.n_exact;
                continue;
            }
            kept.push(g);
        }
        collapsed = kept;
    }
    report.collapsed_rows = collapsed.len();

    // Step 4: Compute post-collapse shares per `(sample, locus)`, then apply min_reads & min_share.
    let mut locus_totals: HashMap<(&str, &str), i64> = HashMap::new();
    for g in &collapsed {
        *locus_totals.entry((g.sample, g.locus)).or_default() += g.reads;
    }
    for g in &mut collapsed {
        let tot = locus_totals[&(g.sample, g.locus)];
        g.share = if tot > 0 { g.reads as f64 / tot as f64 } else { 0.0 };
    }

    if policy.min_reads > 0 || policy.min_share > 0.0 {
        let mut kept = Vec::with_capacity(collapsed.len());
        for g in collapsed {
            if policy.min_reads > 0 && g.reads < policy.min_reads {
                report.dropped_min_reads += 1;
                continue;
            }
            if policy.min_share > 0.0 && g.share < policy.min_share {
                report.dropped_min_share += 1;
                continue;
            }
            kept.push(g);
        }
        collapsed = kept;
    }

    // Recompute locus totals & shares after allele-level thresholds, then apply min_locus_reads last.
    locus_totals.clear();
    for g in &collapsed {
        *locus_totals.entry((g.sample, g.locus)).or_default() += g.reads;
    }
    if policy.min_locus_reads > 0 {
        let mut kept = Vec::with_capacity(collapsed.len());
        for g in collapsed {
            if locus_totals[&(g.sample, g.locus)] < policy.min_locus_reads {
                report.dropped_min_locus_reads += 1;
                continue;
            }
            kept.push(g);
        }
        collapsed = kept;
    }
    for g in &mut collapsed {
        let tot = locus_totals[&(g.sample, g.locus)];
        g.share = if tot > 0 { g.reads as f64 / tot as f64 } else { 0.0 };
    }

    // Deterministic output sort: (sample, locus, reads desc, key_id).
    collapsed.sort_by(|a, b| {
        a.sample
            .cmp(b.sample)
            .then_with(|| a.locus.cmp(b.locus))
            .then_with(|| b.reads.cmp(&a.reads))
            .then_with(|| a.key_id.cmp(b.key_id))
    });
    report.output_rows = collapsed.len();

    // Single column-driven rendering path for both collapsed (`primary_tsv`) and uncollapsed
    // (`uncollapsed_tsv`). When `policy.columns` is empty, use `default_allele_columns`.
    let primary_cols = if policy.columns.is_empty() {
        default_allele_columns(policy.collapse, true)
    } else {
        policy.columns.clone()
    };
    let uncollapsed_cols = if policy.columns.is_empty() {
        default_allele_columns(policy.collapse, false)
    } else {
        policy.columns.clone()
    };

    let kept_keys: BTreeSet<(&str, &str, &str)> =
        collapsed.iter().map(|g| (g.sample, g.locus, g.key_id)).collect();

    let mut primary_tsv = String::new();
    write_header_from_specs(&mut primary_tsv, &primary_cols);
    for g in &collapsed {
        let Some(hi) = hap_by_key.get(&(g.locus, g.rep_hap_id)) else { continue };
        let flags = g.flags.iter().copied().collect::<Vec<_>>().join(";");
        for (ci, col) in primary_cols.iter().enumerate() {
            if ci > 0 {
                primary_tsv.push('\t');
            }
            match col.source.as_str() {
                "sample" => primary_tsv.push_str(g.sample),
                "locus" => primary_tsv.push_str(g.locus),
                "pool" => primary_tsv.push_str(g.pool),
                "allele_id" => primary_tsv.push_str(g.key_id),
                "hap_id" => primary_tsv.push_str(g.rep_hap_id),
                "core_id" => primary_tsv.push_str(g.core_id),
                "asv" => primary_tsv.push_str(hi.asv),
                "pseudocigar" => primary_tsv.push_str(hi.pseudocigar),
                "core_asv" => primary_tsv.push_str(hi.core_asv),
                "core_pseudocigar" => primary_tsv.push_str(hi.core_pseudocigar),
                "asv_masked" => primary_tsv.push_str(&hi.masked_asv),
                "pseudocigar_masked" => primary_tsv.push_str(&hi.masked_pseudocigar),
                "reads" => write!(primary_tsv, "{}", g.reads)?,
                "share" => write!(primary_tsv, "{:.6}", g.share)?,
                "n_exact" => write!(primary_tsv, "{}", g.n_exact)?,
                "variants" => primary_tsv.push_str(hi.variants),
                "core_variants" => primary_tsv.push_str(hi.core_variants),
                "repeat_variants" => primary_tsv.push_str(hi.repeat_variants),
                "aln_status" => primary_tsv.push_str(g.aln_status),
                "aln_score" => primary_tsv.push_str(&fmt_opt_f64(hi.aln_score, 1)),
                "aln_identity" => primary_tsv.push_str(&fmt_opt_f64(hi.aln_identity, 4)),
                "log10_tail" => primary_tsv.push_str(&fmt_opt_f64(g.log10_tail, 2)),
                "log10_odds" => primary_tsv.push_str(&fmt_opt_f64(g.log10_odds, 2)),
                "chimera_score" => primary_tsv.push_str(&fmt_opt_f64(g.chimera_score, 4)),
                "stutter_rate" => primary_tsv.push_str(&fmt_opt_sci(g.stutter_rate)),
                "damage_delta" => primary_tsv.push_str(&fmt_opt_f64(g.damage_delta, 3)),
                "single_read_ratio" => primary_tsv.push_str(&fmt_opt_f64(g.single_read_ratio, 2)),
                "crosstalk_p" => primary_tsv.push_str(&fmt_opt_sci(g.crosstalk_p)),
                "plate_match_frac" => primary_tsv.push_str(&fmt_opt_f64(g.plate_match_frac, 3)),
                "flags" => primary_tsv.push_str(&flags),
                "annot_flags" => primary_tsv.push_str(hi.annot_flags),
                other => bail!("unknown allele export column '{other}'"),
            }
        }
        primary_tsv.push('\n');
    }

    let mut uncollapsed_tsv = String::new();
    write_header_from_specs(&mut uncollapsed_tsv, &uncollapsed_cols);
    for r in &surviving {
        let key_id = resolve_key(policy.collapse, r, &hap_by_key);
        if !kept_keys.contains(&(r.sample, r.locus, key_id)) {
            continue;
        }
        let Some(hi) = hap_by_key.get(&(r.locus, r.hap_id)) else { continue };
        let tot = locus_totals.get(&(r.sample, r.locus)).copied().unwrap_or(0);
        let share = if tot > 0 { r.reads as f64 / tot as f64 } else { 0.0 };
        for (ci, col) in uncollapsed_cols.iter().enumerate() {
            if ci > 0 {
                uncollapsed_tsv.push('\t');
            }
            match col.source.as_str() {
                "sample" => uncollapsed_tsv.push_str(r.sample),
                "locus" => uncollapsed_tsv.push_str(r.locus),
                "pool" => uncollapsed_tsv.push_str(r.pool),
                "allele_id" => uncollapsed_tsv.push_str(key_id),
                "hap_id" => uncollapsed_tsv.push_str(r.hap_id),
                "core_id" => uncollapsed_tsv.push_str(r.core_id),
                "asv" => uncollapsed_tsv.push_str(hi.asv),
                "pseudocigar" => uncollapsed_tsv.push_str(hi.pseudocigar),
                "core_asv" => uncollapsed_tsv.push_str(hi.core_asv),
                "core_pseudocigar" => uncollapsed_tsv.push_str(hi.core_pseudocigar),
                "asv_masked" => uncollapsed_tsv.push_str(&hi.masked_asv),
                "pseudocigar_masked" => uncollapsed_tsv.push_str(&hi.masked_pseudocigar),
                "reads" => write!(uncollapsed_tsv, "{}", r.reads)?,
                "share" => write!(uncollapsed_tsv, "{:.6}", share)?,
                "n_exact" => uncollapsed_tsv.push('1'),
                "variants" => uncollapsed_tsv.push_str(hi.variants),
                "core_variants" => uncollapsed_tsv.push_str(hi.core_variants),
                "repeat_variants" => uncollapsed_tsv.push_str(hi.repeat_variants),
                "aln_status" => uncollapsed_tsv.push_str(r.aln_status),
                "aln_score" => uncollapsed_tsv.push_str(&fmt_opt_f64(hi.aln_score, 1)),
                "aln_identity" => uncollapsed_tsv.push_str(&fmt_opt_f64(hi.aln_identity, 4)),
                "log10_tail" => uncollapsed_tsv.push_str(&fmt_opt_f64(r.log10_tail, 2)),
                "log10_odds" => uncollapsed_tsv.push_str(&fmt_opt_f64(r.log10_odds, 2)),
                "chimera_score" => uncollapsed_tsv.push_str(&fmt_opt_f64(r.chimera_score, 4)),
                "stutter_rate" => uncollapsed_tsv.push_str(&fmt_opt_sci(r.stutter_rate)),
                "damage_delta" => uncollapsed_tsv.push_str(&fmt_opt_f64(r.damage_delta, 3)),
                "single_read_ratio" => uncollapsed_tsv.push_str(&fmt_opt_f64(r.single_read_ratio, 2)),
                "crosstalk_p" => uncollapsed_tsv.push_str(&fmt_opt_sci(r.crosstalk_p)),
                "plate_match_frac" => uncollapsed_tsv.push_str(&fmt_opt_f64(r.plate_match_frac, 3)),
                "flags" => {
                    let row_flags = parse_flag_tokens(r.flags_raw).join(";");
                    uncollapsed_tsv.push_str(&row_flags);
                }
                "annot_flags" => uncollapsed_tsv.push_str(hi.annot_flags),
                other => bail!("unknown allele export column '{other}'"),
            }
        }
        uncollapsed_tsv.push('\n');
    }

    Ok(ProjectedAlleles { primary_tsv, uncollapsed_tsv, report })
}

pub const RESISTANCE_SUMMARY_HEADER: &str = "sample\tgene\tgene_id\taa_position\tref_aa\t\
    sensitive_aa\tgenotype\tstatus\taa_counts\ttotal_reads\tno_call_reads\tmutant_wsaf\t\
    n_targets\ttargets\tconcordant\tflags\n";

/// Rolls up `aa_calls.tsv` into a clean per-`(sample, gene, aa_position)` resistance summary,
/// filtering by `policy`, computing WSAF and `no_call_reads`, and flagging multi-amplicon
/// concordance when a marker is covered by multiple targets (e.g. `R1.2` + `R2.1`).
pub fn project_resistance_summary(
    aa_calls_tsv: &str,
    policy: &FilterPolicy,
) -> Result<(String, ExportReport)> {
    let (h, rows) = read_tsv_str(aa_calls_tsv);
    let mut report = ExportReport { input_rows: rows.len(), ..Default::default() };
    if h.is_empty() || rows.is_empty() {
        let mut empty = String::new();
        if policy.columns.is_empty() {
            empty.push_str(RESISTANCE_SUMMARY_HEADER);
        } else {
            write_header_from_specs(&mut empty, &policy.columns);
        }
        return Ok((empty, report));
    }

    let c_sample = column_named(&h, "sample", "aa_calls.tsv")?;
    let c_gene = column_named(&h, "gene", "aa_calls.tsv")?;
    let c_gid = column_named(&h, "gene_id", "aa_calls.tsv")?;
    let c_pos = column_named(&h, "aa_position", "aa_calls.tsv")?;
    let c_target = column_named(&h, "target", "aa_calls.tsv")?;
    let c_ref_aa = column_named(&h, "ref_aa", "aa_calls.tsv")?;
    let c_sens_aa = column_named(&h, "sensitive_aa", "aa_calls.tsv")?;
    let c_aa = column_named(&h, "aa", "aa_calls.tsv")?;
    let c_eff = column_named(&h, "effect", "aa_calls.tsv")?;
    let c_upstream_fs = h.iter().position(|x| x == "upstream_fs");
    let c_reads = column_named(&h, "reads", "aa_calls.tsv")?;
    let c_status = column_named(&h, "aln_status", "aa_calls.tsv")?;
    let c_flags = column_named(&h, "flags", "aa_calls.tsv")?;

    let drop_set = policy.effective_drop_flags();

    #[derive(Default)]
    struct MarkerAccum {
        gene_id: String,
        ref_aa: String,
        sensitive_aa: String,
        aa_reads: BTreeMap<String, i64>,
        aa_effects: BTreeSet<String>,
        no_call_reads: i64,
        all_targets: BTreeSet<String>,
        /// Per-target per-AA read sums so concordance is computed AFTER read/share thresholds.
        per_target_aa_reads: BTreeMap<String, BTreeMap<String, i64>>,
        flags: BTreeSet<String>,
    }

    let mut acc: BTreeMap<(String, String, i64), MarkerAccum> = BTreeMap::new();

    for row in &rows {
        let status = cell(row, c_status);
        if !policy.allows_aln_status(status) {
            report.dropped_aln_status += 1;
            continue;
        }
        let tokens = parse_flag_tokens(cell(row, c_flags));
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
            continue;
        }
        report.surviving_pre_collapse_rows += 1;

        let sample = cell(row, c_sample).to_string();
        let gene = cell(row, c_gene).to_string();
        let pos: i64 = cell(row, c_pos).parse().unwrap_or(0);
        let reads: i64 = cell(row, c_reads).parse().unwrap_or(0);
        let eff = cell(row, c_eff);
        let aa = cell(row, c_aa);
        let target = cell(row, c_target);
        let upstream_fs = c_upstream_fs.is_some_and(|ci| cell(row, ci) == "true");

        let entry = acc.entry((sample, gene, pos)).or_insert_with(|| MarkerAccum {
            gene_id: cell(row, c_gid).to_string(),
            ref_aa: cell(row, c_ref_aa).to_string(),
            sensitive_aa: cell(row, c_sens_aa).to_string(),
            ..Default::default()
        });
        entry.all_targets.insert(target.to_string());
        for tok in tokens {
            entry.flags.insert(tok.to_string());
        }
        if upstream_fs {
            entry.flags.insert("upstream_fs".to_string());
        }
        if eff == "no_call" || aa == "NA" {
            entry.no_call_reads += reads;
        } else {
            *entry.aa_reads.entry(aa.to_string()).or_default() += reads;
            entry.aa_effects.insert(eff.to_string());
            *entry
                .per_target_aa_reads
                .entry(target.to_string())
                .or_default()
                .entry(aa.to_string())
                .or_default() += reads;
        }
    }

    let mut out = String::new();
    if policy.columns.is_empty() {
        out.push_str(RESISTANCE_SUMMARY_HEADER);
    } else {
        write_header_from_specs(&mut out, &policy.columns);
    }
    for ((sample, gene, pos), mut m) in acc {
        // Apply post-collapse min_reads / min_share per amino acid call (both pooled and per-target).
        let raw_total: i64 = m.aa_reads.values().sum();
        if policy.min_reads > 0 || policy.min_share > 0.0 {
            m.aa_reads.retain(|_, &mut r| {
                let share = if raw_total > 0 { r as f64 / raw_total as f64 } else { 0.0 };
                let ok_r = policy.min_reads == 0 || r >= policy.min_reads;
                let ok_s = policy.min_share <= 0.0 || share >= policy.min_share;
                if !ok_r {
                    report.dropped_min_reads += 1;
                } else if !ok_s {
                    report.dropped_min_share += 1;
                }
                ok_r && ok_s
            });
            for t_map in m.per_target_aa_reads.values_mut() {
                let t_tot: i64 = t_map.values().sum();
                t_map.retain(|_, &mut r| {
                    let share = if t_tot > 0 { r as f64 / t_tot as f64 } else { 0.0 };
                    (policy.min_reads == 0 || r >= policy.min_reads)
                        && (policy.min_share <= 0.0 || share >= policy.min_share)
                });
            }
        }
        let mut total_reads: i64 = m.aa_reads.values().sum();
        // Keep below-min_locus_reads markers as explicit NO_CALL rows (consistent with all-AAs-filtered)
        // so downstream genotyped denominators stay accurate.
        if policy.min_locus_reads > 0 && total_reads < policy.min_locus_reads {
            report.dropped_min_locus_reads += 1;
            m.no_call_reads += total_reads;
            m.aa_reads.clear();
            m.per_target_aa_reads.clear();
            total_reads = 0;
        }

        // Order observed AAs by reads desc, then lexicographically.
        let mut ordered: Vec<(String, i64)> = m.aa_reads.into_iter().collect();
        ordered.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

        let sens = m.sensitive_aa.as_str();
        let sens_reads: i64 = ordered.iter().filter(|(a, _)| a == sens).map(|(_, r)| *r).sum();
        let mut_reads = total_reads - sens_reads;
        let mutant_wsaf = if total_reads > 0 { mut_reads as f64 / total_reads as f64 } else { 0.0 };

        let (genotype, status) = if ordered.is_empty() {
            ("NA".to_string(), "NO_CALL")
        } else if ordered.len() == 1 {
            let aa = &ordered[0].0;
            if aa == sens {
                let st = if m.aa_effects.contains("syn") && !m.aa_effects.contains("ref") {
                    "SYN"
                } else {
                    "WT"
                };
                (format!("{sens}{pos}"), st)
            } else if aa == "FS" {
                (format!("{sens}{pos}FS"), "FS")
            } else if aa == "-" || aa.len() > 1 {
                (format!("{sens}{pos}{aa}"), "INDEL")
            } else {
                (format!("{sens}{pos}{aa}"), "MUT")
            }
        } else {
            let joined = ordered.iter().map(|(a, _)| a.as_str()).collect::<Vec<_>>().join("/");
            (format!("{sens}{pos}{joined}"), "MIXED")
        };

        let aa_counts = if ordered.is_empty() {
            ".".to_string()
        } else {
            ordered.iter().map(|(a, r)| format!("{a}:{r}")).collect::<Vec<_>>().join(";")
        };

        // Multi-target concordance check strictly over targets with surviving post-threshold calls.
        let surviving_targets: Vec<(&String, BTreeSet<&String>)> = m
            .per_target_aa_reads
            .iter()
            .filter(|(_, map)| !map.is_empty())
            .map(|(t, map)| (t, map.keys().collect()))
            .collect();
        let concordant = if surviving_targets.len() <= 1 {
            true
        } else {
            let first = &surviving_targets[0].1;
            surviving_targets[1..].iter().all(|(_, s)| s == first)
        };
        let active_targets: Vec<&str> = if surviving_targets.is_empty() {
            m.all_targets.iter().map(String::as_str).collect()
        } else {
            surviving_targets.iter().map(|(t, _)| t.as_str()).collect()
        };

        let targets = active_targets.join(";");
        let flags = m.flags.iter().cloned().collect::<Vec<_>>().join(";");

        if policy.columns.is_empty() {
            writeln!(
                out,
                "{sample}\t{gene}\t{}\t{pos}\t{}\t{sens}\t{genotype}\t{status}\t{aa_counts}\t{total_reads}\t{}\t{mutant_wsaf:.4}\t{}\t{targets}\t{concordant}\t{flags}",
                m.gene_id, m.ref_aa, m.no_call_reads, active_targets.len()
            )?;
        } else {
            for (ci, col) in policy.columns.iter().enumerate() {
                if ci > 0 {
                    out.push('\t');
                }
                match col.source.as_str() {
                    "sample" => out.push_str(&sample),
                    "gene" => out.push_str(&gene),
                    "gene_id" => out.push_str(&m.gene_id),
                    "aa_position" => write!(out, "{pos}")?,
                    "ref_aa" => out.push_str(&m.ref_aa),
                    "sensitive_aa" => out.push_str(sens),
                    "genotype" => out.push_str(&genotype),
                    "status" => out.push_str(status),
                    "aa_counts" => out.push_str(&aa_counts),
                    "total_reads" => write!(out, "{total_reads}")?,
                    "no_call_reads" => write!(out, "{}", m.no_call_reads)?,
                    "mutant_wsaf" => write!(out, "{mutant_wsaf:.4}")?,
                    "n_targets" => write!(out, "{}", active_targets.len())?,
                    "targets" => out.push_str(&targets),
                    "concordant" => write!(out, "{concordant}")?,
                    "flags" => out.push_str(&flags),
                    other => bail!("unknown resistance export column '{other}'"),
                }
            }
            out.push('\n');
        }
        report.output_rows += 1;
    }
    report.collapsed_rows = report.output_rows;
    Ok((out, report))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::annotate::aa::annotate_aa_in_memory;
    use crate::annotate::rich::{annotate_rich_in_memory, RichOptions};
    use crate::call::CALLS_HEADER;
    use std::fs;
    use std::path::Path;

    fn call_row(sample: &str, locus: &str, asv: &str, reads: i64, flags: &str) -> String {
        format!("{sample}\t{locus}\t{asv}\t{reads}\t1.0000\t0.0\t50.0\tfalse\t10.0\t0.0\t0.0\t0.0\t0.0\t1.0\t0.0\t{flags}\n")
    }

    #[test]
    fn parses_parameterized_flag_tokens_cleanly() {
        assert_eq!(
            parse_flag_tokens("cross_talk(expected 0.42 pairs);matches_plate_sample(S9, 80% of loci);chimera"),
            vec!["cross_talk", "matches_plate_sample", "chimera"]
        );
        assert!(parse_flag_tokens("").is_empty());
        assert!(parse_flag_tokens(".").is_empty());
    }

    #[test]
    fn default_policy_drops_chimera_and_crosstalk_and_collapses_str_in_core_mode() {
        let refseq = "GCTACGCTAGAAAAAAATGCTAGATGATGATGATGATCCGTAATCGGCTAG";
        let ref_fasta = format!(">L1\n{refseq}\n");
        let amp = "target_name\tfwd_primer\trev_primer\tpool\nL1\tACGT\tTGCA\tD1.1\n";
        let str_ins = refseq.replacen("GATGATGATGATGAT", "GATGATGATGATGATGAT", 1);
        let snp = format!("{}T{}", &refseq[..3], &refseq[4..]);
        let calls = format!(
            "{CALLS_HEADER}{}{}{}{}",
            call_row("S1", "L1", refseq, 100, ""),
            call_row("S1", "L1", &str_ins, 20, "stutter"),
            call_row("S1", "L1", &snp, 15, "cross_talk(expected 0.12 pairs)"),
            call_row("S1", "L1", &snp, 5, "chimera")
        );
        let rich = annotate_rich_in_memory(&calls, &ref_fasta, amp, &RichOptions::default()).unwrap();

        // Core + default: drops cross_talk & chimera; collapses ref (100) + str_ins (20) -> 120 reads!
        let proj = project_alleles(
            &rich.alleles_tsv,
            &rich.haplotypes_tsv,
            &FilterPolicy::from_preset(PolicyPreset::Default, CollapseMode::Core),
        )
        .unwrap();
        assert_eq!(proj.report.dropped_by_flag.get("cross_talk"), Some(&1));
        assert_eq!(proj.report.dropped_by_flag.get("chimera"), Some(&1));
        assert_eq!(proj.report.output_rows, 1);
        assert!(proj.primary_tsv.starts_with("sample\tlocus\tcore_asv\tcore_pseudocigar\treads\tpool\n"));
        assert!(proj.uncollapsed_tsv.starts_with("sample\tlocus\tasv\tpseudocigar\tcore_asv\tcore_pseudocigar\treads\tpool\n"));
        let row = proj.primary_tsv.lines().nth(1).unwrap();
        assert!(row.contains(&format!("\t{refseq}\t.\t120\tD1.1")));

        // Exact + PolicyPreset::None preserves every read (100 + 20 + 15 + 5 = 140).
        let none_proj = project_alleles(
            &rich.alleles_tsv,
            &rich.haplotypes_tsv,
            &FilterPolicy::from_preset(PolicyPreset::None, CollapseMode::Exact),
        )
        .unwrap();
        assert!(none_proj.primary_tsv.starts_with("sample\tlocus\tasv\tpseudocigar\treads\tpool\n"));
        let total_reads: i64 = none_proj
            .primary_tsv
            .lines()
            .skip(1)
            .map(|l| l.split('\t').nth(4).unwrap().parse::<i64>().unwrap())
            .sum();
        assert_eq!(total_reads, 140);

        // Requesting masked columns outside CollapseMode::Masked must fail explicitly (no hidden masking).
        let mut bad_policy = FilterPolicy::from_preset(PolicyPreset::Default, CollapseMode::Core);
        bad_policy.columns = vec![ColumnSpec::plain("sample"), ColumnSpec::plain("asv_masked")];
        assert!(project_alleles(&rich.alleles_tsv, &rich.haplotypes_tsv, &bad_policy).is_err());
    }

    #[test]
    fn resistance_summary_computes_mixed_wsaf_and_multi_target_concordance() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("panel");
        let markers_tsv = fs::read_to_string(root.join("principal_resistance_marker_info_table.tsv")).unwrap();
        let r12_ref = fs::read_to_string(root.join("R1.2/R1.2_reference.fasta")).unwrap();
        let r21_ref = fs::read_to_string(root.join("R2.1/R2.1_reference.fasta")).unwrap();
        let r12_amp = fs::read_to_string(root.join("R1.2/R1.2_amplicon_info.tsv")).unwrap();
        let r21_amp = fs::read_to_string(root.join("R2.1/R2.1_amplicon_info.tsv")).unwrap();

        let ref_fasta = format!("{r12_ref}\n{r21_ref}");
        // Merge amplicon_info with pool column
        let mut amp_lines = vec!["chrom\tinsert_start\tinsert_end\ttarget_name\tfwd_primer\trev_primer\tpool".to_string()];
        for l in r12_amp.lines().skip(1).filter(|l| !l.is_empty()) {
            amp_lines.push(format!("{l}\tR1.2"));
        }
        for l in r21_amp.lines().skip(1).filter(|l| !l.is_empty()) {
            amp_lines.push(format!("{l}\tR2.1"));
        }
        let amp_tsv = amp_lines.join("\n") + "\n";

        let refs: HashMap<String, String> = crate::annotate::v1::read_fasta_str(&ref_fasta).into_iter().collect();
        // Both R1.2 and R2.1 cover crt 76! Give R1.2 mixed K(60)/T(40) and R2.1 WT-only K(50) -> concordant=false!
        let l1 = "Pf3D7_07_v3-0403499-0403683";
        let l2 = "Pf3D7_07_v3-0403507-0403717";
        let wt1 = &refs[l1];
        let mut1 = format!("{}TGTGTAATTGAAACA{}", &wt1[..111], &wt1[126..]);
        let wt2 = &refs[l2];

        let calls = format!(
            "{CALLS_HEADER}{}{}{}",
            call_row("S1", l1, wt1, 60, ""),
            call_row("S1", l1, &mut1, 40, ""),
            call_row("S1", l2, wt2, 50, "")
        );
        let rich = annotate_rich_in_memory(&calls, &ref_fasta, &amp_tsv, &RichOptions::default()).unwrap();
        let aa = annotate_aa_in_memory(
            &rich.haplotypes_tsv,
            &rich.alleles_tsv,
            &ref_fasta,
            &amp_tsv,
            Some(&markers_tsv),
            None,
        )
        .unwrap();
        let (summary_tsv, _rep) =
            project_resistance_summary(&aa.aa_calls_tsv, &FilterPolicy::default()).unwrap();
        let k76 = summary_tsv
            .lines()
            .find(|l| l.starts_with("S1\tcrt\t0709000\t76\t"))
            .expect("crt:76 row");
        // K=110 (60+50), T=40 -> total=150, mutant_wsaf = 40/150 = 0.2667, MIXED, n_targets=2, concordant=false
        assert!(k76.contains("\tK76K/T\tMIXED\tK:110;T:40\t150\t0\t0.2667\t2\t"), "got: {k76}");
        assert!(k76.contains("\tfalse\t"), "expected concordant=false: {k76}");
    }

    #[test]
    fn resistance_summary_propagates_upstream_fs_computes_post_threshold_concordance_and_emits_no_call() {
        // 1. upstream_fs=true must propagate into summary flags so truncated proteins aren't silent WT.
        // 2. A 2-read minor T on target T1 gets dropped under Strict (min_reads=10), so T1 & T2 become concordant=true!
        // 3. A marker below min_locus_reads (50 < 100) emits NO_CALL instead of disappearing.
        let aa_calls = "\
sample\tgene\tgene_id\taa_position\ttarget\thap_id\tref_codon\tcodon\tref_aa\tsensitive_aa\taa\teffect\tupstream_fs\treads\tshare\taln_status\tflags\r\n\
S1\tk13\t1343700\t580\tT1\th1\tTGT\tTGT\tC\tC\tC\tref\ttrue\t80\t0.97\tok\t\r\n\
S1\tk13\t1343700\t580\tT1\th2\tTGT\tTAT\tC\tC\tY\tnonsyn\tfalse\t2\t0.03\tok\t\r\n\
S1\tk13\t1343700\t580\tT2\th3\tTGT\tTGT\tC\tC\tC\tref\tfalse\t60\t1.00\tok\t\r\n\
S1\tcrt\t0709000\t76\tT3\th4\tAAA\tAAA\tK\tK\tK\tref\tfalse\t50\t1.00\tok\t\r\n";

        let strict = FilterPolicy::from_json_with_preset_defaults(r#"{"preset":"strict","collapse":"exact"}"#).unwrap();
        assert_eq!((strict.min_reads, strict.min_share, strict.min_locus_reads), (10, 0.01, 100));
        assert!(strict.drop_flags.contains("stutter"));

        let (tsv, _rep) = project_resistance_summary(aa_calls, &strict).unwrap();
        let k580 = tsv.lines().find(|l| l.starts_with("S1\tk13\t1343700\t580\t")).expect("k13:580");
        assert!(k580.contains("\tC580\tWT\tC:140\t140\t0\t0.0000\t2\tT1;T2\ttrue\tupstream_fs"), "got: {k580}");

        let crt76 = tsv.lines().find(|l| l.starts_with("S1\tcrt\t0709000\t76\t")).expect("crt:76 NO_CALL");
        assert!(crt76.contains("\tNA\tNO_CALL\t.\t0\t50\t"), "got: {crt76}");
    }

    #[test]
    fn quantitative_thresholds_and_custom_column_projection_work_on_alleles_and_resistance() {
        let refseq = "GCTACGCTAGAAAAAAATGCTAGATGATGATGATGATCCGTAATCGGCTAG";
        let ref_fasta = format!(">L1\n{refseq}\n");
        let amp = "target_name\tfwd_primer\trev_primer\tpool\nL1\tACGT\tTGCA\tD1.1\n";
        let snp1 = format!("{}T{}", &refseq[..3], &refseq[4..]);
        let snp2 = format!("{}G{}", &refseq[..5], &refseq[6..]);
        // Construct calls with distinct log10_tail, crosstalk_p, damage_delta values (no binary flags).
        let calls = format!(
            "{CALLS_HEADER}\
             S1\tL1\t{refseq}\t100\t0.70\t-40.0\t5.0\tfalse\t10.0\t0.0\t0.0\t0.0\t0.0\tNA\tNA\t\n\
             S1\tL1\t{snp1}\t20\t0.15\t-3.5\t1.0\tfalse\t2.0\t0.0\t0.0\t0.0\t0.0\tNA\tNA\t\n\
             S1\tL1\t{snp2}\t15\t0.15\t-25.0\t4.0\tfalse\t2.0\t0.0\t0.0\t0.0\t0.0\t0.05\tNA\t\n"
        );
        let rich = annotate_rich_in_memory(&calls, &ref_fasta, amp, &RichOptions::default()).unwrap();

        let policy = FilterPolicy::from_json_with_preset_defaults(
            r#"{
                "preset": "default",
                "collapse": "core",
                "drop_flags": [],
                "max_log10_tail": -10.0,
                "max_crosstalk_p": 0.01,
                "columns": [
                    {"source": "sample", "header": "sampleID"},
                    {"source": "locus"},
                    {"source": "allele_id", "header": "allele"},
                    {"source": "reads"},
                    {"source": "log10_tail"}
                ]
            }"#,
        )
        .unwrap();

        let proj = project_alleles(&rich.alleles_tsv, &rich.haplotypes_tsv, &policy).unwrap();
        assert_eq!(proj.report.dropped_by_metric.get("log10_tail").copied(), Some(1));
        assert_eq!(proj.report.dropped_by_metric.get("crosstalk_p").copied(), Some(1));
        assert_eq!(proj.report.output_rows, 1);
        let lines: Vec<&str> = proj.primary_tsv.lines().collect();
        assert_eq!(lines[0], "sampleID\tlocus\tallele\treads\tlog10_tail");
        assert!(lines[1].starts_with("S1\tL1\t"));
        assert!(lines[1].ends_with("\t100\t-40.00"));

        // Resistance summary custom column projection
        let aa_calls = "\
sample\tgene\tgene_id\taa_position\ttarget\thap_id\tref_codon\tcodon\tref_aa\tsensitive_aa\taa\teffect\tupstream_fs\treads\tshare\taln_status\tflags\n\
S1\tk13\t1343700\t580\tT1\th1\tTGT\tTAT\tC\tC\tY\tnonsyn\tfalse\t80\t1.0\tok\t\n";
        let res_policy = FilterPolicy::from_json_with_preset_defaults(
            r#"{"columns":[{"source":"sample","header":"id"},{"source":"gene"},{"source":"genotype"},{"source":"mutant_wsaf","header":"wsaf"}]}"#,
        )
        .unwrap();
        let (res_tsv, _) = project_resistance_summary(aa_calls, &res_policy).unwrap();
        let rlines: Vec<&str> = res_tsv.lines().collect();
        assert_eq!(rlines[0], "id\tgene\tgenotype\twsaf");
        assert_eq!(rlines[1], "S1\tk13\tC580Y\t1.0000");
    }

    #[test]
    fn composable_masked_mode_applies_trf_and_homopolymer_masking_with_filters() {
        let refseq = "GCTACGCTAGAAAAAAATGCTAGATGATGATGATGATCCGTAATCGGCTAG";
        let ref_fasta = format!(">L1\n{refseq}\n");
        let amp = "target_name\tfwd_primer\trev_primer\tpool\nL1\tACGT\tTGCA\tD1.1\n";
        // Repeat SNP inside the 15-bp (GAT)5 TRF repeat + a chimera row
        let repeat_snp = refseq.replacen("GATGATGATGATGAT", "GATGATCCTGATGAT", 1);
        let calls = format!(
            "{CALLS_HEADER}{}{}{}",
            call_row("S1", "L1", refseq, 100, ""),
            call_row("S1", "L1", &repeat_snp, 40, ""),
            call_row("S1", "L1", &repeat_snp, 30, "chimera"),
        );
        let rich = annotate_rich_in_memory(&calls, &ref_fasta, amp, &RichOptions::default()).unwrap();

        let policy = FilterPolicy::from_json_with_preset_defaults(
            r#"{
                "preset": "default",
                "collapse": "masked",
                "mask_tandem_repeats": true,
                "homopolymer_threshold": 5,
                "columns": [
                    {"source": "sample", "header": "sample_name"},
                    {"source": "locus", "header": "target_name"},
                    {"source": "asv_masked"},
                    {"source": "pseudocigar_masked"},
                    {"source": "reads"},
                    {"source": "pool"}
                ]
            }"#,
        )
        .unwrap();

        let proj = project_alleles_with_mask(
            &rich.alleles_tsv,
            &rich.haplotypes_tsv,
            Some(&ref_fasta),
            None, // auto-computes TRF mask in pure Rust!
            &policy,
        )
        .unwrap();
        // Chimera dropped (30 reads); refseq (100) + repeat_snp (40) collapse under TRF+HP masking to 140 reads!
        assert_eq!(proj.report.dropped_by_flag.get("chimera").copied(), Some(1));
        assert_eq!(proj.report.output_rows, 1);
        let lines: Vec<&str> = proj.primary_tsv.lines().collect();
        assert_eq!(lines[0], "sample_name\ttarget_name\tasv_masked\tpseudocigar_masked\treads\tpool");
        assert!(lines[1].contains("nnnnnnn"), "expected literal n-masking: {}", lines[1]);
        assert!(lines[1].contains("\t140\tD1.1"), "expected collapsed 140 reads: {}", lines[1]);
    }

    #[test]
    fn homopolymer_threshold_null_in_json_disables_hp_masking() {
        let p = FilterPolicy::from_json_with_preset_defaults(
            r#"{"collapse":"masked","mask_tandem_repeats":false,"homopolymer_threshold":null}"#,
        )
        .unwrap();
        assert_eq!(p.homopolymer_threshold, None);
        assert!(!p.mask_tandem_repeats);

        let refseq = "GCTACGCTAGAAAAAAATGCTAGCCGTAATCGGCTAG";
        let ref_fasta = format!(">L1\n{refseq}\n");
        let amp = "target_name\tfwd_primer\trev_primer\tpool\nL1\tACGT\tTGCA\tD1.1\n";
        let calls = format!("{CALLS_HEADER}{}", call_row("S1", "L1", refseq, 50, ""));
        let rich = annotate_rich_in_memory(&calls, &ref_fasta, amp, &RichOptions::default()).unwrap();
        let proj = project_alleles_with_mask(
            &rich.alleles_tsv,
            &rich.haplotypes_tsv,
            Some(&ref_fasta),
            None,
            &p,
        )
        .unwrap();
        let row = proj.primary_tsv.lines().nth(1).unwrap();
        assert!(!row.contains('n'), "HP masking should be disabled: {row}");
    }

    #[test]
    fn core_drops_orphan_stutter_while_merging_collapsible_stutter() {
        // L1 has a 4-bp AAAA (NOT a Core HP tract since Core requires >= 5) AND a (GAT)5 STR tract.
        let refseq = "GCTACAAAATGCTAGATGATGATGATGATCCGTAATCGGCTAG";
        let ref_fasta = format!(">L1\n{refseq}\n");
        let amp = "target_name\tfwd_primer\trev_primer\tpool\nL1\tACGT\tTGCA\tD1.1\n";
        let str_stutter = refseq.replacen("GATGATGATGATGAT", "GATGATGATGATGATGAT", 1);
        let hp4_stutter = refseq.replacen("AAAA", "AAAAA", 1); // 4->5 HP: Pass 2 flags stutter, Core doesn't revert!
        let calls = format!(
            "{CALLS_HEADER}{}{}{}",
            call_row("S1", "L1", refseq, 100, ""),
            call_row("S1", "L1", &str_stutter, 20, "stutter"),
            call_row("S1", "L1", &hp4_stutter, 10, "stutter"),
        );
        let rich = annotate_rich_in_memory(&calls, &ref_fasta, amp, &RichOptions::default()).unwrap();

        let proj = project_alleles(
            &rich.alleles_tsv,
            &rich.haplotypes_tsv,
            &FilterPolicy::from_preset(PolicyPreset::Default, CollapseMode::Core),
        )
        .unwrap();
        // str_stutter (20) collapses into refseq (100) -> 120; orphan hp4_stutter (10) is dropped!
        assert_eq!(proj.report.output_rows, 1);
        assert_eq!(proj.report.dropped_by_flag.get("stutter").copied(), Some(1));
        assert!(proj.primary_tsv.lines().nth(1).unwrap().contains("\t120\tD1.1"));

        // Explicit PolicyPreset::None keeps the orphan stutter row too.
        let all = project_alleles(
            &rich.alleles_tsv,
            &rich.haplotypes_tsv,
            &FilterPolicy::from_preset(PolicyPreset::None, CollapseMode::Core),
        )
        .unwrap();
        assert_eq!(all.report.output_rows, 2);
    }

    #[test]
    fn partial_trf_mask_auto_computes_missing_custom_loci() {
        let l1 = "GCTACGCTAGATGATGATGATGATCCGTAATCGGCTAG";
        let l2 = "CGTATCGTAGATATATATATATATACGTAATCGGCTAG";
        let ref_fasta = format!(">L1\n{l1}\n>L2\n{l2}\n");
        let amp = "target_name\tfwd_primer\trev_primer\tpool\nL1\tACGT\tTGCA\tD1.1\nL2\tACGT\tTGCA\tCustom\n";
        // Supply TRF mask ONLY for L1; L2 must be auto-computed per locus!
        let partial_trf = ">L1\nGCTACGCTAGNNNNNNNNNNNNNNNCCGTAATCGGCTAG\n";
        let calls = format!(
            "{CALLS_HEADER}{}{}",
            call_row("S1", "L1", l1, 50, ""),
            call_row("S1", "L2", l2, 50, ""),
        );
        let rich = annotate_rich_in_memory(&calls, &ref_fasta, amp, &RichOptions::default()).unwrap();
        let policy = FilterPolicy::from_json_with_preset_defaults(
            r#"{"collapse":"masked","mask_tandem_repeats":true,"homopolymer_threshold":null}"#,
        )
        .unwrap();
        let proj = project_alleles_with_mask(
            &rich.alleles_tsv,
            &rich.haplotypes_tsv,
            Some(&ref_fasta),
            Some(partial_trf),
            &policy,
        )
        .unwrap();
        let l2_row = proj.primary_tsv.lines().find(|l| l.starts_with("S1\tL2\t")).expect("L2 row");
        assert!(l2_row.contains("nnnnnnnn"), "expected auto-computed TRF mask on custom L2: {l2_row}");
    }

    #[test]
    fn masked_mode_matches_v1_annotate_cell_for_cell_on_real_panel_loci() {
        use crate::annotate::v1::{annotate_in_memory, InMemoryOptions};

        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("panel");
        let d11_ref = fs::read_to_string(root.join("D1.1/D1.1_reference.fasta")).unwrap();
        let d11_amp_raw = fs::read_to_string(root.join("D1.1/D1.1_amplicon_info.tsv")).unwrap();
        let d11_trf = fs::read_to_string(root.join("D1.1/D1.1_trf.mask")).unwrap();
        let mut amp_lines = vec!["chrom\tinsert_start\tinsert_end\ttarget_name\tfwd_primer\trev_primer\tpool".to_string()];
        for l in d11_amp_raw.lines().skip(1).filter(|l| !l.is_empty()) {
            amp_lines.push(format!("{l}\tD1.1"));
        }
        let d11_amp = amp_lines.join("\n") + "\n";

        let refs: HashMap<String, String> = read_fasta_str(&d11_ref).into_iter().collect();
        let trf_ids: HashSet<String> = read_fasta_str(&d11_trf).into_iter().map(|(n, _)| n).collect();
        // Pick one real D1.1 locus WITH a TRF mask plus one repeat-free synthetic locus (empty mask) with indels!
        let loc_masked = trf_ids.iter().find(|k| refs.contains_key(*k)).unwrap().clone();
        let loc_unmasked = "SYNTH_UNMASKED".to_string();
        let u_wt = "GCTACGCTAGACGTACGTAAAGCTACGCTAGACGTACGTAGCTACGCTAGACGTACGTAGCTACGCTAGACGTACGTAG";
        let ref_fasta = format!("{d11_ref}\n>{loc_unmasked}\n{u_wt}\n");
        let amp_tsv = format!("{d11_amp}chr1\t1\t{}\t{loc_unmasked}\tACGT\tTGCA\tD1.1\n", u_wt.len());

        // Real demultiplexed ASVs include the 2-bp panel overhang (1 bp each end) vs trimmed D1.1 FASTA.
        let m_wt = format!("A{}T", &refs[&loc_masked]);
        let m_del = format!("{}{}", &m_wt[..31], &m_wt[33..]); // 2-bp deletion inside TRF repeat
        // Deletion inside short 3-bp run (AAA -> AA) where left-norm vs Biostrings right-bias differ!
        let pos = u_wt.find("AAA").unwrap();
        let u_del = format!("{}{}", &u_wt[..pos], &u_wt[pos + 1..]);

        let calls = format!(
            "{CALLS_HEADER}{}{}{}{}",
            call_row("S1", &loc_masked, &m_wt, 80, ""),
            call_row("S1", &loc_masked, &m_del, 30, ""),
            call_row("S1", &loc_unmasked, u_wt, 60, ""),
            call_row("S1", &loc_unmasked, &u_del, 25, ""),
        );
        let clusters = format!(
            "sampleID\tlocus\tasv\treads\tallele\n\
             S1\t{loc_masked}\t{m_wt}\t80\t1\n\
             S1\t{loc_masked}\t{m_del}\t30\t2\n\
             S1\t{loc_unmasked}\t{u_wt}\t60\t1\n\
             S1\t{loc_unmasked}\t{u_del}\t25\t2\n"
        );

        let v1_out = annotate_in_memory(
            &clusters,
            &ref_fasta,
            &amp_tsv,
            Some(&d11_trf),
            &InMemoryOptions::default(),
        )
        .unwrap();

        let rich = annotate_rich_in_memory(&calls, &ref_fasta, &amp_tsv, &RichOptions::default()).unwrap();
        let policy = FilterPolicy::from_json_with_preset_defaults(
            r#"{"preset":"default","collapse":"masked","drop_flags":[],"drop_uncollapsed_stutter":false}"#,
        )
        .unwrap();
        let proj = project_alleles_with_mask(
            &rich.alleles_tsv,
            &rich.haplotypes_tsv,
            Some(&ref_fasta),
            Some(&d11_trf),
            &policy,
        )
        .unwrap();

        let parse_rows = |tsv: &str| -> BTreeSet<String> {
            tsv.lines().skip(1).filter(|l| !l.is_empty()).map(str::to_string).collect()
        };
        assert_eq!(
            proj.primary_tsv.lines().next(),
            v1_out.allele_data_collapsed.lines().next(),
            "collapsed header mismatch"
        );
        assert_eq!(
            parse_rows(&proj.primary_tsv),
            parse_rows(&v1_out.allele_data_collapsed),
            "Masked collapsed rows must match v1 cell-for-cell"
        );
    }
}
