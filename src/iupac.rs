//! IUPAC nucleotide codes as 4-bit masks (A=1, C=2, G=4, T=8) and primer-vs-read comparison.

pub const A: u8 = 1;
pub const C: u8 = 2;
pub const G: u8 = 4;
pub const T: u8 = 8;
pub const ANY: u8 = 0xF;

/// Valid primer codes after `normalize_primer`.
pub const PRIMER_CODES: &[u8] = b"ACGTRYSWKMBDHVN";

/// Uppercases, maps U→T and I (inosine)→N. Does not validate.
pub fn normalize_primer(raw: &str) -> Vec<u8> {
    // cutadapt uppercases adapters and maps U->T, I->N.
    raw.bytes()
        .map(|b| match b.to_ascii_uppercase() {
            b'U' => b'T',
            b'I' => b'N',
            c => c,
        })
        .collect()
}

/// True if `c` (already normalized) is in PRIMER_CODES.
pub fn is_primer_code(c: u8) -> bool {
    PRIMER_CODES.contains(&c)
}

/// IUPAC mask of a normalized primer code: R=A|G, Y=C|T, S=C|G, W=A|T, K=G|T, M=A|C,
/// B=C|G|T, D=A|G|T, H=A|C|T, V=A|C|G, N=ANY. Returns 0 for anything else.
pub fn primer_mask(c: u8) -> u8 {
    match c {
        b'A' => A,
        b'C' => C,
        b'G' => G,
        b'T' => T,
        b'R' => A | G,
        b'Y' => C | T,
        b'S' => C | G,
        b'W' => A | T,
        b'K' => G | T,
        b'M' => A | C,
        b'B' => C | G | T,
        b'D' => A | G | T,
        b'H' => A | C | T,
        b'V' => A | C | G,
        b'N' => ANY,
        _ => 0,
    }
}

/// One-hot mask of a read base, case-insensitive: A/C/G/T(/U→T). Anything else (N, '.', …) → 0.
pub fn read_mask(b: u8) -> u8 {
    match b.to_ascii_uppercase() {
        b'A' => A,
        b'C' => C,
        b'G' => G,
        b'T' | b'U' => T,
        _ => 0,
    }
}

/// Whether primer code `p` accepts read base `b`. A primer `N` accepts every byte, including a read
/// `N`. Otherwise this is `primer_mask(p) & read_mask(b) != 0`, so a read `N` is a mismatch.
#[inline]
pub fn matches(p: u8, b: u8) -> bool {
    p == b'N' || primer_mask(p) & read_mask(b) != 0
}

/// IUPAC complement: A↔T, C↔G, R↔Y, K↔M, B↔V, D↔H; S, W, N map to themselves. Other bytes are
/// returned unchanged.
pub fn complement(c: u8) -> u8 {
    match c {
        b'A' => b'T',
        b'T' => b'A',
        b'C' => b'G',
        b'G' => b'C',
        b'R' => b'Y',
        b'Y' => b'R',
        b'K' => b'M',
        b'M' => b'K',
        b'B' => b'V',
        b'V' => b'B',
        b'D' => b'H',
        b'H' => b'D',
        other => other,
    }
}

/// Reverse complement of an IUPAC sequence.
pub fn revcomp(seq: &[u8]) -> Vec<u8> {
    seq.iter().rev().map(|&c| complement(c)).collect()
}

/// Mismatches between `primer` and the first `primer.len()` bytes of `read`, stopping as soon as
/// the count exceeds `budget`. Returns None if `read.len() < primer.len()` or the count exceeds
/// `budget`.
pub fn mismatches_within(primer: &[u8], read: &[u8], budget: u32) -> Option<u32> {
    if read.len() < primer.len() {
        return None;
    }
    let mut mm = 0u32;
    for (&p, &b) in primer.iter().zip(read) {
        if !matches(p, b) {
            mm += 1;
            if mm > budget {
                return None;
            }
        }
    }
    Some(mm)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn primer_n_accepts_read_n() {
        assert!(matches(b'N', b'N'));
        assert!(matches(b'N', b'.'));
        assert!(matches(b'N', b'a'));
    }

    #[test]
    fn read_n_mismatches_specific_codes() {
        assert!(!matches(b'A', b'N'));
        assert!(!matches(b'V', b'n'));
    }

    #[test]
    fn read_bases_are_case_insensitive() {
        assert!(matches(b'R', b'g'));
        assert!(matches(b'R', b'A'));
        assert!(!matches(b'R', b'c'));
        assert!(matches(b'T', b'u'));
    }

    #[test]
    fn masks_cover_every_code() {
        for &c in PRIMER_CODES {
            assert_ne!(primer_mask(c), 0, "{}", c as char);
            assert!(is_primer_code(c));
        }
        assert_eq!(primer_mask(b'X'), 0);
        assert!(!is_primer_code(b'X'));
        assert!(!is_primer_code(b'U'));
        assert_eq!(read_mask(b'N'), 0);
        assert_eq!(read_mask(b'.'), 0);
    }

    #[test]
    fn normalize_maps_u_and_inosine() {
        assert_eq!(normalize_primer("acgUi"), b"ACGTN");
    }

    #[test]
    fn revcomp_of_all_codes() {
        assert_eq!(revcomp(b"ACGRYKMBDHVNSW"), b"WSNBDHVKMRYCGT");
    }

    #[test]
    fn complement_is_an_involution_and_preserves_masks() {
        for &c in PRIMER_CODES {
            assert_eq!(complement(complement(c)), c);
            // The complement's mask is the bitwise complement of the bases (A<->T, C<->G).
            let m = primer_mask(c);
            let swapped = ((m & A) << 3) | ((m & T) >> 3) | ((m & C) << 1) | ((m & G) >> 1);
            assert_eq!(primer_mask(complement(c)), swapped, "{}", c as char);
        }
        assert_eq!(complement(b'.'), b'.');
    }

    #[test]
    fn revcomp_is_an_involution() {
        let s = b"ACGTRYSWKMBDHVNAAC";
        assert_eq!(revcomp(&revcomp(s)), s.to_vec());
    }

    #[test]
    fn mismatches_within_bounds() {
        assert_eq!(mismatches_within(b"ACGT", b"ACG", 1), None);
        assert_eq!(mismatches_within(b"ACGT", b"TCGA", 1), None);
        assert_eq!(mismatches_within(b"ACGT", b"TCGA", 2), Some(2));
        assert_eq!(mismatches_within(b"ACGT", b"ACGTTT", 0), Some(0));
        assert_eq!(mismatches_within(b"ANGT", b"ANGT", 0), Some(0));
        assert_eq!(mismatches_within(b"", b"", 0), Some(0));
    }
}
