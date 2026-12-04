//! Lossless canonical `twain` annotation (`haplotypes.tsv` + `alleles.tsv`).
//!
//! Replaces static TRF + homopolymer N-masking as the core representation with:
//! 1. Post-contam `calls.tsv` input (preserving Pass-2 scores, contamination p-values, and flags).
//! 2. Junction-safe and overhang-aware alignment against the panel reference (never dropping
//!    low-score or divergent rows — recording `aln_status` and `aln_identity` instead).
//! 3. Exact-period reference repeat tracts (`p ∈ 1..=6`), left-normalized typed variants
//!    (`SNP`, `INDEL`, `HP`, `STR`, `COMPLEX`), and deterministic `core_asv` / `core_id`
//!    (reverting only pure `HP` and `STR` indels to reference length and re-annotating to confirm
//!    idempotence).

use crate::annotate::v1::{
    align_asv, column_named, overhangs, pseudocigar, read_fasta, read_fasta_str, read_tsv_str,
};
use crate::provenance::fnv1a64_hex;
use crate::pwalign;
use anyhow::{bail, Context, Result};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

const JUNCTION: &str = "NNNNNNNNNN";

pub const HAPLOTYPES_HEADER: &str = "hap_id\tlocus\tasv\taln_status\taln_score\taln_identity\t\
    clip_left\tclip_right\tuncovered\taligned_ref\taligned_hap\tpseudocigar\tvariants\t\
    repeat_variants\tcore_id\tcore_asv\tcore_pseudocigar\tcore_variants\tn_snp\tn_indel_core\t\
    n_hp_indel\tn_str_indel\tn_complex\tannot_flags\n";

/// Parameters controlling rich annotation and repeat tract detection.
#[derive(Debug, Clone)]
pub struct RichOptions {
    /// Score threshold separating `aln_status = "ok"` from `"low_score"`. Rows are never dropped.
    pub alignment_threshold: f64,
    /// Minimum homopolymer run length (`p = 1`) in reference to define an HP tract.
    pub hp_min_run: usize,
    /// Minimum repeat copy count for dinucleotide (`p = 2`) STR tracts.
    pub str_min_copies_p2: usize,
    /// Minimum repeat copy count for `p ∈ 3..=str_max_period` STR tracts.
    pub str_min_copies: usize,
    /// Maximum repeat period (inclusive) classified as STR.
    pub str_max_period: usize,
}

impl Default for RichOptions {
    fn default() -> Self {
        Self {
            alignment_threshold: 60.0,
            hp_min_run: 5,
            str_min_copies_p2: 4,
            str_min_copies: 3,
            str_max_period: 6,
        }
    }
}

/// CLI options for `twain annotate-rich`.
pub struct CliRichOptions {
    pub calls: PathBuf,
    pub reference: PathBuf,
    pub amplicon_info: PathBuf,
    pub markers: Option<PathBuf>,
    pub cds: Option<PathBuf>,
    pub out_dir: PathBuf,
    pub emit_tracts: bool,
    pub rich: RichOptions,
}

/// Output of [`annotate_rich_in_memory`] (zero disk I/O; shared by CLI and WASM).
pub struct RichAnnotateOutput {
    pub haplotypes_tsv: String,
    pub alleles_tsv: String,
    pub tracts_tsv: String,
    pub summary: RichSummary,
}

#[derive(Debug, Clone, Default)]
pub struct RichSummary {
    pub total_allele_rows: usize,
    pub unique_haplotypes: usize,
    pub unique_core_haplotypes: usize,
    pub status_counts: BTreeMap<String, usize>,
    pub core_unstable_count: usize,
    pub repeat_complex_count: usize,
}

/// A maximal exact-period repeat run `[start, end)` (0-based, half-open) on a reference sequence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReferenceTract {
    pub start: usize,
    pub end: usize,
    pub period: usize,
    pub unit: String,
}

/// Variant category for one left-normalized edit relative to the reference record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VariantKind {
    Snp,
    Indel,
    Hp,
    Str,
    Complex,
}

impl VariantKind {
    pub fn as_str(self) -> &'static str {
        match self {
            VariantKind::Snp => "SNP",
            VariantKind::Indel => "INDEL",
            VariantKind::Hp => "HP",
            VariantKind::Str => "STR",
            VariantKind::Complex => "COMPLEX",
        }
    }

    pub fn is_repeat_indel(self) -> bool {
        matches!(self, VariantKind::Hp | VariantKind::Str)
    }
}

/// One typed, left-normalized variant relative to a reference record (0-based `ref_pos`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TypedVariant {
    /// 0-based start position on the reference record (`0..=ref_len`; `ref_len` only for trailing ins).
    pub ref_pos: usize,
    /// Deleted/substituted reference bases (empty for pure insertion).
    pub ref_bases: String,
    /// Inserted/substituted alternate bases (empty for pure deletion).
    pub alt_bases: String,
    pub kind: VariantKind,
    /// For `Hp`/`Str`: the reference tract `(start, unit)` and signed repeat-unit delta (`+n` or `-n`).
    pub tract: Option<(usize, String, isize)>,
}

impl TypedVariant {
    /// Compact invertible encoding (1-based `pos` on the reference record):
    /// - SNP: `125:A>G:SNP`
    /// - Del: `40:del:ATG:INDEL` / `46:del:T:HP` / `121:del:GAT:STR`
    /// - Ins: `40:ins:ATG:INDEL` / `46:ins:T:HP` / `121:ins:GAT:STR` (inserted before 1-based `pos`)
    /// - Complex: `88:delins:AT>GCG:COMPLEX`
    pub fn format_token(&self) -> String {
        let pos1 = self.ref_pos + 1;
        let k = self.kind.as_str();
        match (self.ref_bases.is_empty(), self.alt_bases.is_empty()) {
            (false, false) if self.kind == VariantKind::Snp => {
                format!("{pos1}:{}>{}:{k}", self.ref_bases, self.alt_bases)
            }
            (false, true) => format!("{pos1}:del:{}:{k}", self.ref_bases),
            (true, false) => format!("{pos1}:ins:{}:{k}", self.alt_bases),
            _ => format!("{pos1}:delins:{}>{}:{k}", self.ref_bases, self.alt_bases),
        }
    }
}

/// Smallest period prefix `u` such that `seq` is an exact repetition `u^n`.
pub fn primitive_unit(seq: &[u8]) -> &[u8] {
    let n = seq.len();
    for p in 1..=n {
        if n % p == 0 && seq.iter().enumerate().all(|(i, &b)| b == seq[i % p]) {
            return &seq[..p];
        }
    }
    seq
}

/// Finds all maximal exact-period repeat runs (`p ∈ 1..=str_max_period`) in `seq` (uppercase ACGT).
pub fn find_reference_tracts(seq: &[u8], opts: &RichOptions) -> Vec<ReferenceTract> {
    let n = seq.len();
    let mut tracts = Vec::new();
    for p in 1..=opts.str_max_period {
        let min_len = match p {
            1 => opts.hp_min_run,
            2 => 2 * opts.str_min_copies_p2,
            _ => p * opts.str_min_copies,
        };
        if min_len < p || n < min_len {
            continue;
        }
        let mut i = 0;
        while i + min_len <= n {
            // Check maximal run with period `p` starting at `i`.
            let mut end = i + p;
            while end < n && seq[end] == seq[end - p] && b"ACGT".contains(&seq[end]) {
                end += 1;
            }
            if end - i >= min_len && seq[i..i + p].iter().all(|b| b"ACGT".contains(b)) {
                let unit = &seq[i..i + p];
                if primitive_unit(unit).len() == p {
                    // Ensure `i` is maximal on the left too (never emit a suffix of an already-emitted run).
                    let extends_left = i > 0 && seq[i - 1] == seq[i - 1 + p];
                    if !extends_left {
                        tracts.push(ReferenceTract {
                            start: i,
                            end,
                            period: p,
                            unit: String::from_utf8(unit.to_vec()).expect("ascii"),
                        });
                    }
                }
                i = (end - p + 1).max(i + 1);
            } else {
                i += 1;
            }
        }
    }
    tracts.sort_by_key(|t| (t.start, t.period, t.end));
    tracts
}

