//! `teaparty call`: the allele caller (docs/design/caller.md).
//!
//! M0 skeleton. Pass 1 merges each read pair into one haplotype and dereplicates per sample and
//! locus, writing an evidence table. Pass 2 is a placeholder: a read-count and share threshold,
//! to be replaced in M1 by the mixture model. Output is `dada2.clusters.txt` in the v1.0 layout,
//! so `teaparty annotate` runs unchanged.

use crate::store::{self, StoredAmplicon};
use anyhow::{Context, Result};
use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

/// Shortest forward/reverse overlap accepted when merging (DADA2 mergePairs minOverlap).
const MIN_OVERLAP: usize = 12;
/// Overlaps at least this long may contain mismatches; shorter ones must match exactly, since
/// short inexact matches are common by chance in AT-rich sequence.
const TOLERANT_OVERLAP: usize = 30;
/// Largest indel the pair merge searches for, as a shift of the reverse read.
const MAX_SHIFT: isize = 8;
/// Pairs whose overlap disagrees at more than this fraction of positions are dropped.
const MAX_DISAGREE: f64 = 0.2;
/// v1.0's spacer between non-overlapping reads.
const SPACER: &[u8] = b"NNNNNNNNNN";

pub struct Options {
    pub derep_dir: PathBuf,
    pub amplicon_info: PathBuf,
    pub out: PathBuf,
    pub evidence_dir: Option<PathBuf>,
    pub min_reads: u64,
    pub min_share: f64,
    pub threads: usize,
}

/// One distinct haplotype at one locus in one sample.
pub struct Haplotype {
    pub seq: Vec<u8>,
    pub reads: u64,
    /// Read pairs whose two reads disagreed somewhere in the overlap.
    pub pairs_with_disagreement: u64,
}

pub struct LocusEvidence {
    pub locus: String,
    pub overlapping: bool,
    pub pairs_in: u64,
    pub pairs_dropped: u64,
    pub haplotypes: Vec<Haplotype>,
}

fn revcomp(s: &[u8]) -> Vec<u8> {
    s.iter()
        .rev()
        .map(|&b| match b {
            b'A' => b'T',
            b'C' => b'G',
            b'G' => b'C',
            b'T' => b'A',
            x => x,
        })
        .collect()
}

/// Offset `o` where `f[o..]` matches the start of `r`, longest overlap first. Overlaps of at
/// least TOLERANT_OVERLAP bases may differ at 2% of positions; shorter ones must match exactly.
/// Longest-first matters: AT-rich sequence often has short matches that aren't the real overlap.
fn find_overlap(f: &[u8], r: &[u8]) -> Option<usize> {
    (0..=f.len().saturating_sub(MIN_OVERLAP)).find(|&o| {
        let n = (f.len() - o).min(r.len());
        let allowed = if n >= TOLERANT_OVERLAP { ((n as f64) * 0.02).ceil() as usize } else { 0 };
        n >= MIN_OVERLAP && f[o..o + n].iter().zip(&r[..n]).filter(|(a, b)| a != b).count() <= allowed
    })
}

/// Merges one read pair. `r` and `rq` are the reverse read already reverse-complemented.
/// `start` is where `r` is expected to begin in the merged sequence. Tries shifts for indels
/// and keeps the one with the fewest disagreements. Returns (merged, disagreements).
fn merge_pair(f: &[u8], fq: &[f32], r: &[u8], rq: &[f32], start: isize) -> Option<(Vec<u8>, usize)> {
    let mut best: Option<(usize, usize, isize)> = None; // (disagreements, overlap, start)
    for d in std::iter::once(0).chain((1..=MAX_SHIFT).flat_map(|k| [k, -k])) {
        let s = start + d;
        if s < 0 {
            continue;
        }
        let s = s as usize;
        if s >= f.len() {
            continue;
        }
        let ov = (f.len() - s).min(r.len());
        if ov < MIN_OVERLAP {
            continue;
        }
        let dis = (0..ov).filter(|&j| f[s + j] != r[j]).count();
        if best.map_or(true, |(b, _, _)| dis < b) {
            best = Some((dis, ov, s as isize));
        }
    }
    let (dis, ov, s) = best?;
    if dis as f64 > MAX_DISAGREE * ov as f64 {
        return None;
    }
    let s = s as usize;
    let mut m = f[..s].to_vec();
    for j in 0..ov {
        let (a, b) = (f[s + j], r[j]);
        m.push(if a == b || fq[s + j] >= rq[j] { a } else { b });
    }
    m.extend_from_slice(&r[ov..]);
    if s + ov < f.len() {
        m.extend_from_slice(&f[s + ov..]);
    }
    Some((m, dis))
}

