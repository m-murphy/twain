//! `twain call`: the allele caller (docs/design/caller.md).
//!
//! Pass 1 merges each read pair into one haplotype and dereplicates per sample and locus. It
//! records, per haplotype, where the two reads overlapped (bases read twice) and the resolved read
//! disagreements: the level-1 evidence (`level1.rs`, docs/design/caller.md). With `--model`, pass 2
//! (`pass2.rs`) fits the run-level error model (or loads a pinned `--calibration`) and calls
//! haplotypes against the jackpot + damage null, writing `calls.tsv`, `samples.tsv`,
//! `candidates.tsv`, and `dada2.clusters.txt` (v1.0 layout, so `twain annotate` runs unchanged).

#[cfg(feature = "native")]
use crate::provenance::{Level1InputsProvenance, Level1Provenance, Pass1ParamsProvenance};
use crate::provenance::{
    self, BuildInfo, CalibrationRef, CallInputsProvenance, CallParamsProvenance, CallProvenance,
    ContamParamsProvenance, DbRef, FileDigest, ModelParamsProvenance, PROVENANCE_SCHEMA_VERSION,
};
use crate::store::{self, StoredAmplicon};
use anyhow::{Context, Result};
use hashbrown::HashTable;
#[cfg(not(target_arch = "wasm32"))]
use std::collections::BTreeMap;
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::{BufWriter, Write as _};
use std::path::{Path, PathBuf};

/// Bumped whenever pass 1 changes what it writes; level 1 is regenerated from the demux stores.
/// 2: overlap decided per locus (majority of pairs); short pairs at overlapping loci dropped.
/// 3: non-overlapping loci joined from fixed 100-base segments (caller.md R5).
/// 4: modal overlap span (`ov_start`, `ov_end`) stored directly on `haplotype.parquet` so Pass 2
///    doesn't need to read `span.parquet`, with 128K row groups for finer sample pruning.
/// 5: native preprocessing (no trimLeft, joint primer-pair demux, read-through trimming, single
///    quality trim); Pass 1 filters by overlap-aware expected errors and unresolved Ns with
///    per-reason drop counters; ref_len from amplicon_info insert coordinates.
pub const PASS1_VERSION: &str = "5";

/// Default Pass-1 cap on a merged pair's overlap-aware expected errors (`--max-ee`).
pub const DEFAULT_MAX_EE: f64 = 3.0;

/// Pass-1 filter parameters.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Pass1Params {
    /// Drop merged/joined pairs whose overlap-aware expected errors exceed this (strict >).
    pub max_ee: f64,
}

impl Default for Pass1Params {
    fn default() -> Self {
        Self { max_ee: DEFAULT_MAX_EE }
    }
}

/// Checks a `--max-ee` value: finite and > 0.
pub fn validate_max_ee(v: f64) -> Result<f64> {
    if v.is_finite() && v > 0.0 {
        Ok(v)
    } else {
        anyhow::bail!("--max-ee must be a finite number > 0")
    }
}

/// Shortest forward/reverse overlap accepted when merging (DADA2 mergePairs minOverlap).
const MIN_OVERLAP: usize = 12;
/// Overlaps at least this long may contain mismatches; shorter ones must match exactly, since
/// short inexact matches are common by chance in AT-rich sequence.
const TOLERANT_OVERLAP: usize = 30;
/// Largest indel the pair merge searches for, as a shift of the reverse read. Strain alleles
/// differ by indels of up to ~36 bases in the panel.
const MAX_SHIFT: isize = 40;
/// Shifts larger than this need an overlap of at least TOLERANT_OVERLAP: a short overlap at a
/// large shift often matches by chance in AT-rich repeats.
const SMALL_SHIFT: isize = 8;
/// Pairs with more overlap disagreements than this keep the quality-based base choice instead
/// of the haplotype-aware one (2^k candidates).
const MAX_RESOLVE: usize = 4;
/// Pairs whose overlap disagrees at more than this fraction of positions are dropped.
const MAX_DISAGREE: f64 = 0.2;
/// v1.0's spacer between non-overlapping reads.
const SPACER: &[u8] = b"NNNNNNNNNN";
/// At non-overlapping loci each read contributes a fixed-length segment from its primer end, so
/// a strain's allele doesn't depend on the run's read length or trimming (caller.md R5). 100
/// bases is below the 10th-percentile read length at every joined locus on every run measured
/// (NextSeq 550/2000, MiSeq, NovaSeq); pairs with a shorter read are dropped and counted.
const SEGMENT: usize = 100;

pub struct Options {
    /// Demux store to run pass 1 on; or None with `from_level1`.
    pub derep_dir: Option<PathBuf>,
    /// Skip pass 1 and read this level-1 directory (run `run_name`) instead.
    pub from_level1: Option<PathBuf>,
    pub amplicon_info: PathBuf,
    /// Panel reference FASTA (annotate's reference.fasta). Sets a locus's expected merged length
    /// when amplicon_info has no `insert_start`/`insert_end` columns (§C5).
    pub reference: Option<PathBuf>,
    pub out: PathBuf,
    pub evidence_dir: Option<PathBuf>,
    /// Write level-1 Parquet tables under this directory.
    pub level1_dir: Option<PathBuf>,
    /// Run name for the level-1 partition (default: the derep directory's parent's name).
    pub run_name: Option<String>,
    pub min_reads: u64,
    pub min_share: f64,
    pub threads: usize,
    /// Pass 2 with the run-level error model (`pass2.rs`) instead of the read/share thresholds.
    pub model: Option<crate::pass2::Params>,
    /// Pinned run calibration (`twain calibrate-run`): makes each sample's calls independent of
    /// what else is in the batch (caller.md R7).
    pub calibration: Option<PathBuf>,
    /// Call only the named sample(s) (empty = all samples).
    pub samples: Vec<String>,
    /// Contamination step (`contam.rs`): writes flags.tsv and contamination.tsv.
    pub contamination: Option<crate::contam::Params>,
    /// Optional path to qPCR densities TSV (for deterministic provenance hashing).
    pub densities_path: Option<PathBuf>,
    /// Optional loaded database snapshot reference (for deterministic provenance).
    pub db_ref: Option<DbRef>,
    /// Pass-1 cap on overlap-aware expected errors (used with `derep_dir`).
    pub max_ee: f64,
}

pub struct CalibrateOptions {
    pub derep_dir: Option<PathBuf>,
    pub from_level1: Option<PathBuf>,
    pub amplicon_info: Option<PathBuf>,
    pub reference: Option<PathBuf>,
    pub run_name: Option<String>,
    pub out: PathBuf,
    pub min_parent: u64,
    pub threads: usize,
    /// Pass-1 cap on overlap-aware expected errors (used with `derep_dir`).
    pub max_ee: f64,
}

/// Compact overlap-span counts for one haplotype.
///
/// Over 95% of haplotypes (and every haplotype loaded from level 1 for Pass 2) hold a single
/// overlap interval, so storing one entry inline avoids a per-haplotype heap allocation.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Spans {
    #[default]
    Empty,
    One((u32, u32), u64),
    Many(Box<Vec<((u32, u32), u64)>>),
}

impl Spans {
    pub fn add(&mut self, span: (u32, u32), count: u64) {
        match self {
            Spans::Empty => *self = Spans::One(span, count),
            Spans::One(s, c) if *s == span => *c += count,
            Spans::One(s, c) => *self = Spans::Many(Box::new(vec![(*s, *c), (span, count)])),
            Spans::Many(v) => {
                if let Some((_, c)) = v.iter_mut().find(|(s, _)| *s == span) {
                    *c += count;
                } else {
                    v.push((span, count));
                }
            }
        }
    }

    /// Overlap interval of most pairs (ties broken by smallest `(start, end)`), or `None` if empty.
    pub fn modal_opt(&self) -> Option<(u32, u32)> {
        match self {
            Spans::Empty => None,
            Spans::One(s, _) => Some(*s),
            Spans::Many(v) => v
                .iter()
                .max_by(|a, b| a.1.cmp(&b.1).then(b.0.cmp(&a.0)))
                .map(|(s, _)| *s),
        }
    }

    /// Overlap interval of most pairs (ties broken by smallest `(start, end)`).
    pub fn modal(&self) -> (u32, u32) {
        self.modal_opt().unwrap_or((0, 0))
    }

    pub fn len(&self) -> usize {
        match self {
            Spans::Empty => 0,
            Spans::One(_, _) => 1,
            Spans::Many(v) => v.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        matches!(self, Spans::Empty)
    }

    pub fn for_each_sorted(&self, mut f: impl FnMut((u32, u32), u64)) {
        match self {
            Spans::Empty => {}
            Spans::One(s, c) => f(*s, *c),
            Spans::Many(v) => {
                let mut sorted = (**v).clone();
                sorted.sort_unstable();
                for (s, c) in sorted {
                    f(s, c);
                }
            }
        }
    }
}

/// Compact resolved-disagreement counts for one haplotype (zero heap allocation when empty).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Disagreements(Option<Box<Vec<((u32, u8, u8, u8), u64)>>>);

impl Disagreements {
    pub fn add(&mut self, key: (u32, u8, u8, u8), count: u64) {
        match &mut self.0 {
            None => self.0 = Some(Box::new(vec![(key, count)])),
            Some(v) => {
                if let Some((_, c)) = v.iter_mut().find(|(k, _)| *k == key) {
                    *c += count;
                } else {
                    v.push((key, count));
                }
            }
        }
    }

    pub fn len(&self) -> usize {
        self.0.as_ref().map_or(0, |v| v.len())
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn for_each_sorted(&self, mut f: impl FnMut((u32, u8, u8, u8), u64)) {
        if let Some(v) = &self.0 {
            if v.len() == 1 {
                f(v[0].0, v[0].1);
            } else {
                let mut sorted = (**v).clone();
                sorted.sort_unstable();
                for (k, c) in sorted {
                    f(k, c);
                }
            }
        }
    }
}

/// One distinct haplotype at one locus in one sample.
pub struct Haplotype {
    pub seq: Vec<u8>,
    pub reads: u64,
    /// Read pairs whose two reads disagreed somewhere in the overlap.
    pub pairs_with_disagreement: u64,
    /// Read pairs by overlap interval [start, end) in this haplotype's coordinates: the bases
    /// both reads covered. Joined (non-overlapping) pairs have an empty interval at the end of
    /// the forward segment.
    pub spans: Spans,
    /// Read pairs by resolved disagreement: (position, forward base, reverse base, chosen base).
    pub disagreements: Disagreements,
}

/// Pass 1's output for one locus in one sample. Every read pair is accounted for:
/// `pairs_in == pairs_kept() + pairs_dropped()`.
pub struct LocusEvidence {
    pub locus: String,
    /// Expected merged length from the panel reference, when given.
    pub ref_len: Option<usize>,
    /// `pairs_merged > 0`.
    pub overlapping: bool,
    pub pairs_in: u64,
    /// Pairs merged across an overlap (kept).
    pub pairs_merged: u64,
    /// Pairs joined with the spacer at a non-overlapping locus (kept).
    pub pairs_joined: u64,
    /// Pairs too short to reach the overlap, or with a read shorter than SEGMENT when joined.
    pub pairs_dropped_short: u64,
    /// Pairs with no acceptable shift, or more than MAX_DISAGREE overlap disagreements.
    pub pairs_dropped_overlap: u64,
    /// Pairs with an `N` that neither mate resolves.
    pub pairs_dropped_n: u64,
    /// Pairs whose overlap-aware expected errors exceed `max_ee`.
    pub pairs_dropped_ee: u64,
    pub haplotypes: Vec<Haplotype>,
}

impl LocusEvidence {
    /// All counters 0, no haplotypes.
    pub fn new(locus: &str, ref_len: Option<usize>) -> Self {
        Self {
            locus: locus.to_string(),
            ref_len,
            overlapping: false,
            pairs_in: 0,
            pairs_merged: 0,
            pairs_joined: 0,
            pairs_dropped_short: 0,
            pairs_dropped_overlap: 0,
            pairs_dropped_n: 0,
            pairs_dropped_ee: 0,
            haplotypes: Vec::new(),
        }
    }

    /// Pairs merged or joined.
    pub fn pairs_kept(&self) -> u64 {
        self.pairs_merged + self.pairs_joined
    }

    /// Pairs dropped for any reason.
    pub fn pairs_dropped(&self) -> u64 {
        self.pairs_dropped_short + self.pairs_dropped_overlap + self.pairs_dropped_n + self.pairs_dropped_ee
    }
}

/// Pass-1 counters summed over one sample's loci (the Pass-1 block of `sample.parquet`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Pass1Totals {
    pub pairs_in: u64,
    pub pairs_merged: u64,
    pub pairs_joined: u64,
    pub pairs_dropped_short: u64,
    pub pairs_dropped_overlap: u64,
    pub pairs_dropped_n: u64,
    pub pairs_dropped_ee: u64,
    /// Loci in the slice (evidence is only built for loci with reads).
    pub loci_with_reads: u32,
    /// Sum of `haplotypes.len()`.
    pub haplotypes: u32,
}

impl Pass1Totals {
    pub fn from_evidence(ev: &[LocusEvidence]) -> Self {
        let mut t = Self { loci_with_reads: ev.len() as u32, ..Self::default() };
        for l in ev {
            t.pairs_in += l.pairs_in;
            t.pairs_merged += l.pairs_merged;
            t.pairs_joined += l.pairs_joined;
            t.pairs_dropped_short += l.pairs_dropped_short;
            t.pairs_dropped_overlap += l.pairs_dropped_overlap;
            t.pairs_dropped_n += l.pairs_dropped_n;
            t.pairs_dropped_ee += l.pairs_dropped_ee;
            t.haplotypes += l.haplotypes.len() as u32;
        }
        t
    }

