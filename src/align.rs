//! Adapter and primer matching with errors, transcribed from cutadapt 4.4 so that every choice
//! (including tie-breaks and known quirks) is the same:
//!
//! - `BackAligner`: `Aligner.locate` (`_align.pyx`) for a 3' adapter (`-a`/`-A`) with
//!   `--no-indels`, i.e. flags `BACK` and indel cost 100000.
//! - `PrefixComparer`: `PrefixComparer.locate` for an anchored 5' primer (`-g ^SEQ`) with
//!   `--no-indels`.
//! - `PrimerMatcher`: `MultipleAdapters` / `IndexedPrefixAdapters` (`adapters.py`) choosing among
//!   many anchored primers.
//!
//! Primers may contain IUPAC wildcards (cutadapt's default `adapter_wildcards`); reads are never
//! treated as wildcards (`--match-read-wildcards` is off). The dimer adapters are plain ACGT.

use std::collections::HashMap;

const MATCH_SCORE: i32 = 1;
const MISMATCH_SCORE: i32 = -1;
const INSERTION_SCORE: i32 = -2;
const DELETION_SCORE: i32 = -2;
const INDEL_COST: i32 = 100_000;

/// cutadapt's `-e`: below 1 an error rate; 1 or more a number of errors, converted to a rate
/// over the adapter length not counting N (`adapters.py`: `max_errors /= len(sequence) - count("N")`).
pub fn error_rate(e: f64, adapter: &[u8]) -> f64 {
    let n = adapter.iter().filter(|&&b| b == b'N').count();
    if e >= 1.0 && n != adapter.len() {
        e / (adapter.len() - n) as f64
    } else {
        e
    }
}

/// `_match_tables._iupac_table`: primer characters to nucleotide bitmasks. N also sets 0x80 so
/// it matches read characters that aren't A/C/G/T.
fn iupac_mask(c: u8) -> u8 {
    const A: u8 = 1;
    const C: u8 = 2;
    const G: u8 = 4;
    const T: u8 = 8;
    match c.to_ascii_uppercase() {
        b'X' => 0,
        b'A' => A,
        b'C' => C,
        b'G' => G,
        b'T' | b'U' => T,
        b'R' => A | G,
        b'Y' => C | T,
        b'S' => G | C,
        b'W' => A | T,
        b'K' => G | T,
        b'M' => A | C,
        b'B' => C | G | T,
        b'D' => A | G | T,
        b'H' => A | C | T,
        b'V' => A | C | G,
        b'N' => A | C | G | T | 0x80,
        _ => 0,
    }
}

/// `_match_tables._acgt_table`: read characters to bitmasks; anything but A/C/G/T/U is 0x80.
fn acgt_mask(c: u8) -> u8 {
    match c.to_ascii_uppercase() {
        b'A' => 1,
        b'C' => 2,
        b'G' => 4,
        b'T' | b'U' => 8,
        _ => 0x80,
    }
}

/// Whether a primer uses wildcard matching: any character other than A, C, G, T.
pub fn has_wildcards(primer: &[u8]) -> bool {
    primer.iter().any(|b| !b"ACGT".contains(b))
}

/// `int(max_error_rate * length)`, computed in f64 as cutadapt does (so e.g. `(1/3) * 3` gives
/// what Python gives).
fn max_errors(rate: f64, len: usize) -> i32 {
    (rate * len as f64) as i32
}

#[derive(Clone, Copy)]
struct Entry {
    cost: i32,
    score: i32,
    origin: i32,
}

/// Semi-global aligner for a 3' adapter (reference) within a read (query). See module docs.
pub struct BackAligner {
    reference: Vec<u8>,
    max_error_rate: f64,
    min_overlap: i32,
}

/// `(ref_start, ref_stop, query_start, query_stop, score, errors)`
pub type Alignment = (i32, i32, i32, i32, i32, i32);

impl BackAligner {
    pub fn new(reference: &[u8], max_error_rate: f64, min_overlap: usize) -> Self {
        Self {
            reference: reference.to_ascii_uppercase(),
            max_error_rate,
            min_overlap: min_overlap as i32,
        }
    }