/// Pass 1 for one amplicon: merge pairs and dereplicate.
pub fn evidence(locus: &str, a: &StoredAmplicon) -> LocusEvidence {
    let mut ev = LocusEvidence { locus: locus.to_string(), overlapping: false, pairs_in: 0, pairs_dropped: 0, haplotypes: Vec::new() };
    // The overlap comes from the most common read pair: one molecule, so in a mixture both reads
    // are from the same strain (the most common forward and reverse reads need not be).
    let Some(&(pf, pr, _)) = a.pairs.iter().max_by_key(|&&(f, r, c)| (c, std::cmp::Reverse((f, r)))) else {
        return ev;
    };
    let fm = &a.f_seqs[pf as usize];
    let rcm = revcomp(&a.r_seqs[pr as usize]);
    let offset = find_overlap(fm, &rcm);
    ev.overlapping = offset.is_some();
    let end = offset.map(|o| o + rcm.len());
    let rcs: Vec<Vec<u8>> = a.r_seqs.iter().map(|r| revcomp(r)).collect();
    let rqs: Vec<Vec<f32>> = a.r_quals.iter().map(|q| q.iter().rev().copied().collect()).collect();

    let mut index: HashMap<Vec<u8>, usize> = HashMap::new();
    for &(fi, ri, c) in &a.pairs {
        let (fi, ri, c) = (fi as usize, ri as usize, c as u64);
        ev.pairs_in += c;
        let (seq, dis) = match end {
            Some(end) => {
                let start = end as isize - rcs[ri].len() as isize;
                match merge_pair(&a.f_seqs[fi], &a.f_quals[fi], &rcs[ri], &rqs[ri], start) {
                    Some(x) => x,
                    None => {
                        ev.pairs_dropped += c;
                        continue;
                    }
                }
            }
            None => ([a.f_seqs[fi].as_slice(), SPACER, rcs[ri].as_slice()].concat(), 0),
        };
        let k = *index.entry(seq.clone()).or_insert_with(|| {
            ev.haplotypes.push(Haplotype { seq, reads: 0, pairs_with_disagreement: 0 });
            ev.haplotypes.len() - 1
        });
        ev.haplotypes[k].reads += c;
        if dis > 0 {
            ev.haplotypes[k].pairs_with_disagreement += c;
        }
    }
    ev.haplotypes.sort_by(|x, y| y.reads.cmp(&x.reads).then(x.seq.cmp(&y.seq)));
    ev
}

/// Pass 2 placeholder: keep haplotypes with at least `min_reads` read pairs and `min_share` of
/// the locus. Not a caller; a baseline that shows what merging pairs alone does.
fn decide<'a>(ev: &'a LocusEvidence, opts: &Options) -> Vec<&'a Haplotype> {
    let total: u64 = ev.haplotypes.iter().map(|h| h.reads).sum();
    ev.haplotypes
        .iter()
        .filter(|h| h.reads >= opts.min_reads && h.reads as f64 >= opts.min_share * total as f64)
        .collect()
}

fn target_names(path: &Path) -> Result<Vec<String>> {
    let text = fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    let mut lines = text.lines();
    let header: Vec<&str> = lines.next().unwrap_or_default().split('\t').collect();
    let c = header.iter().position(|h| *h == "target_name").context("no target_name column")?;
    Ok(lines.filter_map(|l| l.split('\t').nth(c).map(str::to_string)).collect())
}

fn samples(dir: &Path) -> Result<Vec<String>> {
    let mut out: Vec<String> = fs::read_dir(dir)?
        .filter_map(|e| e.ok()?.file_name().to_str()?.strip_suffix(".derep.tsv").map(str::to_string))
        .collect();
    out.sort();
    Ok(out)
}

fn sample_evidence(dir: &Path, sample: &str, targets: &[String]) -> Result<Vec<LocusEvidence>> {
    let suffix = format!("_{sample}_trimmed");
    let mut out = Vec::new();
    for a in store::read(dir, sample)? {
        let Some(locus) = a.name.strip_suffix(&suffix) else { continue };
        if !targets.iter().any(|t| t == locus) {
            continue;
        }
        out.push(evidence(locus, &a));
    }
    out.sort_by(|x, y| x.locus.cmp(&y.locus));
    Ok(out)
}