    /// `pairs_in == merged + joined + all four drops`.
    pub fn is_consistent(&self) -> bool {
        self.pairs_in
            == self.pairs_merged
                + self.pairs_joined
                + self.pairs_dropped_short
                + self.pairs_dropped_overlap
                + self.pairs_dropped_n
                + self.pairs_dropped_ee
    }
}

fn revcomp(s: &[u8]) -> Vec<u8> {
    s.iter()
        .rev()
        .map(|&b| match b {
            b'A' => b'T',
            b'C' => b'G',
            b'G' => b'C',
            b'T' => b'A',
            x => x,
        })
        .collect()
}

/// Offset `o` where `f[o..]` matches the start of `r`, longest overlap first. Overlaps of at
/// least TOLERANT_OVERLAP bases may differ at 2% of positions; shorter ones must match exactly.
/// Longest-first matters: AT-rich sequence often has short matches that aren't the real overlap.
fn find_overlap(f: &[u8], r: &[u8]) -> Option<usize> {
    (0..=f.len().saturating_sub(MIN_OVERLAP)).find(|&o| {
        let n = (f.len() - o).min(r.len());
        let allowed = if n >= TOLERANT_OVERLAP {
            ((n as f64) * 0.02).ceil() as usize
        } else {
            0
        };
        n >= MIN_OVERLAP
            && f[o..o + n]
                .iter()
                .zip(&r[..n])
                .filter(|(a, b)| a != b)
                .count()
                <= allowed
    })
}

/// A position where the two reads of a pair disagree.
#[derive(Clone, Debug, PartialEq)]
struct Disagreement {
    /// Position in the merged sequence.
    pos: usize,
    f_base: u8,
    r_base: u8,
    /// Phred qualities (mean over the unique read's copies).
    f_qual: f32,
    r_qual: f32,
}

/// A merged read pair.
struct Merged {
    seq: Vec<u8>,
    dz: Vec<Disagreement>,
    /// Where the reverse read starts in `seq`, and how many bases both reads cover from there.
    start: usize,
    overlap: usize,
    /// Overlap-aware expected errors of the merged sequence (rules at `overlap_base`).
    ee: f64,
    /// An `N` that neither mate resolves.
    unresolved_n: bool,
}

/// Overlap-aware expected errors and N rules (spec §C4), per merged position:
///
/// | region | EE contribution | `N` |
/// |---|---|---|
/// | one read only | `p(q)` | unresolved |
/// | overlap, bases agree | `p(fq)·p(rq)/3` (both wrong, to the same base) | — |
/// | overlap, bases disagree | `min(p(fq), p(rq))` | — |
/// | overlap, one `N` | `p(q)` of the other read, whose base is emitted | resolved |
/// | overlap, both `N` | 0 | unresolved |
///
/// Qualities are the dereplicated unique read's mean Phred, so EE is evaluated per unique
/// (forward, reverse) pair, not per read, and a mean of Phred values understates the mean error
/// probability (Jensen). That is the price of filtering after dereplication.
fn overlap_base(a: u8, qa: f32, b: u8, qb: f32) -> (u8, f64, bool) {
    match (a == b'N', b == b'N') {
        (true, true) => (b'N', 0.0, true),
        (true, false) => (b, error_prob(qb), false),
        (false, true) => (a, error_prob(qa), false),
        (false, false) if a == b => (a, error_prob(qa) * error_prob(qb) / 3.0, false),
        (false, false) => (if qa >= qb { a } else { b }, error_prob(qa).min(error_prob(qb)), false),
    }
}

/// EE and unresolved-`N` contribution of bases read once.
fn single_coverage(seq: &[u8], qual: &[f32], ee: &mut f64, unresolved_n: &mut bool) {
    for (&b, &q) in seq.iter().zip(qual) {
        *ee += error_prob(q);
        *unresolved_n |= b == b'N';
    }
}

/// Merges one read pair. `r` and `rq` are the reverse read already reverse-complemented.
/// `start` is where `r` is expected to begin in the merged sequence. Tries shifts for indels,
/// smallest first, and keeps the one with the fewest disagreements (an `N` disagrees with
/// nothing). At disagreements the merged sequence takes the higher-quality base; `resolve` may
/// change that choice later.
fn merge_pair(f: &[u8], fq: &[f32], r: &[u8], rq: &[f32], start: isize) -> Option<Merged> {
    let mut best: Option<(usize, usize, usize)> = None; // (disagreements, overlap, start)
    for d in std::iter::once(0).chain((1..=MAX_SHIFT).flat_map(|k| [k, -k])) {
        let s = start + d;
        if s < 0 || s as usize >= f.len() {
            continue;
        }
        let s = s as usize;
        let ov = (f.len() - s).min(r.len());
        if ov < MIN_OVERLAP || (d.abs() > SMALL_SHIFT && ov < TOLERANT_OVERLAP) {
            continue;
        }
        let dis = (0..ov)
            .filter(|&j| f[s + j] != r[j] && f[s + j] != b'N' && r[j] != b'N')
            .count();
        if best.map_or(true, |(b, _, _)| dis < b) {
            best = Some((dis, ov, s));
            if dis == 0 {
                break;
            }
        }
    }
    let (dis, ov, s) = best?;
    if dis as f64 > MAX_DISAGREE * ov as f64 {
        return None;
    }
    let (mut ee, mut unresolved_n) = (0f64, false);
    let mut m = f[..s].to_vec();
    single_coverage(&f[..s], &fq[..s], &mut ee, &mut unresolved_n);
    let mut dz = Vec::with_capacity(dis);
    for j in 0..ov {
        let (a, b) = (f[s + j], r[j]);
        let (base, e, n) = overlap_base(a, fq[s + j], b, rq[j]);
        if a != b && a != b'N' && b != b'N' {
            dz.push(Disagreement {
                pos: s + j,
                f_base: a,
                r_base: b,
                f_qual: fq[s + j],
                r_qual: rq[j],
            });
        }
        m.push(base);
        ee += e;
        unresolved_n |= n;
    }
    m.extend_from_slice(&r[ov..]);
    single_coverage(&r[ov..], &rq[ov..], &mut ee, &mut unresolved_n);
    if s + ov < f.len() {
        m.extend_from_slice(&f[s + ov..]);
        single_coverage(&f[s + ov..], &fq[s + ov..], &mut ee, &mut unresolved_n);
    }
    Some(Merged { seq: m, dz, start: s, overlap: ov, ee, unresolved_n })
}

/// Joins a non-overlapping pair from the first SEGMENT bases of each read, with the spacer
/// between them (caller checks both reads are at least SEGMENT long). EE and `N`s count only
/// over the 200 read bases; spacer `N`s are neither.
fn join_pair(f: &[u8], fq: &[f32], r: &[u8], rq: &[f32]) -> Merged {
    let rs = r.len() - SEGMENT;
    let (mut ee, mut unresolved_n) = (0f64, false);
    single_coverage(&f[..SEGMENT], &fq[..SEGMENT], &mut ee, &mut unresolved_n);
    single_coverage(&r[rs..], &rq[rs..], &mut ee, &mut unresolved_n);
    Merged {
        seq: [&f[..SEGMENT], SPACER, &r[rs..]].concat(),
        dz: Vec::new(),
        start: SEGMENT,
        overlap: 0,
        ee,
        unresolved_n,
    }
}

fn error_prob(q: f32) -> f64 {
    10f64.powf(-(q.clamp(2.0, 41.0) as f64) / 10.0)
}

/// Chooses the bases at a pair's disagreements. One of the two reads has an error at each, so
/// the molecule is one of 2^k sequences. Each candidate scores
///   ln(pairs that agree on it, + 0.5) + Σ ln P(the chosen read is right and the other wrong)
/// so a disagreement resolves to a haplotype that full-agreement pairs support, unless the
/// qualities say clearly otherwise. Quality alone picks the error base ~40% of the time.
fn resolve(seq: &mut [u8], dz: &[Disagreement], agreeing: &HashMap<Vec<u8>, u64>) {
    if dz.is_empty() || dz.len() > MAX_RESOLVE {
        return;
    }
    let mut cand = seq.to_vec();
    let mut best = (f64::NEG_INFINITY, 0usize);
    for mask in 0..(1usize << dz.len()) {
        let mut score = 0.0;
        for (i, d) in dz.iter().enumerate() {
            let (pf, pr) = (error_prob(d.f_qual), error_prob(d.r_qual));
            if mask >> i & 1 == 0 {
                cand[d.pos] = d.f_base;
                score += (1.0 - pf).ln() + (pr / 3.0).ln();
            } else {
                cand[d.pos] = d.r_base;
                score += (1.0 - pr).ln() + (pf / 3.0).ln();
            }
        }
        score += (*agreeing.get(&cand).unwrap_or(&0) as f64 + 0.5).ln();
        if score > best.0 {
            best = (score, mask);
        }
    }
    for (i, d) in dz.iter().enumerate() {
        seq[d.pos] = if best.1 >> i & 1 == 0 {
            d.f_base
        } else {
            d.r_base
        };
    }
}

/// Pass 1 for one amplicon: merge pairs and dereplicate.
///
/// With `ref_len` (the panel's insert length), each pair is placed where its reverse read would
/// start in an insert of that length, and pairs whose reads are too short to overlap there are
/// joined with the spacer. Without it, the overlap comes from the sample's most common read pair.
///
/// Each unique pair is then kept, or dropped and counted by reason, in this order: too short to
/// reach the overlap (or to join), merge failed, an unresolved `N`, expected errors above
/// `params.max_ee` (see `overlap_base`).
pub fn evidence(locus: &str, a: &StoredAmplicon, ref_len: Option<usize>, params: &Pass1Params) -> LocusEvidence {
    let mut ev = LocusEvidence::new(locus, ref_len);
    // Where every reverse read ends in the merged sequence, or None if reads don't overlap.
    let end: Option<usize> = match ref_len {
        Some(l) => Some(l),
        None => {
            // The overlap comes from the most common read pair: one molecule, so in a mixture
            // both reads are from the same strain (the most common forward and reverse reads
            // need not be).
            let Some(&(pf, pr, _)) = a.pairs.iter().max_by_key(|&&(f, r, c)| (c, std::cmp::Reverse((f, r)))) else {
                return ev;
            };
            let rcm = revcomp(&a.r_seqs[pr as usize]);
            find_overlap(&a.f_seqs[pf as usize], &rcm).map(|o| o + rcm.len())
        }
    };
    let rcs: Vec<Vec<u8>> = a.r_seqs.iter().map(|r| revcomp(r)).collect();
    let rqs: Vec<Vec<f32>> = a.r_quals.iter().map(|q| q.iter().rev().copied().collect()).collect();

    // Whether the locus overlaps is decided once, by the majority of its read pairs: a pair
    // trimmed too short to reach the overlap at an overlapping locus is dropped, not joined
    // (joining made a spurious spacer haplotype at ~1% on NextSeq 2000, where poly-G trimming
    // shortens some reads). At a non-overlapping locus every pair is joined.
    let can = |fi: usize, ri: usize| end.is_some_and(|e| a.f_seqs[fi].len() + rcs[ri].len() >= e + MIN_OVERLAP);
    let (n_can, n_all) = a.pairs.iter().fold((0u64, 0u64), |(x, y), &(fi, ri, c)| {
        (x + if can(fi as usize, ri as usize) { c as u64 } else { 0 }, y + c as u64)
    });
    let locus_overlaps = 2 * n_can >= n_all && n_can > 0;

    // Merge every pair, then resolve disagreements against the pairs that agree throughout.
    let mut merged: Vec<(Merged, u64)> = Vec::with_capacity(a.pairs.len());
    let mut agreeing: HashMap<Vec<u8>, u64> = HashMap::new();
    for &(fi, ri, c) in &a.pairs {
        let (fi, ri, c) = (fi as usize, ri as usize, c as u64);
        ev.pairs_in += c;
        let (f, r) = (&a.f_seqs[fi], &rcs[ri]);
        if locus_overlaps && !can(fi, ri) {
            ev.pairs_dropped_short += c;
            continue;
        }
        let m = if locus_overlaps {
            let start = end.unwrap() as isize - r.len() as isize;
            match merge_pair(f, &a.f_quals[fi], r, &rqs[ri], start) {
                Some(m) => m,
                None => {
                    ev.pairs_dropped_overlap += c;
                    continue;
                }
            }
        } else {
            if f.len() < SEGMENT || r.len() < SEGMENT {
                ev.pairs_dropped_short += c;
                continue;
            }
            join_pair(f, &a.f_quals[fi], r, &rqs[ri])
        };
        if m.unresolved_n {
            ev.pairs_dropped_n += c;
            continue;
        }
        if m.ee > params.max_ee {
            ev.pairs_dropped_ee += c;
            continue;
        }
        if locus_overlaps {
            ev.pairs_merged += c;
        } else {
            ev.pairs_joined += c;
        }
        if m.dz.is_empty() {
            *agreeing.entry(m.seq.clone()).or_insert(0) += c;
        }
        merged.push((m, c));
    }
    ev.overlapping = ev.pairs_merged > 0;
    let hasher = hashbrown::DefaultHashBuilder::default();
    let hash_seq = |s: &[u8]| std::hash::BuildHasher::hash_one(&hasher, s);
    let mut index: HashTable<usize> = HashTable::new();
    for (mut m, c) in merged {
        resolve(&mut m.seq, &m.dz, &agreeing);
        let h_val = hash_seq(&m.seq);
        let k = if let Some(&k) = index.find(h_val, |&idx| ev.haplotypes[idx].seq == m.seq) {
            k
        } else {
            let k = ev.haplotypes.len();
            ev.haplotypes.push(Haplotype {
                seq: m.seq,
                reads: 0,
                pairs_with_disagreement: 0,
                spans: Spans::Empty,
                disagreements: Disagreements::default(),
            });
            index.insert_unique(h_val, k, |&idx| hash_seq(&ev.haplotypes[idx].seq));
            k
        };
        let h = &mut ev.haplotypes[k];
        h.reads += c;
        let span = if m.overlap == 0 { (m.start as u32, m.start as u32) } else { (m.start as u32, (m.start + m.overlap) as u32) };
        h.spans.add(span, c);
        if !m.dz.is_empty() {
            h.pairs_with_disagreement += c;
            for d in &m.dz {
                h.disagreements.add((d.pos as u32, d.f_base, d.r_base, h.seq[d.pos]), c);
            }
        }
    }
    ev.haplotypes.sort_by(|x, y| y.reads.cmp(&x.reads).then(x.seq.cmp(&y.seq)));
    ev
}

/// Pass 2 placeholder: keep haplotypes with at least `min_reads` read pairs and `min_share` of
/// the locus. Not a caller; a baseline that shows what merging pairs alone does.
fn decide(ev: &LocusEvidence, opts: &Options) -> Vec<usize> {
    let total: u64 = ev.haplotypes.iter().map(|h| h.reads).sum();
    ev.haplotypes
        .iter()
        .enumerate()
        .filter(|(_, h)| h.reads >= opts.min_reads && h.reads as f64 >= opts.min_share * total as f64)
        .map(|(k, _)| k)
        .collect()
}

/// Loads the panel (amplicon_info plus optional reference FASTA) for a CLI command and prints its
/// `consistency_warnings` to stderr.
pub fn load_panel(amplicon_info: &Path, reference: Option<&Path>) -> Result<crate::panel::Panel> {
    let mut panel = crate::panel::Panel::from_path(amplicon_info)?;
    if let Some(r) = reference {
        panel = panel.with_reference_path(r)?;
    }
    for w in panel.consistency_warnings() {
        eprintln!("warning: {w}");
    }
    Ok(panel)
}

/// Target names and expected insert lengths (§C5) for Pass 1 from a derep store.
fn panel_targets(amplicon_info: &Path, reference: Option<&Path>) -> Result<(HashSet<String>, HashMap<String, usize>)> {
    let panel = load_panel(amplicon_info, reference)?;
    let targets = panel.targets.iter().map(|t| t.name.clone()).collect();
    Ok((targets, panel.ref_lens()))
}

/// The derep directory's parent's name (…/<run>/derep), else the directory's own name.
fn default_run_name(derep_dir: &Path) -> String {
    let abs = fs::canonicalize(derep_dir).unwrap_or_else(|_| derep_dir.to_path_buf());
    let name = |p: &Path| p.file_name().and_then(|n| n.to_str()).map(str::to_string);
    match name(&abs).as_deref() {
        Some("derep") => abs.parent().and_then(name).unwrap_or_else(|| "run".into()),
        Some(n) => n.to_string(),
        None => "run".into(),
    }
}

fn samples(dir: &Path) -> Result<Vec<String>> {
    let mut out: Vec<String> = fs::read_dir(dir)?
        .filter_map(|e| {
            e.ok()?
                .file_name()
                .to_str()?
                .strip_suffix(".derep.tsv")
                .map(str::to_string)
        })
        .collect();
    out.sort();
    Ok(out)
}

/// What Pass 1 needs besides the reads: each locus's expected insert length and the filters.
#[derive(Clone, Copy)]
struct Pass1Ctx<'a> {
    ref_lens: &'a HashMap<String, usize>,
    params: Pass1Params,
}