/// Formats all reference tracts across a panel as an inspectable TSV.
pub fn format_tracts_tsv(reference: &[(String, String)], opts: &RichOptions) -> String {
    let mut out = String::from("locus\tstart\tend\tlength\tperiod\tunit\tcopies\tseq\n");
    for (locus, seq) in reference {
        let bytes = seq.as_bytes();
        for t in find_reference_tracts(bytes, opts) {
            let len = t.end - t.start;
            let copies = len as f64 / t.period as f64;
            let sub = &seq[t.start..t.end];
            let _ = writeln!(
                out,
                "{locus}\t{}\t{}\t{len}\t{}\t{}\t{copies:.2}\t{sub}",
                t.start + 1,
                t.end,
                t.period,
                t.unit
            );
        }
    }
    out
}

/// Left-normalizes every pure insertion or deletion gap in `cols` by rolling it left through match
/// columns only (never crossing mismatches, other gaps, or `'N'` junction columns).
fn left_normalize_columns(cols: &mut [(u8, u8)]) {
    loop {
        let mut moved = false;
        let mut i = 0;
        while i < cols.len() {
            let (r, q) = cols[i];
            if r != b'-' && q == b'-' {
                // Pure deletion run `[a, b)`
                let mut a = i;
                let mut b = i + 1;
                while b < cols.len() && cols[b].0 != b'-' && cols[b].1 == b'-' {
                    b += 1;
                }
                while a > 0 {
                    let prev = cols[a - 1];
                    if prev.0 == prev.1
                        && prev.0 != b'-'
                        && prev.0 != b'N'
                        && prev.0 == cols[b - 1].0
                    {
                        let m = prev.0;
                        // Rotate: [(m,m), (r0,-), ..., (r_{k-2},-), (m,-)] -> [(m,-), (r0,-), ..., (r_{k-2},-), (m,m)]
                        cols[a - 1] = (m, b'-');
                        cols[b - 1] = (m, m);
                        a -= 1;
                        b -= 1;
                        moved = true;
                    } else {
                        break;
                    }
                }
                i = b;
            } else if r == b'-' && q != b'-' {
                // Pure insertion run `[a, b)`
                let mut a = i;
                let mut b = i + 1;
                while b < cols.len() && cols[b].0 == b'-' && cols[b].1 != b'-' {
                    b += 1;
                }
                while a > 0 {
                    let prev = cols[a - 1];
                    if prev.0 == prev.1
                        && prev.0 != b'-'
                        && prev.0 != b'N'
                        && prev.0 == cols[b - 1].1
                    {
                        let m = prev.0;
                        cols[a - 1] = (b'-', m);
                        cols[b - 1] = (m, m);
                        a -= 1;
                        b -= 1;
                        moved = true;
                    } else {
                        break;
                    }
                }
                i = b;
            } else {
                i += 1;
            }
        }
        if !moved {
            break;
        }
    }
}

/// True when `seq` is an exact periodic repeat of period `p`.
fn is_exact_period(seq: &[u8], p: usize) -> bool {
    p > 0 && seq.len() >= p && seq[p..].iter().enumerate().all(|(i, &b)| b == seq[i])
}

/// Checks whether a pure deletion `del_seq` at `[ref_pos, ref_pos + del_seq.len())` is a pure
/// repeat-unit contraction inside a qualifying reference tract.
fn classify_deletion(
    ref_pos: usize,
    del_seq: &[u8],
    tracts: &[ReferenceTract],
    opts: &RichOptions,
) -> (VariantKind, Option<(usize, String, isize)>) {
    let unit = primitive_unit(del_seq);
    let p = unit.len();
    if p == 0 || p > opts.str_max_period {
        return (VariantKind::Indel, None);
    }
    let del_end = ref_pos + del_seq.len();
    let copies = (del_seq.len() / p) as isize;
    for t in tracts {
        if t.period == p && t.start <= ref_pos && del_end <= t.end {
            let kind = if p == 1 { VariantKind::Hp } else { VariantKind::Str };
            return (kind, Some((t.start, t.unit.clone(), -copies)));
        }
    }
    (VariantKind::Indel, None)
}

/// Checks whether a pure insertion `ins_seq` before `ref_pos` is a pure phase-consistent repeat
/// expansion inside a qualifying reference tract.
fn classify_insertion(
    ref_seq: &[u8],
    ref_pos: usize,
    ins_seq: &[u8],
    tracts: &[ReferenceTract],
    opts: &RichOptions,
) -> (VariantKind, Option<(usize, String, isize)>) {
    let unit = primitive_unit(ins_seq);
    let p = unit.len();
    if p == 0 || p > opts.str_max_period {
        return (VariantKind::Indel, None);
    }
    let copies = (ins_seq.len() / p) as isize;
    for t in tracts {
        if t.period == p && t.start <= ref_pos && ref_pos <= t.end {
            let mut extended = Vec::with_capacity((t.end - t.start) + ins_seq.len());
            extended.extend_from_slice(&ref_seq[t.start..ref_pos]);
            extended.extend_from_slice(ins_seq);
            extended.extend_from_slice(&ref_seq[ref_pos..t.end]);
            if is_exact_period(&extended, p) {
                let kind = if p == 1 { VariantKind::Hp } else { VariantKind::Str };
                return (kind, Some((t.start, t.unit.clone(), copies)));
            }
        }
    }
    (VariantKind::Indel, None)
}

struct ExtractedAlignment {
    norm_ref: String,
    norm_hap: String,
    variants: Vec<TypedVariant>,
    repeat_variants: String,
    core_body: String,
    annot_flags: BTreeSet<&'static str>,
}

