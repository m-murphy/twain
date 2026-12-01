//! `teaparty demux`: one-pass replacement for `bin/cutadapt_process.sh` (mad4hatter v1.0).
//!
//! For each read pair it applies, in order, what the script's three cutadapt passes do:
//! 1. adapter-dimer removal (both reads must contain the Illumina adapter to be dropped),
//! 2. quality trim, forward-primer demultiplexing on R1, N-trim, length filter,
//! 3. quality trim, reverse-primer match on R2, N-trim, length filter,
//! and writes the surviving pairs to per-amplicon gzip FASTQs with the same names and contents.
//! It also writes the `SAMPLEsummary` and `AMPLICONsummary` files the QC step reads.

use crate::derep::{Derep, PairTable};
use crate::fastq::{mate_id, GzSink, Reader, Record};
use crate::filter::{filter_pair, FilterParams, PhixIndex};
use crate::store;
use crate::align::{error_rate, BackAligner, PrefixComparer, PrimerMatcher};
use crate::trim::{nextseq_trim, quality_trim, trim_n};
use anyhow::{bail, Context, Result};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

const ADAPTER_R1: &[u8] = b"AGATCGGAAGAGCACACGTCTGAACTCCAGTCAC";
const ADAPTER_R2: &[u8] = b"AGATCGGAAGAGCGTCGTGTAGGGAAAGAGTGT";

pub struct Options {
    pub r1: PathBuf,
    pub r2: PathBuf,
    pub amplicon_info: PathBuf,
    pub out_dir: PathBuf,
    pub min_len: usize,
    pub quality: i32,
    pub nextseq: bool,
    /// cutadapt's `-e`: an error rate below 1, a number of errors from 1 up. Applies to the
    /// dimer adapters and both primers (mismatches only; indels are never allowed).
    pub errors: f64,
    /// If set, also apply DADA2's read filter to each amplicon's pairs, dereplicate them, and
    /// write the store (`<sample>.derep.{bin,tsv}`, see `store.rs`) here.
    pub derep_dir: Option<PathBuf>,
    pub write_fastq: bool,
    pub filter: FilterParams,
}

/// Per-amplicon state for the filter + dereplication output.
#[derive(Default)]
struct AmpliconDerep {
    fwd: Derep,
    rev: Derep,
    pairs: PairTable,
    reads_in: u64,
    reads_out: u64,
}

struct Amplicon {
    name: String,
    fwd: Vec<u8>,
    rev: Vec<u8>,
}

/// Primers as v1.0's `create_primer_files.sh` wrote them, in amplicon-table order.
fn load_amplicons(path: &Path) -> Result<Vec<Amplicon>> {
    let text = fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    load_amplicons_str(&text, &path.display().to_string())
}

fn load_amplicons_str(text: &str, label: &str) -> Result<Vec<Amplicon>> {
    let mut lines = text.lines();
    // The script splits on whitespace (awk default FS), not just tabs.
    let header: Vec<&str> = lines.next().unwrap_or_default().split_whitespace().collect();
    let col = |name: &str| {
        header
            .iter()
            .position(|h| *h == name)
            .with_context(|| format!("{label} has no '{name}' column"))
    };
    let (name_i, fwd_i, rev_i) = (col("target_name")?, col("fwd_primer")?, col("rev_primer")?);
    let norm = |s: &str| -> Vec<u8> {
        // cutadapt uppercases adapters and maps U->T, I->N.
        s.bytes()
            .map(|b| match b.to_ascii_uppercase() {
                b'U' => b'T',
                b'I' => b'N',
                c => c,
            })
            .collect()
    };
    let mut out = Vec::new();
    for line in lines.filter(|l| !l.trim().is_empty()) {
        let f: Vec<&str> = line.split_whitespace().collect();
        let get = |i: usize| f.get(i).copied().unwrap_or_default();
        out.push(Amplicon { name: get(name_i).to_string(), fwd: norm(get(fwd_i)), rev: norm(get(rev_i)) });
    }
    // cutadapt accepts IUPAC codes in adapters and rejects anything else.
    for a in &out {
        for primer in [&a.fwd, &a.rev] {
            if primer.is_empty() {
                bail!("empty primer for {}", a.name);
            }
            if let Some(c) = primer.iter().find(|b| !b"ABCDGHKMNRSTUVWXY".contains(b)) {
                bail!(
                    "primer {} for {} has '{}', which is not a valid IUPAC code (use ABCDGHIKMNRSTUVWXY)",
                    String::from_utf8_lossy(primer),
                    a.name,
                    *c as char
                );
            }
            if primer.iter().all(|&b| b == b'N') {
                bail!("primer for {} is all N", a.name);
            }
        }
    }
    Ok(out)
}