fn sample_evidence(dir: &Path, sample: &str, targets: &HashSet<String>, p1: Pass1Ctx<'_>) -> Result<Vec<LocusEvidence>> {
    let suffix = format!("_{sample}_trimmed");
    let mut out = Vec::new();
    store::for_each_amplicon(dir, sample, |a| {
        let Some(locus) = a.name.strip_suffix(&suffix) else {
            return Ok(());
        };
        if !targets.contains(locus) {
            return Ok(());
        }
        out.push(evidence(locus, &a, p1.ref_lens.get(locus).copied(), &p1.params));
        Ok(())
    })?;
    out.sort_by(|x, y| x.locus.cmp(&y.locus));
    Ok(out)
}

fn write_evidence(dir: &Path, sample: &str, ev: &[LocusEvidence]) -> Result<()> {
    fs::create_dir_all(dir)?;
    let mut s = String::from(
        "locus\toverlapping\tpairs_in\tpairs_merged\tpairs_joined\tpairs_dropped_short\tpairs_dropped_overlap\tpairs_dropped_n\tpairs_dropped_ee\thaplotype\treads\tpairs_with_disagreement\n",
    );
    for l in ev {
        for h in &l.haplotypes {
            writeln!(
                s,
                "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                l.locus,
                l.overlapping,
                l.pairs_in,
                l.pairs_merged,
                l.pairs_joined,
                l.pairs_dropped_short,
                l.pairs_dropped_overlap,
                l.pairs_dropped_n,
                l.pairs_dropped_ee,
                String::from_utf8_lossy(&h.seq),
                h.reads,
                h.pairs_with_disagreement
            )?;
        }
    }
    fs::write(dir.join(format!("{sample}.evidence.tsv")), s)?;
    Ok(())
}

fn load_evidence(
    derep_dir: Option<&Path>,
    from_level1: Option<&Path>,
    amplicon_info: Option<&Path>,
    reference: Option<&Path>,
    run_name: Option<&str>,
    threads: usize,
    params: Pass1Params,
) -> Result<(String, Vec<String>, Vec<Vec<LocusEvidence>>)> {
    match (derep_dir, from_level1) {
        (_, Some(l1)) => {
            #[cfg(feature = "native")]
            {
                let run = run_name.context("--from-level1 needs --run-name")?;
                let (names, results) = crate::level1::read(l1, run)?;
                Ok((run.to_string(), names, results))
            }
            #[cfg(not(feature = "native"))]
            {
                let _ = (l1, run_name);
                anyhow::bail!("--from-level1 requires the `native` feature (Parquet support)")
            }
        }
        (Some(derep_dir), None) => {
            let (targets, ref_lens) =
                panel_targets(amplicon_info.context("--derep-dir needs --amplicon-info")?, reference)?;
            let p1 = Pass1Ctx { ref_lens: &ref_lens, params };
            let names = samples(derep_dir)?;
            let threads = threads.max(1);
            let results: Vec<Result<Vec<LocusEvidence>>> = {
                #[cfg(not(target_arch = "wasm32"))]
                {
                    std::thread::scope(|scope| {
                        let chunks: Vec<Vec<(usize, &String)>> = (0..threads)
                            .map(|t| names.iter().enumerate().filter(|(i, _)| i % threads == t).collect())
                            .collect();
                        let handles: Vec<_> = chunks
                            .into_iter()
                            .map(|chunk| {
                                let (dir, targets) = (derep_dir, &targets);
                                scope.spawn(move || {
                                    chunk
                                        .into_iter()
                                        .map(|(i, s)| (i, sample_evidence(dir, s, targets, p1)))
                                        .collect::<Vec<_>>()
                                })
                            })
                            .collect();
                        let mut all: Vec<(usize, Result<Vec<LocusEvidence>>)> =
                            handles.into_iter().flat_map(|h| h.join().unwrap()).collect();
                        all.sort_by_key(|(i, _)| *i);
                        all.into_iter().map(|(_, r)| r).collect()
                    })
                }
                #[cfg(target_arch = "wasm32")]
                {
                    let _ = threads;
                    names.iter().map(|s| sample_evidence(derep_dir, s, &targets, p1)).collect()
                }
            };
            let run = run_name.map(str::to_string).unwrap_or_else(|| default_run_name(derep_dir));
            Ok((run, names, results.into_iter().collect::<Result<_>>()?))
        }
        (None, None) => anyhow::bail!("give --derep-dir or --from-level1"),
    }
}

/// Processes `names` from `derep_dir` in parallel with a strictly bounded in-flight window
/// (`<= max(2 * threads, 4)` samples), invoking `on_sample(sample, ev)` strictly in `names` order.
fn stream_derep_ordered<F>(
    derep_dir: &Path,
    names: &[String],
    targets: &HashSet<String>,
    p1: Pass1Ctx<'_>,
    threads: usize,
    mut on_sample: F,
) -> Result<()>
where
    F: FnMut(&str, Vec<LocusEvidence>) -> Result<()>,
{
    #[cfg(not(target_arch = "wasm32"))]
    {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Condvar, Mutex};

        let threads = threads.max(1).min(names.len().max(1));
        if threads == 1 {
            for s in names {
                let ev = sample_evidence(derep_dir, s, targets, p1)?;
                on_sample(s, ev)?;
            }
            return Ok(());
        }

        let max_in_flight = (threads * 2).max(4);
        let next_idx = AtomicUsize::new(0);
        struct Shared {
            next_to_write: usize,
            ready: BTreeMap<usize, Result<Vec<LocusEvidence>>>,
            abort: bool,
        }
        struct AbortGuard<'a>(&'a Mutex<Shared>, &'a Condvar);
        impl Drop for AbortGuard<'_> {
            fn drop(&mut self) {
                let mut st = self.0.lock().unwrap_or_else(|e| e.into_inner());
                st.abort = true;
                self.1.notify_all();
            }
        }
        let shared = Mutex::new(Shared { next_to_write: 0, ready: BTreeMap::new(), abort: false });
        let cv_space = Condvar::new();
        let cv_ready = Condvar::new();

        std::thread::scope(|scope| -> Result<()> {
            for _ in 0..threads {
                let (next_idx, shared, cv_space, cv_ready) = (&next_idx, &shared, &cv_space, &cv_ready);
                scope.spawn(move || loop {
                    let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                    if idx >= names.len() {
                        break;
                    }
                    {
                        let mut st = shared.lock().unwrap_or_else(|e| e.into_inner());
                        while !st.abort && idx >= st.next_to_write + max_in_flight {
                            st = cv_space.wait(st).unwrap_or_else(|e| e.into_inner());
                        }
                        if st.abort {
                            break;
                        }
                    }
                    let res = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        sample_evidence(derep_dir, &names[idx], targets, p1)
                    })) {
                        Ok(r) => r,
                        Err(payload) => {
                            let msg = payload
                                .downcast_ref::<&str>()
                                .copied()
                                .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
                                .unwrap_or("unknown panic");
                            Err(anyhow::anyhow!("worker panicked on sample {}: {msg}", names[idx]))
                        }
                    };
                    let mut st = shared.lock().unwrap_or_else(|e| e.into_inner());
                    if st.abort {
                        break;
                    }
                    let is_err = res.is_err();
                    st.ready.insert(idx, res);
                    if is_err {
                        st.abort = true;
                        cv_space.notify_all();
                    }
                    cv_ready.notify_one();
                    if is_err {
                        break;
                    }
                });
            }

            let _guard = AbortGuard(&shared, &cv_space);
            let mut err: Option<anyhow::Error> = None;
            for expected in 0..names.len() {
                let res = {
                    let mut st = shared.lock().unwrap_or_else(|e| e.into_inner());
                    while !st.ready.contains_key(&expected) && !st.abort {
                        st = cv_ready.wait(st).unwrap_or_else(|e| e.into_inner());
                    }
                    if let Some(item) = st.ready.remove(&expected) {
                        st.next_to_write = expected + 1;
                        cv_space.notify_all();
                        item
                    } else {
                        // A worker aborted on a later index; surface its error cleanly.
                        let worker_err = st
                            .ready
                            .values()
                            .find_map(|r| r.as_ref().err().map(|e| anyhow::anyhow!("{e:#}")))
                            .unwrap_or_else(|| anyhow::anyhow!("pass-1 worker aborted unexpectedly"));
                        Err(worker_err)
                    }
                };
                match res.and_then(|ev| on_sample(&names[expected], ev)) {
                    Ok(()) => {}
                    Err(e) => {
                        let mut st = shared.lock().unwrap_or_else(|e| e.into_inner());
                        st.abort = true;
                        cv_space.notify_all();
                        err = Some(e);
                        break;
                    }
                }
            }
            match err {
                Some(e) => Err(e),
                None => Ok(()),
            }
        })
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = threads;
        for s in names {
            let ev = sample_evidence(derep_dir, s, targets, p1)?;
            on_sample(s, ev)?;
        }
        Ok(())
    }
}

#[cfg(feature = "native")]
fn calibrate_from_level1(
    l1: &Path,
    run: &str,
    min_parent: u64,
    wanted: Option<&HashSet<String>>,
    threads: usize,
) -> Result<crate::pass2::Calibration> {
    let mut cb = crate::pass2::CalibrationBuilder::new(run.to_string(), min_parent);
    crate::level1::for_each_major_haplotype(l1, run, min_parent, wanted, |_, loc, seq, reads| {
        cb.observe_major(loc, seq, reads);
    })?;
    cb.begin_counts();
    let chunk_size = (threads.max(1) * 2).max(4);
    let mut reader = crate::level1::SampleReader::open_filtered(l1, run, wanted.cloned())?;
    loop {
        let chunk = reader.next_chunk(chunk_size)?;
        if chunk.is_empty() {
            break;
        }
        let batch_ev: Vec<Vec<LocusEvidence>> = chunk.into_iter().map(|(_, ev)| ev).collect();
        cb.observe_counts_batch(&batch_ev, threads);
    }
    Ok(cb.finish())
}

