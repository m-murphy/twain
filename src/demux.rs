//! `twain demux`: native paired-read preprocessing, dereplication and (with `--level1-dir`) fused
//! Pass 1 straight to Level-1 Parquet (`pass1=5`).
//!
//! Each read pair goes through `preprocess_pair`, in order:
//! 1. joint primer-pair match: the forward primer at R1's 5′ end and the reverse primer at R2's
//!    5′ end, with up to `--primer-errors` mismatches each (`primers::PairMatcher`);
//! 2. read-through trim & primer-dimer screen: each mate is scanned for the opposite primer's
//!    reverse complement (`trim::readthrough_cut_with_primer`, covering both blunt/short-filler
//!    and 3′-overlapping primer-dimers). Pairs where read-through collapses either mate below
//!    `--min-len` (both same-target `Fᵢ + Rᵢ` and cross-target `Fᵢ + Rⱼ` heterodimers) are
//!    dropped as `dropped_primer_dimer`;
//! 3. one 3′ quality trim per mate (2-colour poly-G aware or 4-colour, resolved per file from
//!    `--chemistry`), then N-end trim;
//! 4. a per-mate `--min-len` gate, then the phiX screen (unless `--keep-phix`).
//!
//! Survivors are dereplicated per target. Internal `N`s are kept: Pass 1 resolves them from the
//! other mate or drops the pair, and filters by overlap-aware expected errors (`--max-ee`).
//!
//! One read loop (`demux_pairs`) serves the file path (`process_sample`) and the WASM stream path
//! (`demux_to_evidence`), so CLI and browser runs give byte-identical evidence.

use crate::call::{self, LocusEvidence, Pass1Params, Pass1Totals};
use crate::chemistry::{self, ChemistryMode, FastqMetadata};
use crate::derep::{Derep, PairTable};
use crate::fastq::{Reader, Record};
use crate::filter::PhixIndex;
use crate::iupac;
use crate::pairs::{FastqPairSource, PairSource};
use crate::panel::Panel;
use crate::primers::{MatchScratch, PairMatch, PairMatcher, PrimerErrors};
use crate::provenance::{
    self, BuildInfo, DemuxParamsProvenance, FileDigest, Level1InputsProvenance, Level1Provenance,
    Pass1ParamsProvenance, PROVENANCE_SCHEMA_VERSION,
};
use crate::store;
use crate::trim::{has_readthrough_before, nextseq_trim, quality_trim, readthrough_cut_with_primer, trim_n};
use anyhow::{bail, Context, Result};
#[cfg(not(target_arch = "wasm32"))]
use std::collections::BTreeMap;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

/// Default per-mate length gate after trimming (`--min-len`).
pub const DEFAULT_MIN_LEN: usize = 50;
/// Default 3′ quality-trim cutoff (`--quality`).
pub const DEFAULT_QUALITY: i32 = 20;
/// Highest Phred score representable in Phred+33 FASTQ (`'~'`).
const MAX_PHRED: i32 = 93;

/// Default cap (MiB) on concurrent compressed R1+R2 bytes in flight across `--manifest` workers.
/// Bounds peak `Derep` RSS even if many deep NovaSeq libraries sit adjacent in a manifest, while
/// keeping all threads saturated on normal libraries.
pub const DEFAULT_MAX_INFLIGHT_MB: u64 = 4096;

/// Resolved preprocessing parameters, shared by the CLI and WASM.
#[derive(Clone, Debug, PartialEq)]
pub struct PreprocessParams {
    pub chemistry: ChemistryMode,
    pub primer_errors: PrimerErrors,
    /// 3′ quality-trim cutoff.
    pub quality: i32,
    /// Per-mate length gate after trimming.
    pub min_len: usize,
    /// Drop pairs where either mate matches the phiX genome.
    pub rm_phix: bool,
    /// Pass-1 cap; applied when demux runs Pass 1 fused (`--level1-dir`, WASM).
    pub max_ee: f64,
}

impl Default for PreprocessParams {
    fn default() -> Self {
        Self {
            chemistry: ChemistryMode::Auto,
            primer_errors: PrimerErrors::default(),
            quality: DEFAULT_QUALITY,
            min_len: DEFAULT_MIN_LEN,
            rm_phix: true,
            max_ee: call::DEFAULT_MAX_EE,
        }
    }
}

impl PreprocessParams {
    /// The checks the CLI applies to `--quality`, `--min-len` and `--max-ee`.
    pub fn validate(&self) -> Result<()> {
        if !(0..=MAX_PHRED).contains(&self.quality) {
            bail!("--quality must be between 0 and {MAX_PHRED}");
        }
        if self.min_len == 0 {
            bail!("--min-len must be at least 1");
        }
        call::validate_max_ee(self.max_ee)?;
        Ok(())
    }
}

/// Exact per-sample read-pair loss funnel through demux. Identities:
/// - `input_pairs == dropped_no_fwd_primer + dropped_no_rev_primer + dropped_mismatched_primers
///   + dropped_ambiguous_primer + dropped_primer_dimer + demuxed_pairs`
/// - `demuxed_pairs == dropped_short + dropped_phix + filtered_pairs`
/// - `trimmed_readthrough <= demuxed_pairs` (not exclusive with the drops)
///
/// Notes:
/// - `dropped_primer_dimer` is a lower bound: primer-dimers whose opposite primer contains more
///   mismatches than `--primer-errors` (including read `N`s against non-`N` primer bases) are not
///   recognized as read-through and instead fall through to `dropped_short` or `dropped_mismatched_primers`.
/// - Primer-dimers exit before `demuxed_pairs`, so neither `trimmed_readthrough` nor per-amplicon
///   derep `reads_in` counts them.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct DemuxStats {
    pub input_pairs: u64,
    pub dropped_no_fwd_primer: u64,
    pub dropped_no_rev_primer: u64,
    pub dropped_mismatched_primers: u64,
    pub dropped_ambiguous_primer: u64,
    pub dropped_primer_dimer: u64,
    pub demuxed_pairs: u64,
    pub trimmed_readthrough: u64,
    pub dropped_short: u64,
    pub dropped_phix: u64,
    pub filtered_pairs: u64,
}

impl DemuxStats {
    /// Both funnel identities and `trimmed_readthrough <= demuxed_pairs`.
    pub fn is_consistent(&self) -> bool {
        self.input_pairs
            == self.dropped_no_fwd_primer
                + self.dropped_no_rev_primer
                + self.dropped_mismatched_primers
                + self.dropped_ambiguous_primer
                + self.dropped_primer_dimer
                + self.demuxed_pairs
            && self.demuxed_pairs == self.dropped_short + self.dropped_phix + self.filtered_pairs
            && self.trimmed_readthrough <= self.demuxed_pairs
    }
}

/// Everything demux knows about one sample's FASTQs.
#[derive(Debug, Clone, PartialEq)]
pub struct SampleDemux {
    pub stats: DemuxStats,
    pub meta: FastqMetadata,
}

