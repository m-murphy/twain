//! Allele database (docs/design/caller.md, "The allele database"): prior odds per haplotype,
//! built from level-1 evidence of chosen runs and samples.
//!
//! Built from level 1 directly, not from calls, so errors can't reinforce themselves:
//!
//! - Odds rise only with major-allele evidence: samples where the haplotype holds >= 20% of a
//!   locus with >= 50 read pairs. log10 odds = min(max_log10, log10(1 + major samples)).
//! - Odds fall for recurring artifacts: never a major, but present at >= 0.1% (>= 2 pairs) in
//!   at least `min_artifact_samples` samples and at least 5% of the samples that cover the locus.
//!   log10 odds = -min(max_neg_log10, 1 + log10(low samples / min_artifact_samples)).
//! - Everything else is neutral (absent from the snapshot).
//!
//! The snapshot is a TSV: a `#` header with the runs, sample filter and parameters, then
//! locus, seq, major_samples, major_runs, low_samples, locus_samples, log10_odds. Leaving runs
//! out for evaluation is a different --runs list; control samples are left out with --include.

use anyhow::{Context, Result};
use arrow_array::{Array, StringArray, UInt64Array};
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::fs::{self, File};
use std::path::{Path, PathBuf};

pub struct BuildOptions {
    pub level1_dir: PathBuf,
    pub runs: Vec<String>,
    /// Keep samples whose name starts with one of these (empty = all).
    pub include_prefixes: Vec<String>,
    /// Leave out samples whose name contains one of these (case-insensitive), e.g. controls.
    pub exclude_substrings: Vec<String>,
    pub out: PathBuf,
    pub major_share: f64,
    pub major_pairs: u64,
    pub low_share: f64,
    pub min_artifact_samples: u64,
    pub min_artifact_fraction: f64,
    pub max_log10: f64,
    /// Cap on the artifact penalty (|negative log10 odds|).
    pub max_neg_log10: f64,
    /// Read pairs a low-share sighting needs to count toward artifact evidence.
    pub low_min_pairs: u64,
    /// Loci count toward a sample's coverage with at least this many pairs.
    pub min_locus_pairs: u64,
}

#[derive(Default)]
struct Entry {
    major_samples: u64,
    major_runs: HashSet<String>,
    low_samples: u64,
}

fn string_col<'a>(b: &'a arrow_array::RecordBatch, name: &str) -> Result<&'a StringArray> {
    b.column_by_name(name)
        .and_then(|c| c.as_any().downcast_ref::<StringArray>())
        .with_context(|| format!("no string column {name}"))
}

fn u64_col<'a>(b: &'a arrow_array::RecordBatch, name: &str) -> Result<&'a UInt64Array> {
    b.column_by_name(name)
        .and_then(|c| c.as_any().downcast_ref::<UInt64Array>())
        .with_context(|| format!("no u64 column {name}"))
}

/// Reads one run's haplotype table: sample -> locus -> [(seq, pairs)].
fn read_run(path: &Path, keep: &dyn Fn(&str) -> bool) -> Result<HashMap<String, HashMap<String, Vec<(String, u64)>>>> {
    let file = File::open(path).with_context(|| format!("opening {}", path.display()))?;
    let reader = ParquetRecordBatchReaderBuilder::try_new(file)?.with_batch_size(65_536).build()?;
    let mut out: HashMap<String, HashMap<String, Vec<(String, u64)>>> = HashMap::new();
    for batch in reader {
        let b = batch?;
        let (s, l, q, n) = (string_col(&b, "sample")?, string_col(&b, "locus")?, string_col(&b, "seq")?, u64_col(&b, "pairs")?);
        for i in 0..b.num_rows() {
            let sample = s.value(i);
            if !keep(sample) {
                continue;
            }
            out.entry(sample.to_string())
                .or_default()
                .entry(l.value(i).to_string())
                .or_default()
                .push((q.value(i).to_string(), n.value(i)));
        }
    }
    Ok(out)
}

