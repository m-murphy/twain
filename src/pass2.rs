//! Pass 2: which haplotypes are real (docs/design/caller.md).
//!
//! Current model (port of `bench/caller_proto/pass2_l1.py`, the M1 prototype v2):
//!
//! - Alleles at a locus are the haplotypes that are the most abundant at that locus in some
//!   sample with at least `min_parent` read pairs. Alleles are never errors.
//! - Every edit is classed by where it sits in its parent: inside the read overlap of most of
//!   the parent's pairs (`Both`: only molecule errors survive pass 1) or outside it (`One`:
//!   molecule plus sequencing errors). Class rates are per region, over every place the class
//!   can occur.
//! - Per-edit rates are empirical-Bayes means over the run's samples: (error pairs + pseudo x
//!   class rate) / (parent pairs + pseudo), leaving out the sample being called.
//! - Calling: haplotypes in order of read pairs; the first is called; each later one is called
//!   when its pairs are improbable as errors from every more abundant haplotype (negative
//!   binomial upper tail below 10^-log10p) and it holds at least `min_share` of the locus.
//!
//! - Jackpots (stage 2, optional): a molecule error made in an early PCR cycle is copied into a
//!   large share of the molecules. With T templates of the parent, a cycle-c error reaches about
//!   1 / (2T (1+eta)^c) of the parent, times amplification noise A ~ Gamma(alpha, 1/alpha). The
//!   null for a one-edit child is then a mixture: background (late cycles, sequencing errors)
//!   plus, with probability 1 - exp(-lambda_c), a jackpot from cycle c = 1..cmax. T comes from
//!   the sample's input genomes N (qPCR density x kappa, or estimated from the sample's own
//!   molecule-error tail when no density is given), scaled by the locus's depth relative to the
//!   sample's median locus (weakly amplified loci capture fewer genomes; RESEARCH.md §7), times
//!   the parent's share of the locus.
//!
//! - Damage (with jackpots): C>T and G>A lesions made before PCR. A damaged strand reaches
//!   1 / (2T) of its parent, so damage is a cycle-0 jackpot, at a per-sample rate delta per C/G
//!   site and strand, fitted from the sample's own C>T/G>A error tail given its N.
//!
//! Not yet: the allele database.

use crate::call::LocusEvidence;
use crate::provenance::{fnv1a64, fnv1a64_hex, CalibrationRef};
use anyhow::{Context, Result};
use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs;
use std::path::Path;

/// Rate for an edit class never seen in the run.
const DEFAULT_RATE: f64 = 1e-7;
/// Rate per differing base for differences that aren't a short list of edits.
const COMPLEX_RATE_PER_BASE: f64 = 1e-6;
/// Longest indel and largest length difference treated as edits.
const MAX_INDEL: usize = 8;
const MAX_EDITS: usize = 6;
/// Longest homopolymer length class.
const MAX_HP: u8 = 12;

pub struct Params {
    pub log10p: f64,
    pub min_share: f64,
    pub min_reads: u64,
    pub min_parent: u64,
    pub pseudo: f64,
    pub phi: f64,
    pub jackpot: Option<Jackpot>,
    /// Model two-error lineages (two-edit children) as jackpots too.
    pub double_jackpots: bool,
    /// Allele-database prior: (locus, haplotype) -> log10 odds. A haplotype is called when its
    /// null tail is below 10^-(log10p - odds). Empty = neutral.
    pub db: HashMap<(String, Vec<u8>), f64>,
    /// Weight of the database log odds against the null tail (1 = as written).
    pub db_weight: f64,
}

/// Stage-2 settings (caller.md, "Three stages").
pub struct Jackpot {
    /// Input genomes per locus per parasite/µL.
    pub kappa: f64,
    /// PCR efficiency and cycles.
    pub eta: f64,
    pub cycles: f64,
    /// Amplification noise: a lineage's share varies as Gamma(alpha, 1/alpha).
    pub alpha: f64,
    /// Early cycles modelled as jackpots; later ones are background.
    pub cmax: usize,
    /// A locus's templates scale with its depth over the sample's median, clamped to
    /// [min_depth_ratio, max_depth_ratio]. Both 1 = every locus gets the sample's N.
    pub max_depth_ratio: f64,
    pub min_depth_ratio: f64,
    /// With a qPCR density, refine N from the sample's own error tail with prior
    /// log N ~ Normal(log(kappa x density), sigma_n^2). None = N is kappa x density.
    pub sigma_n: Option<f64>,
    /// Estimate N with site-specific rates, keeping recurring (hotspot) sites in.
    pub site_rates: bool,
    /// qPCR density (parasites/µL) per sample name; samples without one get N from their reads.
    pub densities: HashMap<String, f64>,
}

/// One edit turning a parent into a child; positions are 0-based in the parent, indels
/// left-normalised.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Edit {
    Sub { pos: u32, from: u8, to: u8 },
    Del { pos: u32, seq: Vec<u8> },
    Ins { pos: u32, seq: Vec<u8> },
}

impl Edit {
    fn pos(&self) -> usize {
        match self {
            Edit::Sub { pos, .. } | Edit::Del { pos, .. } | Edit::Ins { pos, .. } => *pos as usize,
        }
    }
}

fn lcp(a: &[u8], b: &[u8]) -> usize {
    a.iter().zip(b).take_while(|(x, y)| x == y).count()
}

fn lcs(a: &[u8], b: &[u8]) -> usize {
    a.iter().rev().zip(b.iter().rev()).take_while(|(x, y)| x == y).count()
}

/// Max parent-to-child read ratio min(reads_A, reads_B) / reads across exact chimeric parent pairs
/// among more-abundant alleles; 0.0 when `seq` is not structurally chimeric.
fn chimera_score(seq: &[u8], reads: u64, parents: &[&Hap]) -> f64 {
    let len = seq.len();
    let mut best = 0.0f64;
    for (i, a) in parents.iter().enumerate() {
        if a.seq == seq {
            continue;
        }
        let p = lcp(seq, a.seq);
        if p == 0 || p >= len {
            continue;
        }
        for (j, b) in parents.iter().enumerate() {
            if i == j || b.seq == seq {
                continue;
            }
            let q = lcs(seq, b.seq);
            if q > 0 && q < len && p + q >= len {
                let ratio = a.pairs.min(b.pairs) as f64 / reads.max(1) as f64;
                best = best.max(ratio);
            }
        }
    }
    best
}

/// True if `e` is a single homopolymer (length >= 5) or short tandem-repeat-unit (<= 6 bp) indel.
fn is_stutter_edit(parent: &[u8], e: &Edit) -> bool {
    match e {
        Edit::Sub { .. } => false,
        Edit::Del { pos, seq } => {
            let p = *pos as usize;
            let k = seq.len();
            if k == 0 {
                return false;
            }
            if seq.iter().all(|&b| b == seq[0]) {
                return homopolymer_len(parent, p, seq[0]) >= 5;
            }
            k <= 6
                && ((p >= k && &parent[p - k..p] == seq.as_slice())
                    || (p + 2 * k <= parent.len() && &parent[p + k..p + 2 * k] == seq.as_slice()))
        }
        Edit::Ins { pos, seq } => {
            let p = *pos as usize;
            let k = seq.len();
            if k == 0 {
                return false;
            }
            if seq.iter().all(|&b| b == seq[0]) {
                return homopolymer_len(parent, p, seq[0]) + k >= 5;
            }
            k <= 6
                && ((p >= k && &parent[p - k..p] == seq.as_slice())
                    || (p + k <= parent.len() && &parent[p..p + k] == seq.as_slice()))
        }
    }
}

fn normalize_del(parent: &[u8], mut p: usize, k: usize) -> Edit {
    while p > 0 && parent[p - 1] == parent[p - 1 + k] {
        p -= 1;
    }
    Edit::Del { pos: p as u32, seq: parent[p..p + k].to_vec() }
}

fn normalize_ins(parent: &[u8], mut p: usize, x: &[u8]) -> Edit {
    let mut x = x.to_vec();
    while p > 0 && parent[p - 1] == *x.last().unwrap() {
        x.rotate_right(1);
        p -= 1;
    }
    Edit::Ins { pos: p as u32, seq: x }
}

