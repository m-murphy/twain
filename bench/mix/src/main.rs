//! Build in-silico mixtures of two samples' read pairs.
//!
//! Usage: mix <a_r1> <a_r2> <b_r1> <b_r2> <plan.tsv> <out_dir>
//!
//! plan.tsv (no header): name, total_pairs, fraction_b, seed. For each row, samples
//! round(total * fraction_b) pairs from B and the rest from A, without replacement within each
//! source, shuffles them together, and writes <out_dir>/<name>_R1.fastq.gz / _R2.fastq.gz.
//! Pairs are never split; reads are written unchanged.
//!
//! Multi-source form: mix --multi <plan.tsv> <out_dir> <r1> <r2> [<r1> <r2> ...]
//! plan.tsv (no header): name, total_pairs, seed, fraction_2, ..., fraction_n. Source 1 gets the
//! remainder; each source is sampled without replacement, then all pairs are shuffled together.

use anyhow::{bail, Context, Result};
use flate2::read::MultiGzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use std::fs::File;
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::Path;

/// One FASTQ record, as its four lines joined (newlines included).
type Rec = Vec<u8>;

fn read_records(path: &str) -> Result<Vec<Rec>> {
    let f = File::open(path).with_context(|| format!("opening {path}"))?;
    let mut r = BufReader::with_capacity(1 << 20, MultiGzDecoder::new(BufReader::new(f)));
    let mut out = Vec::new();
    loop {
        let mut rec = Vec::with_capacity(320);
        for _ in 0..4 {
            if r.read_until(b'\n', &mut rec)? == 0 {
                if rec.is_empty() {
                    return Ok(out);
                }
                bail!("{path}: truncated record");
            }
        }
        out.push(rec);
    }
}

fn read_pairs(r1: &str, r2: &str) -> Result<Vec<(Rec, Rec)>> {
    let (a, b) = (read_records(r1)?, read_records(r2)?);
    if a.len() != b.len() {
        bail!("{r1} and {r2} have different numbers of reads");
    }
    Ok(a.into_iter().zip(b).collect())
}

/// xorshift64*; deterministic per seed.
struct Rng(u64);
impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

/// k distinct indices from 0..n (partial Fisher-Yates).
fn sample(n: usize, k: usize, rng: &mut Rng) -> Vec<usize> {
    let mut idx: Vec<usize> = (0..n).collect();
    for i in 0..k {
        let j = i + rng.below(n - i);
        idx.swap(i, j);
    }
    idx.truncate(k);
    idx
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--multi") {
        return multi(&args[2..]);
    }
    if args.len() != 7 {
        bail!("usage: mix <a_r1> <a_r2> <b_r1> <b_r2> <plan.tsv> <out_dir>");
    }
    let a = read_pairs(&args[1], &args[2])?;
    let b = read_pairs(&args[3], &args[4])?;
    eprintln!("A: {} pairs, B: {} pairs", a.len(), b.len());
    let out_dir = Path::new(&args[6]);
    std::fs::create_dir_all(out_dir)?;
    for line in std::fs::read_to_string(&args[5])?.lines().filter(|l| !l.trim().is_empty()) {
        let f: Vec<&str> = line.split('\t').collect();
        let (name, total, frac, seed): (&str, usize, f64, u64) = (f[0], f[1].parse()?, f[2].parse()?, f[3].parse()?);
        let nb = (total as f64 * frac).round() as usize;
        let na = total - nb;
        if na > a.len() || nb > b.len() {
            bail!("{name}: needs {na} from A and {nb} from B; have {} and {}", a.len(), b.len());
        }
        let mut rng = Rng::new(seed);
        let mut picked: Vec<&(Rec, Rec)> = sample(a.len(), na, &mut rng).into_iter().map(|i| &a[i]).collect();
        picked.extend(sample(b.len(), nb, &mut rng).into_iter().map(|i| &b[i]));
        for i in (1..picked.len()).rev() {
            let j = rng.below(i + 1);
            picked.swap(i, j);
        }
        for (side, which) in [("R1", 0), ("R2", 1)] {
            let path = out_dir.join(format!("{name}_{side}.fastq.gz"));
            let mut w = GzEncoder::new(BufWriter::new(File::create(&path)?), Compression::new(1));
            for p in &picked {
                w.write_all(if which == 0 { &p.0 } else { &p.1 })?;
            }
            w.finish()?.flush()?;
        }
        eprintln!("{name}: {na} A + {nb} B");
    }
    Ok(())
}

fn write_mix(out_dir: &Path, name: &str, picked: &mut Vec<&(Rec, Rec)>, rng: &mut Rng) -> Result<()> {
    for i in (1..picked.len()).rev() {
        let j = rng.below(i + 1);
        picked.swap(i, j);
    }
    for (side, which) in [("R1", 0), ("R2", 1)] {
        let path = out_dir.join(format!("{name}_{side}.fastq.gz"));
        let mut w = GzEncoder::new(BufWriter::new(File::create(&path)?), Compression::new(1));
        for p in picked.iter() {
            w.write_all(if which == 0 { &p.0 } else { &p.1 })?;
        }
        w.finish()?.flush()?;
    }
    Ok(())
}

fn multi(args: &[String]) -> Result<()> {
    if args.len() < 4 || args.len() % 2 != 0 {
        bail!("usage: mix --multi <plan.tsv> <out_dir> <r1> <r2> [<r1> <r2> ...]");
    }
    let sources: Vec<Vec<(Rec, Rec)>> =
        args[2..].chunks(2).map(|c| read_pairs(&c[0], &c[1])).collect::<Result<_>>()?;
    eprintln!("sources: {:?} pairs", sources.iter().map(Vec::len).collect::<Vec<_>>());
    let out_dir = Path::new(&args[1]);
    std::fs::create_dir_all(out_dir)?;
    for line in std::fs::read_to_string(&args[0])?.lines().filter(|l| !l.trim().is_empty()) {
        let f: Vec<&str> = line.split('\t').collect();
        let (name, total, seed): (&str, usize, u64) = (f[0], f[1].parse()?, f[2].parse()?);
        let fracs: Vec<f64> = f[3..].iter().map(|x| x.parse()).collect::<Result<_, _>>()?;
        if fracs.len() + 1 != sources.len() {
            bail!("{name}: {} fractions for {} sources", fracs.len(), sources.len());
        }
        let mut counts: Vec<usize> = fracs.iter().map(|x| (total as f64 * x).round() as usize).collect();
        let rest = total.checked_sub(counts.iter().sum()).context("fractions exceed 1")?;
        counts.insert(0, rest);
        let mut rng = Rng::new(seed);
        let mut picked: Vec<&(Rec, Rec)> = Vec::with_capacity(total);
        for (src, &n) in sources.iter().zip(&counts) {
            if n > src.len() {
                bail!("{name}: needs {n} pairs from a source with {}", src.len());
            }
            picked.extend(sample(src.len(), n, &mut rng).into_iter().map(|i| &src[i]));
        }
        write_mix(out_dir, name, &mut picked, &mut rng)?;
        eprintln!("{name}: {counts:?}");
    }
    Ok(())
}
