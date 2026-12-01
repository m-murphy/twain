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

use anyhow::{bail, Context, Result};
use arrow_array::{StringArray, UInt64Array};
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use parquet::arrow::ProjectionMask;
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

/// Compact set of distinct run indices where an allele was observed as a major (zero heap
/// allocations for up to 128 runs, exact for arbitrary run counts and non-adjacent repeat runs).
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
struct Entry {
    major_samples: u64,
    major_runs: RunSet,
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

fn flush_locus_group(
    locus: &str,
    haps: &[(String, u64)],
    run_idx: u32,
    o: &BuildOptions,
    locus_samples: &mut HashMap<String, u64>,
    entries: &mut HashMap<String, HashMap<String, Entry>>,
) {
    if haps.is_empty() {
        return;
    }
    let tot: u64 = haps.iter().map(|h| h.1).sum();
    if tot < o.min_locus_pairs {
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
        (share >= o.major_share && *n >= o.major_pairs) || (share >= o.low_share && *n >= o.low_min_pairs)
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
        let is_major = share >= o.major_share && *n >= o.major_pairs;
        let is_low = !is_major && share >= o.low_share && *n >= o.low_min_pairs;
        if !is_major && !is_low {
            continue;
        }
        let e = if let Some(e) = map.get_mut(seq.as_str()) {
            e
        } else {
            map.entry(seq.clone()).or_default()
        };
        if is_major {
            e.major_samples += 1;
            e.major_runs.insert(run_idx);
        } else {
            e.low_samples += 1;
        }
    }
}

/// Streams one run's `haplotype.parquet` per contiguous `(sample, locus)` group (rows are written
/// sorted by `(sample, locus, hap)` by `level1::write`), holding only one locus's haplotypes in
/// memory at a time and returning the number of kept samples seen in the run.
fn stream_run(
    path: &Path,
    run_idx: u32,
    keep: &dyn Fn(&str) -> bool,
    o: &BuildOptions,
    locus_samples: &mut HashMap<String, u64>,
    entries: &mut HashMap<String, HashMap<String, Entry>>,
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
                        flush_locus_group(&cur_locus, &cur_haps, run_idx, o, locus_samples, entries);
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
                    flush_locus_group(&cur_locus, &cur_haps, run_idx, o, locus_samples, entries);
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
        flush_locus_group(&cur_locus, &cur_haps, run_idx, o, locus_samples, entries);
    }
    Ok(n_samples)
}

pub fn build(o: &BuildOptions) -> Result<()> {
    let exclude_lower: Vec<String> = o.exclude_substrings.iter().map(|x| x.to_ascii_lowercase()).collect();
    let keep = |s: &str| {
        if !o.include_prefixes.is_empty() && !o.include_prefixes.iter().any(|p| s.starts_with(p.as_str())) {
            return false;
        }
        if exclude_lower.is_empty() {
            return true;
        }
        let low = s.to_ascii_lowercase();
        !exclude_lower.iter().any(|x| low.contains(x.as_str()))
    };
    let mut entries: HashMap<String, HashMap<String, Entry>> = HashMap::new();
    let mut locus_samples: HashMap<String, u64> = HashMap::new();
    let mut n_samples = 0u64;
    let mut run_ids: HashMap<&str, u32> = HashMap::new();
    for run in &o.runs {
        let next_id = run_ids.len() as u32;
        let run_idx = *run_ids.entry(run.as_str()).or_insert(next_id);
        let path = crate::level1::partition_dir(&o.level1_dir, run)?.join("haplotype.parquet");
        n_samples += stream_run(&path, run_idx, &keep, o, &mut locus_samples, &mut entries)?;
    }
    let mut rows: Vec<(&str, &str, &Entry, f64)> = entries
        .iter()
        .flat_map(|(locus, by_seq)| {
            let cover = *locus_samples.get(locus).unwrap_or(&0) as f64;
            by_seq.iter().filter_map(move |(seq, e)| {
                let odds = if e.major_samples > 0 {
                    ((1 + e.major_samples) as f64).log10().min(o.max_log10)
                } else if e.low_samples >= o.min_artifact_samples
                    && e.low_samples as f64 >= o.min_artifact_fraction * cover
                {
                    -(1.0 + (e.low_samples as f64 / o.min_artifact_samples as f64).log10()).min(o.max_neg_log10)
                } else {
                    return None;
                };
                Some((locus.as_str(), seq.as_str(), e, odds))
            })
        })
        .collect();
    rows.sort_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)));
    let mut s = String::new();
    writeln!(s, "# twain allele database snapshot (twain {})", env!("CARGO_PKG_VERSION"))?;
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
    for &(locus, seq, e, odds) in &rows {
        writeln!(
            s,
            "{locus}\t{seq}\t{}\t{}\t{}\t{}\t{odds:.3}",
            e.major_samples,
            e.major_runs.len(),
            e.low_samples,
            locus_samples.get(locus).unwrap_or(&0)
        )?;
    }
    fs::write(&o.out, s)?;
    let pos = rows.iter().filter(|r| r.3 > 0.0).count();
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::call::{Disagreements, Haplotype, LocusEvidence, Spans};

    #[test]
    fn streaming_db_build_filters_and_counts_runs() {
        let dir = std::env::temp_dir().join(format!("twain_db_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mk_hap = |seq: &[u8], reads: u64| Haplotype {
            seq: seq.to_vec(),
            reads,
            pairs_with_disagreement: 0,
            spans: Spans::One((0, seq.len() as u32), reads),
            disagreements: Disagreements::default(),
        };
        let mk_loc = |haps: Vec<Haplotype>| LocusEvidence {
            locus: "loc1".into(),
            ref_len: Some(8),
            overlapping: true,
            pairs_in: haps.iter().map(|h| h.reads).sum(),
            pairs_dropped: 0,
            pairs_joined: 0,
            haplotypes: haps,
        };
        let ev_r1 = vec![
            vec![mk_loc(vec![mk_hap(b"AAAAAAAA", 900), mk_hap(b"AAAAAAAT", 10), mk_hap(b"AAAAAAAC", 1)])],
            vec![mk_loc(vec![mk_hap(b"AAAAAAAA", 800), mk_hap(b"AAAAAAAT", 8)])],
            vec![mk_loc(vec![mk_hap(b"CCCCCCCC", 500)])], // excluded neg control
        ];
        crate::level1::write(&dir, "R1", &["ZANZ_1".into(), "ZANZ_2".into(), "ZANZ_NEG".into()], &ev_r1).unwrap();
        let ev_r2 = vec![vec![mk_loc(vec![mk_hap(b"AAAAAAAA", 700), mk_hap(b"AAAAAAAT", 5)])]];
        crate::level1::write(&dir, "R2", &["ZANZ_3".into()], &ev_r2).unwrap();

        let out = dir.join("db.tsv");
        build(&BuildOptions {
            level1_dir: dir.clone(),
            runs: vec!["R1".into(), "R2".into()],
            include_prefixes: vec!["ZANZ".into()],
            exclude_substrings: vec!["neg".into()],
            out: out.clone(),
            major_share: 0.2,
            major_pairs: 50,
            low_share: 0.001,
            min_artifact_samples: 3,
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
}