/// Fast exact check: returns false if unit-cost Levenshtein distance between `a` and `b`
/// exceeds `max_dist` (zero heap allocation, banded + row-min early exit).
fn within_edit_dist(a: &[u8], b: &[u8], max_dist: usize) -> bool {
    let (n, m) = (a.len(), b.len());
    if n.abs_diff(m) > max_dist {
        return false;
    }
    const MAX_BAND: usize = 2 * (MAX_EDITS * 2) + 3;
    let inf = (max_dist + 1) as u32;
    let mut prev = [inf; MAX_BAND];
    let mut curr = [inf; MAX_BAND];
    // For row i, column j in [i - max_dist, i + max_dist] maps to slot (j + max_dist - i).
    for j in 0..=m.min(max_dist) {
        prev[j + max_dist] = j as u32;
    }
    for i in 1..=n {
        let j_lo = i.saturating_sub(max_dist);
        let j_hi = (i + max_dist).min(m);
        curr.fill(inf);
        let mut row_min = inf;
        let ai = a[i - 1];
        for j in j_lo..=j_hi {
            let slot = j + max_dist - i;
            let mut v = inf;
            // Deletion from a: (i-1, j) is at prev[slot + 1]
            let del = prev[slot + 1].saturating_add(1);
            if del < v {
                v = del;
            }
            if j > 0 {
                // Substitution/match: (i-1, j-1) is at prev[slot]
                let sub = prev[slot] + (ai != b[j - 1]) as u32;
                if sub < v {
                    v = sub;
                }
                // Insertion into a: (i, j-1) is at curr[slot - 1]
                if slot > 0 {
                    let ins = curr[slot - 1].saturating_add(1);
                    if ins < v {
                        v = ins;
                    }
                }
            } else {
                v = i as u32;
            }
            curr[slot] = v;
            if v < row_min {
                row_min = v;
            }
        }
        if row_min > max_dist as u32 {
            return false;
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[m + max_dist - n] <= max_dist as u32
}

/// Unit-cost global alignment of the differing middles `a` (parent) and `b`; -> edits, or
/// None if the difference is too large or too complex.
///
/// Exact banded DP (half-width K = MAX_EDITS * 2): every optimal path of cost <= K stays inside
/// |i - j| <= K, so both the distance and traceback tie-breaking match the full (n+1)x(m+1) DP.
fn align_edits(parent: &[u8], offset: usize, a: &[u8], b: &[u8]) -> Option<Vec<Edit>> {
    let (n, m) = (a.len(), b.len());
    const K: usize = MAX_EDITS * 2;
    const BW: usize = 2 * K + 1;
    if n.abs_diff(m) > MAX_INDEL || n * m > 90_000 {
        return None;
    }
    if !within_edit_dist(a, b, K) {
        return None;
    }
    let inf = (K + 1) as u32;
    let mut d = vec![inf; (n + 1) * BW];
    for j in 0..=m.min(K) {
        d[j + K] = j as u32;
    }
    for i in 1..=n {
        let j_lo = i.saturating_sub(K);
        let j_hi = (i + K).min(m);
        let ai = a[i - 1];
        let row = i * BW;
        let prev_row = (i - 1) * BW;
        for j in j_lo..=j_hi {
            let slot = j + K - i;
            let v = if j == 0 {
                i as u32
            } else {
                let sub = d[prev_row + slot] + (ai != b[j - 1]) as u32;
                let del = if slot + 1 < BW { d[prev_row + slot + 1] + 1 } else { inf };
                let ins = if slot > 0 { d[row + slot - 1] + 1 } else { inf };
                sub.min(del).min(ins)
            };
            d[row + slot] = v;
        }
    }
    let at = |i: usize, j: usize| -> u32 {
        if j + K >= i && j <= i + K {
            d[i * BW + (j + K - i)]
        } else {
            inf
        }
    };
    if at(n, m) as usize > K {
        return None;
    }
    let (mut out, mut i, mut j) = (Vec::new(), n, m);
    while i > 0 || j > 0 {
        if i > 0 && j > 0 && at(i, j) == at(i - 1, j - 1) + (a[i - 1] != b[j - 1]) as u32 {
            if a[i - 1] != b[j - 1] {
                out.push(Edit::Sub { pos: (offset + i - 1) as u32, from: a[i - 1], to: b[j - 1] });
            }
            i -= 1;
            j -= 1;
        } else if i > 0 && at(i, j) == at(i - 1, j) + 1 {
            let k = i;
            loop {
                i -= 1;
                if !(i > 0 && at(i, j) == at(i - 1, j) + 1) {
                    break;
                }
            }
            out.push(normalize_del(parent, offset + i, k - i));
        } else {
            let k = j;
            loop {
                j -= 1;
                if !(j > 0 && at(i, j) == at(i, j - 1) + 1) {
                    break;
                }
            }
            out.push(normalize_ins(parent, offset + i, &b[j..k]));
        }
    }
    out.reverse();
    (out.len() <= MAX_EDITS).then_some(out)
}

/// Edits turning `parent` into `s`, or None if too many or too complex.
pub fn edits(parent: &[u8], s: &[u8]) -> Option<Vec<Edit>> {
    if parent.len() == s.len() {
        let mut diff_count = 0usize;
        let mut first = 0usize;
        let mut last = 0usize;
        for (i, (&a, &b)) in parent.iter().zip(s).enumerate() {
            if a != b {
                if diff_count == 0 {
                    first = i;
                }
                last = i;
                diff_count += 1;
            }
        }
        if diff_count == 0 {
            return Some(Vec::new());
        }
        let subs = || {
            parent[first..=last]
                .iter()
                .zip(&s[first..=last])
                .enumerate()
                .filter_map(|(off, (&a, &b))| {
                    (a != b).then_some(Edit::Sub { pos: (first + off) as u32, from: a, to: b })
                })
                .collect::<Vec<_>>()
        };
        if diff_count <= 2 {
            return Some(subs());
        }
        // Unit-cost alignment (align_edits) prefers substitutions on ties, so it can only differ
        // from pure substitutions if unit-cost Levenshtein distance is strictly below diff_count
        // (and within MAX_EDITS * 2).
        let mid_a = &parent[first..=last];
        let mid_b = &s[first..=last];
        let k = (diff_count - 1).min(MAX_EDITS * 2);
        let al = if within_edit_dist(mid_a, mid_b, k) {
            align_edits(parent, first, mid_a, mid_b)
        } else {
            None
        };
        let sb = (diff_count <= MAX_EDITS).then(subs);
        return match (al, sb) {
            (Some(a), Some(b)) => Some(if a.len() < b.len() { a } else { b }),
            (a, b) => a.or(b),
        };
    }
    let p = lcp(parent, s);
    let q = lcs(parent, s).min(parent.len() - p).min(s.len() - p);
    let (mid_p, mid_s) = (&parent[p..parent.len() - q], &s[p..s.len() - q]);
    if !mid_p.is_empty() && !mid_s.is_empty() {
        return align_edits(parent, p, mid_p, mid_s);
    }
    if !mid_p.is_empty() {
        return (mid_p.len() <= MAX_INDEL).then(|| vec![normalize_del(parent, p, mid_p.len())]);
    }
    (mid_s.len() <= MAX_INDEL).then(|| vec![normalize_ins(parent, p, mid_s)])
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
enum Region {
    Both,
    One,
}

fn region(span: (u32, u32), pos: usize) -> Region {
    if span.0 as usize <= pos && pos < span.1 as usize {
        Region::Both
    } else {
        Region::One
    }
}

/// Edit class: region, then substitution (from, to) or indel kind with homopolymer length or
/// indel length.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
enum Class {
    Sub(Region, u8, u8),
    DelHp(Region, u8),
    InsHp(Region, u8),
    DelLen(Region, u8),
    InsLen(Region, u8),
}

fn homopolymer_len(seq: &[u8], pos: usize, base: u8) -> usize {
    seq[pos.min(seq.len())..].iter().take_while(|&&b| b == base).count()
}

fn edit_class(parent: &[u8], span: (u32, u32), e: &Edit) -> Class {
    let reg = region(span, e.pos());
    match e {
        Edit::Sub { from, to, .. } => Class::Sub(reg, *from, *to),
        Edit::Del { pos, seq } | Edit::Ins { pos, seq } => {
            let ins = matches!(e, Edit::Ins { .. });
            if seq.iter().all(|&b| b == seq[0]) {
                let hp = (homopolymer_len(parent, *pos as usize, seq[0]) + ins as usize).min(MAX_HP as usize) as u8;
                if ins {
                    Class::InsHp(reg, hp)
                } else {
                    Class::DelHp(reg, hp)
                }
            } else if ins {
                Class::InsLen(reg, seq.len() as u8)
            } else {
                Class::DelLen(reg, seq.len() as u8)
            }
        }
    }
}

/// Places in `parent` where an edit of each class can occur.
fn opportunities(parent: &[u8], span: (u32, u32), out: &mut HashMap<Class, f64>, weight: f64) {
    let acgt = |b: u8| matches!(b, b'A' | b'C' | b'G' | b'T');
    for (i, &b) in parent.iter().enumerate() {
        if !acgt(b) {
            continue;
        }
        let reg = region(span, i);
        for alt in *b"ACGT" {
            if alt != b {
                *out.entry(Class::Sub(reg, b, alt)).or_insert(0.0) += weight;
            }
        }
        for k in 2..=MAX_INDEL as u8 {
            *out.entry(Class::DelLen(reg, k)).or_insert(0.0) += weight;
            *out.entry(Class::InsLen(reg, k)).or_insert(0.0) += weight;
        }
    }
    let mut i = 0;
    while i < parent.len() {
        let mut j = i;
        while j < parent.len() && parent[j] == parent[i] {
            j += 1;
        }
        if acgt(parent[i]) {
            let reg = region(span, i);
            let run = (j - i).min(MAX_HP as usize) as u8;
            *out.entry(Class::DelHp(reg, run)).or_insert(0.0) += weight;
            *out.entry(Class::InsHp(reg, (run + 1).min(MAX_HP))).or_insert(0.0) += weight;
        }
        i = j;
    }
    for i in 0..=parent.len() {
        let left = if i > 0 { parent[i - 1] } else { 0 };
        let right = if i < parent.len() { parent[i] } else { 0 };
        if left == b'N' || right == b'N' {
            continue;
        }
        let n = b"ACGT".iter().filter(|&&b| b != left && b != right).count();
        let reg = region(span, i.min(parent.len().saturating_sub(1)));
        *out.entry(Class::InsHp(reg, 1)).or_insert(0.0) += weight * n as f64;
    }
}

/// One haplotype as pass 2 sees it.
struct Hap<'a> {
    seq: &'a [u8],
    pairs: u64,
    /// The overlap interval of most of its pairs.
    span: (u32, u32),
}

fn haps(l: &LocusEvidence) -> Vec<Hap<'_>> {
    l.haplotypes
        .iter()
        .map(|h| Hap {
            seq: &h.seq,
            pairs: h.reads,
            span: h.spans.modal(),
        })
        .collect()
}

/// Read-only view of run-level rates for calling and per-sample N/damage estimation.
trait RateModel {
    fn cls_rate(&self, c: &Class) -> Option<f64>;
    fn rate_by_id(&self, locus: &str, id: u32, e: &Edit, floor: f64, sample: u32) -> f64;
    fn rate(&self, locus: &str, parent: &[u8], span: (u32, u32), e: &Edit, sample: u32) -> f64;
    fn others_recurrent(&self, key: &(String, u32, Edit), sample: u32) -> usize;
    fn templates(&self, sample: u32, tot: u64, pairs: u64, j: &Jackpot) -> f64;
    fn sample_damage(&self, sample: u32) -> f64;
    fn sample_genomes(&self, sample: u32) -> f64;
}

/// Run-level error model, with per-sample counts kept for leave-one-out rates.
pub struct Model {
    pseudo: f64,
    /// locus -> allele sequence -> allele id
    alleles: HashMap<String, HashMap<Vec<u8>, u32>>,
    /// (locus, allele id, edit) -> (total error pairs, per-sample error pairs)
    y: HashMap<(String, u32, Edit), (u64, Vec<(u32, u64)>)>,
    /// (locus, allele id) -> (total parent pairs, per-sample parent pairs)
    n: HashMap<(String, u32), (u64, Vec<(u32, u64)>)>,
    /// When loaded from a pinned calibration: total calibrated samples with y >= 0.001 * n.
    recurrent: Option<HashMap<(String, u32, Edit), u32>>,
    leave_one_out: bool,
    cls: HashMap<Class, f64>,
    /// Per sample: input genomes N (estimated and qPCR prior), and the median depth of its loci.
    n_genomes: Vec<f64>,
    prior_genomes: Vec<Option<f64>>,
    median_depth: Vec<f64>,
    /// Per sample: damage rate (C>T/G>A lesions per C/G site and strand, before PCR).
    damage: Vec<f64>,
}

fn add(v: &mut (u64, Vec<(u32, u64)>), sample: u32, x: u64) {
    v.0 += x;
    match v.1.last_mut() {
        Some(last) if last.0 == sample => last.1 += x,
        _ => v.1.push((sample, x)),
    }
}

fn add_own(v: &mut (u64, Vec<(u32, u64)>), sample: u32, x: u64) {
    match v.1.last_mut() {
        Some(last) if last.0 == sample => last.1 += x,
        _ => v.1.push((sample, x)),
    }
}

fn own(v: &(u64, Vec<(u32, u64)>), sample: u32) -> u64 {
    v.1.iter().find(|x| x.0 == sample).map_or(0, |x| x.1)
}

impl Model {
    /// Leave-one-out empirical-Bayes rate of edit `e` from allele `id` at `locus`.
    fn rate_by_id(&self, locus: &str, id: u32, e: &Edit, floor: f64, sample: u32) -> f64 {
        let Some(nv) = self.n.get(&(locus.to_string(), id)) else { return floor };
        let yv = self.y.get(&(locus.to_string(), id, e.clone()));
        let y = yv.map_or(0, |v| if self.leave_one_out { v.0.saturating_sub(own(v, sample)) } else { v.0 }) as f64;
        let n = (if self.leave_one_out { nv.0.saturating_sub(own(nv, sample)) } else { nv.0 }) as f64;
        (y + self.pseudo * floor) / (n + self.pseudo)
    }

    fn rate(&self, locus: &str, parent: &[u8], span: (u32, u32), e: &Edit, sample: u32) -> f64 {
        let floor = *self.cls.get(&edit_class(parent, span, e)).unwrap_or(&DEFAULT_RATE);
        let Some(&id) = self.alleles.get(locus).and_then(|a| a.get(parent)) else {
            return floor;
        };
        let Some(nv) = self.n.get(&(locus.to_string(), id)) else {
            return floor;
        };
        let yv = self.y.get(&(locus.to_string(), id, e.clone()));
        let y = yv.map_or(0, |v| if self.leave_one_out { v.0.saturating_sub(own(v, sample)) } else { v.0 }) as f64;
        let n = (if self.leave_one_out { nv.0.saturating_sub(own(nv, sample)) } else { nv.0 }) as f64;
        (y + self.pseudo * floor) / (n + self.pseudo)
    }
}

/// Minimum child read pairs to count an error in the 1-20% tail for N and damage estimation.
/// Excludes 1-3 read discrete-sampling hits at low-depth loci (e.g. 1/70 = 1.4%).
const TAIL_MIN_READS: u64 = 4;

/// Fits the run-level model. `evidence[i]` is sample i's.
/// What the N and damage estimates need from one sample, collected during the rate fit so the
/// edit search runs once.
#[derive(Default)]
struct Tail {
    /// Per parent: templates per unit N, parent read pairs, its both-read transition sites
    /// (A>G, G>A, C>T, T>C), and its locus, allele id and overlap span (for site-specific rates).
    units: Vec<(f64, u64, [f64; 4], String, u32, (u32, u32))>,
    /// One-substitution transition children seen by both reads at 1-20% of their parent
    /// (>= TAIL_MIN_READS pairs): (transition index, share, key for the recurrence check).
    obs: Vec<(usize, f64, (String, u32, Edit))>,
}

const TRANSITIONS: [(u8, u8); 4] = [(b'A', b'G'), (b'G', b'A'), (b'C', b'T'), (b'T', b'C')];

fn transition_index(from: u8, to: u8) -> Option<usize> {
    TRANSITIONS.iter().position(|&x| x == (from, to))
}

/// One sample's contribution to the run-level fit.
struct SampleCounts {
    n: Vec<((String, u32), u64)>,
    y: Vec<((String, u32, Edit), u64)>,
    cls_y: HashMap<Class, f64>,
    cls_opp: HashMap<Class, f64>,
    tail: Tail,
}

impl RateModel for Model {
    fn cls_rate(&self, c: &Class) -> Option<f64> {
        self.cls.get(c).copied()
    }

    fn rate_by_id(&self, locus: &str, id: u32, e: &Edit, floor: f64, sample: u32) -> f64 {
        Model::rate_by_id(self, locus, id, e, floor, sample)
    }

    fn rate(&self, locus: &str, parent: &[u8], span: (u32, u32), e: &Edit, sample: u32) -> f64 {
        Model::rate(self, locus, parent, span, e, sample)
    }

    fn others_recurrent(&self, key: &(String, u32, Edit), sample: u32) -> usize {
        if let Some(rec) = &self.recurrent {
            let total = *rec.get(key).unwrap_or(&0) as usize;
            if self.leave_one_out {
                let own_y = self.y.get(key).map_or(0, |v| own(v, sample));
                let own_n = self.n.get(&(key.0.clone(), key.1)).map_or(0, |v| own(v, sample));
                let is_own = (own_y > 0 && (own_y as f64) >= 0.001 * own_n.max(1) as f64) as usize;
                total.saturating_sub(is_own)
            } else {
                total
            }
        } else {
            self.y.get(key).map_or(0, |v| {
                let nv = &self.n[&(key.0.clone(), key.1)];
                v.1.iter().filter(|(o, y)| *o != sample && (*y as f64) >= 0.001 * own(nv, *o).max(1) as f64).count()
            })
        }
    }

    fn templates(&self, sample: u32, tot: u64, pairs: u64, j: &Jackpot) -> f64 {
        Model::templates(self, sample, tot, pairs, j)
    }

    fn sample_damage(&self, sample: u32) -> f64 {
        self.damage[sample as usize]
    }

    fn sample_genomes(&self, sample: u32) -> f64 {
        self.n_genomes[sample as usize]
    }
}

/// Parent pairs, one-edit error pairs (each charged to its most abundant one-edit parent), class
/// opportunities and, with jackpots, the error tail, for one sample.
fn sample_counts(ev: &[LocusEvidence], si: usize, m: &Model, p: &Params, collect: bool) -> SampleCounts {
    sample_counts_for(ev, m.median_depth[si], &m.alleles, p, collect)
}

fn sample_counts_for(
    ev: &[LocusEvidence],
    median_depth: f64,
    alleles: &HashMap<String, HashMap<Vec<u8>, u32>>,
    p: &Params,
    collect: bool,
) -> SampleCounts {
    let mut c = SampleCounts { n: Vec::new(), y: Vec::new(), cls_y: HashMap::new(), cls_opp: HashMap::new(), tail: Tail::default() };
    for l in ev {
        let Some(real) = alleles.get(&l.locus) else { continue };
        let hs = haps(l);
        let parents: Vec<(&Hap, u32)> =
            hs.iter().filter(|h| h.pairs >= p.min_parent).filter_map(|h| real.get(h.seq).map(|&id| (h, id))).collect();
        if parents.is_empty() {
            continue;
        }
        let depth: u64 = hs.iter().map(|h| h.pairs).sum();
        let ratio = p.jackpot.as_ref().map_or(1.0, |j| (depth as f64 / median_depth).clamp(j.min_depth_ratio, j.max_depth_ratio));
        for (h, id) in &parents {
            c.n.push(((l.locus.clone(), *id), h.pairs));
            opportunities(h.seq, h.span, &mut c.cls_opp, h.pairs as f64);
            if collect {
                let mut opp = [0.0f64; 4];
                for (i, &b) in h.seq.iter().enumerate() {
                    if region(h.span, i) == Region::Both {
                        if let Some(k) = TRANSITIONS.iter().position(|t| t.0 == b) {
                            opp[k] += 1.0;
                        }
                    }
                }
                c.tail.units.push((ratio * h.pairs as f64 / depth as f64, h.pairs, opp, l.locus.clone(), *id, h.span));
            }
        }
        for s in &hs {
            if real.contains_key(s.seq) {
                continue;
            }
            let mut attributed = false;
            for (par, id) in &parents {
                if par.seq.len().abs_diff(s.seq.len()) > MAX_INDEL {
                    continue;
                }
                let Some(e) = edits(par.seq, s.seq) else { continue };
                if e.len() != 1 {
                    continue;
                }
                let e = e.into_iter().next().unwrap();
                if collect && par.seq.len() == s.seq.len() && s.pairs >= TAIL_MIN_READS {
                    if let Edit::Sub { pos, from, to } = e {
                        let x = s.pairs as f64 / par.pairs as f64;
                        if let (Region::Both, Some(k), true) =
                            (region(par.span, pos as usize), transition_index(from, to), (0.01..0.2).contains(&x))
                        {
                            let known_db = p.db_weight > 0.0
                                && p.db.get(&(l.locus.clone(), s.seq.to_vec())).is_some_and(|&o| o > 0.0);
                            if !known_db {
                                c.tail.obs.push((k, x, (l.locus.clone(), *id, e.clone())));
                            }
                        }
                    }
                }
                if !attributed {
                    *c.cls_y.entry(edit_class(par.seq, par.span, &e)).or_insert(0.0) += s.pairs as f64;
                    c.y.push(((l.locus.clone(), *id, e), s.pairs));
                    attributed = true;
                }
                if !collect {
                    break;
                }
            }
        }
    }
    c
}

fn sample_median_depth(ev: &[LocusEvidence]) -> f64 {
    let mut d: Vec<u64> = ev
        .iter()
        .map(|l| l.haplotypes.iter().map(|h| h.reads).sum())
        .filter(|&x| x > 0)
        .collect();
    d.sort();
    d.get(d.len() / 2).copied().unwrap_or(1) as f64
}

fn median_depths(evidence: &[Vec<LocusEvidence>]) -> Vec<f64> {
    evidence.iter().map(|ev| sample_median_depth(ev)).collect()
}

fn run_indexed<T: Send, F: Fn(usize) -> T + Sync>(len: usize, threads: usize, f: F) -> Vec<(usize, T)> {
    #[cfg(not(target_arch = "wasm32"))]
    if threads > 1 && len > 1 {
        let mut out: Vec<(usize, T)> = std::thread::scope(|scope| {
            let f = &f;
            let handles: Vec<_> = (0..threads)
                .map(|t| scope.spawn(move || (t..len).step_by(threads).map(|i| (i, f(i))).collect::<Vec<_>>()))
                .collect();
            handles.into_iter().flat_map(|h| h.join().unwrap()).collect()
        });
        out.sort_by_key(|x| x.0);
        return out;
    }
    let _ = threads;
    (0..len).map(|i| (i, f(i))).collect()
}

fn estimate_per_sample(m: &mut Model, tails: &[Tail], names: &[String], j: &Jackpot, threads: usize) {
    let site_edits: Option<HashMap<(String, u32), Vec<Edit>>> = j.site_rates.then(|| {
        let mut idx: HashMap<(String, u32), Vec<Edit>> = HashMap::new();
        for (locus, id, e) in m.y.keys() {
            idx.entry((locus.clone(), *id)).or_default().push(e.clone());
        }
        for v in idx.values_mut() {
            v.sort();
        }
        idx
    });
    let site_edits = &site_edits;
    let m_ref = &*m;
    let est = run_indexed(names.len(), threads, |si| {
        let prior = j.densities.get(&names[si]).map(|&d| (j.kappa * d).max(1.0));
        let n = match (prior, j.sigma_n) {
            (Some(n0), None) => n0,
            (prior, sigma) => estimate_genomes(&tails[si], si as u32, m_ref, j, prior.zip(sigma), site_edits.as_ref()),
        };
        (prior, n, estimate_damage(&tails[si], si as u32, n, m_ref, j))
    });
    for (si, (prior, n, d)) in est {
        m.prior_genomes[si] = prior;
        m.n_genomes[si] = n;
        m.damage[si] = d;
    }
}

pub fn fit(evidence: &[Vec<LocusEvidence>], names: &[String], p: &Params, threads: usize) -> Model {
    let mut alleles: HashMap<String, HashMap<Vec<u8>, u32>> = HashMap::new();
    for ev in evidence {
        for l in ev {
            if let Some(h) = l.haplotypes.first() {
                if h.reads >= p.min_parent {
                    let a = alleles.entry(l.locus.clone()).or_default();
                    let k = a.len() as u32;
                    a.entry(h.seq.clone()).or_insert(k);
                }
            }
        }
    }
    let mut m = Model {
        pseudo: p.pseudo,
        alleles,
        y: HashMap::new(),
        n: HashMap::new(),
        recurrent: None,
        leave_one_out: true,
        cls: HashMap::new(),
        n_genomes: vec![f64::INFINITY; evidence.len()],
        prior_genomes: vec![None; evidence.len()],
        damage: vec![0.0; evidence.len()],
        median_depth: median_depths(evidence),
    };
    // Counts per sample, in parallel; merged in sample order. Every count is a whole number of
    // read pairs (or sites x pairs), so the sums are exact and don't depend on the thread count.
    let collect = p.jackpot.is_some();
    let threads = threads.max(1);
    let m_ref = &m;
    let per_sample = run_indexed(evidence.len(), threads, |si| sample_counts(&evidence[si], si, m_ref, p, collect));
    let mut cls_y: HashMap<Class, f64> = HashMap::new();
    let mut cls_opp: HashMap<Class, f64> = HashMap::new();
    let mut tails: Vec<Tail> = Vec::with_capacity(evidence.len());
    for (si, c) in per_sample {
        let si = si as u32;
        for (k, x) in c.n {
            add(m.n.entry(k).or_insert((0, Vec::new())), si, x);
        }
        for (k, x) in c.y {
            add(m.y.entry(k).or_insert((0, Vec::new())), si, x);
        }
        for (k, x) in c.cls_y {
            *cls_y.entry(k).or_insert(0.0) += x;
        }
        for (k, x) in c.cls_opp {
            *cls_opp.entry(k).or_insert(0.0) += x;
        }
        tails.push(c.tail);
    }
    m.cls = cls_y.into_iter().filter_map(|(c, y)| cls_opp.get(&c).map(|&o| (c, y / o))).collect();
    if let Some(j) = &p.jackpot {
        estimate_per_sample(&mut m, &tails, names, j, threads);
    }
    m
}

/// Pinned run-level calibration (`twain calibrate-run`, caller.md R7).
///
/// Holds no sample identifiers: only class error rates, run alleles with total parent pairs, and
/// per-edit error pairs + sample recurrence counts. Calling a single sample with its run's
/// calibration gives bit-for-bit the same calls as calling the full run (exact leave-one-out).
#[derive(Clone)]
pub struct Calibration {
    pub run_name: String,
    pub n_samples: usize,
    pub min_parent: u64,
    pub content_hash: String,
    alleles: HashMap<String, HashMap<Vec<u8>, u32>>,
    n_total: HashMap<(String, u32), u64>,
    y_total: HashMap<(String, u32, Edit), u64>,
    recurrent: HashMap<(String, u32, Edit), u32>,
    cls: HashMap<Class, f64>,
}

fn fmt_reg(r: Region) -> char {
    match r {
        Region::Both => 'B',
        Region::One => 'O',
    }
}

fn parse_reg(s: &str) -> Result<Region> {
    match s {
        "B" => Ok(Region::Both),
        "O" => Ok(Region::One),
        _ => anyhow::bail!("invalid region: {s}"),
    }
}

fn fmt_class(c: &Class) -> String {
    match c {
        Class::Sub(r, f, t) => format!("Sub:{}:{}:{}", fmt_reg(*r), *f as char, *t as char),
        Class::DelHp(r, hp) => format!("DelHp:{}:{hp}", fmt_reg(*r)),
        Class::InsHp(r, hp) => format!("InsHp:{}:{hp}", fmt_reg(*r)),
        Class::DelLen(r, l) => format!("DelLen:{}:{l}", fmt_reg(*r)),
        Class::InsLen(r, l) => format!("InsLen:{}:{l}", fmt_reg(*r)),
    }
}

fn parse_class(s: &str) -> Result<Class> {
    let f: Vec<&str> = s.split(':').collect();
    match f.as_slice() {
        ["Sub", r, a, b] if a.len() == 1 && b.len() == 1 => {
            Ok(Class::Sub(parse_reg(r)?, a.as_bytes()[0], b.as_bytes()[0]))
        }
        ["DelHp", r, n] => Ok(Class::DelHp(parse_reg(r)?, n.parse()?)),
        ["InsHp", r, n] => Ok(Class::InsHp(parse_reg(r)?, n.parse()?)),
        ["DelLen", r, n] => Ok(Class::DelLen(parse_reg(r)?, n.parse()?)),
        ["InsLen", r, n] => Ok(Class::InsLen(parse_reg(r)?, n.parse()?)),
        _ => anyhow::bail!("invalid class key: {s}"),
    }
}

fn fmt_edit(e: &Edit) -> String {
    match e {
        Edit::Sub { pos, from, to } => format!("S:{pos}:{}:{}", *from as char, *to as char),
        Edit::Del { pos, seq } => format!("D:{pos}:{}", String::from_utf8_lossy(seq)),
        Edit::Ins { pos, seq } => format!("I:{pos}:{}", String::from_utf8_lossy(seq)),
    }
}

fn parse_edit(s: &str) -> Result<Edit> {
    let f: Vec<&str> = s.split(':').collect();
    match f.as_slice() {
        ["S", pos, a, b] if a.len() == 1 && b.len() == 1 => Ok(Edit::Sub {
            pos: pos.parse()?,
            from: a.as_bytes()[0],
            to: b.as_bytes()[0],
        }),
        ["D", pos, seq] => Ok(Edit::Del { pos: pos.parse()?, seq: seq.as_bytes().to_vec() }),
        ["I", pos, seq] => Ok(Edit::Ins { pos: pos.parse()?, seq: seq.as_bytes().to_vec() }),
        _ => anyhow::bail!("invalid edit key: {s}"),
    }
}

impl Calibration {
    /// Extracts a `Calibration` (with deterministic `content_hash`) from an already-fitted `Model`.
    pub fn from_model(m: &Model, run_name: &str, min_parent: u64) -> Self {
        let n_total: HashMap<(String, u32), u64> = m.n.iter().map(|(k, v)| (k.clone(), v.0)).collect();
        let mut y_total: HashMap<(String, u32, Edit), u64> = HashMap::with_capacity(m.y.len());
        let mut recurrent: HashMap<(String, u32, Edit), u32> = HashMap::with_capacity(m.y.len());
        for (k, v) in &m.y {
            y_total.insert(k.clone(), v.0);
            if let Some(rec_map) = &m.recurrent {
                if let Some(&r) = rec_map.get(k) {
                    if r > 0 {
                        recurrent.insert(k.clone(), r);
                    }
                }
            } else {
                let nv = &m.n[&(k.0.clone(), k.1)];
                let rec = v
                    .1
                    .iter()
                    .filter(|(o, y)| (*y as f64) >= 0.001 * own(nv, *o).max(1) as f64)
                    .count() as u32;
                if rec > 0 {
                    recurrent.insert(k.clone(), rec);
                }
            }
        }
        let mut cal = Self {
            run_name: run_name.to_string(),
            n_samples: m.n_genomes.len(),
            min_parent,
            content_hash: String::new(),
            alleles: m.alleles.clone(),
            n_total,
            y_total,
            recurrent,
            cls: m.cls.clone(),
        };
        let body = cal.format_body();
        cal.content_hash = format!("{:016x}", fnv1a64(body.as_bytes()));
        cal
    }

    /// Fits a run-level calibration from all samples' level-1 evidence.
    pub fn fit(evidence: &[Vec<LocusEvidence>], names: &[String], run_name: &str, min_parent: u64, threads: usize) -> Self {
        let params = Params {
            log10p: 4.0,
            min_share: 0.005,
            min_reads: 3,
            min_parent,
            pseudo: 2000.0,
            phi: 0.25,
            jackpot: None,
            double_jackpots: true,
            db: HashMap::new(),
            db_weight: 1.0,
        };
        let m = fit(evidence, names, &params, threads);
        Self::from_model(&m, run_name, min_parent)
    }

    fn format_body(&self) -> String {
        let mut s = String::new();
        let mut cls_rows: Vec<(String, f64)> = self.cls.iter().map(|(c, &r)| (fmt_class(c), r)).collect();
        cls_rows.sort_by(|a, b| a.0.cmp(&b.0));
        for (k, r) in cls_rows {
            let _ = writeln!(s, "C\t{k}\t{r:.17e}");
        }
        let mut allele_rows: Vec<(&str, u32, &[u8], u64)> = Vec::new();
        for (locus, map) in &self.alleles {
            for (seq, &id) in map {
                let n = self.n_total.get(&(locus.clone(), id)).copied().unwrap_or(0);
                allele_rows.push((locus.as_str(), id, seq.as_slice(), n));
            }
        }
        allele_rows.sort_by(|a, b| a.0.cmp(b.0).then(a.1.cmp(&b.1)));
        for (locus, id, seq, n) in allele_rows {
            let _ = writeln!(s, "A\t{locus}\t{id}\t{}\t{n}", String::from_utf8_lossy(seq));
        }
        let mut edit_rows: Vec<(&str, u32, &Edit, u64, u32)> = self
            .y_total
            .iter()
            .map(|((locus, id, e), &y)| {
                let rec = self.recurrent.get(&(locus.clone(), *id, e.clone())).copied().unwrap_or(0);
                (locus.as_str(), *id, e, y, rec)
            })
            .collect();
        edit_rows.sort_by(|a, b| a.0.cmp(b.0).then(a.1.cmp(&b.1)).then(a.2.cmp(b.2)));
        for (locus, id, e, y, rec) in edit_rows {
            let _ = writeln!(s, "E\t{locus}\t{id}\t{}\t{y}\t{rec}", fmt_edit(e));
        }
        s
    }

    pub fn to_tsv(&self) -> Result<String> {
        let body = self.format_body();
        let hash = format!("{:016x}", fnv1a64(body.as_bytes()));
        let mut out = String::new();
        writeln!(out, "# twain run calibration (twain {})", env!("CARGO_PKG_VERSION"))?;
        writeln!(out, "# pass1_version: {}", crate::call::PASS1_VERSION)?;
        writeln!(out, "# run: {}", self.run_name)?;
        writeln!(out, "# samples: {}", self.n_samples)?;
        writeln!(out, "# min_parent: {}", self.min_parent)?;
        writeln!(out, "# content_hash: {hash}")?;
        out.push_str(&body);
        Ok(out)
    }

    pub fn write(&self, path: &Path) -> Result<()> {
        let out = self.to_tsv()?;
        fs::write(path, out).with_context(|| format!("writing {}", path.display()))?;
        Ok(())
    }

    pub fn parse(text: &str) -> Result<Self> {
        let mut run_name = String::new();
        let mut n_samples = 0usize;
        let mut min_parent = 50u64;
        let mut content_hash = String::new();
        let mut alleles: HashMap<String, HashMap<Vec<u8>, u32>> = HashMap::new();
        let mut n_total: HashMap<(String, u32), u64> = HashMap::new();
        let mut y_total: HashMap<(String, u32, Edit), u64> = HashMap::new();
        let mut recurrent: HashMap<(String, u32, Edit), u32> = HashMap::new();
        let mut cls: HashMap<Class, f64> = HashMap::new();
        for raw in text.lines() {
            let line = raw.trim_end_matches('\r');
            if let Some(rest) = line.strip_prefix("# ") {
                if let Some(v) = rest.strip_prefix("run: ") {
                    run_name = v.trim().to_string();
                } else if let Some(v) = rest.strip_prefix("samples: ") {
                    n_samples = v.trim().parse()?;
                } else if let Some(v) = rest.strip_prefix("min_parent: ") {
                    min_parent = v.trim().parse()?;
                } else if let Some(v) = rest.strip_prefix("content_hash: ") {
                    content_hash = v.trim().to_string();
                }
                continue;
            }
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let f: Vec<&str> = line.split('\t').collect();
            match f.as_slice() {
                ["C", k, r] => {
                    cls.insert(parse_class(k)?, r.parse()?);
                }
                ["A", locus, id, seq, n] => {
                    let id: u32 = id.parse()?;
                    alleles.entry((*locus).to_string()).or_default().insert(seq.as_bytes().to_vec(), id);
                    n_total.insert(((*locus).to_string(), id), n.parse()?);
                }
                ["E", locus, id, ek, y, rec] => {
                    let id: u32 = id.parse()?;
                    let e = parse_edit(ek)?;
                    let key = ((*locus).to_string(), id, e);
                    y_total.insert(key.clone(), y.parse()?);
                    let r: u32 = rec.parse()?;
                    if r > 0 {
                        recurrent.insert(key, r);
                    }
                }
                _ => anyhow::bail!("malformed calibration row: {line}"),
            }
        }
        let mut cal = Self { run_name, n_samples, min_parent, content_hash, alleles, n_total, y_total, recurrent, cls };
        if cal.content_hash.is_empty() {
            let body = cal.format_body();
            cal.content_hash = format!("{:016x}", fnv1a64(body.as_bytes()));
        }
        Ok(cal)
    }

    pub fn read(path: &Path) -> Result<Self> {
        let text = fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
        Self::parse(&text)
    }
}

/// Two-pass streaming builder for `Calibration` (R7), holding only one sample's evidence in memory
/// at a time. Produces bit-for-bit the same `Calibration` and `content_hash` as `Calibration::fit`.
pub struct CalibrationBuilder {
    run_name: String,
    min_parent: u64,
    n_samples: usize,
    alleles: HashMap<String, HashMap<Vec<u8>, u32>>,
    stub: Option<Model>,
    params: Params,
    n_total: HashMap<(String, u32), u64>,
    y_total: HashMap<(String, u32, Edit), u64>,
    recurrent: HashMap<(String, u32, Edit), u32>,
    cls_y: HashMap<Class, f64>,
    cls_opp: HashMap<Class, f64>,
}

impl CalibrationBuilder {
    pub fn new(run_name: String, min_parent: u64) -> Self {
        Self {
            run_name,
            min_parent,
            n_samples: 0,
            alleles: HashMap::new(),
            stub: None,
            params: Params {
                log10p: 4.0,
                min_share: 0.005,
                min_reads: 3,
                min_parent,
                pseudo: 2000.0,
                phi: 0.25,
                jackpot: None,
                double_jackpots: true,
                db: HashMap::new(),
                db_weight: 1.0,
            },
            n_total: HashMap::new(),
            y_total: HashMap::new(),
            recurrent: HashMap::new(),
            cls_y: HashMap::new(),
            cls_opp: HashMap::new(),
        }
    }

    /// Pass 1 (single-row): register a rank-0 major haplotype directly from a level-1 scan.
    pub fn observe_major(&mut self, locus: &str, seq: &[u8], reads: u64) {
        if reads >= self.min_parent {
            let a = self.alleles.entry(locus.to_string()).or_default();
            if !a.contains_key(seq) {
                let k = a.len() as u32;
                a.insert(seq.to_vec(), k);
            }
        }
    }

    /// Pass 1: register any major allele (`reads >= min_parent`) from one sample.
    pub fn observe_majors(&mut self, ev: &[LocusEvidence]) {
        for l in ev {
            if let Some(h) = l.haplotypes.first() {
                self.observe_major(&l.locus, &h.seq, h.reads);
            }
        }
    }

    /// Transitions from Pass 1 (majors) to Pass 2 (per-sample error counts).
    pub fn begin_counts(&mut self) {
        self.stub = Some(Model {
            pseudo: self.params.pseudo,
            alleles: std::mem::take(&mut self.alleles),
            y: HashMap::new(),
            n: HashMap::new(),
            recurrent: None,
            leave_one_out: true,
            cls: HashMap::new(),
            n_genomes: Vec::new(),
            prior_genomes: Vec::new(),
            damage: Vec::new(),
            median_depth: vec![1.0],
        });
    }

    fn merge_sample_counts(&mut self, c: SampleCounts) {
        self.n_samples += 1;
        let mut own_n: HashMap<(String, u32), u64> = HashMap::new();
        for (k, x) in c.n {
            *own_n.entry(k.clone()).or_insert(0) += x;
            *self.n_total.entry(k).or_insert(0) += x;
        }
        let mut own_y: HashMap<(String, u32, Edit), u64> = HashMap::new();
        for (k, x) in c.y {
            *own_y.entry(k.clone()).or_insert(0) += x;
            *self.y_total.entry(k).or_insert(0) += x;
        }
        for (k, y) in own_y {
            let n = own_n.get(&(k.0.clone(), k.1)).copied().unwrap_or(0).max(1);
            if (y as f64) >= 0.001 * n as f64 {
                *self.recurrent.entry(k).or_insert(0) += 1;
            }
        }
        for (k, x) in c.cls_y {
            *self.cls_y.entry(k).or_insert(0.0) += x;
        }
        for (k, x) in c.cls_opp {
            *self.cls_opp.entry(k).or_insert(0.0) += x;
        }
    }

    /// Pass 2: accumulate parent pairs, error pairs, recurrence counts, and class opportunities
    /// from one sample, then drop the sample.
    pub fn observe_counts(&mut self, ev: &[LocusEvidence]) {
        if self.stub.is_none() {
            self.begin_counts();
        }
        let m = self.stub.as_ref().unwrap();
        let c = sample_counts(ev, 0, m, &self.params, false);
        self.merge_sample_counts(c);
    }

    /// Pass 2 (parallel chunk): accumulate a bounded batch of samples in parallel across
    /// `threads`, merging in batch order for exact bit-for-bit reproducibility.
    pub fn observe_counts_batch(&mut self, batch: &[Vec<LocusEvidence>], threads: usize) {
        if batch.is_empty() {
            return;
        }
        if self.stub.is_none() {
            self.begin_counts();
        }
        let m = self.stub.as_ref().unwrap();
        let params = &self.params;
        let per_sample = run_indexed(batch.len(), threads.max(1), |i| sample_counts(&batch[i], 0, m, params, false));
        for (_, c) in per_sample {
            self.merge_sample_counts(c);
        }
    }

    pub fn finish(mut self) -> Calibration {
        let alleles = self.stub.take().map_or(self.alleles, |m| m.alleles);
        let cls: HashMap<Class, f64> = self
            .cls_y
            .into_iter()
            .filter_map(|(c, y)| self.cls_opp.get(&c).map(|&o| (c, y / o)))
            .collect();
        let mut cal = Calibration {
            run_name: self.run_name,
            n_samples: self.n_samples,
            min_parent: self.min_parent,
            content_hash: String::new(),
            alleles,
            n_total: self.n_total,
            y_total: self.y_total,
            recurrent: self.recurrent,
            cls,
        };
        let body = cal.format_body();
        cal.content_hash = format!("{:016x}", fnv1a64(body.as_bytes()));
        cal
    }
}

pub type DbOdds = HashMap<(String, Vec<u8>), f64>;

/// Extracts `# content_hash:` from an allele-database snapshot TSV, or computes FNV-1a64 over its
/// non-comment body if the header is absent.
pub fn db_content_hash(text: &str) -> String {
    for line in text.lines() {
        let trimmed = line.trim_end_matches('\r');
        if let Some(h) = trimmed.strip_prefix("# content_hash: ") {
            let h = h.trim();
            if !h.is_empty() {
                return h.to_string();
            }
        }
    }
    let mut body = String::new();
    for line in text
        .lines()
        .map(|l| l.trim_end_matches('\r'))
        .filter(|l| !l.starts_with('#') && !l.is_empty())
    {
        body.push_str(line);
        body.push('\n');
    }
    fnv1a64_hex(body.as_bytes())
}

/// Parses an allele-database snapshot TSV together with its `content_hash`, without requiring Parquet.
pub fn parse_db_str_with_hash(text: &str) -> Result<(DbOdds, String)> {
    let mut out = HashMap::new();
    for line in text.lines().map(|l| l.trim_end_matches('\r')).filter(|l| !l.starts_with('#')).skip(1) {
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() >= 7 {
            out.insert((f[0].to_string(), f[1].as_bytes().to_vec()), f[6].parse::<f64>()?);
        }
    }
    Ok((out, db_content_hash(text)))
}

/// Parses an allele-database snapshot TSV (same format as `db::load`), without requiring Parquet.
pub fn parse_db_str(text: &str) -> Result<DbOdds> {
    Ok(parse_db_str_with_hash(text)?.0)
}

/// Parses a two-column `sample\tdensity` TSV (skipping comments/header/non-numeric rows).
pub fn parse_densities_str(text: &str) -> HashMap<String, f64> {
    let mut out = HashMap::new();
    for line in text.lines() {
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() >= 2 {
            if let Ok(v) = f[1].parse::<f64>() {
                if v.is_finite() && v > 0.0 {
                    out.insert(f[0].to_string(), v);
                }
            }
        }
    }
    out
}

/// Builds a calling model from a pinned run calibration (`twain calibrate-run`), computing each
/// sample's own error tail, N and damage independently (batch-invariant, R7).
pub fn from_calibration(
    cal: Calibration,
    evidence: &[Vec<LocusEvidence>],
    names: &[String],
    p: &Params,
    leave_one_out: bool,
    threads: usize,
) -> Model {
    let mut m = Model {
        pseudo: p.pseudo,
        alleles: cal.alleles,
        y: cal.y_total.into_iter().map(|(k, v)| (k, (v, Vec::new()))).collect(),
        n: cal.n_total.into_iter().map(|(k, v)| (k, (v, Vec::new()))).collect(),
        recurrent: Some(cal.recurrent),
        leave_one_out,
        cls: cal.cls,
        n_genomes: vec![f64::INFINITY; evidence.len()],
        prior_genomes: vec![None; evidence.len()],
        damage: vec![0.0; evidence.len()],
        median_depth: median_depths(evidence),
    };
    let collect = p.jackpot.is_some();
    let threads = threads.max(1);
    let m_ref = &m;
    let per_sample = run_indexed(evidence.len(), threads, |si| sample_counts(&evidence[si], si, m_ref, p, collect));
    let mut tails: Vec<Tail> = Vec::with_capacity(evidence.len());
    for (si, c) in per_sample {
        let si = si as u32;
        if leave_one_out {
            for (k, x) in c.n {
                if let Some(v) = m.n.get_mut(&k) {
                    add_own(v, si, x);
                }
            }
            for (k, x) in c.y {
                if let Some(v) = m.y.get_mut(&k) {
                    add_own(v, si, x);
                }
            }
        }
        tails.push(c.tail);
    }
    if let Some(j) = &p.jackpot {
        estimate_per_sample(&mut m, &tails, names, j, threads);
    }
    m
}

fn is_damage(from: u8, to: u8) -> bool {
    matches!((from, to), (b'C', b'T') | (b'G', b'A'))
}

/// Shared read-only context for streaming per-sample calling against a pinned `Calibration` (R7).
///
/// Built once per run/worker and shared immutably across threads without cloning `Calibration` or
/// mutating global per-sample count tables.
pub struct CalibratedContext {
    pub cal: Calibration,
    pub leave_one_out: bool,
    site_edits: Option<HashMap<(String, u32), Vec<Edit>>>,
}

impl CalibratedContext {
    pub fn new(cal: Calibration, leave_one_out: bool, site_rates: bool) -> Self {
        let site_edits = site_rates.then(|| {
            let mut idx: HashMap<(String, u32), Vec<Edit>> = HashMap::new();
            for (locus, id, e) in cal.y_total.keys() {
                idx.entry((locus.clone(), *id)).or_default().push(e.clone());
            }
            for v in idx.values_mut() {
                v.sort();
            }
            idx
        });
        Self { cal, leave_one_out, site_edits }
    }

    pub fn calibration_ref(&self, pinned: bool) -> CalibrationRef {
        CalibrationRef::from_calibration(&self.cal, pinned, self.leave_one_out)
    }
}

/// Output of calling one sample against a shared `CalibratedContext`.
pub struct SampleCallResult {
    pub prior_genomes: Option<f64>,
    pub genomes: f64,
    pub damage: f64,
    pub candidates: Vec<Vec<Candidate>>,
}

struct SampleView<'a> {
    pseudo: f64,
    cal: &'a Calibration,
    leave_one_out: bool,
    own_n: HashMap<(String, u32), u64>,
    own_y: HashMap<(String, u32, Edit), u64>,
    n_genomes: f64,
    median_depth: f64,
    damage: f64,
}