/// A read as a window into its record, so trimming never copies.
#[derive(Clone, Copy)]
struct View {
    start: usize,
    stop: usize,
}

impl View {
    fn whole(r: &Record) -> Self {
        Self { start: 0, stop: r.seq.len() }
    }
    fn len(self) -> usize {
        self.stop - self.start
    }
    fn seq(self, r: &Record) -> &[u8] {
        &r.seq[self.start..self.stop]
    }
    fn qual(self, r: &Record) -> &[u8] {
        &r.qual[self.start..self.stop]
    }
    fn sub(self, (s, e): (usize, usize)) -> Self {
        Self { start: self.start + s, stop: self.start + e }
    }
}

fn quality_trimmed(v: View, r: &Record, quality: i32, nextseq: bool) -> View {
    if nextseq {
        v.sub((0, nextseq_trim(v.seq(r), v.qual(r), quality)))
    } else {
        v.sub(quality_trim(v.qual(r), quality))
    }
}

fn n_trimmed(v: View, r: &Record) -> View {
    v.sub(trim_n(v.seq(r)))
}

/// Reads examined for the quality-encoding check, as in ShortRead's auto-detection.
const QUAL_CHECK_READS: u64 = 10_000;

/// Everything here assumes Phred+33, as cutadapt's `-q` does. DADA2's filterAndTrim would
/// instead auto-detect Phred+64 (min quality character above ':' and max above 'J', ShortRead's
/// rule), so refuse such data rather than filter it differently.
fn check_phred33(min: u8, max: u8) -> Result<()> {
    if min > b':' && max > b'J' {
        bail!(
            "qualities look like Phred+64 (characters '{}' to '{}'); only Phred+33 is supported",
            min as char,
            max as char
        );
    }
    Ok(())
}

/// `basename R1 | sed 's/_R[12].*//'`
pub fn sample_id(r1: &Path) -> String {
    let base = r1.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let b = base.as_bytes();
    let cut = (0..b.len().saturating_sub(2))
        .find(|&i| b[i] == b'_' && b[i + 1] == b'R' && matches!(b[i + 2], b'1' | b'2'));
    match cut {
        Some(i) => base[..i].to_string(),
        None => base,
    }
}

#[derive(Default)]
struct Counts {
    input: u64,
    no_dimers: u64,
    /// Records per amplicon, and records whose quality line starts with '@'.
    amplicon_records: Vec<u64>,
    amplicon_at_quals: Vec<u64>,
}

