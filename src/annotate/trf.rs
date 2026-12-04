//! Pure-Rust tandem-repeat masker matching MAD4HatTeR's `trf` parameters
//! (`trf ref.fasta 2 7 7 80 10 25 3 -h -m`: periods 1–3, match +2, mismatch −7, indel −7,
//! min score 25) via Benson (1999) wrap-around dynamic programming (WDP).
//!
//! Used automatically when running legacy MAD4HatTeR TRF export on custom user-uploaded panels
//! that do not ship a pre-computed `*_trf.mask` FASTA.

use crate::annotate::v1::read_fasta_str;
use std::fmt::Write as _;

const MATCH_SCORE: i32 = 2;
const MISMATCH_SCORE: i32 = -7;
const INDEL_SCORE: i32 = -7;
pub const DEFAULT_MIN_SCORE: i32 = 25;

/// All 30 unique cyclic consensus motifs for periods 1, 2, and 3 over {A, C, G, T}
/// (excluding homopolymer multiples like AA, AAA).
const CYCLIC_PATTERNS: &[&[u8]] = &[
    // p = 1 (4)
    b"A", b"C", b"G", b"T",
    // p = 2 (6)
    b"AC", b"AG", b"AT", b"CG", b"CT", b"GT",
    // p = 3 (20)
    b"AAC", b"AAG", b"AAT", b"ACC", b"ACG", b"ACT", b"AGC", b"AGG", b"AGT", b"ATC", b"ATG", b"ATT",
    b"CCG", b"CCT", b"CGG", b"CGT", b"CTG", b"CTT", b"GGT", b"GTT",
];

#[derive(Clone, Copy)]
struct RepeatHit {
    score: i32,
    period: usize,
    start: usize,
    end: usize,
}

/// Masks tandem repeats of period 1–3 in a single uppercase/lowercase DNA sequence, returning a
/// same-length uppercase sequence with repeat positions replaced by `'N'`.
pub fn mask_tandem_repeats_seq(seq: &str, min_score: i32) -> String {
    let bytes: Vec<u8> = seq.bytes().map(|b| b.to_ascii_uppercase()).collect();
    let n = bytes.len();
    if n == 0 {
        return String::new();
    }

    let mut all_hits: Vec<RepeatHit> = Vec::new();
    let mut h_flat: Vec<i32> = Vec::new();
    let mut bt_flat: Vec<u8> = Vec::new();
    let mut cands: Vec<(i32, usize, usize)> = Vec::new();
    let mut used = vec![false; n];

    for &pat in CYCLIC_PATTERNS {
        let p = pat.len();
        let stride = p;
        let total = (n + 1) * stride;
        h_flat.clear();
        h_flat.resize(total, 0);
        bt_flat.clear();
        bt_flat.resize(total, 0);
        cands.clear();

        for i in 1..=n {
            let ch = bytes[i - 1];
            let prev_off = (i - 1) * stride;
            let row_off = i * stride;
            for j in 0..p {
                let jm = if j == 0 { p - 1 } else { j - 1 };
                let sc_diag =
                    h_flat[prev_off + jm] + if ch == pat[j] { MATCH_SCORE } else { MISMATCH_SCORE };
                let sc_up = h_flat[prev_off + j] + INDEL_SCORE;
                let mut best = 0;
                let mut bt = 0u8;
                if sc_diag > best {
                    best = sc_diag;
                    bt = 1;
                }
                if sc_up > best {
                    best = sc_up;
                    bt = 2;
                }
                h_flat[row_off + j] = best;
                bt_flat[row_off + j] = bt;
            }
            // Wrap-around horizontal pass (at most p iterations for cycle length p).
            for _ in 0..p {
                let mut changed = false;
                for j in 0..p {
                    let jm = if j == 0 { p - 1 } else { j - 1 };
                    let sc_left = h_flat[row_off + jm] + INDEL_SCORE;
                    if sc_left > h_flat[row_off + j] {
                        h_flat[row_off + j] = sc_left;
                        bt_flat[row_off + j] = 3;
                        changed = true;
                    }
                }
                if !changed {
                    break;
                }
            }
            for j in 0..p {
                let sc = h_flat[row_off + j];
                if sc >= min_score {
                    cands.push((sc, i, j));
                }
            }
        }

        if cands.is_empty() {
            continue;
        }
        // Highest score first; earliest end index wins ties (matching TRF's strict `>` update).
        cands.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)).then_with(|| a.2.cmp(&b.2)));
        used.fill(false);

        for &(sc, ei, ej) in &cands {
            if used[ei - 1] {
                continue;
            }
            let mut ci = ei;
            let mut cj = ej;
            let mut si = ei;
            while ci > 0 {
                let bt = bt_flat[ci * stride + cj];
                if bt == 0 {
                    break;
                }
                match bt {
                    1 => {
                        si = ci - 1;
                        ci -= 1;
                        cj = if cj == 0 { p - 1 } else { cj - 1 };
                    }
                    2 => {
                        si = ci - 1;
                        ci -= 1;
                    }
                    _ => {
                        cj = if cj == 0 { p - 1 } else { cj - 1 };
                    }
                }
            }
            if si >= ei || used[si..ei].iter().any(|&u| u) {
                continue;
            }
            used[si..ei].fill(true);
            all_hits.push(RepeatHit { score: sc, period: p, start: si, end: ei });
        }
    }

    // Cross-pattern redundancy elimination: higher score (and shorter period on ties) suppresses
    // overlapping lower-scoring hits with >= 50% overlap of the shorter interval.
    all_hits.sort_unstable_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| a.period.cmp(&b.period))
            .then_with(|| a.start.cmp(&b.start))
            .then_with(|| a.end.cmp(&b.end))
    });

    let mut kept: Vec<RepeatHit> = Vec::new();
    for hit in all_hits {
        let hlen = hit.end - hit.start;
        let redundant = kept.iter().any(|k| {
            let ov = hit.end.min(k.end).saturating_sub(hit.start.max(k.start));
            ov > 0 && ov * 2 >= hlen.min(k.end - k.start)
        });
        if !redundant {
            kept.push(hit);
        }
    }

    let mut masked = bytes;
    for hit in kept {
        for b in &mut masked[hit.start..hit.end] {
            *b = b'N';
        }
    }
    String::from_utf8(masked).expect("ASCII DNA bytes")
}