/// `twain calibrate-run`: fits the run-level error model and writes it to a pinned file (R7).
pub fn calibrate_run(opts: &CalibrateOptions) -> Result<()> {
    let (run, cal) = match (opts.derep_dir.as_deref(), opts.from_level1.as_deref()) {
        (_, Some(l1)) => {
            #[cfg(feature = "native")]
            {
                let run = opts.run_name.as_deref().context("--from-level1 needs --run-name")?;
                let cal = calibrate_from_level1(l1, run, opts.min_parent, None, opts.threads)?;
                (run.to_string(), cal)
            }
            #[cfg(not(feature = "native"))]
            {
                let _ = l1;
                anyhow::bail!("--from-level1 requires the `native` feature (Parquet support)")
            }
        }
        (Some(derep_dir), None) => {
            let (targets, ref_lens) = panel_targets(
                opts.amplicon_info.as_deref().context("--derep-dir needs --amplicon-info")?,
                opts.reference.as_deref(),
            )?;
            let p1 = Pass1Ctx { ref_lens: &ref_lens, params: Pass1Params { max_ee: opts.max_ee } };
            let names = samples(derep_dir)?;
            let run = opts.run_name.clone().unwrap_or_else(|| default_run_name(derep_dir));
            let mut cb = crate::pass2::CalibrationBuilder::new(run.clone(), opts.min_parent);
            stream_derep_ordered(derep_dir, &names, &targets, p1, opts.threads, |_, ev| {
                cb.observe_majors(&ev);
                Ok(())
            })?;
            cb.begin_counts();
            let chunk_size = (opts.threads.max(1) * 2).max(4);
            let mut buf: Vec<Vec<LocusEvidence>> = Vec::with_capacity(chunk_size);
            stream_derep_ordered(derep_dir, &names, &targets, p1, opts.threads, |_, ev| {
                buf.push(ev);
                if buf.len() >= chunk_size {
                    cb.observe_counts_batch(&buf, opts.threads);
                    buf.clear();
                }
                Ok(())
            })?;
            if !buf.is_empty() {
                cb.observe_counts_batch(&buf, opts.threads);
            }
            (run, cb.finish())
        }
        (None, None) => anyhow::bail!("give --derep-dir or --from-level1"),
    };
    cal.write(&opts.out)?;
    eprintln!(
        "calibrated run {run} ({} samples, hash {}) -> {}",
        cal.n_samples,
        cal.content_hash,
        opts.out.display()
    );
    Ok(())
}

fn write_cluster_rows<W: std::io::Write>(
    w: &mut W,
    sample: &str,
    ev: &[LocusEvidence],
    chosen: &[Vec<usize>],
    allele_ids: &mut HashMap<(String, Vec<u8>), String>,
    per_locus: &mut HashMap<String, usize>,
) -> Result<()> {
    for (l, idx) in ev.iter().zip(chosen) {
        let calls: Vec<&Haplotype> = idx.iter().map(|&k| &l.haplotypes[k]).collect();
        let total: u64 = calls.iter().map(|h| h.reads).sum();
        for h in &calls {
            let id = allele_ids
                .entry((l.locus.clone(), h.seq.clone()))
                .or_insert_with(|| {
                    let n = per_locus.entry(l.locus.clone()).or_insert(0);
                    *n += 1;
                    format!("{}.{}", l.locus, n)
                });
            writeln!(
                w,
                "{sample}\t{}\t{}\t{}\t{id}\t{}\t{}",
                l.locus,
                String::from_utf8_lossy(&h.seq),
                h.reads,
                h.reads as f64 / total as f64,
                calls.len()
            )?;
        }
    }
    Ok(())
}

#[cfg(feature = "native")]
fn build_call_level1_provenance(opts: &Options, run: &str) -> Result<Level1Provenance> {
    Ok(Level1Provenance {
        schema_version: PROVENANCE_SCHEMA_VERSION,
        command: "call".to_string(),
        twain: BuildInfo::current(true),
        run: run.to_string(),
        source: "derep".to_string(),
        inputs: Level1InputsProvenance {
            amplicon_info: FileDigest::from_path(&opts.amplicon_info)?,
            reference: opts.reference.as_deref().map(FileDigest::from_path).transpose()?,
        },
        params: None,
        pass1: Some(Pass1ParamsProvenance { max_ee: opts.max_ee }),
    })
}

fn write_call_provenance(opts: &Options, run: &str, calibration: Option<CalibrationRef>) -> Result<()> {
    let samples_filter = if opts.samples.is_empty() {
        None
    } else {
        let mut v = opts.samples.clone();
        v.sort();
        v.dedup();
        Some(v)
    };
    let amplicon_info = if opts.amplicon_info.exists() {
        Some(FileDigest::from_path(&opts.amplicon_info)?)
    } else {
        None
    };
    let prov = CallProvenance {
        schema_version: PROVENANCE_SCHEMA_VERSION,
        command: "call".to_string(),
        twain: BuildInfo::current(true),
        run: run.to_string(),
        inputs: CallInputsProvenance {
            source: if opts.from_level1.is_some() { "level1" } else { "derep" }.to_string(),
            amplicon_info,
            reference: opts.reference.as_deref().map(FileDigest::from_path).transpose()?,
            samples_filter,
            densities: opts.densities_path.as_deref().map(FileDigest::from_path).transpose()?,
            calibration,
            db: opts.db_ref.clone(),
        },
        params: CallParamsProvenance {
            mode: if opts.model.is_some() { "model" } else { "threshold" }.to_string(),
            min_reads: opts.min_reads,
            min_share: opts.min_share,
            model: opts.model.as_ref().map(ModelParamsProvenance::from),
            contamination: opts.contamination.as_ref().map(ContamParamsProvenance::from),
        },
    };
    provenance::write_json(&opts.out.with_file_name("call.provenance.json"), &prov)
}

/// Streaming Pass 1 from `--derep-dir`: processes samples in parallel with bounded in-flight RAM,
/// streaming Level-1 Parquet and (when `write_placeholder`) `dada2.clusters.txt` in sorted sample
/// order, dropping each sample's `LocusEvidence` immediately. Returns `(run_name, all_sample_names)`.
fn run_derep_pass1_streaming(opts: &Options, derep_dir: &Path, write_placeholder: bool) -> Result<(String, Vec<String>)> {
    let (targets, ref_lens) = panel_targets(&opts.amplicon_info, opts.reference.as_deref())?;
    let p1 = Pass1Ctx { ref_lens: &ref_lens, params: Pass1Params { max_ee: opts.max_ee } };
    let mut names = samples(derep_dir)?;
    let run = opts.run_name.clone().unwrap_or_else(|| default_run_name(derep_dir));
    let wanted: Option<HashSet<String>> = (!opts.samples.is_empty()).then(|| opts.samples.iter().cloned().collect());

    if let Some(w) = &wanted {
        for req in &opts.samples {
            if !names.iter().any(|n| n == req) {
                anyhow::bail!("--sample {req} not found in run {run}");
            }
        }
        // Only filter before Pass 1 when not writing a full run's Level-1 partition.
        if opts.level1_dir.is_none() {
            names.retain(|n| w.contains(n));
        }
    }

    #[cfg(feature = "native")]
    let mut l1_writer = match &opts.level1_dir {
        Some(dir) => {
            let prov = build_call_level1_provenance(opts, &run)?;
            Some(crate::level1::Level1Writer::create(dir, &run)?.with_provenance(prov))
        }
        None => None,
    };

    let tmp_out = write_placeholder.then(|| {
        let mut p = opts.out.as_os_str().to_os_string();
        p.push(format!(".tmp.{}", std::process::id()));
        PathBuf::from(p)
    });
    let mut out_w = match &tmp_out {
        Some(p) => {
            let mut w = BufWriter::with_capacity(256 * 1024, File::create(p)?);
            w.write_all(CLUSTERS_HEADER.as_bytes())?;
            Some(w)
        }
        None => None,
    };
    let mut allele_ids: HashMap<(String, Vec<u8>), String> = HashMap::new();
    let mut per_locus: HashMap<String, usize> = HashMap::new();

    let stream_res = stream_derep_ordered(derep_dir, &names, &targets, p1, opts.threads, |sample, ev| {
        #[cfg(feature = "native")]
        if let Some(w) = &mut l1_writer {
            w.write_sample(sample, &ev)?;
        }
        if write_placeholder && wanted.as_ref().map_or(true, |w| w.contains(sample)) {
            if let Some(dir) = &opts.evidence_dir {
                write_evidence(dir, sample, &ev)?;
            }
            let chosen: Vec<Vec<usize>> = ev.iter().map(|l| decide(l, opts)).collect();
            if let Some(w) = &mut out_w {
                write_cluster_rows(w, sample, &ev, &chosen, &mut allele_ids, &mut per_locus)?;
            }
        }
        Ok(())
    });
    if let Err(e) = stream_res {
        drop(out_w);
        if let Some(p) = &tmp_out {
            let _ = fs::remove_file(p);
        }
        return Err(e);
    }

    #[cfg(feature = "native")]
    if let Some(w) = l1_writer {
        w.finish()?;
    }
    if let Some(mut w) = out_w {
        w.flush()?;
        drop(w);
        if let Some(p) = &tmp_out {
            fs::rename(p, &opts.out)?;
        }
        write_call_provenance(opts, &run, None)?;
    }
    Ok((run, names))
}

#[cfg(feature = "native")]
/// Wraps `level1::SampleReader` and optionally merges in any zero-locus samples from `all_names`
/// (sorted) so combined `--derep-dir --level1-dir --model` runs preserve empty samples identically
/// to in-memory `load_evidence`.
struct MergedSampleStream {
    reader: crate::level1::SampleReader,
    pending: Option<(String, Vec<LocusEvidence>)>,
    all_names: Option<Vec<String>>,
    all_idx: usize,
    wanted: Option<HashSet<String>>,
}

#[cfg(feature = "native")]
impl MergedSampleStream {
    fn open(l1: &Path, run: &str, wanted: Option<HashSet<String>>, all_names: Option<Vec<String>>) -> Result<Self> {
        let mut reader = crate::level1::SampleReader::open_filtered(l1, run, wanted.clone())?;
        let pending = reader.next_sample()?;
        Ok(Self { reader, pending, all_names, all_idx: 0, wanted })
    }

    fn next_sample(&mut self) -> Result<Option<(String, Vec<LocusEvidence>)>> {
        let Some(names) = &self.all_names else {
            let cur = self.pending.take();
            if cur.is_some() {
                self.pending = self.reader.next_sample()?;
            }
            return Ok(cur);
        };
        while self.all_idx < names.len() {
            let name = &names[self.all_idx];
            self.all_idx += 1;
            if self.wanted.as_ref().is_some_and(|w| !w.contains(name)) {
                continue;
            }
            if self.pending.as_ref().is_some_and(|(s, _)| s == name) {
                let cur = self.pending.take().unwrap();
                self.pending = self.reader.next_sample()?;
                return Ok(Some(cur));
            }
            return Ok(Some((name.clone(), Vec::new())));
        }
        Ok(None)
    }

    fn next_chunk(&mut self, limit: usize) -> Result<Vec<(String, Vec<LocusEvidence>)>> {
        let mut out = Vec::with_capacity(limit);
        for _ in 0..limit {
            match self.next_sample()? {
                Some(item) => out.push(item),
                None => break,
            }
        }
        Ok(out)
    }
}

