//! `twain demux`: one-pass demultiplexing, trimming, filtering, and (with `--level1-dir`) fused
//! Pass-1 pair merging straight to Level-1 Parquet (`pass1=4`).
//!
//! For each read pair it applies, in order, what mad4hatter v1.0's three cutadapt passes do:
//! 1. adapter-dimer removal (both reads must contain the Illumina adapter to be dropped),
//! 2. quality trim, forward-primer demultiplexing on R1, N-trim, length filter,
//! 3. quality trim, reverse-primer match on R2, N-trim, length filter.
//!
//! By default in fused (`--level1-dir`) or batch (`--manifest`) mode, DADA2 compatibility outputs
//! (`--write-fastq` per-amplicon FASTQs and `--derep-dir` `.derep.{bin,tsv}` stores) are opt-in,
//! skipping intermediate disk I/O and bounding concurrent memory across `-t` worker threads.

use crate::align::{error_rate, BackAligner, PrefixComparer, PrimerMatcher};
use crate::call::LocusEvidence;
use crate::chemistry::{self, ChemistryMode, FastqMetadata};
use crate::derep::{Derep, PairTable};
use crate::fastq::{mate_id, GzSink, Reader, Record};
use crate::filter::{filter_pair_detailed, FilterParams, FilterReject, PhixIndex};
use crate::provenance::{
    self, BuildInfo, DemuxParamsProvenance, FileDigest, FilterProvenance, Level1InputsProvenance,
    Level1Provenance, PROVENANCE_SCHEMA_VERSION,
};
use crate::store;
use crate::trim::{nextseq_trim, quality_trim, trim_n};
use anyhow::{bail, Context, Result};
#[cfg(not(target_arch = "wasm32"))]
use std::collections::BTreeMap;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

const ADAPTER_R1: &[u8] = b"AGATCGGAAGAGCACACGTCTGAACTCCAGTCAC";
const ADAPTER_R2: &[u8] = b"AGATCGGAAGAGCGTCGTGTAGGGAAAGAGTGT";

/// Default cap (MiB) on concurrent compressed R1+R2 bytes in flight across `--manifest` workers.
/// Bounds peak `Derep` RSS even if many deep NovaSeq libraries sit adjacent in a manifest, while
/// keeping all threads saturated on normal libraries.
pub const DEFAULT_MAX_INFLIGHT_MB: u64 = 4096;

/// Exact per-sample read-pair loss funnel through demux, trimming, and `filterAndTrim`.
///
/// Accounting identities (when `filterAndTrim` ran):
/// - `input_pairs == dropped_dimer + no_dimers`
/// - `no_dimers == dropped_no_fwd_primer + dropped_no_rev_primer + dropped_short_after_trim + demuxed_pairs`
/// - `demuxed_pairs == filter_dropped_short + filter_dropped_n + filter_dropped_ee + filter_dropped_phix + filtered_pairs`
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct DemuxStats {
    pub input_pairs: u64,
    pub dropped_dimer: u64,
    pub no_dimers: u64,
    pub dropped_no_fwd_primer: u64,
    pub dropped_no_rev_primer: u64,
    pub dropped_short_after_trim: u64,
    pub demuxed_pairs: u64,
    pub filter_dropped_short: u64,
    pub filter_dropped_n: u64,
    pub filter_dropped_ee: u64,
    pub filter_dropped_phix: u64,
    pub filtered_pairs: u64,
}

pub struct Options {
    pub r1: PathBuf,
    pub r2: PathBuf,
    pub amplicon_info: PathBuf,
    pub reference: Option<PathBuf>,
    pub out_dir: PathBuf,
    pub summary_dir: Option<PathBuf>,
    pub min_len: usize,
    pub quality: i32,
    pub nextseq: bool,
    /// Optional chemistry policy (`Auto`, `TwoColour`, `FourColour`). When `None`, falls back to `nextseq`.
    pub chemistry: Option<ChemistryMode>,
    /// cutadapt's `-e`: an error rate below 1, a number of errors from 1 up. Applies to the
    /// dimer adapters and both primers (mismatches only; indels are never allowed).
    pub errors: f64,
    /// Opt-in DADA2 compatibility: write `<sample>.derep.{bin,tsv}` stores here.
    pub derep_dir: Option<PathBuf>,
    /// Fused Pass 1: write `pass1=4` Level-1 Parquet directly here (no `.derep.{bin,tsv}` needed).
    pub level1_dir: Option<PathBuf>,
    pub run_name: Option<String>,
    /// Opt-in cutadapt/DADA2 compatibility: write per-amplicon `.fastq.gz` files to `out_dir`.
    pub write_fastq: bool,
    pub filter: FilterParams,
}

pub struct BatchOptions {
    pub manifest: PathBuf,
    pub amplicon_info: PathBuf,
    pub reference: Option<PathBuf>,
    pub out_dir: PathBuf,
    pub summary_dir: Option<PathBuf>,
    pub min_len: usize,
    pub quality: i32,
    pub nextseq: bool,
    /// Optional chemistry policy (`Auto`, `TwoColour`, `FourColour`). When `None`, falls back to `nextseq`.
    pub chemistry: Option<ChemistryMode>,
    pub errors: f64,
    /// Opt-in DADA2 compatibility: write `<sample>.derep.{bin,tsv}` stores here.
    pub derep_dir: Option<PathBuf>,
    /// Fused Pass 1: write `pass1=4` Level-1 Parquet directly here.
    pub level1_dir: Option<PathBuf>,
    pub run_name: Option<String>,
    /// Opt-in cutadapt/DADA2 compatibility: write per-amplicon `.fastq.gz` files to `out_dir`.
    pub write_fastq: bool,
    pub filter: FilterParams,
    pub threads: usize,
    /// Cap on concurrent compressed R1+R2 bytes in flight across worker threads (0 = unlimited).
    pub max_inflight_bytes: u64,
}

