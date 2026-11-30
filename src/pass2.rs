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
//! Not yet: template sampling and PCR jackpots (stage 2), damage, the allele database.

use crate::call::LocusEvidence;
use std::collections::HashMap;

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

/// Unit-cost global alignment of the differing middles `a` (parent) and `b`; -> edits, or
/// None if the difference is too large or too complex.
fn align_edits(parent: &[u8], offset: usize, a: &[u8], b: &[u8]) -> Option<Vec<Edit>> {
    let (n, m) = (a.len(), b.len());
    if n.abs_diff(m) > MAX_INDEL || n * m > 90_000 {
        return None;
    }
    let w = m + 1;
    let mut d = vec![0u32; (n + 1) * w];
    for i in 0..=n {
        d[i * w] = i as u32;
    }
    for j in 0..=m {
        d[j] = j as u32;
    }
    for i in 1..=n {
        for j in 1..=m {
            let sub = d[(i - 1) * w + j - 1] + (a[i - 1] != b[j - 1]) as u32;
            d[i * w + j] = sub.min(d[(i - 1) * w + j] + 1).min(d[i * w + j - 1] + 1);
        }
    }
    if d[n * w + m] as usize > MAX_EDITS * 2 {
        return None;
    }
    let at = |i: usize, j: usize| d[i * w + j];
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
        let diff: Vec<usize> = (0..s.len()).filter(|&i| parent[i] != s[i]).collect();
        let subs = || diff.iter().map(|&i| Edit::Sub { pos: i as u32, from: parent[i], to: s[i] }).collect::<Vec<_>>();
        if diff.len() <= 2 {
            return Some(subs());
        }
        // A deletion and an insertion of the same length look like a run of substitutions.
        let (p, q) = (diff[0], s.len() - 1 - diff[diff.len() - 1]);
        let al = align_edits(parent, p, &parent[p..parent.len() - q], &s[p..s.len() - q]);
        let sb = (diff.len() <= MAX_EDITS).then(subs);
        return match (al, sb) {
            (Some(a), Some(b)) => Some(if a.len() < b.len() { a } else { b }),
            (a, b) => a.or(b),
        };
    }
    let p = lcp(parent, s);
    let rev = |x: &[u8]| x.iter().rev().copied().collect::<Vec<u8>>();
    let q = lcp(&rev(parent), &rev(s)).min(parent.len() - p).min(s.len() - p);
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
            span: h
                .spans
                .iter()
                .max_by(|a, b| a.1.cmp(b.1).then(b.0.cmp(a.0)))
                .map(|(s, _)| *s)
                .unwrap_or((0, 0)),
        })
        .collect()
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
    cls: HashMap<Class, f64>,
}

fn add(v: &mut (u64, Vec<(u32, u64)>), sample: u32, x: u64) {
    v.0 += x;
    match v.1.last_mut() {
        Some(last) if last.0 == sample => last.1 += x,
        _ => v.1.push((sample, x)),
    }
}

fn own(v: &(u64, Vec<(u32, u64)>), sample: u32) -> u64 {
    v.1.iter().find(|x| x.0 == sample).map_or(0, |x| x.1)
}

impl Model {
    fn rate(&self, locus: &str, parent: &[u8], span: (u32, u32), e: &Edit, sample: u32) -> f64 {
        let floor = *self.cls.get(&edit_class(parent, span, e)).unwrap_or(&DEFAULT_RATE);
        let Some(&id) = self.alleles.get(locus).and_then(|a| a.get(parent)) else {
            return floor;
        };
        let Some(nv) = self.n.get(&(locus.to_string(), id)) else {
            return floor;
        };
        let yv = self.y.get(&(locus.to_string(), id, e.clone()));
        let y = yv.map_or(0, |v| v.0 - own(v, sample)) as f64;
        let n = (nv.0 - own(nv, sample)) as f64;
        (y + self.pseudo * floor) / (n + self.pseudo)
    }
}

/// Fits the run-level model. `evidence[i]` is sample i's.
pub fn fit(evidence: &[Vec<LocusEvidence>], p: &Params) -> Model {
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
    let mut m = Model { pseudo: p.pseudo, alleles, y: HashMap::new(), n: HashMap::new(), cls: HashMap::new() };
    let mut cls_y: HashMap<Class, f64> = HashMap::new();
    let mut cls_opp: HashMap<Class, f64> = HashMap::new();
    for (si, ev) in evidence.iter().enumerate() {
        let si = si as u32;
        for l in ev {
            let Some(real) = m.alleles.get(&l.locus) else { continue };
            let hs = haps(l);
            let parents: Vec<(&Hap, u32)> = hs
                .iter()
                .filter(|h| h.pairs >= p.min_parent)
                .filter_map(|h| real.get(h.seq).map(|&id| (h, id)))
                .collect();
            if parents.is_empty() {
                continue;
            }
            for (h, id) in &parents {
                add(m.n.entry((l.locus.clone(), *id)).or_insert((0, Vec::new())), si, h.pairs);
                opportunities(h.seq, h.span, &mut cls_opp, h.pairs as f64);
            }
            for s in &hs {
                if real.contains_key(s.seq) {
                    continue;
                }
                for (par, id) in &parents {
                    if par.seq.len().abs_diff(s.seq.len()) > MAX_INDEL {
                        continue;
                    }
                    if let Some(e) = edits(par.seq, s.seq) {
                        if e.len() == 1 {
                            let e = e.into_iter().next().unwrap();
                            *cls_y.entry(edit_class(par.seq, par.span, &e)).or_insert(0.0) += s.pairs as f64;
                            add(m.y.entry((l.locus.clone(), *id, e)).or_insert((0, Vec::new())), si, s.pairs);
                            break;
                        }
                    }
                }
            }
        }
    }
    m.cls = cls_y.into_iter().filter_map(|(c, y)| cls_opp.get(&c).map(|&o| (c, y / o))).collect();
    m
}

fn lgamma(x: f64) -> f64 {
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

fn complex_rate(p: &[u8], s: &[u8]) -> f64 {
    let d = p.iter().zip(s).filter(|(a, b)| a != b).count() + p.len().abs_diff(s.len());
    COMPLEX_RATE_PER_BASE.powi(d.max(1) as i32)
}

/// Calls one locus of sample `sample`: indices into `l.haplotypes` of the called haplotypes.
pub fn call_locus(l: &LocusEvidence, sample: u32, m: &Model, p: &Params) -> Vec<usize> {
    let hs = haps(l);
    let Some(first) = hs.first() else { return Vec::new() };
    if first.pairs < p.min_reads {
        return Vec::new();
    }
    let tot: u64 = hs.iter().map(|h| h.pairs).sum();
    let mut called = vec![0];
    for (k, s) in hs.iter().enumerate().skip(1) {
        if s.pairs < p.min_reads || (s.pairs as f64) < p.min_share * tot as f64 {
            break;
        }
        let mut lam = 0.0;
        for par in &hs {
            if par.pairs < s.pairs || par.seq == s.seq {
                continue;
            }
            if par.seq.len().abs_diff(s.seq.len()) > MAX_INDEL {
                lam += par.pairs as f64 * complex_rate(par.seq, s.seq);
                continue;
            }
            match edits(par.seq, s.seq) {
                None => lam += par.pairs as f64 * complex_rate(par.seq, s.seq),
                Some(es) => {
                    let r: f64 = es.iter().map(|e| m.rate(&l.locus, par.seq, par.span, e, sample)).product();
                    lam += par.pairs as f64 * r;
                }
            }
        }
        if log10_tail_nb(s.pairs, lam, p.phi) < -p.log10p {
            called.push(k);
        }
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
}
