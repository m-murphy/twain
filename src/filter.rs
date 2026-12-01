//! Read-pair filtering, reproducing dada2 1.28 `filterAndTrim` as the pipeline calls it:
//! `trimLeft = 1, truncQ = 5, minLen = 75, maxN = 0, maxEE = 3, rm.phix = TRUE`.
//!
//! Section references (§) point to `spec/dada2-1.28-semantics.md` in the benchmark harness.

pub struct FilterParams {
    pub trim_left: usize,
    /// Truncate at the first base with quality <= this.
    pub trunc_q: u8,
    pub min_len: usize,
    pub max_ee: f64,
    pub rm_phix: bool,
}

impl Default for FilterParams {
    fn default() -> Self {
        Self { trim_left: 1, trunc_q: 5, min_len: 75, max_ee: 3.0, rm_phix: true }
    }
}

const QUAL_BASE: u8 = 33;
const PHIX_FASTA: &str = include_str!("../data/phix_genome.fa");
const PHIX_WORD: usize = 16;

/// 16-mers of the circularised phiX genome on both strands (§1 rm.phix), 2-bit packed.
pub struct PhixIndex {
    fwd: KmerSet,
    rc: KmerSet,
}

/// A 16-mer packs into 32 bits. The set is a sorted, deduplicated vector: about 5,400 entries per
/// strand, small enough that binary search beats hashing.
struct KmerSet(Vec<u32>);

impl KmerSet {
    fn contains(&self, k: u32) -> bool {
        self.0.binary_search(&k).is_ok()
    }
    #[cfg(test)]
    fn len(&self) -> usize {
        self.0.len()
    }
}

impl FromIterator<u32> for KmerSet {
    fn from_iter<I: IntoIterator<Item = u32>>(iter: I) -> Self {
        let mut v: Vec<u32> = iter.into_iter().collect();
        v.sort_unstable();
        v.dedup();
        Self(v)
    }
}

fn code(b: u8) -> Option<u32> {
    match b {
        b'A' => Some(0),
        b'C' => Some(1),
        b'G' => Some(2),
        b'T' => Some(3),
        _ => None,
    }
}

fn pack(word: &[u8]) -> Option<u32> {
    word.iter().try_fold(0u32, |v, &b| Some((v << 2) | code(b)?))
}

fn kmers_circular(genome: &[u8]) -> KmerSet {
    let mut ext = genome.to_vec();
    ext.extend_from_slice(&genome[..PHIX_WORD]);
    (0..genome.len()).filter_map(|i| pack(&ext[i..i + PHIX_WORD])).collect()
}

fn revcomp(seq: &[u8]) -> Vec<u8> {
    seq.iter()
        .rev()
        .map(|b| match b {
            b'A' => b'T',
            b'C' => b'G',
            b'G' => b'C',
            b'T' => b'A',
            x => *x,
        })
        .collect()
}

impl PhixIndex {
    pub fn new() -> Self {
        let genome: Vec<u8> = PHIX_FASTA
            .lines()
            .filter(|l| !l.starts_with('>'))
            .flat_map(|l| l.trim().bytes())
            .collect();
        Self { fwd: kmers_circular(&genome), rc: kmers_circular(&revcomp(&genome)) }
    }

    /// `C_matchRef` with `nonOverlapping = TRUE`: after a hit the scan resumes 17 bases later,
    /// not 16, because the C loop's own increment also runs (§1).
    ///
    /// The window code is updated one base at a time; after a hit the scan jumps 17 bases and the
    /// window is rebuilt from scratch.
    fn hits(set: &KmerSet, seq: &[u8], enough: u32) -> u32 {
        let mask = u32::MAX; // 16 bases x 2 bits fill the word exactly
        let (mut hits, mut j, mut word, mut valid) = (0, 0usize, 0u32, 0usize);
        // `valid` counts how many trailing bases of `word` are real ACGT codes.
        let mut next = 0usize; // next base to shift in
        while j + PHIX_WORD <= seq.len() {
            while next < j + PHIX_WORD {
                match code(seq[next]) {
                    Some(c) => {
                        word = ((word << 2) | c) & mask;
                        valid += 1;
                    }
                    None => valid = 0,
                }
                next += 1;
            }
            if valid >= PHIX_WORD && set.contains(word) {
                hits += 1;
                if hits >= enough {
                    return hits;
                }
                j += PHIX_WORD + 1;
                next = j;
                valid = 0;
            } else {
                j += 1;
            }
        }
        hits
    }

    /// `isPhiX`: at least 2 hits on either strand (counts are not summed across strands).
    pub fn is_phix(&self, seq: &[u8]) -> bool {
        Self::hits(&self.fwd, seq, 2) >= 2 || Self::hits(&self.rc, seq, 2) >= 2
    }
}

