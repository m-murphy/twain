//! Global pairwise alignment reproducing Biostrings 2.68.1 `pairwiseAlignment` as
//! `align_to_reference.R` calls it: `nucleotideSubstitutionMatrix(match = 2, mismatch = -1,
//! baseOnly = TRUE)`, `gapOpening = -8`, `gapExtension = -5`, `type = "global"`.
//!
//! Section references (§) point to `docs/spec/biostrings-2.68-pairwiseAlignment.md`. In short:
//! - R takes abs() of the gap arguments; a gap of length k costs 8 + 5k, end gaps included.
//! - Gotoh's three matrices, filled over the reversed strings, so the traceback walks the
//!   original strings left to right. Ties prefer a substitution, then a gap in the pattern
//!   (reference), then a gap in the subject; extending a gap must be strictly better than opening
//!   one. In practice indels land at the rightmost equivalent position.

use anyhow::{bail, Result};

const OPEN: f64 = 8.0;
const EXTEND: f64 = 5.0;
const NEG: f64 = f64::NEG_INFINITY;

fn sub(a: u8, b: u8) -> f64 {
    if a == b {
        2.0
    } else {
        -1.0
    }
}

/// Picks the predecessor state with priority S > D > I on ties (0 = S, 1 = D, 2 = I).
fn best3(v: [f64; 3]) -> (u8, f64) {
    if v[0] >= v[1].max(v[2]) {
        (0, v[0])
    } else if v[1] >= v[2] {
        (1, v[1])
    } else {
        (2, v[2])
    }
}

/// Aligns `pattern` (the reference) and `subject` (the ASV with N removed). Returns the aligned
/// pattern, aligned subject (both uppercase, full length, `-` for gaps) and the score.
///
/// Errors where the R step would fail: a non-ACGT character in either sequence (Biostrings: "key
/// not in lookup table") or an empty sequence.
pub fn align(pattern: &[u8], subject: &[u8]) -> Result<(String, String, f64)> {
    let p = pattern.to_ascii_uppercase();
    let s = subject.to_ascii_uppercase();
    if p.is_empty() || s.is_empty() {
        bail!("cannot align an empty sequence");
    }
    if let Some(c) = p.iter().chain(&s).find(|c| !b"ACGT".contains(c)) {
        bail!("cannot align a sequence containing '{}' (only A, C, G, T)", *c as char);
    }
    let (n1, n2) = (p.len(), s.len());
    // Identical inputs: the all-match diagonal (2 per base) is the unique optimum, since any
    // mismatch or gap scores strictly lower.
    if p == s {
        let a = String::from_utf8(p).expect("ascii");
        return Ok((a.clone(), a, 2.0 * n1 as f64));
    }
    let pr = |i: usize| p[n1 - i];
    let sr = |j: usize| s[n2 - j];

    // Scores per row: [S, D, I]; two rolling columns. Trace: one packed byte per cell.
    let mut prev = vec![[NEG; 3]; n1 + 1];
    let mut curr = vec![[NEG; 3]; n1 + 1];
    curr[0] = [0.0, -OPEN, -OPEN];
    for (i, c) in curr.iter_mut().enumerate().skip(1) {
        *c = [NEG, NEG, -OPEN - i as f64 * EXTEND];
    }
    let mut trace = vec![0u8; n1 * n2];
    for j in 1..=n2 {
        std::mem::swap(&mut prev, &mut curr);
        curr[0] = [NEG, prev[0][1] - EXTEND, NEG];
        for i in 1..=n1 {
            let v = sub(pr(i), sr(j));
            let (ts, sv) = best3(prev[i - 1]);
            let l = prev[i];
            let (td, dv) = if l[1] > l[0].max(l[2]) - OPEN {
                (1, l[1] - EXTEND)
            } else if l[0] >= l[2] {
                (0, l[0] - OPEN - EXTEND)
            } else {
                (2, l[2] - OPEN - EXTEND)
            };
            let u = curr[i - 1];
            let (ti, iv) = if u[2] > u[0].max(u[1]) - OPEN {
                (2, u[2] - EXTEND)
            } else if u[0] >= u[1] {
                (0, u[0] - OPEN - EXTEND)
            } else {
                (1, u[1] - OPEN - EXTEND)
            };
            curr[i] = [sv + v, dv, iv];
            trace[(i - 1) + n1 * (j - 1)] = ts | (td << 2) | (ti << 4);
        }
    }
    let (mut state, score) = best3(curr[n1]);

    let (mut a, mut b) = (n1 as isize - 1, n2 as isize - 1);
    let (mut ap, mut sp) = (String::with_capacity(n1 + n2), String::with_capacity(n1 + n2));
    while a >= 0 && b >= 0 {
        let t = trace[a as usize + n1 * b as usize];
        let (pi, si) = (n1 - 1 - a as usize, n2 - 1 - b as usize);
        match state {
            0 => {
                ap.push(p[pi] as char);
                sp.push(s[si] as char);
                state = t & 3;
                a -= 1;
                b -= 1;
            }
            1 => {
                ap.push('-');
                sp.push(s[si] as char);
                state = (t >> 2) & 3;
                b -= 1;
            }
            _ => {
                ap.push(p[pi] as char);
                sp.push('-');
                state = (t >> 4) & 3;
                a -= 1;
            }
        }
    }
    // Whatever remains of the longer side becomes a trailing end gap.
    for &c in &p[(n1 as isize - 1 - a) as usize..] {
        ap.push(c as char);
        sp.push('-');
    }
    for &c in &s[(n2 as isize - 1 - b) as usize..] {
        ap.push('-');
        sp.push(c as char);
    }
    Ok((ap, sp, score))
}