/// Left-normalizes `(aligned_ref, aligned_hap)`, extracts typed variants, builds `core_body`
/// (reverting only `HP` and `STR` indels to reference length), and detects `repeat_complex` /
/// `edge_indel` annotation flags.
fn extract_variants(
    ref_seq: &[u8],
    aligned_ref: &str,
    aligned_hap: &str,
    tracts: &[ReferenceTract],
    opts: &RichOptions,
) -> ExtractedAlignment {
    let mut cols: Vec<(u8, u8)> = aligned_ref
        .bytes()
        .zip(aligned_hap.bytes())
        .collect();
    left_normalize_columns(&mut cols);

    let norm_ref: String = cols.iter().map(|&(r, _)| r as char).collect();
    let norm_hap: String = cols.iter().map(|&(_, q)| q as char).collect();

    let mut variants: Vec<TypedVariant> = Vec::new();
    let mut core_body = String::with_capacity(cols.len());
    let mut annot_flags: BTreeSet<&'static str> = BTreeSet::new();

    // Track per-tract SNP counts and net repeat deltas.
    let mut snps_per_tract: HashMap<usize, usize> = HashMap::new();
    let mut repeat_deltas: BTreeMap<(usize, usize, String), isize> = BTreeMap::new();

    let mut idx = 0usize;
    let mut ref_pos = 0usize;

    while idx < cols.len() {
        let (r, q) = cols[idx];
        // Match column or junction uncovered column ('N' in hap): copy directly to core_body.
        if (r == q && r != b'-') || q == b'N' {
            if q != b'-' {
                core_body.push(q as char);
            }
            if r != b'-' {
                ref_pos += 1;
            }
            idx += 1;
            continue;
        }

        // Collect a contiguous non-match edit span `[span_start_col, idx)`.
        let span_start_ref = ref_pos;
        let span_start_col = idx;
        let mut has_del = false;
        let mut has_ins = false;
        let mut has_sub = false;
        let mut ref_bases = Vec::new();
        let mut alt_bases = Vec::new();

        while idx < cols.len() {
            let (cr, cq) = cols[idx];
            if (cr == cq && cr != b'-') || cq == b'N' {
                break;
            }
            match (cr, cq) {
                (b'-', q_b) => {
                    has_ins = true;
                    alt_bases.push(q_b);
                }
                (r_b, b'-') => {
                    has_del = true;
                    ref_bases.push(r_b);
                    ref_pos += 1;
                }
                (r_b, q_b) => {
                    has_sub = true;
                    ref_bases.push(r_b);
                    alt_bases.push(q_b);
                    ref_pos += 1;
                }
            }
            idx += 1;
        }

        if has_sub && !has_del && !has_ins {
            // Pure substitution run: emit one SNP per column so adjacent SNPs stay separate.
            for (k, (&rb, &ab)) in ref_bases.iter().zip(&alt_bases).enumerate() {
                let p = span_start_ref + k;
                core_body.push(ab as char);
                variants.push(TypedVariant {
                    ref_pos: p,
                    ref_bases: (rb as char).to_string(),
                    alt_bases: (ab as char).to_string(),
                    kind: VariantKind::Snp,
                    tract: None,
                });
                // Check Fable's `repeat_complex` heuristics:
                // 1) >=2 SNPs inside one tract
                // 2) SNP at a tract boundary extending the adjacent run
                for (ti, t) in tracts.iter().enumerate() {
                    if t.start <= p && p < t.end {
                        let cnt = snps_per_tract.entry(ti).or_default();
                        *cnt += 1;
                        if *cnt >= 2 {
                            annot_flags.insert("repeat_complex");
                        }
                    } else if (p + 1 == t.start && ab == ref_seq[t.start + t.period - 1])
                        || (p == t.end && ab == ref_seq[t.end - t.period])
                    {
                        annot_flags.insert("repeat_complex");
                    }
                }
            }
        } else if has_del && !has_ins && !has_sub {
            if span_start_ref == 0
                || ref_pos == ref_seq.len()
                || (span_start_col > 0 && cols[span_start_col - 1].1 == b'N')
                || (idx < cols.len() && cols[idx].1 == b'N')
            {
                annot_flags.insert("edge_indel");
            }
            let (kind, tract) = classify_deletion(span_start_ref, &ref_bases, tracts, opts);
            if let Some((t_start, ref unit, delta)) = tract {
                // Revert HP/STR deletion back to reference bases in core_body!
                for &rb in &ref_bases {
                    core_body.push(rb as char);
                }
                *repeat_deltas.entry((t_start, unit.len(), unit.clone())).or_default() += delta;
            }
            variants.push(TypedVariant {
                ref_pos: span_start_ref,
                ref_bases: String::from_utf8(ref_bases).expect("ascii"),
                alt_bases: String::new(),
                kind,
                tract,
            });
        } else if has_ins && !has_del && !has_sub {
            if span_start_ref == 0
                || span_start_ref == ref_seq.len()
                || (span_start_col > 0 && cols[span_start_col - 1].1 == b'N')
                || (idx < cols.len() && cols[idx].1 == b'N')
            {
                annot_flags.insert("edge_indel");
            }
            let (kind, tract) = classify_insertion(ref_seq, span_start_ref, &alt_bases, tracts, opts);
            if let Some((t_start, ref unit, delta)) = tract {
                // Revert HP/STR insertion by omitting it from core_body!
                *repeat_deltas.entry((t_start, unit.len(), unit.clone())).or_default() += delta;
            } else {
                for &ab in &alt_bases {
                    core_body.push(ab as char);
                }
            }
            variants.push(TypedVariant {
                ref_pos: span_start_ref,
                ref_bases: String::new(),
                alt_bases: String::from_utf8(alt_bases).expect("ascii"),
                kind,
                tract,
            });
        } else {
            // Mixed gap + substitution (or adjacent del + ins) with 0 intervening matches -> COMPLEX.
            if span_start_ref == 0
                || ref_pos == ref_seq.len()
                || (span_start_col > 0 && cols[span_start_col - 1].1 == b'N')
                || (idx < cols.len() && cols[idx].1 == b'N')
            {
                annot_flags.insert("edge_indel");
            }
            let span_end_ref = ref_pos;
            for t in tracts {
                if span_start_ref <= t.end && span_end_ref >= t.start {
                    annot_flags.insert("repeat_complex");
                }
            }
            for &ab in &alt_bases {
                core_body.push(ab as char);
            }
            let _ = span_start_col;
            variants.push(TypedVariant {
                ref_pos: span_start_ref,
                ref_bases: String::from_utf8(ref_bases).expect("ascii"),
                alt_bases: String::from_utf8(alt_bases).expect("ascii"),
                kind: VariantKind::Complex,
                tract: None,
            });
        }
    }

    let repeat_variants = repeat_deltas
        .into_iter()
        .filter(|&(_, delta)| delta != 0)
        .map(|((t_start, period, unit), delta)| {
            let tag = if period == 1 { "HP" } else { "STR" };
            let sign = if delta > 0 { "+" } else { "" };
            format!("{}:{unit}:{sign}{delta}:{tag}", t_start + 1)
        })
        .collect::<Vec<_>>()
        .join(";");

    ExtractedAlignment {
        norm_ref,
        norm_hap,
        variants,
        repeat_variants,
        core_body,
        annot_flags,
    }
}

/// Applies a list of [`TypedVariant`]s (0-based on `ref_seq`) to reconstruct the query sequence.
/// Used for exact round-trip verification in tests (`apply_variants(ref, variants) == asv_body`).
pub fn apply_variants(ref_seq: &str, variants: &[TypedVariant]) -> Result<String> {
    let rb = ref_seq.as_bytes();
    let mut out = Vec::with_capacity(rb.len() + 32);
    let mut cursor = 0usize;
    for v in variants {
        if v.ref_pos < cursor || v.ref_pos > rb.len() {
            bail!(
                "variant out of order or out of bounds: pos {} (cursor {}, ref_len {})",
                v.ref_pos,
                cursor,
                rb.len()
            );
        }
        out.extend_from_slice(&rb[cursor..v.ref_pos]);
        let end = v.ref_pos + v.ref_bases.len();
        if end > rb.len() || &rb[v.ref_pos..end] != v.ref_bases.as_bytes() {
            bail!(
                "reference mismatch at {}: expected '{}', found '{}'",
                v.ref_pos,
                v.ref_bases,
                std::str::from_utf8(&rb[v.ref_pos..end.min(rb.len())]).unwrap_or("?")
            );
        }
        out.extend_from_slice(v.alt_bases.as_bytes());
        cursor = end;
    }
    out.extend_from_slice(&rb[cursor..]);
    Ok(String::from_utf8(out).expect("ascii"))
}

/// Pseudo-CIGAR that matches [`v1::pseudocigar`] identically on standard alignments and skips
/// `'N'` uncovered columns in junction alignments (advancing the reference coordinate without
/// emitting fake `N` mismatches).
pub(super) fn rich_pseudocigar(aligned_ref: &str, aligned_hap: &str) -> Result<String> {
    if !aligned_hap.as_bytes().contains(&b'N') {
        return pseudocigar(aligned_ref, aligned_hap);
    }
    // Replace (r, 'N') with (r, r) temporarily so covered variants keep exact 1-based reference positions.
    let mut cleaned_hap = String::with_capacity(aligned_hap.len());
    for (r, q) in aligned_ref.bytes().zip(aligned_hap.bytes()) {
        if q == b'N' && r != b'-' {
            cleaned_hap.push(r as char);
        } else {
            cleaned_hap.push(q as char);
        }
    }
    pseudocigar(aligned_ref, &cleaned_hap)
}

/// Aligns a `10 N` junction ASV (`left + NNNNNNNNNN + right`) to the 5′ prefix and 3′ suffix of
/// `refseq` without turning the unsequenced middle into a fake deletion.
struct JunctionAlignment {
    aligned_ref: String,
    aligned_hap: String,
    score: f64,
    clip_left: String,
    clip_right: String,
    uncovered: String,
    /// Number of reference bases consumed by the left segment (exact split point when `uncovered == "."`).
    left_ref_end: usize,
}