impl<'a> RateModel for SampleView<'a> {
    fn cls_rate(&self, c: &Class) -> Option<f64> {
        self.cal.cls.get(c).copied()
    }

    fn rate_by_id(&self, locus: &str, id: u32, e: &Edit, floor: f64, _sample: u32) -> f64 {
        let nk = (locus.to_string(), id);
        let Some(&nt) = self.cal.n_total.get(&nk) else { return floor };
        let yk = (nk.0.clone(), id, e.clone());
        let yt = self.cal.y_total.get(&yk).copied().unwrap_or(0);
        let y = (if self.leave_one_out { yt.saturating_sub(self.own_y.get(&yk).copied().unwrap_or(0)) } else { yt }) as f64;
        let n = (if self.leave_one_out { nt.saturating_sub(self.own_n.get(&nk).copied().unwrap_or(0)) } else { nt }) as f64;
        (y + self.pseudo * floor) / (n + self.pseudo)
    }

    fn rate(&self, locus: &str, parent: &[u8], span: (u32, u32), e: &Edit, sample: u32) -> f64 {
        let floor = *self.cal.cls.get(&edit_class(parent, span, e)).unwrap_or(&DEFAULT_RATE);
        let Some(&id) = self.cal.alleles.get(locus).and_then(|a| a.get(parent)) else {
            return floor;
        };
        self.rate_by_id(locus, id, e, floor, sample)
    }