/// One sample entry parsed from a `--manifest` TSV (`r1\tr2[\tsample_id]`).
struct SampleJob {
    sample: String,
    r1: PathBuf,
    r2: PathBuf,
    #[cfg(not(target_arch = "wasm32"))]
    fastq_bytes: u64,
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

/// Immutable per-panel matchers & reference lengths shared across all worker threads.
struct DemuxContext {
    amplicons: Vec<Amplicon>,
    fwd: PrimerMatcher,
    dimer1: BackAligner,
    dimer2: BackAligner,
    sink_of: Vec<usize>,
    sink_names: Vec<String>,
    rev_of: Vec<PrefixComparer>,
    phix: Option<PhixIndex>,
    ref_lens: HashMap<String, usize>,
}

impl DemuxContext {
    fn from_parts(
        amplicons: Vec<Amplicon>,
        ref_lens: HashMap<String, usize>,
        errors: f64,
        need_derep: bool,
    ) -> Self {
        let fwd_primers: Vec<Vec<u8>> = amplicons.iter().map(|a| a.fwd.clone()).collect();
        let fwd = PrimerMatcher::new(&fwd_primers, errors);
        let dimer = |adapter: &[u8]| BackAligner::new(adapter, error_rate(errors, adapter), 3);
        let (dimer1, dimer2) = (dimer(ADAPTER_R1), dimer(ADAPTER_R2));

        // One output slot per distinct amplicon name; with duplicate names the first table entry's
        // file and reverse primer are what v1.0's loop would find.
        let mut sink_of: Vec<usize> = Vec::with_capacity(amplicons.len());
        let mut first_of_name: HashMap<&str, usize> = HashMap::new();
        let mut sink_names: Vec<String> = Vec::new();
        for a in &amplicons {
            let k = *first_of_name.entry(a.name.as_str()).or_insert_with(|| {
                sink_names.push(a.name.clone());
                sink_names.len() - 1
            });
            sink_of.push(k);
        }
        let rev_of: Vec<PrefixComparer> = amplicons
            .iter()
            .map(|a| {
                let rev = &amplicons[first_of_name[a.name.as_str()]].rev;
                PrefixComparer::new(rev, error_rate(errors, rev))
            })
            .collect();
        let phix = need_derep.then(PhixIndex::new);
        Self { amplicons, fwd, dimer1, dimer2, sink_of, sink_names, rev_of, phix, ref_lens }
    }

    fn build(
        amplicon_info: &Path,
        reference: Option<&Path>,
        errors: f64,
        need_derep: bool,
    ) -> Result<Self> {
        let amplicons = load_amplicons(amplicon_info)?;
        let ref_lens: HashMap<String, usize> = match reference {
            Some(p) => crate::annotate::read_fasta(p)?
                .into_iter()
                .map(|(name, seq)| (name.split_whitespace().next().unwrap_or("").to_string(), seq.len()))
                .collect(),
            None => HashMap::new(),
        };
        Ok(Self::from_parts(amplicons, ref_lens, errors, need_derep))
    }

    fn build_evidence(&self, sample: &str, name: &str, d: &AmpliconDerep) -> LocusEvidence {
        let ar = store::AmpliconReads {
            sample_name: format!("{name}_{sample}_trimmed"),
            reads_in: d.reads_in,
            reads_out: d.reads_out,
            fwd: &d.fwd,
            rev: &d.rev,
            pairs: &d.pairs,
        };
        let stored = store::to_stored(&ar);
        crate::call::evidence(name, &stored, self.ref_lens.get(name).copied())
    }
}

struct SampleConfig<'a> {
    out_dir: &'a Path,
    summary_dir: Option<&'a Path>,
    derep_dir: Option<&'a Path>,
    emit_evidence: bool,
    write_fastq: bool,
    min_len: usize,
    quality: i32,
    chemistry: ChemistryMode,
    filter: &'a FilterParams,
}

fn effective_chemistry(chemistry: Option<ChemistryMode>, nextseq: bool) -> ChemistryMode {
    chemistry.unwrap_or(if nextseq {
        ChemistryMode::TwoColour
    } else {
        ChemistryMode::FourColour
    })
}

