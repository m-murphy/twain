//! Dereplication matching dada2 1.28 `derepFastq` (§2 of the dada2 spec), plus the read-pair
//! bookkeeping `mergePairs` needs.
//!
//! `derepFastq` reads files in chunks of 1e6 reads. Each chunk's new sequences are appended in
//! sorted order, and the final `order(counts, decreasing = TRUE)` is stable, so uniques end up
//! ordered by count (descending), then by the chunk they first appeared in, then by sequence.

use std::collections::HashMap;

const DEREP_CHUNK: u64 = 1_000_000;
const QUAL_BASE: u8 = 33;

#[derive(Default)]
pub struct Derep {
    index: HashMap<Vec<u8>, u32>,
    seqs: Vec<Vec<u8>>,
    counts: Vec<u32>,
    first_chunk: Vec<u32>,
    /// Integer sum of Phred scores per position over all reads of the unique.
    qual_sums: Vec<Vec<u32>>,
    reads: u64,
}

impl Derep {
    /// Adds one read; returns its unique's insertion index (not the final sorted index).
    pub fn push(&mut self, seq: &[u8], qual: &[u8]) -> u32 {
        let chunk = (self.reads / DEREP_CHUNK) as u32;
        self.reads += 1;
        let i = match self.index.get(seq) {
            Some(&i) => i,
            None => {
                let i = self.seqs.len() as u32;
                self.index.insert(seq.to_vec(), i);
                self.seqs.push(seq.to_vec());
                self.counts.push(0);
                self.first_chunk.push(chunk);
                self.qual_sums.push(vec![0; seq.len()]);
                i
            }
        };
        let k = i as usize;
        self.counts[k] += 1;
        for (s, &q) in self.qual_sums[k].iter_mut().zip(qual) {
            *s += (q - QUAL_BASE) as u32;
        }
        i
    }

    /// Insertion indices in derepFastq order, and the inverse (insertion index -> 1-based rank).
    pub fn order(&self) -> (Vec<u32>, Vec<u32>) {
        let mut ord: Vec<u32> = (0..self.seqs.len() as u32).collect();
        ord.sort_by(|&a, &b| {
            let (a, b) = (a as usize, b as usize);
            self.counts[b]
                .cmp(&self.counts[a])
                .then(self.first_chunk[a].cmp(&self.first_chunk[b]))
                .then(self.seqs[a].cmp(&self.seqs[b]))
        });
        let mut rank = vec![0u32; ord.len()];
        for (r, &i) in ord.iter().enumerate() {
            rank[i as usize] = r as u32 + 1;
        }
        (ord, rank)
    }

    pub fn seq(&self, i: u32) -> &[u8] {
        &self.seqs[i as usize]
    }
    pub fn count(&self, i: u32) -> u32 {
        self.counts[i as usize]
    }
    pub fn qual_sums(&self, i: u32) -> &[u32] {
        &self.qual_sums[i as usize]
    }
}

/// Distinct (forward unique, reverse unique) pairs in order of first appearance, with counts.
///
/// `mergePairs` only uses the first-appearance order of distinct pairs and their counts, so this
/// replaces the full per-read `map` without changing its output.
#[derive(Default)]
pub struct PairTable {
    index: HashMap<(u32, u32), u32>,
    pub pairs: Vec<(u32, u32)>,
    pub counts: Vec<u32>,
}

impl PairTable {
    pub fn push(&mut self, f: u32, r: u32) {
        let k = *self.index.entry((f, r)).or_insert_with(|| {
            self.pairs.push((f, r));
            self.counts.push(0);
            (self.pairs.len() - 1) as u32
        });
        self.counts[k as usize] += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn add(d: &mut Derep, s: &str) -> u32 {
        d.push(s.as_bytes(), &vec![b'I'; s.len()])
    }

    #[test]
    fn order_is_count_desc_then_sequence() {
        let mut d = Derep::default();
        for s in ["CCC", "AAA", "CCC", "GGG", "AAAA", "AAA"] {
            add(&mut d, s);
        }
        let (ord, rank) = d.order();
        let seqs: Vec<&[u8]> = ord.iter().map(|&i| d.seq(i)).collect();
        assert_eq!(seqs, vec![&b"AAA"[..], b"CCC", b"AAAA", b"GGG"]);
        assert_eq!(rank[0], 2); // CCC was inserted first and ranks second
    }

    #[test]
    fn quality_sums_are_integer_per_position() {
        let mut d = Derep::default();
        d.push(b"AC", b"I5");
        d.push(b"AC", b"#I");
        assert_eq!(d.qual_sums(0), &[40 + 2, 20 + 40]);
        assert_eq!(d.count(0), 2);
    }

    #[test]
    fn pair_table_keeps_first_appearance_order() {
        let mut p = PairTable::default();
        for (f, r) in [(2, 1), (0, 0), (2, 1), (1, 1)] {
            p.push(f, r);
        }
        assert_eq!(p.pairs, vec![(2, 1), (0, 0), (1, 1)]);
        assert_eq!(p.counts, vec![2, 1, 1]);
    }
}