    fn others_recurrent(&self, key: &(String, u32, Edit), _sample: u32) -> usize {
        let total = self.cal.recurrent.get(key).copied().unwrap_or(0) as usize;
        if self.leave_one_out {
            let own_y = self.own_y.get(key).copied().unwrap_or(0);
            let own_n = self.own_n.get(&(key.0.clone(), key.1)).copied().unwrap_or(0);
            let is_own = (own_y > 0 && (own_y as f64) >= 0.001 * own_n.max(1) as f64) as usize;
            total.saturating_sub(is_own)
        } else {
            total
        }
    }

    fn templates(&self, _sample: u32, tot: u64, pairs: u64, j: &Jackpot) -> f64 {
        let ratio = (tot as f64 / self.median_depth).clamp(j.min_depth_ratio, j.max_depth_ratio);
        (self.n_genomes * ratio * pairs as f64 / tot as f64).max(1.0)
    }

    fn sample_damage(&self, _sample: u32) -> f64 {
        self.damage
    }

    fn sample_genomes(&self, _sample: u32) -> f64 {
        self.n_genomes
    }
}

/// Calls one sample independently against a shared `CalibratedContext` (bit-for-bit identical to
/// `from_calibration` + `call_locus`, with O(1 sample) memory and zero cloning of `Calibration`).
pub fn call_sample_calibrated(
    ctx: &CalibratedContext,
    ev: &[LocusEvidence],
    sample_name: &str,
    p: &Params,
) -> SampleCallResult {
    let median_depth = sample_median_depth(ev);
    let collect = p.jackpot.is_some();
    let c = sample_counts_for(ev, median_depth, &ctx.cal.alleles, p, collect);
    let mut own_n: HashMap<(String, u32), u64> = HashMap::new();
    let mut own_y: HashMap<(String, u32, Edit), u64> = HashMap::new();
    if ctx.leave_one_out {
        for (k, x) in c.n {
            if ctx.cal.n_total.contains_key(&k) {
                *own_n.entry(k).or_insert(0) += x;
            }
        }
        for (k, x) in c.y {
            if ctx.cal.y_total.contains_key(&k) {
                *own_y.entry(k).or_insert(0) += x;
            }
        }
    }
    let mut view = SampleView {
        pseudo: p.pseudo,
        cal: &ctx.cal,
        leave_one_out: ctx.leave_one_out,
        own_n,
        own_y,
        n_genomes: f64::INFINITY,
        median_depth,
        damage: 0.0,
    };
    let prior_genomes = if let Some(j) = &p.jackpot {
        let prior = j.densities.get(sample_name).map(|&d| (j.kappa * d).max(1.0));
        let site_edits = if j.site_rates { ctx.site_edits.as_ref() } else { None };
        let n = match (prior, j.sigma_n) {
            (Some(n0), None) => n0,
            (prior, sigma) => estimate_genomes(&c.tail, 0, &view, j, prior.zip(sigma), site_edits),
        };
        let d = estimate_damage(&c.tail, 0, n, &view, j);
        view.n_genomes = n;
        view.damage = d;
        prior
    } else {
        None
    };
    let candidates = ev.iter().map(|l| call_locus_with(l, 0, &view, p)).collect();
    SampleCallResult {
        prior_genomes,
        genomes: view.n_genomes,
        damage: view.damage,
        candidates,
    }
}