/// Semi-global prefix alignment: aligns all of `subject` against the best-scoring prefix
/// `pattern[..consumed]` (trailing bases of `pattern` are free), using the same Gotoh scoring as
/// [`align`]. Returns `(aligned_ref_prefix, aligned_subject, score, consumed)`.
pub fn align_prefix(pattern: &[u8], subject: &[u8]) -> Result<(String, String, f64, usize)> {
    let p = pattern.to_ascii_uppercase();
    let s = subject.to_ascii_uppercase();
    if p.is_empty() || s.is_empty() {
        bail!("cannot align an empty sequence");
    }
    if let Some(c) = p.iter().chain(&s).find(|c| !b"ACGT".contains(c)) {
        bail!("cannot align a sequence containing '{}' (only A, C, G, T)", *c as char);
    }
    let (n1, n2) = (p.len(), s.len());
    // Unlike `align`, filled forward over the unreversed strings.
    let mut prev = vec![[NEG; 3]; n1 + 1];
    let mut curr = vec![[NEG; 3]; n1 + 1];
    curr[0] = [0.0, -OPEN, -OPEN];
    for (i, c) in curr.iter_mut().enumerate().skip(1) {
        *c = [NEG, NEG, -OPEN - i as f64 * EXTEND];
    }
    let mut trace = vec![0u8; n1 * n2];
    for j in 1..=n2 {
        std::mem::swap(&mut prev, &mut curr);
        curr[0] = [NEG, -OPEN - j as f64 * EXTEND, NEG];
        for i in 1..=n1 {
            let v = sub(p[i - 1], s[j - 1]);
            let (ts, sv) = best3(prev[i - 1]);
            let l = prev[i];
            let (td, dv) = if l[1] > l[0].max(l[2]) - OPEN {
                (1, l[1] - EXTEND)
            } else if l[0] >= l[2] {
                (0, l[0] - OPEN - EXTEND)
            } else {
                (2, l[2] - OPEN - EXTEND)
            };
            let u = curr[i - 1];
            let (ti, iv) = if u[2] > u[0].max(u[1]) - OPEN {
                (2, u[2] - EXTEND)
            } else if u[0] >= u[1] {
                (0, u[0] - OPEN - EXTEND)
            } else {
                (1, u[1] - OPEN - EXTEND)
            };
            curr[i] = [sv + v, dv, iv];
            trace[(i - 1) + n1 * (j - 1)] = ts | (td << 2) | (ti << 4);
        }
    }

    // Best ending pattern index i ∈ 0..=n1 (free trailing pattern bases).
    let mut best_i = 0usize;
    let (mut state, mut best_score) = best3(curr[0]);
    for i in 1..=n1 {
        let (st, sc) = best3(curr[i]);
        if sc > best_score || (sc == best_score && i.abs_diff(n2) < best_i.abs_diff(n2)) {
            best_i = i;
            state = st;
            best_score = sc;
        }
    }

    let mut i = best_i;
    let mut j = n2;
    let mut ap: Vec<u8> = Vec::with_capacity(best_i + n2);
    let mut sp: Vec<u8> = Vec::with_capacity(best_i + n2);
    while i > 0 && j > 0 {
        let t = trace[(i - 1) + n1 * (j - 1)];
        match state {
            0 => {
                ap.push(p[i - 1]);
                sp.push(s[j - 1]);
                state = t & 3;
                i -= 1;
                j -= 1;
            }
            1 => {
                ap.push(b'-');
                sp.push(s[j - 1]);
                state = (t >> 2) & 3;
                j -= 1;
            }
            _ => {
                ap.push(p[i - 1]);
                sp.push(b'-');
                state = (t >> 4) & 3;
                i -= 1;
            }
        }
    }
    while i > 0 {
        ap.push(p[i - 1]);
        sp.push(b'-');
        i -= 1;
    }
    while j > 0 {
        ap.push(b'-');
        sp.push(s[j - 1]);
        j -= 1;
    }
    ap.reverse();
    sp.reverse();
    Ok((
        String::from_utf8(ap).expect("ascii"),
        String::from_utf8(sp).expect("ascii"),
        best_score,
        best_i,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn aln(p: &str, s: &str) -> (String, String, f64) {
        align(p.as_bytes(), s.as_bytes()).unwrap()
    }

    #[test]
    fn indels_go_to_the_rightmost_equivalent_position() {
        assert_eq!(aln("AAAAC", "AAAC").0, "AAAAC");
        assert_eq!(aln("AAAAC", "AAAC").1, "AAA-C");
        assert_eq!(aln("ACACACGT", "ACACGT").1, "ACAC--GT");
    }

    #[test]
    fn gap_costs_open_plus_extend_per_base() {
        // One base deleted from 5 matching bases: 4 matches (8) - (8 + 5) = -5.
        assert_eq!(aln("AAAAC", "AAAC").2, -5.0);
        assert_eq!(aln("ACGT", "ACGT").2, 8.0);
    }

    /// Checks every `step`-th of 5,300 pairs aligned by Biostrings 2.68.1 itself (about half with
    /// several equally good alignments): pattern, subject, aligned pattern, aligned subject, score.
    /// Returns the number of pairs checked.
    fn check_biostrings_cases(step: usize) -> usize {
        use flate2::read::GzDecoder;
        use std::io::Read;
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/data/biostrings/r_pairwise_alignments.tsv.gz");
        let mut text = String::new();
        GzDecoder::new(std::fs::File::open(path).unwrap()).read_to_string(&mut text).unwrap();
        assert_eq!(text.lines().count(), 5300);
        let mut n = 0;
        for line in text.lines().step_by(step) {
            let f: Vec<&str> = line.split('\t').collect();
            let (ap, sp, score) = aln(f[0], f[1]);
            assert_eq!((ap.as_str(), sp.as_str()), (f[2], f[3]), "{} vs {}", f[0], f[1]);
            assert_eq!(score, f[4].parse::<f64>().unwrap(), "{} vs {}", f[0], f[1]);
            n += 1;
        }
        n
    }

    #[test]
    fn matches_biostrings_on_recorded_cases() {
        assert_eq!(check_biostrings_cases(4), 1325);
    }

    #[test]
    #[ignore = "full 5,300-case corpus; run with --ignored"]
    fn matches_biostrings_on_all_recorded_cases() {
        assert_eq!(check_biostrings_cases(1), 5300);
    }

    #[test]
    fn rejects_what_the_r_step_cannot_align() {
        assert!(align(b"ACNT", b"ACGT").is_err());
        assert!(align(b"ACGT", b"").is_err());
        assert_eq!(aln("acgt", "ACGT").0, "ACGT");
    }

    #[test]
    fn align_prefix_handles_exact_and_indel_prefixes() {
        let r = b"ACGTACGTACGTGGGGTTTTCCCC";
        let (ap, sp, sc, k) = align_prefix(r, b"ACGTACGTACGT").unwrap();
        assert_eq!((ap.as_str(), sp.as_str(), sc, k), ("ACGTACGTACGT", "ACGTACGTACGT", 24.0, 12));
        // Prefix with an internal SNP
        let (ap, sp, sc, k) = align_prefix(r, b"ACGTAGGTACGT").unwrap();
        assert_eq!((ap.as_str(), sp.as_str(), sc, k), ("ACGTACGTACGT", "ACGTAGGTACGT", 21.0, 12));
        // Prefix with a 1-bp deletion
        let (ap, sp, _sc, k) = align_prefix(r, b"ACGTAGTACGT").unwrap();
        assert_eq!(k, 12);
        assert_eq!(ap.replace('-', ""), "ACGTACGTACGT");
        assert_eq!(sp.replace('-', ""), "ACGTAGTACGT");
    }
}