/// Peeks read 1 (or up to `PROBE_READS` when `mode == Auto` and the FASTQ header lacks a known
/// instrument prefix) to resolve per-file 2-colour vs. 4-colour chemistry and sequencing run ID,
/// returning the resolved `FastqMetadata` and the buffered pairs to replay before streaming.
fn resolve_pair_stream_chemistry(
    mode: ChemistryMode,
    rd1: &mut Reader,
    rd2: &mut Reader,
    label1: &str,
    label2: &str,
) -> Result<(FastqMetadata, Vec<(Record, Record)>, Option<Vec<u8>>)> {
    let mut a = Record::default();
    let mut b = Record::default();
    let (m1, m2) = (rd1.next_into(&mut a)?, rd2.next_into(&mut b)?);
    match (m1, m2) {
        (false, false) => return Ok((chemistry::resolve_metadata(mode, None, &[]), Vec::new(), None)),
        (true, true) => {}
        _ => bail!("{label1} and {label2} have different numbers of reads"),
    }
    let header = chemistry::parse_header(&a.head);
    let first_run_prefix = chemistry::run_prefix_bytes(&a.head).map(|p| p.to_vec());
    let need_content =
        mode == ChemistryMode::Auto && header.as_ref().and_then(|h| h.is_two_colour).is_none();

    let mut buffered = Vec::with_capacity(if need_content { chemistry::PROBE_READS } else { 1 });
    buffered.push((a, b));

    if !need_content {
        let meta = chemistry::resolve_metadata(mode, header.as_ref(), &[]);
        return Ok((meta, buffered, first_run_prefix));
    }

    while buffered.len() < chemistry::PROBE_READS {
        let mut na = Record::default();
        let mut nb = Record::default();
        let (more1, more2) = (rd1.next_into(&mut na)?, rd2.next_into(&mut nb)?);
        match (more1, more2) {
            (false, false) => break,
            (true, true) => buffered.push((na, nb)),
            _ => bail!("{label1} and {label2} have different numbers of reads"),
        }
    }

    let slices: Vec<(&[u8], &[u8])> = buffered
        .iter()
        .map(|(r1, _)| (r1.seq.as_slice(), r1.qual.as_slice()))
        .collect();
    let meta = chemistry::resolve_metadata(mode, header.as_ref(), &slices);
    Ok((meta, buffered, first_run_prefix))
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

fn validate_sample_id(sample: &str, origin: &str) -> Result<()> {
    if sample.is_empty() {
        bail!("{origin}: empty sample name");
    }
    if sample == "." || sample == ".." || sample.contains("..") || sample.contains('/') || sample.contains('\\') {
        bail!("{origin}: invalid sample name '{sample}' (must not contain path separators or '..')");
    }
    if sample.bytes().any(|b| b < 0x20 || b == 0x7f) {
        bail!("{origin}: invalid sample name '{sample}' (contains control characters)");
    }
    Ok(())
}

/// Parses a tab-separated manifest (`r1_path\tr2_path[\tsample_id]`), skipping blank lines,
/// `#` comments, and an optional header row (`r1`/`r1_path`/`read1`/`fastq_1`), sorted by `sample`
/// ascending. Fails fast if any FASTQ path cannot be stat'd or a sample ID is invalid/duplicated.
fn load_manifest(path: &Path) -> Result<Vec<SampleJob>> {
    let text = fs::read_to_string(path).with_context(|| format!("reading manifest {}", path.display()))?;
    let mut jobs = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (line_no, raw) in text.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() < 2 {
            bail!("{}:{}: expected at least 2 tab-separated columns (r1, r2)", path.display(), line_no + 1);
        }
        if jobs.is_empty()
            && matches!(cols[0].trim().to_ascii_lowercase().as_str(), "r1" | "r1_path" | "read1" | "fastq_1")
            && matches!(cols[1].trim().to_ascii_lowercase().as_str(), "r2" | "r2_path" | "read2" | "fastq_2")
        {
            continue;
        }
        let r1 = PathBuf::from(cols[0].trim());
        let r2 = PathBuf::from(cols[1].trim());
        let origin = format!("{}:{}", path.display(), line_no + 1);
        let sample = cols
            .get(2)
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| sample_id(&r1));
        validate_sample_id(&sample, &origin)?;
        if !seen.insert(sample.clone()) {
            bail!("{origin}: duplicate sample name '{sample}' in manifest");
        }
        let m1 = fs::metadata(&r1)
            .with_context(|| format!("{origin}: missing or unreadable R1 file {}", r1.display()))?;
        let m2 = fs::metadata(&r2)
            .with_context(|| format!("{origin}: missing or unreadable R2 file {}", r2.display()))?;
        #[cfg(not(target_arch = "wasm32"))]
        let fastq_bytes = m1.len().saturating_add(m2.len());
        #[cfg(target_arch = "wasm32")]
        let _ = (m1, m2);
        jobs.push(SampleJob {
            sample,
            r1,
            r2,
            #[cfg(not(target_arch = "wasm32"))]
            fastq_bytes,
        });
    }
    if jobs.is_empty() {
        bail!("manifest {} has no sample rows", path.display());
    }
    jobs.sort_by(|a, b| a.sample.cmp(&b.sample));
    Ok(jobs)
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
    stats: DemuxStats,
    /// Records per amplicon, and records whose quality line starts with '@'.
    amplicon_records: Vec<u64>,
    amplicon_at_quals: Vec<u64>,
}