/// Observed counts in [1%, 2%) and [2%, 20%) of the sample's non-recurrent transition errors of
/// the selected kinds (>= TAIL_MIN_READS), and per parent (templates per unit N, parent read pairs,
/// per-cycle polymerase rate x sites, damage-eligible sites).
fn tail_counts<M: RateModel>(
    t: &Tail,
    si: u32,
    m: &M,
    j: &Jackpot,
    kinds: &[usize],
    site_edits: Option<&HashMap<(String, u32), Vec<Edit>>>,
) -> ([f64; 2], Vec<(f64, u64, f64, f64)>) {
    let mut observed = [0.0f64; 2];
    for (k, x, key) in &t.obs {
        if !kinds.contains(k) {
            continue;
        }
        if site_edits.is_some() {
            // site-specific rates: hotspot sites stay in, with their own (higher) rates
            observed[(*x >= 0.02) as usize] += 1.0;
            continue;
        }
        // recurrent changes (>= 0.1% in >= 3 other samples) are hotspots, not jackpots
        if m.others_recurrent(key, si) < 3 {
            observed[(*x >= 0.02) as usize] += 1.0;
        }
    }
    let mu: Vec<f64> = TRANSITIONS
        .iter()
        .map(|&(f, to)| m.cls_rate(&Class::Sub(Region::Both, f, to)).unwrap_or(0.0) * (1.0 + j.eta) / j.cycles)
        .collect();
    let units = t
        .units
        .iter()
        .map(|(per_n, par_pairs, opp, locus, id, span)| {
            let mut mu_opp: f64 = kinds.iter().map(|&k| mu[k] * opp[k]).sum();
            if let Some(idx) = site_edits {
                // add each observed site's rate above its class rate (expected jackpots are
                // linear in the per-site rate)
                for e in idx.get(&(locus.clone(), *id)).map_or(&[][..], |v| v.as_slice()) {
                    if let Edit::Sub { pos, from, to } = e {
                        if let (Some(k), Region::Both) = (transition_index(*from, *to), region(*span, *pos as usize)) {
                            if kinds.contains(&k) {
                                let floor = m.cls_rate(&Class::Sub(Region::Both, *from, *to)).unwrap_or(DEFAULT_RATE);
                                let r = m.rate_by_id(locus, *id, e, floor, si);
                                mu_opp += (r - floor).max(0.0) * (1.0 + j.eta) / j.cycles;
                            }
                        }
                    }
                }
            }
            let dmg: f64 = kinds.iter().filter(|&&k| is_damage(TRANSITIONS[k].0, TRANSITIONS[k].1)).map(|&k| opp[k]).sum();
            (*per_n, *par_pairs, mu_opp, dmg)
        })
        .collect();
    (observed, units)
}

