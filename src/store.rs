//! The dereplicated-reads store `twain demux --derep-dir` writes for the denoising step.
//!
//! Per sample, two files:
//!
//! - `<sample>.derep.tsv`: an index with one row per amplicon (DADA2 "sample" name
//!   `<amplicon>_<sample>_trimmed`) and columns `sample_name, reads_in, reads_out, offset, size,
//!   n_f, n_r, n_pairs, len_f, len_r, bases_f, bases_r`. `reads_in`/`reads_out` are
//!   primer-assigned and length+phiX-passing pairs. `offset`/`size` locate the amplicon's block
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
use anyhow::{bail, Context, Result};
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::{self, BufWriter, Read as _, Seek as _, SeekFrom, Write as _};
use std::path::Path;

pub struct AmpliconReads<'a> {
    pub sample_name: String,
    pub reads_in: u64,
    pub reads_out: u64,
    pub fwd: &'a Derep,
    pub rev: &'a Derep,
    pub pairs: &'a PairTable,
}

/// Owned per-amplicon derep state so `write_iter` can drop each amplicon immediately after
/// compressing and flushing its block to disk.
pub struct OwnedAmpliconReads {
    pub sample_name: String,
    pub reads_in: u64,
    pub reads_out: u64,
    pub fwd: Derep,
    pub rev: Derep,
    pub pairs: PairTable,
}

struct CountingWriter<'a, W: io::Write> {
    inner: &'a mut W,
    written: usize,
}

impl<W: io::Write> io::Write for CountingWriter<'_, W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.written += n;
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

#[inline]
fn push_u32(buf: &mut Vec<u8>, v: u32) {
    buf.extend_from_slice(&v.to_le_bytes());
}