    /// `Aligner.locate` with start_in_reference = false, start_in_query = true,
    /// stop_in_reference = true, stop_in_query = true, unit mismatch cost, indel cost 100000,
    /// ASCII comparison of the uppercased read.
    pub fn locate(&self, query: &[u8]) -> Option<Alignment> {
        let s1 = &self.reference;
        let m = s1.len() as i32;
        let n = query.len() as i32;
        let rate = self.max_error_rate;
        let k = (rate * m as f64) as i32;

        // start_in_query: max_n = n; stop_in_query: min_n = 0.
        let max_n = n;
        let min_n = 0;

        // not start_in_reference, start_in_query
        let mut column: Vec<Entry> = (0..=m)
            .map(|i| Entry { score: 0, cost: i * INDEL_COST, origin: 0.max(min_n - i) })
            .collect();

        let (mut best_ref_stop, mut best_query_stop, mut best_cost, mut best_origin, mut best_score) =
            (m, n, m + n + 1, 0, 0);
        let mut last = m.min(k + 1); // not start_in_reference
        let mut last_filled_i = 0;
        let origin_increment = 1; // start_in_query
        let insertion_cost_increment = 0; // start_in_query
        // Declared at function scope as in the Cython source: the last-column scan below reads
        // `origin` as left over from the column loop.
        let mut origin: i32 = 0;
        let (mut cost, mut score): (i32, i32);

        let mut j = min_n + 1;
        while j <= max_n {
            let mut diag_entry = column[0];
            column[0].origin += origin_increment;
            column[0].cost += insertion_cost_increment;
            for i in 1..=last {
                let iu = i as usize;
                let equal = s1[iu - 1] == query[(j - 1) as usize].to_ascii_uppercase();
                if equal {
                    cost = diag_entry.cost;
                    origin = diag_entry.origin;
                    score = diag_entry.score + MATCH_SCORE;
                } else {
                    let cost_diag = diag_entry.cost + 1;
                    let cost_deletion = column[iu].cost + INDEL_COST;
                    let cost_insertion = column[iu - 1].cost + INDEL_COST;
                    if cost_diag <= cost_deletion && cost_diag <= cost_insertion {
                        cost = cost_diag;
                        origin = diag_entry.origin;
                        score = diag_entry.score + MISMATCH_SCORE;
                    } else if cost_insertion <= cost_deletion {
                        cost = cost_insertion;
                        origin = column[iu - 1].origin;
                        score = column[iu - 1].score + INSERTION_SCORE;
                    } else {
                        cost = cost_deletion;
                        origin = column[iu].origin;
                        score = column[iu].score + DELETION_SCORE;
                    }
                }
                diag_entry = column[iu];
                column[iu] = Entry { cost, score, origin };
            }
            last_filled_i = last;
            while last >= 0 && column[last as usize].cost > k {
                last -= 1;
            }
            if last < m {
                last += 1;
            } else {
                // stop_in_query: found a match in the last row
                cost = column[m as usize].cost;
                score = column[m as usize].score;
                origin = column[m as usize].origin;
                let length = m + origin.min(0);
                let cur_effective_length = length;
                let acceptable =
                    length >= self.min_overlap && (cost as f64) <= cur_effective_length as f64 * rate;
                let best_length = m + best_origin.min(0);
                if acceptable
                    && (best_cost == m + n + 1
                        || (origin <= best_origin + m / 2 && score > best_score)
                        || (length > best_length && score > best_score))
                {
                    best_score = score;
                    best_cost = cost;
                    best_origin = origin;
                    best_ref_stop = m;
                    best_query_stop = j;
                    if cost == 0 && origin >= 0 {
                        break;
                    }
                }
            }
            j += 1;
        }

        // max_n == n always here; stop_in_reference, so first_i = 0.
        for i in (0..=last_filled_i).rev() {
            let e = column[i as usize];
            let length = i + e.origin.min(0);
            cost = e.cost;
            score = e.score;
            let cur_effective_length = length;
            let acceptable =
                length >= self.min_overlap && (cost as f64) <= cur_effective_length as f64 * rate;
            let best_length = best_ref_stop + best_origin.min(0);
            if acceptable
                && (best_cost == m + n + 1
                    || (origin <= best_origin + m / 2 && score > best_score)
                    || (length > best_length && score > best_score))
            {
                best_score = score;
                best_cost = cost;
                best_origin = e.origin;
                best_ref_stop = i;
                best_query_stop = n;
            }
        }
        if best_cost == m + n + 1 {
            return None;
        }
        let (ref_start, query_start) = if best_origin >= 0 { (0, best_origin) } else { (-best_origin, 0) };
        Some((ref_start, best_ref_stop, query_start, best_query_stop, best_score, best_cost))
    }