/// Where `twain demux` reads one sample's pairs from.
pub enum Input {
    /// Paired FASTQs; the sample name comes from R1's file name.
    Fastq { r1: PathBuf, r2: PathBuf },
    /// An unaligned paired-end `.sra`; the sample name defaults to the file name without `.sra`.
    Sra { path: PathBuf, sample: Option<String> },
}

pub struct Options {
    pub input: Input,
    pub amplicon_info: PathBuf,
    pub reference: Option<PathBuf>,
    /// Write `<sample>.derep.{bin,tsv}` stores here (for `twain call --derep-dir` or DADA2).
    pub derep_dir: Option<PathBuf>,
    /// Fused Pass 1: write `pass1=5` Level-1 Parquet here.
    pub level1_dir: Option<PathBuf>,
    pub run_name: Option<String>,
    pub params: PreprocessParams,
}

pub struct BatchOptions {
    pub manifest: PathBuf,
    pub amplicon_info: PathBuf,
    pub reference: Option<PathBuf>,
    pub derep_dir: Option<PathBuf>,
    pub level1_dir: Option<PathBuf>,
    pub run_name: Option<String>,
    pub params: PreprocessParams,
    pub threads: usize,
    /// Cap on concurrent compressed R1+R2 bytes in flight across worker threads (0 = unlimited).
    pub max_inflight_bytes: u64,
}

/// WASM/stream result.
#[derive(Debug, Clone, PartialEq)]
pub struct DemuxSummary {
    pub demux: SampleDemux,
    pub pass1: Pass1Totals,
}

/// One sample entry parsed from a `--manifest` TSV (`r1\tr2[\tsample_id]`).
struct SampleJob {
    sample: String,
    r1: PathBuf,
    r2: PathBuf,
    #[cfg(not(target_arch = "wasm32"))]
    fastq_bytes: u64,
}

/// Per-target dereplication state.
#[derive(Default)]
struct AmpliconDerep {
    fwd: Derep,
    rev: Derep,
    pairs: PairTable,
    /// Pairs assigned to the target by the primer match.
    reads_in: u64,
    /// Of those, pairs that passed the length gate and phiX screen.
    reads_out: u64,
}

/// Immutable per-panel state shared across all worker threads.
struct DemuxContext {
    panel: Panel,
    matcher: PairMatcher,
    /// `iupac::revcomp(rev_primers[i])`: searched for in R1.
    rev_probe: Vec<Vec<u8>>,
    /// `iupac::revcomp(fwd_primers[i])`: searched for in R2.
    fwd_probe: Vec<Vec<u8>>,
    /// `Some` iff `rm_phix`.
    phix: Option<PhixIndex>,
    /// Per target: `panel.expected_insert_len(t)`.
    ref_lens: Vec<Option<usize>>,
}

impl DemuxContext {
    fn new(panel: Panel, params: &PreprocessParams) -> Result<Self> {
        let matcher = PairMatcher::new(&panel, params.primer_errors)?;
        let rev_probe = panel.rev_primers.iter().map(|p| iupac::revcomp(p)).collect();
        let fwd_probe = panel.fwd_primers.iter().map(|p| iupac::revcomp(p)).collect();
        let ref_lens = (0..panel.targets.len()).map(|t| panel.expected_insert_len(t)).collect();
        let phix = params.rm_phix.then(PhixIndex::new);
        Ok(Self { panel, matcher, rev_probe, fwd_probe, phix, ref_lens })
    }

    fn new_dereps(&self) -> Vec<AmpliconDerep> {
        let mut d = Vec::new();
        d.resize_with(self.panel.targets.len(), Default::default);
        d
    }

    fn store_name(&self, t: usize, sample: &str) -> String {
        format!("{}_{sample}_trimmed", self.panel.targets[t].name)
    }

    fn build_evidence(&self, sample: &str, t: usize, d: &AmpliconDerep, params: &PreprocessParams) -> LocusEvidence {
        let ar = store::AmpliconReads {
            sample_name: self.store_name(t, sample),
            reads_in: d.reads_in,
            reads_out: d.reads_out,
            fwd: &d.fwd,
            rev: &d.rev,
            pairs: &d.pairs,
        };
        let stored = store::to_stored(&ar);
        call::evidence(&self.panel.targets[t].name, &stored, self.ref_lens[t], &Pass1Params { max_ee: params.max_ee })
    }

    /// Pass 1 on every target with reads, sorted by locus.
    fn evidence(&self, sample: &str, dereps: Vec<AmpliconDerep>, params: &PreprocessParams) -> Vec<LocusEvidence> {
        let mut ev = Vec::new();
        for (t, d) in dereps.into_iter().enumerate() {
            if d.reads_out > 0 {
                ev.push(self.build_evidence(sample, t, &d, params));
            }
        }
        ev.sort_by(|x, y| x.locus.cmp(&y.locus));
        ev
    }
}

