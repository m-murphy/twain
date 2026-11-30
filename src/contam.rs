//! Contamination step (docs/design/caller.md, "Contamination"): runs after every sample is
//! called, is aware of the plate, and only adds flags.
//!
//! - `cross_talk` (per call): the haplotype is a major allele (>= 20%, >= 50 pairs) in another
//!   sample of the run, and its read pairs are plausible as leakage: P(Poisson(rho x T) >= n) >
//!   10^-3, where T is the haplotype's read pairs at the locus in the rest of the run and rho the
//!   run's cross-talk rate. rho is a quantile (`rate_quantile`) of the negative controls' read
//!   pairs as a fraction of the run's, leaving out negatives above `max_negative_fraction`
//!   (contaminated wells), or `default_rate` when the run has none.
//! - `matches_plate_sample` (per sample, with `plate_match`): another sample's major alleles appear among this
//!   sample's minor calls at >= `match_fraction` of the loci where the two majors differ (>= 20
//!   such loci): a contaminated or swapped well, or, on lab-control plates where mixtures share
//!   strains, expected (it flagged 59-77% of real minors on the ISGlobal plates, so it is
//!   opt-in). Calls equal to that sample's majors are flagged with its name; the best match per
//!   sample is always reported.
//!
//! Measured (RESEARCH.md §7): with the 75th-percentile rate and negatives above 1e-4 of the run
//! left out, cross_talk flags 53-57% of calls in water/blank negatives on ENV and HFS22 and <= 2%
//! of real minor calls. Well-level contamination at >= 10% share is real DNA in the well and is
//! not cross-talk; it is not flagged.

use crate::call::LocusEvidence;
use std::collections::HashMap;

pub struct Params {
    /// Case-insensitive substrings that mark a negative control in a sample name.
    pub negative_patterns: Vec<String>,
    pub default_rate: f64,
    pub match_fraction: f64,
    /// Quantile of the negatives' read fractions taken as the cross-talk rate (0.5 = median).
    pub rate_quantile: f64,
    /// Negatives above this fraction of the run are contaminated wells, not cross-talk.
    pub max_negative_fraction: f64,
    /// Flag calls matching another sample's majors (off: only report the best match). On
    /// lab-control plates, where mixtures reuse the same strains, this flags real minors.
    pub plate_match: bool,
}

pub struct Report {
    pub rate: f64,
    pub negatives: usize,
    /// (sample, locus, haplotype index, flag text)
    pub flags: Vec<(usize, usize, usize, String)>,
    /// per sample: best matching other sample and the fraction of loci matched
    pub best_match: Vec<Option<(usize, f64, usize)>>,
    /// per call (sample, locus, hap): P(Poisson(rho x T_elsewhere) >= reads) for alleles major elsewhere
    pub crosstalk_p: HashMap<(usize, usize, usize), f64>,
    /// per minor call (sample, locus, hap): best_match fraction when matching that sample's top allele
    pub plate_match_frac: HashMap<(usize, usize, usize), f64>,
}

fn poisson_upper(n: u64, lam: f64) -> f64 {
    // P(X >= n), X ~ Poisson(lam), by summing the lower tail
    if n == 0 {
        return 1.0;
    }
    let mut term = (-lam).exp();
    let mut cdf = term;
    for k in 1..n {
        term *= lam / k as f64;
        cdf += term;
    }
    (1.0 - cdf).max(0.0)
}