fn align_junction_with_clip(
    refseq: &str,
    left_raw: &str,
    right_raw: &str,
    dl: usize,
    dr: usize,
) -> Result<Option<JunctionAlignment>> {
    if left_raw.len() <= dl || right_raw.len() <= dr {
        return Ok(None);
    }
    let clip_left = left_raw[..dl].to_string();
    let clip_right = right_raw[right_raw.len() - dr..].to_string();
    let left = &left_raw[dl..];
    let right = &right_raw[..right_raw.len() - dr];
    if !left.bytes().all(|b| b"ACGT".contains(&b)) || !right.bytes().all(|b| b"ACGT".contains(&b)) {
        return Ok(None);
    }

    let (l_ref, l_hap, l_score, l_consumed) = pwalign::align_prefix(refseq.as_bytes(), left.as_bytes())?;

    let rev_ref: Vec<u8> = refseq.bytes().rev().collect();
    let rev_right: Vec<u8> = right.bytes().rev().collect();
    let (rr_ref, rr_hap, r_score, r_consumed) = pwalign::align_prefix(&rev_ref, &rev_right)?;
    let r_ref: String = rr_ref.chars().rev().collect();
    let r_hap: String = rr_hap.chars().rev().collect();

    if l_consumed + r_consumed > refseq.len() {
        return Ok(None);
    }
    let mid_start = l_consumed;
    let mid_end = refseq.len() - r_consumed;
    let mid_ref = &refseq[mid_start..mid_end];
    let uncovered = if mid_ref.is_empty() {
        ".".to_string()
    } else {
        format!("{}-{}", mid_start + 1, mid_end)
    };
    let mut aligned_ref = String::with_capacity(l_ref.len() + mid_ref.len() + r_ref.len());
    aligned_ref.push_str(&l_ref);
    aligned_ref.push_str(mid_ref);
    aligned_ref.push_str(&r_ref);

    let mut aligned_hap = String::with_capacity(l_hap.len() + mid_ref.len() + r_hap.len());
    aligned_hap.push_str(&l_hap);
    for _ in 0..mid_ref.len() {
        aligned_hap.push('N');
    }
    aligned_hap.push_str(&r_hap);

    Ok(Some(JunctionAlignment {
        aligned_ref,
        aligned_hap,
        score: l_score + r_score,
        clip_left,
        clip_right,
        uncovered,
        left_ref_end: l_consumed,
    }))
}

fn align_junction(
    refseq: &str,
    left_raw: &str,
    right_raw: &str,
    d: usize,
) -> Result<Option<JunctionAlignment>> {
    let unclipped = align_junction_with_clip(refseq, left_raw, right_raw, 0, 0)?;
    if d == 0 {
        return Ok(unclipped);
    }
    let dl = d / 2;
    let dr = d - dl;
    let clipped = align_junction_with_clip(refseq, left_raw, right_raw, dl, dr)?;
    match (clipped, unclipped) {
        (Some(c), Some(u)) => Ok(Some(if u.score > c.score { u } else { c })),
        (Some(c), None) => Ok(Some(c)),
        (None, u) => Ok(u),
    }
}

fn format_variants(variants: &[TypedVariant]) -> String {
    if variants.is_empty() {
        ".".to_string()
    } else {
        variants.iter().map(TypedVariant::format_token).collect::<Vec<_>>().join(";")
    }
}

fn alignment_identity(aligned_ref: &str, aligned_hap: &str) -> f64 {
    let mut covered = 0usize;
    let mut matches = 0usize;
    for (r, q) in aligned_ref.bytes().zip(aligned_hap.bytes()) {
        if q == b'N' {
            continue;
        }
        covered += 1;
        if r == q && r != b'-' {
            matches += 1;
        }
    }
    if covered == 0 {
        0.0
    } else {
        matches as f64 / covered as f64
    }
}

fn make_hap_id(locus: &str, seq: &str) -> String {
    let mut buf = Vec::with_capacity(locus.len() + 1 + seq.len());
    buf.extend_from_slice(locus.as_bytes());
    buf.push(0);
    buf.extend_from_slice(seq.as_bytes());
    fnv1a64_hex(&buf)
}

struct HaplotypeRecord {
    hap_id: String,
    locus: String,
    asv: String,
    aln_status: &'static str,
    aln_score: String,
    aln_identity: String,
    clip_left: String,
    clip_right: String,
    uncovered: String,
    aligned_ref: String,
    aligned_hap: String,
    pseudocigar: String,
    variants: String,
    repeat_variants: String,
    core_id: String,
    core_asv: String,
    core_pseudocigar: String,
    core_variants: String,
    n_snp: usize,
    n_indel_core: usize,
    n_hp_indel: usize,
    n_str_indel: usize,
    n_complex: usize,
    annot_flags: String,
}

/// Aligns a non-junction ASV to `refseq` with overhang `d`. Unlike `v1::align_asv`, also considers
/// `clip = (0, 0)` when `d > 0` so both full-insert (`trimLeft = 0`) and pre-trimmed (`trimLeft = 1`)
/// ASVs align without spurious 2-bp edge deletions (scoring margin is >= 22 points).
fn align_rich_asv(refseq: &[u8], hap: &[u8], d: usize) -> Result<crate::annotate::v1::AsvAlignment> {
    let clipped = align_asv(refseq, hap, d)?;
    if d == 0 || clipped.clip == (0, 0) {
        return Ok(clipped);
    }
    let unclipped = align_asv(refseq, hap, 0)?;
    if unclipped.score > clipped.score {
        Ok(unclipped)
    } else {
        Ok(clipped)
    }
}

