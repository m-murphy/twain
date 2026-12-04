//! Read trimming: opposite-primer read-through, and cutadapt 4.4's `-q`/`--nextseq-trim` 3′
//! quality trims and `--trim-n`.
//!
//! Section references (§) point to the cutadapt behavioural spec kept alongside the benchmark
//! harness (`spec/cutadapt-4.4-semantics.md`).

use crate::iupac;

/// Phred offset used by cutadapt's default `--quality-base`.
const QUAL_BASE: i32 = 33;

/// Partial (3′) probe matches shorter than this never trim.
pub const MIN_READTHROUGH_EXACT: usize = 6;
/// Partial probe matches at least this long may contain mismatches (budget scaled by length).
pub const MIN_READTHROUGH_OVERLAP: usize = 8;

/// Where `read` (already stripped of its own 5′ primer) runs into `probe`, the IUPAC reverse
/// complement of the opposite primer. `budget` is that primer's mismatch budget
/// (`PrimerErrors::budget`). Returns the cut position: keep `read[..cut]`.
///
/// A full probe occurrence within `budget` mismatches wins, leftmost first. Otherwise the
/// longest probe prefix of at least `MIN_READTHROUGH_EXACT` bases that matches the read's
/// suffix wins: exactly below `MIN_READTHROUGH_OVERLAP` bases, else with at most
/// `floor(budget × overlap / probe_len)` mismatches. Comparison follows `iupac::matches`.
pub fn readthrough_cut(read: &[u8], probe: &[u8], budget: u32) -> Option<usize> {
    let n = read.len();
    let m = probe.len();

    if n >= m {
        if let Some(p) =
            (0..=n - m).find(|&p| iupac::mismatches_within(probe, &read[p..], budget).is_some())
        {
            return Some(p);
        }
    }

    let longest = m.saturating_sub(1).min(n);
    (MIN_READTHROUGH_EXACT..=longest).rev().find_map(|o| {
        let allowed = if o < MIN_READTHROUGH_OVERLAP { 0 } else { (budget as usize * o) / m };
        iupac::mismatches_within(&probe[..o], &read[n - o..], allowed as u32).map(|_| n - o)
    })
}

/// Like [`readthrough_cut`], but takes the unstripped `full_read` and the length `primer_len` of
/// its matched 5′ primer so it also catches 3′-overlapping primer-dimers where the opposite
/// primer's reverse complement (`probe`) starts inside the 5′ primer (`p < primer_len`) and extends
/// at least one base past its 3′ end (`p + probe.len() > primer_len`).
///
/// Returns the cut position relative to `&full_read[primer_len..]` (`Some(0)` for an overlapping
/// dimer).
pub fn readthrough_cut_with_primer(
    full_read: &[u8],
    primer_len: usize,
    probe: &[u8],
    budget: u32,
) -> Option<usize> {
    let n = full_read.len();
    let m = probe.len();
    if primer_len > n || m == 0 {
        return None;
    }
    if n >= m {
        let start = primer_len.saturating_sub(m - 1);
        let end = primer_len.min(n - m + 1);
        if (start..end).any(|p| iupac::mismatches_within(probe, &full_read[p..], budget).is_some()) {
            return Some(0);
        }
    }
    readthrough_cut(&full_read[primer_len..], probe, budget)
}

/// Bounded equivalent of `readthrough_cut_with_primer(full_read, primer_len, probe, budget).is_some_and(|c| c < limit)`.
/// Avoids scanning full reads past `primer_len + limit` when checking non-target pairs for
/// cross-target primer-dimers.
pub fn has_readthrough_before(
    full_read: &[u8],
    primer_len: usize,
    probe: &[u8],
    budget: u32,
    limit: usize,
) -> bool {
    let n = full_read.len();
    let m = probe.len();
    if limit == 0 || primer_len > n || m == 0 {
        return false;
    }
    if n >= m {
        let start = primer_len.saturating_sub(m - 1);
        let end = primer_len.saturating_add(limit).min(n - m + 1);
        if (start..end).any(|p| iupac::mismatches_within(probe, &full_read[p..], budget).is_some()) {
            return true;
        }
    }
    let read = &full_read[primer_len..];
    let rn = read.len();
    let min_o = MIN_READTHROUGH_EXACT.max(rn.saturating_sub(limit - 1));
    let max_o = m.saturating_sub(1).min(rn);
    (min_o..=max_o).rev().any(|o| {
        let allowed = if o < MIN_READTHROUGH_OVERLAP { 0 } else { (budget as usize * o) / m };
        iupac::mismatches_within(&probe[..o], &read[rn - o..], allowed as u32).is_some()
    })
}