#[cfg(feature = "native")]
fn run_from_level1_streaming(opts: &Options, l1: &Path, run: &str, all_names: Option<Vec<String>>) -> Result<()> {
    let wanted: Option<HashSet<String>> = (!opts.samples.is_empty()).then(|| opts.samples.iter().cloned().collect());
    // Validate requested `--sample` names before opening/truncating any output files.
    if !opts.samples.is_empty() {
        let available: HashSet<String> = match &all_names {
            Some(names) => names.iter().cloned().collect(),
            None => crate::level1::list_samples(l1, run, wanted.as_ref())?,
        };
        for w in &opts.samples {
            if !available.contains(w) {
                anyhow::bail!("--sample {w} not found in run {run}");
            }
        }
    }

    let Some(params) = &opts.model else {
        let mut out_w = BufWriter::with_capacity(256 * 1024, File::create(&opts.out)?);
        out_w.write_all(CLUSTERS_HEADER.as_bytes())?;
        let mut allele_ids: HashMap<(String, Vec<u8>), String> = HashMap::new();
        let mut per_locus: HashMap<String, usize> = HashMap::new();
        let mut stream = MergedSampleStream::open(l1, run, wanted, all_names)?;
        while let Some((sample, ev)) = stream.next_sample()? {
            if let Some(dir) = &opts.evidence_dir {
                write_evidence(dir, &sample, &ev)?;
            }
            let chosen: Vec<Vec<usize>> = ev.iter().map(|l| decide(l, opts)).collect();
            write_cluster_rows(&mut out_w, &sample, &ev, &chosen, &mut allele_ids, &mut per_locus)?;
        }
        out_w.flush()?;
        write_call_provenance(opts, run, None)?;
        return Ok(());
    };

    let threads = opts.threads.max(1);
    let (cal, loo) = match &opts.calibration {
        Some(path) => {
            let cal = crate::pass2::Calibration::read(path)?;
            let loo = !cal.run_name.is_empty() && cal.run_name == run;
            (cal, loo)
        }
        None => {
            let cal = calibrate_from_level1(l1, run, params.min_parent, wanted.as_ref(), threads)?;
            (cal, true)
        }
    };
    let site_rates = params.jackpot.as_ref().is_some_and(|j| j.site_rates);
    let ctx = crate::pass2::CalibratedContext::new(cal, loo, site_rates);

    let mut out_w = BufWriter::with_capacity(256 * 1024, File::create(&opts.out)?);
    out_w.write_all(CLUSTERS_HEADER.as_bytes())?;
    let mut cands_w = BufWriter::with_capacity(256 * 1024, File::create(opts.out.with_file_name("candidates.tsv"))?);
    cands_w.write_all(b"sample\tlocus\tasv\tpairs\tlocus_pairs\tlog10_tail\tlog10_odds\tedits\tgenomes\tcalled\n")?;
    let mut samples_w = BufWriter::with_capacity(64 * 1024, File::create(opts.out.with_file_name("samples.tsv"))?);
    samples_w.write_all(SAMPLES_HEADER.as_bytes())?;
    let mut genomes_w = if params.jackpot.is_some() {
        let mut w = BufWriter::with_capacity(64 * 1024, File::create(opts.out.with_file_name("genomes.tsv"))?);
        w.write_all(b"sample\tgenomes\tdamage\n")?;
        Some(w)
    } else {
        None
    };

    let mut contam_stream = opts.contamination.as_ref().map(|cp| {
        crate::contam::StreamingContam::new(crate::contam::Params {
            negative_patterns: cp.negative_patterns.clone(),
            default_rate: cp.default_rate,
            match_fraction: cp.match_fraction,
            rate_quantile: cp.rate_quantile,
            max_negative_fraction: cp.max_negative_fraction,
            plate_match: cp.plate_match,
        })
    });
    let mut direct_calls_w = if contam_stream.is_none() {
        let mut w = BufWriter::with_capacity(256 * 1024, File::create(opts.out.with_file_name("calls.tsv"))?);
        w.write_all(CALLS_HEADER.as_bytes())?;
        Some(w)
    } else {
        None
    };

    let mut allele_ids: HashMap<(String, Vec<u8>), String> = HashMap::new();
    let mut per_locus: HashMap<String, usize> = HashMap::new();
    let chunk_size = (threads * 2).max(4);
    let mut stream = MergedSampleStream::open(l1, run, wanted.clone(), all_names)?;

    loop {
        let chunk = stream.next_chunk(chunk_size)?;
        if chunk.is_empty() {
            break;
        }
        let called_chunk: Vec<crate::pass2::SampleCallResult> = {
            #[cfg(not(target_arch = "wasm32"))]
            if threads > 1 && chunk.len() > 1 {
                use std::sync::atomic::{AtomicUsize, Ordering};
                let next = AtomicUsize::new(0);
                let n = chunk.len();
                let mut pairs: Vec<(usize, crate::pass2::SampleCallResult)> = std::thread::scope(|scope| {
                    let (chunk, ctx, params, next) = (&chunk, &ctx, params, &next);
                    let handles: Vec<_> = (0..threads.min(n))
                        .map(|_| {
                            scope.spawn(move || {
                                let mut local = Vec::new();
                                loop {
                                    let i = next.fetch_add(1, Ordering::Relaxed);
                                    if i >= n {
                                        break;
                                    }
                                    let (name, ev) = &chunk[i];
                                    local.push((i, crate::pass2::call_sample_calibrated(ctx, ev, name, params)));
                                }
                                local
                            })
                        })
                        .collect();
                    handles.into_iter().flat_map(|h| h.join().unwrap()).collect()
                });
                pairs.sort_by_key(|(i, _)| *i);
                pairs.into_iter().map(|(_, r)| r).collect()
            } else {
                chunk
                    .iter()
                    .map(|(name, ev)| crate::pass2::call_sample_calibrated(&ctx, ev, name, params))
                    .collect()
            }
            #[cfg(target_arch = "wasm32")]
            {
                chunk
                    .iter()
                    .map(|(name, ev)| crate::pass2::call_sample_calibrated(&ctx, ev, name, params))
                    .collect()
            }
        };

        for ((sample, ev), res) in chunk.into_iter().zip(called_chunk) {
            let (prior, n, dmg) = (res.prior_genomes, res.genomes, res.damage);
            if let Some(w) = &mut genomes_w {
                writeln!(w, "{sample}\t{n:.1}\t{dmg:.2e}")?;
            }
            if let Some(dir) = &opts.evidence_dir {
                write_evidence(dir, &sample, &ev)?;
            }

            let mut loci_called = 0usize;
            let mut chosen: Vec<Vec<usize>> = Vec::with_capacity(ev.len());
            let mut contam_rows = Vec::new();

            for (li, (l, cs)) in ev.iter().zip(&res.candidates).enumerate() {
                let tot: u64 = l.haplotypes.iter().map(|h| h.reads).sum();
                let mut called_idx = Vec::new();
                for c in cs {
                    let h = &l.haplotypes[c.hap];
                    writeln!(
                        cands_w,
                        "{sample}\t{}\t{}\t{}\t{tot}\t{:.3}\t{:.3}\t{}\t{n:.1}\t{}",
                        l.locus,
                        String::from_utf8_lossy(&h.seq),
                        h.reads,
                        c.log10_tail,
                        c.log10_odds,
                        c.edits,
                        c.called as u8
                    )?;
                    if c.called {
                        let is_minor = !called_idx.is_empty();
                        called_idx.push(c.hap);
                        let share = h.reads as f64 / tot as f64;
                        let needs_prior = !c.log10_tail.is_nan() && c.log10_tail >= -params.log10p;
                        let exp_tpl = if n.is_finite() { format!("{:.2}", share * n) } else { "NA".to_string() };
                        let tail_s = if c.log10_tail.is_nan() { "major".to_string() } else { format!("{:.3}", c.log10_tail) };
                        let fl = c.flags.join(";");
                        if contam_stream.is_some() {
                            let prefix = format!(
                                "{sample}\t{}\t{}\t{}\t{share:.4}\t{tail_s}\t{:.3}\t{needs_prior}\t{exp_tpl}\t{:.2}\t{:.2e}\t{:.3}\t{:.2}",
                                l.locus,
                                String::from_utf8_lossy(&h.seq),
                                h.reads,
                                c.log10_odds,
                                c.scores.chimera_score,
                                c.scores.stutter_rate,
                                c.scores.damage_delta,
                                c.scores.single_read_ratio,
                            );
                            contam_rows.push((l.locus.clone(), h.seq.clone(), h.reads, li, c.hap, is_minor, prefix, fl));
                        } else if let Some(cw) = &mut direct_calls_w {
                            writeln!(
                                cw,
                                "{sample}\t{}\t{}\t{}\t{share:.4}\t{tail_s}\t{:.3}\t{needs_prior}\t{exp_tpl}\t{:.2}\t{:.2e}\t{:.3}\t{:.2}\tNA\tNA\t{fl}",
                                l.locus,
                                String::from_utf8_lossy(&h.seq),
                                h.reads,
                                c.log10_odds,
                                c.scores.chimera_score,
                                c.scores.stutter_rate,
                                c.scores.damage_delta,
                                c.scores.single_read_ratio,
                            )?;
                        }
                    }
                }
                loci_called += !called_idx.is_empty() as usize;
                chosen.push(called_idx);
            }

            let pairs: u64 = ev.iter().flat_map(|l| &l.haplotypes).map(|h| h.reads).sum();
            let prior_s = prior.map_or_else(|| "NA".to_string(), |p| format!("{p:.1}"));
            let det = if n.is_finite() { (1.0 / n).min(1.0) } else { f64::NAN };
            writeln!(samples_w, "{sample}\t{pairs}\t{loci_called}\t{prior_s}\t{n:.1}\t{dmg:.2e}\t{det:.4}")?;
            write_cluster_rows(&mut out_w, &sample, &ev, &chosen, &mut allele_ids, &mut per_locus)?;

            if let Some(sc) = &mut contam_stream {
                sc.observe_sample_rows(&sample, &ev, contam_rows);
            }
        }
    }

    out_w.flush()?;
    cands_w.flush()?;
    samples_w.flush()?;
    if let Some(mut w) = genomes_w {
        w.flush()?;
    }
    if let Some(mut w) = direct_calls_w {
        w.flush()?;
    }

    if let Some(mut sc) = contam_stream {
        crate::level1::for_each_haplotype_reads(l1, run, wanted.as_ref(), |_, locus, seq, pairs| {
            sc.observe_haplotype_total(locus, seq, pairs);
        })?;
        let mut calls_w = BufWriter::with_capacity(256 * 1024, File::create(opts.out.with_file_name("calls.tsv"))?);
        let mut flags_w = BufWriter::with_capacity(64 * 1024, File::create(opts.out.with_file_name("flags.tsv"))?);
        let mut contam_w = BufWriter::with_capacity(64 * 1024, File::create(opts.out.with_file_name("contamination.tsv"))?);
        sc.finish_to_writers(&mut calls_w, &mut flags_w, &mut contam_w)?;
        calls_w.flush()?;
        flags_w.flush()?;
        contam_w.flush()?;
    }

    write_call_provenance(opts, run, Some(ctx.calibration_ref(opts.calibration.is_some())))?;
    Ok(())
}

