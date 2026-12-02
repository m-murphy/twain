//! Allele database (`docs/design/caller.md`, "The allele database"): cross-run haplotype evidence
//! bundles and compiled prior-odds snapshots, built directly from Level-1 Parquet.
//!
//! Built from Level-1 directly (never from Pass-2 calls), so errors can't reinforce themselves:
//!
//! - **Evidence bundles (`twain db-bundle`)**: write-once, sample-ID-free per-run (or per-region)
//!   summary statistics (`L` locus coverage rows and `H` haplotype count/share rows) that form an
//!   exact monoid under disjoint-run union.
//! - **Prior snapshots (`twain db-merge` / `twain db-build`)**: content-hashed TSVs mapping
//!   `(locus, seq)` to `log10_odds` for `twain call --db`:
//!   - Positive odds rise only with major-allele evidence (`share >= major_share`,
//!     `pairs >= major_pairs`), with optional per-group weights and caps so regional runs take
//!     precedence while external regions remain a bounded fallback for rare/imported alleles.
//!   - Negative odds fall for recurring artifacts: below the major-allele gate, seen at low share
//!     (`share >= low_share`, `pairs >= low_min_pairs`) in at least `min_artifact_samples` samples,
//!     `min_artifact_runs` runs, and `min_artifact_fraction` of covering samples—pooled unweighted
//!     across all included bundles because PCR hotspots and stutter are panel/chemistry properties.
//!   - Everything else is neutral (absent from the snapshot).

use crate::provenance::fnv1a64;
use anyhow::{bail, Context, Result};
#[cfg(feature = "native")]
use arrow_array::{StringArray, UInt64Array};
#[cfg(feature = "native")]
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
#[cfg(feature = "native")]
use parquet::arrow::ProjectionMask;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt::Write as _;
#[cfg(feature = "native")]
use std::fs::{self, File};
#[cfg(not(feature = "native"))]
use std::fs;
use std::path::{Path, PathBuf};

/// Level-1 counting thresholds baked into an evidence bundle.
#[derive(Debug, Clone, Copy)]
pub struct BundleThresholds {
    pub major_share: f64,
    pub major_pairs: u64,
    pub low_share: f64,
    pub low_min_pairs: u64,
    pub min_locus_pairs: u64,
}

impl Default for BundleThresholds {
    fn default() -> Self {
        Self {
            major_share: 0.2,
            major_pairs: 50,
            low_share: 0.001,
            low_min_pairs: 2,
            min_locus_pairs: 100,
        }
    }
}

impl BundleThresholds {
    fn approx_eq(&self, other: &Self) -> bool {
        (self.major_share - other.major_share).abs() <= 1e-12
            && self.major_pairs == other.major_pairs
            && (self.low_share - other.low_share).abs() <= 1e-12
            && self.low_min_pairs == other.low_min_pairs
            && self.min_locus_pairs == other.min_locus_pairs
    }

    fn fmt_header(&self) -> String {
        format!(
            "major_share={} major_pairs={} low_share={} low_min_pairs={} min_locus_pairs={}",
            self.major_share, self.major_pairs, self.low_share, self.low_min_pairs, self.min_locus_pairs
        )
    }

    fn parse_header(s: &str) -> Result<Self> {
        let mut t = Self::default();
        let mut seen = 0u8;
        for tok in s.split_whitespace() {
            let (k, v) = tok
                .split_once('=')
                .with_context(|| format!("malformed thresholds token '{tok}'"))?;
            match k {
                "major_share" => {
                    t.major_share = v.parse()?;
                    seen |= 1;
                }
                "major_pairs" => {
                    t.major_pairs = v.parse()?;
                    seen |= 2;
                }
                "low_share" => {
                    t.low_share = v.parse()?;
                    seen |= 4;
                }
                "low_min_pairs" => {
                    t.low_min_pairs = v.parse()?;
                    seen |= 8;
                }
                "min_locus_pairs" => {
                    t.min_locus_pairs = v.parse()?;
                    seen |= 16;
                }
                _ => {}
            }
        }
        if seen != 31 {
            bail!("incomplete # thresholds header: '{s}'");
        }
        Ok(t)
    }
}

/// Optional provenance metadata recorded in an evidence bundle header.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct BundleMetadata {
    pub region: Option<String>,
    pub lab: Option<String>,
    pub panel: Option<String>,
}

/// Policy parameters turning aggregated counts into `log10_odds` in a compiled prior snapshot.
#[derive(Debug, Clone, Copy)]
pub struct CompileOptions {
    /// Minimum unweighted major-allele sample sightings across included bundles for positive odds.
    pub min_major_samples: u64,
    /// Minimum distinct runs with a major sighting across included bundles for positive odds.
    pub min_major_runs: u32,
    /// Minimum low-share sample sightings (when below the major gate) for negative artifact odds.
    pub min_artifact_samples: u64,
    /// Minimum distinct runs with a low-share sighting for negative artifact odds.
    pub min_artifact_runs: u32,
    /// Minimum fraction of covering samples with a low-share sighting for negative artifact odds.
    pub min_artifact_fraction: f64,
    /// Cap on positive log10 prior odds.
    pub max_log10: f64,
    /// Cap on negative artifact penalty (|negative log10 odds|).
    pub max_neg_log10: f64,
}

impl Default for CompileOptions {
    fn default() -> Self {
        Self {
            min_major_samples: 1,
            min_major_runs: 1,
            min_artifact_samples: 3,
            min_artifact_runs: 1,
            min_artifact_fraction: 0.0,
            max_log10: 2.0,
            max_neg_log10: 2.0,
        }
    }
}

pub struct BuildOptions {
    pub level1_dir: PathBuf,
    pub runs: Vec<String>,
    /// Keep samples whose name starts with one of these (empty = all).
    pub include_prefixes: Vec<String>,
    /// Leave out samples whose name contains one of these (case-insensitive), e.g. controls.
    pub exclude_substrings: Vec<String>,
    /// Manifest file(s) of exact samples to exclude (`sample` or `run\tsample[\t...]`, with `*` or
    /// empty `run` matching every run). Extra trailing columns (e.g. reason/notes) are ignored.
    pub exclude_samples: Vec<PathBuf>,
    pub out: PathBuf,
    pub major_share: f64,
    pub major_pairs: u64,
    pub low_share: f64,
    pub min_major_samples: u64,
    pub min_major_runs: u32,
    pub min_artifact_samples: u64,
    pub min_artifact_runs: u32,
    pub min_artifact_fraction: f64,
    pub max_log10: f64,
    /// Cap on the artifact penalty (|negative log10 odds|).
    pub max_neg_log10: f64,
    /// Read pairs a low-share sighting needs to count toward artifact evidence.
    pub low_min_pairs: u64,
    /// Loci count toward a sample's coverage with at least this many pairs.
    pub min_locus_pairs: u64,
}

pub struct BundleOptions {
    pub level1_dir: PathBuf,
    pub runs: Vec<String>,
    pub include_prefixes: Vec<String>,
    pub exclude_substrings: Vec<String>,
    pub exclude_samples: Vec<PathBuf>,
    pub thresholds: BundleThresholds,
    pub metadata: BundleMetadata,
    pub out: PathBuf,
}

/// One weighted/capped group of evidence bundles passed to `twain db-merge`.
#[derive(Debug, Clone)]
pub struct GroupSpec {
    pub name: String,
    pub paths: Vec<PathBuf>,
    pub weight: f64,
    /// Optional cap on positive log10 prior odds contributed by this group (None = global max_log10).
    pub cap: Option<f64>,
}

impl GroupSpec {
    /// Parses `<path>[,<path>...][:weight=<f>,cap=<f>,name=<s>]` (also accepting short keys `w`, `c`).
    pub fn parse(spec: &str) -> Result<Self> {
        let (path_part, opts_part) = match spec.rsplit_once(':') {
            Some((lhs, rhs))
                if !lhs.is_empty()
                    && !rhs.is_empty()
                    && rhs.split(',').all(|tok| tok.contains('=')) =>
            {
                (lhs, Some(rhs))
            }
            _ => (spec, None),
        };
        let paths: Vec<PathBuf> = path_part
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .collect();
        if paths.is_empty() {
            bail!("empty path in --group '{spec}'");
        }
        let mut weight = 1.0f64;
        let mut cap: Option<f64> = None;
        let mut name: Option<String> = None;
        if let Some(opts) = opts_part {
            for tok in opts.split(',') {
                let (k, v) = tok
                    .split_once('=')
                    .with_context(|| format!("invalid group option '{tok}' in '{spec}'"))?;
                match k.trim() {
                    "weight" | "w" => {
                        weight = v
                            .trim()
                            .parse::<f64>()
                            .with_context(|| format!("invalid weight '{v}' in '{spec}'"))?;
                    }
                    "cap" | "c" => {
                        let c = v
                            .trim()
                            .parse::<f64>()
                            .with_context(|| format!("invalid cap '{v}' in '{spec}'"))?;
                        cap = Some(c);
                    }
                    "name" => {
                        let n = v.trim();
                        if n.is_empty() {
                            bail!("empty group name in '{spec}'");
                        }
                        name = Some(n.to_string());
                    }
                    other => bail!("unknown group option '{other}' in '{spec}' (expected weight, cap, name)"),
                }
            }
        }
        if !weight.is_finite() || weight < 0.0 {
            bail!("group weight must be finite and >= 0 (got {weight} in '{spec}')");
        }
        if let Some(c) = cap {
            if !c.is_finite() || c < 0.0 {
                bail!("group cap must be finite and >= 0 (got {c} in '{spec}')");
            }
        }
        let default_name = paths[0]
            .file_stem()
            .or_else(|| paths[0].file_name())
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "group".into());
        Ok(Self { name: name.unwrap_or(default_name), paths, weight, cap })
    }
}