/// Peeks pair 1 (or up to `PROBE_READS` pairs when `mode == Auto` and the R1 header lacks a
/// known instrument prefix) to resolve 2-colour vs. 4-colour chemistry and sequencing run ID,
/// returning the resolved `FastqMetadata` and the buffered pairs to replay before streaming.
fn resolve_pair_stream_chemistry<S: PairSource + ?Sized>(
    mode: ChemistryMode,
    source: &mut S,
) -> Result<(FastqMetadata, Vec<(Record, Record)>)> {
    let mut a = Record::default();
    let mut b = Record::default();
    if !source.next_pair(&mut a, &mut b)? {
        return Ok((chemistry::resolve_metadata(mode, None, &[]), Vec::new()));
    }
    let header = chemistry::parse_header(&a.head);
    let need_content =
        mode == ChemistryMode::Auto && header.as_ref().and_then(|h| h.is_two_colour).is_none();

    let mut buffered = Vec::with_capacity(if need_content { chemistry::PROBE_READS } else { 1 });
    buffered.push((a, b));

    if !need_content {
        let meta = chemistry::resolve_metadata(mode, header.as_ref(), &[]);
        return Ok((meta, buffered));
    }

    while buffered.len() < chemistry::PROBE_READS {
        let mut na = Record::default();
        let mut nb = Record::default();
        if !source.next_pair(&mut na, &mut nb)? {
            break;
        }
        buffered.push((na, nb));
    }

    let slices: Vec<(&[u8], &[u8])> = buffered
        .iter()
        .map(|(r1, _)| (r1.seq.as_slice(), r1.qual.as_slice()))
        .collect();
    let meta = chemistry::resolve_metadata(mode, header.as_ref(), &slices);
    Ok((meta, buffered))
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
#[derive(Clone, Copy, Debug)]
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

fn quality_trimmed(v: View, r: &Record, quality: i32, two_colour: bool) -> View {
    if two_colour {
        v.sub((0, nextseq_trim(v.seq(r), v.qual(r), quality)))
    } else {
        v.sub(quality_trim(v.qual(r), quality))
    }
}

fn n_trimmed(v: View, r: &Record) -> View {
    v.sub(trim_n(v.seq(r)))
}

/// Where one read pair ends up.
#[derive(Debug)]
enum PairFate {
    NoFwd,
    NoRev,
    Mismatched,
    Ambiguous,
    PrimerDimer,
    Short { target: usize },
    Phix { target: usize },
    Kept { target: usize, v1: View, v2: View },
}

/// Returns true when a read-through cut `cut` represents a primer-dimer rather than a genuine
/// short-insert amplicon whose expected length is already below `min_len` (e.g. AMPLseq 35–41 bp
/// targets at default `--min-len 50`, or any target when `--min-len` is raised).
fn is_dimer_cut(cut: usize, min_len: usize, expected_insert_len: Option<usize>) -> bool {
    if cut >= min_len {
        return false;
    }
    match expected_insert_len {
        Some(ref_len) => {
            let slack = (ref_len / 3).min(15);
            cut + slack < ref_len
        }
        None => true,
    }
}

/// Checks whether a mismatched `(Fᵢ, Rⱼ)` or ambiguous pair is a primer-dimer: bounded
/// opposite-primer read-through collapses either mate below `min_len`.
fn is_unpaired_primer_dimer(
    ctx: &DemuxContext,
    min_len: usize,
    r1: &[u8],
    r2: &[u8],
    scratch: &MatchScratch,
) -> bool {
    let fwd_hits = scratch.fwd_hits();
    let rev_hits = scratch.rev_hits();
    for r in rev_hits {
        let r_probe = &ctx.rev_probe[r.primer as usize];
        let r_budget = ctx.matcher.rev_budget(r.primer);
        for f in fwd_hits {
            if has_readthrough_before(r1, f.len as usize, r_probe, r_budget, min_len) {
                return true;
            }
        }
    }
    for f in fwd_hits {
        let f_probe = &ctx.fwd_probe[f.primer as usize];
        let f_budget = ctx.matcher.fwd_budget(f.primer);
        for r in rev_hits {
            if has_readthrough_before(r2, r.len as usize, f_probe, f_budget, min_len) {
                return true;
            }
        }
    }
    false
}

/// Steps 1–4 of the module docs for one pair. Returns the fate and whether read-through trimming
/// fired.
fn preprocess_pair(
    ctx: &DemuxContext,
    p: &PreprocessParams,
    two_colour: bool,
    a: &Record,
    b: &Record,
    scratch: &mut MatchScratch,
) -> (PairFate, bool) {
    let (target, fwd, rev) = match ctx.matcher.match_pair(&a.seq, &b.seq, scratch) {
        PairMatch::NoFwd => return (PairFate::NoFwd, false),
        PairMatch::NoRev => return (PairFate::NoRev, false),
        PairMatch::Mismatched => {
            return if is_unpaired_primer_dimer(ctx, p.min_len, &a.seq, &b.seq, scratch) {
                (PairFate::PrimerDimer, false)
            } else {
                (PairFate::Mismatched, false)
            };
        }
        PairMatch::Ambiguous => {
            return if is_unpaired_primer_dimer(ctx, p.min_len, &a.seq, &b.seq, scratch) {
                (PairFate::PrimerDimer, false)
            } else {
                (PairFate::Ambiguous, false)
            };
        }
        PairMatch::Matched { target, fwd, rev, .. } => (target as usize, fwd, rev),
    };
    // The matcher only reports primers no longer than the read.
    let c1 = readthrough_cut_with_primer(
        &a.seq,
        fwd.len as usize,
        &ctx.rev_probe[rev.primer as usize],
        ctx.matcher.rev_budget(rev.primer),
    );
    let c2 = readthrough_cut_with_primer(
        &b.seq,
        rev.len as usize,
        &ctx.fwd_probe[fwd.primer as usize],
        ctx.matcher.fwd_budget(fwd.primer),
    );
    let ref_len = ctx.ref_lens[target];
    if c1.is_some_and(|c| is_dimer_cut(c, p.min_len, ref_len))
        || c2.is_some_and(|c| is_dimer_cut(c, p.min_len, ref_len))
    {
        return (PairFate::PrimerDimer, false);
    }

    let mut v1 = View::whole(a).sub((fwd.len as usize, a.seq.len()));
    let mut v2 = View::whole(b).sub((rev.len as usize, b.seq.len()));
    if let Some(c) = c1 {
        v1 = v1.sub((0, c));
    }
    if let Some(c) = c2 {
        v2 = v2.sub((0, c));
    }
    let readthrough = c1.is_some() || c2.is_some();

    v1 = n_trimmed(quality_trimmed(v1, a, p.quality, two_colour), a);
    v2 = n_trimmed(quality_trimmed(v2, b, p.quality, two_colour), b);
    if v1.len() < p.min_len || v2.len() < p.min_len {
        return (PairFate::Short { target }, readthrough);
    }
    if let Some(phix) = &ctx.phix {
        if phix.is_phix(v1.seq(a)) || phix.is_phix(v2.seq(b)) {
            return (PairFate::Phix { target }, readthrough);
        }
    }
    (PairFate::Kept { target, v1, v2 }, readthrough)
}

/// Reads examined for the quality-encoding check, as in ShortRead's auto-detection.
const QUAL_CHECK_READS: u64 = 10_000;

/// Everything here assumes Phred+33. Refuse data that looks like Phred+64 (min quality character
/// above ':' and max above 'J', ShortRead's rule) rather than trim it wrongly.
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

/// The one read loop: chemistry resolution, Phred+33 check, `preprocess_pair`, tallying, and
/// pushes into per-target `Derep`/`PairTable`. Used by both `process_sample` (files) and
/// `demux_pair_source_to_evidence` (streams). Read-count and mate-ID checks and multiple-run
/// detection belong to the pair source.
fn demux_pairs<S: PairSource + ?Sized>(
    ctx: &DemuxContext,
    p: &PreprocessParams,
    source: &mut S,
    dereps: &mut [AmpliconDerep],
) -> Result<SampleDemux> {
    let (mut meta, buffered) = resolve_pair_stream_chemistry(p.chemistry, source)?;
    let two_colour = meta.nextseq_used;
    let mut buffered_iter = buffered.into_iter();
    let (mut a, mut b) = (Record::default(), Record::default());
    let (mut qual_min, mut qual_max) = (u8::MAX, 0u8);
    let mut stats = DemuxStats::default();
    let mut scratch = MatchScratch::default();

    loop {
        if let Some((ba, bb)) = buffered_iter.next() {
            a = ba;
            b = bb;
        } else if !source.next_pair(&mut a, &mut b)? {
            break;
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

        let (fate, readthrough) = preprocess_pair(ctx, p, two_colour, &a, &b, &mut scratch);
        let target = match fate {
            PairFate::NoFwd => {
                stats.dropped_no_fwd_primer += 1;
                continue;
            }
            PairFate::NoRev => {
                stats.dropped_no_rev_primer += 1;
                continue;
            }
            PairFate::Mismatched => {
                stats.dropped_mismatched_primers += 1;
                continue;
            }
            PairFate::Ambiguous => {
                stats.dropped_ambiguous_primer += 1;
                continue;
            }
            PairFate::PrimerDimer => {
                stats.dropped_primer_dimer += 1;
                continue;
            }
            PairFate::Short { target } | PairFate::Phix { target } | PairFate::Kept { target, .. } => target,
        };
        stats.demuxed_pairs += 1;
        stats.trimmed_readthrough += readthrough as u64;
        let d = &mut dereps[target];
        d.reads_in += 1;
        match fate {
            PairFate::Short { .. } => stats.dropped_short += 1,
            PairFate::Phix { .. } => stats.dropped_phix += 1,
            PairFate::Kept { v1, v2, .. } => {
                stats.filtered_pairs += 1;
                d.reads_out += 1;
                let f = d.fwd.push(v1.seq(&a), v1.qual(&a));
                let r = d.rev.push(v2.seq(&b), v2.qual(&b));
                d.pairs.push(f, r);
            }
            _ => unreachable!("primer-match drops continue above"),
        }
    }
    if stats.input_pairs < QUAL_CHECK_READS && stats.input_pairs > 0 {
        check_phred33(qual_min, qual_max)?;
    }
    meta.multiple_runs_in_file |= source.multiple_runs();
    debug_assert!(stats.is_consistent());
    Ok(SampleDemux { stats, meta })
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

struct SampleConfig<'a> {
    derep_dir: Option<&'a Path>,
    emit_evidence: bool,
    params: &'a PreprocessParams,
}

/// Demuxes one sample's files, writes its derep store when `derep_dir` is set, and runs Pass 1
/// when `emit_evidence` is set.
fn process_sample(
    ctx: &DemuxContext,
    job: &SampleJob,
    cfg: &SampleConfig<'_>,
) -> Result<(Option<Vec<LocusEvidence>>, SampleDemux)> {
    let mut source = FastqPairSource::new(
        Reader::open(&job.r1)?,
        Reader::open(&job.r2)?,
        job.r1.display().to_string(),
        job.r2.display().to_string(),
    );
    process_source(ctx, &job.sample, &mut source, cfg)
}

/// `process_sample` for any pair source.
fn process_source(
    ctx: &DemuxContext,
    sample: &str,
    source: &mut dyn PairSource,
    cfg: &SampleConfig<'_>,
) -> Result<(Option<Vec<LocusEvidence>>, SampleDemux)> {
    let mut dereps = ctx.new_dereps();
    let demux = demux_pairs(ctx, cfg.params, source, &mut dereps)?;

    let evidence = match cfg.derep_dir {
        None => cfg.emit_evidence.then(|| ctx.evidence(sample, dereps, cfg.params)),
        Some(dir) => {
            let mut ev = Vec::new();
            let iter = dereps.into_iter().enumerate().map(|(t, d)| {
                if cfg.emit_evidence && d.reads_out > 0 {
                    ev.push(ctx.build_evidence(sample, t, &d, cfg.params));
                }
                store::OwnedAmpliconReads {
                    sample_name: ctx.store_name(t, sample),
                    reads_in: d.reads_in,
                    reads_out: d.reads_out,
                    fwd: d.fwd,
                    rev: d.rev,
                    pairs: d.pairs,
                }
            });
            store::write_iter(dir, sample, iter)?;
            ev.sort_by(|x, y| x.locus.cmp(&y.locus));
            cfg.emit_evidence.then_some(ev)
        }
    };
    Ok((evidence, demux))
}

fn default_run_name_for_manifest(manifest: &Path) -> String {
    let abs = fs::canonicalize(manifest).unwrap_or_else(|_| manifest.to_path_buf());
    abs.parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .map(str::to_string)
        .unwrap_or_else(|| "run".into())
}

/// Source `"fastq_fused"`/`"sra_fused"` (Pass 1 ran: `pass1` recorded) or
/// `"fastq_derep"`/`"sra_derep"` (no Pass 1).
fn build_demux_provenance(
    run: &str,
    source: &str,
    amplicon_info: &Path,
    reference: Option<&Path>,
    params: &PreprocessParams,
) -> Result<Level1Provenance> {
    let pass1 = source.ends_with("_fused").then_some(Pass1ParamsProvenance { max_ee: params.max_ee });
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
        params: Some(DemuxParamsProvenance::from(params)),
        pass1,
    })
}