fn process_sample(
    ctx: &DemuxContext,
    job: &SampleJob,
    cfg: &SampleConfig<'_>,
) -> Result<Option<(Vec<LocusEvidence>, DemuxStats)>> {
    let sample = job.sample.as_str();
    let n_sinks = ctx.sink_names.len();
    let mut sinks: Vec<Option<(GzSink, GzSink)>> = Vec::with_capacity(n_sinks);
    for name in &ctx.sink_names {
        if cfg.write_fastq {
            let stem = cfg.out_dir.join(format!("{name}_{sample}_trimmed"));
            let p1 = PathBuf::from(format!("{}_R1.fastq.gz", stem.display()));
            let p2 = PathBuf::from(format!("{}_R2.fastq.gz", stem.display()));
            let s1 = GzSink::create(p1.clone()).with_context(|| format!("creating {}", p1.display()))?;
            let s2 = GzSink::create(p2.clone()).with_context(|| format!("creating {}", p2.display()))?;
            sinks.push(Some((s1, s2)));
        } else {
            sinks.push(None);
        }
    }

    let mut counts = Counts {
        amplicon_records: vec![0; n_sinks],
        amplicon_at_quals: vec![0; n_sinks],
        ..Default::default()
    };
    let mut dereps: Vec<AmpliconDerep> = Vec::new();
    if ctx.phix.is_some() {
        dereps.resize_with(n_sinks, Default::default);
    }

    let (mut rd1, mut rd2) = (Reader::open(&job.r1)?, Reader::open(&job.r2)?);
    let (mut meta, buffered, first_run_prefix) = resolve_pair_stream_chemistry(
        cfg.chemistry,
        &mut rd1,
        &mut rd2,
        &job.r1.display().to_string(),
        &job.r2.display().to_string(),
    )?;
    let use_nextseq = meta.nextseq_used;
    let mut buffered_iter = buffered.into_iter();
    let (mut a, mut b) = (Record::default(), Record::default());
    let min = cfg.min_len;
    let (mut qual_min, mut qual_max) = (u8::MAX, 0u8);

    loop {
        if let Some((ba, bb)) = buffered_iter.next() {
            a = ba;
            b = bb;
        } else {
            let (more1, more2) = (rd1.next_into(&mut a)?, rd2.next_into(&mut b)?);
            match (more1, more2) {
                (false, false) => break,
                (true, true) => {}
                _ => bail!("{} and {} have different numbers of reads", job.r1.display(), job.r2.display()),
            }
        }
        if !meta.multiple_runs_in_file {
            if let (Some(ref exp), Some(cur)) = (&first_run_prefix, chemistry::run_prefix_bytes(&a.head)) {
                if cur != exp.as_slice() {
                    meta.multiple_runs_in_file = true;
                }
            }
        }
        if mate_id(&a.head) != mate_id(&b.head) {
            bail!(
                "read names differ between mates: {} vs {}",
                String::from_utf8_lossy(&a.head),
                String::from_utf8_lossy(&b.head)
            );
        }
        counts.stats.input_pairs += 1;
        if counts.stats.input_pairs <= QUAL_CHECK_READS {
            for &q in a.qual.iter().chain(&b.qual) {
                qual_min = qual_min.min(q);
                qual_max = qual_max.max(q);
            }
            if counts.stats.input_pairs == QUAL_CHECK_READS {
                check_phred33(qual_min, qual_max)?;
            }
        }

        // Pass 1: dimers. Adapter trimming applies even when the pair is kept.
        let (mut v1, mut v2) = (View::whole(&a), View::whole(&b));
        let c1 = ctx.dimer1.cut(v1.seq(&a));
        let c2 = ctx.dimer2.cut(v2.seq(&b));
        if let Some(c) = c1 {
            v1 = v1.sub((0, c));
        }
        if let Some(c) = c2 {
            v2 = v2.sub((0, c));
        }
        if v1.len() < min || v2.len() < min || (c1.is_some() && c2.is_some()) {
            counts.stats.dropped_dimer += 1;
            continue;
        }
        counts.stats.no_dimers += 1;

        // Pass 2: forward primer on R1.
        v1 = quality_trimmed(v1, &a, cfg.quality, use_nextseq);
        v2 = quality_trimmed(v2, &b, cfg.quality, use_nextseq);
        let hit = ctx.fwd.find(v1.seq(&a));
        if let Some((_, removed)) = hit {
            v1 = v1.sub((removed.min(v1.len()), v1.len()));
        }
        v1 = n_trimmed(v1, &a);
        v2 = n_trimmed(v2, &b);
        if v1.len() < min || v2.len() < min {
            counts.stats.dropped_short_after_trim += 1;
            continue;
        }
        let Some((i, _)) = hit else {
            counts.stats.dropped_no_fwd_primer += 1;
            continue;
        };

        // Pass 3: reverse primer on R2 (cutadapt's input1), R1 rides along as the mate.
        v2 = quality_trimmed(v2, &b, cfg.quality, use_nextseq);
        v1 = quality_trimmed(v1, &a, cfg.quality, use_nextseq);
        let rev = &ctx.rev_of[i];
        let matched = rev.locate(v2.seq(&b)).is_some();
        if matched {
            v2 = v2.sub((rev.len(), v2.len()));
        }
        v2 = n_trimmed(v2, &b);
        v1 = n_trimmed(v1, &a);
        if !matched {
            counts.stats.dropped_no_rev_primer += 1;
            continue;
        }
        if v1.len() < min || v2.len() < min {
            counts.stats.dropped_short_after_trim += 1;
            continue;
        }

        let k = ctx.sink_of[i];
        if let Some((s1, s2)) = &mut sinks[k] {
            s1.write_record(&a.head, v1.seq(&a), v1.qual(&a))?;
            s2.write_record(&b.head, v2.seq(&b), v2.qual(&b))?;
        }
        counts.stats.demuxed_pairs += 1;
        counts.amplicon_records[k] += 1;
        if v1.qual(&a).first() == Some(&b'@') {
            counts.amplicon_at_quals[k] += 1;
        }

        if let Some(phix) = &ctx.phix {
            let d = &mut dereps[k];
            d.reads_in += 1;
            let (s1, q1, s2, q2) = (v1.seq(&a), v1.qual(&a), v2.seq(&b), v2.qual(&b));
            match filter_pair_detailed(s1, q1, s2, q2, cfg.filter, phix) {
                Ok((w1, w2)) => {
                    d.reads_out += 1;
                    counts.stats.filtered_pairs += 1;
                    let f = d.fwd.push(&s1[w1.0..w1.1], &q1[w1.0..w1.1]);
                    let r = d.rev.push(&s2[w2.0..w2.1], &q2[w2.0..w2.1]);
                    d.pairs.push(f, r);
                }
                Err(FilterReject::Short) => counts.stats.filter_dropped_short += 1,
                Err(FilterReject::AmbiguousBase) => counts.stats.filter_dropped_n += 1,
                Err(FilterReject::MaxEe) => counts.stats.filter_dropped_ee += 1,
                Err(FilterReject::Phix) => counts.stats.filter_dropped_phix += 1,
            }
        }
    }

    if counts.stats.input_pairs < QUAL_CHECK_READS && counts.stats.input_pairs > 0 {
        check_phred33(qual_min, qual_max)?;
    }
    for (s1, s2) in sinks.into_iter().flatten() {
        s1.finish()?;
        s2.finish()?;
    }

    let evidence = match (cfg.derep_dir, cfg.emit_evidence) {
        (Some(dir), false) => {
            let iter = ctx.sink_names.iter().zip(dereps).map(|(name, d)| store::OwnedAmpliconReads {
                sample_name: format!("{name}_{sample}_trimmed"),
                reads_in: d.reads_in,
                reads_out: d.reads_out,
                fwd: d.fwd,
                rev: d.rev,
                pairs: d.pairs,
            });
            store::write_iter(dir, sample, iter)?;
            None
        }
        (None, true) => {
            let mut ev = Vec::new();
            for (name, d) in ctx.sink_names.iter().zip(dereps) {
                if d.reads_out == 0 {
                    continue;
                }
                let le = ctx.build_evidence(sample, name, &d);
                drop(d);
                ev.push(le);
            }
            ev.sort_by(|x, y| x.locus.cmp(&y.locus));
            Some((ev, counts.stats))
        }
        (Some(dir), true) => {
            let mut ev = Vec::new();
            let ev_ref = &mut ev;
            let iter = ctx.sink_names.iter().zip(dereps).map(|(name, d)| {
                if d.reads_out > 0 {
                    ev_ref.push(ctx.build_evidence(sample, name, &d));
                }
                store::OwnedAmpliconReads {
                    sample_name: format!("{name}_{sample}_trimmed"),
                    reads_in: d.reads_in,
                    reads_out: d.reads_out,
                    fwd: d.fwd,
                    rev: d.rev,
                    pairs: d.pairs,
                }
            });
            store::write_iter(dir, sample, iter)?;
            ev.sort_by(|x, y| x.locus.cmp(&y.locus));
            Some((ev, counts.stats))
        }
        (None, false) => None,
    };

    if let Some(dir) = cfg.summary_dir {
        write_summaries(dir, sample, &ctx.amplicons, &ctx.sink_of, &counts)?;
    }
    Ok(evidence)
}

fn default_run_name_for_manifest(manifest: &Path) -> String {
    let abs = fs::canonicalize(manifest).unwrap_or_else(|_| manifest.to_path_buf());
    abs.parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .map(str::to_string)
        .unwrap_or_else(|| "run".into())
}