pub struct MergeOptions {
    pub groups: Vec<GroupSpec>,
    /// Runs to leave out when merging (for leave-one-run-out snapshots).
    pub exclude_runs: Vec<String>,
    pub compile: CompileOptions,
    /// Write a merged evidence bundle instead of a compiled prior snapshot.
    pub emit_bundle: bool,
    pub metadata: BundleMetadata,
    pub out: PathBuf,
}

/// Exact sample-exclusion rules loaded from one or more manifest files.
#[cfg(feature = "native")]
#[derive(Default, Debug)]
struct SampleExclusions {
    /// Sample names excluded from every run.
    any_run: HashSet<String>,
    /// Per-run excluded sample names (`run -> {sample, ...}`).
    by_run: HashMap<String, HashSet<String>>,
}

#[cfg(feature = "native")]
impl SampleExclusions {
    fn is_excluded(&self, run: &str, sample: &str) -> bool {
        self.any_run.contains(sample)
            || self.by_run.get(run).is_some_and(|samples| samples.contains(sample))
    }

    fn rule_count(&self) -> usize {
        self.any_run.len() + self.by_run.values().map(HashSet::len).sum::<usize>()
    }
}

/// Loads one or more sample-exclusion manifests.
///
/// Accepts:
/// - 1-column lines (`sample`): excludes `sample` in every run.
/// - 2+-column tab-separated lines (`run\tsample[\treason...]`, extra columns ignored): excludes
///   `sample` in `run`, or in every run when `run` is `*` or empty.
///
/// Blank lines, `#` comments, and an optional header row (`sample`/`sample_id`/`sample_name`, or
/// `run`/`run_id`/`run_name` + `sample`/`sample_id`/`sample_name`) are skipped.
#[cfg(feature = "native")]
fn load_exclude_samples(paths: &[PathBuf]) -> Result<SampleExclusions> {
    let mut out = SampleExclusions::default();
    for path in paths {
        let text = fs::read_to_string(path)
            .with_context(|| format!("reading sample-exclusion manifest {}", path.display()))?;
        let mut saw_row = false;
        for (idx, raw) in text.lines().enumerate() {
            let line = raw.trim_end_matches('\r');
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            if line.contains('\t') {
                let mut cols = line.split('\t');
                let run = cols.next().unwrap_or("").trim();
                let sample = cols.next().unwrap_or("").trim();
                if !saw_row
                    && matches!(run.to_ascii_lowercase().as_str(), "run" | "run_id" | "run_name")
                    && matches!(
                        sample.to_ascii_lowercase().as_str(),
                        "sample" | "sample_id" | "sample_name"
                    )
                {
                    saw_row = true;
                    continue;
                }
                if sample.is_empty() {
                    bail!(
                        "{}:{}: empty sample name in exclusion manifest",
                        path.display(),
                        idx + 1
                    );
                }
                saw_row = true;
                if run.is_empty() || run == "*" {
                    out.any_run.insert(sample.to_string());
                } else {
                    out.by_run.entry(run.to_string()).or_default().insert(sample.to_string());
                }
            } else {
                if !saw_row
                    && matches!(
                        trimmed.to_ascii_lowercase().as_str(),
                        "sample" | "sample_id" | "sample_name"
                    )
                {
                    saw_row = true;
                    continue;
                }
                saw_row = true;
                out.any_run.insert(trimmed.to_string());
            }
        }
    }
    Ok(out)
}

/// Compact set of distinct run indices where an allele was observed (zero heap allocations for up
/// to 128 runs, exact for arbitrary run counts and non-adjacent repeat runs).
enum RunSet {
    Bits(u128),
    Many(Box<Vec<u32>>),
}

impl Default for RunSet {
    fn default() -> Self {
        Self::Bits(0)
    }
}

impl RunSet {
    fn insert(&mut self, run_idx: u32) {
        match self {
            RunSet::Bits(mask) if run_idx < 128 => *mask |= 1u128 << run_idx,
            RunSet::Bits(mask) => {
                let mut v = Vec::with_capacity(mask.count_ones() as usize + 1);
                let mut m = *mask;
                while m != 0 {
                    let tz = m.trailing_zeros();
                    v.push(tz);
                    m &= m - 1;
                }
                v.push(run_idx);
                *self = RunSet::Many(Box::new(v));
            }
            RunSet::Many(v) => {
                if !v.contains(&run_idx) {
                    v.push(run_idx);
                }
            }
        }
    }

    fn len(&self) -> u32 {
        match self {
            RunSet::Bits(mask) => mask.count_ones(),
            RunSet::Many(v) => v.len() as u32,
        }
    }
}

#[derive(Default)]
struct StreamEntry {
    major_samples: u64,
    major_runs: RunSet,
    low_samples: u64,
    low_runs: RunSet,
    max_share: f64,
    total_pairs: u64,
}

/// Per-haplotype sufficient statistics stored in an evidence bundle.
#[derive(Debug, Default, Clone)]
pub struct BundleEntry {
    pub major_samples: u64,
    pub major_runs: u32,
    pub low_samples: u64,
    pub low_runs: u32,
    pub max_share: f64,
    pub total_pairs: u64,
}

impl BundleEntry {
    fn add_disjoint(&mut self, other: &Self) {
        self.major_samples += other.major_samples;
        self.major_runs += other.major_runs;
        self.low_samples += other.low_samples;
        self.low_runs += other.low_runs;
        if other.max_share > self.max_share {
            self.max_share = other.max_share;
        }
        self.total_pairs += other.total_pairs;
    }
}

/// Sample-ID-free allele evidence bundle for one or more runs.
///
/// Forms an exact monoid under disjoint-run union (`Bundle::merge_disjoint`).
#[derive(Debug, Clone)]
pub struct Bundle {
    pub pass1_version: String,
    pub runs: Vec<String>,
    pub n_samples: u64,
    pub thresholds: BundleThresholds,
    pub metadata: BundleMetadata,
    pub locus_samples: HashMap<String, u64>,
    pub entries: HashMap<String, HashMap<String, BundleEntry>>,
    pub content_hash: String,
}