    /// `--action=trim` for a 3' adapter keeps `read[:query_start]`.
    pub fn cut(&self, query: &[u8]) -> Option<usize> {
        if self.max_error_rate == 0.0 && self.min_overlap == 3 {
            return crate::trim::back_adapter_cut(query, &self.reference);
        }
        self.locate(query).map(|a| a.2 as usize)
    }
}

/// Anchored 5' primer with `--no-indels`. `min_overlap` is the primer length (PrefixAdapter).
pub struct PrefixComparer {
    /// Uppercase primer, or its IUPAC bitmasks when `wildcard`.
    reference: Vec<u8>,
    wildcard: bool,
    max_k: i32,
}

/// A primer match: (score, errors). The primer occupies `read[..primer_len]`.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Hit {
    pub score: i32,
    pub errors: i32,
}

impl PrefixComparer {
    pub fn new(reference: &[u8], max_error_rate: f64) -> Self {
        let upper = reference.to_ascii_uppercase();
        let wildcard = has_wildcards(&upper);
        // PrefixComparer: the error allowance is over the effective length, which leaves out N.
        let effective_length = upper.len() - if wildcard { upper.iter().filter(|&&b| b == b'N').count() } else { 0 };
        let max_k = max_errors(max_error_rate, effective_length);
        let reference = if wildcard { upper.iter().map(|&c| iupac_mask(c)).collect() } else { upper };
        Self { reference, wildcard, max_k }
    }

    pub fn len(&self) -> usize {
        self.reference.len()
    }

    pub fn locate(&self, query: &[u8]) -> Option<Hit> {
        let m = self.reference.len();
        let length = m.min(query.len());
        let errors = if self.wildcard {
            (0..length).filter(|&i| self.reference[i] & acgt_mask(query[i]) == 0).count()
        } else {
            (0..length).filter(|&i| self.reference[i] != query[i].to_ascii_uppercase()).count()
        } as i32;
        if errors > self.max_k || length < m {
            return None;
        }
        let length = length as i32;
        Some(Hit { score: (length - errors) * MATCH_SCORE + errors * MISMATCH_SCORE, errors })
    }
}

/// All strings at Hamming distance exactly `k` from `s` over A, C, G, T (`hamming_sphere`).
fn hamming_sphere(s: &[u8], k: usize, out: &mut Vec<Vec<u8>>) {
    fn rec(cur: &mut Vec<u8>, from: usize, k: usize, out: &mut Vec<Vec<u8>>) {
        if k == 0 {
            out.push(cur.clone());
            return;
        }
        for i in from..cur.len() {
            let orig = cur[i];
            for &c in b"ACGT" {
                if c != orig {
                    cur[i] = c;
                    rec(cur, i + 1, k - 1, out);
                }
            }
            cur[i] = orig;
        }
    }
    rec(&mut s.to_vec(), 0, k, out);
}

/// Index entry: (primer index, errors, matches).
type IndexEntry = (usize, i32, i32);

/// cutadapt's IndexedPrefixAdapters over a subset of the primers.
struct PrimerIndex {
    lengths: Vec<usize>,
    index: HashMap<Vec<u8>, IndexEntry>,
}

