//! Joint primer-pair matcher (§C2 step 2): assigns a read pair to a target by matching the forward
//! primer at R1's 5′ end and the reverse primer at R2's 5′ end together, with mismatches (no
//! indels) up to `--primer-errors` per primer.
//!
//! Primers are encoded once as 4-bit IUPAC nibbles packed 16 per `u64`; each read's first
//! `max_primer_len` bases are encoded once per mate as one-hot nibbles. A primer is then compared
//! with a few AND/shift/popcount operations per 16 bases, with an early exit once the running
//! mismatch count exceeds the primer's budget.

use crate::iupac;
use crate::panel::Panel;
use anyhow::{bail, Result};
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PrimerErrors {
    /// Maximum mismatches per primer.
    Count(u32),
    /// Maximum mismatches per primer as a fraction of its non-N length (cutadapt -e < 1).
    Rate(f64),
}

impl Default for PrimerErrors {
    fn default() -> Self {
        PrimerErrors::Count(1)
    }
}

impl PrimerErrors {
    /// `v == 0` → Count(0); `0 < v < 1` → Rate(v); `v >= 1` and integral → Count(v as u32).
    /// Anything else is an error.
    pub fn from_f64(v: f64) -> Result<Self> {
        if v == 0.0 {
            Ok(PrimerErrors::Count(0))
        } else if v > 0.0 && v < 1.0 {
            Ok(PrimerErrors::Rate(v))
        } else if v.is_finite() && v >= 1.0 && v.fract() == 0.0 && v <= u32::MAX as f64 {
            Ok(PrimerErrors::Count(v as u32))
        } else {
            bail!("--primer-errors must be 0, an integer ≥ 1 (mismatches), or a rate between 0 and 1")
        }
    }

    /// Inverse of `from_f64`, for provenance.
    pub fn as_f64(&self) -> f64 {
        match *self {
            PrimerErrors::Count(k) => k as f64,
            PrimerErrors::Rate(r) => r,
        }
    }

    /// Count(k) → k. Rate(r) → floor(r * (len - #N)), where #N counts primer `N` only.
    pub fn budget(&self, primer: &[u8]) -> u32 {
        match *self {
            PrimerErrors::Count(k) => k,
            PrimerErrors::Rate(r) => (r * informative_len(primer) as f64).floor() as u32,
        }
    }
}