impl Bundle {
    fn format_body(&self) -> String {
        let mut s = String::new();
        let mut loci: Vec<(&str, u64)> = self.locus_samples.iter().map(|(l, &n)| (l.as_str(), n)).collect();
        loci.sort_by(|a, b| a.0.cmp(b.0));
        for (locus, n) in loci {
            let _ = writeln!(s, "L\t{locus}\t{n}");
        }
        let mut haps: Vec<(&str, &str, &BundleEntry)> = self
            .entries
            .iter()
            .flat_map(|(l, m)| m.iter().map(move |(q, e)| (l.as_str(), q.as_str(), e)))
            .collect();
        haps.sort_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)));
        for (locus, seq, e) in haps {
            let _ = writeln!(
                s,
                "H\t{locus}\t{seq}\t{}\t{}\t{}\t{}\t{:.6}\t{}",
                e.major_samples, e.major_runs, e.low_samples, e.low_runs, e.max_share, e.total_pairs
            );
        }
        s
    }

    pub fn to_tsv(&self) -> Result<String> {
        let body = self.format_body();
        let hash = format!("{:016x}", fnv1a64(body.as_bytes()));
        let mut out = String::new();
        writeln!(out, "# twain allele evidence bundle v1 (twain {})", env!("CARGO_PKG_VERSION"))?;
        writeln!(out, "# pass1_version: {}", self.pass1_version)?;
        writeln!(out, "# runs: {}", self.runs.join(","))?;
        writeln!(out, "# samples: {}", self.n_samples)?;
        writeln!(out, "# thresholds: {}", self.thresholds.fmt_header())?;
        if let Some(r) = &self.metadata.region {
            writeln!(out, "# region: {r}")?;
        }
        if let Some(l) = &self.metadata.lab {
            writeln!(out, "# lab: {l}")?;
        }
        if let Some(p) = &self.metadata.panel {
            writeln!(out, "# panel: {p}")?;
        }
        writeln!(out, "# content_hash: {hash}")?;
        out.push_str(&body);
        Ok(out)
    }

    pub fn write(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let text = self.to_tsv()?;
        fs::write(path, text).with_context(|| format!("writing bundle {}", path.display()))?;
        Ok(())
    }

    pub fn parse(text: &str) -> Result<Self> {
        let mut saw_magic = false;
        let mut pass1_version = crate::call::PASS1_VERSION.to_string();
        let mut runs: Vec<String> = Vec::new();
        let mut n_samples = 0u64;
        let mut thresholds: Option<BundleThresholds> = None;
        let mut metadata = BundleMetadata::default();
        let mut content_hash = String::new();
        let mut locus_samples: HashMap<String, u64> = HashMap::new();
        let mut entries: HashMap<String, HashMap<String, BundleEntry>> = HashMap::new();

        for (line_no, raw) in text.lines().enumerate() {
            let line = raw.trim_end_matches('\r');
            if let Some(rest) = line.strip_prefix("# ") {
                if rest.starts_with("twain allele evidence bundle") {
                    saw_magic = true;
                } else if let Some(v) = rest.strip_prefix("pass1_version: ") {
                    pass1_version = v.trim().to_string();
                } else if let Some(v) = rest.strip_prefix("runs: ") {
                    runs = v
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect();
                } else if let Some(v) = rest.strip_prefix("samples: ") {
                    n_samples = v.trim().parse()?;
                } else if let Some(v) = rest.strip_prefix("thresholds: ") {
                    thresholds = Some(BundleThresholds::parse_header(v)?);
                } else if let Some(v) = rest.strip_prefix("region: ") {
                    metadata.region = Some(v.trim().to_string());
                } else if let Some(v) = rest.strip_prefix("lab: ") {
                    metadata.lab = Some(v.trim().to_string());
                } else if let Some(v) = rest.strip_prefix("panel: ") {
                    metadata.panel = Some(v.trim().to_string());
                } else if let Some(v) = rest.strip_prefix("content_hash: ") {
                    content_hash = v.trim().to_string();
                }
                continue;
            }
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let f: Vec<&str> = line.split('\t').collect();
            match f.as_slice() {
                ["L", locus, n] => {
                    locus_samples.insert((*locus).to_string(), n.parse()?);
                }
                ["H", locus, seq, maj_s, maj_r, low_s, low_r, max_sh, tot_p] => {
                    entries.entry((*locus).to_string()).or_default().insert(
                        (*seq).to_string(),
                        BundleEntry {
                            major_samples: maj_s.parse()?,
                            major_runs: maj_r.parse()?,
                            low_samples: low_s.parse()?,
                            low_runs: low_r.parse()?,
                            max_share: max_sh.parse()?,
                            total_pairs: tot_p.parse()?,
                        },
                    );
                }
                _ => bail!("line {}: malformed bundle record '{}'", line_no + 1, line),
            }
        }
        if !saw_magic {
            bail!("not a twain allele evidence bundle (missing bundle header; pass bundles built with `twain db-bundle`)");
        }
        let thresholds = thresholds.context("bundle missing # thresholds header")?;
        if runs.is_empty() {
            bail!("bundle missing # runs header");
        }
        let mut bundle = Self {
            pass1_version,
            runs,
            n_samples,
            thresholds,
            metadata,
            locus_samples,
            entries,
            content_hash: String::new(),
        };
        let computed = format!("{:016x}", fnv1a64(bundle.format_body().as_bytes()));
        if !content_hash.is_empty() && content_hash != computed {
            bail!("bundle content_hash mismatch (header {content_hash}, computed {computed})");
        }
        bundle.content_hash = computed;
        Ok(bundle)
    }

    pub fn load(path: &Path) -> Result<Self> {
        let text = fs::read_to_string(path).with_context(|| format!("reading bundle {}", path.display()))?;
        Self::parse(&text).with_context(|| format!("parsing bundle {}", path.display()))
    }

    /// Combines one or more run-disjoint bundles into a single bundle, verifying matching
    /// `pass1_version`, matching `thresholds`, and zero run overlap.
    pub fn merge_disjoint(bundles: &[Bundle], metadata: BundleMetadata) -> Result<Self> {
        if bundles.is_empty() {
            bail!("cannot merge zero bundles");
        }
        let pass1_version = bundles[0].pass1_version.clone();
        let thresholds = bundles[0].thresholds;
        let mut seen_runs: BTreeSet<String> = BTreeSet::new();
        let mut n_samples = 0u64;
        let mut locus_samples: HashMap<String, u64> = HashMap::new();
        let mut entries: HashMap<String, HashMap<String, BundleEntry>> = HashMap::new();

        for b in bundles {
            if b.pass1_version != pass1_version {
                bail!(
                    "bundle pass1_version mismatch: {} vs {} (runs {})",
                    b.pass1_version,
                    pass1_version,
                    b.runs.join(",")
                );
            }
            if !b.thresholds.approx_eq(&thresholds) {
                bail!(
                    "bundle thresholds mismatch: [{}] vs [{}] (runs {})",
                    b.thresholds.fmt_header(),
                    thresholds.fmt_header(),
                    b.runs.join(",")
                );
            }
            for r in &b.runs {
                if !seen_runs.insert(r.clone()) {
                    bail!("duplicate run '{r}' across merged bundles (runs must be disjoint to avoid double-counting)");
                }
            }
            n_samples += b.n_samples;
            for (locus, &n) in &b.locus_samples {
                *locus_samples.entry(locus.clone()).or_insert(0) += n;
            }
            for (locus, by_seq) in &b.entries {
                let dst = entries.entry(locus.clone()).or_default();
                for (seq, e) in by_seq {
                    dst.entry(seq.clone()).or_default().add_disjoint(e);
                }
            }
        }
        let mut out = Self {
            pass1_version,
            runs: seen_runs.into_iter().collect(),
            n_samples,
            thresholds,
            metadata,
            locus_samples,
            entries,
            content_hash: String::new(),
        };
        out.content_hash = format!("{:016x}", fnv1a64(out.format_body().as_bytes()));
        Ok(out)
    }
}

#[cfg(feature = "native")]
fn string_col<'a>(b: &'a arrow_array::RecordBatch, name: &str) -> Result<&'a StringArray> {
    b.column_by_name(name)
        .and_then(|c| c.as_any().downcast_ref::<StringArray>())
        .with_context(|| format!("no string column {name}"))
}

#[cfg(feature = "native")]
fn u64_col<'a>(b: &'a arrow_array::RecordBatch, name: &str) -> Result<&'a UInt64Array> {
    b.column_by_name(name)
        .and_then(|c| c.as_any().downcast_ref::<UInt64Array>())
        .with_context(|| format!("no u64 column {name}"))
}

/// Streaming builder for a single-run evidence bundle directly from decoded Pass-1 `LocusEvidence`
/// (used by WebAssembly / browser runs where Level-1 lives in OPFS `.tpe1` blobs instead of Parquet).
pub struct EvidenceBundleBuilder {
    run_name: String,
    thresholds: BundleThresholds,
    metadata: BundleMetadata,
    n_samples: u64,
    locus_samples: HashMap<String, u64>,
    entries: HashMap<String, HashMap<String, StreamEntry>>,
}

impl EvidenceBundleBuilder {
    pub fn new(run_name: String, thresholds: BundleThresholds, metadata: BundleMetadata) -> Self {
        Self {
            run_name,
            thresholds,
            metadata,
            n_samples: 0,
            locus_samples: HashMap::new(),
            entries: HashMap::new(),
        }
    }

    /// Observe one non-control sample's Pass-1 `LocusEvidence` records.
    pub fn observe_sample(&mut self, ev: &[crate::call::LocusEvidence]) {
        self.n_samples += 1;
        for loc in ev {
            if loc.haplotypes.is_empty() {
                continue;
            }
            let haps: Vec<(String, u64)> = loc
                .haplotypes
                .iter()
                .map(|h| (String::from_utf8_lossy(&h.seq).into_owned(), h.reads))
                .collect();
            flush_locus_group(
                &loc.locus,
                &haps,
                0,
                &self.thresholds,
                &mut self.locus_samples,
                &mut self.entries,
            );
        }
    }

    pub fn finish(self) -> Bundle {
        let entries: HashMap<String, HashMap<String, BundleEntry>> = self
            .entries
            .into_iter()
            .map(|(locus, by_seq)| {
                let converted = by_seq
                    .into_iter()
                    .map(|(seq, e)| {
                        (
                            seq,
                            BundleEntry {
                                major_samples: e.major_samples,
                                major_runs: e.major_runs.len(),
                                low_samples: e.low_samples,
                                low_runs: e.low_runs.len(),
                                max_share: e.max_share,
                                total_pairs: e.total_pairs,
                            },
                        )
                    })
                    .collect();
                (locus, converted)
            })
            .collect();
        let mut bundle = Bundle {
            pass1_version: crate::call::PASS1_VERSION.to_string(),
            runs: vec![self.run_name],
            n_samples: self.n_samples,
            thresholds: self.thresholds,
            metadata: self.metadata,
            locus_samples: self.locus_samples,
            entries,
            content_hash: String::new(),
        };
        bundle.content_hash = format!("{:016x}", fnv1a64(bundle.format_body().as_bytes()));
        bundle
    }
}

/// Compiles one or more per-run evidence bundles into a canonical `db.tsv` allele prior snapshot
/// (bit-for-bit identical format & math to `twain db-merge`, usable in both native and WASM builds).
pub fn compile_snapshot_from_bundles(bundles: &[Bundle], compile: &CompileOptions) -> Result<String> {
    if bundles.is_empty() {
        bail!("at least one evidence bundle is required to compile a prior snapshot");
    }
    // Disambiguate colliding local run labels so two distinct runs with the same display name can be combined.
    let mut used_runs: HashSet<String> = HashSet::new();
    let mut normalized: Vec<Bundle> = Vec::with_capacity(bundles.len());
    for b in bundles {
        let mut clone = b.clone();
        clone.runs = b
            .runs
            .iter()
            .map(|r| {
                if used_runs.insert(r.clone()) {
                    r.clone()
                } else {
                    let mut suffix = 2usize;
                    loop {
                        let cand = format!("{r}_{suffix}");
                        if used_runs.insert(cand.clone()) {
                            break cand;
                        }
                        suffix += 1;
                    }
                }
            })
            .collect();
        normalized.push(clone);
    }

    let merged = Bundle::merge_disjoint(&normalized, BundleMetadata::default())?;
    let rows = compile_groups(
        &[CompiledGroup { name: "runs", bundle: &merged, weight: 1.0, cap: None }],
        compile,
    );
    let body = format_snapshot_body(&rows);
    let hash = format!("{:016x}", fnv1a64(body.as_bytes()));

    let mut bundle_hashes: BTreeSet<String> = BTreeSet::new();
    for b in bundles {
        if !b.content_hash.is_empty() {
            bundle_hashes.insert(b.content_hash.clone());
        }
    }

    let t = merged.thresholds;
    let mut s = String::new();
    writeln!(s, "# twain allele database snapshot (twain {})", env!("CARGO_PKG_VERSION"))?;
    writeln!(s, "# runs: {}", merged.runs.join(","))?;
    writeln!(
        s,
        "# groups: runs(runs={},samples={},w=1,cap=global)",
        merged.runs.len(),
        merged.n_samples
    )?;
    if !bundle_hashes.is_empty() {
        writeln!(s, "# bundle_hashes: {}", bundle_hashes.into_iter().collect::<Vec<_>>().join(","))?;
    }
    writeln!(s, "# samples kept: {}", merged.n_samples)?;
    writeln!(
        s,
        "# major: share >= {} and pairs >= {} (min_samples={}, min_runs={}); artifact: below major, share >= {} and pairs >= {} in >= {} samples, >= {} runs and >= {} of covering samples; min_locus_pairs={}; log10 odds in [-{}, {}]",
        t.major_share,
        t.major_pairs,
        compile.min_major_samples,
        compile.min_major_runs,
        t.low_share,
        t.low_min_pairs,
        compile.min_artifact_samples,
        compile.min_artifact_runs,
        compile.min_artifact_fraction,
        t.min_locus_pairs,
        compile.max_neg_log10,
        compile.max_log10
    )?;
    writeln!(s, "# content_hash: {hash}")?;
    s.push_str(&body);
    Ok(s)
}

