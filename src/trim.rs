//! Read trimming and adapter/primer matching, reproducing cutadapt 4.4 for the options the
//! pipeline uses: `-e 0 --no-indels`, default `-O 3`, `-q`/`--nextseq-trim`, `--trim-n`.
//!
//! Section references (§) point to the cutadapt behavioural spec kept alongside the benchmark
//! harness (`spec/cutadapt-4.4-semantics.md`).

/// Phred offset used by cutadapt's default `--quality-base`.
const QUAL_BASE: i32 = 33;

/// Position at which to cut a read for a 3' adapter (§2.2), or `None` if it does not match.
/// The exact (`-e 0`) case of the 3' adapter search: the error-tolerant aligner gives the same
/// result (tested), and this is much faster.
///
/// A full exact occurrence anywhere wins, leftmost first. Otherwise the longest adapter prefix
/// of at least 3 bases that equals the read's suffix wins. Comparison uppercases the read; any
/// non-ACGT read base (e.g. `N`) is a mismatch.
pub fn back_adapter_cut(seq: &[u8], adapter: &[u8]) -> Option<usize> {
    const MIN_OVERLAP: usize = 3;
    let n = seq.len();
    let m = adapter.len();
    let eq = |s: &[u8], a: &[u8]| s.iter().zip(a).all(|(r, x)| r.to_ascii_uppercase() == *x);

    if n >= m {
        for start in 0..=n - m {
            if eq(&seq[start..start + m], adapter) {
                return Some(start);
            }
        }
    }
    let longest = (m - 1).min(n);
    (MIN_OVERLAP..=longest)
        .rev()
        .find(|&len| eq(&seq[n - len..], &adapter[..len]))
        .map(|len| n - len)
}

/// Whether `primer` matches exactly at the start of `seq` (anchored 5', §3.2). A read shorter
/// than the primer never matches. Test reference for the error-tolerant matcher.
#[cfg(test)]
pub fn prefix_matches(seq: &[u8], primer: &[u8]) -> bool {
    seq.len() >= primer.len()
        && seq.iter().zip(primer).all(|(r, p)| r.to_ascii_uppercase() == *p)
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

    const AD: &[u8] = b"AGATCGGAAGAGCACACGTCTGAACTCCAGTCAC";

    #[test]
    fn back_adapter_full_match_leftmost_wins() {
        let mut read = b"ACGTACGT".to_vec();
        read.extend_from_slice(AD);
        read.extend_from_slice(b"TTT");
        read.extend_from_slice(AD);
        assert_eq!(back_adapter_cut(&read, AD), Some(8));
    }

    #[test]
    fn back_adapter_partial_suffix_needs_three_bases() {
        assert_eq!(back_adapter_cut(b"CCCCCCAGA", AD), Some(6));
        assert_eq!(back_adapter_cut(b"CCCCCCCAG", AD), None);
        assert_eq!(back_adapter_cut(b"CCCCCAGAT", AD), Some(5));
    }

    #[test]
    fn back_adapter_longest_partial_wins() {
        // Suffix "AGATCGGA" is an 8-base prefix of the adapter; "AGA" alone would also match.
        assert_eq!(back_adapter_cut(b"TTTTAGATCGGA", AD), Some(4));
    }

    #[test]
    fn back_adapter_n_is_mismatch_and_case_insensitive() {
        assert_eq!(back_adapter_cut(b"CCCCCCAGN", AD), None);
        assert_eq!(back_adapter_cut(b"ccccccaga", AD), Some(6));
    }

    #[test]
    fn prefix_requires_full_primer() {
        assert!(prefix_matches(b"ACGTTT", b"ACG"));
        assert!(prefix_matches(b"acgttt", b"ACG"));
        assert!(!prefix_matches(b"AC", b"ACG"));
        assert!(!prefix_matches(b"ANGTTT", b"ACG"));
    }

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
}