pub fn run(opts: &Options) -> Result<()> {
    let amplicons = load_amplicons(&opts.amplicon_info)?;
    let fwd_primers: Vec<Vec<u8>> = amplicons.iter().map(|a| a.fwd.clone()).collect();
    let fwd = PrimerMatcher::new(&fwd_primers, opts.errors);
    let dimer = |adapter: &[u8]| BackAligner::new(adapter, error_rate(opts.errors, adapter), 3);
    let (dimer1, dimer2) = (dimer(ADAPTER_R1), dimer(ADAPTER_R2));
    let sample = sample_id(&opts.r1);
    if opts.write_fastq {
        fs::create_dir_all(&opts.out_dir)?;
    }

    // One output pair per distinct amplicon name; with duplicate names the first table entry's
    // file is the one the script's per-amplicon loop and summary would find.
    let mut sink_of: Vec<usize> = Vec::with_capacity(amplicons.len());
    let mut sinks: Vec<Option<(GzSink, GzSink)>> = Vec::new();
    let mut first_of_name: HashMap<&str, usize> = HashMap::new();
    let mut sink_names: Vec<&str> = Vec::new();
    for a in &amplicons {
        let k = *first_of_name.entry(a.name.as_str()).or_insert_with(|| {
            sink_names.push(a.name.as_str());
            let stem = opts.out_dir.join(format!("{}_{}_trimmed", a.name, sample));
            let mk = |r: &str| GzSink::create(PathBuf::from(format!("{}_{r}.fastq.gz", stem.display())));
            sinks.push(if opts.write_fastq {
                Some((mk("R1").expect("create R1"), mk("R2").expect("create R2")))
            } else {
                None
            });
            sinks.len() - 1
        });
        sink_of.push(k);
    }
    // The reverse primer the script uses for an amplicon is the first record with that name.
    let rev_of: Vec<PrefixComparer> = amplicons
        .iter()
        .map(|a| {
            let rev = &amplicons[first_of_name[a.name.as_str()]].rev;
            PrefixComparer::new(rev, error_rate(opts.errors, rev))
        })
        .collect();

    let mut counts = Counts {
        amplicon_records: vec![0; sinks.len()],
        amplicon_at_quals: vec![0; sinks.len()],
        ..Default::default()
    };
    let phix = opts.derep_dir.as_ref().map(|_| PhixIndex::new());
    let mut dereps: Vec<AmpliconDerep> = Vec::new();
    dereps.resize_with(sinks.len(), Default::default);
    let (mut rd1, mut rd2) = (Reader::open(&opts.r1)?, Reader::open(&opts.r2)?);
    let (mut a, mut b) = (Record::default(), Record::default());
    let min = opts.min_len;
    let (mut qual_min, mut qual_max) = (u8::MAX, 0u8);

    loop {
        let (more1, more2) = (rd1.next_into(&mut a)?, rd2.next_into(&mut b)?);
        match (more1, more2) {
            (false, false) => break,
            (true, true) => {}
            _ => bail!("{} and {} have different numbers of reads", opts.r1.display(), opts.r2.display()),
        }
        if mate_id(&a.head) != mate_id(&b.head) {
            bail!(
                "read names differ between mates: {} vs {}",
                String::from_utf8_lossy(&a.head),
                String::from_utf8_lossy(&b.head)
            );
        }
        counts.input += 1;
        if counts.input <= QUAL_CHECK_READS {
            for &q in a.qual.iter().chain(&b.qual) {
                qual_min = qual_min.min(q);
                qual_max = qual_max.max(q);
            }
            if counts.input == QUAL_CHECK_READS {
                check_phred33(qual_min, qual_max)?;
            }
        }

        // Pass 1: dimers. Adapter trimming applies even when the pair is kept.
        let (mut v1, mut v2) = (View::whole(&a), View::whole(&b));
        let c1 = dimer1.cut(v1.seq(&a));
        let c2 = dimer2.cut(v2.seq(&b));
        if let Some(c) = c1 {
            v1 = v1.sub((0, c));
        }
        if let Some(c) = c2 {
            v2 = v2.sub((0, c));
        }
        if v1.len() < min || v2.len() < min {
            continue;
        }
        if c1.is_some() && c2.is_some() {
            continue;
        }
        counts.no_dimers += 1;

        // Pass 2: forward primer on R1.
        v1 = quality_trimmed(v1, &a, opts.quality, opts.nextseq);
        v2 = quality_trimmed(v2, &b, opts.quality, opts.nextseq);
        let hit = fwd.find(v1.seq(&a));
        if let Some((_, removed)) = hit {
            v1 = v1.sub((removed.min(v1.len()), v1.len()));
        }
        v1 = n_trimmed(v1, &a);
        v2 = n_trimmed(v2, &b);
        if v1.len() < min || v2.len() < min {
            continue;
        }
        let Some((i, _)) = hit else { continue };

        // Pass 3: reverse primer on R2 (cutadapt's input1), R1 rides along as the mate.
        v2 = quality_trimmed(v2, &b, opts.quality, opts.nextseq);
        v1 = quality_trimmed(v1, &a, opts.quality, opts.nextseq);
        let rev = &rev_of[i];
        let matched = rev.locate(v2.seq(&b)).is_some();
        if matched {
            v2 = v2.sub((rev.len(), v2.len()));
        }
        v2 = n_trimmed(v2, &b);
        v1 = n_trimmed(v1, &a);
        if v1.len() < min || v2.len() < min || !matched {
            continue;
        }

        let k = sink_of[i];
        if let Some((s1, s2)) = &mut sinks[k] {
            s1.write_record(&a.head, v1.seq(&a), v1.qual(&a))?;
            s2.write_record(&b.head, v2.seq(&b), v2.qual(&b))?;
        }
        counts.amplicon_records[k] += 1;
        if v1.qual(&a).first() == Some(&b'@') {
            counts.amplicon_at_quals[k] += 1;
        }

        if let Some(phix) = &phix {
            let d = &mut dereps[k];
            d.reads_in += 1;
            let (s1, q1, s2, q2) = (v1.seq(&a), v1.qual(&a), v2.seq(&b), v2.qual(&b));
            if let Some((w1, w2)) = filter_pair(s1, q1, s2, q2, &opts.filter, phix) {
                d.reads_out += 1;
                let f = d.fwd.push(&s1[w1.0..w1.1], &q1[w1.0..w1.1]);
                let r = d.rev.push(&s2[w2.0..w2.1], &q2[w2.0..w2.1]);
                d.pairs.push(f, r);
            }
        }
    }

    if counts.input < QUAL_CHECK_READS && counts.input > 0 {
        check_phred33(qual_min, qual_max)?;
    }
    for (s1, s2) in sinks.into_iter().flatten() {
        s1.finish()?;
        s2.finish()?;
    }
    if let Some(dir) = &opts.derep_dir {
        let reads: Vec<store::AmpliconReads> = sink_names
            .iter()
            .zip(&dereps)
            .map(|(name, d)| store::AmpliconReads {
                sample_name: format!("{name}_{sample}_trimmed"),
                reads_in: d.reads_in,
                reads_out: d.reads_out,
                fwd: &d.fwd,
                rev: &d.rev,
                pairs: &d.pairs,
            })
            .collect();
        store::write(dir, &sample, &reads)?;
    }
    write_summaries(&sample, &amplicons, &sink_of, &counts)
}