/// Masks a single reference sequence using MAD4HatTeR's default TRF parameters (`2 7 7 80 10 25 3`).
pub(super) fn mask_tandem_repeats_default(seq: &str) -> String {
    mask_tandem_repeats_seq(seq, DEFAULT_MIN_SCORE)
}

/// Computes a TRF-compatible masked FASTA (`2 7 7 80 10 25 3`) for all sequences in
/// `reference_fasta`, emitting only records that contain at least one masked `'N'` base (matching
/// `twain`'s compact `*_trf.mask` convention).
pub fn compute_trf_mask_fasta(reference_fasta: &str) -> String {
    let records = read_fasta_str(reference_fasta);
    let mut out = String::new();
    for (name, seq) in records {
        let masked = mask_tandem_repeats_seq(&seq, DEFAULT_MIN_SCORE);
        if masked.as_bytes().contains(&b'N') {
            let _ = writeln!(out, ">{name}\n{masked}");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{HashMap, HashSet};
    use std::fs;
    use std::path::Path;

    #[test]
    fn cyclic_patterns_table_is_complete_and_canonical() {
        let mut expected = HashSet::new();
        let alph = [b'A', b'C', b'G', b'T'];
        for &a in &alph {
            expected.insert(vec![a]);
            for &b in &alph {
                if a != b {
                    expected.insert(vec![a, b].min(vec![b, a]));
                }
                for &c in &alph {
                    if a == b && b == c {
                        continue;
                    }
                    let r0 = vec![a, b, c];
                    let r1 = vec![b, c, a];
                    let r2 = vec![c, a, b];
                    expected.insert(r0.min(r1).min(r2));
                }
            }
        }
        assert_eq!(CYCLIC_PATTERNS.len(), 30);
        assert_eq!(expected.len(), 30);
        for &p in CYCLIC_PATTERNS {
            assert!(expected.contains(p), "unexpected pattern {:?}", std::str::from_utf8(p));
        }
    }

    #[test]
    fn matches_real_trf_100_percent_on_active_mad4hatter_panels() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("panel");
        for pool in ["D1.1", "R1.2", "R2.1", "1A", "1B", "1B2", "2", "v1"] {
            let ref_path = root.join(pool).join(format!("{pool}_reference.fasta"));
            let mask_path = root.join(pool).join(format!("{pool}_trf.mask"));
            if !ref_path.exists() || !mask_path.exists() {
                continue;
            }
            let refs = read_fasta_str(&fs::read_to_string(&ref_path).unwrap());
            let truth: HashMap<String, String> = read_fasta_str(&fs::read_to_string(&mask_path).unwrap())
                .into_iter()
                .map(|(k, v)| (k, v.to_ascii_uppercase()))
                .collect();
            for (name, seq) in refs {
                let pred = mask_tandem_repeats_seq(&seq, DEFAULT_MIN_SCORE);
                let exp = truth.get(&name).cloned().unwrap_or_else(|| seq.to_ascii_uppercase());
                assert_eq!(pred, exp, "mismatch on {pool}/{name}");
            }
        }
    }
}