/// Trims one read (trimLeft, then truncQ) and returns the kept `(start, stop)` window, or `None`
/// if the read is too short for trimLeft.
fn trim_read(qual: &[u8], p: &FilterParams) -> Option<(usize, usize)> {
    let start = p.trim_left;
    if qual.len() < start + 1 {
        // filter.R:1015 keeps width >= trimLeft + 1
        return None;
    }
    let cutoff = QUAL_BASE + p.trunc_q;
    let stop = qual[start..].iter().position(|&q| q <= cutoff).map_or(qual.len(), |j| start + j);
    Some((start, stop))
}

/// `10^(-Q/10)` for every Phred+33 byte, computed with the same `pow` call dada2's C_matrixEE
/// makes per base, so the per-read sums are bit-identical.
fn error_probabilities() -> &'static [f64; 256] {
    static TABLE: std::sync::OnceLock<[f64; 256]> = std::sync::OnceLock::new();
    TABLE.get_or_init(|| {
        let mut t = [f64::NAN; 256];
        for b in QUAL_BASE..=126 {
            t[b as usize] = 10f64.powf(-((b - QUAL_BASE) as f64) / 10.0);
        }
        t
    })
}

/// Summed left to right (5' to 3'), as C_matrixEE does.
fn expected_errors(qual: &[u8]) -> f64 {
    let p = error_probabilities();
    qual.iter().fold(0.0f64, |ee, &q| ee + p[q as usize])
}

/// Reason a pair was rejected by `filter_pair_detailed` (checked in deterministic priority order:
/// `Short` -> `AmbiguousBase` -> `MaxEe` -> `Phix`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilterReject {
    /// Too short after `trimLeft` / `truncQ` truncation (`< min_len`).
    Short,
    /// Contains a non-ACGT (e.g. `N`) base after trimming.
    AmbiguousBase,
    /// Expected errors exceeded `max_ee`.
    MaxEe,
    /// Matched the phiX174 control genome.
    Phix,
}

/// Filters one pair and returns either the kept `(start, stop)` windows for both reads or the
/// reason the pair was rejected. Every test is a pair AND, so the kept set is independent of
/// test order and bit-identical to `dada2::filterAndTrim`.
pub fn filter_pair_detailed(
    seq1: &[u8],
    qual1: &[u8],
    seq2: &[u8],
    qual2: &[u8],
    p: &FilterParams,
    phix: &PhixIndex,
) -> Result<((usize, usize), (usize, usize)), FilterReject> {
    let w1 = trim_read(qual1, p).ok_or(FilterReject::Short)?;
    let w2 = trim_read(qual2, p).ok_or(FilterReject::Short)?;
    let (s1, q1) = (&seq1[w1.0..w1.1], &qual1[w1.0..w1.1]);
    let (s2, q2) = (&seq2[w2.0..w2.1], &qual2[w2.0..w2.1]);
    if s1.len() < p.min_len || s2.len() < p.min_len {
        return Err(FilterReject::Short);
    }
    let acgt = |s: &[u8]| s.iter().all(|b| matches!(b, b'A' | b'C' | b'G' | b'T'));
    if !acgt(s1) || !acgt(s2) {
        return Err(FilterReject::AmbiguousBase);
    }
    if expected_errors(q1) > p.max_ee || expected_errors(q2) > p.max_ee {
        return Err(FilterReject::MaxEe);
    }
    if p.rm_phix && (phix.is_phix(s1) || phix.is_phix(s2)) {
        return Err(FilterReject::Phix);
    }
    Ok((w1, w2))
}