/// Same lines, order and formatting as v1.0's `cutadapt_process.sh`.
fn write_summaries(
    sample: &str,
    amplicons: &[Amplicon],
    sink_of: &[usize],
    counts: &Counts,
) -> Result<()> {
    // The script counts amplicon reads with `zgrep -c ^@` on the R1 file, which also counts
    // quality lines starting with '@'. Reproduce that number, not the record count.
    let mut amplicon_lines = String::new();
    let mut total = 0u64;
    for (a, &k) in amplicons.iter().zip(sink_of) {
        let n = counts.amplicon_records[k] + counts.amplicon_at_quals[k];
        total += n;
        amplicon_lines.push_str(&format!("{}\t{}\n", a.name, n));
    }
    let dir = std::env::current_dir()?;
    fs::write(dir.join(format!("{sample}.AMPLICONsummary.txt")), amplicon_lines)?;
    fs::write(
        dir.join(format!("{sample}.SAMPLEsummary.txt")),
        format!("Input\t{}\nNo Dimers\t{}\nAmplicons\t{}\n", counts.input, counts.no_dimers, total),
    )?;
    Ok(())
}

/// Options for streaming `demux_to_evidence` (no filesystem I/O).
pub struct StreamOptions {
    pub min_len: usize,
    pub quality: i32,
    pub nextseq: bool,
    pub errors: f64,
    pub filter: FilterParams,
}

impl Default for StreamOptions {
    fn default() -> Self {
        Self {
            min_len: 100,
            quality: 20,
            nextseq: false,
            errors: 0.0,
            filter: FilterParams {
                trim_left: 1,
                trunc_q: 5,
                min_len: 75,
                max_ee: 3.0,
                rm_phix: true,
            },
        }
    }
}