pub fn build(o: &BuildOptions) -> Result<()> {
    let keep = |s: &str| {
        let low = s.to_ascii_lowercase();
        (o.include_prefixes.is_empty() || o.include_prefixes.iter().any(|p| s.starts_with(p.as_str())))
            && !o.exclude_substrings.iter().any(|x| low.contains(&x.to_ascii_lowercase()))
    };
    let mut entries: HashMap<(String, String), Entry> = HashMap::new();
    let mut locus_samples: HashMap<String, u64> = HashMap::new();
    let mut n_samples = 0u64;
    for run in &o.runs {
        let path = o.level1_dir.join(format!("pass1={}", crate::level1::PASS1_VERSION)).join(format!("run={run}")).join("haplotype.parquet");
        let data = read_run(&path, &keep)?;
        n_samples += data.len() as u64;
        for loci in data.values() {
            for (locus, haps) in loci {
                let tot: u64 = haps.iter().map(|h| h.1).sum();
                if tot < o.min_locus_pairs {
                    continue;
                }
                *locus_samples.entry(locus.clone()).or_insert(0) += 1;
                for (seq, n) in haps {
                    let share = *n as f64 / tot as f64;
                    if share >= o.major_share && *n >= o.major_pairs {
                        let e = entries.entry((locus.clone(), seq.clone())).or_default();
                        e.major_samples += 1;
                        e.major_runs.insert(run.clone());
                    } else if share >= o.low_share && *n >= o.low_min_pairs {
                        entries.entry((locus.clone(), seq.clone())).or_default().low_samples += 1;
                    }
                }
            }
        }
    }
    let mut rows: Vec<(&(String, String), &Entry, f64)> = entries
        .iter()
        .filter_map(|(k, e)| {
            let odds = if e.major_samples > 0 {
                ((1 + e.major_samples) as f64).log10().min(o.max_log10)
            } else {
                let cover = *locus_samples.get(&k.0).unwrap_or(&0) as f64;
                if e.low_samples >= o.min_artifact_samples && e.low_samples as f64 >= o.min_artifact_fraction * cover {
                    -(1.0 + (e.low_samples as f64 / o.min_artifact_samples as f64).log10()).min(o.max_neg_log10)
                } else {
                    return None;
                }
            };
            Some((k, e, odds))
        })
        .collect();
    rows.sort_by(|a, b| a.0.cmp(b.0));
    let mut s = String::new();
    writeln!(s, "# teaparty allele database snapshot (teaparty {})", env!("CARGO_PKG_VERSION"))?;
    writeln!(s, "# runs: {}", o.runs.join(","))?;
    writeln!(
        s,
        "# samples kept: {n_samples} (prefixes: {}; excluded: {})",
        if o.include_prefixes.is_empty() { "all".into() } else { o.include_prefixes.join(",") },
        if o.exclude_substrings.is_empty() { "none".into() } else { o.exclude_substrings.join(",") }
    )?;
    writeln!(
        s,
        "# major: share >= {} and pairs >= {}; artifact: never major, share >= {} and pairs >= {} in >= {} samples and >= {} of covering samples; log10 odds in [-{}, {}]",
        o.major_share, o.major_pairs, o.low_share, o.low_min_pairs, o.min_artifact_samples, o.min_artifact_fraction, o.max_neg_log10, o.max_log10
    )?;
    writeln!(s, "locus\tseq\tmajor_samples\tmajor_runs\tlow_samples\tlocus_samples\tlog10_odds")?;
    for ((locus, seq), e, odds) in &rows {
        let mut runs: Vec<&String> = e.major_runs.iter().collect();
        runs.sort();
        writeln!(
            s,
            "{locus}\t{seq}\t{}\t{}\t{}\t{}\t{odds:.3}",
            e.major_samples,
            runs.len(),
            e.low_samples,
            locus_samples.get(locus).unwrap_or(&0)
        )?;
    }
    fs::write(&o.out, s)?;
    let pos = rows.iter().filter(|r| r.2 > 0.0).count();
    eprintln!("{n_samples} samples; {pos} alleles with positive odds, {} artifacts with negative odds", rows.len() - pos);
    Ok(())
}

/// A snapshot loaded for calling: (locus, seq) -> log10 prior odds.
pub fn load(path: &Path) -> Result<HashMap<(String, Vec<u8>), f64>> {
    let text = fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    let mut out = HashMap::new();
    for line in text.lines().filter(|l| !l.starts_with('#')).skip(1) {
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() >= 7 {
            out.insert((f[0].to_string(), f[1].as_bytes().to_vec()), f[6].parse::<f64>()?);
        }
    }
    Ok(out)
}