pub fn run(opts: &Options) -> Result<()> {
    // Fast streaming path 1: `--from-level1` (for `--model`, or placeholder without `--contamination`).
    #[cfg(feature = "native")]
    if let Some(l1) = opts.from_level1.as_deref() {
        if opts.model.is_some() || opts.contamination.is_none() {
            let run = opts.run_name.as_deref().context("--from-level1 needs --run-name")?;
            return run_from_level1_streaming(opts, l1, run, None);
        }
    }

    // Fast streaming path 2: `--derep-dir` without `--model` or `--contamination` (Stage 1 Pass 1 -> Level-1 Parquet).
    if let (Some(derep_dir), None, None) = (opts.derep_dir.as_deref(), &opts.model, &opts.contamination) {
        run_derep_pass1_streaming(opts, derep_dir, true)?;
        return Ok(());
    }

    // Fast streaming path 3: `--derep-dir` + `--level1-dir` + `--model` (stream Pass 1 to disk,
    // then stream Pass 2 back from the newly written Level-1 Parquet, preserving zero-locus samples).
    #[cfg(feature = "native")]
    if let (Some(derep_dir), Some(l1_dir), Some(_)) = (opts.derep_dir.as_deref(), opts.level1_dir.as_deref(), &opts.model) {
        let (run, all_names) = run_derep_pass1_streaming(opts, derep_dir, false)?;
        return run_from_level1_streaming(opts, l1_dir, &run, Some(all_names));
    }

    let (run, mut names, mut results) = load_evidence(
        opts.derep_dir.as_deref(),
        opts.from_level1.as_deref(),
        Some(opts.amplicon_info.as_path()),
        opts.reference.as_deref(),
        opts.run_name.as_deref(),
        opts.threads,
        Pass1Params { max_ee: opts.max_ee },
    )?;
    #[cfg(feature = "native")]
    if let (Some(dir), None) = (&opts.level1_dir, &opts.from_level1) {
        let prov = build_call_level1_provenance(opts, &run)?;
        crate::level1::write_with_provenance(dir, &run, &names, &results, Some(prov))?;
    }
    if !opts.samples.is_empty() {
        let wanted: std::collections::HashSet<&str> = opts.samples.iter().map(String::as_str).collect();
        let mut keep_names = Vec::new();
        let mut keep_results = Vec::new();
        for (n, ev) in names.into_iter().zip(results) {
            if wanted.contains(n.as_str()) {
                keep_names.push(n);
                keep_results.push(ev);
            }
        }
        for w in &opts.samples {
            if !keep_names.iter().any(|n| n == w) {
                anyhow::bail!("--sample {w} not found in run {run}");
            }
        }
        names = keep_names;
        results = keep_results;
    }
    let mut allele_ids: HashMap<(String, Vec<u8>), String> = HashMap::new();
    let mut per_locus: HashMap<String, usize> = HashMap::new();
    let mut out =
        String::from("sampleID\tlocus\tasv\treads\tallele\tnorm.reads.locus\tn.alleles\n");
    // Pass 2: indices of the called haplotypes, per sample and locus (and, with the model, the
    // evidence for every haplotype tested, written to candidates.tsv).
    let mut cands = String::from("sample\tlocus\tasv\tpairs\tlocus_pairs\tlog10_tail\tlog10_odds\tedits\tgenomes\tcalled\n");
    // With the model: per called haplotype (sample, locus, hap) its null tail and prior odds, and
    // per sample its qPCR prior genomes, fitted input genomes and damage rate (for calls.tsv and
    // samples.tsv).
    let mut evidence_of: HashMap<(usize, usize, usize), (f64, f64, crate::pass2::MechanismScores)> = HashMap::new();
    let mut flags_of: HashMap<(usize, usize, usize), Vec<String>> = HashMap::new();
    let mut contam_scores: Option<(HashMap<(usize, usize, usize), f64>, HashMap<(usize, usize, usize), f64>)> = None;
    let mut per_sample: Vec<(Option<f64>, f64, f64)> = Vec::new();
    let mut cal_ref: Option<CalibrationRef> = None;
    let chosen: Vec<Vec<Vec<usize>>> = match &opts.model {
        None => results
            .iter()
            .map(|ev| ev.iter().map(|l| decide(l, opts)).collect())
            .collect(),
        Some(params) => {
            let model = match &opts.calibration {
                Some(path) => {
                    let cal = crate::pass2::Calibration::read(path)?;
                    let loo = !cal.run_name.is_empty() && cal.run_name == run;
                    cal_ref = Some(CalibrationRef::from_calibration(&cal, true, loo));
                    crate::pass2::from_calibration(cal, &results, &names, params, loo, opts.threads)
                }
                None => {
                    let m = crate::pass2::fit(&results, &names, params, opts.threads);
                    let cal = crate::pass2::Calibration::from_model(&m, &run, params.min_parent);
                    cal_ref = Some(CalibrationRef::from_calibration(&cal, false, true));
                    m
                }
            };
            if params.jackpot.is_some() {
                let mut log = String::from("sample\tgenomes\tdamage\n");
                for (i, n) in names.iter().enumerate() {
                    writeln!(log, "{n}\t{:.1}\t{:.2e}", model.genomes(i as u32), model.damage(i as u32))?;
                }
                let path = opts.out.with_file_name("genomes.tsv");
                fs::write(path, log)?;
            }
            let threads = opts.threads.max(1);
            let mut out: Vec<(usize, Vec<Vec<crate::pass2::Candidate>>)> = {
                #[cfg(not(target_arch = "wasm32"))]
                {
                    std::thread::scope(|scope| {
                        let handles: Vec<_> = (0..threads)
                            .map(|t| {
                                let (results, model) = (&results, &model);
                                scope.spawn(move || {
                                    (t..results.len())
                                        .step_by(threads)
                                        .map(|i| {
                                            let calls = results[i]
                                                .iter()
                                                .map(|l| crate::pass2::call_locus(l, i as u32, model, params))
                                                .collect();
                                            (i, calls)
                                        })
                                        .collect::<Vec<_>>()
                                })
                            })
                            .collect();
                        handles.into_iter().flat_map(|h| h.join().unwrap()).collect()
                    })
                }
                #[cfg(target_arch = "wasm32")]
                {
                    let _ = threads;
                    results
                        .iter()
                        .enumerate()
                        .map(|(i, ev)| {
                            (i, ev.iter().map(|l| crate::pass2::call_locus(l, i as u32, &model, params)).collect())
                        })
                        .collect()
                }
            };
            out.sort_by_key(|(i, _)| *i);
            for (i, per_locus) in &out {
                for (l, cs) in results[*i].iter().zip(per_locus) {
                    let tot: u64 = l.haplotypes.iter().map(|h| h.reads).sum();
                    for c in cs {
                        let h = &l.haplotypes[c.hap];
                        writeln!(
                            cands,
                            "{}\t{}\t{}\t{}\t{tot}\t{:.3}\t{:.3}\t{}\t{:.1}\t{}",
                            names[*i],
                            l.locus,
                            String::from_utf8_lossy(&h.seq),
                            h.reads,
                            c.log10_tail,
                            c.log10_odds,
                            c.edits,
                            model.genomes(*i as u32),
                            c.called as u8
                        )?;
                    }
                }
            }
            fs::write(opts.out.with_file_name("candidates.tsv"), &cands)?;
            for (i, per_locus) in &out {
                for (li, cs) in per_locus.iter().enumerate() {
                    for c in cs.iter().filter(|c| c.called) {
                        evidence_of.insert((*i, li, c.hap), (c.log10_tail, c.log10_odds, c.scores));
                        if !c.flags.is_empty() {
                            flags_of.entry((*i, li, c.hap)).or_default().extend(c.flags.iter().map(|&f| f.to_string()));
                        }
                    }
                }
            }
            per_sample = (0..names.len())
                .map(|i| (model.prior_genomes(i as u32), model.genomes(i as u32), model.damage(i as u32)))
                .collect();
            out.into_iter()
                .map(|(_, c)| c.into_iter().map(|cs| cs.into_iter().filter(|c| c.called).map(|c| c.hap).collect()).collect())
                .collect()
        }
    };
    if let Some(cp) = &opts.contamination {
        let rep = crate::contam::run(&names, &results, &chosen, cp);
        for (si, li, k, flag) in &rep.flags {
            flags_of.entry((*si, *li, *k)).or_default().push(flag.clone());
        }
        let mut f = String::from("sample\tlocus\tasv\treads\tflag\n");
        let mut flags = rep.flags.clone();
        flags.sort();
        for (si, li, k, flag) in &flags {
            let l = &results[*si][*li];
            let h = &l.haplotypes[*k];
            writeln!(f, "{}\t{}\t{}\t{}\t{flag}", names[*si], l.locus, String::from_utf8_lossy(&h.seq), h.reads)?;
        }
        fs::write(opts.out.with_file_name("flags.tsv"), f)?;
        let mut c = format!("# cross-talk rate {:.3e} from {} negative controls\nsample\tbest_match\tmatch_fraction\tinformative_loci\n", rep.rate, rep.negatives);
        for (i, n) in names.iter().enumerate() {
            match rep.best_match[i] {
                Some((t, frac, k)) => writeln!(c, "{n}\t{}\t{frac:.3}\t{k}", names[t])?,
                None => writeln!(c, "{n}\t\t\t")?,
            }
        }
        fs::write(opts.out.with_file_name("contamination.tsv"), c)?;
        contam_scores = Some((rep.crosstalk_p, rep.plate_match_frac));
    }
    if let Some(params) = &opts.model {
        // calls.tsv: every call with its evidence, per-mechanism numeric scores, and flags.
        let mut c = String::from(
            "sample\tlocus\tasv\treads\tshare\tlog10_tail\tlog10_odds\tneeds_prior\texpected_templates\tchimera_score\tstutter_rate\tdamage_delta\tsingle_read_ratio\tcrosstalk_p\tplate_match_frac\tflags\n",
        );
        // samples.tsv: what each sample could have detected.
        let mut sm = String::from("sample\tpairs\tloci_called\tprior_genomes\tgenomes\tdamage\tdetection_share\n");
        for (i, (ev, ch)) in results.iter().zip(&chosen).enumerate() {
            let (prior, n, dmg) = per_sample.get(i).copied().unwrap_or((None, f64::NAN, f64::NAN));
            let mut loci = 0;
            for (li, (l, idx)) in ev.iter().zip(ch).enumerate() {
                let tot: u64 = l.haplotypes.iter().map(|h| h.reads).sum();
                loci += !idx.is_empty() as usize;
                for &k in idx {
                    let h = &l.haplotypes[k];
                    let share = h.reads as f64 / tot as f64;
                    let (tail, odds, sc) = evidence_of
                        .get(&(i, li, k))
                        .copied()
                        .unwrap_or((f64::NAN, 0.0, crate::pass2::MechanismScores::default()));
                    let needs_prior = !tail.is_nan() && tail >= -params.log10p;
                    let exp_tpl = if n.is_finite() { format!("{:.2}", share * n) } else { "NA".to_string() };
                    let (xtalk_s, pm_s) = match &contam_scores {
                        Some((xp, pm)) => (
                            xp.get(&(i, li, k)).map_or_else(|| "NA".to_string(), |v| format!("{v:.2e}")),
                            pm.get(&(i, li, k)).map_or_else(|| "NA".to_string(), |v| format!("{v:.3}")),
                        ),
                        None => ("NA".to_string(), "NA".to_string()),
                    };
                    let fl = flags_of.get(&(i, li, k)).map(|v| v.join(";")).unwrap_or_default();
                    writeln!(
                        c,
                        "{}\t{}\t{}\t{}\t{:.4}\t{}\t{:.3}\t{}\t{exp_tpl}\t{:.2}\t{:.2e}\t{:.3}\t{:.2}\t{xtalk_s}\t{pm_s}\t{fl}",
                        names[i],
                        l.locus,
                        String::from_utf8_lossy(&h.seq),
                        h.reads,
                        share,
                        if tail.is_nan() { "major".to_string() } else { format!("{tail:.3}") },
                        odds,
                        needs_prior,
                        sc.chimera_score,
                        sc.stutter_rate,
                        sc.damage_delta,
                        sc.single_read_ratio,
                    )?;
                }
            }
            let pairs: u64 = ev.iter().flat_map(|l| &l.haplotypes).map(|h| h.reads).sum();
            let prior_s = prior.map_or_else(|| "NA".to_string(), |p| format!("{p:.1}"));
            // an allele below 1/N of the locus has under one expected genome: undetectable
            let det = if n.is_finite() { (1.0 / n).min(1.0) } else { f64::NAN };
            writeln!(sm, "{}\t{pairs}\t{loci}\t{prior_s}\t{n:.1}\t{dmg:.2e}\t{det:.4}", names[i])?;
        }
        fs::write(opts.out.with_file_name("calls.tsv"), c)?;
        fs::write(opts.out.with_file_name("samples.tsv"), sm)?;
    }
    for ((sample, ev), chosen) in names.iter().zip(&results).zip(&chosen) {
        if let Some(dir) = &opts.evidence_dir {
            write_evidence(dir, sample, ev)?;
        }
        for (l, idx) in ev.iter().zip(chosen) {
            let calls: Vec<&Haplotype> = idx.iter().map(|&k| &l.haplotypes[k]).collect();
            let total: u64 = calls.iter().map(|h| h.reads).sum();
            for h in &calls {
                let id = allele_ids
                    .entry((l.locus.clone(), h.seq.clone()))
                    .or_insert_with(|| {
                        let n = per_locus.entry(l.locus.clone()).or_insert(0);
                        *n += 1;
                        format!("{}.{}", l.locus, n)
                    });
                writeln!(
                    out,
                    "{sample}\t{}\t{}\t{}\t{id}\t{}\t{}",
                    l.locus,
                    String::from_utf8_lossy(&h.seq),
                    h.reads,
                    h.reads as f64 / total as f64,
                    calls.len()
                )?;
            }
        }
    }
    fs::write(&opts.out, out)?;
    write_call_provenance(opts, &run, cal_ref)?;
    Ok(())
}

pub const CLUSTERS_HEADER: &str = "sampleID\tlocus\tasv\treads\tallele\tnorm.reads.locus\tn.alleles\n";
pub const CALLS_HEADER: &str = "sample\tlocus\tasv\treads\tshare\tlog10_tail\tlog10_odds\tneeds_prior\texpected_templates\tchimera_score\tstutter_rate\tdamage_delta\tsingle_read_ratio\tcrosstalk_p\tplate_match_frac\tflags\n";
pub const SAMPLES_HEADER: &str = "sample\tpairs\tloci_called\tprior_genomes\tgenomes\tdamage\tdetection_share\n";

const EV_MAGIC: &[u8; 4] = b"TPE2";

/// Compact zlib-compressed binary encoding of one sample's Pass-1 `LocusEvidence` (for OPFS/WASM
/// scratch storage, ~0.3–0.5 MB per sample).
pub fn encode_evidence(ev: &[LocusEvidence]) -> Result<Vec<u8>> {
    use flate2::write::ZlibEncoder;
    use flate2::Compression;
    use std::io::Write as _;

    let mut raw = Vec::new();
    raw.extend_from_slice(EV_MAGIC);
    raw.extend_from_slice(&(ev.len() as u32).to_le_bytes());
    for l in ev {
        let lb = l.locus.as_bytes();
        raw.extend_from_slice(&(lb.len() as u32).to_le_bytes());
        raw.extend_from_slice(lb);
        raw.extend_from_slice(&l.ref_len.map_or(u32::MAX, |x| x as u32).to_le_bytes());
        raw.push(l.overlapping as u8);
        for n in [
            l.pairs_in,
            l.pairs_merged,
            l.pairs_joined,
            l.pairs_dropped_short,
            l.pairs_dropped_overlap,
            l.pairs_dropped_n,
            l.pairs_dropped_ee,
        ] {
            raw.extend_from_slice(&n.to_le_bytes());
        }
        raw.extend_from_slice(&(l.haplotypes.len() as u32).to_le_bytes());
        for h in &l.haplotypes {
            raw.extend_from_slice(&(h.seq.len() as u32).to_le_bytes());
            raw.extend_from_slice(&h.seq);
            raw.extend_from_slice(&h.reads.to_le_bytes());
            raw.extend_from_slice(&h.pairs_with_disagreement.to_le_bytes());
            raw.extend_from_slice(&(h.spans.len() as u32).to_le_bytes());
            h.spans.for_each_sorted(|(s, e), c| {
                raw.extend_from_slice(&s.to_le_bytes());
                raw.extend_from_slice(&e.to_le_bytes());
                raw.extend_from_slice(&c.to_le_bytes());
            });
            raw.extend_from_slice(&(h.disagreements.len() as u32).to_le_bytes());
            h.disagreements.for_each_sorted(|(pos, fb, rb, ch), c| {
                raw.extend_from_slice(&pos.to_le_bytes());
                raw.push(fb);
                raw.push(rb);
                raw.push(ch);
                raw.extend_from_slice(&c.to_le_bytes());
            });
        }
    }
    let mut enc = ZlibEncoder::new(Vec::new(), Compression::new(1));
    enc.write_all(&raw)?;
    Ok(enc.finish()?)
}

