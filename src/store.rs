//! The dereplicated-reads store `teaparty demux --derep-dir` writes for the denoising step.
//!
//! Per sample, two files:
//!
//! - `<sample>.derep.tsv`: an index with one row per amplicon (DADA2 "sample" name
//!   `<amplicon>_<sample>_trimmed`) and columns `sample_name, reads_in, reads_out, offset, size,
//!   n_f, n_r, n_pairs, len_f, len_r, bases_f, bases_r`. `reads_in`/`reads_out` are
//!   filterAndTrim's counts. `offset`/`size` locate the amplicon's block in the `.bin` file
//!   (0/0 when no reads passed the filter). `len_*` are the summed lengths of the unique
//!   sequences; `bases_*` are learnErrors' base counts (sum of count x length).
//! - `<sample>.derep.bin`: the blocks, each one zlib stream so a reader can load any amplicon
//!   on its own (R: `memDecompress(type = "gzip")`).
//!
//! A block decompresses to little-endian u32 sections followed by sequence bytes:
//!
//! ```text
//! n_f n_r n_pairs len_f len_r
//! f_counts[n_f] f_lengths[n_f] r_counts[n_r] r_lengths[n_r]
//! f_qual_sums[len_f] r_qual_sums[len_r]          (integer sum of Phred scores per position)
//! pair_f[n_pairs] pair_r[n_pairs] pair_count[n_pairs]
//! f_sequences[len_f bytes] r_sequences[len_r bytes]
//! ```
//!
//! Uniques are in derepFastq order; pair indices are 1-based into them, listed in order of first
//! appearance among the filtered read pairs.

use crate::derep::{Derep, PairTable};
use anyhow::Result;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use std::fmt::Write as _;
use std::fs;
use std::io::Write as _;
use std::path::Path;

pub struct AmpliconReads<'a> {
    pub sample_name: String,
    pub reads_in: u64,
    pub reads_out: u64,
    pub fwd: &'a Derep,
    pub rev: &'a Derep,
    pub pairs: &'a PairTable,
}

fn push_u32(buf: &mut Vec<u8>, v: u32) {
    buf.extend_from_slice(&v.to_le_bytes());
}

/// Serialises one amplicon's reads; returns the block and its index fields.
fn encode(a: &AmpliconReads) -> (Vec<u8>, [u64; 7]) {
    let (ord_f, rank_f) = a.fwd.order();
    let (ord_r, rank_r) = a.rev.order();
    let len = |d: &Derep, ord: &[u32]| ord.iter().map(|&i| d.seq(i).len() as u64).sum::<u64>();
    let bases = |d: &Derep, ord: &[u32]| ord.iter().map(|&i| d.count(i) as u64 * d.seq(i).len() as u64).sum::<u64>();
    let (len_f, len_r) = (len(a.fwd, &ord_f), len(a.rev, &ord_r));

    let mut buf = Vec::new();
    for v in [ord_f.len() as u64, ord_r.len() as u64, a.pairs.pairs.len() as u64, len_f, len_r] {
        push_u32(&mut buf, v as u32);
    }
    for (d, ord) in [(a.fwd, &ord_f), (a.rev, &ord_r)] {
        ord.iter().for_each(|&i| push_u32(&mut buf, d.count(i)));
        ord.iter().for_each(|&i| push_u32(&mut buf, d.seq(i).len() as u32));
    }
    for (d, ord) in [(a.fwd, &ord_f), (a.rev, &ord_r)] {
        for &i in ord.iter() {
            d.qual_sums(i).iter().for_each(|&q| push_u32(&mut buf, q));
        }
    }
    a.pairs.pairs.iter().for_each(|&(f, _)| push_u32(&mut buf, rank_f[f as usize]));
    a.pairs.pairs.iter().for_each(|&(_, r)| push_u32(&mut buf, rank_r[r as usize]));
    a.pairs.counts.iter().for_each(|&c| push_u32(&mut buf, c));
    for (d, ord) in [(a.fwd, &ord_f), (a.rev, &ord_r)] {
        ord.iter().for_each(|&i| buf.extend_from_slice(d.seq(i)));
    }
    let fields = [
        ord_f.len() as u64,
        ord_r.len() as u64,
        a.pairs.pairs.len() as u64,
        len_f,
        len_r,
        bases(a.fwd, &ord_f),
        bases(a.rev, &ord_r),
    ];
    (buf, fields)
}

/// One amplicon's block, as read back from the store.
pub struct StoredAmplicon {
    /// The DADA2-style input name, `<amplicon>_<sample>_trimmed`.
    pub name: String,
    pub f_seqs: Vec<Vec<u8>>,
    /// Mean Phred score per position of each forward unique.
    pub f_quals: Vec<Vec<f32>>,
    pub r_seqs: Vec<Vec<u8>>,
    pub r_quals: Vec<Vec<f32>>,
    /// (forward unique, reverse unique, read pairs), 0-based, in first-appearance order.
    pub pairs: Vec<(u32, u32, u32)>,
}