/// Primer length excluding `N`s (cutadapt's convention for error budgets).
fn informative_len(primer: &[u8]) -> usize {
    primer.iter().filter(|&&c| c != b'N').count()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PrimerHit {
    /// Unique primer id (`Panel::fwd_primers` / `rev_primers` index).
    pub primer: u32,
    /// Primer length = bases to strip from the read's 5′ end.
    pub len: u32,
    pub mismatches: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PairMatch {
    Matched { target: u32, row: u32, fwd: PrimerHit, rev: PrimerHit },
    NoFwd,
    NoRev,
    Mismatched,
    Ambiguous,
}

/// Reusable per-thread buffers so `match_pair` never allocates once warmed up.
#[derive(Default)]
pub struct MatchScratch {
    fwd_hits: Vec<PrimerHit>,
    rev_hits: Vec<PrimerHit>,
    read_words: Vec<u64>,
}

impl MatchScratch {
    /// Forward-primer hits from the most recent `PairMatcher::match_pair` call.
    pub fn fwd_hits(&self) -> &[PrimerHit] {
        &self.fwd_hits
    }

    /// Reverse-primer hits from the most recent `PairMatcher::match_pair` call (empty when
    /// `fwd_hits` was empty).
    pub fn rev_hits(&self) -> &[PrimerHit] {
        &self.rev_hits
    }
}

/// Bit 0 of every nibble.
const NIBBLE_LSB: u64 = 0x1111_1111_1111_1111;
const BASES_PER_WORD: usize = 16;

#[derive(Clone, Copy, Debug)]
struct EncodedPrimer {
    /// First word in `Side::words`.
    offset: u32,
    n_words: u32,
    len: u32,
    budget: u32,
}

/// All unique primers of one mate, packed.
#[derive(Debug)]
struct Side {
    primers: Vec<EncodedPrimer>,
    /// IUPAC nibbles, base i of a primer at bits 4*(i % 16) of word i / 16. Nibbles past the
    /// primer's end are 0.
    words: Vec<u64>,
    /// 0x1 at every primer-`N` nibble, so a primer `N` also accepts a read `N` (mask 0).
    n_masks: Vec<u64>,
    /// Number of primer bases in each word.
    valid: Vec<u32>,
    max_len: usize,
}

impl Side {
    fn new(primers: &[Vec<u8>], errors: PrimerErrors, mate: &str) -> Result<Self> {
        let mut side = Side { primers: Vec::new(), words: Vec::new(), n_masks: Vec::new(), valid: Vec::new(), max_len: 0 };
        for (id, p) in primers.iter().enumerate() {
            let budget = errors.budget(p);
            let informative = informative_len(p);
            if budget as usize * 4 > informative {
                bail!(
                    "{mate} primer {} (id {id}) allows {budget} mismatches over {informative} non-N bases, \
                     which would match unrelated sequence; lower --primer-errors",
                    String::from_utf8_lossy(p)
                );
            }
            let offset = side.words.len() as u32;
            for chunk in p.chunks(BASES_PER_WORD) {
                let (mut w, mut n) = (0u64, 0u64);
                for (i, &c) in chunk.iter().enumerate() {
                    w |= (iupac::primer_mask(c) as u64) << (4 * i);
                    if c == b'N' {
                        n |= 1u64 << (4 * i);
                    }
                }
                side.words.push(w);
                side.n_masks.push(n);
                side.valid.push(chunk.len() as u32);
            }
            side.primers.push(EncodedPrimer {
                offset,
                n_words: side.words.len() as u32 - offset,
                len: p.len() as u32,
                budget,
            });
            side.max_len = side.max_len.max(p.len());
        }
        Ok(side)
    }

    /// Every primer within budget at `read`'s 5′ end, in primer-id order. `enc` is scratch.
    fn hits(&self, read: &[u8], lut: &[u8; 256], enc: &mut Vec<u64>, out: &mut Vec<PrimerHit>) {
        out.clear();
        encode_read(read, self.max_len, lut, enc);
        for (id, p) in self.primers.iter().enumerate() {
            if read.len() < p.len as usize {
                continue;
            }
            let (o, n) = (p.offset as usize, p.n_words as usize);
            let words = &self.words[o..o + n];
            let n_masks = &self.n_masks[o..o + n];
            let valid = &self.valid[o..o + n];
            let read_words = &enc[..n];
            let mut mm = 0u32;
            let mut within = true;
            for i in 0..n {
                let x = words[i] & read_words[i];
                let matched = ((x | x >> 1 | x >> 2 | x >> 3) & NIBBLE_LSB) | n_masks[i];
                mm += valid[i] - matched.count_ones();
                if mm > p.budget {
                    within = false;
                    break;
                }
            }
            if within {
                out.push(PrimerHit { primer: id as u32, len: p.len, mismatches: mm });
            }
        }
    }
}

/// One-hot nibbles of the first `min(read.len(), max_len)` bases.
fn encode_read(read: &[u8], max_len: usize, lut: &[u8; 256], enc: &mut Vec<u64>) {
    let n = read.len().min(max_len);
    enc.clear();
    for chunk in read[..n].chunks(BASES_PER_WORD) {
        let mut w = 0u64;
        for (i, &b) in chunk.iter().enumerate() {
            w |= (lut[b as usize] as u64) << (4 * i);
        }
        enc.push(w);
    }
}

pub struct PairMatcher {
    fwd: Side,
    rev: Side,
    /// (fwd id, rev id) → row.
    pairs: HashMap<(u32, u32), u32>,
    row_target: Vec<u32>,
    read_lut: [u8; 256],
}

impl PairMatcher {
    /// Errors if any primer's budget is too permissive: budget * 4 > (len - #N).
    pub fn new(panel: &Panel, errors: PrimerErrors) -> Result<Self> {
        let fwd = Side::new(&panel.fwd_primers, errors, "forward")?;
        let rev = Side::new(&panel.rev_primers, errors, "reverse")?;
        let mut pairs = HashMap::with_capacity(panel.rows.len());
        for (i, row) in panel.rows.iter().enumerate() {
            pairs.entry((row.fwd, row.rev)).or_insert(i as u32);
        }
        let row_target = panel.rows.iter().map(|r| r.target).collect();
        let mut read_lut = [0u8; 256];
        for (b, m) in read_lut.iter_mut().enumerate() {
            *m = iupac::read_mask(b as u8);
        }
        Ok(PairMatcher { fwd, rev, pairs, row_target, read_lut })
    }

    pub fn match_pair(&self, r1: &[u8], r2: &[u8], scratch: &mut MatchScratch) -> PairMatch {
        let MatchScratch { fwd_hits, rev_hits, read_words } = scratch;
        self.fwd.hits(r1, &self.read_lut, read_words, fwd_hits);
        if fwd_hits.is_empty() {
            rev_hits.clear();
            return PairMatch::NoFwd;
        }
        self.rev.hits(r2, &self.read_lut, read_words, rev_hits);
        if rev_hits.is_empty() {
            return PairMatch::NoRev;
        }

        struct Best {
            mm: u32,
            len: u32,
            target: u32,
            row: u32,
            fwd: PrimerHit,
            rev: PrimerHit,
            ambiguous: bool,
        }
        let mut best: Option<Best> = None;
        for f in fwd_hits.iter() {
            for r in rev_hits.iter() {
                let Some(&row) = self.pairs.get(&(f.primer, r.primer)) else { continue };
                let (mm, len) = (f.mismatches + r.mismatches, f.len + r.len);
                let target = self.row_target[row as usize];
                let cand = Best { mm, len, target, row, fwd: *f, rev: *r, ambiguous: false };
                match &mut best {
                    None => best = Some(cand),
                    Some(b) if mm < b.mm || (mm == b.mm && len > b.len) => *b = cand,
                    Some(b) if mm == b.mm && len == b.len => {
                        if target != b.target {
                            b.ambiguous = true;
                        }
                        if row < b.row {
                            let ambiguous = b.ambiguous;
                            *b = Best { ambiguous, ..cand };
                        }
                    }
                    Some(_) => {}
                }
            }
        }
        match best {
            None => PairMatch::Mismatched,
            Some(b) if b.ambiguous => PairMatch::Ambiguous,
            Some(b) => PairMatch::Matched { target: b.target, row: b.row, fwd: b.fwd, rev: b.rev },
        }
    }

    /// Every forward primer within budget at R1's 5′ end, in primer-id order. Public for tests;
    /// allocates its own read buffer.
    pub fn fwd_hits(&self, r1: &[u8], out: &mut Vec<PrimerHit>) {
        self.fwd.hits(r1, &self.read_lut, &mut Vec::new(), out);
    }

    pub fn rev_hits(&self, r2: &[u8], out: &mut Vec<PrimerHit>) {
        self.rev.hits(r2, &self.read_lut, &mut Vec::new(), out);
    }

    pub fn fwd_budget(&self, id: u32) -> u32 {
        self.fwd.primers[id as usize].budget
    }

    pub fn rev_budget(&self, id: u32) -> u32 {
        self.rev.primers[id as usize].budget
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::fmt::Write as _;

    struct Rng(u64);
    impl Rng {
        fn next(&mut self, n: u64) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0 % n
        }
        fn chance(&mut self, p: f64) -> bool {
            (self.next(1_000_000) as f64) < p * 1_000_000.0
        }
        fn base(&mut self) -> u8 {
            b"ACGT"[self.next(4) as usize]
        }
        fn seq(&mut self, len: usize) -> Vec<u8> {
            (0..len).map(|_| self.base()).collect()
        }
    }

    fn panel(rows: &[(&str, &str, &str)]) -> Panel {
        let mut tsv = String::from("target_name\tfwd_primer\trev_primer\n");
        for (t, f, r) in rows {
            writeln!(tsv, "{t}\t{f}\t{r}").unwrap();
        }
        Panel::from_tsv_str(&tsv, "test").unwrap()
    }

    fn with_tail(primer: &str, tail: &str) -> Vec<u8> {
        format!("{primer}{tail}").into_bytes()
    }

    fn sub(s: &str, i: usize, c: u8) -> String {
        let mut b = s.as_bytes().to_vec();
        b[i] = c;
        String::from_utf8(b).unwrap()
    }

    const TAIL: &str = "GATTACAGATTACAGATTACAGATTACA";
    const F1: &str = "ACGTTGCAAGCTTAGCCGTA";
    const F2: &str = "TTGACCAGTCGATCGGATCA";
    const R1: &str = "GGCATCAATCGGTACGTTAC";
    const R2: &str = "CAGTGACTTGCAACGTAGCT";

    fn matched_target(m: PairMatch) -> u32 {
        match m {
            PairMatch::Matched { target, .. } => target,
            other => panic!("expected Matched, got {other:?}"),
        }
    }

    #[test]
    fn primer_errors_parsing() {
        assert_eq!(PrimerErrors::from_f64(0.0).unwrap(), PrimerErrors::Count(0));
        assert_eq!(PrimerErrors::from_f64(0.1).unwrap(), PrimerErrors::Rate(0.1));
        assert_eq!(PrimerErrors::from_f64(1.0).unwrap(), PrimerErrors::Count(1));
        assert_eq!(PrimerErrors::from_f64(2.0).unwrap(), PrimerErrors::Count(2));
        for bad in [1.5, -1.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let e = PrimerErrors::from_f64(bad).unwrap_err().to_string();
            assert!(e.contains("--primer-errors must be 0"), "{bad}: {e}");
        }
        for v in [0.0, 0.1, 1.0, 3.0] {
            assert_eq!(PrimerErrors::from_f64(v).unwrap().as_f64(), v);
        }
        assert_eq!(PrimerErrors::default(), PrimerErrors::Count(1));
        assert_eq!(PrimerErrors::Rate(0.1).budget(F1.as_bytes()), 2);
        assert_eq!(PrimerErrors::Rate(0.1).budget(b"ACGTNNNNNNNNNNNNNNNN"), 0);
        assert_eq!(PrimerErrors::Count(3).budget(b"ACGT"), 3);
    }

    #[test]
    fn exact_and_one_mismatch() {
        let p = panel(&[("A", F1, R1)]);
        let r1 = with_tail(&sub(F1, 7, b'T'), TAIL);
        let r2 = with_tail(R1, TAIL);
        let mut s = MatchScratch::default();

        let exact = PairMatcher::new(&p, PrimerErrors::Count(0)).unwrap();
        assert_eq!(exact.match_pair(&r1, &r2, &mut s), PairMatch::NoFwd);

        let m = PairMatcher::new(&p, PrimerErrors::default()).unwrap();
        match m.match_pair(&r1, &r2, &mut s) {
            PairMatch::Matched { target: 0, row: 0, fwd, rev } => {
                assert_eq!(fwd, PrimerHit { primer: 0, len: 20, mismatches: 1 });
                assert_eq!(rev, PrimerHit { primer: 0, len: 20, mismatches: 0 });
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn shared_forward_primer() {
        let p = panel(&[("A", F1, R1), ("B", F1, R2)]);
        let m = PairMatcher::new(&p, PrimerErrors::default()).unwrap();
        let mut s = MatchScratch::default();
        assert_eq!(matched_target(m.match_pair(&with_tail(F1, TAIL), &with_tail(R1, TAIL), &mut s)), 0);
        assert_eq!(matched_target(m.match_pair(&with_tail(F1, TAIL), &with_tail(R2, TAIL), &mut s)), 1);
    }

    #[test]
    fn shared_reverse_primer() {
        let p = panel(&[("A", F1, R1), ("B", F2, R1)]);
        let m = PairMatcher::new(&p, PrimerErrors::default()).unwrap();
        let mut s = MatchScratch::default();
        assert_eq!(matched_target(m.match_pair(&with_tail(F1, TAIL), &with_tail(R1, TAIL), &mut s)), 0);
        assert_eq!(matched_target(m.match_pair(&with_tail(F2, TAIL), &with_tail(R1, TAIL), &mut s)), 1);
    }

    #[test]
    fn chimera_is_mismatched() {
        let p = panel(&[("A", F1, R1), ("B", F2, R2)]);
        let m = PairMatcher::new(&p, PrimerErrors::default()).unwrap();
        let mut s = MatchScratch::default();
        assert_eq!(m.match_pair(&with_tail(F1, TAIL), &with_tail(R2, TAIL), &mut s), PairMatch::Mismatched);
    }

    #[test]
    fn no_rev() {
        let p = panel(&[("A", F1, R1), ("B", F2, R2)]);
        let m = PairMatcher::new(&p, PrimerErrors::default()).unwrap();
        let mut s = MatchScratch::default();
        let mut rng = Rng(0x5eed);
        let random = rng.seq(48);
        assert_eq!(m.match_pair(&with_tail(F1, TAIL), &random, &mut s), PairMatch::NoRev);
        assert_eq!(m.match_pair(&rng.seq(48), &random, &mut s), PairMatch::NoFwd);
    }

    #[test]
    fn ambiguous_tie() {
        let f2 = sub(F1, 5, b'A'); // F1[5] == 'G'
        let r2 = sub(R1, 8, b'A'); // R1[8] == 'T'
        let p = panel(&[("A", F1, R1), ("B", &f2, &r2)]);
        let m = PairMatcher::new(&p, PrimerErrors::default()).unwrap();
        let mut s = MatchScratch::default();
        let read1 = with_tail(&sub(F1, 5, b'C'), TAIL);
        let read2 = with_tail(&sub(R1, 8, b'C'), TAIL);
        assert_eq!(m.match_pair(&read1, &read2, &mut s), PairMatch::Ambiguous);
        assert_eq!(matched_target(m.match_pair(&with_tail(F1, TAIL), &read2, &mut s)), 0);
    }

    #[test]
    fn longest_total_length_breaks_ties() {
        let f_short = &F1[..14];
        let p = panel(&[("A", f_short, R1), ("B", F1, R1)]);
        let m = PairMatcher::new(&p, PrimerErrors::default()).unwrap();
        let mut s = MatchScratch::default();
        let read2 = with_tail(R1, TAIL);
        assert_eq!(matched_target(m.match_pair(&with_tail(F1, TAIL), &read2, &mut s)), 1);
        // Break F1 at positions 14 and 15 (right after f_short): F1[14..16] == "CG".
        let broken = format!("{f_short}GA{}", &F1[16..]);
        assert_eq!(matched_target(m.match_pair(&with_tail(&broken, TAIL), &read2, &mut s)), 0);
    }

    #[test]
    fn variant_rows_same_target_not_ambiguous() {
        let f1v = sub(F1, 19, b'C'); // F1 ends in 'A'
        let p = panel(&[("A", F1, R1), ("A", &f1v, R1)]);
        assert_eq!(p.rows.len(), 2);
        let m = PairMatcher::new(&p, PrimerErrors::default()).unwrap();
        let mut s = MatchScratch::default();
        let read1 = with_tail(&sub(F1, 19, b'G'), TAIL);
        match m.match_pair(&read1, &with_tail(R1, TAIL), &mut s) {
            PairMatch::Matched { target: 0, row: 0, fwd, .. } => assert_eq!(fwd.mismatches, 1),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn iupac_primers() {
        let fwd = "ACRTGNCAAGCTTAGC";
        let p = panel(&[("A", fwd, R1)]);
        let m = PairMatcher::new(&p, PrimerErrors::Count(1)).unwrap();
        let mut hits = Vec::new();
        m.fwd_hits(b"ACGTGNCAAGCTTAGCTT", &mut hits);
        assert_eq!(hits, vec![PrimerHit { primer: 0, len: 16, mismatches: 0 }]);
        m.fwd_hits(b"acatgtcaagcttagc", &mut hits);
        assert_eq!(hits[0].mismatches, 0);
        // A read N under primer A is a mismatch; R does not accept C.
        m.fwd_hits(b"NCGTGACAAGCTTAGC", &mut hits);
        assert_eq!(hits[0].mismatches, 1);
        m.fwd_hits(b"NCCTGACAAGCTTAGC", &mut hits);
        assert!(hits.is_empty());
    }

    #[test]
    fn short_reads() {
        let p = panel(&[("A", F1, R1)]);
        let m = PairMatcher::new(&p, PrimerErrors::default()).unwrap();
        let mut s = MatchScratch::default();
        assert_eq!(m.match_pair(&F1.as_bytes()[..19], &with_tail(R1, TAIL), &mut s), PairMatch::NoFwd);
        assert_eq!(m.match_pair(b"", b"", &mut s), PairMatch::NoFwd);
        // Exactly primer-length reads match.
        assert_eq!(matched_target(m.match_pair(F1.as_bytes(), R1.as_bytes(), &mut s)), 0);
    }

    #[test]
    fn too_permissive_budget_errors() {
        let p = panel(&[("A", "ACGTACGT", R1)]);
        let e = PairMatcher::new(&p, PrimerErrors::Count(3)).err().unwrap().to_string();
        assert!(e.contains("ACGTACGT") && e.contains("--primer-errors"), "{e}");
        assert!(PairMatcher::new(&p, PrimerErrors::Count(2)).is_ok());
        assert_eq!(PairMatcher::new(&p, PrimerErrors::Count(2)).unwrap().fwd_budget(0), 2);
        assert_eq!(PairMatcher::new(&p, PrimerErrors::Rate(0.1)).unwrap().rev_budget(0), 2);
    }

    #[test]
    fn scratch_is_reused() {
        let p = panel(&[("A", F1, R1), ("B", F1, R2), ("C", F2, R1)]);
        let m = PairMatcher::new(&p, PrimerErrors::default()).unwrap();
        let mut s = MatchScratch::default();
        let (r1, r2) = (with_tail(F1, TAIL), with_tail(R1, TAIL));
        m.match_pair(&r1, &r2, &mut s);
        let ptrs = (s.fwd_hits.as_ptr(), s.rev_hits.as_ptr(), s.read_words.as_ptr());
        let caps = (s.fwd_hits.capacity(), s.rev_hits.capacity(), s.read_words.capacity());
        for _ in 0..100 {
            m.match_pair(&r1, &r2, &mut s);
            m.match_pair(&r2, &r1, &mut s);
        }
        assert_eq!((s.fwd_hits.as_ptr(), s.rev_hits.as_ptr(), s.read_words.as_ptr()), ptrs);
        assert_eq!((s.fwd_hits.capacity(), s.rev_hits.capacity(), s.read_words.capacity()), caps);
    }

    /// Direct transcription of the normative classification algorithm.
    fn naive(panel: &Panel, errors: PrimerErrors, r1: &[u8], r2: &[u8]) -> PairMatch {
        let hits = |primers: &[Vec<u8>], read: &[u8]| -> Vec<PrimerHit> {
            primers
                .iter()
                .enumerate()
                .filter_map(|(i, p)| {
                    iupac::mismatches_within(p, read, errors.budget(p))
                        .map(|mm| PrimerHit { primer: i as u32, len: p.len() as u32, mismatches: mm })
                })
                .collect()
        };
        let f = hits(&panel.fwd_primers, r1);
        if f.is_empty() {
            return PairMatch::NoFwd;
        }
        let r = hits(&panel.rev_primers, r2);
        if r.is_empty() {
            return PairMatch::NoRev;
        }
        let cands: Vec<(u32, u32, u32, u32, PrimerHit, PrimerHit)> = panel
            .rows
            .iter()
            .enumerate()
            .filter_map(|(i, row)| {
                let fh = f.iter().find(|h| h.primer == row.fwd)?;
                let rh = r.iter().find(|h| h.primer == row.rev)?;
                Some((fh.mismatches + rh.mismatches, fh.len + rh.len, row.target, i as u32, *fh, *rh))
            })
            .collect();
        if cands.is_empty() {
            return PairMatch::Mismatched;
        }
        let best_mm = cands.iter().map(|c| c.0).min().unwrap();
        let best_len = cands.iter().filter(|c| c.0 == best_mm).map(|c| c.1).max().unwrap();
        let best: Vec<_> = cands.iter().filter(|c| c.0 == best_mm && c.1 == best_len).collect();
        let targets: HashSet<u32> = best.iter().map(|c| c.2).collect();
        if targets.len() >= 2 {
            return PairMatch::Ambiguous;
        }
        let c = best.iter().min_by_key(|c| c.3).unwrap();
        PairMatch::Matched { target: c.2, row: c.3, fwd: c.4, rev: c.5 }
    }

    const IUPAC_ONLY: &[u8] = b"RYSWKMBDHVN";

    fn random_primer(rng: &mut Rng, pool: &[Vec<u8>]) -> Vec<u8> {
        loop {
            let p = match rng.next(20) {
                // Point mutant of an existing primer: provokes ties.
                0..=2 if !pool.is_empty() => {
                    let mut p = pool[rng.next(pool.len() as u64) as usize].clone();
                    let i = rng.next(p.len() as u64) as usize;
                    p[i] = rng.base();
                    p
                }
                // Prefix or extension of an existing primer.
                3 if !pool.is_empty() => {
                    let mut p = pool[rng.next(pool.len() as u64) as usize].clone();
                    if p.len() > 10 && rng.chance(0.5) {
                        p.truncate(8 + rng.next(p.len() as u64 - 8) as usize);
                    } else {
                        let extra = 1 + rng.next(6) as usize;
                        p.extend(rng.seq(extra));
                    }
                    p
                }
                _ => {
                    let len = 8 + rng.next(28) as usize;
                    let iupac = rng.chance(0.1);
                    (0..len)
                        .map(|_| {
                            if iupac && rng.chance(0.2) {
                                IUPAC_ONLY[rng.next(IUPAC_ONLY.len() as u64) as usize]
                            } else {
                                rng.base()
                            }
                        })
                        .collect()
                }
            };
            if (8..=35).contains(&p.len()) && !p.iter().all(|&c| c == b'N') && !pool.contains(&p) {
                return p;
            }
        }
    }

    /// A random primer, or (probability 0.2) one already in `pool`.
    fn pick_primer(rng: &mut Rng, pool: &mut Vec<Vec<u8>>) -> Vec<u8> {
        if !pool.is_empty() && rng.chance(0.2) {
            return pool[rng.next(pool.len() as u64) as usize].clone();
        }
        let p = random_primer(rng, pool);
        pool.push(p.clone());
        p
    }

    fn random_panel(rng: &mut Rng) -> Panel {
        let n_targets = 2 + rng.next(29) as usize;
        let (mut fpool, mut rpool) = (Vec::new(), Vec::new());
        let mut seen = HashSet::new();
        let mut tsv = String::from("target_name\tfwd_primer\trev_primer\n");
        let mut t = 0;
        while t < n_targets {
            let f = pick_primer(rng, &mut fpool);
            let r = pick_primer(rng, &mut rpool);
            if !seen.insert((f.clone(), r.clone())) {
                continue;
            }
            writeln!(tsv, "T{t}\t{}\t{}", String::from_utf8_lossy(&f), String::from_utf8_lossy(&r)).unwrap();
            // Primer-variant rows on the same target.
            if rng.chance(0.1) {
                let f2 = if rng.chance(0.5) { f.clone() } else { pick_primer(rng, &mut fpool) };
                let r2 = if rng.chance(0.5) { r.clone() } else { pick_primer(rng, &mut rpool) };
                if seen.insert((f2.clone(), r2.clone())) {
                    writeln!(tsv, "T{t}\t{}\t{}", String::from_utf8_lossy(&f2), String::from_utf8_lossy(&r2))
                        .unwrap();
                }
            }
            t += 1;
        }
        Panel::from_tsv_str(&tsv, "random").unwrap()
    }

    /// A read realizing `primer` (IUPAC codes resolved to a compatible base), with 0–3 random
    /// substitutions and a random tail; sometimes with N, truncated, lowercase, or fully random.
    fn random_read(rng: &mut Rng, primer: &[u8]) -> Vec<u8> {
        if rng.chance(0.1) {
            let len = rng.next(60) as usize;
            return rng.seq(len);
        }
        let mut read: Vec<u8> = primer
            .iter()
            .map(|&c| loop {
                let b = rng.base();
                if iupac::matches(c, b) {
                    break b;
                }
            })
            .collect();
        for _ in 0..rng.next(4) {
            let i = rng.next(read.len() as u64) as usize;
            read[i] = rng.base();
        }
        let tail = rng.next(40) as usize;
        read.extend(rng.seq(tail));
        if rng.chance(0.05) {
            for _ in 0..1 + rng.next(3) {
                let i = rng.next(read.len() as u64) as usize;
                read[i] = b'N';
            }
        }
        if rng.chance(0.05) {
            read.truncate(rng.next(primer.len() as u64) as usize);
        }
        if rng.chance(0.02) {
            read.make_ascii_lowercase();
        }
        read
    }

    #[test]
    fn matches_naive_reference() {
        let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
        let mut s = MatchScratch::default();
        let mut outcomes: HashMap<&'static str, usize> = HashMap::new();
        let mut pairs = 0;
        let mut rejected = 0;
        while pairs < 25_000 {
            let panel = random_panel(&mut rng);
            let errors = match rng.next(5) {
                0 => PrimerErrors::Count(0),
                1 | 2 => PrimerErrors::Count(1),
                3 => PrimerErrors::Count(2),
                _ => PrimerErrors::Rate(0.1),
            };
            let m = match PairMatcher::new(&panel, errors) {
                Ok(m) => m,
                Err(_) => {
                    let too_permissive = |p: &Vec<u8>| errors.budget(p) as usize * 4 > informative_len(p);
                    assert!(panel.fwd_primers.iter().chain(&panel.rev_primers).any(too_permissive));
                    rejected += 1;
                    continue;
                }
            };
            for _ in 0..50 {
                let row = panel.rows[rng.next(panel.rows.len() as u64) as usize];
                // Occasionally pair primers from different rows (chimeras).
                let rev = if rng.chance(0.1) {
                    panel.rows[rng.next(panel.rows.len() as u64) as usize].rev
                } else {
                    row.rev
                };
                let r1 = random_read(&mut rng, &panel.fwd_primers[row.fwd as usize]);
                let r2 = random_read(&mut rng, &panel.rev_primers[rev as usize]);
                let got = m.match_pair(&r1, &r2, &mut s);
                let want = naive(&panel, errors, &r1, &r2);
                assert_eq!(
                    got,
                    want,
                    "errors={errors:?}\nr1={}\nr2={}\npanel={panel:#?}",
                    String::from_utf8_lossy(&r1),
                    String::from_utf8_lossy(&r2)
                );
                let mut fh = Vec::new();
                m.fwd_hits(&r1, &mut fh);
                assert_eq!(fh.is_empty(), got == PairMatch::NoFwd);
                let kind = match got {
                    PairMatch::Matched { .. } => "matched",
                    PairMatch::NoFwd => "no_fwd",
                    PairMatch::NoRev => "no_rev",
                    PairMatch::Mismatched => "mismatched",
                    PairMatch::Ambiguous => "ambiguous",
                };
                *outcomes.entry(kind).or_default() += 1;
                pairs += 1;
            }
        }
        // Every outcome is exercised.
        for kind in ["matched", "no_fwd", "no_rev", "mismatched", "ambiguous"] {
            assert!(outcomes.get(kind).copied().unwrap_or(0) > 0, "{kind} never produced: {outcomes:?}");
        }
        assert!(rejected < 1000, "too many rejected panels: {rejected}");
    }

    #[test]
    #[ignore]
    fn throughput() {
        let mut rng = Rng(0xdead_beef);
        let mut tsv = String::from("target_name\tfwd_primer\trev_primer\n");
        for t in 0..200 {
            let (fl, rl) = (18 + rng.next(10) as usize, 18 + rng.next(10) as usize);
            let (f, r) = (rng.seq(fl), rng.seq(rl));
            writeln!(tsv, "T{t}\t{}\t{}", String::from_utf8_lossy(&f), String::from_utf8_lossy(&r)).unwrap();
        }
        let panel = Panel::from_tsv_str(&tsv, "synthetic").unwrap();
        let m = PairMatcher::new(&panel, PrimerErrors::default()).unwrap();
        let reads: Vec<(Vec<u8>, Vec<u8>)> = (0..10_000)
            .map(|_| {
                let row = panel.rows[rng.next(panel.rows.len() as u64) as usize];
                let mut r1 = panel.fwd_primers[row.fwd as usize].clone();
                let mut r2 = panel.rev_primers[row.rev as usize].clone();
                if rng.chance(0.2) {
                    let i = rng.next(r1.len() as u64) as usize;
                    r1[i] = rng.base();
                }
                r1.extend(rng.seq(150 - r1.len()));
                r2.extend(rng.seq(150 - r2.len()));
                if rng.chance(0.1) {
                    r1 = rng.seq(150);
                }
                (r1, r2)
            })
            .collect();
        let mut s = MatchScratch::default();
        let mut matched = 0usize;
        let start = std::time::Instant::now();
        for _ in 0..100 {
            for (r1, r2) in &reads {
                if let PairMatch::Matched { .. } = m.match_pair(r1, r2, &mut s) {
                    matched += 1;
                }
            }
        }
        let secs = start.elapsed().as_secs_f64();
        println!("{} pairs in {secs:.3}s: {:.0} pairs/s ({matched} matched)", 1_000_000, 1e6 / secs);
    }
}