fn build_demux_provenance(
    run: &str,
    source: &str,
    amplicon_info: &Path,
    reference: Option<&Path>,
    params: DemuxParamsProvenance,
) -> Result<Level1Provenance> {
    Ok(Level1Provenance {
        schema_version: PROVENANCE_SCHEMA_VERSION,
        command: "demux".to_string(),
        twain: BuildInfo::current(true),
        run: run.to_string(),
        source: source.to_string(),
        inputs: Level1InputsProvenance {
            amplicon_info: FileDigest::from_path(amplicon_info)?,
            reference: reference.map(FileDigest::from_path).transpose()?,
        },
        params: Some(params),
    })
}

fn demux_params(min_len: usize, quality: i32, nextseq: bool, errors: f64, filter: &FilterParams) -> DemuxParamsProvenance {
    DemuxParamsProvenance { min_len, quality, nextseq, errors, filter: FilterProvenance::from(filter) }
}

pub fn run(opts: &Options) -> Result<()> {
    let need_derep = opts.derep_dir.is_some() || opts.level1_dir.is_some();
    let ctx = DemuxContext::build(&opts.amplicon_info, opts.reference.as_deref(), opts.errors, need_derep)?;
    if opts.write_fastq {
        fs::create_dir_all(&opts.out_dir)?;
    }
    if let Some(dir) = &opts.derep_dir {
        fs::create_dir_all(dir)?;
    }
    let cwd = std::env::current_dir()?;
    let summary_dir = opts.summary_dir.as_deref().unwrap_or(cwd.as_path());
    fs::create_dir_all(summary_dir)?;

    let sample = sample_id(&opts.r1);
    validate_sample_id(&sample, &opts.r1.display().to_string())?;
    let job = SampleJob {
        sample: sample.clone(),
        r1: opts.r1.clone(),
        r2: opts.r2.clone(),
        #[cfg(not(target_arch = "wasm32"))]
        fastq_bytes: 0,
    };

    #[cfg(feature = "native")]
    let mut l1_writer = match &opts.level1_dir {
        Some(dir) => {
            let run = opts
                .run_name
                .as_deref()
                .context("--level1-dir with -1/-2 requires --run-name")?;
            let prov = build_demux_provenance(
                run,
                "fastq_fused",
                &opts.amplicon_info,
                opts.reference.as_deref(),
                demux_params(opts.min_len, opts.quality, opts.nextseq, opts.errors, &opts.filter),
            )?;
            Some(crate::level1::Level1Writer::create(dir, run)?.with_provenance(prov))
        }
        None => None,
    };
    #[cfg(not(feature = "native"))]
    if opts.level1_dir.is_some() {
        bail!("--level1-dir requires the `native` feature (Parquet support)");
    }

    let cfg = SampleConfig {
        out_dir: &opts.out_dir,
        summary_dir: Some(summary_dir),
        derep_dir: opts.derep_dir.as_deref(),
        emit_evidence: opts.level1_dir.is_some(),
        write_fastq: opts.write_fastq,
        min_len: opts.min_len,
        quality: opts.quality,
        chemistry: effective_chemistry(opts.chemistry, opts.nextseq),
        filter: &opts.filter,
    };
    let out = process_sample(&ctx, &job, &cfg).with_context(|| format!("sample {sample}"))?;

    #[cfg(feature = "native")]
    if let (Some(mut w), Some((ev, stats))) = (l1_writer.take(), out) {
        w.write_sample_with_stats(&sample, &ev, Some(stats))?;
        w.finish()?;
    }
    #[cfg(not(feature = "native"))]
    let _ = out;
    if let Some(dir) = &opts.derep_dir {
        let run_label = opts.run_name.as_deref().unwrap_or(&sample);
        let prov = build_demux_provenance(
            run_label,
            "fastq_derep",
            &opts.amplicon_info,
            opts.reference.as_deref(),
            demux_params(opts.min_len, opts.quality, opts.nextseq, opts.errors, &opts.filter),
        )?;
        provenance::write_json(&dir.join(format!("{sample}.provenance.json")), &prov)?;
    }
    Ok(())
}