/// `-q CUTOFF` (3' only, BWA algorithm, §5.1): returns the `(start, stop)` slice to keep.
pub fn quality_trim(qual: &[u8], cutoff: i32) -> (usize, usize) {
    // The 5' cutoff is 0, which never trims valid FASTQ (§5.1), so `start` is always 0 unless
    // the 3' scan removes everything.
    let n = qual.len();
    let mut stop = n;
    let (mut s, mut max) = (0i32, 0i32);
    for i in (0..n).rev() {
        s += cutoff - (qual[i] as i32 - QUAL_BASE);
        if s < 0 {
            break;
        }
        if s > max {
            max = s;
            stop = i;
        }
    }
    if stop == 0 {
        (0, 0)
    } else {
        (0, stop)
    }
}

/// `--nextseq-trim=CUTOFF` (§5.2): returns the stop index. Uppercase `G` counts as quality
/// `cutoff - 1` regardless of its score.
pub fn nextseq_trim(seq: &[u8], qual: &[u8], cutoff: i32) -> usize {
    let n = qual.len();
    let mut stop = n;
    let (mut s, mut max) = (0i32, 0i32);
    for i in (0..n).rev() {
        let q = if seq[i] == b'G' { cutoff - 1 } else { qual[i] as i32 - QUAL_BASE };
        s += cutoff - q;
        if s < 0 {
            break;
        }
        if s > max {
            max = s;
            stop = i;
        }
    }
    stop
}