/// P(Y >= k) for Y ~ NegativeBinomial(mean, shape = r), i.e. Poisson(S) with S ~ Gamma(r, r/mean).
/// Exact identity: P(Y >= k) = I_q(k, r) where q = mean / (r + mean) and p = 1 - q = r / (r + mean).
fn nb_upper(k: u64, mean: f64, r: f64) -> f64 {
    if k == 0 {
        return 1.0;
    }
    if mean <= 0.0 {
        return 0.0;
    }
    if !mean.is_finite() {
        return 1.0;
    }
    let denom = r + mean;
    reg_inc_beta(k as f64, r, mean / denom, r / denom)
}

/// Expected errors in [1%, 2%) and [2%, 20%) (with >= TAIL_MIN_READS pairs) for N genomes and
/// damage rate delta, accounting for discrete read sampling at each parent's depth.
fn expected_tail(units: &[(f64, u64, f64, f64)], n: f64, delta: f64, j: &Jackpot) -> [f64; 2] {
    let mut e = [0.0f64; 2];
    for &(per_n, par_pairs, mu_opp, dmg_opp) in units {
        let d = par_pairs as f64;
        let k1 = ((0.01 * d).ceil() as u64).max(TAIL_MIN_READS);
        let k2 = ((0.02 * d).ceil() as u64).max(TAIL_MIN_READS);
        let k3 = ((0.20 * d).ceil() as u64).max(TAIL_MIN_READS);
        if k2 >= k3 && k1 >= k2 {
            continue;
        }
        let bins = |t: f64, c: usize| {
            let mean = d / (2.0 * t * (1.0 + j.eta).powi(c as i32));
            let p2 = nb_upper(k2, mean, j.alpha);
            let b0 = if k1 < k2 { (nb_upper(k1, mean, j.alpha) - p2).max(0.0) } else { 0.0 };
            let b1 = if k2 < k3 { (p2 - nb_upper(k3, mean, j.alpha)).max(0.0) } else { 0.0 };
            [b0, b1]
        };
        let t = (n * per_n).max(1.0);
        if mu_opp > 0.0 {
            for c in 1..=j.cmax {
                let lam = 2.0 * t * (1.0 + j.eta).powi(c as i32 - 1) * mu_opp;
                let b = bins(t, c);
                e[0] += lam * b[0];
                e[1] += lam * b[1];
            }
        }
        if delta > 0.0 && dmg_opp > 0.0 {
            let lam = 2.0 * t * delta * dmg_opp;
            let b = bins(t, 0);
            e[0] += lam * b[0];
            e[1] += lam * b[1];
        }
    }
    e
}

fn poisson_loglik(observed: &[f64; 2], e: &[f64; 2]) -> f64 {
    (0..2).map(|b| observed[b] * (e[b] + 1e-12).ln() - e[b]).sum()
}

/// The sample's damage rate: the delta that best explains its non-recurrent C>T/G>A errors at
/// 1-2% and 2-20%, given its N and the run's polymerase rates (grid ML; 0 when polymerase
/// errors explain them).
fn estimate_damage<M: RateModel>(t: &Tail, si: u32, n: f64, m: &M, j: &Jackpot) -> f64 {
    if !n.is_finite() {
        return 0.0;
    }
    let (observed, units) = tail_counts(t, si, m, j, &[1, 2], None);
    std::iter::once(0.0)
        .chain((0..=45).map(|k| 10f64.powf(-7.0 + k as f64 / 10.0))) // 1e-7 .. 3e-3
        .map(|d| (poisson_loglik(&observed, &expected_tail(&units, n, d, j)), d))
        .fold((f64::NEG_INFINITY, 0.0), |a, b| if b.0 > a.0 + 1e-9 { b } else { a })
        .1
}

/// Continued fraction for the regularised incomplete beta function (modified Lentz, NR §6.4).
fn betacf(a: f64, b: f64, x: f64) -> f64 {
    const MAX_ITER: usize = 500;
    const EPS: f64 = 3e-15;
    const FPMIN: f64 = 1e-300;
    let qab = a + b;
    let qap = a + 1.0;
    let qam = a - 1.0;
    let mut c = 1.0;
    let mut d = 1.0 - qab * x / qap;
    if d.abs() < FPMIN {
        d = FPMIN;
    }
    d = 1.0 / d;
    let mut h = d;
    for m in 1..=MAX_ITER {
        let mf = m as f64;
        let m2 = 2.0 * mf;
        let aa = mf * (b - mf) * x / ((qam + m2) * (a + m2));
        d = 1.0 + aa * d;
        if d.abs() < FPMIN {
            d = FPMIN;
        }
        c = 1.0 + aa / c;
        if c.abs() < FPMIN {
            c = FPMIN;
        }
        d = 1.0 / d;
        h *= d * c;
        let aa = -(a + mf) * (qab + mf) * x / ((a + m2) * (qap + m2));
        d = 1.0 + aa * d;
        if d.abs() < FPMIN {
            d = FPMIN;
        }
        c = 1.0 + aa / c;
        if c.abs() < FPMIN {
            c = FPMIN;
        }
        d = 1.0 / d;
        let del = d * c;
        h *= del;
        if (del - 1.0).abs() < EPS {
            break;
        }
    }
    h
}

/// Regularised incomplete beta function I_x(a, b) = P(Beta(a, b) <= x), given x and omx = 1 - x.
fn reg_inc_beta(a: f64, b: f64, x: f64, omx: f64) -> f64 {
    if x <= 0.0 {
        return 0.0;
    }
    if omx <= 0.0 {
        return 1.0;
    }
    let log_x = if x <= 0.5 { x.ln() } else { (-omx).ln_1p() };
    let log_omx = if omx <= 0.5 { omx.ln() } else { (-x).ln_1p() };
    let log_bt = lgamma(a + b) - lgamma(a) - lgamma(b) + a * log_x + b * log_omx;
    let bt = log_bt.exp();
    if x < (a + 1.0) / (a + b + 2.0) {
        (bt * betacf(a, b, x) / a).clamp(0.0, 1.0)
    } else {
        (1.0 - bt * betacf(b, a, omx) / b).clamp(0.0, 1.0)
    }
}

/// Input genomes N from the sample's own error tail: the N that best explains how many of its
/// non-recurrent A>G/T>C errors seen by both reads reach 1-2% and 2-20% of their parent
/// (>= TAIL_MIN_READS pairs), given the run's rates (Poisson likelihood over a grid of N).
/// C>T/G>A are left out so damage can't pose as a small N. With `prior` = (kappa x density, sigma),
/// the qPCR prior log N ~ Normal(log(kappa x density), sigma^2) is added (MAP); without, a weak
/// regulariser keeps zero-error samples from drifting to the top of the grid, and uninformative
/// ultra-low-depth samples fall back to the prior (or conservative N = 2).
fn estimate_genomes<M: RateModel>(
    t: &Tail,
    si: u32,
    m: &M,
    j: &Jackpot,
    prior: Option<(f64, f64)>,
    site_edits: Option<&HashMap<(String, u32), Vec<Edit>>>,
) -> f64 {
    let (observed, units) = tail_counts(t, si, m, j, &[0, 3], site_edits);
    let e_at_2 = expected_tail(&units, 2.0, 0.0, j);
    if e_at_2[0] + e_at_2[1] < 0.5 && observed[0] + observed[1] == 0.0 {
        return prior.map_or(2.0, |(n0, _)| n0);
    }
    let grid: Vec<f64> = (0..=60).map(|k| 2.0 * 10f64.powf(k as f64 / 15.0)).collect(); // 2 .. 20,000
    let weak_prior = (30.0f64, 2.5f64);
    grid.into_iter()
        .map(|n| {
            let (n0, sd) = prior.unwrap_or(weak_prior);
            let lp = -0.5 * ((n.ln() - n0.ln()) / sd).powi(2);
            (poisson_loglik(&observed, &expected_tail(&units, n, 0.0, j)) + lp, n)
        })
        .max_by(|a, b| a.0.total_cmp(&b.0))
        .map_or(f64::INFINITY, |x| x.1)
}

impl Model {
    /// The sample's input genomes (for the run log).
    pub fn genomes(&self, sample: u32) -> f64 {
        self.n_genomes[sample as usize]
    }

    /// The sample's qPCR prior genomes (kappa x density), when density was given.
    pub fn prior_genomes(&self, sample: u32) -> Option<f64> {
        self.prior_genomes[sample as usize]
    }

    /// The sample's damage rate (for the run log).
    pub fn damage(&self, sample: u32) -> f64 {
        self.damage[sample as usize]
    }
}

pub(crate) fn lgamma(x: f64) -> f64 {
    // Lanczos approximation (g = 7, n = 9), accurate to ~1e-13 for x > 0.
    const G: [f64; 9] = [
        0.999_999_999_999_809_9,
        676.520_368_121_885_1,
        -1_259.139_216_722_402_8,
        771.323_428_777_653_1,
        -176.615_029_162_140_6,
        12.507_343_278_686_905,
        -0.138_571_095_265_720_12,
        9.984_369_578_019_572e-6,
        1.505_632_735_149_311_6e-7,
    ];
    if x < 0.5 {
        return (std::f64::consts::PI / (std::f64::consts::PI * x).sin()).ln() - lgamma(1.0 - x);
    }
    let x = x - 1.0;
    let mut a = G[0];
    let t = x + 7.5;
    for (i, g) in G.iter().enumerate().skip(1) {
        a += g / (x + i as f64);
    }
    0.5 * (2.0 * std::f64::consts::PI).ln() + (x + 0.5) * t.ln() - t + a.ln()
}

/// log10 P(X >= n), X ~ Poisson(lam), for n > lam.
fn log10_tail_poisson(n: u64, lam: f64) -> f64 {
    if lam <= 0.0 {
        return f64::NEG_INFINITY;
    }
    let nf = n as f64;
    if nf <= lam {
        return 0.0;
    }
    let logp = nf * lam.ln() - lam - lgamma(nf + 1.0) - (1.0 - lam / (nf + 1.0)).ln();
    (logp / std::f64::consts::LN_10).min(0.0)
}

/// log10 P(X >= n) for a negative binomial with this mean and variance mean + phi mean^2.
fn log10_tail_nb(n: u64, mean: f64, phi: f64) -> f64 {
    if mean <= 0.0 {
        return f64::NEG_INFINITY;
    }
    if (n as f64) <= mean {
        return 0.0;
    }
    if phi <= 0.0 || mean * phi < 1e-6 {
        return log10_tail_poisson(n, mean);
    }
    let r = 1.0 / phi;
    let p = r / (r + mean);
    let nf = n as f64;
    let logpmf = lgamma(nf + r) - lgamma(r) - lgamma(nf + 1.0) + r * p.ln() + nf * (-p).ln_1p();
    let (mut total, mut term, mut k) = (1.0f64, 1.0f64, nf);
    loop {
        term *= (k + r) / (k + 1.0) * (1.0 - p);
        total += term;
        k += 1.0;
        if term < 1e-12 * total || k - nf > 100_000.0 {
            break;
        }
    }
    ((logpmf + total.ln()) / std::f64::consts::LN_10).min(0.0)
}

impl Model {
    /// Templates of a parent with `pairs` of the locus's `tot` read pairs in sample `sample`.
    fn templates(&self, sample: u32, tot: u64, pairs: u64, j: &Jackpot) -> f64 {
        let ratio = (tot as f64 / self.median_depth[sample as usize]).clamp(j.min_depth_ratio, j.max_depth_ratio);
        (self.n_genomes[sample as usize] * ratio * pairs as f64 / tot as f64).max(1.0)
    }
}

/// log10 P(Y >= n) under the jackpot null: background mean `bg` pairs (sequencing errors, other
/// parents, late cycles: `late`) plus, from the main parent (`np` pairs, `t` templates), a
/// jackpot from early cycle c with probability 1 - exp(-lambda_c), where lambda_c =
/// 2T (1+eta)^(c-1) mus[c-1] and the jackpot reaches 1/(2T (1+eta)^c) of the parent.
/// `delta` > 0 adds damage: a cycle-0 jackpot (lesions before PCR) reaching 1/(2T).
#[allow(clippy::too_many_arguments)]
fn log10_tail_jackpot(n: u64, bg: f64, np: f64, t: f64, mus: &[f64], late: f64, delta: f64, phi: f64, j: &Jackpot) -> f64 {
    let base = bg + late;
    let mut comps: Vec<(f64, f64)> = mus
        .iter()
        .enumerate()
        .map(|(i, mu)| {
            let c = i as i32 + 1;
            (2.0 * t * (1.0 + j.eta).powi(c - 1) * mu, 2.0 * t * (1.0 + j.eta).powi(c))
        })
        .collect();
    if delta > 0.0 {
        comps.push((2.0 * t * delta, 2.0 * t));
    }
    let total_w: f64 = comps.iter().map(|(lam, _)| -(-lam).exp_m1()).sum();
    if comps.iter().any(|(lam, _)| *lam > 0.3) || total_w > 0.5 {
        // many early mutants (high-rate edits such as long-homopolymer stutter): moment-matched
        let mean = base + np * comps.iter().map(|(l, m)| l / m).sum::<f64>();
        let var_extra = np * np * comps.iter().map(|(l, m)| l * (1.0 + 1.0 / j.alpha) / (m * m)).sum::<f64>();
        return log10_tail_nb(n, mean, (var_extra / (mean * mean)).max(phi));
    }
    let ln10 = std::f64::consts::LN_10;
    let mut terms = Vec::with_capacity(comps.len() + 1);
    for (lam, m) in &comps {
        let w = -(-lam).exp_m1();
        if w > 0.0 {
            terms.push(w.ln() + ln10 * log10_tail_nb(n, base + np / m, 1.0 / j.alpha));
        }
    }
    terms.push((1.0 - total_w).ln() + ln10 * log10_tail_nb(n, base, phi));
    let mx = terms.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
    if mx == f64::NEG_INFINITY {
        return f64::NEG_INFINITY;
    }
    let lse = mx + terms.iter().map(|t| (t - mx).exp()).sum::<f64>().ln();
    (lse / ln10).min(0.0)
}