/// Checks shared by `run` and `run_batch` before any work.
fn check_outputs(level1_dir: Option<&Path>, derep_dir: Option<&Path>, params: &PreprocessParams) -> Result<()> {
    if level1_dir.is_none() && derep_dir.is_none() {
        bail!("twain demux needs an output: --level1-dir and/or --derep-dir");
    }
    #[cfg(not(feature = "native"))]
    if level1_dir.is_some() {
        bail!("--level1-dir requires the `native` feature (Parquet support)");
    }
    params.validate()
}

fn load_context(amplicon_info: &Path, reference: Option<&Path>, params: &PreprocessParams) -> Result<DemuxContext> {
    DemuxContext::new(call::load_panel(amplicon_info, reference)?, params)
}

/// The accession-like stem of a `.sra` path: its file name without a trailing `.sra`.
pub fn sra_stem(path: &Path) -> String {
    let name = path.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    match name.strip_suffix(".sra") {
        Some(stem) if !stem.is_empty() => stem.to_string(),
        _ => name,
    }
}

pub fn run(opts: &Options) -> Result<()> {
    check_outputs(opts.level1_dir.as_deref(), opts.derep_dir.as_deref(), &opts.params)?;
    let (sample, origin, kind) = match &opts.input {
        Input::Fastq { r1, .. } => (sample_id(r1), r1.display().to_string(), "fastq"),
        Input::Sra { path, sample } => {
            (sample.clone().unwrap_or_else(|| sra_stem(path)), path.display().to_string(), "sra")
        }
    };
    validate_sample_id(&sample, &origin)?;
    #[cfg(feature = "native")]
    let run_name = match &opts.level1_dir {
        Some(_) => Some(opts.run_name.as_deref().context("--level1-dir requires --run-name with -1/-2 or --sra")?),
        None => None,
    };
    let ctx = load_context(&opts.amplicon_info, opts.reference.as_deref(), &opts.params)?;
    if let Some(dir) = &opts.derep_dir {
        fs::create_dir_all(dir)?;
    }

    #[cfg(feature = "native")]
    let l1_writer = match (&opts.level1_dir, run_name) {
        (Some(dir), Some(run)) => {
            let source = format!("{kind}_fused");
            let prov = build_demux_provenance(run, &source, &opts.amplicon_info, opts.reference.as_deref(), &opts.params)?;
            Some(crate::level1::Level1Writer::create(dir, run)?.with_provenance(prov))
        }
        _ => None,
    };

    let cfg = SampleConfig {
        derep_dir: opts.derep_dir.as_deref(),
        emit_evidence: opts.level1_dir.is_some(),
        params: &opts.params,
    };
    let (ev, demux) = match &opts.input {
        Input::Fastq { r1, r2 } => {
            let job = SampleJob {
                sample: sample.clone(),
                r1: r1.clone(),
                r2: r2.clone(),
                #[cfg(not(target_arch = "wasm32"))]
                fastq_bytes: 0,
            };
            process_sample(&ctx, &job, &cfg)
        }
        Input::Sra { path, .. } => sra_source(path).and_then(|mut src| process_source(&ctx, &sample, &mut *src, &cfg)),
    }
    .with_context(|| format!("sample {sample}"))?;

    #[cfg(feature = "native")]
    if let (Some(mut w), Some(ev)) = (l1_writer, ev) {
        w.write_sample_with_demux(&sample, &ev, Some(&demux))?;
        w.finish()?;
    }
    #[cfg(not(feature = "native"))]
    let _ = (ev, demux);
    if let Some(dir) = &opts.derep_dir {
        let run_label = opts.run_name.as_deref().unwrap_or(&sample);
        let source = format!("{kind}_derep");
        let prov = build_demux_provenance(run_label, &source, &opts.amplicon_info, opts.reference.as_deref(), &opts.params)?;
        provenance::write_json(&dir.join(format!("{sample}.provenance.json")), &prov)?;
    }
    Ok(())
}