/// Filters one pair. Returns the kept windows for both reads, or `None` if the pair is dropped.
/// Every test is a pair AND, so the order of tests doesn't change which pairs survive.
pub fn filter_pair(
    seq1: &[u8],
    qual1: &[u8],
    seq2: &[u8],
    qual2: &[u8],
    p: &FilterParams,
    phix: &PhixIndex,
) -> Option<((usize, usize), (usize, usize))> {
    filter_pair_detailed(seq1, qual1, seq2, qual2, p, phix).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(scores: &[u8]) -> Vec<u8> {
        scores.iter().map(|s| s + QUAL_BASE).collect()
    }

    #[test]
    fn trunc_q_removes_first_low_base_and_rest() {
        let p = FilterParams::default();
        // trimLeft drops base 0; base 3 has Q5 so bases 3.. are removed.
        assert_eq!(trim_read(&q(&[2, 30, 30, 5, 30]), &p), Some((1, 3)));
        assert_eq!(trim_read(&q(&[30, 30, 30]), &p), Some((1, 3)));
        assert_eq!(trim_read(&q(&[30]), &p), None);
    }

    #[test]
    fn expected_errors_sums_from_5_prime() {
        let e = expected_errors(&q(&[10, 20, 30]));
        assert!((e - (0.1 + 0.01 + 0.001)).abs() < 1e-15);
    }

    #[test]
    fn phix_genome_loads_and_matches_itself() {
        let idx = PhixIndex::new();
        assert_eq!(idx.fwd.len(), 5386);
        let genome: Vec<u8> = PHIX_FASTA.lines().skip(1).flat_map(|l| l.trim().bytes()).collect();
        assert!(idx.is_phix(&genome[100..250]));
        assert!(idx.is_phix(&revcomp(&genome[100..250])));
        assert!(!idx.is_phix(&[b'A'; 150]));
    }

    /// dada2's C_matchRef loop (filter.cpp), written out directly.
    fn hits_reference(set: &KmerSet, seq: &[u8]) -> u32 {
        if seq.len() < PHIX_WORD {
            return 0;
        }
        let mut hits = 0;
        let mut j = 0;
        while j + PHIX_WORD <= seq.len() {
            if pack(&seq[j..j + PHIX_WORD]).is_some_and(|k| set.contains(k)) {
                hits += 1;
                j += PHIX_WORD;
            }
            j += 1;
        }
        hits
    }

    #[test]
    fn incremental_scan_matches_reference_loop() {
        let idx = PhixIndex::new();
        let genome: Vec<u8> = PHIX_FASTA.lines().skip(1).flat_map(|l| l.trim().bytes()).collect();
        // Deterministic pseudo-random reads: genome slices with substitutions and Ns, plus random.
        let mut state = 0x2545_f491_4f6c_dd1du64;
        let mut rand = move |n: u64| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state % n
        };
        for _ in 0..20_000 {
            let len = 10 + rand(200) as usize;
            let mut read: Vec<u8> = if rand(2) == 0 {
                let start = rand((genome.len() - len) as u64) as usize;
                genome[start..start + len].to_vec()
            } else {
                (0..len).map(|_| b"ACGT"[rand(4) as usize]).collect()
            };
            for _ in 0..rand(4) {
                let i = rand(len as u64) as usize;
                read[i] = b"ACGTN"[rand(5) as usize];
            }
            for set in [&idx.fwd, &idx.rc] {
                assert_eq!(PhixIndex::hits(set, &read, u32::MAX), hits_reference(set, &read));
            }
        }
    }

    #[test]
    fn phix_scan_resumes_seventeen_after_hit() {
        // Exactly two adjacent phiX 16-mers: the second starts 16 after the first, but the scan
        // resumes at +17, so it is missed and the read is not called phiX.
        let genome: Vec<u8> = PHIX_FASTA.lines().skip(1).flat_map(|l| l.trim().bytes()).collect();
        let idx = PhixIndex::new();
        let read = &genome[1000..1032];
        assert_eq!(PhixIndex::hits(&idx.fwd, read, u32::MAX), 1);
    }

    #[test]
    fn filter_pair_detailed_classifies_rejections() {
        let idx = PhixIndex::new();
        let p = FilterParams { trim_left: 1, trunc_q: 5, min_len: 40, max_ee: 2.0, rm_phix: true };
        let good_seq = vec![b'A'; 60];
        let good_q = q(&[30; 60]);
        assert!(filter_pair_detailed(&good_seq, &good_q, &good_seq, &good_q, &p, &idx).is_ok());

        // Too short after trimLeft
        let short_seq = vec![b'A'; 30];
        let short_q = q(&[30; 30]);
        assert_eq!(
            filter_pair_detailed(&good_seq, &good_q, &short_seq, &short_q, &p, &idx),
            Err(FilterReject::Short)
        );

        // Ambiguous N base
        let mut n_seq = good_seq.clone();
        n_seq[10] = b'N';
        assert_eq!(
            filter_pair_detailed(&n_seq, &good_q, &good_seq, &good_q, &p, &idx),
            Err(FilterReject::AmbiguousBase)
        );

        // High expected errors (Q=6 -> 0.251 per base; 59 bases -> ~14.8 EE > 2.0)
        let bad_q = q(&[6; 60]);
        assert_eq!(
            filter_pair_detailed(&good_seq, &bad_q, &good_seq, &good_q, &p, &idx),
            Err(FilterReject::MaxEe)
        );

        // PhiX sequence
        let genome: Vec<u8> = PHIX_FASTA.lines().skip(1).flat_map(|l| l.trim().bytes()).collect();
        let phix_seq = &genome[100..160];
        assert_eq!(
            filter_pair_detailed(phix_seq, &good_q, &good_seq, &good_q, &p, &idx),
            Err(FilterReject::Phix)
        );
    }
}
