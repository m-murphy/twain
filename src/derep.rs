//! Dereplication matching dada2 1.28 `derepFastq` (§2 of the dada2 spec), plus the read-pair
//! bookkeeping `mergePairs` needs.
//!
//! `derepFastq` reads files in chunks of 1e6 reads. Each chunk's new sequences are appended in
//! sorted order, and the final `order(counts, decreasing = TRUE)` is stable, so uniques end up
//! ordered by count (descending), then by the chunk they first appeared in, then by sequence.

use hashbrown::{DefaultHashBuilder, HashMap, HashTable};
use std::hash::BuildHasher;
use std::io::Write;

const DEREP_CHUNK: u64 = 1_000_000;
const QUAL_BASE: u8 = 33;
/// High bit of `first_chunk[k]` marks uniques whose quality sums were promoted to `qual_wide`.
const PROMOTED_BIT: u32 = 1 << 31;
const CHUNK_MASK: u32 = !PROMOTED_BIT;

/// Compact dereplication table using a flat byte arena + `hashbrown::HashTable<u32>` (zero
/// duplicate sequence copies and zero per-unique heap allocations) and two-tier exact integer
/// quality sums (`u8` in-place until any position overflows 255, then promoted to `Vec<u32>`).
#[derive(Default)]
pub struct Derep {
    table: HashTable<u32>,
    hasher: DefaultHashBuilder,
    /// Contiguous sequence bytes for all uniques.
    seq_buf: Vec<u8>,
    /// Start byte offset in `seq_buf` and `qual_u8` for each unique (len = n_uniques + 1 when non-empty).
    seq_off: Vec<u64>,
    counts: Vec<u32>,
    first_chunk: Vec<u32>,
    /// Flat per-position Phred sum in `u8` (aligned 1:1 with `seq_off`) for uniques whose
    /// per-position sums have never exceeded 255 (100% of singletons and ~95%+ of all uniques).
    qual_u8: Vec<u8>,
    /// Exact `u32` per-position Phred sums for uniques promoted after any position exceeded 255.
    qual_wide: HashMap<u32, Vec<u32>>,
    reads: u64,
}

#[inline]
fn range_of(seq_off: &[u64], i: u32) -> (usize, usize) {
    let k = i as usize;
    (seq_off[k] as usize, seq_off[k + 1] as usize)
}

#[inline]
fn seq_slice<'a>(seq_buf: &'a [u8], seq_off: &[u64], i: u32) -> &'a [u8] {
    let (s, e) = range_of(seq_off, i);
    &seq_buf[s..e]
}

impl Derep {
    /// Adds one read; returns its unique's insertion index (not the final sorted index).
    pub fn push(&mut self, seq: &[u8], qual: &[u8]) -> u32 {
        assert_eq!(seq.len(), qual.len(), "Derep::push: sequence and quality lengths differ");
        let chunk = (self.reads / DEREP_CHUNK) as u32;
        self.reads += 1;
        let hash = self.hasher.hash_one(seq);
        if let Some(&i) = self
            .table
            .find(hash, |&idx| seq_slice(&self.seq_buf, &self.seq_off, idx) == seq)
        {
            let k = i as usize;
            self.counts[k] += 1;
            if self.first_chunk[k] & PROMOTED_BIT != 0 {
                let wide = self.qual_wide.get_mut(&i).unwrap();
                for (s, &q) in wide.iter_mut().zip(qual) {
                    *s += (q - QUAL_BASE) as u32;
                }
            } else {
                let (start, end) = range_of(&self.seq_off, i);
                let qslice = &mut self.qual_u8[start..end];
                let overflows = qslice
                    .iter()
                    .zip(qual)
                    .any(|(&cur, &q)| cur.checked_add(q - QUAL_BASE).is_none());
                if overflows {
                    let wide: Vec<u32> = qslice
                        .iter()
                        .zip(qual)
                        .map(|(&cur, &q)| cur as u32 + (q - QUAL_BASE) as u32)
                        .collect();
                    self.qual_wide.insert(i, wide);
                    self.first_chunk[k] |= PROMOTED_BIT;
                } else {
                    for (s, &q) in qslice.iter_mut().zip(qual) {
                        *s += q - QUAL_BASE;
                    }
                }
            }
            return i;
        }

        let i = self.counts.len() as u32;
        if self.seq_off.is_empty() {
            self.seq_off.push(0);
        }
        self.seq_buf.extend_from_slice(seq);
        self.seq_off.push(self.seq_buf.len() as u64);
        self.qual_u8.extend(qual.iter().map(|&q| q - QUAL_BASE));
        self.counts.push(1);
        self.first_chunk.push(chunk & CHUNK_MASK);
        let (seq_buf, seq_off, hasher) = (&self.seq_buf, &self.seq_off, &self.hasher);
        self.table
            .insert_unique(hash, i, |&idx| hasher.hash_one(seq_slice(seq_buf, seq_off, idx)));
        i
    }