/// Opens and classifies a `.sra` file (`demux --sra`, `sra-info`). Errors name the file once and,
/// through `SraError`'s message, the alternative (`fasterq-dump` or ENA FASTQ).
#[cfg(feature = "native")]
pub fn open_sra(path: &Path) -> Result<crate::sra::SraRun<crate::sra::SraFile>> {
    let run = crate::sra::SraFile::open(path).and_then(crate::sra::open);
    run.map_err(|e| anyhow::anyhow!("{}: {e}", path.display()))
}

/// Opens a `.sra` as a pair source with headers named after its file stem.
#[cfg(feature = "native")]
fn sra_source(path: &Path) -> Result<Box<dyn PairSource>> {
    let src = open_sra(path)?.pairs(sra_stem(path)).map_err(|e| anyhow::anyhow!("{}: {e}", path.display()))?;
    Ok(Box::new(src))
}

#[cfg(not(feature = "native"))]
fn sra_source(_path: &Path) -> Result<Box<dyn PairSource>> {
    bail!("--sra needs the `native` feature")
}

/// Multi-sample parallel demux and fused Pass 1 (`FASTQ -> pass1=5 Level-1 Parquet`).
///
/// Shares the read-only panel, primer matcher, phiX index and insert lengths across `-t` worker
/// threads, bounds concurrent compressed FASTQ bytes in flight (`max_inflight_bytes`) to avoid RAM
/// spikes when many deep libraries sit adjacent, and streams completed samples in sorted order
/// straight into `Level1Writer` (and/or `.derep.{bin,tsv}` stores with `--derep-dir`).
pub fn run_batch(opts: &BatchOptions) -> Result<()> {
    check_outputs(opts.level1_dir.as_deref(), opts.derep_dir.as_deref(), &opts.params)?;
    let jobs = load_manifest(&opts.manifest)?;
    let ctx = load_context(&opts.amplicon_info, opts.reference.as_deref(), &opts.params)?;
    if let Some(dir) = &opts.derep_dir {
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
                &opts.params,
            )?;
            Some(crate::level1::Level1Writer::create(dir, &batch_run)?.with_provenance(prov))
        }
        None => None,
    };

    let cfg = SampleConfig {
        derep_dir: opts.derep_dir.as_deref(),
        emit_evidence: opts.level1_dir.is_some(),
        params: &opts.params,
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
                if let (Some(w), (Some(ev), demux)) = (&mut l1_writer, out) {
                    w.write_sample_with_demux(&job.sample, &ev, Some(&demux))?;
                }
                #[cfg(not(feature = "native"))]
                let _ = out;
            }
        } else {
            type SampleOut = (Option<Vec<LocusEvidence>>, SampleDemux);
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
                        if let (Some(w), (Some(ev), demux)) = (&mut l1_writer, out) {
                            w.write_sample_with_demux(&jobs[expected].sample, &ev, Some(&demux))?;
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
            &opts.params,
        )?;
        provenance::write_json(&dir.join("demux.provenance.json"), &prov)?;
    }
    Ok(())
}

/// Fused streaming demux + preprocessing + derep + Pass 1 from arbitrary `Read` streams
/// (auto-detecting gzip), with no filesystem I/O. Produces the same `Vec<LocusEvidence>` as
/// `twain demux --level1-dir` for the same sample, panel and parameters.
pub fn demux_to_evidence(
    r1: Box<dyn std::io::Read>,
    r2: Box<dyn std::io::Read>,
    sample: &str,
    amplicon_info_tsv: &str,
    reference_fasta: Option<&str>,
    params: &PreprocessParams,
) -> Result<(Vec<LocusEvidence>, DemuxSummary)> {
    let ctx = stream_context(amplicon_info_tsv, reference_fasta, params)?;
    let (label1, label2) = (format!("{sample}_R1"), format!("{sample}_R2"));
    let rd1 = Reader::from_reader(r1, &label1)?;
    let rd2 = Reader::from_reader(r2, &label2)?;
    let mut source = FastqPairSource::new(rd1, rd2, label1, label2);
    demux_with_context(&ctx, &mut source, sample, params)
}

/// `demux_to_evidence` over any `PairSource`: the same read pairs give the same evidence and
/// summary whatever they were read from.
pub fn demux_pair_source_to_evidence(
    source: &mut dyn PairSource,
    sample: &str,
    amplicon_info_tsv: &str,
    reference_fasta: Option<&str>,
    params: &PreprocessParams,
) -> Result<(Vec<LocusEvidence>, DemuxSummary)> {
    let ctx = stream_context(amplicon_info_tsv, reference_fasta, params)?;
    demux_with_context(&ctx, source, sample, params)
}

fn stream_context(
    amplicon_info_tsv: &str,
    reference_fasta: Option<&str>,
    params: &PreprocessParams,
) -> Result<DemuxContext> {
    params.validate()?;
    let mut panel = Panel::from_tsv_str(amplicon_info_tsv, "amplicon_info")?;
    if let Some(fasta) = reference_fasta {
        panel = panel.with_reference_str(fasta)?;
    }
    DemuxContext::new(panel, params)
}