/// Multi-sample parallel demux and fused Pass-1 (`FASTQ -> pass1=4 Level-1 Parquet`).
///
/// Shares read-only primer matchers, phiX index, and reference lengths across `-t` worker threads,
/// bounds concurrent compressed FASTQ bytes in flight (`max_inflight_bytes`) to avoid RAM spikes
/// when many deep libraries sit adjacent, and streams completed samples in sorted order straight
/// into `Level1Writer` without writing intermediate FASTQs or `.derep.{bin,tsv}` stores unless
/// opted in.
pub fn run_batch(opts: &BatchOptions) -> Result<()> {
    if opts.level1_dir.is_none() && opts.derep_dir.is_none() && !opts.write_fastq && opts.summary_dir.is_none() {
        bail!("--manifest requires at least one output (--level1-dir, --derep-dir, --write-fastq, or --summary-dir)");
    }
    #[cfg(not(feature = "native"))]
    if opts.level1_dir.is_some() {
        bail!("--level1-dir requires the `native` feature (Parquet support)");
    }

    let jobs = load_manifest(&opts.manifest)?;
    let need_derep = opts.derep_dir.is_some() || opts.level1_dir.is_some();
    let ctx = DemuxContext::build(&opts.amplicon_info, opts.reference.as_deref(), opts.errors, need_derep)?;
    if opts.write_fastq {
        fs::create_dir_all(&opts.out_dir)?;
    }
    if let Some(dir) = &opts.derep_dir {
        fs::create_dir_all(dir)?;
    }
    if let Some(dir) = &opts.summary_dir {
        fs::create_dir_all(dir)?;
    }

    let batch_run = opts
        .run_name
        .clone()
        .unwrap_or_else(|| default_run_name_for_manifest(&opts.manifest));

    #[cfg(feature = "native")]
    let mut l1_writer = match &opts.level1_dir {
        Some(dir) => {
            let prov = build_demux_provenance(
                &batch_run,
                "fastq_fused",
                &opts.amplicon_info,
                opts.reference.as_deref(),
                demux_params(opts.min_len, opts.quality, opts.nextseq, opts.errors, &opts.filter),
            )?;
            Some(crate::level1::Level1Writer::create(dir, &batch_run)?.with_provenance(prov))
        }
        None => None,
    };

    let cfg = SampleConfig {
        out_dir: &opts.out_dir,
        summary_dir: opts.summary_dir.as_deref(),
        derep_dir: opts.derep_dir.as_deref(),
        emit_evidence: opts.level1_dir.is_some(),
        write_fastq: opts.write_fastq,
        min_len: opts.min_len,
        quality: opts.quality,
        chemistry: effective_chemistry(opts.chemistry, opts.nextseq),
        filter: &opts.filter,
    };

    #[cfg(not(target_arch = "wasm32"))]
    {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Condvar, Mutex};

        let threads = opts.threads.max(1).min(jobs.len().max(1));
        if threads == 1 {
            for job in &jobs {
                let out = process_sample(&ctx, job, &cfg)
                    .with_context(|| format!("sample {}", job.sample))?;
                #[cfg(feature = "native")]
                if let (Some(w), Some((ev, stats))) = (&mut l1_writer, out) {
                    w.write_sample_with_stats(&job.sample, &ev, Some(stats))?;
                }
                #[cfg(not(feature = "native"))]
                let _ = out;
            }
        } else {
            type SampleOut = Option<(Vec<LocusEvidence>, DemuxStats)>;
            let max_in_flight = (threads * 2).max(4);
            let max_bytes = opts.max_inflight_bytes;
            let next_idx = AtomicUsize::new(0);
            struct Shared {
                next_to_write: usize,
                active_workers: usize,
                active_fastq_bytes: u64,
                ready: BTreeMap<usize, Result<SampleOut>>,
                abort: bool,
            }
            struct AbortGuard<'a>(&'a Mutex<Shared>, &'a Condvar);
            impl Drop for AbortGuard<'_> {
                fn drop(&mut self) {
                    let mut st = self.0.lock().unwrap_or_else(|e| e.into_inner());
                    st.abort = true;
                    self.1.notify_all();
                }
            }
            struct WorkerGuard<'a> {
                shared: &'a Mutex<Shared>,
                cv_space: &'a Condvar,
                cv_ready: &'a Condvar,
                normal_exit: bool,
            }
            impl Drop for WorkerGuard<'_> {
                fn drop(&mut self) {
                    if !self.normal_exit {
                        let mut st = self.shared.lock().unwrap_or_else(|e| e.into_inner());
                        st.abort = true;
                        self.cv_space.notify_all();
                        self.cv_ready.notify_all();
                    }
                }
            }
            struct ActiveGuard<'a> {
                shared: &'a Mutex<Shared>,
                cv_space: &'a Condvar,
                bytes: u64,
            }
            impl Drop for ActiveGuard<'_> {
                fn drop(&mut self) {
                    let mut st = self.shared.lock().unwrap_or_else(|e| e.into_inner());
                    st.active_workers = st.active_workers.saturating_sub(1);
                    st.active_fastq_bytes = st.active_fastq_bytes.saturating_sub(self.bytes);
                    self.cv_space.notify_all();
                }
            }

            let shared = Mutex::new(Shared {
                next_to_write: 0,
                active_workers: 0,
                active_fastq_bytes: 0,
                ready: BTreeMap::new(),
                abort: false,
            });
            let cv_space = Condvar::new();
            let cv_ready = Condvar::new();

            std::thread::scope(|scope| -> Result<()> {
                for _ in 0..threads {
                    let (jobs, ctx, cfg, next_idx, shared, cv_space, cv_ready) =
                        (&jobs, &ctx, &cfg, &next_idx, &shared, &cv_space, &cv_ready);
                    scope.spawn(move || {
                        let mut wg = WorkerGuard { shared, cv_space, cv_ready, normal_exit: false };
                        loop {
                            let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                            if idx >= jobs.len() {
                                break;
                            }
                            let sample_bytes = jobs[idx].fastq_bytes;
                            {
                                let mut st = shared.lock().unwrap_or_else(|e| e.into_inner());
                                // `idx == st.next_to_write` always bypasses the byte cap so the head of
                                // the ordered drain can never starve or deadlock.
                                while !st.abort
                                    && (idx >= st.next_to_write + max_in_flight
                                        || (max_bytes > 0
                                            && st.active_workers > 0
                                            && idx > st.next_to_write
                                            && st.active_fastq_bytes.saturating_add(sample_bytes) > max_bytes))
                                {
                                    st = cv_space.wait(st).unwrap_or_else(|e| e.into_inner());
                                }
                                if st.abort {
                                    break;
                                }
                                st.active_workers += 1;
                                st.active_fastq_bytes = st.active_fastq_bytes.saturating_add(sample_bytes);
                            }

                            let res = {
                                let _active = ActiveGuard { shared, cv_space, bytes: sample_bytes };
                                match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                                    process_sample(ctx, &jobs[idx], cfg)
                                        .with_context(|| format!("sample {}", jobs[idx].sample))
                                })) {
                                    Ok(r) => r,
                                    Err(payload) => {
                                        let msg = payload
                                            .downcast_ref::<&str>()
                                            .copied()
                                            .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
                                            .unwrap_or("unknown panic");
                                        Err(anyhow::anyhow!("worker panicked on sample {}: {msg}", jobs[idx].sample))
                                    }
                                }
                            };

                            let mut st = shared.lock().unwrap_or_else(|e| e.into_inner());
                            if st.abort {
                                break;
                            }
                            let is_err = res.is_err();
                            st.ready.insert(idx, res);
                            if is_err {
                                st.abort = true;
                                cv_space.notify_all();
                            }
                            cv_ready.notify_one();
                            if is_err {
                                break;
                            }
                        }
                        wg.normal_exit = true;
                    });
                }

                let _guard = AbortGuard(&shared, &cv_space);
                let mut err: Option<anyhow::Error> = None;
                for expected in 0..jobs.len() {
                    let res = {
                        let mut st = shared.lock().unwrap_or_else(|e| e.into_inner());
                        while !st.ready.contains_key(&expected) && !st.abort {
                            st = cv_ready.wait(st).unwrap_or_else(|e| e.into_inner());
                        }
                        if st.abort {
                            let worker_err = st
                                .ready
                                .values()
                                .find_map(|r| r.as_ref().err().map(|e| anyhow::anyhow!("{e:#}")))
                                .unwrap_or_else(|| anyhow::anyhow!("demux worker aborted unexpectedly"));
                            Err(worker_err)
                        } else if let Some(item) = st.ready.remove(&expected) {
                            st.next_to_write = expected + 1;
                            cv_space.notify_all();
                            item
                        } else {
                            Err(anyhow::anyhow!("demux worker aborted unexpectedly"))
                        }
                    };
                    let step = res.and_then(|out| {
                        #[cfg(feature = "native")]
                        if let (Some(w), Some((ev, stats))) = (&mut l1_writer, out) {
                            w.write_sample_with_stats(&jobs[expected].sample, &ev, Some(stats))?;
                        }
                        #[cfg(not(feature = "native"))]
                        let _ = out;
                        Ok(())
                    });
                    if let Err(e) = step {
                        let mut st = shared.lock().unwrap_or_else(|e| e.into_inner());
                        st.abort = true;
                        cv_space.notify_all();
                        err = Some(e);
                        break;
                    }
                }
                match err {
                    Some(e) => Err(e),
                    None => Ok(()),
                }
            })?;
        }
    }
    #[cfg(target_arch = "wasm32")]
    {
        for job in &jobs {
            let _ = process_sample(&ctx, job, &cfg)
                .with_context(|| format!("sample {}", job.sample))?;
        }
    }

    #[cfg(feature = "native")]
    if let Some(w) = l1_writer {
        w.finish()?;
    }
    if let Some(dir) = &opts.derep_dir {
        let prov = build_demux_provenance(
            &batch_run,
            "fastq_derep",
            &opts.amplicon_info,
            opts.reference.as_deref(),
            demux_params(opts.min_len, opts.quality, opts.nextseq, opts.errors, &opts.filter),
        )?;
        provenance::write_json(&dir.join("demux.provenance.json"), &prov)?;
    }
    Ok(())
}

