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
    // Exact P(X >= n), X ~ Poisson(lam), summing the smaller tail from the boundary n so there is
    // no 1 - cdf cancellation in the upper tail and no exp(-lam) underflow at large lam.
    if n == 0 {
        return 1.0;
    }
    if lam <= 0.0 {
        return 0.0;
    }
    let nf = n as f64;
    if nf > lam {
        let log_t = nf * lam.ln() - lam - crate::pass2::lgamma(nf + 1.0);
        let mut term = log_t.exp();
        if term == 0.0 {
            return 0.0;
        }
        let mut sum = term;
        let mut k = nf;
        loop {
            k += 1.0;
            term *= lam / k;
            sum += term;
            if term <= 1e-15 * sum {
                break;
            }
        }
        sum.clamp(0.0, 1.0)
    } else {
        let m = (n - 1) as f64;
        let log_t = m * lam.ln() - lam - crate::pass2::lgamma(m + 1.0);
        let mut term = log_t.exp();
        if term == 0.0 {
            return 1.0;
        }
        let mut cdf = term;
        for k in (1..n).rev() {
            term *= k as f64 / lam;
            cdf += term;
            if term <= 1e-15 * cdf {
                break;
            }
        }
        (1.0 - cdf).clamp(0.0, 1.0)
    }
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

/// Output of `StreamingContam::finish`: byte-for-byte identical to `twain call --model --contamination`.
pub struct StreamingContamOutput {
    pub rate: f64,
    pub negatives: usize,
    pub n_flags: usize,
    pub calls_tsv: String,
    pub flags_tsv: String,
    pub contamination_tsv: String,
}

struct StoredCallRow {
    locus: String,
    seq: Vec<u8>,
    reads: u64,
    locus_idx: usize,
    hap_idx: usize,
    is_minor: bool,
    /// First 13 tab-separated columns (sample..single_read_ratio) + existing pass-2 flags string.
    prefix: String,
    existing_flags: String,
}

/// Two-pass streaming contamination detector for WASM / low-RAM callers.
///
/// Holds only major alleles (~1-3k keys) and called rows in memory instead of the full plate's
/// `LocusEvidence`, while producing byte-for-byte identical `calls.tsv`, `flags.tsv`, and
/// `contamination.tsv` to `twain call --model --contamination`.
pub struct StreamingContam {
    params: Params,
    names: Vec<String>,
    sample_pairs: Vec<u64>,
    majors: HashMap<String, HashMap<Vec<u8>, Vec<usize>>>,
    total: HashMap<String, HashMap<Vec<u8>, u64>>,
    top: Vec<HashMap<String, Vec<u8>>>,
    calls: Vec<Vec<StoredCallRow>>,
}

impl StreamingContam {
    pub fn new(params: Params) -> Self {
        Self {
            params,
            names: Vec::new(),
            sample_pairs: Vec::new(),
            majors: HashMap::new(),
            total: HashMap::new(),
            top: Vec::new(),
            calls: Vec::new(),
        }
    }

    fn record_sample_evidence(&mut self, sample: &str, ev: &[LocusEvidence]) -> usize {
        let s = self.names.len();
        self.names.push(sample.to_string());
        let pairs: u64 = ev.iter().flat_map(|l| &l.haplotypes).map(|h| h.reads).sum();
        self.sample_pairs.push(pairs);

        let mut top_s: HashMap<String, Vec<u8>> = HashMap::new();
        for l in ev {
            let tot: u64 = l.haplotypes.iter().map(|h| h.reads).sum();
            for (k, h) in l.haplotypes.iter().enumerate() {
                if h.reads >= 50 && h.reads as f64 >= 0.2 * tot as f64 {
                    let by_seq = self.majors.entry(l.locus.clone()).or_default();
                    match by_seq.get_mut(&h.seq) {
                        Some(v) => v.push(s),
                        None => {
                            by_seq.insert(h.seq.clone(), vec![s]);
                            self.total.entry(l.locus.clone()).or_default().entry(h.seq.clone()).or_insert(0);
                        }
                    }
                }
                if k == 0 && h.reads >= 100 && h.reads as f64 >= 0.5 * tot as f64 {
                    top_s.insert(l.locus.clone(), h.seq.clone());
                }
            }
        }
        self.top.push(top_s);
        s
    }