fn annotate_one_haplotype(
    locus: &str,
    asv: &str,
    refseq: Option<&str>,
    tracts: &[ReferenceTract],
    d: usize,
    opts: &RichOptions,
) -> Result<HaplotypeRecord> {
    // Normalize sequence case once so lowercase/uppercase inputs never split identical hap_id/core_id.
    let upper_asv = asv.to_ascii_uppercase();
    let hap_id = make_hap_id(locus, &upper_asv);
    let passthrough = |status: &'static str, flag: &str| HaplotypeRecord {
        hap_id: hap_id.clone(),
        locus: locus.to_string(),
        asv: upper_asv.clone(),
        aln_status: status,
        aln_score: "NA".to_string(),
        aln_identity: "NA".to_string(),
        clip_left: String::new(),
        clip_right: String::new(),
        uncovered: ".".to_string(),
        aligned_ref: String::new(),
        aligned_hap: String::new(),
        pseudocigar: "NA".to_string(),
        variants: "NA".to_string(),
        repeat_variants: ".".to_string(),
        core_id: hap_id.clone(),
        core_asv: upper_asv.clone(),
        core_pseudocigar: "NA".to_string(),
        core_variants: "NA".to_string(),
        n_snp: 0,
        n_indel_core: 0,
        n_hp_indel: 0,
        n_str_indel: 0,
        n_complex: 0,
        annot_flags: flag.to_string(),
    };

    let Some(refseq) = refseq else {
        return Ok(passthrough("no_reference", ""));
    };

    // Junction handling (`NNNNNNNNNN`): split & prefix/suffix align without creating a fake middle deletion.
    if let Some((left_raw, right_raw)) = upper_asv.split_once(JUNCTION) {
        if right_raw.contains('N') {
            return Ok(passthrough("junction_unaligned", "junction"));
        }
        let Some(jaln) = align_junction(refseq, left_raw, right_raw, d)? else {
            return Ok(passthrough("junction_unaligned", "junction"));
        };
        let identity = alignment_identity(&jaln.aligned_ref, &jaln.aligned_hap);
        let aln_status = if jaln.score > opts.alignment_threshold { "junction" } else { "low_score" };
        let mut ext = extract_variants(refseq.as_bytes(), &jaln.aligned_ref, &jaln.aligned_hap, tracts, opts);
        ext.annot_flags.insert("junction");
        let pc = rich_pseudocigar(&ext.norm_ref, &ext.norm_hap)?;
        let variants_str = format_variants(&ext.variants);
        let has_repeat = ext.variants.iter().any(|v| v.kind.is_repeat_indel());

        // Reconstruct full core_asv preserving the 10-N junction even when uncovered middle is empty.
        let core_asv = if has_repeat {
            let mut body = String::with_capacity(ext.core_body.len() + 10);
            if ext.core_body.contains('N') {
                let mut in_n = false;
                for ch in ext.core_body.chars() {
                    if ch == 'N' {
                        if !in_n {
                            body.push_str(JUNCTION);
                            in_n = true;
                        }
                    } else {
                        in_n = false;
                        body.push(ch);
                    }
                }
            } else {
                // Touching junction sides (0 uncovered bases): insert JUNCTION at `jaln.left_ref_end`.
                let split = jaln.left_ref_end.min(ext.core_body.len());
                body.push_str(&ext.core_body[..split]);
                body.push_str(JUNCTION);
                body.push_str(&ext.core_body[split..]);
            }
            format!("{}{body}{}", jaln.clip_left, jaln.clip_right)
        } else {
            upper_asv.clone()
        };
        let core_id = make_hap_id(locus, &core_asv);
        let (core_pseudocigar, core_variants) = if has_repeat {
            if let Some((cl, cr)) = core_asv.split_once(JUNCTION) {
                if let Some(re_j) = align_junction(refseq, cl, cr, d)? {
                    let re = extract_variants(refseq.as_bytes(), &re_j.aligned_ref, &re_j.aligned_hap, tracts, opts);
                    let residual: Vec<TypedVariant> =
                        ext.variants.iter().filter(|v| !v.kind.is_repeat_indel()).cloned().collect();
                    if re.variants.iter().any(|v| v.kind.is_repeat_indel()) || re.variants != residual {
                        ext.annot_flags.insert("core_unstable");
                    }
                    (rich_pseudocigar(&re.norm_ref, &re.norm_hap)?, format_variants(&re.variants))
                } else {
                    ext.annot_flags.insert("core_unstable");
                    let residual: Vec<TypedVariant> =
                        ext.variants.iter().filter(|v| !v.kind.is_repeat_indel()).cloned().collect();
                    (pc.clone(), format_variants(&residual))
                }
            } else {
                ext.annot_flags.insert("core_unstable");
                let residual: Vec<TypedVariant> =
                    ext.variants.iter().filter(|v| !v.kind.is_repeat_indel()).cloned().collect();
                (pc.clone(), format_variants(&residual))
            }
        } else {
            (pc.clone(), variants_str.clone())
        };

        let n_snp = ext.variants.iter().filter(|v| v.kind == VariantKind::Snp).count();
        let n_indel_core = ext.variants.iter().filter(|v| v.kind == VariantKind::Indel).count();
        let n_hp_indel = ext.variants.iter().filter(|v| v.kind == VariantKind::Hp).count();
        let n_str_indel = ext.variants.iter().filter(|v| v.kind == VariantKind::Str).count();
        let n_complex = ext.variants.iter().filter(|v| v.kind == VariantKind::Complex).count();

        return Ok(HaplotypeRecord {
            hap_id,
            locus: locus.to_string(),
            asv: upper_asv,
            aln_status,
            aln_score: format!("{:.1}", jaln.score),
            aln_identity: format!("{identity:.4}"),
            clip_left: jaln.clip_left,
            clip_right: jaln.clip_right,
            uncovered: jaln.uncovered,
            aligned_ref: ext.norm_ref,
            aligned_hap: ext.norm_hap,
            pseudocigar: pc,
            variants: variants_str,
            repeat_variants: if ext.repeat_variants.is_empty() { ".".to_string() } else { ext.repeat_variants },
            core_id,
            core_asv,
            core_pseudocigar,
            core_variants,
            n_snp,
            n_indel_core,
            n_hp_indel,
            n_str_indel,
            n_complex,
            annot_flags: ext.annot_flags.into_iter().collect::<Vec<_>>().join(";"),
        });
    }

    // Standard non-junction ASV: must be pure ACGT to align.
    if upper_asv.is_empty() || !upper_asv.bytes().all(|b| b"ACGT".contains(&b)) {
        return Ok(passthrough("unalignable", ""));
    }

    let aln = align_rich_asv(refseq.as_bytes(), upper_asv.as_bytes(), d)
        .with_context(|| format!("aligning {locus} {upper_asv}"))?;
    let clip_left = upper_asv[..aln.clip.0].to_string();
    let clip_right = upper_asv[upper_asv.len() - aln.clip.1..].to_string();
    let aln_status = if aln.score > opts.alignment_threshold { "ok" } else { "low_score" };
    let identity = alignment_identity(&aln.aligned_ref, &aln.aligned_hap);

    let mut ext = extract_variants(refseq.as_bytes(), &aln.aligned_ref, &aln.aligned_hap, tracts, opts);
    let pc = rich_pseudocigar(&ext.norm_ref, &ext.norm_hap)?;
    let variants_str = format_variants(&ext.variants);

    let has_repeat = ext.variants.iter().any(|v| v.kind.is_repeat_indel());
    let (core_asv, core_pseudocigar, core_variants) = if has_repeat {
        let core_asv = format!("{clip_left}{}{clip_right}", ext.core_body);
        // Key `core_id` on `core_asv`, and re-annotate `core_body` so `core_variants` is a pure
        // function of `core_asv` (Fable's idempotence invariant).
        let core_aln = align_asv(refseq.as_bytes(), ext.core_body.as_bytes(), 0)?;
        let re = extract_variants(refseq.as_bytes(), &core_aln.aligned_ref, &core_aln.aligned_hap, tracts, opts);
        let residual: Vec<TypedVariant> =
            ext.variants.iter().filter(|v| !v.kind.is_repeat_indel()).cloned().collect();
        if re.variants.iter().any(|v| v.kind.is_repeat_indel()) || re.variants != residual {
            ext.annot_flags.insert("core_unstable");
        }
        let cpc = rich_pseudocigar(&re.norm_ref, &re.norm_hap)?;
        let cv = format_variants(&re.variants);
        (core_asv, cpc, cv)
    } else {
        (upper_asv.clone(), pc.clone(), variants_str.clone())
    };
    let core_id = make_hap_id(locus, &core_asv);

    let n_snp = ext.variants.iter().filter(|v| v.kind == VariantKind::Snp).count();
    let n_indel_core = ext.variants.iter().filter(|v| v.kind == VariantKind::Indel).count();
    let n_hp_indel = ext.variants.iter().filter(|v| v.kind == VariantKind::Hp).count();
    let n_str_indel = ext.variants.iter().filter(|v| v.kind == VariantKind::Str).count();
    let n_complex = ext.variants.iter().filter(|v| v.kind == VariantKind::Complex).count();

    Ok(HaplotypeRecord {
        hap_id,
        locus: locus.to_string(),
        asv: upper_asv,
        aln_status,
        aln_score: format!("{:.1}", aln.score),
        aln_identity: format!("{identity:.4}"),
        clip_left,
        clip_right,
        uncovered: ".".to_string(),
        aligned_ref: ext.norm_ref,
        aligned_hap: ext.norm_hap,
        pseudocigar: pc,
        variants: variants_str,
        repeat_variants: if ext.repeat_variants.is_empty() { ".".to_string() } else { ext.repeat_variants },
        core_id,
        core_asv,
        core_pseudocigar,
        core_variants,
        n_snp,
        n_indel_core,
        n_hp_indel,
        n_str_indel,
        n_complex,
        annot_flags: ext.annot_flags.into_iter().collect::<Vec<_>>().join(";"),
    })
}

