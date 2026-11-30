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
    /// Per sample: input genomes N, and the median depth of its loci.
    n_genomes: Vec<f64>,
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

fn own(v: &(u64, Vec<(u32, u64)>), sample: u32) -> u64 {
    v.1.iter().find(|x| x.0 == sample).map_or(0, |x| x.1)
}

impl Model {
    /// Leave-one-out empirical-Bayes rate of edit `e` from allele `id` at `locus`.
    fn rate_by_id(&self, locus: &str, id: u32, e: &Edit, floor: f64, sample: u32) -> f64 {
        let Some(nv) = self.n.get(&(locus.to_string(), id)) else { return floor };
        let yv = self.y.get(&(locus.to_string(), id, e.clone()));
        let y = yv.map_or(0, |v| v.0 - own(v, sample)) as f64;
        let n = (nv.0 - own(nv, sample)) as f64;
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
        let y = yv.map_or(0, |v| v.0 - own(v, sample)) as f64;
        let n = (nv.0 - own(nv, sample)) as f64;
        (y + self.pseudo * floor) / (n + self.pseudo)
    }
}

/// Fits the run-level model. `evidence[i]` is sample i's.
/// What the N and damage estimates need from one sample, collected during the rate fit so the
/// edit search runs once.
#[derive(Default)]
struct Tail {
    /// Per parent: templates per unit N, its both-read transition sites (A>G, G>A, C>T, T>C),
    /// and its locus, allele id and overlap span (for site-specific rates).
    units: Vec<(f64, [f64; 4], String, u32, (u32, u32))>,
    /// One-substitution transition children seen by both reads at 1-20% of their parent:
    /// (transition index, share, key for the recurrence check).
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

/// Parent pairs, one-edit error pairs (each charged to its most abundant one-edit parent), class
/// opportunities and, with jackpots, the error tail, for one sample.
fn sample_counts(ev: &[LocusEvidence], si: usize, m: &Model, p: &Params, collect: bool) -> SampleCounts {
    let mut c = SampleCounts { n: Vec::new(), y: Vec::new(), cls_y: HashMap::new(), cls_opp: HashMap::new(), tail: Tail::default() };
    for l in ev {
        let Some(real) = m.alleles.get(&l.locus) else { continue };
        let hs = haps(l);
        let parents: Vec<(&Hap, u32)> =
            hs.iter().filter(|h| h.pairs >= p.min_parent).filter_map(|h| real.get(h.seq).map(|&id| (h, id))).collect();
        if parents.is_empty() {
            continue;
        }
        let depth: u64 = hs.iter().map(|h| h.pairs).sum();
        let ratio = p.jackpot.as_ref().map_or(1.0, |j| (depth as f64 / m.median_depth[si]).clamp(j.min_depth_ratio, j.max_depth_ratio));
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
                c.tail.units.push((ratio * h.pairs as f64 / depth as f64, opp, l.locus.clone(), *id, h.span));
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
                if collect && par.seq.len() == s.seq.len() {
                    if let Edit::Sub { pos, from, to } = e {
                        let x = s.pairs as f64 / par.pairs as f64;
                        if let (Region::Both, Some(k), true) =
                            (region(par.span, pos as usize), transition_index(from, to), (0.01..0.2).contains(&x))
                        {
                            c.tail.obs.push((k, x, (l.locus.clone(), *id, e.clone())));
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
        cls: HashMap::new(),
        n_genomes: vec![f64::INFINITY; evidence.len()],
        damage: vec![0.0; evidence.len()],
        median_depth: evidence
            .iter()
            .map(|ev| {
                let mut d: Vec<u64> = ev.iter().map(|l| l.haplotypes.iter().map(|h| h.reads).sum()).filter(|&x| x > 0).collect();
                d.sort();
                d.get(d.len() / 2).copied().unwrap_or(1) as f64
            })
            .collect(),
    };
    // Counts per sample, in parallel; merged in sample order. Every count is a whole number of
    // read pairs (or sites x pairs), so the sums are exact and don't depend on the thread count.
    let collect = p.jackpot.is_some();
    let threads = threads.max(1);
    let m_ref = &m;
    let mut per_sample: Vec<(usize, SampleCounts)> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..threads)
            .map(|t| {
                scope.spawn(move || {
                    (t..evidence.len())
                        .step_by(threads)
                        .map(|si| (si, sample_counts(&evidence[si], si, m_ref, p, collect)))
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        handles.into_iter().flat_map(|h| h.join().unwrap()).collect()
    });
    per_sample.sort_by_key(|x| x.0);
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
        let site_edits: Option<HashMap<(String, u32), Vec<Edit>>> = j.site_rates.then(|| {
            let mut idx: HashMap<(String, u32), Vec<Edit>> = HashMap::new();
            for (locus, id, e) in m.y.keys() {
                idx.entry((locus.clone(), *id)).or_default().push(e.clone());
            }
            idx
        });
        let site_edits = &site_edits;
        let m_ref = &m;
        let mut est: Vec<(usize, f64, f64)> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..threads)
                .map(|t| {
                    let tails = &tails;
                    scope.spawn(move || {
                        (t..names.len())
                            .step_by(threads)
                            .map(|si| {
                                let prior = j.densities.get(&names[si]).map(|&d| (j.kappa * d).max(1.0));
                                let n = match (prior, j.sigma_n) {
                                    (Some(n0), None) => n0,
                                    (prior, sigma) => estimate_genomes(&tails[si], si as u32, m_ref, j, prior.zip(sigma), site_edits.as_ref()),
                                };
                                (si, n, estimate_damage(&tails[si], si as u32, n, m_ref, j))
                            })
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            handles.into_iter().flat_map(|h| h.join().unwrap()).collect()
        });
        est.sort_by_key(|x| x.0);
        for (si, n, d) in est {
            m.n_genomes[si] = n;
            m.damage[si] = d;
        }
    }
    m
}

fn is_damage(from: u8, to: u8) -> bool {
    matches!((from, to), (b'C', b'T') | (b'G', b'A'))
}

/// Observed counts in [1%, 2%) and [2%, 20%) of the sample's non-recurrent transition errors of
/// the selected kinds, and per parent (templates per unit N, per-cycle polymerase rate x sites,
/// damage-eligible sites).
fn tail_counts(
    t: &Tail,
    si: u32,
    m: &Model,
    j: &Jackpot,
    kinds: &[usize],
    site_edits: Option<&HashMap<(String, u32), Vec<Edit>>>,
) -> ([f64; 2], Vec<(f64, f64, f64)>) {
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
        let others = m.y.get(key).map_or(0, |v| {
            let nv = &m.n[&(key.0.clone(), key.1)];
            v.1.iter().filter(|(o, y)| *o != si && (*y as f64) >= 0.001 * own(nv, *o).max(1) as f64).count()
        });
        if others < 3 {
            observed[(*x >= 0.02) as usize] += 1.0;
        }
    }
    let mu: Vec<f64> = TRANSITIONS
        .iter()
        .map(|&(f, to)| m.cls.get(&Class::Sub(Region::Both, f, to)).copied().unwrap_or(0.0) * (1.0 + j.eta) / j.cycles)
        .collect();
    let units = t
        .units
        .iter()
        .map(|(per_n, opp, locus, id, span)| {
            let mut mu_opp: f64 = kinds.iter().map(|&k| mu[k] * opp[k]).sum();
            if let Some(idx) = site_edits {
                // add each observed site's rate above its class rate (expected jackpots are
                // linear in the per-site rate)
                for e in idx.get(&(locus.clone(), *id)).map_or(&[][..], |v| v.as_slice()) {
                    if let Edit::Sub { pos, from, to } = e {
                        if let (Some(k), Region::Both) = (transition_index(*from, *to), region(*span, *pos as usize)) {
                            if kinds.contains(&k) {
                                let floor = m.cls.get(&Class::Sub(Region::Both, *from, *to)).copied().unwrap_or(DEFAULT_RATE);
                                let r = m.rate_by_id(locus, *id, e, floor, si);
                                mu_opp += (r - floor).max(0.0) * (1.0 + j.eta) / j.cycles;
                            }
                        }
                    }
                }
            }
            let dmg: f64 = kinds.iter().filter(|&&k| is_damage(TRANSITIONS[k].0, TRANSITIONS[k].1)).map(|&k| opp[k]).sum();
            (*per_n, mu_opp, dmg)
        })
        .collect();
    (observed, units)
}

/// Expected errors in [1%, 2%) and [2%, 20%) for N genomes and damage rate delta.
fn expected_tail(units: &[(f64, f64, f64)], n: f64, delta: f64, j: &Jackpot) -> [f64; 2] {
    let mut e = [0.0f64; 2];
    let bins = |t: f64, c: usize| {
        let (p1, p2, p3) = (p_reach(0.01, t, c, j), p_reach(0.02, t, c, j), p_reach(0.2, t, c, j));
        [p1 - p2, p2 - p3]
    };
    for &(per_n, mu_opp, dmg_opp) in units {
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
fn estimate_damage(t: &Tail, si: u32, n: f64, m: &Model, j: &Jackpot) -> f64 {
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

/// Regularised upper incomplete gamma Q(a, x) = P(X > x), X ~ Gamma(a, 1).
fn gamma_q(a: f64, x: f64) -> f64 {
    if x <= 0.0 {
        return 1.0;
    }
    let lead = -x + a * x.ln() - lgamma(a);
    if x < a + 1.0 {
        let (mut sum, mut del, mut ap) = (1.0 / a, 1.0 / a, a);
        for _ in 0..500 {
            ap += 1.0;
            del *= x / ap;
            sum += del;
            if del.abs() < sum.abs() * 1e-14 {
                break;
            }
        }
        (1.0 - sum * lead.exp()).clamp(0.0, 1.0)
    } else {
        let tiny = 1e-300;
        let mut b = x + 1.0 - a;
        let mut c = 1.0 / tiny;
        let mut d = 1.0 / b;
        let mut h = d;
        for i in 1..500 {
            let an = -(i as f64) * (i as f64 - a);
            b += 2.0;
            d = an * d + b;
            if d.abs() < tiny {
                d = tiny;
            }
            c = b + an / c;
            if c.abs() < tiny {
                c = tiny;
            }
            d = 1.0 / d;
            let del = d * c;
            h *= del;
            if (del - 1.0).abs() < 1e-14 {
                break;
            }
        }
        (lead.exp() * h).clamp(0.0, 1.0)
    }
}


/// Probability that one cycle-c mutant lineage reaches share >= x of its parent, with T templates.
fn p_reach(x: f64, t: f64, c: usize, j: &Jackpot) -> f64 {
    let m = 2.0 * t * (1.0 + j.eta).powi(c as i32);
    gamma_q(j.alpha, j.alpha * x * m)
}

/// Input genomes N from the sample's own error tail: the N that best explains how many of its
/// non-recurrent A>G/T>C errors seen by both reads reach 1-2% and 2-20% of their parent, given
/// the run's rates (Poisson likelihood over a grid of N). C>T/G>A are left out so damage can't
/// pose as a small N. With `prior` = (kappa x density, sigma), the qPCR prior
/// log N ~ Normal(log(kappa x density), sigma^2) is added (MAP); without, maximum likelihood.
fn estimate_genomes(
    t: &Tail,
    si: u32,
    m: &Model,
    j: &Jackpot,
    prior: Option<(f64, f64)>,
    site_edits: Option<&HashMap<(String, u32), Vec<Edit>>>,
) -> f64 {
    let (observed, units) = tail_counts(t, si, m, j, &[0, 3], site_edits);
    let grid: Vec<f64> = (0..=60).map(|k| 2.0 * 10f64.powf(k as f64 / 15.0)).collect(); // 2 .. 20,000
    grid.into_iter()
        .map(|n| {
            let lp = prior.map_or(0.0, |(n0, sd)| -0.5 * ((n.ln() - n0.ln()) / sd).powi(2));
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

    /// The sample's damage rate (for the run log).
    pub fn damage(&self, sample: u32) -> f64 {
        self.damage[sample as usize]
    }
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
}

/// Calls one locus of sample `sample`: every haplotype tested, with its evidence and decision.
pub fn call_locus(l: &LocusEvidence, sample: u32, m: &Model, p: &Params) -> Vec<Candidate> {
    let hs = haps(l);
    let Some(first) = hs.first() else { return Vec::new() };
    if first.pairs < p.min_reads {
        return Vec::new();
    }
    let tot: u64 = hs.iter().map(|h| h.pairs).sum();
    let mut called = vec![Candidate { hap: 0, log10_tail: f64::NAN, log10_odds: 0.0, edits: 0, called: true }];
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
                        re.min(*m.cls.get(&edit_class(par.seq, both, e)).unwrap_or(&0.0))
                    }
                })
                .collect();
            let np = par.pairs as f64;
            let per_cycle = |x: f64| x * (1.0 + j.eta) / j.cycles;
            let term = if let ([e], [mo]) = (es.as_slice(), mol.as_slice()) {
                lam += np * (r - mo);
                let delta = match e {
                    Edit::Sub { from, to, .. } if is_damage(*from, *to) => m.damage[sample as usize],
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
        let tail = match (&p.jackpot, best) {
            (Some(j), Some(b)) => log10_tail_jackpot(s.pairs, lam, b.np, b.t, &b.mus, b.late, b.delta, p.phi, j),
            (_, Some(b)) => log10_tail_nb(s.pairs, lam + b.weight, p.phi),
            _ => log10_tail_nb(s.pairs, lam, p.phi),
        };
        let odds = p.db_weight * p.db.get(&(l.locus.clone(), s.seq.to_vec())).copied().unwrap_or(0.0);
        called.push(Candidate { hap: k, log10_tail: tail, log10_odds: odds, edits: fewest, called: tail < -p.log10p + odds });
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
    fn gamma_tail() {
        // Q(1, x) = exp(-x); Q(3, 2) = 5 exp(-2) = 0.676676
        assert!((gamma_q(1.0, 0.7) - (-0.7f64).exp()).abs() < 1e-12);
        assert!((gamma_q(3.0, 2.0) - 0.676_676_416).abs() < 1e-8);
        assert!((gamma_q(8.0, 20.0) - 0.000_779_4).abs() < 1e-6);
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
}