    /// Pass 1 (structured native path): observe one sample's Pass-1 evidence and already-formatted
    /// called rows (avoiding string parsing).
    #[allow(clippy::too_many_arguments)]
    pub fn observe_sample_rows(
        &mut self,
        sample: &str,
        ev: &[LocusEvidence],
        rows: Vec<(String, Vec<u8>, u64, usize, usize, bool, String, String)>,
    ) {
        self.record_sample_evidence(sample, ev);
        let sample_calls = rows
            .into_iter()
            .map(|(locus, seq, reads, locus_idx, hap_idx, is_minor, prefix, existing_flags)| StoredCallRow {
                locus,
                seq,
                reads,
                locus_idx,
                hap_idx,
                is_minor,
                prefix,
                existing_flags,
            })
            .collect();
        self.calls.push(sample_calls);
    }

    /// Pass 1 (WASM / TSV path): observe one sample's Pass-1 evidence and its `calls_rows` (without header).
    pub fn observe_sample(&mut self, sample: &str, ev: &[LocusEvidence], calls_rows: &str) {
        self.record_sample_evidence(sample, ev);

        let mut locus_hap_idx: HashMap<(&str, &[u8]), (usize, usize)> = HashMap::new();
        for (li, l) in ev.iter().enumerate() {
            for (k, h) in l.haplotypes.iter().enumerate() {
                locus_hap_idx.insert((l.locus.as_str(), h.seq.as_slice()), (li, k));
            }
        }

        let mut sample_calls = Vec::new();
        let mut seen_locus: HashMap<String, usize> = HashMap::new();
        for line in calls_rows.lines() {
            if line.is_empty() {
                continue;
            }
            let cols: Vec<&str> = line.split('\t').collect();
            if cols.len() < 16 {
                continue;
            }
            let locus = cols[1];
            let seq = cols[2].as_bytes();
            let reads: u64 = cols[3].parse().unwrap_or(0);
            let &(locus_idx, hap_idx) = locus_hap_idx.get(&(locus, seq)).unwrap_or(&(usize::MAX, usize::MAX));
            let ord = seen_locus.entry(locus.to_string()).or_insert(0);
            let is_minor = *ord > 0;
            *ord += 1;
            let prefix = cols[..13].join("\t");
            let existing_flags = cols[15].to_string();
            sample_calls.push(StoredCallRow {
                locus: locus.to_string(),
                seq: seq.to_vec(),
                reads,
                locus_idx,
                hap_idx,
                is_minor,
                prefix,
                existing_flags,
            });
        }
        self.calls.push(sample_calls);
    }

    /// Pass 2 (zero-allocation): add `reads` to the plate-wide total if `(locus, seq)` is a major
    /// allele in at least one sample.
    pub fn observe_haplotype_total(&mut self, locus: &str, seq: &[u8], reads: u64) {
        if let Some(by_seq) = self.total.get_mut(locus) {
            if let Some(c) = by_seq.get_mut(seq) {
                *c += reads;
            }
        }
    }

    /// Pass 2: accumulate total read pairs across the plate ONLY for alleles present in `majors`.
    pub fn observe_totals(&mut self, ev: &[LocusEvidence]) {
        for l in ev {
            if let Some(by_seq) = self.total.get_mut(l.locus.as_str()) {
                for h in &l.haplotypes {
                    if let Some(c) = by_seq.get_mut(h.seq.as_slice()) {
                        *c += h.reads;
                    }
                }
            }
        }
    }