/// Chooses among anchored forward primers as cutadapt does for `-g file:primers.fa`.
pub struct PrimerMatcher {
    primers: Vec<Vec<u8>>,
    comparers: Vec<PrefixComparer>,
    /// Primers matched one by one (cutadapt's "other" adapters), in file order.
    unindexed: Vec<usize>,
    index: Option<PrimerIndex>,
}

impl PrimerMatcher {
    pub fn new(primers: &[Vec<u8>], e: f64) -> Self {
        let primers: Vec<Vec<u8>> = primers.iter().map(|p| p.to_ascii_uppercase()).collect();
        let rates: Vec<f64> = primers.iter().map(|p| error_rate(e, p)).collect();
        let comparers = primers.iter().zip(&rates).map(|(p, &r)| PrefixComparer::new(p, r)).collect();

        // modifiers.py: index the acceptable prefix adapters (no wildcards, int(len*rate) <= 2)
        // only if there are more than 5 of them; everything else is matched one by one.
        let indexable: Vec<usize> = (0..primers.len())
            .filter(|&i| !has_wildcards(&primers[i]) && max_errors(rates[i], primers[i].len()) <= 2)
            .collect();
        let (unindexed, index) = if indexable.len() > 5 {
            let others = (0..primers.len()).filter(|i| !indexable.contains(i)).collect();
            (others, Some(Self::build_index(&primers, &rates, &indexable)))
        } else {
            ((0..primers.len()).collect(), None)
        };
        Self { primers, comparers, unindexed, index }
    }

    fn build_index(primers: &[Vec<u8>], rates: &[f64], which: &[usize]) -> PrimerIndex {
        let mut index: HashMap<Vec<u8>, IndexEntry> = HashMap::new();
        let mut lengths: Vec<usize> = Vec::new();
        let mut sphere = Vec::new();
        for &a in which {
            let seq = &primers[a];
            let n = seq.len() as i32;
            let k = max_errors(rates[a], seq.len());
            for errors in 0..=k {
                sphere.clear();
                hamming_sphere(seq, errors as usize, &mut sphere);
                for s in sphere.drain(..) {
                    // An existing entry is never replaced (cutadapt only warns on ties).
                    index.entry(s).or_insert((a, errors, n - errors));
                }
            }
            lengths.push(seq.len());
        }
        lengths.sort_unstable_by(|x, y| y.cmp(x));
        lengths.dedup();
        PrimerIndex { lengths, index }
    }

    /// `_lookup_with_n`: look up with N replaced by A, then re-align that primer to the affix;
    /// returns (primer, errors, score) — the score stands in for "matches" here, as in cutadapt.
    fn lookup_with_n(&self, idx: &PrimerIndex, affix: &[u8]) -> Option<IndexEntry> {
        let key: Vec<u8> = affix.iter().map(|&b| if b == b'N' { b'A' } else { b }).collect();
        let &(a, _, _) = idx.index.get(&key)?;
        let hit = self.comparers[a].locate(affix)?;
        Some((a, hit.errors, hit.score))
    }

    fn lookup(&self, idx: &PrimerIndex, affix: &[u8]) -> Option<IndexEntry> {
        if affix.contains(&b'N') {
            self.lookup_with_n(idx, affix)
        } else {
            idx.index.get(affix).copied()
        }
    }

    /// IndexedPrefixAdapters.match_to: returns (primer, matched length, score, errors), where the
    /// score is the number of matches (or the N-path score).
    fn match_indexed(&self, idx: &PrimerIndex, seq: &[u8]) -> Option<(usize, usize, Hit)> {
        let upper = seq.to_ascii_uppercase();
        if idx.lengths.len() == 1 {
            let len = idx.lengths[0];
            let affix = &upper[..len.min(upper.len())];
            let (a, e, m) = self.lookup(idx, affix)?;
            return Some((a, len, Hit { score: m, errors: e }));
        }
        let (mut best, mut best_len, mut best_m, mut best_e) = (None, 0, -1i32, 1000i32);
        for &len in &idx.lengths {
            if (len as i32) < best_m {
                break;
            }
            let affix = &upper[..len.min(upper.len())];
            let Some((a, e, m)) = self.lookup(idx, affix) else { continue };
            if m > best_m || (m == best_m && e < best_e) {
                best = Some(a);
                best_e = e;
                best_m = m;
                best_len = len;
            }
        }
        best.map(|a| (a, best_len, Hit { score: best_m, errors: best_e }))
    }