/// The jackpot-eligible part of a candidate's null from one parent.
struct JackpotTerm {
    np: f64,
    t: f64,
    /// per-cycle rate of making the candidate from the parent, cycles 1..cmax
    mus: Vec<f64>,
    /// mean pairs from late cycles
    late: f64,
    delta: f64,
    /// expected pairs from this parent (for choosing the main parent)
    weight: f64,
}

fn complex_rate(p: &[u8], s: &[u8]) -> f64 {
    let d = p.iter().zip(s).filter(|(a, b)| a != b).count() + p.len().abs_diff(s.len());
    COMPLEX_RATE_PER_BASE.powi(d.max(1) as i32)
}

/// Per-mechanism continuous artifact scores emitted as dedicated columns in `calls.tsv`.
#[derive(Default, Clone, Copy, Debug)]
pub struct MechanismScores {
    /// Max parent-to-child ratio min(reads_A, reads_B) / reads across exact chimeric parent pairs
    /// among already-called alleles (0 when not structurally chimeric).
    pub chimera_score: f64,
    /// Max calibrated per-read error rate across 1-edit homopolymer/STR stutter parents (0 when
    /// not a stutter edit).
    pub stutter_rate: f64,
    /// log10 null-tail shift attributable to the sample's fitted DNA damage delta (0 when none).
    pub damage_delta: f64,
    /// Max site_rate / class_rate across edits when all 1-2 edits lie outside R1∩R2 overlap (0
    /// when any edit is confirmed in the overlap or >2 edits away).
    pub single_read_ratio: f64,
}

/// One haplotype pass 2 tested (or the locus major, which is always called).
pub struct Candidate {
    /// Index into the locus's haplotypes.
    pub hap: usize,
    /// log10 of the null tail probability (NaN for the major).
    pub log10_tail: f64,
    /// log10 database prior odds (0 = neutral).
    pub log10_odds: f64,
    /// Fewest edits from any more abundant haplotype (0 for the major; 99 when none is close).
    pub edits: usize,
    pub called: bool,
    /// Artifact mechanism flags (M2, caller.md): chimera, stutter, damage, single_read_site,
    /// low_confidence. Populated for called minor alleles; calls are flagged, not removed.
    pub flags: Vec<&'static str>,
    /// Continuous scores backing each M2 artifact mechanism.
    pub scores: MechanismScores,
}

/// Calls one locus of sample `sample`: every haplotype tested, with its evidence and decision.
pub fn call_locus(l: &LocusEvidence, sample: u32, m: &Model, p: &Params) -> Vec<Candidate> {
    call_locus_with(l, sample, m, p)
}

