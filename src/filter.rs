//! PhiX screen, reproducing dada2 1.28's `isPhiX` (`rm.phix = TRUE` in `filterAndTrim`).
//!
//! Section references (§) point to `spec/dada2-1.28-semantics.md` in the benchmark harness.

const PHIX_FASTA: &str = include_str!("../data/phix_genome.fa");
const PHIX_WORD: usize = 16;

/// 16-mers of the circularised phiX genome on both strands (§1 rm.phix), 2-bit packed.
pub struct PhixIndex {
    fwd: KmerSet,
    rc: KmerSet,
}

/// Bits of a packed 16-mer (its first 10 bases) that index the prefilter bitmap.
const PREFILTER_BITS: u32 = 20;

/// A 16-mer packs into 32 bits. The set is a sorted, deduplicated vector (about 5,400 entries per
/// strand) behind a 2^20-bit bitmap of the k-mers' top 20 bits. Almost every read k-mer is
/// rejected by one bit test (about 0.5% of bits are set); the rest are confirmed by binary search.
struct KmerSet {
    sorted: Vec<u32>,
    prefilter: Vec<u64>,
}

impl KmerSet {
    #[inline]
    fn contains(&self, k: u32) -> bool {
        let h = (k >> (32 - PREFILTER_BITS)) as usize;
        self.prefilter[h >> 6] & (1u64 << (h & 63)) != 0 && self.sorted.binary_search(&k).is_ok()
    }
    #[cfg(test)]
    fn len(&self) -> usize {
        self.sorted.len()
    }
}

impl FromIterator<u32> for KmerSet {
    fn from_iter<I: IntoIterator<Item = u32>>(iter: I) -> Self {
        let mut sorted: Vec<u32> = iter.into_iter().collect();
        sorted.sort_unstable();
        sorted.dedup();
        let mut prefilter = vec![0u64; 1 << (PREFILTER_BITS - 6)];
        for &k in &sorted {
            let h = (k >> (32 - PREFILTER_BITS)) as usize;
            prefilter[h >> 6] |= 1u64 << (h & 63);
        }
        Self { sorted, prefilter }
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

impl Default for PhixIndex {
    fn default() -> Self {
        Self::new()
    }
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