fn flush_locus_group(
    locus: &str,
    haps: &[(String, u64)],
    run_idx: u32,
    t: &BundleThresholds,
    locus_samples: &mut HashMap<String, u64>,
    entries: &mut HashMap<String, HashMap<String, StreamEntry>>,
) {
    if haps.is_empty() {
        return;
    }
    let tot: u64 = haps.iter().map(|h| h.1).sum();
    if tot < t.min_locus_pairs {
        return;
    }
    if let Some(c) = locus_samples.get_mut(locus) {
        *c += 1;
    } else {
        locus_samples.insert(locus.to_string(), 1);
    }
    let tot_f = tot as f64;
    let has_qualifying = haps.iter().any(|(_, n)| {
        let share = *n as f64 / tot_f;
        (share >= t.major_share && *n >= t.major_pairs) || (share >= t.low_share && *n >= t.low_min_pairs)
    });
    if !has_qualifying {
        return;
    }
    if !entries.contains_key(locus) {
        entries.insert(locus.to_string(), HashMap::new());
    }
    let map = entries.get_mut(locus).unwrap();
    for (seq, n) in haps {
        let share = *n as f64 / tot_f;
        let is_major = share >= t.major_share && *n >= t.major_pairs;
        let is_low = !is_major && share >= t.low_share && *n >= t.low_min_pairs;
        if !is_major && !is_low {
            continue;
        }
        let e = if let Some(e) = map.get_mut(seq.as_str()) {
            e
        } else {
            map.entry(seq.clone()).or_default()
        };
        if share > e.max_share {
            e.max_share = share;
        }
        e.total_pairs += *n;
        if is_major {
            e.major_samples += 1;
            e.major_runs.insert(run_idx);
        } else {
            e.low_samples += 1;
            e.low_runs.insert(run_idx);
        }
    }
}

/// Streams one run's `haplotype.parquet` per contiguous `(sample, locus)` group (rows are written
/// sorted by `(sample, locus, hap)` by `level1::write`), holding only one locus's haplotypes in
/// memory at a time and returning the number of kept samples seen in the run.
#[cfg(feature = "native")]
fn stream_run(
    path: &Path,
    run_idx: u32,
    keep: &dyn Fn(&str) -> bool,
    t: &BundleThresholds,
    locus_samples: &mut HashMap<String, u64>,
    entries: &mut HashMap<String, HashMap<String, StreamEntry>>,
) -> Result<u64> {
    let file = File::open(path).with_context(|| format!("opening {}", path.display()))?;
    let builder = ParquetRecordBatchReaderBuilder::try_new(file)?;
    let indices = [
        builder.schema().index_of("sample").context("no string column sample")?,
        builder.schema().index_of("locus").context("no string column locus")?,
        builder.schema().index_of("seq").context("no string column seq")?,
        builder.schema().index_of("pairs").context("no u64 column pairs")?,
    ];
    let mask = ProjectionMask::roots(builder.parquet_schema(), indices);
    let reader = builder.with_projection(mask).with_batch_size(crate::level1::READ_BATCH_SIZE).build()?;

    let mut cur_sample = String::new();
    let mut cur_locus = String::new();
    let mut has_sample = false;
    let mut cur_keep = false;
    let mut n_samples = 0u64;
    let mut cur_haps: Vec<(String, u64)> = Vec::new();
    let mut finished_samples: HashSet<String> = HashSet::new();
    let mut finished_loci: HashSet<String> = HashSet::new();

    for batch in reader {
        let b = batch?;
        let (s, l, q, n) = (
            string_col(&b, "sample")?,
            string_col(&b, "locus")?,
            string_col(&b, "seq")?,
            u64_col(&b, "pairs")?,
        );
        for i in 0..b.num_rows() {
            let sample = s.value(i);
            if !has_sample || sample != cur_sample {
                if has_sample {
                    if cur_keep {
                        flush_locus_group(&cur_locus, &cur_haps, run_idx, t, locus_samples, entries);
                    }
                    finished_samples.insert(cur_sample.clone());
                }
                if finished_samples.contains(sample) {
                    bail!("{} is not grouped by sample (saw {sample} again)", path.display());
                }
                cur_haps.clear();
                cur_locus.clear();
                finished_loci.clear();
                cur_sample.clear();
                cur_sample.push_str(sample);
                has_sample = true;
                cur_keep = keep(sample);
                if cur_keep {
                    n_samples += 1;
                }
            }
            if !cur_keep {
                continue;
            }
            let locus = l.value(i);
            if locus != cur_locus {
                if !cur_locus.is_empty() {
                    flush_locus_group(&cur_locus, &cur_haps, run_idx, t, locus_samples, entries);
                    finished_loci.insert(cur_locus.clone());
                }
                if finished_loci.contains(locus) {
                    bail!("{} is not grouped by locus within sample {sample} (saw {locus} again)", path.display());
                }
                cur_haps.clear();
                cur_locus.clear();
                cur_locus.push_str(locus);
            }
            cur_haps.push((q.value(i).to_string(), n.value(i)));
        }
    }
    if cur_keep {
        flush_locus_group(&cur_locus, &cur_haps, run_idx, t, locus_samples, entries);
    }
    Ok(n_samples)
}

#[cfg(feature = "native")]
fn collect_bundle_from_level1(
    level1_dir: &Path,
    runs: &[String],
    include_prefixes: &[String],
    exclude_substrings: &[String],
    exclusions: &SampleExclusions,
    thresholds: BundleThresholds,
    metadata: BundleMetadata,
) -> Result<Bundle> {
    if runs.is_empty() {
        bail!("--runs must list at least one run");
    }
    let exclude_lower: Vec<String> = exclude_substrings.iter().map(|x| x.to_ascii_lowercase()).collect();
    let mut stream_entries: HashMap<String, HashMap<String, StreamEntry>> = HashMap::new();
    let mut locus_samples: HashMap<String, u64> = HashMap::new();
    let mut n_samples = 0u64;
    let mut run_ids: HashMap<&str, u32> = HashMap::new();
    let mut unique_runs: BTreeSet<String> = BTreeSet::new();

    for run in runs {
        let next_id = run_ids.len() as u32;
        let run_idx = *run_ids.entry(run.as_str()).or_insert(next_id);
        unique_runs.insert(run.clone());
        let path = crate::level1::partition_dir(level1_dir, run)?.join("haplotype.parquet");
        let keep = |s: &str| {
            if !include_prefixes.is_empty() && !include_prefixes.iter().any(|p| s.starts_with(p.as_str())) {
                return false;
            }
            if exclusions.is_excluded(run, s) {
                return false;
            }
            if exclude_lower.is_empty() {
                return true;
            }
            let low = s.to_ascii_lowercase();
            !exclude_lower.iter().any(|x| low.contains(x.as_str()))
        };
        n_samples += stream_run(&path, run_idx, &keep, &thresholds, &mut locus_samples, &mut stream_entries)?;
    }

    let entries: HashMap<String, HashMap<String, BundleEntry>> = stream_entries
        .into_iter()
        .map(|(locus, by_seq)| {
            let converted = by_seq
                .into_iter()
                .map(|(seq, e)| {
                    (
                        seq,
                        BundleEntry {
                            major_samples: e.major_samples,
                            major_runs: e.major_runs.len(),
                            low_samples: e.low_samples,
                            low_runs: e.low_runs.len(),
                            max_share: e.max_share,
                            total_pairs: e.total_pairs,
                        },
                    )
                })
                .collect();
            (locus, converted)
        })
        .collect();

    let mut bundle = Bundle {
        pass1_version: crate::level1::PASS1_VERSION.to_string(),
        runs: unique_runs.into_iter().collect(),
        n_samples,
        thresholds,
        metadata,
        locus_samples,
        entries,
        content_hash: String::new(),
    };
    bundle.content_hash = format!("{:016x}", fnv1a64(bundle.format_body().as_bytes()));
    Ok(bundle)
}

struct CompiledGroup<'a> {
    name: &'a str,
    bundle: &'a Bundle,
    weight: f64,
    cap: Option<f64>,
}

struct SnapshotRow {
    locus: String,
    seq: String,
    major_samples: u64,
    major_runs: u32,
    low_samples: u64,
    locus_samples: u64,
    log10_odds: f64,
}

