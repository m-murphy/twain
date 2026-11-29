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