/// Decodes a sample's Pass-1 `LocusEvidence` written by `encode_evidence`.
pub fn decode_evidence(bytes: &[u8]) -> Result<Vec<LocusEvidence>> {
    use anyhow::bail;
    use flate2::read::ZlibDecoder;
    use std::io::Read as _;

    let mut raw = Vec::new();
    ZlibDecoder::new(bytes).read_to_end(&mut raw)?;
    let mut pos = 0usize;
    let take = |pos: &mut usize, n: usize| -> Result<&[u8]> {
        if *pos + n > raw.len() {
            bail!("truncated evidence blob");
        }
        let s = &raw[*pos..*pos + n];
        *pos += n;
        Ok(s)
    };
    let magic = take(&mut pos, 4)?;
    if magic == b"TPE1" {
        bail!("evidence blob is from an older twain (TPE1, pass1 < 5); re-run demux");
    }
    if magic != EV_MAGIC {
        bail!("invalid evidence blob magic");
    }
    let u32_le = |pos: &mut usize| -> Result<u32> { Ok(u32::from_le_bytes(take(pos, 4)?.try_into().unwrap())) };
    let u64_le = |pos: &mut usize| -> Result<u64> { Ok(u64::from_le_bytes(take(pos, 8)?.try_into().unwrap())) };
    let n_loci = u32_le(&mut pos)? as usize;
    let mut out = Vec::with_capacity(n_loci);
    for _ in 0..n_loci {
        let lb_len = u32_le(&mut pos)? as usize;
        let locus = std::str::from_utf8(take(&mut pos, lb_len)?)?.to_string();
        let rl = u32_le(&mut pos)?;
        let ref_len = (rl != u32::MAX).then_some(rl as usize);
        let overlapping = take(&mut pos, 1)?[0] != 0;
        let mut l = LocusEvidence::new(&locus, ref_len);
        l.overlapping = overlapping;
        l.pairs_in = u64_le(&mut pos)?;
        l.pairs_merged = u64_le(&mut pos)?;
        l.pairs_joined = u64_le(&mut pos)?;
        l.pairs_dropped_short = u64_le(&mut pos)?;
        l.pairs_dropped_overlap = u64_le(&mut pos)?;
        l.pairs_dropped_n = u64_le(&mut pos)?;
        l.pairs_dropped_ee = u64_le(&mut pos)?;
        let n_haps = u32_le(&mut pos)? as usize;
        let mut haplotypes = Vec::with_capacity(n_haps);
        for _ in 0..n_haps {
            let seq_len = u32_le(&mut pos)? as usize;
            let seq = take(&mut pos, seq_len)?.to_vec();
            let reads = u64_le(&mut pos)?;
            let pairs_with_disagreement = u64_le(&mut pos)?;
            let n_spans = u32_le(&mut pos)? as usize;
            let mut spans = Spans::Empty;
            for _ in 0..n_spans {
                let s = u32_le(&mut pos)?;
                let e = u32_le(&mut pos)?;
                let c = u64_le(&mut pos)?;
                spans.add((s, e), c);
            }
            let n_dz = u32_le(&mut pos)? as usize;
            let mut disagreements = Disagreements::default();
            for _ in 0..n_dz {
                let p = u32_le(&mut pos)?;
                let b = take(&mut pos, 3)?;
                let c = u64_le(&mut pos)?;
                disagreements.add((p, b[0], b[1], b[2]), c);
            }
            haplotypes.push(Haplotype { seq, reads, pairs_with_disagreement, spans, disagreements });
        }
        l.haplotypes = haplotypes;
        out.push(l);
    }
    Ok(out)
}

/// Result of calling one sample against a pinned run calibration (R7).
pub struct SingleSampleCall {
    /// Body rows for `dada2.clusters.txt` (without header).
    pub clusters_rows: String,
    /// Body rows for `calls.tsv` (without header).
    pub calls_rows: String,
    /// Single row for `samples.tsv` (without header).
    pub sample_row: String,
    pub pairs: u64,
    pub loci_called: usize,
    pub total_calls: usize,
    pub minor_calls: usize,
    pub prior_genomes: Option<f64>,
    pub genomes: f64,
    pub damage: f64,
    pub detection_share: f64,
}

/// Calls one sample independently against a shared `CalibratedContext` (R7 batch-invariant),
/// emitting exact `dada2.clusters.txt`, `calls.tsv`, and `samples.tsv` rows with zero disk I/O
/// and zero cloning of `Calibration` or `db`.
pub fn call_sample_with_context(
    sample: &str,
    ev: &[LocusEvidence],
    ctx: &crate::pass2::CalibratedContext,
    params: &crate::pass2::Params,
) -> Result<SingleSampleCall> {
    let res = crate::pass2::call_sample_calibrated(ctx, ev, sample, params);
    let prior = res.prior_genomes;
    let n = res.genomes;
    let dmg = res.damage;

    let mut clusters_rows = String::new();
    let mut calls_rows = String::new();
    let mut loci_called = 0usize;
    let mut total_calls = 0usize;
    let mut minor_calls = 0usize;

    for (l, cs) in ev.iter().zip(&res.candidates) {
        let called: Vec<&crate::pass2::Candidate> = cs.iter().filter(|c| c.called).collect();
        if called.is_empty() {
            continue;
        }
        loci_called += 1;
        total_calls += called.len();
        minor_calls += called.len().saturating_sub(1);
        let tot: u64 = l.haplotypes.iter().map(|h| h.reads).sum();
        let called_tot: u64 = called.iter().map(|c| l.haplotypes[c.hap].reads).sum();
        for (idx_i, c) in called.iter().enumerate() {
            let h = &l.haplotypes[c.hap];
            let share = h.reads as f64 / tot as f64;
            let needs_prior = !c.log10_tail.is_nan() && c.log10_tail >= -params.log10p;
            let exp_tpl = if n.is_finite() { format!("{:.2}", share * n) } else { "NA".to_string() };
            let fl = c.flags.join(";");
            writeln!(
                calls_rows,
                "{sample}\t{}\t{}\t{}\t{:.4}\t{}\t{:.3}\t{}\t{exp_tpl}\t{:.2}\t{:.2e}\t{:.3}\t{:.2}\tNA\tNA\t{fl}",
                l.locus,
                String::from_utf8_lossy(&h.seq),
                h.reads,
                share,
                if c.log10_tail.is_nan() { "major".to_string() } else { format!("{:.3}", c.log10_tail) },
                c.log10_odds,
                needs_prior,
                c.scores.chimera_score,
                c.scores.stutter_rate,
                c.scores.damage_delta,
                c.scores.single_read_ratio,
            )?;
            writeln!(
                clusters_rows,
                "{sample}\t{}\t{}\t{}\t{}.{}\t{}\t{}",
                l.locus,
                String::from_utf8_lossy(&h.seq),
                h.reads,
                l.locus,
                idx_i + 1,
                h.reads as f64 / called_tot as f64,
                called.len()
            )?;
        }
    }
    let pairs: u64 = ev.iter().flat_map(|l| &l.haplotypes).map(|h| h.reads).sum();
    let prior_s = prior.map_or_else(|| "NA".to_string(), |p| format!("{p:.1}"));
    let det = if n.is_finite() { (1.0 / n).min(1.0) } else { f64::NAN };
    let mut sample_row = String::new();
    writeln!(sample_row, "{sample}\t{pairs}\t{loci_called}\t{prior_s}\t{n:.1}\t{dmg:.2e}\t{det:.4}")?;
    Ok(SingleSampleCall {
        clusters_rows,
        calls_rows,
        sample_row,
        pairs,
        loci_called,
        total_calls,
        minor_calls,
        prior_genomes: prior,
        genomes: n,
        damage: dmg,
        detection_share: det,
    })
}

/// Calls one sample independently against a pinned `Calibration` (R7 batch-invariant), emitting
/// exact `dada2.clusters.txt`, `calls.tsv`, and `samples.tsv` rows with zero disk I/O.
pub fn call_sample_with_calibration(
    sample: &str,
    ev: Vec<LocusEvidence>,
    cal: crate::pass2::Calibration,
    params: &crate::pass2::Params,
    leave_one_out: bool,
) -> Result<SingleSampleCall> {
    let site_rates = params.jackpot.as_ref().is_some_and(|j| j.site_rates);
    let ctx = crate::pass2::CalibratedContext::new(cal, leave_one_out, site_rates);
    call_sample_with_context(sample, &ev, &ctx, params)
}

#[cfg(test)]
mod tests {
    use super::*;

    const INSERT: &[u8] =
        b"ACGTACGTTTGACCAGTACGATCGATCGGATCCATGCAAGTTCAGGACTTAGCCATGACGTTAGCAGTCCATGGATCAAGTC";

    fn q(n: usize) -> Vec<f32> {
        vec![30.0; n]
    }

    /// Deterministic pseudo-random sequence (no long repeats, so the true shift is unambiguous).
    fn random_seq(n: usize, seed: u64) -> Vec<u8> {
        let mut x = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (0..n)
            .map(|_| {
                x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                b"ACGT"[(x >> 33) as usize % 4]
            })
            .collect()
    }

    /// One unique read pair: forward read and the reverse read on the forward strand (already
    /// reverse-complemented), each with per-position qualities, and its read-pair count.
    struct Pair {
        f: Vec<u8>,
        fq: Vec<f32>,
        r: Vec<u8>,
        rq: Vec<f32>,
        c: u32,
    }

    impl Pair {
        fn new(f: &[u8], r: &[u8], c: u32) -> Self {
            Pair { f: f.to_vec(), fq: vec![37.0; f.len()], r: r.to_vec(), rq: vec![37.0; r.len()], c }
        }
    }

    /// Stores pairs as demux would: the reverse read as sequenced, its qualities in read order.
    fn amp(pairs: &[Pair]) -> StoredAmplicon {
        let mut a = StoredAmplicon {
            name: "L_s_trimmed".into(),
            f_seqs: Vec::new(),
            f_quals: Vec::new(),
            r_seqs: Vec::new(),
            r_quals: Vec::new(),
            pairs: Vec::new(),
        };
        for (i, p) in pairs.iter().enumerate() {
            a.f_seqs.push(p.f.clone());
            a.f_quals.push(p.fq.clone());
            a.r_seqs.push(revcomp(&p.r));
            a.r_quals.push(p.rq.iter().rev().copied().collect());
            a.pairs.push((i as u32, i as u32, p.c));
        }
        a
    }

    fn pass1(pairs: &[Pair], ref_len: usize, max_ee: f64) -> LocusEvidence {
        evidence("L", &amp(pairs), Some(ref_len), &Pass1Params { max_ee })
    }

    fn assert_identity(ev: &LocusEvidence) {
        assert_eq!(ev.pairs_in, ev.pairs_kept() + ev.pairs_dropped());
        assert!(Pass1Totals::from_evidence(std::slice::from_ref(ev)).is_consistent());
    }

    /// 150-base insert read by a 100-base forward and a 100-base reverse read: forward-only
    /// 0..50, overlap 50..100, reverse-only 100..150.
    fn overlapping_pair(c: u32) -> (Vec<u8>, Pair) {
        let ins = random_seq(150, 7);
        let p = Pair::new(&ins[..100], &ins[50..], c);
        (ins, p)
    }

    fn close(a: f64, b: f64, rel: f64) -> bool {
        (a - b).abs() <= rel * b.abs()
    }

    #[test]
    fn error_prob_and_overlap_rules_match_the_spec_table() {
        assert!(close(error_prob(2.0), 0.630957, 1e-5));
        assert!(close(error_prob(5.0), 0.316228, 1e-5));
        assert!(close(error_prob(37.0), 1.99526e-4, 1e-5));
        assert!(close(error_prob(41.0), 7.94328e-5, 1e-5));
        assert_eq!(error_prob(44.0), error_prob(41.0)); // NovaSeq X Q44 clamps to 41
        assert_eq!(error_prob(0.0), error_prob(2.0));
        let (b, e, n) = overlap_base(b'A', 2.0, b'A', 37.0);
        assert!((b, n) == (b'A', false) && close(e, 4.1964e-5, 1e-4));
        assert!(close(overlap_base(b'C', 41.0, b'C', 41.0).1, 2.1032e-9, 1e-4));
        let (b, e, _) = overlap_base(b'A', 30.0, b'G', 10.0);
        assert!(b == b'A' && close(e, 0.001, 1e-9));
        let (b, e, _) = overlap_base(b'A', 10.0, b'G', 30.0);
        assert!(b == b'G' && close(e, 0.001, 1e-9));
        assert!(close(overlap_base(b'A', 20.0, b'G', 20.0).1, 0.01, 1e-9));
        let (b, e, n) = overlap_base(b'N', 2.0, b'A', 30.0);
        assert!((b, n) == (b'A', false) && close(e, 0.001, 1e-9));
        assert_eq!(overlap_base(b'N', 30.0, b'N', 30.0), (b'N', 0.0, true));
    }