fn compile_groups(groups: &[CompiledGroup<'_>], c: &CompileOptions) -> Vec<SnapshotRow> {
    let mut total_locus_samples: HashMap<&str, u64> = HashMap::new();
    // (locus, seq) -> (total_major_samples, total_major_runs, total_low_samples, total_low_runs, eff_major)
    let mut agg: BTreeMap<(&str, &str), (u64, u32, u64, u32, f64)> = BTreeMap::new();

    for g in groups {
        for (locus, &n) in &g.bundle.locus_samples {
            *total_locus_samples.entry(locus.as_str()).or_insert(0) += n;
        }
        let cap_log10 = g.cap.unwrap_or(c.max_log10).min(c.max_log10);
        let max_eff = 10f64.powf(cap_log10) - 1.0;
        for (locus, by_seq) in &g.bundle.entries {
            for (seq, e) in by_seq {
                let eff_g = (g.weight * e.major_samples as f64).min(max_eff);
                let acc = agg.entry((locus.as_str(), seq.as_str())).or_insert((0, 0, 0, 0, 0.0));
                acc.0 += e.major_samples;
                acc.1 += e.major_runs;
                acc.2 += e.low_samples;
                acc.3 += e.low_runs;
                acc.4 += eff_g;
            }
        }
    }

    let mut rows = Vec::new();
    for ((locus, seq), (maj_s, maj_r, low_s, low_r, eff_major)) in agg {
        let cover = *total_locus_samples.get(locus).unwrap_or(&0);
        let is_major = maj_s >= c.min_major_samples && maj_r >= c.min_major_runs;
        let odds = if is_major {
            if eff_major > 0.0 {
                (1.0 + eff_major).log10().min(c.max_log10)
            } else {
                // Real biological major in a zero-weighted group: keep neutral (neither boosted nor penalized).
                continue;
            }
        } else if low_s >= c.min_artifact_samples
            && low_r >= c.min_artifact_runs
            && (low_s as f64) >= c.min_artifact_fraction * (cover as f64)
        {
            -(1.0 + (low_s as f64 / c.min_artifact_samples.max(1) as f64).log10()).min(c.max_neg_log10)
        } else {
            continue;
        };
        rows.push(SnapshotRow {
            locus: locus.to_string(),
            seq: seq.to_string(),
            major_samples: maj_s,
            major_runs: maj_r,
            low_samples: low_s,
            locus_samples: cover,
            log10_odds: odds,
        });
    }
    rows
}

fn format_snapshot_body(rows: &[SnapshotRow]) -> String {
    let mut body = String::new();
    let _ = writeln!(body, "locus\tseq\tmajor_samples\tmajor_runs\tlow_samples\tlocus_samples\tlog10_odds");
    for r in rows {
        let _ = writeln!(
            body,
            "{}\t{}\t{}\t{}\t{}\t{}\t{:.3}",
            r.locus, r.seq, r.major_samples, r.major_runs, r.low_samples, r.locus_samples, r.log10_odds
        );
    }
    body
}

/// Write a sample-ID-free evidence bundle from one or more Level-1 runs (`twain db-bundle`).
#[cfg(feature = "native")]
pub fn bundle(o: &BundleOptions) -> Result<()> {
    let exclusions = load_exclude_samples(&o.exclude_samples)?;
    let b = collect_bundle_from_level1(
        &o.level1_dir,
        &o.runs,
        &o.include_prefixes,
        &o.exclude_substrings,
        &exclusions,
        o.thresholds,
        o.metadata.clone(),
    )?;
    b.write(&o.out)?;
    let n_haps: usize = b.entries.values().map(HashMap::len).sum();
    eprintln!(
        "{} samples across {} run(s); {} loci, {} haplotypes (hash {})",
        b.n_samples,
        b.runs.len(),
        b.locus_samples.len(),
        n_haps,
        b.content_hash
    );
    Ok(())
}

fn expand_bundle_paths(paths: &[PathBuf]) -> Result<Vec<PathBuf>> {
    let mut resolved = Vec::new();
    for p in paths {
        let meta = fs::metadata(p).with_context(|| format!("accessing bundle path {}", p.display()))?;
        if meta.is_dir() {
            let mut dir_files = Vec::new();
            for entry in fs::read_dir(p).with_context(|| format!("reading directory {}", p.display()))? {
                let entry = entry?;
                let ep = entry.path();
                if ep.is_file() && ep.extension().is_some_and(|e| e == "tsv") {
                    dir_files.push(ep);
                }
            }
            dir_files.sort();
            if dir_files.is_empty() {
                bail!("bundle directory {} contains no .tsv files", p.display());
            }
            resolved.extend(dir_files);
        } else {
            resolved.push(p.clone());
        }
    }
    Ok(resolved)
}

/// Merge evidence bundles into a compiled prior snapshot (or a combined bundle with `--emit-bundle`).
pub fn merge(o: &MergeOptions) -> Result<()> {
    if o.groups.is_empty() {
        bail!("at least one --group is required");
    }
    let exclude_runs: HashSet<&str> = o.exclude_runs.iter().map(String::as_str).collect();
    if o.emit_bundle {
        for g in &o.groups {
            if (g.weight - 1.0).abs() > 1e-12 || g.cap.is_some() {
                bail!(
                    "--emit-bundle stores raw unweighted sufficient statistics and cannot be combined with custom weight/cap on group '{}'",
                    g.name
                );
            }
        }
    }

    let mut global_runs: BTreeSet<String> = BTreeSet::new();
    let mut bundle_hashes: BTreeSet<String> = BTreeSet::new();
    let mut ref_pass1: Option<String> = None;
    let mut ref_thresholds: Option<BundleThresholds> = None;
    let mut all_bundles: Vec<Bundle> = Vec::new();
    let mut group_bundles: Vec<(String, Bundle, f64, Option<f64>)> = Vec::new();

    for g in &o.groups {
        let files = expand_bundle_paths(&g.paths)?;
        let mut kept: Vec<Bundle> = Vec::new();
        for f in &files {
            let b = Bundle::load(f)?;
            let excluded_hits: Vec<&str> = b
                .runs
                .iter()
                .map(String::as_str)
                .filter(|r| exclude_runs.contains(r))
                .collect();
            if !excluded_hits.is_empty() {
                if excluded_hits.len() == b.runs.len() {
                    continue;
                }
                bail!(
                    "bundle {} mixes excluded run(s) [{}] with other runs [{}]; use per-run bundles for --exclude-runs",
                    f.display(),
                    excluded_hits.join(","),
                    b.runs.join(",")
                );
            }
            if let Some(p1) = &ref_pass1 {
                if b.pass1_version != *p1 {
                    bail!(
                        "bundle {} has pass1_version {} (expected {})",
                        f.display(),
                        b.pass1_version,
                        p1
                    );
                }
            } else {
                ref_pass1 = Some(b.pass1_version.clone());
            }
            if let Some(t) = ref_thresholds {
                if !b.thresholds.approx_eq(&t) {
                    bail!(
                        "bundle {} has thresholds [{}] (expected [{}])",
                        f.display(),
                        b.thresholds.fmt_header(),
                        t.fmt_header()
                    );
                }
            } else {
                ref_thresholds = Some(b.thresholds);
            }
            for r in &b.runs {
                if !global_runs.insert(r.clone()) {
                    bail!(
                        "duplicate run '{r}' in bundle {} (runs across merged groups must be disjoint)",
                        f.display()
                    );
                }
            }
            if !b.content_hash.is_empty() {
                bundle_hashes.insert(b.content_hash.clone());
            }
            kept.push(b);
        }
        if kept.is_empty() {
            continue;
        }
        if o.emit_bundle {
            all_bundles.extend(kept);
        } else {
            let merged_group = Bundle::merge_disjoint(&kept, BundleMetadata::default())?;
            group_bundles.push((g.name.clone(), merged_group, g.weight, g.cap));
        }
    }

    if o.emit_bundle {
        if all_bundles.is_empty() {
            bail!("no bundles remained after --exclude-runs");
        }
        let merged = Bundle::merge_disjoint(&all_bundles, o.metadata.clone())?;
        merged.write(&o.out)?;
        let n_haps: usize = merged.entries.values().map(HashMap::len).sum();
        eprintln!(
            "{} samples across {} run(s); {} loci, {} haplotypes (hash {})",
            merged.n_samples,
            merged.runs.len(),
            merged.locus_samples.len(),
            n_haps,
            merged.content_hash
        );
        return Ok(());
    }

    if group_bundles.is_empty() {
        bail!("no bundles remained after --exclude-runs");
    }

    let compiled_groups: Vec<CompiledGroup<'_>> = group_bundles
        .iter()
        .map(|(name, b, w, cap)| CompiledGroup { name: name.as_str(), bundle: b, weight: *w, cap: *cap })
        .collect();
    let rows = compile_groups(&compiled_groups, &o.compile);
    let body = format_snapshot_body(&rows);
    let hash = format!("{:016x}", fnv1a64(body.as_bytes()));
    let n_samples: u64 = group_bundles.iter().map(|(_, b, _, _)| b.n_samples).sum();
    let thresholds = ref_thresholds.unwrap_or_default();

    let mut s = String::new();
    writeln!(s, "# twain allele database snapshot (twain {})", env!("CARGO_PKG_VERSION"))?;
    writeln!(s, "# runs: {}", global_runs.into_iter().collect::<Vec<_>>().join(","))?;
    let group_desc: Vec<String> = compiled_groups
        .iter()
        .map(|g| {
            let cap_s = g.cap.map_or_else(|| "global".into(), |c| format!("{c}"));
            format!("{}(runs={},samples={},w={},cap={cap_s})", g.name, g.bundle.runs.len(), g.bundle.n_samples, g.weight)
        })
        .collect();
    writeln!(s, "# groups: {}", group_desc.join("; "))?;
    if !bundle_hashes.is_empty() {
        writeln!(s, "# bundle_hashes: {}", bundle_hashes.into_iter().collect::<Vec<_>>().join(","))?;
    }
    if !o.exclude_runs.is_empty() {
        writeln!(s, "# excluded_runs: {}", o.exclude_runs.join(","))?;
    }
    writeln!(s, "# samples kept: {n_samples}")?;
    writeln!(
        s,
        "# major: share >= {} and pairs >= {} (min_samples={}, min_runs={}); artifact: below major, share >= {} and pairs >= {} in >= {} samples, >= {} runs and >= {} of covering samples; min_locus_pairs={}; log10 odds in [-{}, {}]",
        thresholds.major_share,
        thresholds.major_pairs,
        o.compile.min_major_samples,
        o.compile.min_major_runs,
        thresholds.low_share,
        thresholds.low_min_pairs,
        o.compile.min_artifact_samples,
        o.compile.min_artifact_runs,
        o.compile.min_artifact_fraction,
        thresholds.min_locus_pairs,
        o.compile.max_neg_log10,
        o.compile.max_log10
    )?;
    writeln!(s, "# content_hash: {hash}")?;
    s.push_str(&body);
    if let Some(parent) = o.out.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    fs::write(&o.out, s)?;
    let pos = rows.iter().filter(|r| r.log10_odds > 0.0).count();
    eprintln!(
        "{n_samples} samples; {pos} alleles with positive odds, {} artifacts with negative odds (hash {hash})",
        rows.len() - pos
    );
    Ok(())
}

/// One-step shortcut: stream Level-1 runs directly into a compiled prior snapshot (`twain db-build`).
#[cfg(feature = "native")]
pub fn build(o: &BuildOptions) -> Result<()> {
    let exclusions = load_exclude_samples(&o.exclude_samples)?;
    let thresholds = BundleThresholds {
        major_share: o.major_share,
        major_pairs: o.major_pairs,
        low_share: o.low_share,
        low_min_pairs: o.low_min_pairs,
        min_locus_pairs: o.min_locus_pairs,
    };
    let b = collect_bundle_from_level1(
        &o.level1_dir,
        &o.runs,
        &o.include_prefixes,
        &o.exclude_substrings,
        &exclusions,
        thresholds,
        BundleMetadata::default(),
    )?;
    let compile = CompileOptions {
        min_major_samples: o.min_major_samples,
        min_major_runs: o.min_major_runs,
        min_artifact_samples: o.min_artifact_samples,
        min_artifact_runs: o.min_artifact_runs,
        min_artifact_fraction: o.min_artifact_fraction,
        max_log10: o.max_log10,
        max_neg_log10: o.max_neg_log10,
    };
    let rows = compile_groups(
        &[CompiledGroup { name: "all", bundle: &b, weight: 1.0, cap: None }],
        &compile,
    );
    let body = format_snapshot_body(&rows);
    let hash = format!("{:016x}", fnv1a64(body.as_bytes()));

    let mut s = String::new();
    writeln!(s, "# twain allele database snapshot (twain {})", env!("CARGO_PKG_VERSION"))?;
    writeln!(s, "# runs: {}", o.runs.join(","))?;
    let manifest_note = if o.exclude_samples.is_empty() {
        String::new()
    } else {
        let files: Vec<String> = o.exclude_samples.iter().map(|p| p.display().to_string()).collect();
        format!("; exclude-samples: {} rules ({})", exclusions.rule_count(), files.join(","))
    };
    writeln!(
        s,
        "# samples kept: {} (prefixes: {}; excluded: {}{manifest_note})",
        b.n_samples,
        if o.include_prefixes.is_empty() { "all".into() } else { o.include_prefixes.join(",") },
        if o.exclude_substrings.is_empty() { "none".into() } else { o.exclude_substrings.join(",") }
    )?;
    writeln!(
        s,
        "# major: share >= {} and pairs >= {} (min_samples={}, min_runs={}); artifact: below major, share >= {} and pairs >= {} in >= {} samples, >= {} runs and >= {} of covering samples; min_locus_pairs={}; log10 odds in [-{}, {}]",
        o.major_share,
        o.major_pairs,
        o.min_major_samples,
        o.min_major_runs,
        o.low_share,
        o.low_min_pairs,
        o.min_artifact_samples,
        o.min_artifact_runs,
        o.min_artifact_fraction,
        o.min_locus_pairs,
        o.max_neg_log10,
        o.max_log10
    )?;
    writeln!(s, "# content_hash: {hash}")?;
    s.push_str(&body);
    if let Some(parent) = o.out.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    fs::write(&o.out, s)?;
    let pos = rows.iter().filter(|r| r.log10_odds > 0.0).count();
    eprintln!(
        "{} samples; {pos} alleles with positive odds, {} artifacts with negative odds (hash {hash})",
        b.n_samples,
        rows.len() - pos
    );
    Ok(())
}

/// Loaded allele-database snapshot plus its pinned `content_hash`.
pub struct LoadedDb {
    pub odds: HashMap<(String, Vec<u8>), f64>,
    pub content_hash: String,
}

/// Loads a snapshot for calling together with its `content_hash` (from `# content_hash:` header,
/// or computed over the non-comment body if absent).
pub fn load_with_meta(path: &Path) -> Result<LoadedDb> {
    let text = fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    let (odds, content_hash) = crate::pass2::parse_db_str_with_hash(&text)?;
    Ok(LoadedDb { odds, content_hash })
}

/// A snapshot loaded for calling: (locus, seq) -> log10 prior odds.
pub fn load(path: &Path) -> Result<HashMap<(String, Vec<u8>), f64>> {
    Ok(load_with_meta(path)?.odds)
}

#[cfg(all(test, feature = "native"))]
mod tests {
    use super::*;
    use crate::call::{Disagreements, Haplotype, LocusEvidence, Spans};

    fn mk_hap(seq: &[u8], reads: u64) -> Haplotype {
        Haplotype {
            seq: seq.to_vec(),
            reads,
            pairs_with_disagreement: 0,
            spans: Spans::One((0, seq.len() as u32), reads),
            disagreements: Disagreements::default(),
        }
    }

    fn mk_loc(locus: &str, haps: Vec<Haplotype>) -> LocusEvidence {
        LocusEvidence {
            locus: locus.into(),
            ref_len: Some(8),
            overlapping: true,
            pairs_in: haps.iter().map(|h| h.reads).sum(),
            pairs_dropped: 0,
            pairs_joined: 0,
            haplotypes: haps,
        }
    }

    fn snapshot_body(path: &Path) -> String {
        fs::read_to_string(path)
            .unwrap()
            .lines()
            .filter(|l| !l.starts_with('#'))
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn header_hash(path: &Path) -> String {
        fs::read_to_string(path)
            .unwrap()
            .lines()
            .find_map(|l| l.strip_prefix("# content_hash: ").map(str::to_string))
            .expect("missing # content_hash")
    }

    #[test]
    fn streaming_db_build_filters_and_counts_runs() {
        let dir = std::env::temp_dir().join(format!("twain_db_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let ev_r1 = vec![
            vec![mk_loc("loc1", vec![mk_hap(b"AAAAAAAA", 900), mk_hap(b"AAAAAAAT", 10), mk_hap(b"AAAAAAAC", 1)])],
            vec![mk_loc("loc1", vec![mk_hap(b"AAAAAAAA", 800), mk_hap(b"AAAAAAAT", 8)])],
            vec![mk_loc("loc1", vec![mk_hap(b"CCCCCCCC", 500)])], // excluded neg control
        ];
        crate::level1::write(&dir, "R1", &["ZANZ_1".into(), "ZANZ_2".into(), "ZANZ_NEG".into()], &ev_r1).unwrap();
        let ev_r2 = vec![vec![mk_loc("loc1", vec![mk_hap(b"AAAAAAAA", 700), mk_hap(b"AAAAAAAT", 5)])]];
        crate::level1::write(&dir, "R2", &["ZANZ_3".into()], &ev_r2).unwrap();

        let out = dir.join("db.tsv");
        build(&BuildOptions {
            level1_dir: dir.clone(),
            runs: vec!["R1".into(), "R2".into()],
            include_prefixes: vec!["ZANZ".into()],
            exclude_substrings: vec!["neg".into()],
            exclude_samples: Vec::new(),
            out: out.clone(),
            major_share: 0.2,
            major_pairs: 50,
            low_share: 0.001,
            min_major_samples: 1,
            min_major_runs: 1,
            min_artifact_samples: 3,
            min_artifact_runs: 1,
            min_artifact_fraction: 0.05,
            max_log10: 2.0,
            max_neg_log10: 2.0,
            low_min_pairs: 2,
            min_locus_pairs: 100,
        })
        .unwrap();

        let loaded = load(&out).unwrap();
        // AAAAAAAA: major in 3 kept samples across 2 runs -> log10(4) = 0.602
        assert!((loaded[&("loc1".into(), b"AAAAAAAA".to_vec())] - 0.602).abs() < 1e-3);
        // AAAAAAAT: low in 3/3 kept samples -> -1.000
        assert!((loaded[&("loc1".into(), b"AAAAAAAT".to_vec())] - (-1.0)).abs() < 1e-3);
        // CCCCCCCC (only in excluded NEG) and AAAAAAAC (singleton) must be absent
        assert!(!loaded.contains_key(&("loc1".into(), b"CCCCCCCC".to_vec())));
        assert!(!loaded.contains_key(&("loc1".into(), b"AAAAAAAC".to_vec())));

        let text = fs::read_to_string(&out).unwrap();
        assert!(text.contains("# samples kept: 3 "));
        assert!(text.contains("loc1\tAAAAAAAA\t3\t2\t0\t3\t0.602"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn exclude_samples_manifest_supports_per_run_and_global_rules() {
        let dir = std::env::temp_dir().join(format!("twain_db_excl_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        // R1 has: S_KEEP (AAAA...), S_BOTH (GGGG...), S_R1ONLY (TTTT...), S_WILD (CCCC...)
        // R2 has: S_KEEP (AAAA...), S_BOTH (GGGG...), S_R1ONLY (ATAT...) -- S_R1ONLY is kept in R2!
        let ev_r1 = vec![
            vec![mk_loc("loc1", vec![mk_hap(b"AAAAAAAA", 500)])],
            vec![mk_loc("loc1", vec![mk_hap(b"GGGGGGGG", 500)])],
            vec![mk_loc("loc1", vec![mk_hap(b"TTTTTTTT", 500)])],
            vec![mk_loc("loc1", vec![mk_hap(b"CCCCCCCC", 500)])],
        ];
        crate::level1::write(
            &dir,
            "R1",
            &["S_KEEP".into(), "S_BOTH".into(), "S_R1ONLY".into(), "S_WILD".into()],
            &ev_r1,
        )
        .unwrap();
        let ev_r2 = vec![
            vec![mk_loc("loc1", vec![mk_hap(b"AAAAAAAA", 500)])],
            vec![mk_loc("loc1", vec![mk_hap(b"GGGGGGGG", 500)])],
            vec![mk_loc("loc1", vec![mk_hap(b"ATATATAT", 500)])],
        ];
        crate::level1::write(&dir, "R2", &["S_KEEP".into(), "S_BOTH".into(), "S_R1ONLY".into()], &ev_r2).unwrap();

        let m1 = dir.join("exclude_per_run.tsv");
        fs::write(
            &m1,
            "# master QC exclusions\r\nrun_id\tsample_id\treason\r\nR1\tS_R1ONLY\tblind_control\r\n*\tS_WILD\tknown_3d7\r\nR999\tS_KEEP\tother_run_ignored\r\n",
        )
        .unwrap();
        let m2 = dir.join("exclude_global.txt");
        fs::write(&m2, "sample\nS_BOTH\n\n# trailing comment\n").unwrap();

        let out = dir.join("db.tsv");
        build(&BuildOptions {
            level1_dir: dir.clone(),
            runs: vec!["R1".into(), "R2".into()],
            include_prefixes: Vec::new(),
            exclude_substrings: Vec::new(),
            exclude_samples: vec![m1.clone(), m2.clone()],
            out: out.clone(),
            major_share: 0.2,
            major_pairs: 50,
            low_share: 0.001,
            min_major_samples: 1,
            min_major_runs: 1,
            min_artifact_samples: 3,
            min_artifact_runs: 1,
            min_artifact_fraction: 0.05,
            max_log10: 2.0,
            max_neg_log10: 2.0,
            low_min_pairs: 2,
            min_locus_pairs: 100,
        })
        .unwrap();

        let loaded = load(&out).unwrap();
        // Kept: R1/S_KEEP, R2/S_KEEP, R2/S_R1ONLY -> 3 samples total.
        assert!(loaded.contains_key(&("loc1".into(), b"AAAAAAAA".to_vec())));
        assert!(loaded.contains_key(&("loc1".into(), b"ATATATAT".to_vec())));
        // Excluded across both runs or specifically in R1:
        assert!(!loaded.contains_key(&("loc1".into(), b"GGGGGGGG".to_vec())));
        assert!(!loaded.contains_key(&("loc1".into(), b"TTTTTTTT".to_vec())));
        assert!(!loaded.contains_key(&("loc1".into(), b"CCCCCCCC".to_vec())));

        let text = fs::read_to_string(&out).unwrap();
        assert!(text.contains("# samples kept: 3 "));
        assert!(text.contains("exclude-samples: 4 rules"));

        // Malformed 2-column row with empty sample name must error.
        let bad = dir.join("bad.tsv");
        fs::write(&bad, "R1\t\tmissing_sample\n").unwrap();
        assert!(load_exclude_samples(&[bad]).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bundle_merge_matches_direct_build_bit_for_bit_and_is_monoid() {
        let dir = std::env::temp_dir().join(format!("twain_db_bundle_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Artifact AAAAAAAT appears in 2 samples in R1 and 1 sample in R2 (sub-threshold in each alone,
        // reaches 3/4 when merged!) plus R3 adds another run to test hierarchical bundle->bundle->snapshot.
        let ev_r1 = vec![
            vec![mk_loc("loc1", vec![mk_hap(b"AAAAAAAA", 900), mk_hap(b"AAAAAAAT", 10)])],
            vec![mk_loc("loc1", vec![mk_hap(b"AAAAAAAA", 800), mk_hap(b"AAAAAAAT", 8)])],
        ];
        let ev_r2 = vec![
            vec![mk_loc("loc1", vec![mk_hap(b"AAAAAAAA", 700), mk_hap(b"AAAAAAAT", 6)])],
            vec![mk_loc("loc1", vec![mk_hap(b"CCCCCCCC", 700)])],
        ];
        let ev_r3 = vec![vec![mk_loc("loc1", vec![mk_hap(b"CCCCCCCC", 600), mk_hap(b"AAAAAAAT", 5)])]];
        crate::level1::write(&dir, "R1", &["S1".into(), "S2".into()], &ev_r1).unwrap();
        crate::level1::write(&dir, "R2", &["S3".into(), "S4".into()], &ev_r2).unwrap();
        crate::level1::write(&dir, "R3", &["S5".into()], &ev_r3).unwrap();

        let bdir = dir.join("bundles");
        for r in ["R1", "R2", "R3"] {
            bundle(&BundleOptions {
                level1_dir: dir.clone(),
                runs: vec![r.into()],
                include_prefixes: Vec::new(),
                exclude_substrings: Vec::new(),
                exclude_samples: Vec::new(),
                thresholds: BundleThresholds::default(),
                metadata: BundleMetadata { region: Some("EA".into()), lab: None, panel: Some("v2".into()) },
                out: bdir.join(format!("{r}.tsv")),
            })
            .unwrap();
        }

        // Direct build across R1, R2, R3
        let direct = dir.join("direct.tsv");
        build(&BuildOptions {
            level1_dir: dir.clone(),
            runs: vec!["R1".into(), "R2".into(), "R3".into()],
            include_prefixes: Vec::new(),
            exclude_substrings: Vec::new(),
            exclude_samples: Vec::new(),
            out: direct.clone(),
            major_share: 0.2,
            major_pairs: 50,
            low_share: 0.001,
            min_major_samples: 1,
            min_major_runs: 1,
            min_artifact_samples: 3,
            min_artifact_runs: 1,
            min_artifact_fraction: 0.05,
            max_log10: 2.0,
            max_neg_log10: 2.0,
            low_min_pairs: 2,
            min_locus_pairs: 100,
        })
        .unwrap();

        // Merge directory of bundles directly
        let merged = dir.join("merged.tsv");
        merge(&MergeOptions {
            groups: vec![GroupSpec::parse(bdir.to_str().unwrap()).unwrap()],
            exclude_runs: Vec::new(),
            compile: CompileOptions { min_artifact_fraction: 0.05, ..CompileOptions::default() },
            emit_bundle: false,
            metadata: BundleMetadata::default(),
            out: merged.clone(),
        })
        .unwrap();

        assert_eq!(snapshot_body(&direct), snapshot_body(&merged));
        assert_eq!(header_hash(&direct), header_hash(&merged));

        // Monoid test: merge (R1 + R2) -> combined bundle, then merge combined + R3 -> snapshot
        let r12 = dir.join("r12.bundle.tsv");
        merge(&MergeOptions {
            groups: vec![GroupSpec {
                name: "r12".into(),
                paths: vec![bdir.join("R1.tsv"), bdir.join("R2.tsv")],
                weight: 1.0,
                cap: None,
            }],
            exclude_runs: Vec::new(),
            compile: CompileOptions::default(),
            emit_bundle: true,
            metadata: BundleMetadata { region: Some("EA".into()), ..BundleMetadata::default() },
            out: r12.clone(),
        })
        .unwrap();
        let via_monoid = dir.join("via_monoid.tsv");
        merge(&MergeOptions {
            groups: vec![GroupSpec {
                name: "all".into(),
                paths: vec![r12.clone(), bdir.join("R3.tsv")],
                weight: 1.0,
                cap: None,
            }],
            exclude_runs: Vec::new(),
            compile: CompileOptions { min_artifact_fraction: 0.05, ..CompileOptions::default() },
            emit_bundle: false,
            metadata: BundleMetadata::default(),
            out: via_monoid.clone(),
        })
        .unwrap();
        assert_eq!(snapshot_body(&direct), snapshot_body(&via_monoid));
        assert_eq!(header_hash(&direct), header_hash(&via_monoid));

        // LORO --exclude-runs on per-run bundles succeeds and omits R3; on multi-run r12 it errors.
        let loro = dir.join("loro_no_r3.tsv");
        merge(&MergeOptions {
            groups: vec![GroupSpec::parse(bdir.to_str().unwrap()).unwrap()],
            exclude_runs: vec!["R3".into()],
            compile: CompileOptions { min_artifact_fraction: 0.05, ..CompileOptions::default() },
            emit_bundle: false,
            metadata: BundleMetadata::default(),
            out: loro.clone(),
        })
        .unwrap();
        let loro_loaded = load(&loro).unwrap();
        // Without R3, CCCCCCCC has 1 major sample (log10(2) = 0.301); with R3 it had 2 (0.477).
        assert!((loro_loaded[&("loc1".into(), b"CCCCCCCC".to_vec())] - 0.301).abs() < 1e-3);

        // Multi-run bundle containing an excluded run must fail fast.
        assert!(merge(&MergeOptions {
            groups: vec![GroupSpec { name: "g".into(), paths: vec![r12.clone()], weight: 1.0, cap: None }],
            exclude_runs: vec!["R1".into()],
            compile: CompileOptions::default(),
            emit_bundle: false,
            metadata: BundleMetadata::default(),
            out: dir.join("should_fail.tsv"),
        })
        .is_err());

        // Duplicate run across groups must fail fast.
        assert!(merge(&MergeOptions {
            groups: vec![
                GroupSpec { name: "g1".into(), paths: vec![bdir.join("R1.tsv")], weight: 1.0, cap: None },
                GroupSpec { name: "g2".into(), paths: vec![r12], weight: 0.5, cap: Some(1.0) },
            ],
            exclude_runs: Vec::new(),
            compile: CompileOptions::default(),
            emit_bundle: false,
            metadata: BundleMetadata::default(),
            out: dir.join("dup_fail.tsv"),
        })
        .is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn weighted_capped_groups_pool_artifacts_globally_and_respect_min_major_runs() {
        let dir = std::env::temp_dir().join(format!("twain_db_weight_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Local group (100 samples): LOCAL_SEQ is major in 99 samples; ART_SEQ is low in 2 samples.
        let mut local_entries = HashMap::new();
        local_entries.insert(
            "LOCAL_SEQ".into(),
            BundleEntry { major_samples: 99, major_runs: 2, low_samples: 0, low_runs: 0, max_share: 0.9, total_pairs: 50_000 },
        );
        local_entries.insert(
            "ART_SEQ".into(),
            BundleEntry { major_samples: 0, major_runs: 0, low_samples: 2, low_runs: 1, max_share: 0.01, total_pairs: 20 },
        );
        // CONTAM_ART: major once in 1 run, but low in 20 samples across runs.
        local_entries.insert(
            "CONTAM_ART".into(),
            BundleEntry { major_samples: 1, major_runs: 1, low_samples: 10, low_runs: 2, max_share: 0.3, total_pairs: 200 },
        );
        let b_local = Bundle {
            pass1_version: crate::level1::PASS1_VERSION.to_string(),
            runs: vec!["EA1".into(), "EA2".into()],
            n_samples: 100,
            thresholds: BundleThresholds::default(),
            metadata: BundleMetadata { region: Some("EA".into()), ..BundleMetadata::default() },
            locus_samples: HashMap::from([("loc1".into(), 100)]),
            entries: HashMap::from([("loc1".into(), local_entries)]),
            content_hash: String::new(),
        };

        // External group (1000 samples): EXT_SEQ major in 1000 samples; ART_SEQ low in 2 samples;
        // CONTAM_ART low in 10 samples; ZERO_SEQ major in 50 samples (used in a weight=0 group below).
        let mut ext_entries = HashMap::new();
        ext_entries.insert(
            "EXT_SEQ".into(),
            BundleEntry { major_samples: 1000, major_runs: 10, low_samples: 0, low_runs: 0, max_share: 0.95, total_pairs: 500_000 },
        );
        ext_entries.insert(
            "ART_SEQ".into(),
            BundleEntry { major_samples: 0, major_runs: 0, low_samples: 2, low_runs: 2, max_share: 0.01, total_pairs: 20 },
        );
        ext_entries.insert(
            "CONTAM_ART".into(),
            BundleEntry { major_samples: 0, major_runs: 0, low_samples: 10, low_runs: 3, max_share: 0.02, total_pairs: 100 },
        );
        let b_ext = Bundle {
            pass1_version: crate::level1::PASS1_VERSION.to_string(),
            runs: vec!["WA1".into()],
            n_samples: 1000,
            thresholds: BundleThresholds::default(),
            metadata: BundleMetadata { region: Some("WA".into()), ..BundleMetadata::default() },
            locus_samples: HashMap::from([("loc1".into(), 1000)]),
            entries: HashMap::from([("loc1".into(), ext_entries)]),
            content_hash: String::new(),
        };

        // Artifact-only group (weight=0): ZERO_SEQ is major here, must stay neutral (not penalized as artifact).
        let mut zero_entries = HashMap::new();
        zero_entries.insert(
            "ZERO_SEQ".into(),
            BundleEntry { major_samples: 10, major_runs: 2, low_samples: 50, low_runs: 2, max_share: 0.5, total_pairs: 5000 },
        );
        let b_zero = Bundle {
            pass1_version: crate::level1::PASS1_VERSION.to_string(),
            runs: vec!["SEA1".into()],
            n_samples: 100,
            thresholds: BundleThresholds::default(),
            metadata: BundleMetadata::default(),
            locus_samples: HashMap::from([("loc1".into(), 100)]),
            entries: HashMap::from([("loc1".into(), zero_entries)]),
            content_hash: String::new(),
        };

        let p_local = dir.join("local.tsv");
        let p_ext = dir.join("ext.tsv");
        let p_zero = dir.join("zero.tsv");
        b_local.write(&p_local).unwrap();
        b_ext.write(&p_ext).unwrap();
        b_zero.write(&p_zero).unwrap();

        let out = dir.join("snap.tsv");
        merge(&MergeOptions {
            groups: vec![
                GroupSpec::parse(&format!("{}:weight=1.0,cap=2.0,name=local", p_local.display())).unwrap(),
                GroupSpec::parse(&format!("{}:weight=0.25,cap=1.0,name=ext", p_ext.display())).unwrap(),
                GroupSpec::parse(&format!("{}:weight=0.0,name=art_only", p_zero.display())).unwrap(),
            ],
            exclude_runs: Vec::new(),
            compile: CompileOptions {
                min_major_samples: 1,
                min_major_runs: 2,
                min_artifact_samples: 3,
                min_artifact_runs: 2,
                min_artifact_fraction: 0.0,
                max_log10: 2.0,
                max_neg_log10: 2.0,
            },
            emit_bundle: false,
            metadata: BundleMetadata::default(),
            out: out.clone(),
        })
        .unwrap();

        let loaded = load(&out).unwrap();
        // LOCAL_SEQ: 99 local majors -> log10(100) = +2.000
        assert!((loaded[&("loc1".into(), b"LOCAL_SEQ".to_vec())] - 2.0).abs() < 1e-3);
        // EXT_SEQ: 1000 external majors, weight=0.25, cap=1.0 (max_eff=9) -> log10(10) = +1.000
        assert!((loaded[&("loc1".into(), b"EXT_SEQ".to_vec())] - 1.0).abs() < 1e-3);
        // ART_SEQ: 2 local + 2 external = 4 low samples across 3 runs -> -(1 + log10(4/3)) = -1.125
        assert!((loaded[&("loc1".into(), b"ART_SEQ".to_vec())] - (-1.125)).abs() < 1e-3);
        // CONTAM_ART: only 1 major run (< min_major_runs=2), 20 low samples across 5 runs -> artifact (-1.824)
        assert!((loaded[&("loc1".into(), b"CONTAM_ART".to_vec())] - (-1.824)).abs() < 1e-3);
        // ZERO_SEQ: major in 2 runs in a weight=0 group -> neutral (omitted, NOT penalized)
        assert!(!loaded.contains_key(&("loc1".into(), b"ZERO_SEQ".to_vec())));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn group_spec_parsing_handles_defaults_aliases_and_errors() {
        let g1 = GroupSpec::parse("bundles/east_africa").unwrap();
        assert_eq!(g1.name, "east_africa");
        assert_eq!(g1.weight, 1.0);
        assert_eq!(g1.cap, None);

        let g2 = GroupSpec::parse("a.tsv,b.tsv:w=0.25,c=1.0,name=west").unwrap();
        assert_eq!(g2.name, "west");
        assert_eq!(g2.paths.len(), 2);
        assert!((g2.weight - 0.25).abs() < 1e-12);
        assert_eq!(g2.cap, Some(1.0));

        assert!(GroupSpec::parse("a.tsv:weight=-1").is_err());
        assert!(GroupSpec::parse("a.tsv:cap=-0.5").is_err());
        assert!(GroupSpec::parse("a.tsv:bogus=1").is_err());
    }

    #[test]
    fn evidence_bundle_builder_and_compile_snapshot_roundtrip() {
        let mut b1 = EvidenceBundleBuilder::new(
            "RUN_A".into(),
            BundleThresholds::default(),
            BundleMetadata { panel: Some("MADHatTeR".into()), ..Default::default() },
        );
        b1.observe_sample(&[mk_loc("loc1", vec![mk_hap(b"AAAAAAAA", 900), mk_hap(b"AAAAAAAT", 10)])]);
        b1.observe_sample(&[mk_loc("loc1", vec![mk_hap(b"AAAAAAAA", 800), mk_hap(b"AAAAAAAT", 8)])]);
        let tsv1 = b1.finish().to_tsv().unwrap();

        let mut b2 = EvidenceBundleBuilder::new(
            "RUN_B".into(),
            BundleThresholds::default(),
            BundleMetadata { panel: Some("MADHatTeR".into()), ..Default::default() },
        );
        b2.observe_sample(&[mk_loc("loc1", vec![mk_hap(b"AAAAAAAA", 700), mk_hap(b"AAAAAAAT", 5)])]);
        let tsv2 = b2.finish().to_tsv().unwrap();

        let parsed1 = Bundle::parse(&tsv1).unwrap();
        let parsed2 = Bundle::parse(&tsv2).unwrap();
        let snap = compile_snapshot_from_bundles(&[parsed1, parsed2], &CompileOptions::default()).unwrap();
        assert!(snap.contains("# runs: RUN_A,RUN_B"));
        assert!(snap.contains("# samples kept: 3"));
        let (odds, _hash) = crate::pass2::parse_db_str_with_hash(&snap).unwrap();
        // AAAAAAAA seen as major in 3 samples -> log10(4) = 0.602
        assert!((odds[&("loc1".into(), b"AAAAAAAA".to_vec())] - 4.0f64.log10()).abs() < 1e-3);
        // AAAAAAAT seen as low-share artifact in 3 samples -> -1.000
        assert!((odds[&("loc1".into(), b"AAAAAAAT".to_vec())] - (-1.0)).abs() < 1e-3);
    }
}