/// Runs rich canonical annotation completely in memory (shared by CLI and WASM).
pub fn annotate_rich_in_memory(
    calls_tsv: &str,
    reference_fasta: &str,
    amplicon_info_tsv: &str,
    opts: &RichOptions,
) -> Result<RichAnnotateOutput> {
    let reference = read_fasta_str(reference_fasta);
    let ref_seq: HashMap<&str, &str> = reference.iter().map(|(n, s)| (n.as_str(), s.as_str())).collect();
    let tracts_by_locus: HashMap<&str, Vec<ReferenceTract>> = reference
        .iter()
        .map(|(n, s)| (n.as_str(), find_reference_tracts(s.as_bytes(), opts)))
        .collect();
    let overhang = overhangs(amplicon_info_tsv, "amplicon_info", &ref_seq)?;

    // Build deduplicated `target_name -> "pool1;pool2"` map (never double-counting multi-pool targets).
    let (ah, arows) = read_tsv_str(amplicon_info_tsv);
    let t_col = column_named(&ah, "target_name", "amplicon_info")?;
    let p_col = ah.iter().position(|h| h == "pool");
    let mut pools_by_target: HashMap<String, Vec<String>> = HashMap::new();
    for row in &arows {
        let Some(target) = row.get(t_col) else { continue };
        let pool = p_col
            .and_then(|pi| row.get(pi))
            .map(String::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("NA");
        let entry = pools_by_target.entry(target.clone()).or_default();
        if !entry.iter().any(|x| x == pool) {
            entry.push(pool.to_string());
        }
    }
    let pool_str_by_target: HashMap<String, String> = pools_by_target
        .into_iter()
        .map(|(k, v)| (k, v.join(";")))
        .collect();

    // Parse calls.tsv verbatim.
    let (ch, crows) = read_tsv_str(calls_tsv);
    if ch.is_empty() {
        bail!("calls.tsv is empty");
    }
    let c_sample = column_named(&ch, "sample", "calls.tsv")?;
    let c_locus = column_named(&ch, "locus", "calls.tsv")?;
    let c_asv = column_named(&ch, "asv", "calls.tsv")?;
    let c_reads = column_named(&ch, "reads", "calls.tsv")?;

    // Annotate each distinct (locus, asv) once, checking for hash collisions.
    let mut hap_map: HashMap<(String, String), HaplotypeRecord> = HashMap::new();
    let mut id_check: HashMap<String, (String, String)> = HashMap::new();
    let empty_tracts: Vec<ReferenceTract> = Vec::new();

    for row in &crows {
        let locus = row.get(c_locus).map(String::as_str).unwrap_or("");
        let asv = row.get(c_asv).map(|s| s.to_ascii_uppercase()).unwrap_or_default();
        let key = (locus.to_string(), asv.clone());
        if hap_map.contains_key(&key) {
            continue;
        }
        let rseq = ref_seq.get(locus).copied();
        let tracts = tracts_by_locus.get(locus).unwrap_or(&empty_tracts);
        let d = overhang.get(locus).copied().unwrap_or(0);
        let rec = annotate_one_haplotype(locus, &asv, rseq, tracts, d, opts)?;

        if let Some((prev_l, prev_s)) = id_check.get(&rec.hap_id) {
            if prev_l != &rec.locus || prev_s != &rec.asv {
                bail!("hap_id collision ({}) between ({prev_l}, {prev_s}) and ({}, {})", rec.hap_id, rec.locus, rec.asv);
            }
        } else {
            id_check.insert(rec.hap_id.clone(), (rec.locus.clone(), rec.asv.clone()));
        }
        if let Some((prev_l, prev_s)) = id_check.get(&rec.core_id) {
            if prev_l != &rec.locus || prev_s != &rec.core_asv {
                bail!("core_id collision ({}) between ({prev_l}, {prev_s}) and ({}, {})", rec.core_id, rec.locus, rec.core_asv);
            }
        } else {
            id_check.insert(rec.core_id.clone(), (rec.locus.clone(), rec.core_asv.clone()));
        }
        hap_map.insert(key, rec);
    }

    // Build deterministic haplotypes.tsv sorted by (locus, hap_id).
    let mut haps_sorted: Vec<&HaplotypeRecord> = hap_map.values().collect();
    haps_sorted.sort_by(|a, b| a.locus.cmp(&b.locus).then_with(|| a.hap_id.cmp(&b.hap_id)));

    let mut summary = RichSummary {
        total_allele_rows: crows.len(),
        unique_haplotypes: haps_sorted.len(),
        ..Default::default()
    };
    let mut unique_cores: BTreeSet<(&str, &str)> = BTreeSet::new();

    let mut haplotypes_tsv = String::from(HAPLOTYPES_HEADER);
    for h in &haps_sorted {
        unique_cores.insert((h.locus.as_str(), h.core_id.as_str()));
        *summary.status_counts.entry(h.aln_status.to_string()).or_default() += 1;
        if h.annot_flags.contains("core_unstable") {
            summary.core_unstable_count += 1;
        }
        if h.annot_flags.contains("repeat_complex") {
            summary.repeat_complex_count += 1;
        }
        writeln!(
            haplotypes_tsv,
            "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            h.hap_id,
            h.locus,
            h.asv,
            h.aln_status,
            h.aln_score,
            h.aln_identity,
            h.clip_left,
            h.clip_right,
            h.uncovered,
            h.aligned_ref,
            h.aligned_hap,
            h.pseudocigar,
            h.variants,
            h.repeat_variants,
            h.core_id,
            h.core_asv,
            h.core_pseudocigar,
            h.core_variants,
            h.n_snp,
            h.n_indel_core,
            h.n_hp_indel,
            h.n_str_indel,
            h.n_complex,
            h.annot_flags
        )?;
    }
    summary.unique_core_haplotypes = unique_cores.len();

    // Build deterministic alleles.tsv sorted by (sample, locus, reads desc, hap_id).
    let mut row_order: Vec<(usize, &str, &str, i64, &str)> = crows
        .iter()
        .enumerate()
        .map(|(idx, row)| {
            let sample = row.get(c_sample).map(String::as_str).unwrap_or("");
            let locus = row.get(c_locus).map(String::as_str).unwrap_or("");
            let asv = row.get(c_asv).map(|s| s.to_ascii_uppercase()).unwrap_or_default();
            let reads: i64 = row.get(c_reads).and_then(|s| s.parse().ok()).unwrap_or(0);
            let hap_id = hap_map
                .get(&(locus.to_string(), asv))
                .map(|h| h.hap_id.as_str())
                .unwrap_or("");
            (idx, sample, locus, reads, hap_id)
        })
        .collect();
    row_order.sort_by(|a, b| {
        a.1.cmp(b.1)
            .then_with(|| a.2.cmp(b.2))
            .then_with(|| b.3.cmp(&a.3))
            .then_with(|| a.4.cmp(b.4))
    });

    let mut alleles_tsv = format!("{}\tpool\thap_id\tcore_id\taln_status\n", ch.join("\t"));
    let expected_cols = ch.len();
    for (idx, _sample, locus, _reads, _hap_id) in row_order {
        let row = &crows[idx];
        let asv = row.get(c_asv).map(|s| s.to_ascii_uppercase()).unwrap_or_default();
        let h = &hap_map[&(locus.to_string(), asv)];
        let pool = pool_str_by_target.get(locus).map(String::as_str).unwrap_or("NA");
        for ci in 0..expected_cols {
            if ci > 0 {
                alleles_tsv.push('\t');
            }
            if let Some(val) = row.get(ci) {
                alleles_tsv.push_str(val);
            }
        }
        writeln!(alleles_tsv, "\t{pool}\t{}\t{}\t{}", h.hap_id, h.core_id, h.aln_status)?;
    }

    let tracts_tsv = format_tracts_tsv(&reference, opts);
    Ok(RichAnnotateOutput { haplotypes_tsv, alleles_tsv, tracts_tsv, summary })
}

/// CLI entrypoint for `twain annotate-rich`.
pub fn run(opts: &CliRichOptions) -> Result<(RichSummary, Option<crate::annotate::aa::AaSummary>)> {
    let calls_tsv = fs::read_to_string(&opts.calls)
        .with_context(|| format!("reading {}", opts.calls.display()))?;
    let reference_fasta = fs::read_to_string(&opts.reference)
        .with_context(|| format!("reading {}", opts.reference.display()))?;
    let amplicon_info_tsv = fs::read_to_string(&opts.amplicon_info)
        .with_context(|| format!("reading {}", opts.amplicon_info.display()))?;
    let out = annotate_rich_in_memory(&calls_tsv, &reference_fasta, &amplicon_info_tsv, &opts.rich)?;
    fs::create_dir_all(&opts.out_dir)?;
    fs::write(opts.out_dir.join("haplotypes.tsv"), &out.haplotypes_tsv)?;
    fs::write(opts.out_dir.join("alleles.tsv"), &out.alleles_tsv)?;
    if opts.emit_tracts {
        fs::write(opts.out_dir.join("tracts.tsv"), &out.tracts_tsv)?;
    }

    let aa_summary = if opts.markers.is_some() || opts.cds.is_some() {
        let markers_tsv = opts
            .markers
            .as_deref()
            .map(|p| fs::read_to_string(p).with_context(|| format!("reading {}", p.display())))
            .transpose()?;
        let cds_tsv = opts
            .cds
            .as_deref()
            .map(|p| fs::read_to_string(p).with_context(|| format!("reading {}", p.display())))
            .transpose()?;
        let aa = crate::annotate::aa::annotate_aa_in_memory(
            &out.haplotypes_tsv,
            &out.alleles_tsv,
            &reference_fasta,
            &amplicon_info_tsv,
            markers_tsv.as_deref(),
            cds_tsv.as_deref(),
        )?;
        if opts.markers.is_some() {
            fs::write(opts.out_dir.join("aa_calls.tsv"), &aa.aa_calls_tsv)?;
            fs::write(opts.out_dir.join("aa_haplotypes.tsv"), &aa.aa_haplotypes_tsv)?;
        }
        if opts.cds.is_some() {
            fs::write(opts.out_dir.join("aa_variants.tsv"), &aa.aa_variants_tsv)?;
        }
        Some(aa.summary)
    } else {
        None
    };

    let _ = read_fasta as fn(&Path) -> Result<Vec<(String, String)>>;
    Ok((out.summary, aa_summary))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::call::CALLS_HEADER;

    fn call_row(sample: &str, locus: &str, asv: &str, reads: i64, flags: &str) -> String {
        format!("{sample}\t{locus}\t{asv}\t{reads}\t1.0000\t0.0\t50.0\tfalse\t10.0\t0.0\t0.0\t0.0\t0.0\t1.0\t0.0\t{flags}\n")
    }

    #[test]
    fn finds_exact_period_tracts_and_decomposes_imperfect_crt_repeat() {
        let opts = RichOptions::default();
        // R1.2 Pf3D7_07_v3-0404357-0404564 imperfect repeat region (Fable's example)
        let seq = b"CCATATATAAATAAATAAATATATATATATATATATATATATGG";
        let tracts = find_reference_tracts(seq, &opts);
        // Should find period-4 ATAA run AND period-2 AT run (without blanking the whole sequence).
        assert!(tracts.iter().any(|t| t.period == 4 && t.unit == "ATAA" && t.end - t.start >= 12), "tracts: {tracts:?}");
        assert!(tracts.iter().any(|t| t.period == 2 && (t.unit == "AT" || t.unit == "TA") && t.end - t.start >= 20), "tracts: {tracts:?}");
        // Should NOT emit redundant period-2/4 tracts for a homopolymer.
        let hp = find_reference_tracts(b"GCAAAAAAGC", &opts);
        assert_eq!(hp.len(), 1);
        assert_eq!((hp[0].start, hp[0].end, hp[0].period, hp[0].unit.as_str()), (2, 8, 1, "A"));
    }

    #[test]
    fn hp_and_str_insertions_and_deletions_collapse_symmetrically_while_preserving_snps() {
        let opts = RichOptions::default();
        let refseq = "GCTACGCTAGAAAAAAATGCTAGATGATGATGATGATCCGTAATCGGCTAG";
        let tracts = find_reference_tracts(refseq.as_bytes(), &opts);

        // 1. +A homopolymer insertion, -A homopolymer deletion
        let hp_ins = refseq.replacen("AAAAAAA", "AAAAAAAA", 1);
        let hp_del = refseq.replacen("AAAAAAA", "AAAAAA", 1);
        // 2. +GAT STR insertion, -GAT STR deletion
        let str_ins = refseq.replacen("GATGATGATGATGAT", "GATGATGATGATGATGAT", 1);
        let str_del = refseq.replacen("GATGATGATGATGAT", "GATGATGATGAT", 1);
        // 3. SNP inside the STR tract + STR insertion: SNP MUST survive while STR reverts!
        let mut snp_and_str = str_ins.clone();
        // Change a base inside the STR tract (offset of GATGAT... + 4: A -> C)
        let str_start = refseq.find("GATGATGATGATGAT").unwrap();
        let mut b = refseq.as_bytes().to_vec();
        b[3] = b'T'; // clean SNP outside tract (A -> T at 0-based 3)
        let ref_with_snp = String::from_utf8(b).unwrap();
        snp_and_str.replace_range(3..4, "T");

        let h_ref = annotate_one_haplotype("L1", refseq, Some(refseq), &tracts, 0, &opts).unwrap();
        let h_hp_ins = annotate_one_haplotype("L1", &hp_ins, Some(refseq), &tracts, 0, &opts).unwrap();
        let h_hp_del = annotate_one_haplotype("L1", &hp_del, Some(refseq), &tracts, 0, &opts).unwrap();
        let h_str_ins = annotate_one_haplotype("L1", &str_ins, Some(refseq), &tracts, 0, &opts).unwrap();
        let h_str_del = annotate_one_haplotype("L1", &str_del, Some(refseq), &tracts, 0, &opts).unwrap();
        let h_snp_only = annotate_one_haplotype("L1", &ref_with_snp, Some(refseq), &tracts, 0, &opts).unwrap();
        let h_snp_str = annotate_one_haplotype("L1", &snp_and_str, Some(refseq), &tracts, 0, &opts).unwrap();

        // All pure HP/STR insertions AND deletions collapse identically to ref's core_id & core_asv!
        for h in [&h_hp_ins, &h_hp_del, &h_str_ins, &h_str_del] {
            assert_eq!(h.core_asv, refseq, "failed for variants={}", h.variants);
            assert_eq!(h.core_id, h_ref.core_id);
            assert_eq!(h.core_variants, ".");
            assert_eq!(h.core_pseudocigar, ".");
        }
        assert_eq!((h_hp_ins.n_hp_indel, h_hp_del.n_hp_indel), (1, 1));
        assert_eq!((h_str_ins.n_str_indel, h_str_del.n_str_indel), (1, 1));
        assert!(h_str_ins.repeat_variants.contains(":+1:STR"));
        assert!(h_str_del.repeat_variants.contains(":-1:STR"));

        // SNP + STR insertion collapses to the exact same core_id as SNP-only!
        assert_eq!(h_snp_str.core_asv, ref_with_snp);
        assert_eq!(h_snp_str.core_id, h_snp_only.core_id);
        assert_eq!(h_snp_str.core_variants, "4:A>T:SNP");
        assert_eq!(h_snp_str.core_pseudocigar, "4T");

        // SNP strictly INSIDE the STR tract is preserved (not wiped out like TRF N-masking)!
        let mut inner_snp = refseq.as_bytes().to_vec();
        inner_snp[str_start + 7] = b'C'; // A -> C inside (GAT)5
        let inner_snp_s = String::from_utf8(inner_snp).unwrap();
        let h_inner = annotate_one_haplotype("L1", &inner_snp_s, Some(refseq), &tracts, 0, &opts).unwrap();
        assert_eq!(h_inner.n_snp, 1);
        assert_eq!(h_inner.core_asv, inner_snp_s);
        assert_ne!(h_inner.core_id, h_ref.core_id);
    }

    #[test]
    fn non_repeat_indel_and_out_of_phase_insertion_stay_in_core() {
        let opts = RichOptions::default();
        let refseq = "GCTACGCTAGCGATGATGATGATGATCCGTAATCGGCTAG";
        let tracts = find_reference_tracts(refseq.as_bytes(), &opts);

        // Non-repeat 3 bp coding deletion stays in core.
        let nonrep_del = format!("{}{}", &refseq[..5], &refseq[8..]);
        let h_del = annotate_one_haplotype("L1", &nonrep_del, Some(refseq), &tracts, 0, &opts).unwrap();
        assert_eq!((h_del.n_indel_core, h_del.n_str_indel), (1, 0));
        assert_eq!(h_del.core_asv, nonrep_del);

        // Out-of-phase 'CCC' insertion inside (GAT)5 stays INDEL in core (NOT STR!).
        let pos = refseq.find("GATGATGATGATGAT").unwrap() + 6;
        let bad_ins = format!("{}CCC{}", &refseq[..pos], &refseq[pos..]);
        let h_bad = annotate_one_haplotype("L1", &bad_ins, Some(refseq), &tracts, 0, &opts).unwrap();
        assert_eq!((h_bad.n_indel_core, h_bad.n_str_indel), (1, 0));
        assert_eq!(h_bad.core_asv, bad_ins);
    }

    #[test]
    fn apply_variants_roundtrips_exactly_on_snps_indels_repeats_and_complex() {
        let opts = RichOptions::default();
        let refseq = "GCTACGCTAGAAAAAAATGCTAGATGATGATGATGATCCGTAATCGGCTAG";
        let tracts = find_reference_tracts(refseq.as_bytes(), &opts);
        let cases = [
            refseq.to_string(),
            refseq.replacen("AAAAAAA", "AAAAAAAAA", 1),
            refseq.replacen("GATGATGATGATGAT", "GATGATGAT", 1),
            format!("{}TTT{}", &refseq[..4], &refseq[6..]), // complex delins
            format!("{}C{}", &refseq[..3], &refseq[4..]),   // SNP
        ];
        for asv in &cases {
            let aln = align_asv(refseq.as_bytes(), asv.as_bytes(), 0).unwrap();
            let ext = extract_variants(refseq.as_bytes(), &aln.aligned_ref, &aln.aligned_hap, &tracts, &opts);
            let rebuilt = apply_variants(refseq, &ext.variants).unwrap();
            assert_eq!(&rebuilt, asv, "round-trip failed for variants={:?}", ext.variants);
        }
    }

    #[test]
    fn junction_read_does_not_create_fake_middle_deletion() {
        let opts = RichOptions::default();
        let refseq = "GCTACGCTAGTCAGTCCGATCGATCGATCGTAGCTAGCTAGCATGCATGCATGCATGCTACGATCGTAGCTAG";
        let tracts = find_reference_tracts(refseq.as_bytes(), &opts);
        // 25 bp prefix + 10N + 25 bp suffix (middle 23 bp unsequenced)
        let mut left = refseq[..25].as_bytes().to_vec();
        left[5] = if left[5] == b'G' { b'A' } else { b'G' }; // 1 real SNP in left segment
        let left_s = String::from_utf8(left).unwrap();
        let right_s = &refseq[refseq.len() - 25..];
        let joined = format!("{left_s}{JUNCTION}{right_s}");

        let h = annotate_one_haplotype("L1", &joined, Some(refseq), &tracts, 0, &opts).unwrap();
        assert_eq!(h.aln_status, "junction");
        assert_eq!(h.uncovered, format!("26-{}", refseq.len() - 25));
        assert_eq!(h.n_snp, 1);
        assert_eq!(h.n_indel_core, 0); // ZERO fake deletion for the unsequenced middle!
        assert!(h.annot_flags.contains("junction"));
    }

    #[test]
    fn multi_pool_targets_are_deduplicated_and_read_totals_match_calls_tsv() {
        let refseq = "GCTACGCTAGAAAAAAATGCTAGATGATGATGATGATCCGTAATCGGCTAG";
        let ref_fasta = format!(">L1\n{refseq}\n");
        // L1 appears in TWO pools (D1.1 and R1.2): must produce ONE allele row with pool "D1.1;R1.2"!
        let amp_info = "target_name\tfwd_primer\trev_primer\tpool\n\
                        L1\tACGT\tTGCA\tD1.1\n\
                        L1\tACGT\tTGCA\tR1.2\n";
        let str_ins = refseq.replacen("GATGATGATGATGAT", "GATGATGATGATGATGAT", 1);
        let calls = format!(
            "{CALLS_HEADER}{}{}",
            call_row("S1", "L1", refseq, 100, ""),
            call_row("S1", "L1", &str_ins, 25, "stutter")
        );

        let out = annotate_rich_in_memory(&calls, &ref_fasta, amp_info, &RichOptions::default()).unwrap();
        let allele_rows: Vec<&str> = out.alleles_tsv.lines().skip(1).collect();
        assert_eq!(allele_rows.len(), 2); // NOT 4!
        assert!(allele_rows[0].contains("\tD1.1;R1.2\t"));
        assert!(allele_rows[1].contains("\tstutter\tD1.1;R1.2\t"));
        // Read sum preserved identically (100 + 25 = 125).
        let read_sum: i64 = allele_rows
            .iter()
            .map(|r| r.split('\t').nth(3).unwrap().parse::<i64>().unwrap())
            .sum();
        assert_eq!(read_sum, 125);
        assert_eq!(out.summary.unique_haplotypes, 2);
        assert_eq!(out.summary.unique_core_haplotypes, 1);
    }

    #[test]
    fn low_score_and_no_reference_rows_are_kept_not_dropped() {
        let refseq = "GCTACGCTAGTCAGTCCGATCGATCGATCGTAGCTAGCTAGCATGCATGCATGCATGCTACGATCGTAGCTAG";
        let ref_fasta = format!(">L1\n{refseq}\n");
        let amp_info = "target_name\tfwd_primer\trev_primer\tpool\nL1\tACGT\tTGCA\tD1.1\nL2\tACGT\tTGCA\tD1.1\n";
        let divergent = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
        let calls = format!(
            "{CALLS_HEADER}{}{}",
            call_row("S1", "L1", divergent, 40, ""),
            call_row("S1", "L2", "ACGTACGTACGT", 15, "")
        );
        let out = annotate_rich_in_memory(&calls, &ref_fasta, amp_info, &RichOptions::default()).unwrap();
        assert_eq!(out.summary.total_allele_rows, 2);
        assert_eq!(out.summary.status_counts.get("low_score"), Some(&1));
        assert_eq!(out.summary.status_counts.get("no_reference"), Some(&1));
    }

    #[test]
    fn overhang_handles_both_full_insert_and_pretrimmed_asvs_cleanly() {
        let opts = RichOptions::default();
        let refseq = "GCTACGCTAGTCAGTCCGATCGATCGATCGTAGCTAGCTAGCATGCATGCATGCATGCTACGATCGTAGCTAG";
        let tracts = find_reference_tracts(refseq.as_bytes(), &opts);
        let full_insert = format!("T{refseq}G");
        let h_full = annotate_one_haplotype("L1", &full_insert, Some(refseq), &tracts, 2, &opts).unwrap();
        let h_trim = annotate_one_haplotype("L1", refseq, Some(refseq), &tracts, 2, &opts).unwrap();
        assert_eq!((h_full.clip_left.as_str(), h_full.clip_right.as_str(), h_full.variants.as_str()), ("T", "G", "."));
        assert_eq!((h_trim.clip_left.as_str(), h_trim.clip_right.as_str(), h_trim.variants.as_str()), ("", "", "."));
        assert!(!h_trim.annot_flags.contains("edge_indel"));
    }

    #[test]
    fn lowercase_asv_normalizes_to_same_core_id_and_junction_repeat_preserves_junction() {
        let opts = RichOptions::default();
        let refseq = "GCTACGCTAGAAAAAAATGCTAGTCAGTCCGATCGATCGATCGTAGCTAGCTAGCATGCATGCATGCTACGATCGTAG";
        let tracts = find_reference_tracts(refseq.as_bytes(), &opts);

        let h_up = annotate_one_haplotype("L1", refseq, Some(refseq), &tracts, 0, &opts).unwrap();
        let h_lo = annotate_one_haplotype("L1", &refseq.to_ascii_lowercase(), Some(refseq), &tracts, 0, &opts).unwrap();
        assert_eq!(h_up.hap_id, h_lo.hap_id);
        assert_eq!(h_up.core_id, h_lo.core_id);

        // Touching junction with an HP insertion in left half must keep JUNCTION in core_asv and collapse to clean core_pseudocigar "."
        let mid = 40;
        let left_hp = refseq[..mid].replacen("AAAAAAA", "AAAAAAAA", 1);
        let joined = format!("{left_hp}{JUNCTION}{}", &refseq[mid..]);
        let hj = annotate_one_haplotype("L1", &joined, Some(refseq), &tracts, 0, &opts).unwrap();
        assert_eq!(hj.aln_status, "junction");
        assert!(hj.core_asv.contains(JUNCTION), "core_asv dropped junction: {}", hj.core_asv);
        assert_eq!(hj.core_pseudocigar, ".");

        // Divergent junction read below alignment_threshold gets low_score (not junction).
        let bad_j = format!("CCCCCCCCCCCCCCCCCCCC{JUNCTION}GGGGGGGGGGGGGGGGGGGG");
        let hb = annotate_one_haplotype("L1", &bad_j, Some(refseq), &tracts, 0, &opts).unwrap();
        assert_eq!(hb.aln_status, "low_score");
    }
}