/// Encodes one amplicon's block into the reused `scratch` buffer and compresses it in a single
/// `write_all` directly to `bin_out`, keeping `.derep.bin` byte-for-byte identical to the
/// original one-shot zlib path while eliminating the full-sample `bin` buffer in RAM.
fn write_compressed_block<W: io::Write>(
    fwd: &Derep,
    rev: &Derep,
    pairs: &PairTable,
    scratch: &mut Vec<u8>,
    bin_out: &mut W,
) -> Result<(usize, [u64; 7])> {
    let (ord_f, rank_f) = fwd.order();
    let (ord_r, rank_r) = rev.order();
    let len = |d: &Derep, ord: &[u32]| ord.iter().map(|&i| d.seq(i).len() as u64).sum::<u64>();
    let bases = |d: &Derep, ord: &[u32]| ord.iter().map(|&i| d.count(i) as u64 * d.seq(i).len() as u64).sum::<u64>();
    let (len_f, len_r) = (len(fwd, &ord_f), len(rev, &ord_r));

    let total_bytes = 4 * (5 + 2 * ord_f.len() + 2 * ord_r.len() + len_f as usize + len_r as usize + 3 * pairs.pairs.len())
        + len_f as usize
        + len_r as usize;
    scratch.clear();
    scratch.reserve(total_bytes);
    for v in [ord_f.len() as u64, ord_r.len() as u64, pairs.pairs.len() as u64, len_f, len_r] {
        push_u32(scratch, v as u32);
    }
    for (d, ord) in [(fwd, &ord_f), (rev, &ord_r)] {
        for &i in ord {
            push_u32(scratch, d.count(i));
        }
        for &i in ord {
            push_u32(scratch, d.seq(i).len() as u32);
        }
    }
    for (d, ord) in [(fwd, &ord_f), (rev, &ord_r)] {
        for &i in ord {
            d.write_qual_sums_le(i, scratch)?;
        }
    }
    for &(f, _) in &pairs.pairs {
        push_u32(scratch, rank_f[f as usize]);
    }
    for &(_, r) in &pairs.pairs {
        push_u32(scratch, rank_r[r as usize]);
    }
    for &c in &pairs.counts {
        push_u32(scratch, c);
    }
    for (d, ord) in [(fwd, &ord_f), (rev, &ord_r)] {
        for &i in ord {
            scratch.extend_from_slice(d.seq(i));
        }
    }

    let mut enc = ZlibEncoder::new(CountingWriter { inner: bin_out, written: 0 }, Compression::new(1));
    enc.write_all(scratch)?;
    let cw = enc.finish()?;
    let fields = [
        ord_f.len() as u64,
        ord_r.len() as u64,
        pairs.pairs.len() as u64,
        len_f,
        len_r,
        bases(fwd, &ord_f),
        bases(rev, &ord_r),
    ];
    Ok((cw.written, fields))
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
            seqs.push(d.seq(i).to_vec());
            quals.push(d.mean_quals(i));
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

#[inline]
fn read_u32_le(raw: &[u8], byte_off: usize) -> u32 {
    u32::from_le_bytes(raw[byte_off..byte_off + 4].try_into().unwrap())
}

fn decode_block(name: &str, raw: &[u8]) -> Result<StoredAmplicon> {
    if raw.len() < 20 {
        bail!("truncated block for {name}");
    }
    let n_f = read_u32_le(raw, 0) as usize;
    let n_r = read_u32_le(raw, 4) as usize;
    let n_pairs = read_u32_le(raw, 8) as usize;
    let len_f = read_u32_le(raw, 12) as usize;
    let len_r = read_u32_le(raw, 16) as usize;

    let adv = |off: usize, count: usize, width: usize| -> Result<usize> {
        count
            .checked_mul(width)
            .and_then(|b| off.checked_add(b))
            .filter(|&end| end <= raw.len())
            .with_context(|| format!("truncated block for {name}"))
    };

    let off_f_counts = 20usize;
    let off_f_lens = adv(off_f_counts, n_f, 4)?;
    let off_r_counts = adv(off_f_lens, n_f, 4)?;
    let off_r_lens = adv(off_r_counts, n_r, 4)?;
    let off_fq = adv(off_r_lens, n_r, 4)?;
    let off_rq = adv(off_fq, len_f, 4)?;
    let off_pf = adv(off_rq, len_r, 4)?;
    let off_pr = adv(off_pf, n_pairs, 4)?;
    let off_pc = adv(off_pr, n_pairs, 4)?;
    let off_seqs = adv(off_pc, n_pairs, 4)?;
    let _end_seqs = adv(adv(off_seqs, len_f, 1)?, len_r, 1)?;

    let seqs = &raw[off_seqs..];
    let split = |n: usize, off_lens: usize, off_counts: usize, off_quals: usize, seq_start: usize, expected_len: usize| -> Result<(Vec<Vec<u8>>, Vec<Vec<f32>>)> {
        let mut s = Vec::with_capacity(n);
        let mut q = Vec::with_capacity(n);
        let (mut at, mut qa) = (seq_start, 0usize);
        let seq_limit = seq_start + expected_len;
        for i in 0..n {
            let l = read_u32_le(raw, off_lens + 4 * i) as usize;
            let next_at = at.checked_add(l).filter(|&end| end <= seq_limit).with_context(|| format!("corrupt sequence length in {name}"))?;
            let c = read_u32_le(raw, off_counts + 4 * i).max(1) as f32;
            s.push(seqs[at..next_at].to_vec());
            let mut qv = Vec::with_capacity(l);
            for j in 0..l {
                qv.push(read_u32_le(raw, off_quals + 4 * (qa + j)) as f32 / c);
            }
            q.push(qv);
            at = next_at;
            qa += l;
        }
        if qa != expected_len {
            bail!("corrupt length sum in {name}: got {qa}, expected {expected_len}");
        }
        Ok((s, q))
    };
    let (f_seqs, f_quals) = split(n_f, off_f_lens, off_f_counts, off_fq, 0, len_f)?;
    let (r_seqs, r_quals) = split(n_r, off_r_lens, off_r_counts, off_rq, len_f, len_r)?;
    let mut pairs = Vec::with_capacity(n_pairs);
    for i in 0..n_pairs {
        let fi = read_u32_le(raw, off_pf + 4 * i)
            .checked_sub(1)
            .filter(|&idx| (idx as usize) < n_f)
            .with_context(|| format!("corrupt forward pair index in {name}"))?;
        let ri = read_u32_le(raw, off_pr + 4 * i)
            .checked_sub(1)
            .filter(|&idx| (idx as usize) < n_r)
            .with_context(|| format!("corrupt reverse pair index in {name}"))?;
        pairs.push((fi, ri, read_u32_le(raw, off_pc + 4 * i)));
    }
    Ok(StoredAmplicon { name: name.to_string(), f_seqs, f_quals, r_seqs, r_quals, pairs })
}

/// Streams each non-empty amplicon block of one sample's store one at a time, reusing the
/// compressed and decompressed scratch buffers so at most one target is live in memory.
pub fn for_each_amplicon<F>(dir: &Path, sample: &str, mut f: F) -> Result<()>
where
    F: FnMut(StoredAmplicon) -> Result<()>,
{
    let index = fs::read_to_string(dir.join(format!("{sample}.derep.tsv")))
        .with_context(|| format!("reading the store index for {sample}"))?;
    let bin_path = dir.join(format!("{sample}.derep.bin"));
    let mut bin_file = File::open(&bin_path).with_context(|| format!("opening {}", bin_path.display()))?;
    let bin_len = bin_file.metadata()?.len();
    let mut lines = index.lines();
    let header: Vec<&str> = lines.next().unwrap_or_default().split('\t').collect();
    let col = |n: &str| header.iter().position(|h| *h == n).with_context(|| format!("column {n}"));
    let (c_name, c_off, c_size) = (col("sample_name")?, col("offset")?, col("size")?);

    let mut compressed = Vec::new();
    let mut raw = Vec::new();
    let mut cursor = 0u64;
    for line in lines {
        let fields: Vec<&str> = line.split('\t').collect();
        let (off, size): (u64, usize) = (fields[c_off].parse()?, fields[c_size].parse()?);
        if size == 0 {
            continue;
        }
        if off.checked_add(size as u64).map_or(true, |end| end > bin_len) {
            bail!("corrupt index entry for {} (offset {off} + size {size} > file length {bin_len})", fields[c_name]);
        }
        if off != cursor {
            bin_file.seek(SeekFrom::Start(off))?;
            cursor = off;
        }
        compressed.resize(size, 0);
        bin_file.read_exact(&mut compressed)?;
        cursor += size as u64;
        raw.clear();
        ZlibDecoder::new(compressed.as_slice()).read_to_end(&mut raw)?;
        let amp = decode_block(fields[c_name], &raw)?;
        f(amp)?;
    }
    Ok(())
}

/// Reads every non-empty amplicon block of one sample's store.
pub fn read(dir: &Path, sample: &str) -> Result<Vec<StoredAmplicon>> {
    let mut out = Vec::new();
    for_each_amplicon(dir, sample, |amp| {
        out.push(amp);
        Ok(())
    })?;
    Ok(out)
}

fn write_stream<T, I, F>(dir: &Path, sample: &str, items: I, mut fields_of: F) -> Result<()>
where
    I: IntoIterator<Item = T>,
    F: FnMut(&T) -> (&str, u64, u64, &Derep, &Derep, &PairTable),
{
    fs::create_dir_all(dir)?;
    let bin_path = dir.join(format!("{sample}.derep.bin"));
    let mut bin_out = BufWriter::with_capacity(256 * 1024, File::create(&bin_path)?);
    let mut scratch = Vec::new();
    let mut offset = 0usize;
    let mut index = String::from(
        "sample_name\treads_in\treads_out\toffset\tsize\tn_f\tn_r\tn_pairs\tlen_f\tlen_r\tbases_f\tbases_r\n",
    );
    for item in items {
        let (sample_name, reads_in, reads_out, fwd, rev, pairs) = fields_of(&item);
        let (blk_off, size, fields) = if reads_out == 0 {
            (0, 0, [0u64; 7])
        } else {
            let (size, fields) = write_compressed_block(fwd, rev, pairs, &mut scratch, &mut bin_out)?;
            let blk_off = offset;
            offset += size;
            (blk_off, size, fields)
        };
        write!(index, "{sample_name}\t{reads_in}\t{reads_out}\t{blk_off}\t{size}")?;
        for f in fields {
            write!(index, "\t{f}")?;
        }
        index.push('\n');
    }
    bin_out.flush()?;
    fs::write(dir.join(format!("{sample}.derep.tsv")), index)?;
    Ok(())
}

/// Streams each owned amplicon's compressed block directly to `<sample>.derep.bin` and drops it
/// immediately before moving to the next amplicon, avoiding any full-sample `.bin` buffer in RAM.
pub fn write_iter<I>(dir: &Path, sample: &str, amplicons: I) -> Result<()>
where
    I: IntoIterator<Item = OwnedAmpliconReads>,
{
    write_stream(dir, sample, amplicons, |a| {
        (&a.sample_name, a.reads_in, a.reads_out, &a.fwd, &a.rev, &a.pairs)
    })
}

pub fn write(dir: &Path, sample: &str, amplicons: &[AmpliconReads]) -> Result<()> {
    write_stream(dir, sample, amplicons, |a| {
        (&a.sample_name, a.reads_in, a.reads_out, a.fwd, a.rev, a.pairs)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streaming_write_and_for_each_amplicon_roundtrip() {
        let dir = std::env::temp_dir().join(format!("twain_store_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);

        let mk = || {
            let mut f = Derep::default();
            let mut r = Derep::default();
            let mut p = PairTable::default();
            // Trigger u8 -> u32 promotion on the first unique
            for _ in 0..10 {
                let fi = f.push(b"ACGTACGT", b"IIIIIIII");
                let ri = r.push(b"TGCATGCA", b"GGGGGGGG");
                p.push(fi, ri);
            }
            let fi2 = f.push(b"AAAAAAAA", b"55555555");
            let ri2 = r.push(b"TTTTTTTT", b"########");
            p.push(fi2, ri2);
            (f, r, p)
        };

        let (f1, r1, p1) = mk();
        let (f2, r2, p2) = mk();
        let empty = (Derep::default(), Derep::default(), PairTable::default());

        let ref_list = vec![
            AmpliconReads {
                sample_name: "loc1_S1_trimmed".into(),
                reads_in: 12,
                reads_out: 11,
                fwd: &f1,
                rev: &r1,
                pairs: &p1,
            },
            AmpliconReads {
                sample_name: "loc_empty_S1_trimmed".into(),
                reads_in: 3,
                reads_out: 0,
                fwd: &empty.0,
                rev: &empty.1,
                pairs: &empty.2,
            },
        ];
        let direct = to_stored(&ref_list[0]);
        write(&dir, "S1", &ref_list).unwrap();

        let owned_list = vec![
            OwnedAmpliconReads {
                sample_name: "loc1_S1_trimmed".into(),
                reads_in: 12,
                reads_out: 11,
                fwd: f2,
                rev: r2,
                pairs: p2,
            },
            OwnedAmpliconReads {
                sample_name: "loc_empty_S1_trimmed".into(),
                reads_in: 3,
                reads_out: 0,
                fwd: Derep::default(),
                rev: Derep::default(),
                pairs: PairTable::default(),
            },
        ];
        write_iter(&dir, "S1_iter", owned_list).unwrap();

        assert_eq!(fs::read(dir.join("S1.derep.bin")).unwrap(), fs::read(dir.join("S1_iter.derep.bin")).unwrap());
        assert_eq!(fs::read(dir.join("S1.derep.tsv")).unwrap(), fs::read(dir.join("S1_iter.derep.tsv")).unwrap());

        let loaded = read(&dir, "S1_iter").unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].name, direct.name);
        assert_eq!(loaded[0].f_seqs, direct.f_seqs);
        assert_eq!(loaded[0].f_quals, direct.f_quals);
        assert_eq!(loaded[0].r_seqs, direct.r_seqs);
        assert_eq!(loaded[0].r_quals, direct.r_quals);
        assert_eq!(loaded[0].pairs, direct.pairs);

        let _ = fs::remove_dir_all(&dir);
    }
}