    /// MultipleAdapters.match_to over [unindexed primers..., index]. Returns the chosen primer
    /// and how many leading bases to remove.
    pub fn find(&self, seq: &[u8]) -> Option<(usize, usize)> {
        let mut best: Option<(usize, usize, Hit)> = None;
        let mut consider = |cand: Option<(usize, usize, Hit)>| {
            if let Some(c) = cand {
                let better = match best {
                    None => true,
                    Some((_, _, b)) => c.2.score > b.score || (c.2.score == b.score && c.2.errors < b.errors),
                };
                if better {
                    best = Some(c);
                }
            }
        };
        for &a in &self.unindexed {
            consider(self.comparers[a].locate(seq).map(|h| (a, self.primers[a].len(), h)));
        }
        if let Some(idx) = &self.index {
            consider(self.match_indexed(idx, seq));
        }
        best.map(|(a, len, _)| (a, len))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::trim::{back_adapter_cut, prefix_matches};

    const AD1: &[u8] = b"AGATCGGAAGAGCACACGTCTGAACTCCAGTCAC";

    struct Rng(u64);
    impl Rng {
        fn next(&mut self, n: u64) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0 % n
        }
        fn seq(&mut self, len: usize) -> Vec<u8> {
            (0..len)
                .map(|_| {
                    let alphabet = if self.next(50) == 0 { 5 } else { 4 };
                    b"ACGTN"[self.next(alphabet) as usize]
                })
                .collect()
        }
    }

    #[test]
    fn error_rate_counts_and_rates() {
        let p20 = [b'A'; 20];
        assert_eq!(error_rate(0.1, &[b'A'; 30]), 0.1);
        assert_eq!(error_rate(1.0, &p20), 0.05);
        assert_eq!(max_errors(error_rate(1.0, &p20), 20), 1);
        // N doesn't count towards the length an error count is spread over.
        assert_eq!(error_rate(1.0, b"ACGTNNACGT"), 1.0 / 8.0);
        assert_eq!(max_errors(0.1, 25), 2);
    }

    #[test]
    fn back_aligner_matches_exact_rule_at_zero_errors() {
        let al = BackAligner::new(AD1, 0.0, 3);
        let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
        for _ in 0..20_000 {
            let len = 20 + rng.next(140) as usize;
            let mut read = rng.seq(len);
            match rng.next(4) {
                0 => {
                    let at = rng.next(read.len() as u64) as usize;
                    read.truncate(at);
                    let keep = rng.next(AD1.len() as u64 + 1) as usize;
                    read.extend_from_slice(&AD1[..keep]);
                }
                1 => {
                    let at = rng.next(read.len() as u64) as usize;
                    read.splice(at..at, AD1.iter().copied());
                }
                _ => {}
            }
            let dp = al.locate(&read).map(|a| a.2 as usize);
            assert_eq!(dp, back_adapter_cut(&read, AD1), "read {}", String::from_utf8_lossy(&read));
        }
    }

    #[test]
    fn back_aligner_allows_mismatches_within_rate() {
        let al = BackAligner::new(AD1, 0.1, 3);
        let mut read = b"TTTTTTTTTTTTTTTTTTTT".to_vec();
        let mut ad = AD1.to_vec();
        ad[10] = b'T'; // one mismatch in 34 bases is within 10%
        read.extend_from_slice(&ad);
        assert_eq!(al.cut(&read), Some(20));
        assert_ne!(BackAligner::new(AD1, 0.0, 3).cut(&read), Some(20));
    }