    /// Insertion indices in derepFastq order, and the inverse (insertion index -> 1-based rank).
    pub fn order(&self) -> (Vec<u32>, Vec<u32>) {
        let mut ord: Vec<u32> = (0..self.counts.len() as u32).collect();
        ord.sort_by(|&a, &b| {
            let (au, bu) = (a as usize, b as usize);
            self.counts[bu]
                .cmp(&self.counts[au])
                .then((self.first_chunk[au] & CHUNK_MASK).cmp(&(self.first_chunk[bu] & CHUNK_MASK)))
                .then(self.seq(a).cmp(self.seq(b)))
        });
        let mut rank = vec![0u32; ord.len()];
        for (r, &i) in ord.iter().enumerate() {
            rank[i as usize] = r as u32 + 1;
        }
        (ord, rank)
    }

    #[inline]
    pub fn seq(&self, i: u32) -> &[u8] {
        seq_slice(&self.seq_buf, &self.seq_off, i)
    }

    #[inline]
    pub fn count(&self, i: u32) -> u32 {
        self.counts[i as usize]
    }

    /// Writes exact little-endian `u32` per-position Phred sums directly to `w`.
    pub fn write_qual_sums_le<W: Write>(&self, i: u32, w: &mut W) -> std::io::Result<()> {
        if self.first_chunk[i as usize] & PROMOTED_BIT != 0 {
            for &q in &self.qual_wide[&i] {
                w.write_all(&q.to_le_bytes())?;
            }
        } else {
            let (start, end) = range_of(&self.seq_off, i);
            for &q in &self.qual_u8[start..end] {
                w.write_all(&(q as u32).to_le_bytes())?;
            }
        }
        Ok(())
    }

    /// Mean Phred score per position, matching `q as f32 / count.max(1) as f32`.
    pub fn mean_quals(&self, i: u32) -> Vec<f32> {
        let c = self.counts[i as usize].max(1) as f32;
        if self.first_chunk[i as usize] & PROMOTED_BIT != 0 {
            self.qual_wide[&i].iter().map(|&q| q as f32 / c).collect()
        } else {
            let (start, end) = range_of(&self.seq_off, i);
            self.qual_u8[start..end].iter().map(|&q| q as f32 / c).collect()
        }
    }

    /// Returns exact integer Phred sums per position as a `Vec<u32>`.
    #[cfg(test)]
    pub fn qual_sums_vec(&self, i: u32) -> Vec<u32> {
        if self.first_chunk[i as usize] & PROMOTED_BIT != 0 {
            self.qual_wide[&i].clone()
        } else {
            let (start, end) = range_of(&self.seq_off, i);
            self.qual_u8[start..end].iter().map(|&q| q as u32).collect()
        }
    }
}

/// Distinct (forward unique, reverse unique) pairs in order of first appearance, with counts.
///
/// `mergePairs` only uses the first-appearance order of distinct pairs and their counts, so this
/// replaces the full per-read `map` without changing its output.
#[derive(Default)]
pub struct PairTable {
    table: HashTable<u32>,
    hasher: DefaultHashBuilder,
    pub pairs: Vec<(u32, u32)>,
    pub counts: Vec<u32>,
}

impl PairTable {
    pub fn push(&mut self, f: u32, r: u32) {
        let key = (f, r);
        let hash = self.hasher.hash_one(key);
        if let Some(&k) = self.table.find(hash, |&idx| self.pairs[idx as usize] == key) {
            self.counts[k as usize] += 1;
            return;
        }
        let k = self.pairs.len() as u32;
        self.pairs.push(key);
        self.counts.push(1);
        let (pairs, hasher) = (&self.pairs, &self.hasher);
        self.table
            .insert_unique(hash, k, |&idx| hasher.hash_one(pairs[idx as usize]));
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
        assert_eq!(d.qual_sums_vec(0), vec![40 + 2, 20 + 40]);
        assert_eq!(d.count(0), 2);
    }

    #[test]
    fn quality_sums_promote_u8_to_u32_without_double_add() {
        let mut d = Derep::default();
        // Mix low Q (Q10 = '+') at pos 0..2 and high Q (Q40 = 'I', Q93 = '~') at pos 2..4 so
        // mid-read overflow triggers promotion without corrupting already-visited positions.
        let q_low_high = [33 + 10, 33 + 20, 33 + 40, 33 + 93];
        for n in 1u32..=1000 {
            let idx = d.push(b"ACGT", &q_low_high);
            assert_eq!(idx, 0);
            if matches!(n, 1 | 2 | 3 | 6 | 7 | 255 | 256 | 1000) {
                assert_eq!(d.count(0), n);
                assert_eq!(d.qual_sums_vec(0), vec![10 * n, 20 * n, 40 * n, 93 * n]);
                let means = d.mean_quals(0);
                assert_eq!(means, vec![10.0, 20.0, 40.0, 93.0]);
            }
        }
        // Singleton in the same table must remain unpromoted in qual_u8
        let idx1 = d.push(b"TTTT", &[33 + 37; 4]);
        assert_eq!(idx1, 1);
        assert!(!d.qual_wide.contains_key(&1));
        assert_eq!(d.qual_sums_vec(1), vec![37, 37, 37, 37]);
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