fn write_evidence(dir: &Path, sample: &str, ev: &[LocusEvidence]) -> Result<()> {
    fs::create_dir_all(dir)?;
    let mut s = String::from("locus\toverlapping\tpairs_in\tpairs_dropped\thaplotype\treads\tpairs_with_disagreement\n");
    for l in ev {
        for h in &l.haplotypes {
            writeln!(
                s,
                "{}\t{}\t{}\t{}\t{}\t{}\t{}",
                l.locus,
                l.overlapping,
                l.pairs_in,
                l.pairs_dropped,
                String::from_utf8_lossy(&h.seq),
                h.reads,
                h.pairs_with_disagreement
            )?;
        }
    }
    fs::write(dir.join(format!("{sample}.evidence.tsv")), s)?;
    Ok(())
}

pub fn run(opts: &Options) -> Result<()> {
    let targets = target_names(&opts.amplicon_info)?;
    let names = samples(&opts.derep_dir)?;
    let threads = opts.threads.max(1);
    let results: Vec<Result<Vec<LocusEvidence>>> = std::thread::scope(|scope| {
        let chunks: Vec<Vec<(usize, &String)>> = (0..threads)
            .map(|t| names.iter().enumerate().filter(|(i, _)| i % threads == t).collect())
            .collect();
        let handles: Vec<_> = chunks
            .into_iter()
            .map(|chunk| {
                let (dir, targets) = (&opts.derep_dir, &targets);
                scope.spawn(move || chunk.into_iter().map(|(i, s)| (i, sample_evidence(dir, s, targets))).collect::<Vec<_>>())
            })
            .collect();
        let mut all: Vec<(usize, Result<Vec<LocusEvidence>>)> = handles.into_iter().flat_map(|h| h.join().unwrap()).collect();
        all.sort_by_key(|(i, _)| *i);
        all.into_iter().map(|(_, r)| r).collect()
    });

    let mut allele_ids: HashMap<(String, Vec<u8>), String> = HashMap::new();
    let mut per_locus: HashMap<String, usize> = HashMap::new();
    let mut out = String::from("sampleID\tlocus\tasv\treads\tallele\tnorm.reads.locus\tn.alleles\n");
    for (sample, ev) in names.iter().zip(results) {
        let ev = ev?;
        if let Some(dir) = &opts.evidence_dir {
            write_evidence(dir, sample, &ev)?;
        }
        for l in &ev {
            let calls = decide(l, opts);
            let total: u64 = calls.iter().map(|h| h.reads).sum();
            for h in &calls {
                let id = allele_ids.entry((l.locus.clone(), h.seq.clone())).or_insert_with(|| {
                    let n = per_locus.entry(l.locus.clone()).or_insert(0);
                    *n += 1;
                    format!("{}.{}", l.locus, n)
                });
                writeln!(
                    out,
                    "{sample}\t{}\t{}\t{}\t{id}\t{}\t{}",
                    l.locus,
                    String::from_utf8_lossy(&h.seq),
                    h.reads,
                    h.reads as f64 / total as f64,
                    calls.len()
                )?;
            }
        }
    }
    fs::write(&opts.out, out)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const INSERT: &[u8] = b"ACGTACGTTTGACCAGTACGATCGATCGGATCCATGCAAGTTCAGGACTTAGCCATGACGTTAGCAGTCCATGGATCAAGTC";

    fn q(n: usize) -> Vec<f32> {
        vec![30.0; n]
    }

    #[test]
    fn merges_exact_overlap() {
        let (f, r) = (&INSERT[..55], &INSERT[25..]);
        let (m, d) = merge_pair(f, &q(f.len()), r, &q(r.len()), 25).unwrap();
        assert_eq!(m, INSERT.to_vec());
        assert_eq!(d, 0);
    }

    #[test]
    fn disagreement_takes_higher_quality_base() {
        let f = INSERT[..55].to_vec();
        let mut r = INSERT[25..].to_vec();
        r[10] = if INSERT[35] == b'T' { b'A' } else { b'T' }; // sequencing error, low quality
        let mut rq = q(r.len());
        rq[10] = 10.0;
        let (m, d) = merge_pair(&f, &q(f.len()), &r, &rq, 25).unwrap();
        assert_eq!(m, INSERT.to_vec());
        assert_eq!(d, 1);
    }

    #[test]
    fn indel_in_both_reads_shifts_the_reverse_read() {
        let mut del = INSERT.to_vec();
        del.remove(40);
        let (f, r) = (del[..55].to_vec(), del[24..].to_vec());
        // expected start from the reference length is 25; the deletion moves it to 24
        let (m, d) = merge_pair(&f, &q(f.len()), &r, &q(r.len()), 25).unwrap();
        assert_eq!(m, del);
        assert_eq!(d, 0);
    }
}