/// `--trim-n` (§5.3): the `(start, stop)` slice left after removing leading and trailing runs of
/// uppercase `N`. An all-`N` read becomes empty.
pub fn trim_n(seq: &[u8]) -> (usize, usize) {
    match seq.iter().position(|&b| b != b'N') {
        None => (0, 0),
        Some(start) => {
            let stop = seq.iter().rposition(|&b| b != b'N').unwrap() + 1;
            (start, stop)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(scores: &[i32]) -> Vec<u8> {
        scores.iter().map(|&s| (s + QUAL_BASE) as u8).collect()
    }

    #[test]
    fn quality_trim_bwa() {
        // Trailing low-quality tail is cut; a single dip inside high quality is kept.
        assert_eq!(quality_trim(&q(&[40, 40, 40, 10, 40, 40, 2, 2]), 20), (0, 6));
        assert_eq!(quality_trim(&q(&[40, 40, 40]), 20), (0, 3));
        assert_eq!(quality_trim(&q(&[2, 2, 2]), 20), (0, 0));
    }

    #[test]
    fn nextseq_trims_high_quality_poly_g() {
        let seq = b"ACGTGGGG";
        assert_eq!(nextseq_trim(seq, &q(&[40; 8]), 20), 4);
        assert_eq!(nextseq_trim(b"ACGTACGT", &q(&[40; 8]), 20), 8);
    }

    #[test]
    fn trim_n_both_ends_uppercase_only() {
        assert_eq!(trim_n(b"NNACGTNN"), (2, 6));
        assert_eq!(trim_n(b"nACGTn"), (0, 6));
        assert_eq!(trim_n(b"NNNN"), (0, 0));
    }

    // --- opposite-primer read-through (`readthrough_cut`) ---

    use crate::iupac::revcomp;

    /// Reverse primer whose probe (`revcomp`) has no proper suffix of ≥ 6 bases equal to a prefix.
    const REV: &[u8] = b"GTTCAGCATGCAATGGACTCCTAT";
    const INSERT: &[u8] = b"TTCGGACAAGCTGTAGCCTTAGGCATCAGTCACGTTGACA";
    const ADAPTER: &[u8] = b"AGATCGGAAGAGC";

    fn probe() -> Vec<u8> {
        revcomp(REV)
    }

    fn cat(parts: &[&[u8]]) -> Vec<u8> {
        parts.concat()
    }

    /// Substitutes `probe[i]` with a different base.
    fn substitute(seq: &[u8], i: usize) -> Vec<u8> {
        let mut out = seq.to_vec();
        out[i] = if out[i] == b'A' { b'C' } else { b'A' };
        out
    }

    #[test]
    fn short_amplicon_readthrough() {
        let probe = probe();
        assert_eq!(probe.len(), 24);
        assert_eq!(INSERT.len(), 40);
        // No self-overlap: the expectations below must not depend on a lucky partial match.
        for o in MIN_READTHROUGH_EXACT..probe.len() {
            assert_ne!(probe[probe.len() - o..], probe[..o], "probe self-overlaps at {o}");
        }

        let read = cat(&[INSERT, &probe, ADAPTER]);
        assert_eq!(readthrough_cut(&read, &probe, 1), Some(40));
        assert_eq!(readthrough_cut(&read, &probe, 0), Some(40));

        let mutated = substitute(&probe, 3);
        let read = cat(&[INSERT, &mutated, ADAPTER]);
        assert_eq!(readthrough_cut(&read, &probe, 1), Some(40));

        let read = cat(&[INSERT, &mutated]);
        let n = read.len();
        for o in MIN_READTHROUGH_EXACT..probe.len() {
            assert_ne!(read[n - o..], probe[..o], "read suffix equals probe prefix at {o}");
        }
        assert_eq!(readthrough_cut(&read, &probe, 0), None);
    }

    #[test]
    fn dimer_cuts_at_zero() {
        let probe = probe();
        let read = cat(&[&probe, ADAPTER]);
        assert_eq!(readthrough_cut(&read, &probe, 1), Some(0));
        assert_eq!(readthrough_cut(&read, &probe, 0), Some(0));
    }

    #[test]
    fn overlapping_primer_dimer_cuts_at_zero() {
        let probe = probe();
        // Forward primer shares its 3′ 5 bases with probe[..5], modelling 5 bp 3′ hybridization.
        let fwd = cat(&[b"CCAAGGTTAACCTTGG", &probe[..5]]);
        // Full top strand: F + probe[5..] + ADAPTER == fwd[..16] + probe + ADAPTER.
        let full_read = cat(&[&fwd, &probe[5..], ADAPTER]);
        // Without primer context, stripping `fwd` removes probe[..5] so readthrough_cut misses it.
        assert_eq!(readthrough_cut(&full_read[fwd.len()..], &probe, 1), None);
        // With primer context, readthrough_cut_with_primer finds the full probe starting inside fwd.
        assert_eq!(readthrough_cut_with_primer(&full_read, fwd.len(), &probe, 0), Some(0));
        assert_eq!(readthrough_cut_with_primer(&full_read, fwd.len(), &probe, 1), Some(0));

        // 1 mismatch inside the overlapping probe still cuts at 0 with budget 1, not budget 0.
        let mutated = substitute(&probe, 8);
        let full_mut = cat(&[&fwd, &mutated[5..], ADAPTER]);
        assert_eq!(readthrough_cut_with_primer(&full_mut, fwd.len(), &probe, 1), Some(0));
        assert_eq!(readthrough_cut_with_primer(&full_mut, fwd.len(), &probe, 0), None);

        // Normal short amplicon still returns the insert length relative to full_read[fwd.len()..].
        let normal = cat(&[&fwd, INSERT, &probe, ADAPTER]);
        assert_eq!(readthrough_cut_with_primer(&normal, fwd.len(), &probe, 1), Some(INSERT.len()));

        // A shorter probe wholly contained inside fwd (including ending right at primer_len:
        // p + m == primer_len) must NOT trigger — it must extend at least 1 bp past primer_len.
        let normal_no_rt = cat(&[&fwd, INSERT]);
        assert_eq!(readthrough_cut_with_primer(&normal_no_rt, fwd.len(), b"CCAAGGTT", 0), None);
        let flush_3p_probe = &fwd[fwd.len() - 8..]; // ends exactly at primer_len
        assert_eq!(readthrough_cut_with_primer(&normal_no_rt, fwd.len(), flush_3p_probe, 0), None);

        // Extending 1 bp past primer_len DOES trigger.
        let spanning_probe = &normal_no_rt[fwd.len() - 7..fwd.len() + 1];
        assert_eq!(readthrough_cut_with_primer(&normal_no_rt, fwd.len(), spanning_probe, 0), Some(0));

        // Boundary inputs: empty probe, primer_len == n, n < m, primer_len < probe.len().
        assert_eq!(readthrough_cut_with_primer(&full_read, fwd.len(), b"", 1), None);
        assert_eq!(readthrough_cut_with_primer(&fwd, fwd.len(), &probe, 1), None);
        assert_eq!(readthrough_cut_with_primer(&fwd[..10], 10, &probe, 1), None);
        let short_fwd = &probe[..12]; // primer_len (12) < probe.len() (24)
        let short_fwd_dimer = cat(&[short_fwd, &probe[12..], ADAPTER]);
        assert_eq!(readthrough_cut_with_primer(&short_fwd_dimer, short_fwd.len(), &probe, 0), Some(0));

        // IUPAC wildcard in probe and read N inside the overlapping region.
        let mut iupac_probe = probe.clone();
        iupac_probe[2] = b'N';
        assert_eq!(readthrough_cut_with_primer(&full_read, fwd.len(), &iupac_probe, 0), Some(0));
        let mut read_with_n = full_read.clone();
        read_with_n[fwd.len() + 1] = b'N'; // non-N probe position sees read N -> 1 mismatch
        assert_eq!(readthrough_cut_with_primer(&read_with_n, fwd.len(), &probe, 0), None);
        assert_eq!(readthrough_cut_with_primer(&read_with_n, fwd.len(), &probe, 1), Some(0));
    }

    #[test]
    fn has_readthrough_before_matches_unbounded_cut() {
        let probe = probe();
        let fwd = cat(&[b"CCAAGGTTAACCTTGG", &probe[..5]]);
        let cases: Vec<(Vec<u8>, usize, &[u8], u32)> = vec![
            (cat(&[&fwd, &probe[5..], ADAPTER]), fwd.len(), &probe, 0),
            (cat(&[&fwd, &probe, ADAPTER]), fwd.len(), &probe, 1),
            (cat(&[&fwd, INSERT, &probe, ADAPTER]), fwd.len(), &probe, 1),
            (cat(&[&fwd, INSERT, &probe[..6]]), fwd.len(), &probe, 1),
            (cat(&[&fwd, INSERT, &probe[..12]]), fwd.len(), &probe, 1),
            (cat(&[&fwd, &INSERT[..10], &probe[..10]]), fwd.len(), &probe, 1),
            (cat(&[&fwd, INSERT]), fwd.len(), &probe, 1),
            (fwd.clone(), fwd.len(), &probe, 1),
            (cat(&[&fwd, INSERT]), fwd.len(), &fwd[fwd.len() - 8..], 0),
            (cat(&[&fwd, INSERT]), fwd.len(), b"", 1),
        ];
        for (read, plen, pr, budget) in &cases {
            let full = readthrough_cut_with_primer(read, *plen, pr, *budget);
            for limit in [0, 1, 5, 10, 39, 40, 41, 50, 100] {
                assert_eq!(
                    has_readthrough_before(read, *plen, pr, *budget, limit),
                    full.is_some_and(|c| c < limit),
                    "plen={plen} limit={limit} full={full:?}"
                );
            }
        }
    }

    #[test]
    fn partial_suffix_lengths() {
        let probe = probe();
        let m = probe.len();
        let with_partial = |part: &[u8]| cat(&[INSERT, part]);

        // Below MIN_READTHROUGH_EXACT: never cut.
        assert_eq!(readthrough_cut(&with_partial(&probe[..5]), &probe, 1), None);
        // 6 and 7 bases: exact matches cut.
        for o in [6, 7] {
            assert_eq!(readthrough_cut(&with_partial(&probe[..o]), &probe, 1), Some(40), "o={o}");
        }
        // 6 bases with one mismatch: exact required, so no cut even with budget 1.
        let six = substitute(&probe[..6], 2);
        assert_eq!(readthrough_cut(&with_partial(&six), &probe, 1), None);
        // 7 bases with one mismatch: still exact-only.
        let seven = substitute(&probe[..7], 2);
        assert_eq!(readthrough_cut(&with_partial(&seven), &probe, 3), None);
        // 8, 12 and m-1 exact cut.
        for o in [8, 12, m - 1] {
            assert_eq!(readthrough_cut(&with_partial(&probe[..o]), &probe, 1), Some(40), "o={o}");
        }
        // 12 bases with one mismatch, m = 24: budget 1 allows floor(12/24) = 0, budget 2 allows 1.
        let twelve = substitute(&probe[..12], 5);
        assert_eq!(readthrough_cut(&with_partial(&twelve), &probe, 1), None);
        assert_eq!(readthrough_cut(&with_partial(&twelve), &probe, 2), Some(40));
        // m-1 bases with one mismatch, budget 1: floor(23/24) = 0, so no cut.
        let long = substitute(&probe[..m - 1], 10);
        assert_eq!(readthrough_cut(&with_partial(&long), &probe, 1), None);
    }

    #[test]
    fn longest_partial_wins() {
        // probe[4..10] == probe[..6], so the read's last 6 bases also equal a probe prefix.
        let probe = b"ACGTACGTACTTGCAGGATCCA";
        assert_eq!(probe[4..10], probe[..6]);
        let read = cat(&[INSERT, &probe[..10]]);
        let n = read.len();
        assert_eq!(read[n - 6..], probe[..6]);
        assert_eq!(readthrough_cut(&read, probe, 1), Some(n - 10));
    }

    #[test]
    fn full_beats_partial() {
        // Full match with `budget` mismatches, followed by a longer exact partial at the end.
        let probe = probe();
        let m = probe.len();
        let full = cat(&[&substitute(&probe, 7), b"CCCCCCCCCC"]);
        let read = cat(&[INSERT, &full, &probe[..m - 1]]);
        assert_eq!(readthrough_cut(&read, &probe, 1), Some(40));
        // With budget 0 the inexact full match is skipped and the exact partial wins.
        assert_eq!(readthrough_cut(&read, &probe, 0), Some(read.len() - (m - 1)));
    }

    #[test]
    fn leftmost_full_match() {
        let probe = probe();
        let read = cat(&[INSERT, &probe, b"GGGGG", &probe, ADAPTER]);
        assert_eq!(readthrough_cut(&read, &probe, 1), Some(40));
        // A mismatched first copy loses to an exact second copy when the budget is 0.
        let read = cat(&[INSERT, &substitute(&probe, 0), b"GGGGG", &probe]);
        assert_eq!(readthrough_cut(&read, &probe, 0), Some(40 + probe.len() + 5));
    }

    #[test]
    fn iupac_probe_and_read_n() {
        // Degenerate reverse primer: probe carries Y (C|T) and N.
        let rev = b"GTTCAGCATNCAATGGACTCRTAT";
        let probe = revcomp(rev);
        assert!(probe.contains(&b'Y') && probe.contains(&b'N'));
        let y = probe.iter().position(|&c| c == b'Y').unwrap();
        let nn = probe.iter().position(|&c| c == b'N').unwrap();

        // Concrete read bases accepted by the degenerate codes.
        for (yb, nb) in [(b'C', b'A'), (b'T', b'G'), (b't', b'n')] {
            let mut concrete = probe.clone();
            concrete[y] = yb;
            concrete[nn] = nb;
            let read = cat(&[INSERT, &concrete, ADAPTER]);
            assert_eq!(readthrough_cut(&read, &probe, 0), Some(40), "Y={} N={}", yb, nb);
        }

        // A read N against a specific probe base is a mismatch.
        let a = probe.iter().position(|&c| c == b'A').unwrap();
        let mut with_n = probe.clone();
        with_n[y] = b'C';
        with_n[nn] = b'C';
        with_n[a] = b'N';
        let read = cat(&[INSERT, &with_n]);
        assert_eq!(readthrough_cut(&read, &probe, 0), None);
        assert_eq!(readthrough_cut(&read, &probe, 1), Some(40));

        // Lowercase reads match case-insensitively.
        let lower: Vec<u8> = cat(&[INSERT, &revcomp(REV), ADAPTER]).to_ascii_lowercase();
        assert_eq!(readthrough_cut(&lower, &self::probe(), 0), Some(40));
    }

    #[test]
    fn readthrough_edge_cases() {
        let probe = probe();
        assert_eq!(readthrough_cut(b"", &probe, 1), None);
        // Whole read is a probe prefix of at least 6 bases.
        assert_eq!(readthrough_cut(&probe[..6], &probe, 1), Some(0));
        assert_eq!(readthrough_cut(&probe[..15], &probe, 1), Some(0));
        assert_eq!(readthrough_cut(&probe[..5], &probe, 1), None);
        // A probe shorter than 6 bases only ever matches in full.
        let short = b"ACGTA";
        assert_eq!(readthrough_cut(b"TTTTTACGTATTT", short, 0), Some(5));
        assert_eq!(readthrough_cut(b"TTTTTTTTACGT", short, 0), None);
    }

    #[test]
    fn no_false_positive_on_random_reads() {
        // xorshift64*: deterministic, no dependency.
        let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut base = || {
            state ^= state >> 12;
            state ^= state << 25;
            state ^= state >> 27;
            b"ACGT"[(state.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 62) as usize]
        };
        let probe: Vec<u8> = (0..22).map(|_| base()).collect();
        let reads = 10_000;
        let (mut full, mut partial) = (0usize, 0usize);
        for _ in 0..reads {
            let read: Vec<u8> = (0..150).map(|_| base()).collect();
            match readthrough_cut(&read, &probe, 1) {
                Some(cut) if cut + probe.len() <= read.len() => full += 1,
                Some(_) => partial += 1,
                None => {}
            }
        }
        assert!((full as f64) / (reads as f64) < 0.001, "full-match cuts: {full}");
        assert!((partial as f64) / (reads as f64) < 0.005, "partial cuts: {partial}");
    }
}