/// Summary statistics produced by `demux_to_evidence`.
pub struct DemuxSummary {
    pub input_pairs: u64,
    pub no_dimers: u64,
    pub amplicon_pairs: u64,
    pub filtered_pairs: u64,
    pub loci_with_reads: usize,
    pub merged_pairs: u64,
    pub dropped_pairs: u64,
}

/// Fused streaming demux + trim + DADA2 filter + derep + Pass-1 pair merging from arbitrary `Read`
/// streams (auto-detecting gzip). Produces the exact same `Vec<LocusEvidence>` as running
/// `teaparty demux --derep-dir` followed by `teaparty call` Pass 1, with zero disk I/O.
pub fn demux_to_evidence(
    r1: Box<dyn std::io::Read>,
    r2: Box<dyn std::io::Read>,
    sample: &str,
    amplicon_info_tsv: &str,
    reference_fasta: Option<&str>,
    opts: &StreamOptions,
) -> Result<(Vec<crate::call::LocusEvidence>, DemuxSummary)> {
    let amplicons = load_amplicons_str(amplicon_info_tsv, "amplicon_info")?;
    let ref_lens: HashMap<String, usize> = match reference_fasta {
        Some(text) => crate::annotate::read_fasta_str(text)
            .into_iter()
            .map(|(name, seq)| (name.split_whitespace().next().unwrap_or("").to_string(), seq.len()))
            .collect(),
        None => HashMap::new(),
    };
    let fwd_primers: Vec<Vec<u8>> = amplicons.iter().map(|a| a.fwd.clone()).collect();
    let fwd = PrimerMatcher::new(&fwd_primers, opts.errors);
    let dimer = |adapter: &[u8]| BackAligner::new(adapter, error_rate(opts.errors, adapter), 3);
    let (dimer1, dimer2) = (dimer(ADAPTER_R1), dimer(ADAPTER_R2));

    let mut sink_of: Vec<usize> = Vec::with_capacity(amplicons.len());
    let mut first_of_name: HashMap<&str, usize> = HashMap::new();
    let mut sink_names: Vec<&str> = Vec::new();
    for a in &amplicons {
        let k = *first_of_name.entry(a.name.as_str()).or_insert_with(|| {
            sink_names.push(a.name.as_str());
            sink_names.len() - 1
        });
        sink_of.push(k);
    }
    let rev_of: Vec<PrefixComparer> = amplicons
        .iter()
        .map(|a| {
            let rev = &amplicons[first_of_name[a.name.as_str()]].rev;
            PrefixComparer::new(rev, error_rate(opts.errors, rev))
        })
        .collect();

    let phix = PhixIndex::new();
    let mut dereps: Vec<AmpliconDerep> = Vec::new();
    dereps.resize_with(sink_names.len(), Default::default);

    let mut rd1 = Reader::from_reader(r1, &format!("{sample}_R1"))?;
    let mut rd2 = Reader::from_reader(r2, &format!("{sample}_R2"))?;
    let (mut a, mut b) = (Record::default(), Record::default());
    let min = opts.min_len;
    let (mut qual_min, mut qual_max) = (u8::MAX, 0u8);
    let (mut input_pairs, mut no_dimers, mut amplicon_pairs, mut filtered_pairs) = (0u64, 0u64, 0u64, 0u64);

    loop {
        let (more1, more2) = (rd1.next_into(&mut a)?, rd2.next_into(&mut b)?);
        match (more1, more2) {
            (false, false) => break,
            (true, true) => {}
            _ => bail!("{sample}: R1 and R2 have different numbers of reads"),
        }
        if mate_id(&a.head) != mate_id(&b.head) {
            bail!(
                "read names differ between mates: {} vs {}",
                String::from_utf8_lossy(&a.head),
                String::from_utf8_lossy(&b.head)
            );
        }
        input_pairs += 1;
        if input_pairs <= QUAL_CHECK_READS {
            for &q in a.qual.iter().chain(&b.qual) {
                qual_min = qual_min.min(q);
                qual_max = qual_max.max(q);
            }
            if input_pairs == QUAL_CHECK_READS {
                check_phred33(qual_min, qual_max)?;
            }
        }

        let (mut v1, mut v2) = (View::whole(&a), View::whole(&b));
        let c1 = dimer1.cut(v1.seq(&a));
        let c2 = dimer2.cut(v2.seq(&b));
        if let Some(c) = c1 {
            v1 = v1.sub((0, c));
        }
        if let Some(c) = c2 {
            v2 = v2.sub((0, c));
        }
        if v1.len() < min || v2.len() < min || (c1.is_some() && c2.is_some()) {
            continue;
        }
        no_dimers += 1;

        v1 = quality_trimmed(v1, &a, opts.quality, opts.nextseq);
        v2 = quality_trimmed(v2, &b, opts.quality, opts.nextseq);
        let hit = fwd.find(v1.seq(&a));
        if let Some((_, removed)) = hit {
            v1 = v1.sub((removed.min(v1.len()), v1.len()));
        }
        v1 = n_trimmed(v1, &a);
        v2 = n_trimmed(v2, &b);
        if v1.len() < min || v2.len() < min {
            continue;
        }
        let Some((i, _)) = hit else { continue };

        v2 = quality_trimmed(v2, &b, opts.quality, opts.nextseq);
        v1 = quality_trimmed(v1, &a, opts.quality, opts.nextseq);
        let rev = &rev_of[i];
        let matched = rev.locate(v2.seq(&b)).is_some();
        if matched {
            v2 = v2.sub((rev.len(), v2.len()));
        }
        v2 = n_trimmed(v2, &b);
        v1 = n_trimmed(v1, &a);
        if v1.len() < min || v2.len() < min || !matched {
            continue;
        }

        let k = sink_of[i];
        amplicon_pairs += 1;
        let d = &mut dereps[k];
        d.reads_in += 1;
        let (s1, q1, s2, q2) = (v1.seq(&a), v1.qual(&a), v2.seq(&b), v2.qual(&b));
        if let Some((w1, w2)) = filter_pair(s1, q1, s2, q2, &opts.filter, &phix) {
            d.reads_out += 1;
            filtered_pairs += 1;
            let f = d.fwd.push(&s1[w1.0..w1.1], &q1[w1.0..w1.1]);
            let r = d.rev.push(&s2[w2.0..w2.1], &q2[w2.0..w2.1]);
            d.pairs.push(f, r);
        }
    }
    if input_pairs < QUAL_CHECK_READS && input_pairs > 0 {
        check_phred33(qual_min, qual_max)?;
    }

    let mut ev = Vec::new();
    let (mut merged_pairs, mut dropped_pairs) = (0u64, 0u64);
    for (name, d) in sink_names.iter().zip(&dereps) {
        if d.reads_out == 0 {
            continue;
        }
        let ar = store::AmpliconReads {
            sample_name: format!("{name}_{sample}_trimmed"),
            reads_in: d.reads_in,
            reads_out: d.reads_out,
            fwd: &d.fwd,
            rev: &d.rev,
            pairs: &d.pairs,
        };
        let stored = store::to_stored(&ar);
        let le = crate::call::evidence(name, &stored, ref_lens.get(*name).copied());
        merged_pairs += le.pairs_in - le.pairs_dropped;
        dropped_pairs += le.pairs_dropped;
        ev.push(le);
    }
    ev.sort_by(|x, y| x.locus.cmp(&y.locus));
    let summary = DemuxSummary {
        input_pairs,
        no_dimers,
        amplicon_pairs,
        filtered_pairs,
        loci_with_reads: ev.len(),
        merged_pairs,
        dropped_pairs,
    };
    Ok((ev, summary))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sample_id_matches_script_sed() {
        assert_eq!(sample_id(Path::new("x/S1_L001_R1_001.fastq.gz")), "S1_L001");
        assert_eq!(sample_id(Path::new("Zanz_MH_07_1A_R1.fastq.gz")), "Zanz_MH_07_1A");
        assert_eq!(sample_id(Path::new("AB_R2.fq")), "AB");
    }
}