fn demux_with_context(
    ctx: &DemuxContext,
    source: &mut dyn PairSource,
    sample: &str,
    params: &PreprocessParams,
) -> Result<(Vec<LocusEvidence>, DemuxSummary)> {
    let mut dereps = ctx.new_dereps();
    let demux = demux_pairs(ctx, params, source, &mut dereps)?;
    let ev = ctx.evidence(sample, dereps, params);
    let pass1 = Pass1Totals::from_evidence(&ev);
    Ok((ev, DemuxSummary { demux, pass1 }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sample_id_matches_script_sed() {
        assert_eq!(sample_id(Path::new("x/S1_L001_R1_001.fastq.gz")), "S1_L001");
        assert_eq!(sample_id(Path::new("RunA_Plate07_1A_R1.fastq.gz")), "RunA_Plate07_1A");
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

        let dup = dir.join("dup.tsv");
        fs::write(
            &dup,
            format!("{}\t{}\tDUP\n{}\t{}\tDUP\n", s1_r1.display(), s1_r2.display(), s2_r1.display(), s2_r2.display()),
        )
        .unwrap();
        assert!(load_manifest(&dup).is_err());

        let missing = dir.join("missing.tsv");
        fs::write(&missing, format!("{}\t{}\n", dir.join("nope_R1.fq.gz").display(), s1_r2.display())).unwrap();
        assert!(load_manifest(&missing).is_err());

        let bad_id = dir.join("bad_id.tsv");
        fs::write(&bad_id, format!("{}\t{}\t../escape\n", s1_r1.display(), s1_r2.display())).unwrap();
        assert!(load_manifest(&bad_id).is_err());
        fs::write(&bad_id, format!("{}\t{}\tsub/dir\n", s1_r1.display(), s1_r2.display())).unwrap();
        assert!(load_manifest(&bad_id).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stats_identities() {
        let mut s = DemuxStats {
            input_pairs: 12,
            dropped_no_fwd_primer: 1,
            dropped_no_rev_primer: 1,
            dropped_mismatched_primers: 1,
            dropped_ambiguous_primer: 1,
            dropped_primer_dimer: 2,
            demuxed_pairs: 6,
            trimmed_readthrough: 2,
            dropped_short: 1,
            dropped_phix: 1,
            filtered_pairs: 4,
        };
        assert!(s.is_consistent());
        s.trimmed_readthrough = 7;
        assert!(!s.is_consistent());
        s.trimmed_readthrough = 0;
        s.filtered_pairs = 3;
        assert!(!s.is_consistent());
        s.filtered_pairs = 4;
        s.dropped_primer_dimer = 1;
        assert!(!s.is_consistent());
    }

    #[test]
    fn params_validation() {
        assert!(PreprocessParams::default().validate().is_ok());
        let bad = |f: fn(&mut PreprocessParams)| {
            let mut p = PreprocessParams::default();
            f(&mut p);
            p.validate().unwrap_err().to_string()
        };
        assert!(bad(|p| p.quality = -1).contains("--quality"));
        assert!(bad(|p| p.quality = 94).contains("--quality"));
        assert!(bad(|p| p.min_len = 0).contains("--min-len"));
        assert!(bad(|p| p.max_ee = 0.0).contains("--max-ee"));
    }

    fn rc(s: &[u8]) -> Vec<u8> {
        iupac::revcomp(s)
    }

    /// Deterministic ACGT sequence.
    fn random_seq(len: usize, seed: u64) -> Vec<u8> {
        let mut x = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1;
        (0..len)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                b"ACGT"[(x >> 33) as usize % 4]
            })
            .collect()
    }

    fn gz(text: &str) -> Vec<u8> {
        use flate2::write::GzEncoder;
        use std::io::Write as _;
        let mut e = GzEncoder::new(Vec::new(), flate2::Compression::fast());
        e.write_all(text.as_bytes()).unwrap();
        e.finish().unwrap()
    }

    /// A synthetic two-target panel and 120 read pairs (on-target, read-through, off-target,
    /// chimeric), as `(amplicon_info_tsv, pairs)`.
    fn synthetic_pairs() -> (String, Vec<(Record, Record)>) {
        let f1 = random_seq(20, 1);
        let r1p = random_seq(20, 2);
        let f2 = random_seq(20, 3);
        let r2p = random_seq(20, 4);
        let ins1 = random_seq(180, 5);
        let ins2 = random_seq(60, 6); // short amplicon: read-through on both mates
        let adapter = b"AGATCGGAAGAGCACACGTCTGAACTCCAGTCAC";
        let tsv = format!(
            "target_name\tfwd_primer\trev_primer\tchrom\tinsert_start\tinsert_end\n\
             A\t{}\t{}\tc\t100\t280\nB\t{}\t{}\tc\t500\t560\n",
            String::from_utf8_lossy(&f1),
            String::from_utf8_lossy(&r1p),
            String::from_utf8_lossy(&f2),
            String::from_utf8_lossy(&r2p),
        );
        let mut pairs = Vec::new();
        let mut push = |m1: Vec<u8>, m2: Vec<u8>, q: u8| {
            let n = pairs.len();
            let (m1, m2) = (&m1[..m1.len().min(150)], &m2[..m2.len().min(150)]);
            let q1 = (0..m1.len()).map(|i| if i % 37 == 5 { q } else { b'I' }).collect();
            let q2 = (0..m2.len()).map(|i| if i % 41 == 7 { q } else { b'F' }).collect();
            pairs.push((
                Record { head: format!("r{n} 1:N:0:A").into_bytes(), seq: m1.to_vec(), qual: q1 },
                Record { head: format!("r{n} 2:N:0:A").into_bytes(), seq: m2.to_vec(), qual: q2 },
            ));
        };
        let pair = |f: &[u8], ins: &[u8], r: &[u8]| {
            let m1 = [f, ins, &rc(r), adapter].concat();
            let m2 = [r, &rc(ins), &rc(f), adapter].concat();
            (m1, m2)
        };
        for k in 0..30u8 {
            let (a1, a2) = pair(&f1, &ins1, &r1p);
            push(a1, a2, b'#' + k % 20);
            let (b1, b2) = pair(&f2, &ins2, &r2p);
            push(b1, b2, b'+');
            push(random_seq(150, 100 + k as u64), random_seq(150, 200 + k as u64), b'I');
            let (c1, _) = pair(&f1, &ins1, &r1p);
            let (_, c2) = pair(&f2, &ins2, &r2p);
            push(c1, c2, b'I'); // chimera
        }
        (tsv, pairs)
    }

    /// Renders one mate of `pairs` as FASTQ text.
    fn fastq_text(pairs: &[(Record, Record)], mate: usize) -> String {
        let mut out = String::new();
        for (a, b) in pairs {
            let r = if mate == 1 { a } else { b };
            out.push_str(&format!(
                "@{}\n{}\n+\n{}\n",
                String::from_utf8_lossy(&r.head),
                String::from_utf8_lossy(&r.seq),
                String::from_utf8_lossy(&r.qual)
            ));
        }
        out
    }

    #[test]
    fn file_and_stream_paths_agree() {
        let (tsv, pairs) = synthetic_pairs();
        let (fq1, fq2) = (fastq_text(&pairs, 1), fastq_text(&pairs, 2));

        let dir = std::env::temp_dir().join(format!("twain_demux_parity_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let (p1, p2, pa) = (dir.join("S_R1.fastq.gz"), dir.join("S_R2.fastq.gz"), dir.join("amp.tsv"));
        let (g1, g2) = (gz(&fq1), gz(&fq2));
        fs::write(&p1, &g1).unwrap();
        fs::write(&p2, &g2).unwrap();
        fs::write(&pa, &tsv).unwrap();

        let params = PreprocessParams::default();
        let ctx = load_context(&pa, None, &params).unwrap();
        let job = SampleJob { sample: "S".into(), r1: p1, r2: p2, fastq_bytes: 0 };
        let cfg = SampleConfig { derep_dir: None, emit_evidence: true, params: &params };
        let (file_ev, file_demux) = process_sample(&ctx, &job, &cfg).unwrap();
        let file_ev = file_ev.unwrap();

        let (stream_ev, summary) = demux_to_evidence(
            Box::new(std::io::Cursor::new(g1)),
            Box::new(std::io::Cursor::new(g2)),
            "S",
            &tsv,
            None,
            &params,
        )
        .unwrap();

        assert_eq!(file_demux, summary.demux);
        let s = summary.demux.stats;
        assert!(s.is_consistent());
        assert_eq!(s.input_pairs, 120);
        assert_eq!(s.dropped_mismatched_primers, 30);
        assert_eq!(s.dropped_no_fwd_primer, 30);
        assert_eq!(s.demuxed_pairs, 60);
        assert!(s.trimmed_readthrough >= 30);
        assert_eq!(s.filtered_pairs, summary.pass1.pairs_in);
        assert_eq!(file_ev.len(), 2);
        assert_eq!(call::encode_evidence(&file_ev).unwrap(), call::encode_evidence(&stream_ev).unwrap());
        assert_eq!(summary.pass1, Pass1Totals::from_evidence(&file_ev));
        let _ = fs::remove_dir_all(&dir);
    }

    /// Replays pre-built read pairs, standing in for a non-FASTQ source such as SRA.
    struct MemPairs(std::vec::IntoIter<(Record, Record)>);

    impl PairSource for MemPairs {
        fn next_pair(&mut self, r1: &mut Record, r2: &mut Record) -> Result<bool> {
            let Some((a, b)) = self.0.next() else { return Ok(false) };
            (*r1, *r2) = (a, b);
            Ok(true)
        }
    }

    /// `.sra` input (synthetic archive, variable mate lengths so a per-row spot descriptor) gives
    /// byte-identical evidence and summaries to the same reads as gzip FASTQ with ENA headers.
    #[test]
    fn sra_pair_source_matches_gzip_fastq() {
        use crate::sra::testkit::{BlobStyle, RunSpec, Segment, BIOLOGICAL};
        let (tsv, mut pairs) = synthetic_pairs();
        for (n, (a, b)) in pairs.iter_mut().enumerate() {
            a.head = format!("SRR1.{} {}/1", n + 1, n + 1).into_bytes();
            b.head = format!("SRR1.{} {}/2", n + 1, n + 1).into_bytes();
        }
        let seg = |r: &Record| Segment {
            bases: r.seq.clone(),
            quals: r.qual.iter().map(|q| q - 33).collect(),
            read_type: BIOLOGICAL,
        };
        let spec = RunSpec {
            spots: pairs.iter().map(|(a, b)| vec![seg(a), seg(b)]).collect(),
            rows_per_blob: 16,
            per_row_lengths: true,
            style: BlobStyle { dedup: true, page_map_version: 1, ..BlobStyle::default() },
            ..RunSpec::default()
        };
        let mut src = crate::sra::open(spec.build()).unwrap().pairs("SRR1").unwrap();
        let (g1, g2) = (gz(&fastq_text(&pairs, 1)), gz(&fastq_text(&pairs, 2)));
        let params = PreprocessParams::default();
        let (fq_ev, fq_sum) = demux_to_evidence(
            Box::new(std::io::Cursor::new(g1)),
            Box::new(std::io::Cursor::new(g2)),
            "S",
            &tsv,
            None,
            &params,
        )
        .unwrap();
        let (sra_ev, sra_sum) = demux_pair_source_to_evidence(&mut src, "S", &tsv, None, &params).unwrap();
        assert_eq!(sra_sum.demux.stats.input_pairs, 120);
        assert!(!sra_ev.is_empty());
        assert_eq!(call::encode_evidence(&fq_ev).unwrap(), call::encode_evidence(&sra_ev).unwrap());
        assert_eq!(fq_sum, sra_sum);
    }

    #[test]
    fn in_memory_pair_source_matches_gzip_fastq() {
        let (tsv, pairs) = synthetic_pairs();
        let (g1, g2) = (gz(&fastq_text(&pairs, 1)), gz(&fastq_text(&pairs, 2)));
        let params = PreprocessParams::default();

        let (fq_ev, fq_sum) = demux_to_evidence(
            Box::new(std::io::Cursor::new(g1)),
            Box::new(std::io::Cursor::new(g2)),
            "S",
            &tsv,
            None,
            &params,
        )
        .unwrap();
        let (mem_ev, mem_sum) =
            demux_pair_source_to_evidence(&mut MemPairs(pairs.into_iter()), "S", &tsv, None, &params).unwrap();

        assert_eq!(fq_sum.demux.stats.input_pairs, 120);
        assert_eq!(call::encode_evidence(&fq_ev).unwrap(), call::encode_evidence(&mem_ev).unwrap());
        // The WASM summary JSON is a pure projection of `DemuxSummary` plus the evidence length.
        assert_eq!(fq_sum, mem_sum);
    }

    #[test]
    fn primer_dimer_classification() {
        // Targets:
        // - A = (F1, R1, 150 bp): F1 and R1 share a 5 bp 3′ complementary overlap
        // - B = (F2, R2, 150 bp): F2 also shares a 5 bp 3′ complementary overlap with R1
        // - C = (F3, R3, 35 bp): genuine short-insert target (< default min_len 50, like AMPLseq)
        // - D = (F1, R1_alt, 150 bp): R1_alt differs from R1 at 2 positions -> enables ambiguous ties
        let r1p = b"GTTCAGCATGCAATGGACTCGCTAC".to_vec(); // 25 bp; rc(r1p) starts with GTAGC
        let rc_r1p = rc(&r1p);
        let f1 = [b"CCAAGGTTAACCTTGGACCA".as_slice(), &rc_r1p[..5]].concat(); // 25 bp, ends with GTAGC
        let f2 = [b"TTGGCCAATTGGCCAATTGG".as_slice(), &rc_r1p[..5]].concat(); // 25 bp, ends with GTAGC
        let r2p = b"AACCGGTTAACCGGTTAACCGGTTA".to_vec(); // 25 bp, distinct from r1p
        let f3 = b"CGTACGTACGTACGTACGTAATGCA".to_vec();
        let r3p = b"TGACTGACTGACTGACTGACGTACG".to_vec();
        let mut r1_alt = r1p.clone();
        r1_alt[4] = b'G'; // was A
        r1_alt[10] = b'A'; // was C
        let mut r1_ambig = r1p.clone();
        r1_ambig[4] = b'G'; // 1 mismatch from both r1p and r1_alt

        let ins1 = random_seq(150, 77);
        let ins2 = random_seq(150, 88);
        let ins_short_target = random_seq(35, 35);
        let adapter = b"AGATCGGAAGAGCACACGTCTGAACTCCAGTCACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let tsv = format!(
            "target_name\tfwd_primer\trev_primer\tchrom\tinsert_start\tinsert_end\n\
             A\t{}\t{}\tc\t100\t250\n\
             B\t{}\t{}\tc\t500\t650\n\
             C\t{}\t{}\tc\t800\t835\n\
             D\t{}\t{}\tc\t1000\t1150\n",
            String::from_utf8_lossy(&f1),
            String::from_utf8_lossy(&r1p),
            String::from_utf8_lossy(&f2),
            String::from_utf8_lossy(&r2p),
            String::from_utf8_lossy(&f3),
            String::from_utf8_lossy(&r3p),
            String::from_utf8_lossy(&f1),
            String::from_utf8_lossy(&r1_alt),
        );
        let mut fq1 = String::new();
        let mut fq2 = String::new();
        let mut n = 0usize;
        let mut add_pair = |m1: Vec<u8>, m2: Vec<u8>, q1_char: char, low_tail: usize| {
            let m1 = &m1[..m1.len().min(150)];
            let m2 = &m2[..m2.len().min(150)];
            let q1: String = (0..m1.len())
                .map(|i| if i >= m1.len().saturating_sub(low_tail) { '#' } else { q1_char })
                .collect();
            let q2: String = vec!['I'; m2.len()].into_iter().collect();
            fq1.push_str(&format!("@r{n} 1:N:0:A\n{}\n+\n{q1}\n", String::from_utf8_lossy(m1)));
            fq2.push_str(&format!("@r{n} 2:N:0:A\n{}\n+\n{q2}\n", String::from_utf8_lossy(m2)));
            n += 1;
        };

        // 1. Same-target blunt primer-dimer (F1 + rc(R1) + adapter): dropped_primer_dimer
        add_pair([&f1[..], &rc_r1p, adapter].concat(), [&r1p[..], &rc(&f1), adapter].concat(), 'I', 0);
        // 2. Same-target 3′-overlapping primer-dimer (F1 + rc(R1)[5..] + adapter): dropped_primer_dimer
        add_pair([&f1[..], &rc_r1p[5..], adapter].concat(), [&r1p[..], &rc(&f1)[5..], adapter].concat(), 'I', 0);
        // 3. Same-target small-filler primer-dimer (F1 + 12bp + rc(R1) + adapter): dropped_primer_dimer
        let filler = random_seq(12, 99);
        add_pair(
            [&f1[..], &filler, &rc_r1p, adapter].concat(),
            [&r1p[..], &rc(&filler), &rc(&f1), adapter].concat(),
            'I',
            0,
        );
        // 4. Cross-target blunt heterodimer (F1 + rc(R2) + adapter): dropped_primer_dimer (NOT mismatched)
        add_pair([&f1[..], &rc(&r2p), adapter].concat(), [&r2p[..], &rc(&f1), adapter].concat(), 'I', 0);
        // 5. Cross-target 3′-overlapping heterodimer (F2 + rc(R1)[5..] + adapter): dropped_primer_dimer
        add_pair([&f2[..], &rc_r1p[5..], adapter].concat(), [&r1p[..], &rc(&f2)[5..], adapter].concat(), 'I', 0);
        // 6. Cross-target short-filler heterodimer (F1 + 12bp + rc(R2)): dropped_primer_dimer
        add_pair(
            [&f1[..], &filler, &rc(&r2p), adapter].concat(),
            [&r2p[..], &rc(&filler), &rc(&f1), adapter].concat(),
            'I',
            0,
        );
        // 7. Single-mate cross-target heterodimer (R1 has no rc(R2), only R2 hits rc(F1)): dropped_primer_dimer
        add_pair([&f1[..], &ins1].concat(), [&r2p[..], &rc(&f1), adapter].concat(), 'I', 0);
        // 8. Exact min_len - 1 (49 bp) dimer on 150 bp target A: dropped_primer_dimer
        let ins49 = random_seq(49, 49);
        add_pair(
            [&f1[..], &ins49, &rc_r1p, adapter].concat(),
            [&r1p[..], &rc(&ins49), &rc(&f1), adapter].concat(),
            'I',
            0,
        );
        // 9. Exact min_len (50 bp) short read-through on 150 bp target A: demuxed + trimmed_readthrough + filtered
        let ins50 = random_seq(50, 50);
        add_pair(
            [&f1[..], &ins50, &rc_r1p, adapter].concat(),
            [&r1p[..], &rc(&ins50), &rc(&f1), adapter].concat(),
            'I',
            0,
        );
        // 10. Genuine short-insert amplicon (35 bp on 35 bp target C, < min_len 50): dropped_short + trimmed_readthrough (NOT dimer)
        add_pair(
            [&f3[..], &ins_short_target, &rc(&r3p), adapter].concat(),
            [&r3p[..], &rc(&ins_short_target), &rc(&f3), adapter].concat(),
            'I',
            0,
        );
        // 11. 0 bp primer-dimer on short-insert target C (ref_len 35): dropped_primer_dimer
        add_pair([&f3[..], &rc(&r3p), adapter].concat(), [&r3p[..], &rc(&f3), adapter].concat(), 'I', 0);
        // 12. Ambiguous-primer dimer (F1 + R1_ambig tying A/D, blunt dimer): dropped_primer_dimer
        add_pair(
            [&f1[..], &rc(&r1_ambig), adapter].concat(),
            [&r1_ambig[..], &rc(&f1), adapter].concat(),
            'I',
            0,
        );
        // 13. Ambiguous full-length pair (F1 + R1_ambig tying A/D, 150 bp insert): dropped_ambiguous_primer
        add_pair([&f1[..], &ins1].concat(), [&r1_ambig[..], &rc(&ins1)].concat(), 'I', 0);
        // 14. Cross-target full-length chimera (F1 + ins1 vs R2 + rc(ins2)): dropped_mismatched_primers
        add_pair([&f1[..], &ins1].concat(), [&r2p[..], &rc(&ins2)].concat(), 'I', 0);
        // 15. Quality-collapsed short read (normal A insert, Q2 across last 110 bp -> < 50 bp): dropped_short
        add_pair([&f1[..], &ins1].concat(), [&r1p[..], &rc(&ins1)].concat(), 'I', 110);
        // 16. Valid short amplicon (70 bp insert >= min_len 50): demuxed + trimmed_readthrough + filtered
        let short_ins = random_seq(70, 55);
        add_pair(
            [&f1[..], &short_ins, &rc_r1p, adapter].concat(),
            [&r1p[..], &rc(&short_ins), &rc(&f1), adapter].concat(),
            'I',
            0,
        );

        let params = PreprocessParams::default();
        let (_, summary) = demux_to_evidence(
            Box::new(std::io::Cursor::new(gz(&fq1))),
            Box::new(std::io::Cursor::new(gz(&fq2))),
            "S",
            &tsv,
            None,
            &params,
        )
        .unwrap();
        let s = summary.demux.stats;
        assert!(s.is_consistent());
        assert_eq!(s.input_pairs, 16);
        assert_eq!(s.dropped_primer_dimer, 10, "cases 1-8, 11, 12: {s:?}");
        assert_eq!(s.dropped_ambiguous_primer, 1, "case 13 stays ambiguous: {s:?}");
        assert_eq!(s.dropped_mismatched_primers, 1, "case 14 stays mismatched: {s:?}");
        assert_eq!(s.demuxed_pairs, 4, "cases 9, 10, 15, 16: {s:?}");
        assert_eq!(s.trimmed_readthrough, 3, "cases 9, 10, 16 (not dimers): {s:?}");
        assert_eq!(s.dropped_short, 2, "cases 10 (35bp on-target) + 15 (quality collapse): {s:?}");
        assert_eq!(s.filtered_pairs, 2, "cases 9 (50bp) + 16 (70bp): {s:?}");
    }
}