    #[test]
    fn validate_max_ee_rejects_non_positive_and_non_finite() {
        assert_eq!(validate_max_ee(3.0).unwrap(), 3.0);
        for bad in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            let e = validate_max_ee(bad).unwrap_err().to_string();
            assert_eq!(e, "--max-ee must be a finite number > 0");
        }
    }

    #[test]
    fn ee_agreeing_low_quality_base_in_overlap_survives() {
        let (ins, mut p) = overlapping_pair(5);
        p.fq[60] = 2.0; // reverse agrees at Q37
        let ev = pass1(&[p], 150, DEFAULT_MAX_EE);
        assert_eq!(ev.pairs_merged, 5);
        assert!(ev.overlapping);
        assert_eq!(ev.haplotypes[0].seq, ins);
        assert_identity(&ev);
    }

    #[test]
    fn ee_bad_forward_overhang_drops() {
        let (_, mut p) = overlapping_pair(5);
        p.fq[..10].fill(5.0); // 10 × 0.316 = 3.16 in single coverage
        let ev = pass1(&[p], 150, DEFAULT_MAX_EE);
        assert_eq!(ev.pairs_dropped_ee, 5);
        assert_eq!(ev.pairs_merged, 0);
        assert!(!ev.overlapping);
        assert!(ev.haplotypes.is_empty());
        assert_identity(&ev);
    }

    #[test]
    fn ee_disagreement_contributes_min() {
        let (ins, p) = overlapping_pair(1);
        let (fq, mut rq) = (vec![41.0; 100], vec![41.0; 100]);
        let mut r = p.r.clone();
        for j in [10, 30] {
            r[j] = if ins[50 + j] == b'A' { b'C' } else { b'A' };
            rq[j] = 10.0;
        }
        let mut fq30 = fq.clone();
        fq30[60] = 30.0;
        fq30[80] = 30.0;
        let m = merge_pair(&p.f, &fq30, &r, &rq, 50).unwrap();
        assert_eq!(m.dz.len(), 2);
        assert_eq!(m.seq, ins); // the Q30 forward base wins both times
        let p41 = error_prob(41.0);
        let expected = 100.0 * p41 + 48.0 * p41 * p41 / 3.0 + 2.0 * 0.001;
        assert!(close(m.ee, expected, 1e-9), "{} vs {expected}", m.ee);
    }

    #[test]
    fn n_single_mate_in_overlap_resolves() {
        let (mut ins, _) = overlapping_pair(1);
        ins[70] = b'A';
        let mut p = Pair::new(&ins[..100], &ins[50..], 4);
        p.f[70] = b'N';
        p.fq[70] = 2.0;
        p.rq[20] = 30.0;
        let m = merge_pair(&p.f, &p.fq, &p.r, &p.rq, 50).unwrap();
        assert!(m.dz.is_empty() && !m.unresolved_n);
        let p37 = error_prob(37.0);
        let expected = 100.0 * p37 + 49.0 * p37 * p37 / 3.0 + error_prob(30.0);
        assert!(close(m.ee, expected, 1e-9));
        let ev = pass1(&[p], 150, DEFAULT_MAX_EE);
        assert_eq!(ev.pairs_merged, 4);
        assert_eq!(ev.haplotypes[0].seq, ins);
        assert_eq!(ev.haplotypes[0].seq[70], b'A');
        assert_eq!(ev.haplotypes[0].pairs_with_disagreement, 0);
        assert!(ev.haplotypes[0].disagreements.is_empty());
    }

    #[test]
    fn n_both_mates_in_overlap_drops() {
        let (_, mut p) = overlapping_pair(3);
        p.f[70] = b'N';
        p.r[20] = b'N';
        let ev = pass1(&[p], 150, DEFAULT_MAX_EE);
        assert_eq!(ev.pairs_dropped_n, 3);
        assert!(ev.haplotypes.is_empty());
        assert_identity(&ev);
    }

    #[test]
    fn n_in_single_coverage_drops() {
        let (_, mut fwd_only) = overlapping_pair(2);
        fwd_only.f[10] = b'N';
        let (_, mut rev_only) = overlapping_pair(3);
        rev_only.r[90] = b'N';
        let (_, mut both) = overlapping_pair(4);
        both.f[20] = b'N';
        both.fq[..10].fill(5.0); // also over max_ee: N is checked first
        let ev = pass1(&[fwd_only, rev_only, both], 150, DEFAULT_MAX_EE);
        assert_eq!(ev.pairs_dropped_n, 9);
        assert_eq!(ev.pairs_dropped_ee, 0);
        assert_identity(&ev);
    }

    #[test]
    fn n_ignored_in_shift_search() {
        // A 50-base homopolymer fills the overlap, so shifting the reverse read by +1 matches
        // too, and that shift leaves out the last overlap base. With an N there counted as a
        // mismatch, shift +1 (0 mismatches) would beat the true shift 0 (1 mismatch) and merge to
        // 151 bases.
        let mut ins = random_seq(150, 11);
        ins[50..100].fill(b'A');
        let mut p = Pair::new(&ins[..100], &ins[50..], 6);
        p.r[49] = b'N';
        let ev = pass1(&[p], 150, DEFAULT_MAX_EE);
        assert_eq!(ev.pairs_merged, 6);
        assert_eq!(ev.haplotypes.len(), 1);
        assert_eq!(ev.haplotypes[0].seq, ins);
        assert_eq!(ev.haplotypes[0].spans.modal(), (50, 100));
    }

    #[test]
    fn joined_pair_counts_only_segments() {
        // 400-base insert, 150-base reads: no overlap, so every pair is joined from 100-base
        // segments. Q2 and an N beyond the segments would drop the pair if they were counted.
        let ins = random_seq(400, 13);
        let mut p = Pair::new(&ins[..150], &ins[250..], 7);
        p.fq[SEGMENT..].fill(2.0);
        p.rq[..50].fill(2.0);
        p.f[120] = b'N';
        p.r[10] = b'N';
        let ev = pass1(&[p], 400, DEFAULT_MAX_EE);
        assert_eq!(ev.pairs_joined, 7);
        assert_eq!(ev.pairs_merged, 0);
        assert!(!ev.overlapping);
        let want: Vec<u8> = [&ins[..100], SPACER, &ins[300..]].concat();
        assert_eq!(ev.haplotypes[0].seq, want);
        assert_identity(&ev);
    }

    #[test]
    fn max_ee_boundary_is_strict() {
        let (_, mut p) = overlapping_pair(2);
        p.fq[..9].fill(5.0);
        let ee = merge_pair(&p.f, &p.fq, &p.r, &p.rq, 50).unwrap().ee;
        let a = amp(&[p]);
        let kept = evidence("L", &a, Some(150), &Pass1Params { max_ee: ee });
        assert_eq!(kept.pairs_merged, 2);
        let below = Pass1Params { max_ee: f64::from_bits(ee.to_bits() - 1) };
        let dropped = evidence("L", &a, Some(150), &below);
        assert_eq!(dropped.pairs_dropped_ee, 2);
        assert_eq!(dropped.pairs_merged, 0);
    }

    #[test]
    fn too_short_to_overlap_is_dropped_short() {
        let (ins, good) = overlapping_pair(10);
        let short = Pair::new(&ins[..40], &ins[50..], 1); // 40 + 100 < 150 + MIN_OVERLAP
        let ev = pass1(&[good, short], 150, DEFAULT_MAX_EE);
        assert_eq!((ev.pairs_merged, ev.pairs_dropped_short), (10, 1));
        assert_identity(&ev);
    }

    #[test]
    fn drop_reasons_are_exhaustive() {
        // Overlapping locus: merged, short, overlap failure, N, EE.
        let (ins, merged) = overlapping_pair(10);
        let short = Pair::new(&ins[..40], &ins[50..], 1);
        let unrelated = Pair::new(&ins[..100], &random_seq(100, 99), 2);
        let (_, mut with_n) = overlapping_pair(3);
        with_n.f[5] = b'N';
        let (_, mut bad_ee) = overlapping_pair(4);
        bad_ee.fq[..10].fill(5.0);
        let ov = pass1(&[merged, short, unrelated, with_n, bad_ee], 150, DEFAULT_MAX_EE);
        assert_eq!(ov.pairs_in, 20);
        assert_eq!(ov.pairs_merged, 10);
        assert_eq!(ov.pairs_joined, 0);
        assert_eq!(ov.pairs_dropped_short, 1);
        assert_eq!(ov.pairs_dropped_overlap, 2);
        assert_eq!(ov.pairs_dropped_n, 3);
        assert_eq!(ov.pairs_dropped_ee, 4);
        assert_identity(&ov);

        // Joined locus: joined, short (< SEGMENT), N in a segment, EE over the segments.
        let ins = random_seq(400, 21);
        let joined = Pair::new(&ins[..150], &ins[250..], 5);
        let short = Pair::new(&ins[..80], &ins[250..], 1);
        let mut with_n = Pair::new(&ins[..150], &ins[250..], 2);
        with_n.f[50] = b'N';
        let mut bad_ee = Pair::new(&ins[..150], &ins[250..], 3);
        bad_ee.rq[140..].fill(5.0);
        let jn = pass1(&[joined, short, with_n, bad_ee], 400, DEFAULT_MAX_EE);
        assert_eq!(jn.pairs_in, 11);
        assert_eq!((jn.pairs_joined, jn.pairs_merged), (5, 0));
        assert_eq!(jn.pairs_dropped_short, 1);
        assert_eq!(jn.pairs_dropped_overlap, 0);
        assert_eq!(jn.pairs_dropped_n, 2);
        assert_eq!(jn.pairs_dropped_ee, 3);
        assert_identity(&jn);

        let t = Pass1Totals::from_evidence(&[ov, jn]);
        assert!(t.is_consistent());
        assert_eq!((t.pairs_in, t.loci_with_reads, t.haplotypes), (31, 2, 2));
    }

    fn sample_evidence_fixture() -> Vec<LocusEvidence> {
        let mut dz = Disagreements::default();
        dz.add((12, b'A', b'G', b'A'), 2);
        vec![
            LocusEvidence {
                overlapping: true,
                pairs_in: 28,
                pairs_merged: 20,
                pairs_dropped_short: 1,
                pairs_dropped_overlap: 2,
                pairs_dropped_n: 3,
                pairs_dropped_ee: 2,
                haplotypes: vec![Haplotype {
                    seq: b"ACGTACGT".to_vec(),
                    reads: 20,
                    pairs_with_disagreement: 2,
                    spans: Spans::One((2, 6), 20),
                    disagreements: dz,
                }],
                ..LocusEvidence::new("L1", Some(8))
            },
            LocusEvidence { pairs_in: 9, pairs_joined: 4, pairs_dropped_short: 5, ..LocusEvidence::new("L2", None) },
        ]
    }

    #[test]
    fn evidence_blob_roundtrip_tpe2() {
        let ev = sample_evidence_fixture();
        let back = decode_evidence(&encode_evidence(&ev).unwrap()).unwrap();
        assert_eq!(back.len(), 2);
        for (a, b) in ev.iter().zip(&back) {
            assert_eq!(
                (&a.locus, a.ref_len, a.overlapping, a.pairs_in, a.pairs_merged, a.pairs_joined),
                (&b.locus, b.ref_len, b.overlapping, b.pairs_in, b.pairs_merged, b.pairs_joined)
            );
            assert_eq!(
                (a.pairs_dropped_short, a.pairs_dropped_overlap, a.pairs_dropped_n, a.pairs_dropped_ee),
                (b.pairs_dropped_short, b.pairs_dropped_overlap, b.pairs_dropped_n, b.pairs_dropped_ee)
            );
            assert_eq!(a.haplotypes.len(), b.haplotypes.len());
            for (x, y) in a.haplotypes.iter().zip(&b.haplotypes) {
                assert_eq!((&x.seq, x.reads, x.pairs_with_disagreement), (&y.seq, y.reads, y.pairs_with_disagreement));
                assert_eq!((&x.spans, &x.disagreements), (&y.spans, &y.disagreements));
            }
        }
        assert!(Pass1Totals::from_evidence(&back).is_consistent());
    }

    #[test]
    fn tpe1_blob_is_rejected() {
        use flate2::write::ZlibEncoder;
        use std::io::Write as _;
        let blob = |magic: &[u8]| {
            let mut e = ZlibEncoder::new(Vec::new(), flate2::Compression::new(1));
            e.write_all(magic).unwrap();
            e.write_all(&0u32.to_le_bytes()).unwrap();
            e.finish().unwrap()
        };
        let err = decode_evidence(&blob(b"TPE1")).err().unwrap().to_string();
        assert_eq!(err, "evidence blob is from an older twain (TPE1, pass1 < 5); re-run demux");
        let err = decode_evidence(&blob(b"XXXX")).err().unwrap().to_string();
        assert_eq!(err, "invalid evidence blob magic");
    }

    #[test]
    fn merges_exact_overlap() {
        let (f, r) = (&INSERT[..55], &INSERT[25..]);
        let Merged { seq: m, dz: d, .. } = merge_pair(f, &q(f.len()), r, &q(r.len()), 25).unwrap();
        assert_eq!(m, INSERT.to_vec());
        assert!(d.is_empty());
    }

    #[test]
    fn disagreement_takes_higher_quality_base() {
        let f = INSERT[..55].to_vec();
        let mut r = INSERT[25..].to_vec();
        r[10] = if INSERT[35] == b'T' { b'A' } else { b'T' }; // sequencing error, low quality
        let mut rq = q(r.len());
        rq[10] = 10.0;
        let Merged { seq: m, dz: d, .. } = merge_pair(&f, &q(f.len()), &r, &rq, 25).unwrap();
        assert_eq!(m, INSERT.to_vec());
        assert_eq!(d.len(), 1);
    }

    #[test]
    fn disagreement_resolves_to_supported_haplotype() {
        // Equal qualities: the base that gives a haplotype seen in agreeing pairs wins, even
        // when it is the reverse read's.
        let f = INSERT[..55].to_vec();
        let mut fe = f.clone();
        fe[35] = if INSERT[35] == b'T' { b'A' } else { b'T' }; // error in the forward read
        let r = INSERT[25..].to_vec();
        let Merged { seq: mut m, dz: d, .. } = merge_pair(&fe, &q(fe.len()), &r, &q(r.len()), 25).unwrap();
        assert_eq!(d.len(), 1);
        assert_ne!(m, INSERT.to_vec()); // quality tie keeps the forward base
        let agreeing = HashMap::from([(INSERT.to_vec(), 100u64)]);
        resolve(&mut m, &d, &agreeing);
        assert_eq!(m, INSERT.to_vec());
    }

    #[test]
    fn large_indel_is_found() {
        let long: Vec<u8> = INSERT.iter().chain(INSERT.iter()).copied().collect(); // 164 bases
        let mut del = long.clone();
        del.drain(80..100); // 20-base deletion inside the overlap
        let (f, r) = (del[..110].to_vec(), del[24..].to_vec());
        // reference-length start: 164 - r.len() = 44; the deletion moves it to 24
        let Merged { seq: m, dz: d, .. } = merge_pair(&f, &q(f.len()), &r, &q(r.len()), 44).unwrap();
        assert_eq!(m, del);
        assert!(d.is_empty());
    }

    #[test]
    fn indel_in_both_reads_shifts_the_reverse_read() {
        let mut del = INSERT.to_vec();
        del.remove(40);
        let (f, r) = (del[..55].to_vec(), del[24..].to_vec());
        // expected start from the reference length is 25; the deletion moves it to 24
        let Merged { seq: m, dz: d, .. } = merge_pair(&f, &q(f.len()), &r, &q(r.len()), 25).unwrap();
        assert_eq!(m, del);
        assert!(d.is_empty());
    }
}