    /// Computes contamination flags/scores and streams `calls.tsv`, `flags.tsv`, and
    /// `contamination.tsv` directly to the provided writers (no giant in-memory Strings).
    pub fn finish_to_writers<W1: std::io::Write, W2: std::io::Write, W3: std::io::Write>(
        self,
        calls_w: &mut W1,
        flags_w: &mut W2,
        contam_w: &mut W3,
    ) -> anyhow::Result<(f64, usize, usize)> {
        let p = &self.params;
        let is_negative = |n: &str| {
            let n = n.to_ascii_lowercase();
            p.negative_patterns.iter().any(|pat| n.contains(pat.as_str()))
        };
        let run_pairs: u64 = self.sample_pairs.iter().sum();
        let mut neg: Vec<f64> = (0..self.names.len())
            .filter(|&i| is_negative(&self.names[i]))
            .map(|i| self.sample_pairs[i] as f64 / run_pairs.max(1) as f64)
            .filter(|&x| x <= p.max_negative_fraction)
            .collect();
        neg.sort_by(|a, b| a.total_cmp(b));
        let rate = if neg.is_empty() {
            p.default_rate
        } else {
            neg[((neg.len() - 1) as f64 * p.rate_quantile).round() as usize]
        };

        // (sample_idx, locus_idx, hap_idx, flag, locus, seq, reads)
        let mut raw_flags: Vec<(usize, usize, usize, String, &str, &[u8], u64)> = Vec::new();
        let mut flags_of: HashMap<(usize, usize, usize), Vec<String>> = HashMap::new();
        let mut crosstalk_p: HashMap<(usize, usize, usize), f64> = HashMap::new();
        let mut plate_match_frac: HashMap<(usize, usize, usize), f64> = HashMap::new();

        for (s, rows) in self.calls.iter().enumerate() {
            for r in rows {
                let is_major_elsewhere = self
                    .majors
                    .get(r.locus.as_str())
                    .and_then(|m| m.get(r.seq.as_slice()))
                    .is_some_and(|v| v.iter().any(|&t| t != s));
                if !is_major_elsewhere {
                    continue;
                }
                let tot = self
                    .total
                    .get(r.locus.as_str())
                    .and_then(|m| m.get(r.seq.as_slice()))
                    .copied()
                    .unwrap_or(r.reads);
                let elsewhere = tot.saturating_sub(r.reads);
                let lam = rate * elsewhere as f64;
                let pval = poisson_upper(r.reads, lam);
                crosstalk_p.insert((s, r.locus_idx, r.hap_idx), pval);
                if pval > 1e-3 {
                    let msg = format!("cross_talk(expected {lam:.2} pairs)");
                    flags_of.entry((s, r.locus_idx, r.hap_idx)).or_default().push(msg.clone());
                    raw_flags.push((s, r.locus_idx, r.hap_idx, msg, r.locus.as_str(), r.seq.as_slice(), r.reads));
                }
            }
        }

        let mut best_match: Vec<Option<(usize, f64, usize)>> = vec![None; self.names.len()];
        for s in 0..self.names.len() {
            if is_negative(&self.names[s]) {
                continue;
            }
            let mut called_minors: HashMap<&str, Vec<&[u8]>> = HashMap::new();
            for r in &self.calls[s] {
                if r.is_minor {
                    called_minors.entry(r.locus.as_str()).or_default().push(r.seq.as_slice());
                }
            }
            let mut best: Option<(usize, f64, usize)> = None;
            for t in 0..self.names.len() {
                if t == s || is_negative(&self.names[t]) {
                    continue;
                }
                let (mut m, mut n) = (0usize, 0usize);
                for (locus, seq_t) in &self.top[t] {
                    let Some(seq_s) = self.top[s].get(locus) else { continue };
                    if seq_s == seq_t {
                        continue;
                    }
                    n += 1;
                    m += called_minors.get(locus.as_str()).is_some_and(|v| v.contains(&seq_t.as_slice())) as usize;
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
                for r in &self.calls[s] {
                    if !r.is_minor {
                        continue;
                    }
                    if self.top[t].get(&r.locus).is_some_and(|seq_t| *seq_t == r.seq) {
                        plate_match_frac.insert((s, r.locus_idx, r.hap_idx), f);
                        if p.plate_match && f >= p.match_fraction {
                            let msg = format!("matches_plate_sample({}, {:.0}% of loci)", self.names[t], 100.0 * f);
                            flags_of.entry((s, r.locus_idx, r.hap_idx)).or_default().push(msg.clone());
                            raw_flags.push((s, r.locus_idx, r.hap_idx, msg, r.locus.as_str(), r.seq.as_slice(), r.reads));
                        }
                    }
                }
            }
        }

        let n_flags = raw_flags.len();
        raw_flags.sort_by(|a, b| (a.0, a.1, a.2, &a.3).cmp(&(b.0, b.1, b.2, &b.3)));
        flags_w.write_all(b"sample\tlocus\tasv\treads\tflag\n")?;
        for (si, _, _, flag, locus, seq, reads) in &raw_flags {
            writeln!(flags_w, "{}\t{locus}\t{}\t{reads}\t{flag}", self.names[*si], String::from_utf8_lossy(seq))?;
        }

        writeln!(
            contam_w,
            "# cross-talk rate {:.3e} from {} negative controls\nsample\tbest_match\tmatch_fraction\tinformative_loci",
            rate,
            neg.len()
        )?;
        for (i, name) in self.names.iter().enumerate() {
            match best_match[i] {
                Some((t, frac, k)) => writeln!(contam_w, "{name}\t{}\t{frac:.3}\t{k}", self.names[t])?,
                None => writeln!(contam_w, "{name}\t\t\t")?,
            }
        }

        calls_w.write_all(crate::call::CALLS_HEADER.as_bytes())?;
        for (s, rows) in self.calls.iter().enumerate() {
            for r in rows {
                let key = (s, r.locus_idx, r.hap_idx);
                let xtalk_s = crosstalk_p.get(&key).map_or_else(|| "NA".to_string(), |v| format!("{v:.2e}"));
                let pm_s = plate_match_frac.get(&key).map_or_else(|| "NA".to_string(), |v| format!("{v:.3}"));
                let mut all_flags: Vec<&str> = Vec::new();
                if !r.existing_flags.is_empty() {
                    all_flags.push(r.existing_flags.as_str());
                }
                if let Some(extra) = flags_of.get(&key) {
                    for f in extra {
                        all_flags.push(f.as_str());
                    }
                }
                writeln!(calls_w, "{}\t{xtalk_s}\t{pm_s}\t{}", r.prefix, all_flags.join(";"))?;
            }
        }

        Ok((rate, neg.len(), n_flags))
    }

    pub fn finish(self) -> anyhow::Result<StreamingContamOutput> {
        let mut calls_buf = Vec::new();
        let mut flags_buf = Vec::new();
        let mut contam_buf = Vec::new();
        let (rate, negatives, n_flags) = self.finish_to_writers(&mut calls_buf, &mut flags_buf, &mut contam_buf)?;
        Ok(StreamingContamOutput {
            rate,
            negatives,
            n_flags,
            calls_tsv: String::from_utf8(calls_buf)?,
            flags_tsv: String::from_utf8(flags_buf)?,
            contamination_tsv: String::from_utf8(contam_buf)?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn poisson_tail() {
        assert!((poisson_upper(1, 0.5) - (1.0 - (-0.5f64).exp())).abs() < 1e-12);
        assert!(poisson_upper(10, 0.1) < 1e-12);
        // Subnormal upper tail must terminate cleanly without underflow loop
        assert!(poisson_upper(107, 0.002) < 1e-300);
        assert_eq!(poisson_upper(136, 0.01), 0.0);
        // Large lambda > 745 must not underflow exp(-lam)
        assert!(poisson_upper(500, 1000.0) > 0.999_999);
        assert!(poisson_upper(1500, 1000.0) < 1e-10);
    }
}