/// Same lines, order and formatting as v1.0's `cutadapt_process.sh`.
fn write_summaries(
    dir: &Path,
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
    let amp_path = dir.join(format!("{sample}.AMPLICONsummary.txt"));
    fs::write(&amp_path, amplicon_lines).with_context(|| format!("writing {}", amp_path.display()))?;
    let sample_path = dir.join(format!("{sample}.SAMPLEsummary.txt"));
    fs::write(
        &sample_path,
        format!("Input\t{}\nNo Dimers\t{}\nAmplicons\t{}\n", counts.stats.input_pairs, counts.stats.no_dimers, total),
    )
    .with_context(|| format!("writing {}", sample_path.display()))?;
    Ok(())
}

/// Options for streaming `demux_to_evidence` (no filesystem I/O).
pub struct StreamOptions {
    pub min_len: usize,
    pub quality: i32,
    pub nextseq: bool,
    /// Optional chemistry policy (`Auto`, `TwoColour`, `FourColour`). When `None`, falls back to `nextseq`.
    pub chemistry: Option<ChemistryMode>,
    pub errors: f64,
    pub filter: FilterParams,
}

impl Default for StreamOptions {
    fn default() -> Self {
        Self {
            min_len: 100,
            quality: 20,
            nextseq: false,
            chemistry: None,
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
    pub stats: DemuxStats,
    pub meta: FastqMetadata,
}

/// Fused streaming demux + trim + DADA2 filter + derep + Pass-1 pair merging from arbitrary `Read`
/// streams (auto-detecting gzip). Produces the exact same `Vec<LocusEvidence>` as running
/// `twain demux --derep-dir` followed by `twain call` Pass 1, with zero disk I/O.
pub fn demux_to_evidence(
    r1: Box<dyn std::io::Read>,
    r2: Box<dyn std::io::Read>,
    sample: &str,
    amplicon_info_tsv: &str,
    reference_fasta: Option<&str>,
    opts: &StreamOptions,
) -> Result<(Vec<LocusEvidence>, DemuxSummary)> {
    let amplicons = load_amplicons_str(amplicon_info_tsv, "amplicon_info")?;
    let ref_lens: HashMap<String, usize> = match reference_fasta {
        Some(text) => crate::annotate::read_fasta_str(text)
            .into_iter()
            .map(|(name, seq)| (name.split_whitespace().next().unwrap_or("").to_string(), seq.len()))
            .collect(),
        None => HashMap::new(),
    };
    let ctx = DemuxContext::from_parts(amplicons, ref_lens, opts.errors, true);
    let phix = ctx.phix.as_ref().expect("phix built when need_derep = true");
    let mut dereps: Vec<AmpliconDerep> = Vec::new();
    dereps.resize_with(ctx.sink_names.len(), Default::default);

    let mut rd1 = Reader::from_reader(r1, &format!("{sample}_R1"))?;
    let mut rd2 = Reader::from_reader(r2, &format!("{sample}_R2"))?;
    let mode = effective_chemistry(opts.chemistry, opts.nextseq);
    let (mut meta, buffered, first_run_prefix) = resolve_pair_stream_chemistry(
        mode,
        &mut rd1,
        &mut rd2,
        &format!("{sample}_R1"),
        &format!("{sample}_R2"),
    )?;
    let use_nextseq = meta.nextseq_used;
    let mut buffered_iter = buffered.into_iter();
    let (mut a, mut b) = (Record::default(), Record::default());
    let min = opts.min_len;
    let (mut qual_min, mut qual_max) = (u8::MAX, 0u8);
    let mut stats = DemuxStats::default();

    loop {
        if let Some((ba, bb)) = buffered_iter.next() {
            a = ba;
            b = bb;
        } else {
            let (more1, more2) = (rd1.next_into(&mut a)?, rd2.next_into(&mut b)?);
            match (more1, more2) {
                (false, false) => break,
                (true, true) => {}
                _ => bail!("{sample}: R1 and R2 have different numbers of reads"),
            }
        }
        if !meta.multiple_runs_in_file {
            if let (Some(ref exp), Some(cur)) = (&first_run_prefix, chemistry::run_prefix_bytes(&a.head)) {
                if cur != exp.as_slice() {
                    meta.multiple_runs_in_file = true;
                }
            }
        }
        if mate_id(&a.head) != mate_id(&b.head) {
            bail!(
                "read names differ between mates: {} vs {}",
                String::from_utf8_lossy(&a.head),
                String::from_utf8_lossy(&b.head)
            );
        }
        stats.input_pairs += 1;
        if stats.input_pairs <= QUAL_CHECK_READS {
            for &q in a.qual.iter().chain(&b.qual) {
                qual_min = qual_min.min(q);
                qual_max = qual_max.max(q);
            }
            if stats.input_pairs == QUAL_CHECK_READS {
                check_phred33(qual_min, qual_max)?;
            }
        }

        let (mut v1, mut v2) = (View::whole(&a), View::whole(&b));
        let c1 = ctx.dimer1.cut(v1.seq(&a));
        let c2 = ctx.dimer2.cut(v2.seq(&b));
        if let Some(c) = c1 {
            v1 = v1.sub((0, c));
        }
        if let Some(c) = c2 {
            v2 = v2.sub((0, c));
        }
        if v1.len() < min || v2.len() < min || (c1.is_some() && c2.is_some()) {
            stats.dropped_dimer += 1;
            continue;
        }
        stats.no_dimers += 1;

        v1 = quality_trimmed(v1, &a, opts.quality, use_nextseq);
        v2 = quality_trimmed(v2, &b, opts.quality, use_nextseq);
        let hit = ctx.fwd.find(v1.seq(&a));
        if let Some((_, removed)) = hit {
            v1 = v1.sub((removed.min(v1.len()), v1.len()));
        }
        v1 = n_trimmed(v1, &a);
        v2 = n_trimmed(v2, &b);
        if v1.len() < min || v2.len() < min {
            stats.dropped_short_after_trim += 1;
            continue;
        }
        let Some((i, _)) = hit else {
            stats.dropped_no_fwd_primer += 1;
            continue;
        };

        v2 = quality_trimmed(v2, &b, opts.quality, use_nextseq);
        v1 = quality_trimmed(v1, &a, opts.quality, use_nextseq);
        let rev = &ctx.rev_of[i];
        let matched = rev.locate(v2.seq(&b)).is_some();
        if matched {
            v2 = v2.sub((rev.len(), v2.len()));
        }
        v2 = n_trimmed(v2, &b);
        v1 = n_trimmed(v1, &a);
        if !matched {
            stats.dropped_no_rev_primer += 1;
            continue;
        }
        if v1.len() < min || v2.len() < min {
            stats.dropped_short_after_trim += 1;
            continue;
        }

        let k = ctx.sink_of[i];
        stats.demuxed_pairs += 1;
        let d = &mut dereps[k];
        d.reads_in += 1;
        let (s1, q1, s2, q2) = (v1.seq(&a), v1.qual(&a), v2.seq(&b), v2.qual(&b));
        match filter_pair_detailed(s1, q1, s2, q2, &opts.filter, phix) {
            Ok((w1, w2)) => {
                d.reads_out += 1;
                stats.filtered_pairs += 1;
                let f = d.fwd.push(&s1[w1.0..w1.1], &q1[w1.0..w1.1]);
                let r = d.rev.push(&s2[w2.0..w2.1], &q2[w2.0..w2.1]);
                d.pairs.push(f, r);
            }
            Err(FilterReject::Short) => stats.filter_dropped_short += 1,
            Err(FilterReject::AmbiguousBase) => stats.filter_dropped_n += 1,
            Err(FilterReject::MaxEe) => stats.filter_dropped_ee += 1,
            Err(FilterReject::Phix) => stats.filter_dropped_phix += 1,
        }
    }
    if stats.input_pairs < QUAL_CHECK_READS && stats.input_pairs > 0 {
        check_phred33(qual_min, qual_max)?;
    }

    let mut ev = Vec::new();
    let (mut merged_pairs, mut dropped_pairs) = (0u64, 0u64);
    for (name, d) in ctx.sink_names.iter().zip(dereps) {
        if d.reads_out == 0 {
            continue;
        }
        let le = ctx.build_evidence(sample, name, &d);
        drop(d);
        merged_pairs += le.pairs_in - le.pairs_dropped;
        dropped_pairs += le.pairs_dropped;
        ev.push(le);
    }
    ev.sort_by(|x, y| x.locus.cmp(&y.locus));
    let summary = DemuxSummary {
        input_pairs: stats.input_pairs,
        no_dimers: stats.no_dimers,
        amplicon_pairs: stats.demuxed_pairs,
        filtered_pairs: stats.filtered_pairs,
        loci_with_reads: ev.len(),
        merged_pairs,
        dropped_pairs,
        stats,
        meta,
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

    #[test]
    fn manifest_parses_header_comments_sorts_and_validates() {
        let dir = std::env::temp_dir().join(format!("twain_manifest_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let s1_r1 = dir.join("S1_R1.fastq.gz");
        let s1_r2 = dir.join("S1_R2.fastq.gz");
        let s2_r1 = dir.join("S2_R1.fastq.gz");
        let s2_r2 = dir.join("S2_R2.fastq.gz");
        for f in [&s1_r1, &s1_r2, &s2_r1, &s2_r2] {
            fs::write(f, b"").unwrap();
        }
        let p = dir.join("pairs.tsv");
        fs::write(
            &p,
            format!(
                "# comment\nfastq_1\tfastq_2\n{}\t{}\n\n{}\t{}\tCUSTOM_S0\n",
                s2_r1.display(),
                s2_r2.display(),
                s1_r1.display(),
                s1_r2.display()
            ),
        )
        .unwrap();
        let jobs = load_manifest(&p).unwrap();
        assert_eq!(jobs.len(), 2);
        assert_eq!(jobs[0].sample, "CUSTOM_S0");
        assert_eq!(jobs[1].sample, "S2");

        // Duplicate sample names must error cleanly
        let dup = dir.join("dup.tsv");
        fs::write(
            &dup,
            format!("{}\t{}\tDUP\n{}\t{}\tDUP\n", s1_r1.display(), s1_r2.display(), s2_r1.display(), s2_r2.display()),
        )
        .unwrap();
        assert!(load_manifest(&dup).is_err());

        // Missing FASTQ files must fail fast
        let missing = dir.join("missing.tsv");
        fs::write(&missing, format!("{}\t{}\n", dir.join("nope_R1.fq.gz").display(), s1_r2.display())).unwrap();
        assert!(load_manifest(&missing).is_err());

        // Path-traversal / separator sample IDs must be rejected
        let bad_id = dir.join("bad_id.tsv");
        fs::write(&bad_id, format!("{}\t{}\t../escape\n", s1_r1.display(), s1_r2.display())).unwrap();
        assert!(load_manifest(&bad_id).is_err());
        fs::write(&bad_id, format!("{}\t{}\tsub/dir\n", s1_r1.display(), s1_r2.display())).unwrap();
        assert!(load_manifest(&bad_id).is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