fn call_locus_with<M: RateModel>(l: &LocusEvidence, sample: u32, m: &M, p: &Params) -> Vec<Candidate> {
    let hs = haps(l);
    let Some(first) = hs.first() else { return Vec::new() };
    if first.pairs < p.min_reads {
        return Vec::new();
    }
    let tot: u64 = hs.iter().map(|h| h.pairs).sum();
    let mut called = vec![Candidate {
        hap: 0,
        log10_tail: f64::NAN,
        log10_odds: 0.0,
        edits: 0,
        called: true,
        flags: Vec::new(),
        scores: MechanismScores::default(),
    }];
    let mut called_haps: Vec<&Hap> = vec![first];
    for (k, s) in hs.iter().enumerate().skip(1) {
        if s.pairs < p.min_reads || (s.pairs as f64) < p.min_share * tot as f64 {
            break;
        }
        // Expected error pairs from every more abundant haplotype; for one- and two-edit
        // children the molecule part is kept apart for the jackpot model (main parent only).
        let mut lam = 0.0;
        let mut best: Option<JackpotTerm> = None;
        let mut fewest = 99usize;
        for par in &hs {
            if par.pairs < s.pairs || par.seq == s.seq {
                continue;
            }
            if par.seq.len().abs_diff(s.seq.len()) > MAX_INDEL {
                lam += par.pairs as f64 * complex_rate(par.seq, s.seq);
                continue;
            }
            let Some(es) = edits(par.seq, s.seq) else {
                lam += par.pairs as f64 * complex_rate(par.seq, s.seq);
                continue;
            };
            fewest = fewest.min(es.len());
            let rates: Vec<f64> = es.iter().map(|e| m.rate(&l.locus, par.seq, par.span, e, sample)).collect();
            let r: f64 = rates.iter().product();
            let Some(j) = &p.jackpot else {
                lam += par.pairs as f64 * r;
                continue;
            };
            if es.len() > 2 || (es.len() == 2 && !p.double_jackpots) {
                lam += par.pairs as f64 * r;
                continue;
            }
            // molecule part: at single-read bases, at most the both-read rate of the class
            let mol: Vec<f64> = es
                .iter()
                .zip(&rates)
                .map(|(e, &re)| match region(par.span, e.pos()) {
                    Region::Both => re,
                    Region::One => {
                        let both = (par.span.0.min(e.pos() as u32), (e.pos() + 1) as u32);
                        re.min(m.cls_rate(&edit_class(par.seq, both, e)).unwrap_or(0.0))
                    }
                })
                .collect();
            let np = par.pairs as f64;
            let per_cycle = |x: f64| x * (1.0 + j.eta) / j.cycles;
            let term = if let ([e], [mo]) = (es.as_slice(), mol.as_slice()) {
                lam += np * (r - mo);
                let delta = match e {
                    Edit::Sub { from, to, .. } if is_damage(*from, *to) => m.sample_damage(sample),
                    _ => 0.0,
                };
                JackpotTerm {
                    np,
                    t: m.templates(sample, tot, par.pairs, j),
                    mus: vec![per_cycle(*mo); j.cmax],
                    late: np * mo * (j.cycles - j.cmax as f64).max(0.0) / j.cycles,
                    delta,
                    weight: np * mo,
                }
            } else {
                // Two errors on one lineage: the first at any cycle up to c, the second at c (either
                // order), so 2c mu1 mu2 per strand at cycle c. The rest is background.
                let (m1, m2) = (per_cycle(mol[0]), per_cycle(mol[1]));
                JackpotTerm {
                    np,
                    t: m.templates(sample, tot, par.pairs, j),
                    mus: (1..=j.cmax).map(|c| 2.0 * c as f64 * m1 * m2).collect(),
                    late: np * r,
                    delta: 0.0,
                    weight: np * r,
                }
            };
            match &best {
                Some(b) if b.weight >= term.weight => lam += term.weight,
                _ => {
                    if let Some(b) = best.take() {
                        lam += b.weight;
                    }
                    best = Some(term);
                }
            }
        }
        let tail = match (&p.jackpot, &best) {
            (Some(j), Some(b)) => log10_tail_jackpot(s.pairs, lam, b.np, b.t, &b.mus, b.late, b.delta, p.phi, j),
            (_, Some(b)) => log10_tail_nb(s.pairs, lam + b.weight, p.phi),
            _ => log10_tail_nb(s.pairs, lam, p.phi),
        };
        let odds = p.db_weight * p.db.get(&(l.locus.clone(), s.seq.to_vec())).copied().unwrap_or(0.0);
        let is_called = tail < -p.log10p + odds;
        let mut flags = Vec::new();
        let mut scores = MechanismScores::default();
        if is_called {
            let share = s.pairs as f64 / tot as f64;
            scores.chimera_score = chimera_score(s.seq, s.pairs, &called_haps);
            if scores.chimera_score > 0.0 {
                flags.push("chimera");
            }
            let (mut stutter, mut single_read) = (false, false);
            for par in &called_haps {
                if par.seq.len().abs_diff(s.seq.len()) > MAX_INDEL {
                    continue;
                }
                let Some(es) = edits(par.seq, s.seq) else { continue };
                if es.len() == 1 && is_stutter_edit(par.seq, &es[0]) {
                    scores.stutter_rate = scores.stutter_rate.max(m.rate(&l.locus, par.seq, par.span, &es[0], sample));
                    if share < 0.25 {
                        stutter = true;
                    }
                }
                if !es.is_empty() && es.len() <= 2 && es.iter().all(|e| region(par.span, e.pos()) == Region::One) {
                    let ratio = es
                        .iter()
                        .map(|e| {
                            let floor = m.cls_rate(&edit_class(par.seq, par.span, e)).unwrap_or(DEFAULT_RATE);
                            if floor > 0.0 {
                                m.rate(&l.locus, par.seq, par.span, e, sample) / floor
                            } else {
                                0.0
                            }
                        })
                        .fold(0.0f64, f64::max);
                    scores.single_read_ratio = scores.single_read_ratio.max(ratio);
                    if tail > -(p.log10p + 4.0) && ratio > 2.0 {
                        single_read = true;
                    }
                }
            }
            if stutter {
                flags.push("stutter");
            }
            if let (Some(j), Some(b)) = (&p.jackpot, &best) {
                if b.delta > 0.0 {
                    let nodmg = log10_tail_jackpot(s.pairs, lam, b.np, b.t, &b.mus, b.late, 0.0, p.phi, j);
                    scores.damage_delta = (tail - nodmg).max(0.0);
                    if tail > -(p.log10p + 4.0) && scores.damage_delta >= 0.5 {
                        flags.push("damage");
                    }
                }
            }
            if single_read {
                flags.push("single_read_site");
            }
            let n_gen = m.sample_genomes(sample);
            if tail > -(p.log10p + 2.0) && (share * n_gen < 2.0 || tail >= -p.log10p) {
                flags.push("low_confidence");
            }
            called_haps.push(s);
        }
        called.push(Candidate { hap: k, log10_tail: tail, log10_odds: odds, edits: fewest, called: is_called, flags, scores });
    }
    called
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edits_substitution_and_normalised_indels() {
        assert_eq!(edits(b"ACGTACGTAC", b"ACGAACGTAC"), Some(vec![Edit::Sub { pos: 3, from: b'T', to: b'A' }]));
        // deleting one A of AAAA normalises to the run's start
        assert_eq!(edits(b"CGAAAATT", b"CGAAATT"), Some(vec![Edit::Del { pos: 2, seq: b"A".to_vec() }]));
        assert_eq!(edits(b"CGAAATT", b"CGAAAATT"), Some(vec![Edit::Ins { pos: 2, seq: b"A".to_vec() }]));
        // same-length deletion + insertion is two indels, not a run of substitutions
        assert_eq!(
            edits(b"GGGCCCATGATCATTT", b"GGGCCATGATCATTTT"),
            Some(vec![Edit::Del { pos: 3, seq: b"C".to_vec() }, Edit::Ins { pos: 13, seq: b"T".to_vec() }])
        );
    }

    #[test]
    fn homopolymer_classes() {
        let parent = b"CGAAAATT";
        let e = edits(parent, b"CGAAATT").unwrap();
        assert_eq!(edit_class(parent, (0, 8), &e[0]), Class::DelHp(Region::Both, 4));
        let e = edits(parent, b"CGAAAAATT").unwrap();
        assert_eq!(edit_class(parent, (0, 2), &e[0]), Class::InsHp(Region::One, 5));
    }

    #[test]
    fn tails() {
        // Poisson(1): P(X >= 5) = 0.00366
        assert!((log10_tail_poisson(5, 1.0) - 0.00366f64.log10()).abs() < 0.05);
        assert!((lgamma(10.0) - 362880f64.ln()).abs() < 1e-9);
        assert!(log10_tail_nb(50, 5.0, 0.25) > log10_tail_poisson(50, 5.0));
    }

    #[test]
    fn reg_inc_beta_and_nb_upper() {
        // Known closed forms: I_x(1, b) = 1 - (1 - x)^b, I_x(a, 1) = x^a, I_0.5(a, a) = 0.5
        assert!((reg_inc_beta(1.0, 4.0, 0.3, 0.7) - (1.0 - 0.7f64.powi(4))).abs() < 1e-14);
        assert!((reg_inc_beta(5.0, 1.0, 0.4, 0.6) - 0.4f64.powi(5)).abs() < 1e-14);
        assert!((reg_inc_beta(3.5, 3.5, 0.5, 0.5) - 0.5).abs() < 1e-14);
        // Symmetry: I_x(a, b) + I_{1-x}(b, a) = 1
        assert!((reg_inc_beta(2.5, 7.5, 0.2, 0.8) + reg_inc_beta(7.5, 2.5, 0.8, 0.2) - 1.0).abs() < 1e-13);

        // NB(mean=2, r=1) is Geometric(p=1/3): P(Y >= k) = (2/3)^k
        assert!((nb_upper(0, 2.0, 1.0) - 1.0).abs() < 1e-12);
        assert!((nb_upper(1, 2.0, 1.0) - 2.0 / 3.0).abs() < 1e-12);
        assert!((nb_upper(4, 2.0, 1.0) - (2.0f64 / 3.0).powi(4)).abs() < 1e-12);
        // Deep upper tail: (2/3)^100 ~ 2.46e-18 (previously lost precision in 1 - cdf)
        let exact_100 = (2.0f64 / 3.0).powi(100);
        assert!((nb_upper(100, 2.0, 1.0) - exact_100).abs() / exact_100 < 1e-12);

        // Cross-check exact NB upper tail against direct PMF summation across k <= 40 and k > 40
        for &(mean, r, k) in &[(15.0f64, 8.0f64, 20u64), (50.0, 8.0, 60), (200.0, 8.0, 400), (12.0, 2.5, 50)] {
            let p = r / (r + mean);
            let q = mean / (r + mean);
            let mut term = (r * p.ln()).exp();
            let mut cdf = term;
            for j in 1..k {
                term *= (r + j as f64 - 1.0) / j as f64 * q;
                cdf += term;
            }
            let direct = (1.0 - cdf).max(0.0);
            let got = nb_upper(k, mean, r);
            assert!((got - direct).abs() < 1e-11, "mean={mean} r={r} k={k}: got={got} direct={direct}");
        }
        // Extreme large-k stability (no NaN, monotone decreasing)
        let p_hi = nb_upper(10_000, 15_000.0, 8.0);
        let p_lo = nb_upper(20_000, 15_000.0, 8.0);
        assert!(p_hi.is_finite() && p_lo.is_finite() && p_hi > 0.5 && p_lo < 0.5 && p_hi > p_lo);
    }

    #[test]
    fn empty_tail_guard() {
        // Empty tail must not drift to the 20,000 grid ceiling
        let m = Model {
            pseudo: 2000.0,
            alleles: HashMap::new(),
            y: HashMap::new(),
            n: HashMap::new(),
            recurrent: None,
            leave_one_out: true,
            cls: HashMap::new(),
            n_genomes: vec![],
            prior_genomes: vec![],
            damage: vec![],
            median_depth: vec![1.0],
        };
        let j = Jackpot {
            kappa: 0.03,
            eta: 0.9,
            cycles: 30.0,
            alpha: 8.0,
            cmax: 8,
            max_depth_ratio: 1.0,
            min_depth_ratio: 1.0,
            sigma_n: Some(0.7),
            site_rates: true,
            densities: HashMap::new(),
        };
        assert_eq!(estimate_genomes(&Tail::default(), 0, &m, &j, None, None), 2.0);
        assert_eq!(estimate_genomes(&Tail::default(), 0, &m, &j, Some((30.0, 0.7)), None), 30.0);
    }

    #[test]
    fn jackpot_null_is_heavier_at_few_templates() {
        let j = Jackpot {
            kappa: 0.15,
            eta: 0.9,
            cycles: 30.0,
            alpha: 8.0,
            cmax: 8,
            max_depth_ratio: 1.0,
            min_depth_ratio: 0.0,
            sigma_n: None,
            site_rates: false,
            densities: HashMap::new(),
        };
        // a 2% child of a 1,000-pair parent at a 3e-4 molecule rate
        let mu = vec![3e-4 * 1.9 / 30.0; 8];
        let late = 1000.0 * 3e-4 * 22.0 / 30.0;
        let few = log10_tail_jackpot(20, 0.0, 1000.0, 20.0, &mu, late, 0.0, 0.1, &j);
        let many = log10_tail_jackpot(20, 0.0, 1000.0, 2000.0, &mu, late, 0.0, 0.1, &j);
        // damage at 1e-3 per strand makes a 2.5% (1/(2T)) C>T unremarkable at T = 20
        let damaged = log10_tail_jackpot(25, 0.0, 1000.0, 20.0, &mu, late, 1e-3, 0.1, &j);
        assert!(damaged > -2.0, "damaged: {damaged}");
        // with few templates a 2% error is plausible (not called at 10^-6); with many it is not
        assert!(few > -6.0, "few templates: {few}");
        assert!(many < -8.0, "many templates: {many}");
    }

    #[test]
    fn artifact_flag_helpers() {
        let a = Hap { seq: b"AAAAACCCCCGGGGG", pairs: 500, span: (0, 15) };
        let b = Hap { seq: b"TTTTTCCCCCAAAAA", pairs: 400, span: (0, 15) };
        assert_eq!(chimera_score(b"AAAAACCCCCAAAAA", 20, &[&a, &b]), 20.0);
        assert_eq!(chimera_score(b"AAAAACCCCCGGGGT", 20, &[&a, &b]), 0.0);
        // homopolymer stutter (run length >= 5)
        let hp = b"CGAAAAATT";
        let del = edits(hp, b"CGAAAATT").unwrap();
        assert!(is_stutter_edit(hp, &del[0]));
        let short_hp = b"CGAAATT";
        let del_short = edits(short_hp, b"CGAATT").unwrap();
        assert!(!is_stutter_edit(short_hp, &del_short[0]));
        // tandem repeat unit stutter (GAT repeat)
        let rep = b"CCGATGATGATCC";
        let del_rep = edits(rep, b"CCGATGATCC").unwrap();
        assert!(is_stutter_edit(rep, &del_rep[0]));
        let ins_rep = edits(rep, b"CCGATGATGATGATCC").unwrap();
        assert!(is_stutter_edit(rep, &ins_rep[0]));
    }

    #[test]
    fn calibration_roundtrip_and_batch_invariance() {
        use crate::call::{Disagreements, Haplotype, Spans};
        let mk = |seq: &[u8], reads: u64, span: (u32, u32)| Haplotype {
            seq: seq.to_vec(),
            reads,
            pairs_with_disagreement: 0,
            spans: Spans::One(span, reads),
            disagreements: Disagreements::default(),
        };
        let parent = b"ACGTACGTACGTACGTACGTACGTACGT";
        let err1 = b"ACGTACGTACGAACGTACGTACGTACGT"; // T>A in overlap
        let err2 = b"ACGTACGTACGTACGTATGTACGTACGT"; // C>T in overlap
        let minor = b"TCGTACGTACGTACGTACGTACGTTCGT"; // 2 edits
        let mk_locus = |haps: Vec<Haplotype>| {
            let pairs: u64 = haps.iter().map(|h| h.reads).sum();
            LocusEvidence {
                overlapping: true,
                pairs_in: pairs,
                pairs_merged: pairs,
                haplotypes: haps,
                ..LocusEvidence::new("loc1", Some(parent.len()))
            }
        };
        let ev = vec![
            vec![mk_locus(vec![
                mk(parent, 1000, (5, 23)),
                mk(minor, 40, (5, 23)),
                mk(err1, 15, (5, 23)),
                mk(err2, 12, (5, 23)),
            ])],
            vec![mk_locus(vec![
                mk(parent, 1200, (5, 23)),
                mk(err1, 8, (5, 23)),
                mk(err2, 4, (5, 23)),
            ])],
            vec![mk_locus(vec![
                mk(parent, 900, (5, 23)),
                mk(err1, 6, (5, 23)),
            ])],
        ];
        let names: Vec<String> = vec!["s0".into(), "s1".into(), "s2".into()];
        let params = Params {
            log10p: 4.0,
            min_share: 0.005,
            min_reads: 3,
            min_parent: 50,
            pseudo: 2000.0,
            phi: 0.25,
            jackpot: Some(Jackpot {
                kappa: 0.03,
                eta: 0.9,
                cycles: 30.0,
                alpha: 8.0,
                cmax: 8,
                max_depth_ratio: 1.0,
                min_depth_ratio: 1.0,
                sigma_n: Some(0.7),
                site_rates: true,
                densities: HashMap::from([("s0".into(), 1000.0)]),
            }),
            double_jackpots: true,
            db: HashMap::new(),
            db_weight: 1.0,
        };
        let full = fit(&ev, &names, &params, 1);
        let cal = Calibration::fit(&ev, &names, "test_run", params.min_parent, 1);
        let tmp = std::env::temp_dir().join("twain_test_cal.tsv");
        cal.write(&tmp).unwrap();
        let cal2 = Calibration::read(&tmp).unwrap();
        let _ = fs::remove_file(&tmp);
        assert_eq!(cal.content_hash, cal2.content_hash);
        // Streaming two-pass CalibrationBuilder must produce byte-for-byte identical calibration.tsv.
        let mut cb = CalibrationBuilder::new("test_run".into(), params.min_parent);
        for s_ev in &ev {
            cb.observe_majors(s_ev);
        }
        cb.begin_counts();
        for s_ev in &ev {
            cb.observe_counts(s_ev);
        }
        let cal_stream = cb.finish();
        assert_eq!(cal.content_hash, cal_stream.content_hash);
        assert_eq!(cal.to_tsv().unwrap(), cal_stream.to_tsv().unwrap());
        // Call sample 0 alone against the saved calibration: must match the full-run model identically.
        let ctx = CalibratedContext::new(cal2.clone(), true, true);
        let solo_ctx = call_sample_calibrated(&ctx, &ev[0], &names[0], &params);
        let solo = from_calibration(cal2, &ev[0..1], &names[0..1], &params, true, 1);
        assert_eq!(full.genomes(0), solo.genomes(0));
        assert_eq!(full.damage(0), solo.damage(0));
        assert_eq!(full.prior_genomes(0), solo.prior_genomes(0));
        assert_eq!(full.genomes(0), solo_ctx.genomes);
        assert_eq!(full.damage(0), solo_ctx.damage);
        assert_eq!(full.prior_genomes(0), solo_ctx.prior_genomes);
        let c_full = call_locus(&ev[0][0], 0, &full, &params);
        let c_solo = call_locus(&ev[0][0], 0, &solo, &params);
        assert_eq!(c_full.len(), c_solo.len());
        assert_eq!(c_full.len(), solo_ctx.candidates[0].len());
        for ((a, b), c) in c_full.iter().zip(&c_solo).zip(&solo_ctx.candidates[0]) {
            assert_eq!(a.hap, b.hap);
            assert_eq!(a.called, b.called);
            assert_eq!(a.flags, b.flags);
            assert!((a.log10_tail.is_nan() && b.log10_tail.is_nan()) || (a.log10_tail - b.log10_tail).abs() < 1e-12);
            assert_eq!(a.hap, c.hap);
            assert_eq!(a.called, c.called);
            assert_eq!(a.flags, c.flags);
            assert!((a.log10_tail.is_nan() && c.log10_tail.is_nan()) || (a.log10_tail - c.log10_tail).abs() < 1e-12);
        }
    }

    #[test]
    fn within_edit_dist_matches_full_dp() {
        let full_dist = |a: &[u8], b: &[u8]| -> usize {
            let (n, m) = (a.len(), b.len());
            let w = m + 1;
            let mut d = vec![0usize; (n + 1) * w];
            for i in 0..=n { d[i * w] = i; }
            for j in 0..=m { d[j] = j; }
            for i in 1..=n {
                for j in 1..=m {
                    let sub = d[(i - 1) * w + j - 1] + (a[i - 1] != b[j - 1]) as usize;
                    d[i * w + j] = sub.min(d[(i - 1) * w + j] + 1).min(d[i * w + j - 1] + 1);
                }
            }
            d[n * w + m]
        };
        let bases = b"ACGT";
        let mut seed = 0x1234_5678_9abc_def0u64;
        let mut next = || -> usize {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            (seed >> 33) as usize
        };
        let k = MAX_EDITS * 2;
        for _ in 0..500 {
            let len = next() % 45;
            let a: Vec<u8> = (0..len).map(|_| bases[next() % 4]).collect();
            let mut b = a.clone();
            let n_mut = next() % 20;
            for _ in 0..n_mut {
                match next() % 3 {
                    0 if !b.is_empty() => {
                        let p = next() % b.len();
                        b[p] = bases[next() % 4];
                    }
                    1 if !b.is_empty() => {
                        let p = next() % b.len();
                        b.remove(p);
                    }
                    _ => {
                        let p = next() % (b.len() + 1);
                        b.insert(p, bases[next() % 4]);
                    }
                }
            }
            let exact = full_dist(&a, &b) <= k;
            assert_eq!(within_edit_dist(&a, &b, k), exact, "len {} vs {}", a.len(), b.len());
        }
        assert!(within_edit_dist(b"", b"", k));
        assert!(within_edit_dist(b"ACGT", b"", k));
        assert!(!within_edit_dist(b"ACGTACGTACGTACGT", b"", k));
    }
}