    #[test]
    fn primer_matcher_matches_exact_rule_at_zero_errors() {
        let mut rng = Rng(0x2545_f491_4f6c_dd1d);
        let primers: Vec<Vec<u8>> = (0..40)
            .map(|_| {
                let len = 18 + rng.next(14) as usize;
                (0..len).map(|_| b"ACGT"[rng.next(4) as usize]).collect()
            })
            .collect();
        let matcher = PrimerMatcher::new(&primers, 0.0);
        for _ in 0..20_000 {
            let p = &primers[rng.next(primers.len() as u64) as usize];
            let mut read = p.clone();
            if rng.next(3) == 0 {
                let i = rng.next(read.len() as u64) as usize;
                read[i] = b"ACGTN"[rng.next(5) as usize];
            }
            let tail = rng.next(120) as usize;
            read.extend(rng.seq(tail));
            // Reference rule at -e 0: the longest exactly matching primer, first in file order.
            let expected = primers
                .iter()
                .enumerate()
                .filter(|(_, q)| prefix_matches(&read, q))
                .max_by(|(i, a), (j, b)| a.len().cmp(&b.len()).then(j.cmp(i)))
                .map(|(i, q)| (i, q.len()));
            // cutadapt's index can report the probe length rather than the primer length when
            // the read is shorter than the longest primer; the trimmed read is empty either way,
            // so compare what reaches the output: the primer and the bases actually removed.
            let removed = |m: Option<(usize, usize)>| m.map(|(a, len)| (a, len.min(read.len())));
            assert_eq!(removed(matcher.find(&read)), removed(expected));
        }
    }

    #[test]
    fn primer_matcher_tolerates_one_mismatch_with_count() {
        let primers = vec![b"ACGTACGTACGTACGTACGT".to_vec(), b"TTTTGGGGCCCCAAAATTTT".to_vec()];
        let matcher = PrimerMatcher::new(&primers, 1.0);
        assert_eq!(matcher.find(b"ACGTACGTACCTACGTACGTGGG"), Some((0, 20)));
        assert_eq!(matcher.find(b"ACGTACGTACCTACCTACGTGGG"), None);
    }

    #[test]
    fn iupac_primers_match_like_cutadapt() {
        // R = A|G, N matches anything including a read N, X matches nothing.
        let c = PrefixComparer::new(b"ACRTN", 0.0);
        assert!(c.locate(b"ACGTA").is_some());
        assert!(c.locate(b"acatn").is_some());
        assert!(c.locate(b"ACCTA").is_none());
        assert!(c.locate(b"ACNTA").is_none()); // R doesn't match a read N
        assert!(PrefixComparer::new(b"ACXT", 0.0).locate(b"ACAT").is_none());
        // With wildcards, an error count is spread over the non-N length: 1 error in "ACGTNNNN" is
        // int(1/4 * 4) = 1 allowed mismatch.
        let c = PrefixComparer::new(b"ACGTNNNN", error_rate(1.0, b"ACGTNNNN"));
        assert!(c.locate(b"ACCTGGGG").is_some());
        assert!(c.locate(b"TCCTGGGG").is_none());
    }

    #[test]
    fn wildcard_primers_are_not_indexed() {
        // Eight distinct plain primers (the index needs more than five), then one with a wildcard.
        let mut primers: Vec<Vec<u8>> = (0..8u8)
            .map(|i| {
                let mut p = b"ACGTACGTACACGTACGTAC".to_vec();
                p[18] = b"ACGT"[(i % 4) as usize];
                p[19] = b"ACGT"[(i / 4) as usize];
                p
            })
            .collect();
        primers.push(b"GGGGRGGGGG".to_vec());
        let m = PrimerMatcher::new(&primers, 0.0);
        assert_eq!(m.unindexed, vec![8]);
        assert!(m.index.is_some());
        assert_eq!(m.find(b"GGGGAGGGGGTTTT"), Some((8, 10)));
    }

    #[test]
    fn hamming_sphere_sizes() {
        let mut out = Vec::new();
        hamming_sphere(b"ACGTA", 1, &mut out);
        assert_eq!(out.len(), 15);
        out.clear();
        hamming_sphere(b"ACGTA", 2, &mut out);
        assert_eq!(out.len(), 10 * 9);
    }
}