/// Converts in-memory dereplicated reads directly into a `StoredAmplicon`, matching the exact
/// ordering and mean Phred rounding of `write` + `read` without a zlib round-trip.
pub fn to_stored(a: &AmpliconReads) -> StoredAmplicon {
    let (ord_f, rank_f) = a.fwd.order();
    let (ord_r, rank_r) = a.rev.order();
    let extract = |d: &Derep, ord: &[u32]| {
        let mut seqs = Vec::with_capacity(ord.len());
        let mut quals = Vec::with_capacity(ord.len());
        for &i in ord {
            let c = d.count(i).max(1) as f32;
            seqs.push(d.seq(i).to_vec());
            quals.push(d.qual_sums(i).iter().map(|&q| q as f32 / c).collect());
        }
        (seqs, quals)
    };
    let (f_seqs, f_quals) = extract(a.fwd, &ord_f);
    let (r_seqs, r_quals) = extract(a.rev, &ord_r);
    let pairs = a
        .pairs
        .pairs
        .iter()
        .zip(&a.pairs.counts)
        .map(|(&(f, r), &c)| (rank_f[f as usize] - 1, rank_r[r as usize] - 1, c))
        .collect();
    StoredAmplicon { name: a.sample_name.clone(), f_seqs, f_quals, r_seqs, r_quals, pairs }
}

/// Reads every non-empty amplicon block of one sample's store.
pub fn read(dir: &Path, sample: &str) -> Result<Vec<StoredAmplicon>> {
    use anyhow::{bail, Context};
    use flate2::read::ZlibDecoder;
    use std::io::Read as _;

    let index = fs::read_to_string(dir.join(format!("{sample}.derep.tsv")))
        .with_context(|| format!("reading the store index for {sample}"))?;
    let bin = fs::read(dir.join(format!("{sample}.derep.bin")))?;
    let mut lines = index.lines();
    let header: Vec<&str> = lines.next().unwrap_or_default().split('\t').collect();
    let col = |n: &str| header.iter().position(|h| *h == n).with_context(|| format!("column {n}"));
    let (c_name, c_off, c_size) = (col("sample_name")?, col("offset")?, col("size")?);
    let mut out = Vec::new();
    for line in lines {
        let f: Vec<&str> = line.split('\t').collect();
        let (off, size): (usize, usize) = (f[c_off].parse()?, f[c_size].parse()?);
        if size == 0 {
            continue;
        }
        let mut raw = Vec::new();
        ZlibDecoder::new(&bin[off..off + size]).read_to_end(&mut raw)?;
        let mut pos = 0usize;
        let mut u32s = |n: usize| -> Result<Vec<u32>> {
            if pos + 4 * n > raw.len() {
                bail!("truncated block for {}", f[c_name]);
            }
            let v = raw[pos..pos + 4 * n].chunks_exact(4).map(|b| u32::from_le_bytes(b.try_into().unwrap())).collect();
            pos += 4 * n;
            Ok(v)
        };
        let h = u32s(5)?;
        let (n_f, n_r, n_pairs, len_f, len_r) = (h[0] as usize, h[1] as usize, h[2] as usize, h[3] as usize, h[4] as usize);
        let (f_counts, f_lens) = (u32s(n_f)?, u32s(n_f)?);
        let (r_counts, r_lens) = (u32s(n_r)?, u32s(n_r)?);
        let (fq, rq) = (u32s(len_f)?, u32s(len_r)?);
        let (pf, pr, pc) = (u32s(n_pairs)?, u32s(n_pairs)?, u32s(n_pairs)?);
        let seqs = &raw[pos..];
        let split = |lens: &[u32], counts: &[u32], quals: &[u32], start: usize| {
            let (mut s, mut q, mut at, mut qa) = (Vec::new(), Vec::new(), start, 0usize);
            for (&l, &c) in lens.iter().zip(counts) {
                let l = l as usize;
                s.push(seqs[at..at + l].to_vec());
                q.push(quals[qa..qa + l].iter().map(|&x| x as f32 / c.max(1) as f32).collect());
                at += l;
                qa += l;
            }
            (s, q)
        };
        let (f_seqs, f_quals) = split(&f_lens, &f_counts, &fq, 0);
        let (r_seqs, r_quals) = split(&r_lens, &r_counts, &rq, len_f);
        out.push(StoredAmplicon {
            name: f[c_name].to_string(),
            f_seqs,
            f_quals,
            r_seqs,
            r_quals,
            pairs: pf.iter().zip(&pr).zip(&pc).map(|((&a, &b), &c)| (a - 1, b - 1, c)).collect(),
        });
    }
    Ok(out)
}

pub fn write(dir: &Path, sample: &str, amplicons: &[AmpliconReads]) -> Result<()> {
    fs::create_dir_all(dir)?;
    let mut bin = Vec::new();
    let mut index = String::from(
        "sample_name\treads_in\treads_out\toffset\tsize\tn_f\tn_r\tn_pairs\tlen_f\tlen_r\tbases_f\tbases_r\n",
    );
    for a in amplicons {
        let (offset, size, fields) = if a.reads_out == 0 {
            (0, 0, [0u64; 7])
        } else {
            let (block, fields) = encode(a);
            let mut enc = ZlibEncoder::new(Vec::new(), Compression::new(1));
            enc.write_all(&block)?;
            let compressed = enc.finish()?;
            let offset = bin.len();
            bin.extend_from_slice(&compressed);
            (offset, compressed.len(), fields)
        };
        write!(index, "{}\t{}\t{}\t{offset}\t{size}", a.sample_name, a.reads_in, a.reads_out)?;
        for f in fields {
            write!(index, "\t{f}")?;
        }
        index.push('\n');
    }
    fs::write(dir.join(format!("{sample}.derep.bin")), bin)?;
    fs::write(dir.join(format!("{sample}.derep.tsv")), index)?;
    Ok(())
}