/// `chosen[s][l]`: indices of the called haplotypes of sample s, locus l (as in `evidence`).
pub fn run(names: &[String], evidence: &[Vec<LocusEvidence>], chosen: &[Vec<Vec<usize>>], p: &Params) -> Report {
    let is_negative = |n: &str| {
        let n = n.to_ascii_lowercase();
        p.negative_patterns.iter().any(|pat| n.contains(pat.as_str()))
    };
    let sample_pairs: Vec<u64> = evidence.iter().map(|ev| ev.iter().flat_map(|l| &l.haplotypes).map(|h| h.reads).sum()).collect();
    let run_pairs: u64 = sample_pairs.iter().sum();
    let mut neg: Vec<f64> = (0..names.len())
        .filter(|&i| is_negative(&names[i]))
        .map(|i| sample_pairs[i] as f64 / run_pairs.max(1) as f64)
        .filter(|&x| x <= p.max_negative_fraction)
        .collect();
    neg.sort_by(|a, b| a.total_cmp(b));
    let rate = if neg.is_empty() {
        p.default_rate
    } else {
        neg[((neg.len() - 1) as f64 * p.rate_quantile).round() as usize]
    };

    // per (locus, haplotype): total pairs in the run, and the samples where it is a major allele
    let mut total: HashMap<(&str, &[u8]), u64> = HashMap::new();
    let mut majors: HashMap<(&str, &[u8]), Vec<usize>> = HashMap::new();
    // per sample, per locus: its top haplotype (>= 50% and >= 100 pairs) for plate matching
    let mut top: Vec<HashMap<&str, &[u8]>> = vec![HashMap::new(); names.len()];
    for (s, ev) in evidence.iter().enumerate() {
        for l in ev {
            let tot: u64 = l.haplotypes.iter().map(|h| h.reads).sum();
            for (k, h) in l.haplotypes.iter().enumerate() {
                *total.entry((&l.locus, &h.seq)).or_insert(0) += h.reads;
                if h.reads >= 50 && h.reads as f64 >= 0.2 * tot as f64 {
                    majors.entry((&l.locus, &h.seq)).or_default().push(s);
                }
                if k == 0 && h.reads >= 100 && h.reads as f64 >= 0.5 * tot as f64 {
                    top[s].insert(&l.locus, &h.seq);
                }
            }
        }
    }

    let mut flags = Vec::new();
    let mut crosstalk_p: HashMap<(usize, usize, usize), f64> = HashMap::new();
    let mut plate_match_frac: HashMap<(usize, usize, usize), f64> = HashMap::new();
    for (s, ev) in evidence.iter().enumerate() {
        for (li, l) in ev.iter().enumerate() {
            for &k in &chosen[s][li] {
                let h = &l.haplotypes[k];
                let key = (l.locus.as_str(), h.seq.as_slice());
                if !majors.get(&key).is_some_and(|v| v.iter().any(|&t| t != s)) {
                    continue;
                }
                let elsewhere = total[&key] - h.reads;
                let lam = rate * elsewhere as f64;
                let pval = poisson_upper(h.reads, lam);
                crosstalk_p.insert((s, li, k), pval);
                if pval > 1e-3 {
                    flags.push((s, li, k, format!("cross_talk(expected {lam:.2} pairs)")));
                }
            }
        }
    }

    // plate matching: for each sample, the other sample whose majors it carries as minor calls
    let mut best_match = vec![None; names.len()];
    for (s, ev) in evidence.iter().enumerate() {
        if is_negative(&names[s]) {
            continue;
        }
        let called: HashMap<&str, Vec<&[u8]>> = ev
            .iter()
            .zip(&chosen[s])
            .map(|(l, idx)| (l.locus.as_str(), idx.iter().skip(1).map(|&k| l.haplotypes[k].seq.as_slice()).collect()))
            .collect();
        let mut best: Option<(usize, f64, usize)> = None;
        for t in 0..names.len() {
            if t == s || is_negative(&names[t]) {
                continue;
            }
            let (mut m, mut n) = (0usize, 0usize);
            for (locus, seq_t) in &top[t] {
                let Some(seq_s) = top[s].get(locus) else { continue };
                if seq_s == seq_t {
                    continue;
                }
                n += 1;
                m += called.get(locus).is_some_and(|v| v.contains(seq_t)) as usize;
            }
            if n >= 20 {
                let f = m as f64 / n as f64;
                if best.map_or(true, |b| f > b.1) {
                    best = Some((t, f, n));
                }
            }
        }
        best_match[s] = best;
        if let Some((t, f, _)) = best {
            for (li, l) in ev.iter().enumerate() {
                if let Some(seq_t) = top[t].get(l.locus.as_str()) {
                    for &k in chosen[s][li].iter().skip(1) {
                        if l.haplotypes[k].seq.as_slice() == *seq_t {
                            plate_match_frac.insert((s, li, k), f);
                            if p.plate_match && f >= p.match_fraction {
                                flags.push((s, li, k, format!("matches_plate_sample({}, {:.0}% of loci)", names[t], 100.0 * f)));
                            }
                        }
                    }
                }
            }
        }
    }
    Report { rate, negatives: neg.len(), flags, best_match, crosstalk_p, plate_match_frac }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn poisson_tail() {
        assert!((poisson_upper(1, 0.5) - (1.0 - (-0.5f64).exp())).abs() < 1e-12);
        assert!(poisson_upper(10, 0.1) < 1e-12);
    }
}
