//! Level-1 evidence store (docs/design/caller.md, "What level 1 holds").
//!
//! Pass 1's output for one run, as write-once Parquet tables under
//! `<dir>/pass1=<PASS1_VERSION>/run=<run>/`:
//!
//! | file | one row per | columns |
//! |---|---|---|
//! | `run.parquet` | run | run, pass1_version, twain_version, samples |
//! | `sample.parquet` | sample | sample, input_pairs, dropped_no_fwd_primer, dropped_no_rev_primer, dropped_mismatched_primers, dropped_ambiguous_primer, dropped_primer_dimer, demuxed_pairs, trimmed_readthrough, dropped_short, dropped_phix, filtered_pairs, nextseq_used, chemistry_source, platform, instrument_id, flowcell_id, sequencing_run, multiple_runs_in_file, pairs_in, pairs_merged, pairs_joined, pairs_dropped_short, pairs_dropped_overlap, pairs_dropped_n, pairs_dropped_ee, loci_with_reads, haplotypes |
//! | `locus.parquet` | sample × locus | sample, locus, ref_len, pairs_in, pairs_merged, pairs_joined, pairs_dropped_short, pairs_dropped_overlap, pairs_dropped_n, pairs_dropped_ee, haplotypes |
//! | `haplotype.parquet` | sample × locus × haplotype | sample, locus, hap, seq, pairs, pairs_resolved, ov_start, ov_end |
//! | `span.parquet` | haplotype × overlap interval | sample, locus, hap, ov_start, ov_end, pairs |
//! | `disagreement.parquet` | haplotype × resolved disagreement | sample, locus, hap, pos, f_base, r_base, chosen, pairs |
//!
//! `hap` is the haplotype's rank at its locus in the sample (0 = most read pairs; ties by
//! sequence). Positions are 0-based in the haplotype. A span is [ov_start, ov_end): the bases
//! both reads covered; an empty span (ov_start = ov_end) is a joined pair, whose forward segment
//! ends at ov_start. Bases outside every span of a haplotype were read once.
//!
//! The demux block (`input_pairs` … `filtered_pairs`, `demux::DemuxStats`) and the chemistry
//! block (`nextseq_used` … `multiple_runs_in_file`, `chemistry::FastqMetadata`) are null when
//! level 1 was written by `call --derep-dir`, which has no FASTQ statistics.
//!
//! Pass-1 counters account for every read pair: `pairs_in = pairs_merged + pairs_joined +
//! pairs_dropped_short + pairs_dropped_overlap + pairs_dropped_n + pairs_dropped_ee`, per locus
//! and per sample (`call::Pass1Totals`).
//!
//! Rows are sorted, so the same input always gives byte-identical files. Read with DuckDB, e.g.
//! `SELECT * FROM 'level1/pass1=*/run=*/haplotype.parquet'` (hive partitioning).

use crate::call::{Disagreements, Haplotype, LocusEvidence, Pass1Totals, Spans};
use crate::demux::SampleDemux;
use crate::provenance::{self, Level1Provenance, PARQUET_PROVENANCE_KEY};
use anyhow::{bail, Context, Result};
use arrow_array::builder::StringBuilder;
use arrow_array::{Array, ArrayRef, BooleanArray, RecordBatch, StringArray, UInt32Array, UInt64Array};
use arrow_schema::{DataType, Field, Schema};
use parquet::arrow::arrow_reader::{ParquetRecordBatchReader, ParquetRecordBatchReaderBuilder};
use parquet::arrow::{ArrowWriter, ProjectionMask};
use parquet::basic::{Compression, ZstdLevel};
use parquet::file::metadata::KeyValue;
use parquet::file::properties::WriterProperties;
use parquet::file::statistics::Statistics;
use std::collections::HashSet;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

pub use crate::call::PASS1_VERSION;

/// Rows decoded per Arrow `RecordBatch` when streaming Level-1 Parquet tables.
/// Smaller batches bound transient Arrow `StringArray` decode buffers (~8x lower than 65,536).
pub(crate) const READ_BATCH_SIZE: usize = 8_192;

/// Rows per Parquet row group when writing Level-1 tables (8x finer sample min/max pruning
/// than the 1M default, with negligible compression overhead).
const WRITE_ROW_GROUP_SIZE: usize = 128 * 1024;

pub(crate) fn partition_dir(dir: &Path, run: &str) -> Result<PathBuf> {
    let cur = dir.join(format!("pass1={PASS1_VERSION}")).join(format!("run={run}"));
    if !cur.exists() {
        let run_dir = format!("run={run}");
        let mut older: Vec<PathBuf> = fs::read_dir(dir)
            .into_iter()
            .flatten()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_str().is_some_and(|n| n.starts_with("pass1=")))
            .map(|e| e.path().join(&run_dir))
            .filter(|p| p.exists())
            .collect();
        older.sort();
        if let Some(found) = older.first() {
            bail!(
                "{} not found (found older {}; regenerate level-1 for pass1={PASS1_VERSION})",
                cur.display(),
                found.display()
            );
        }
    }
    Ok(cur)
}

/// One Parquet file, written a batch at a time (one batch per sample keeps every Arrow string
/// array far below its 2 GB offset limit, and memory flat).
struct Table {
    schema: Arc<Schema>,
    writer: ArrowWriter<File>,
}

impl Table {
    fn create(path: &Path, cols: &[(&str, DataType, bool)]) -> Result<Table> {
        Self::create_with_metadata(path, cols, None)
    }

    fn create_with_metadata(
        path: &Path,
        cols: &[(&str, DataType, bool)],
        kv_metadata: Option<Vec<KeyValue>>,
    ) -> Result<Table> {
        let schema = Arc::new(Schema::new(
            cols.iter().map(|(n, t, null)| Field::new(*n, t.clone(), *null)).collect::<Vec<_>>(),
        ));
        let mut builder = WriterProperties::builder()
            .set_compression(Compression::ZSTD(ZstdLevel::try_new(3)?))
            .set_max_row_group_size(WRITE_ROW_GROUP_SIZE)
            .set_created_by(format!("twain {}", env!("CARGO_PKG_VERSION")));
        if let Some(kv) = kv_metadata {
            builder = builder.set_key_value_metadata(Some(kv));
        }
        let props = builder.build();
        let file = File::create(path).with_context(|| format!("creating {}", path.display()))?;
        Ok(Table { schema: schema.clone(), writer: ArrowWriter::try_new(file, schema, Some(props))? })
    }

    fn write_arrays(&mut self, arrays: Vec<ArrayRef>) -> Result<()> {
        if arrays.first().map_or(true, |a| a.len() == 0) {
            return Ok(());
        }
        self.writer.write(&RecordBatch::try_new(self.schema.clone(), arrays)?)?;
        Ok(())
    }

    fn close(self) -> Result<()> {
        self.writer.close()?;
        Ok(())
    }
}

struct StreamTables {
    locus_t: Table,
    hap_t: Table,
    span_t: Table,
    dis_t: Table,
}

struct SampleRow {
    sample: String,
    demux: Option<SampleDemux>,
    pass1: Pass1Totals,
}

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Streaming writer for one run's level-1 Parquet partition.
///
/// Call `write_sample` (or `write_sample_with_demux`) in sorted sample-name order, then `finish`
/// to flush and atomically rename the temporary directory into place. If dropped before `finish`
/// succeeds, the temporary directory is cleaned up automatically.
pub struct Level1Writer {
    run: String,
    part: PathBuf,
    tmp: PathBuf,
    n_samples: u32,
    last_sample: Option<String>,
    sample_rows: Vec<SampleRow>,
    tables: Option<StreamTables>,
    provenance: Option<Level1Provenance>,
    finished: bool,
}

impl Drop for Level1Writer {
    fn drop(&mut self) {
        if !self.finished {
            self.tables = None;
            let _ = fs::remove_dir_all(&self.tmp);
        }
    }
}

impl Level1Writer {
    pub fn create(dir: &Path, run: &str) -> Result<Self> {
        use DataType::{UInt32 as U32, UInt64 as U64, Utf8 as Str};
        let part = dir.join(format!("pass1={PASS1_VERSION}")).join(format!("run={run}"));
        if part.exists() {
            anyhow::bail!("{} exists; level 1 is write-once (remove it to regenerate)", part.display());
        }
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = dir.join(format!(".tmp-pass1={PASS1_VERSION}-run={run}-{}-{seq}", std::process::id()));
        if tmp.exists() {
            fs::remove_dir_all(&tmp)?;
        }
        fs::create_dir_all(&tmp)?;

        let locus_t = Table::create(
            &tmp.join("locus.parquet"),
            &[
                ("sample", Str, false),
                ("locus", Str, false),
                ("ref_len", U32, true),
                ("pairs_in", U64, false),
                ("pairs_merged", U64, false),
                ("pairs_joined", U64, false),
                ("pairs_dropped_short", U64, false),
                ("pairs_dropped_overlap", U64, false),
                ("pairs_dropped_n", U64, false),
                ("pairs_dropped_ee", U64, false),
                ("haplotypes", U32, false),
            ],
        )?;
        let hap_t = Table::create(
            &tmp.join("haplotype.parquet"),
            &[
                ("sample", Str, false),
                ("locus", Str, false),
                ("hap", U32, false),
                ("seq", Str, false),
                ("pairs", U64, false),
                ("pairs_resolved", U64, false),
                ("ov_start", U32, true),
                ("ov_end", U32, true),
            ],
        )?;
        let span_t = Table::create(
            &tmp.join("span.parquet"),
            &[
                ("sample", Str, false),
                ("locus", Str, false),
                ("hap", U32, false),
                ("ov_start", U32, false),
                ("ov_end", U32, false),
                ("pairs", U64, false),
            ],
        )?;
        let dis_t = Table::create(
            &tmp.join("disagreement.parquet"),
            &[
                ("sample", Str, false),
                ("locus", Str, false),
                ("hap", U32, false),
                ("pos", U32, false),
                ("f_base", Str, false),
                ("r_base", Str, false),
                ("chosen", Str, false),
                ("pairs", U64, false),
            ],
        )?;

        Ok(Self {
            run: run.to_string(),
            part,
            tmp,
            n_samples: 0,
            last_sample: None,
            sample_rows: Vec::new(),
            tables: Some(StreamTables { locus_t, hap_t, span_t, dis_t }),
            provenance: None,
            finished: false,
        })
    }

    /// Attaches deterministic provenance to be written as `provenance.json` and embedded in
    /// `run.parquet`'s Parquet `key_value_metadata` (`twain.provenance`).
    pub fn with_provenance(mut self, provenance: Level1Provenance) -> Self {
        self.provenance = Some(provenance);
        self
    }

    pub fn set_provenance(&mut self, provenance: Level1Provenance) {
        self.provenance = Some(provenance);
    }

    /// Writes one sample's `LocusEvidence` as a single RecordBatch per table (without demux stats).
    /// Callers must pass samples in strictly ascending sample-name order.
    pub fn write_sample(&mut self, sample: &str, evidence: &[LocusEvidence]) -> Result<()> {
        self.write_sample_with_demux(sample, evidence, None)
    }

    /// Writes one sample's `LocusEvidence` and, when it came from FASTQs, its demux read-loss
    /// funnel and chemistry. Callers must pass samples in strictly ascending sample-name order.
    pub fn write_sample_with_demux(
        &mut self,
        sample: &str,
        evidence: &[LocusEvidence],
        demux: Option<&SampleDemux>,
    ) -> Result<()> {
        if let Some(prev) = &self.last_sample {
            if sample <= prev.as_str() {
                bail!("Level1Writer::write_sample called out of order: {sample} after {prev}");
            }
        }
        self.last_sample = Some(sample.to_string());
        self.n_samples += 1;

        let n_loci = evidence.len();
        let n_haps: usize = evidence.iter().map(|l| l.haplotypes.len()).sum();

        self.sample_rows.push(SampleRow {
            sample: sample.to_string(),
            demux: demux.cloned(),
            pass1: Pass1Totals::from_evidence(evidence),
        });

        let mut ls = StringBuilder::with_capacity(n_loci, n_loci * sample.len());
        let mut ll = StringBuilder::with_capacity(n_loci, n_loci * 24);
        let mut lref: Vec<Option<u32>> = Vec::with_capacity(n_loci);
        // pairs_in, merged, joined, dropped_short, dropped_overlap, dropped_n, dropped_ee
        let mut lcounts: [Vec<u64>; 7] = std::array::from_fn(|_| Vec::with_capacity(n_loci));
        let mut lhap: Vec<u32> = Vec::with_capacity(n_loci);

        let mut hs = StringBuilder::with_capacity(n_haps, n_haps * sample.len());
        let mut hl = StringBuilder::with_capacity(n_haps, n_haps * 24);
        let mut hh: Vec<u32> = Vec::with_capacity(n_haps);
        let mut hseq = StringBuilder::with_capacity(n_haps, n_haps * 200);
        let mut hp: Vec<u64> = Vec::with_capacity(n_haps);
        let mut hr: Vec<u64> = Vec::with_capacity(n_haps);
        let mut hov0: Vec<Option<u32>> = Vec::with_capacity(n_haps);
        let mut hov1: Vec<Option<u32>> = Vec::with_capacity(n_haps);

        let mut ss = StringBuilder::with_capacity(n_haps, n_haps * sample.len());
        let mut sl = StringBuilder::with_capacity(n_haps, n_haps * 24);
        let mut sh: Vec<u32> = Vec::with_capacity(n_haps);
        let mut s0: Vec<u32> = Vec::with_capacity(n_haps);
        let mut s1: Vec<u32> = Vec::with_capacity(n_haps);
        let mut sp: Vec<u64> = Vec::with_capacity(n_haps);

        let mut ds = StringBuilder::new();
        let mut dl = StringBuilder::new();
        let mut dh: Vec<u32> = Vec::new();
        let mut dpos: Vec<u32> = Vec::new();
        let mut df = StringBuilder::new();
        let mut dr = StringBuilder::new();
        let mut dc = StringBuilder::new();
        let mut dp: Vec<u64> = Vec::new();

        let mut loci: Vec<&LocusEvidence> = evidence.iter().collect();
        loci.sort_by(|a, b| a.locus.cmp(&b.locus));

        let mut ch_buf = [0u8; 4];
        for l in loci {
            let loc = l.locus.as_str();
            ls.append_value(sample);
            ll.append_value(loc);
            lref.push(l.ref_len.map(|x| x as u32));
            for (v, n) in lcounts.iter_mut().zip([
                l.pairs_in,
                l.pairs_merged,
                l.pairs_joined,
                l.pairs_dropped_short,
                l.pairs_dropped_overlap,
                l.pairs_dropped_n,
                l.pairs_dropped_ee,
            ]) {
                v.push(n);
            }
            lhap.push(l.haplotypes.len() as u32);
            // haplotypes are already sorted by (pairs desc, seq)
            for (k, h) in l.haplotypes.iter().enumerate() {
                let k = k as u32;
                hs.append_value(sample);
                hl.append_value(loc);
                hh.push(k);
                match std::str::from_utf8(&h.seq) {
                    Ok(s) => hseq.append_value(s),
                    Err(_) => hseq.append_value(&String::from_utf8_lossy(&h.seq)),
                }
                hp.push(h.reads);
                hr.push(h.pairs_with_disagreement);
                let modal = h.spans.modal_opt();
                hov0.push(modal.map(|(a, _)| a));
                hov1.push(modal.map(|(_, b)| b));
                h.spans.for_each_sorted(|(a, b), n| {
                    ss.append_value(sample);
                    sl.append_value(loc);
                    sh.push(k);
                    s0.push(a);
                    s1.push(b);
                    sp.push(n);
                });
                h.disagreements.for_each_sorted(|(pos, f, r, c), n| {
                    ds.append_value(sample);
                    dl.append_value(loc);
                    dh.push(k);
                    dpos.push(pos);
                    df.append_value((f as char).encode_utf8(&mut ch_buf));
                    dr.append_value((r as char).encode_utf8(&mut ch_buf));
                    dc.append_value((c as char).encode_utf8(&mut ch_buf));
                    dp.push(n);
                });
            }
        }

        let tables = self.tables.as_mut().expect("Level1Writer tables open");
        let mut locus_cols: Vec<ArrayRef> =
            vec![Arc::new(ls.finish()), Arc::new(ll.finish()), Arc::new(UInt32Array::from(lref))];
        locus_cols.extend(lcounts.into_iter().map(|v| Arc::new(UInt64Array::from(v)) as ArrayRef));
        locus_cols.push(Arc::new(UInt32Array::from(lhap)));
        tables.locus_t.write_arrays(locus_cols)?;
        tables.hap_t.write_arrays(vec![
            Arc::new(hs.finish()),
            Arc::new(hl.finish()),
            Arc::new(UInt32Array::from(hh)),
            Arc::new(hseq.finish()),
            Arc::new(UInt64Array::from(hp)),
            Arc::new(UInt64Array::from(hr)),
            Arc::new(UInt32Array::from(hov0)),
            Arc::new(UInt32Array::from(hov1)),
        ])?;
        tables.span_t.write_arrays(vec![
            Arc::new(ss.finish()),
            Arc::new(sl.finish()),
            Arc::new(UInt32Array::from(sh)),
            Arc::new(UInt32Array::from(s0)),
            Arc::new(UInt32Array::from(s1)),
            Arc::new(UInt64Array::from(sp)),
        ])?;
        tables.dis_t.write_arrays(vec![
            Arc::new(ds.finish()),
            Arc::new(dl.finish()),
            Arc::new(UInt32Array::from(dh)),
            Arc::new(UInt32Array::from(dpos)),
            Arc::new(df.finish()),
            Arc::new(dr.finish()),
            Arc::new(dc.finish()),
            Arc::new(UInt64Array::from(dp)),
        ])?;
        Ok(())
    }

    pub fn finish(mut self) -> Result<()> {
        use DataType::{Boolean as Bool, UInt32 as U32, UInt64 as U64, Utf8 as Str};
        let prov_json = match &self.provenance {
            Some(p) => Some(provenance::to_pretty_json(p)?),
            None => None,
        };
        let run_kv = prov_json
            .as_ref()
            .map(|j| vec![KeyValue::new(PARQUET_PROVENANCE_KEY.to_string(), Some(j.clone()))]);
        let mut run_t = Table::create_with_metadata(
            &self.tmp.join("run.parquet"),
            &[("run", Str, false), ("pass1_version", Str, false), ("twain_version", Str, false), ("samples", U32, false)],
            run_kv,
        )?;
        run_t.write_arrays(vec![
            Arc::new(StringArray::from(vec![self.run.as_str()])),
            Arc::new(StringArray::from(vec![PASS1_VERSION])),
            Arc::new(StringArray::from(vec![env!("CARGO_PKG_VERSION")])),
            Arc::new(UInt32Array::from(vec![self.n_samples])),
        ])?;
        run_t.close()?;

        if let Some(j) = &prov_json {
            let p = self.tmp.join("provenance.json");
            fs::write(&p, j).with_context(|| format!("writing {}", p.display()))?;
        }

        let mut sample_t = Table::create(
            &self.tmp.join("sample.parquet"),
            &[
                ("sample", Str, false),
                ("input_pairs", U64, true),
                ("dropped_no_fwd_primer", U64, true),
                ("dropped_no_rev_primer", U64, true),
                ("dropped_mismatched_primers", U64, true),
                ("dropped_ambiguous_primer", U64, true),
                ("dropped_primer_dimer", U64, true),
                ("demuxed_pairs", U64, true),
                ("trimmed_readthrough", U64, true),
                ("dropped_short", U64, true),
                ("dropped_phix", U64, true),
                ("filtered_pairs", U64, true),
                ("nextseq_used", Bool, true),
                ("chemistry_source", Str, true),
                ("platform", Str, true),
                ("instrument_id", Str, true),
                ("flowcell_id", Str, true),
                ("sequencing_run", Str, true),
                ("multiple_runs_in_file", Bool, true),
                ("pairs_in", U64, false),
                ("pairs_merged", U64, false),
                ("pairs_joined", U64, false),
                ("pairs_dropped_short", U64, false),
                ("pairs_dropped_overlap", U64, false),
                ("pairs_dropped_n", U64, false),
                ("pairs_dropped_ee", U64, false),
                ("loci_with_reads", U32, false),
                ("haplotypes", U32, false),
            ],
        )?;
        if !self.sample_rows.is_empty() {
            let mut s_name = StringBuilder::with_capacity(self.sample_rows.len(), self.sample_rows.len() * 32);
            for r in &self.sample_rows {
                s_name.append_value(&r.sample);
            }
            let rows = &self.sample_rows;
            let demux_u64 = |f: fn(&crate::demux::DemuxStats) -> u64| -> ArrayRef {
                Arc::new(UInt64Array::from_iter(rows.iter().map(|r| r.demux.as_ref().map(|d| f(&d.stats)))))
            };
            let meta_bool = |f: fn(&crate::chemistry::FastqMetadata) -> bool| -> ArrayRef {
                Arc::new(BooleanArray::from_iter(rows.iter().map(|r| r.demux.as_ref().map(|d| f(&d.meta)))))
            };
            let meta_str = |f: fn(&crate::chemistry::FastqMetadata) -> Option<&str>| -> ArrayRef {
                Arc::new(StringArray::from_iter(rows.iter().map(|r| r.demux.as_ref().and_then(|d| f(&d.meta)))))
            };
            sample_t.write_arrays(vec![
                Arc::new(s_name.finish()),
                demux_u64(|d| d.input_pairs),
                demux_u64(|d| d.dropped_no_fwd_primer),
                demux_u64(|d| d.dropped_no_rev_primer),
                demux_u64(|d| d.dropped_mismatched_primers),
                demux_u64(|d| d.dropped_ambiguous_primer),
                demux_u64(|d| d.dropped_primer_dimer),
                demux_u64(|d| d.demuxed_pairs),
                demux_u64(|d| d.trimmed_readthrough),
                demux_u64(|d| d.dropped_short),
                demux_u64(|d| d.dropped_phix),
                demux_u64(|d| d.filtered_pairs),
                meta_bool(|m| m.nextseq_used),
                meta_str(|m| Some(m.chemistry_source.as_str())),
                meta_str(|m| m.platform.as_deref()),
                meta_str(|m| m.instrument_id.as_deref()),
                meta_str(|m| m.flowcell_id.as_deref()),
                meta_str(|m| m.sequencing_run.as_deref()),
                meta_bool(|m| m.multiple_runs_in_file),
                Arc::new(UInt64Array::from_iter_values(self.sample_rows.iter().map(|r| r.pass1.pairs_in))),
                Arc::new(UInt64Array::from_iter_values(self.sample_rows.iter().map(|r| r.pass1.pairs_merged))),
                Arc::new(UInt64Array::from_iter_values(self.sample_rows.iter().map(|r| r.pass1.pairs_joined))),
                Arc::new(UInt64Array::from_iter_values(self.sample_rows.iter().map(|r| r.pass1.pairs_dropped_short))),
                Arc::new(UInt64Array::from_iter_values(self.sample_rows.iter().map(|r| r.pass1.pairs_dropped_overlap))),
                Arc::new(UInt64Array::from_iter_values(self.sample_rows.iter().map(|r| r.pass1.pairs_dropped_n))),
                Arc::new(UInt64Array::from_iter_values(self.sample_rows.iter().map(|r| r.pass1.pairs_dropped_ee))),
                Arc::new(UInt32Array::from_iter_values(self.sample_rows.iter().map(|r| r.pass1.loci_with_reads))),
                Arc::new(UInt32Array::from_iter_values(self.sample_rows.iter().map(|r| r.pass1.haplotypes))),
            ])?;
        }
        sample_t.close()?;

        if let Some(tables) = self.tables.take() {
            for t in [tables.locus_t, tables.hap_t, tables.span_t, tables.dis_t] {
                t.close()?;
            }
        }
        fs::create_dir_all(self.part.parent().unwrap())?;
        fs::rename(&self.tmp, &self.part).with_context(|| format!("moving level 1 into {}", self.part.display()))?;
        self.finished = true;
        Ok(())
    }
}

/// Writes one run's level 1. `samples[i]` owns `evidence[i]`. Refuses to overwrite an existing
/// partition: level 1 is write-once. Files appear only when complete (written to a temporary
/// directory, then renamed).
pub fn write(dir: &Path, run: &str, samples: &[String], evidence: &[Vec<LocusEvidence>]) -> Result<()> {
    write_with_provenance(dir, run, samples, evidence, None)
}

/// Writes one run's level 1 together with optional deterministic provenance (`provenance.json` +
/// `run.parquet` `twain.provenance` Parquet key-value metadata).
pub fn write_with_provenance(
    dir: &Path,
    run: &str,
    samples: &[String],
    evidence: &[Vec<LocusEvidence>],
    provenance: Option<Level1Provenance>,
) -> Result<()> {
    let mut writer = Level1Writer::create(dir, run)?;
    if let Some(p) = provenance {
        writer.set_provenance(p);
    }
    let mut order: Vec<usize> = (0..samples.len()).collect();
    order.sort_by(|&a, &b| samples[a].cmp(&samples[b]));
    for &i in &order {
        writer.write_sample(&samples[i], &evidence[i])?;
    }
    writer.finish()
}

/// Reads deterministic Level-1 provenance from `<partition>/provenance.json`, falling back to
/// `run.parquet`'s `twain.provenance` Parquet key-value metadata. Returns `Ok(None)` for older
/// partitions written without provenance.
pub fn read_provenance(dir: &Path, run: &str) -> Result<Option<Level1Provenance>> {
    let part = partition_dir(dir, run)?;
    let sidecar = part.join("provenance.json");
    if sidecar.exists() {
        let text = fs::read_to_string(&sidecar).with_context(|| format!("reading {}", sidecar.display()))?;
        let prov: Level1Provenance = serde_json::from_str(&text)
            .with_context(|| format!("parsing {}", sidecar.display()))?;
        return Ok(Some(prov));
    }
    let run_pq = part.join("run.parquet");
    if !run_pq.exists() {
        return Ok(None);
    }
    let f = File::open(&run_pq).with_context(|| format!("opening {}", run_pq.display()))?;
    let builder = ParquetRecordBatchReaderBuilder::try_new(f)?;
    let kv = builder.metadata().file_metadata().key_value_metadata();
    if let Some(entries) = kv {
        if let Some(val) = entries
            .iter()
            .find(|e| e.key == PARQUET_PROVENANCE_KEY)
            .and_then(|e| e.value.as_deref())
        {
            let prov: Level1Provenance = serde_json::from_str(val)
                .with_context(|| format!("parsing {PARQUET_PROVENANCE_KEY} in {}", run_pq.display()))?;
            return Ok(Some(prov));
        }
    }
    Ok(None)
}

fn col<'a, T: 'static>(b: &'a RecordBatch, name: &str) -> Result<&'a T> {
    b.column_by_name(name)
        .and_then(|c| c.as_any().downcast_ref::<T>())
        .with_context(|| format!("level 1 column {name}"))
}

fn open_reader(
    path: &Path,
    columns: &[&str],
    wanted_samples: Option<&HashSet<String>>,
) -> Result<ParquetRecordBatchReader> {
    let f = File::open(path).with_context(|| format!("opening {}", path.display()))?;
    let mut builder = ParquetRecordBatchReaderBuilder::try_new(f)?;
    if let Some(wanted) = wanted_samples {
        if let Ok(sample_idx) = builder.schema().index_of("sample") {
            let kept: Vec<usize> = builder
                .metadata()
                .row_groups()
                .iter()
                .enumerate()
                .filter(|(_, rg)| {
                    if wanted.is_empty() {
                        return false;
                    }
                    let Some(Statistics::ByteArray(stats)) = rg.column(sample_idx).statistics() else {
                        return true;
                    };
                    let (Some(min_b), Some(max_b)) = (stats.min_bytes_opt(), stats.max_bytes_opt()) else {
                        return true;
                    };
                    wanted.iter().any(|w| {
                        let b = w.as_bytes();
                        b >= min_b && b <= max_b
                    })
                })
                .map(|(i, _)| i)
                .collect();
            builder = builder.with_row_groups(kept);
        }
    }
    let indices: Vec<usize> = columns
        .iter()
        .map(|name| builder.schema().index_of(name).with_context(|| format!("level 1 column {name} in {}", path.display())))
        .collect::<Result<_>>()?;
    let mask = ProjectionMask::roots(builder.parquet_schema(), indices);
    Ok(builder.with_projection(mask).with_batch_size(READ_BATCH_SIZE).build()?)
}

/// Streaming cursor over a Parquet table, holding only one `RecordBatch` at a time.
struct BatchCursor {
    reader: ParquetRecordBatchReader,
    batch: Option<RecordBatch>,
    row: usize,
}

impl BatchCursor {
    fn open(path: &Path, columns: &[&str], wanted_samples: Option<&HashSet<String>>) -> Result<Self> {
        let mut c = Self { reader: open_reader(path, columns, wanted_samples)?, batch: None, row: 0 };
        c.ensure_batch()?;
        Ok(c)
    }

    fn ensure_batch(&mut self) -> Result<bool> {
        loop {
            if let Some(b) = &self.batch {
                if self.row < b.num_rows() {
                    return Ok(true);
                }
            }
            match self.reader.next() {
                Some(res) => {
                    let b = res?;
                    self.row = 0;
                    self.batch = Some(b);
                }
                None => {
                    self.batch = None;
                    self.row = 0;
                    return Ok(false);
                }
            }
        }
    }

    fn current(&self) -> Option<(&RecordBatch, usize)> {
        self.batch.as_ref().filter(|b| self.row < b.num_rows()).map(|b| (b, self.row))
    }

    fn advance(&mut self) -> Result<()> {
        self.row += 1;
        self.ensure_batch()?;
        Ok(())
    }
}

/// Streaming 2-cursor reader over a run's `locus.parquet` + `haplotype.parquet` (reading modal
/// `ov_start`/`ov_end` directly from `haplotype.parquet` without touching `span.parquet`),
/// yielding one sample's `Vec<LocusEvidence>` at a time in sorted sample order.
pub struct SampleReader {
    locus: BatchCursor,
    hap: BatchCursor,
    wanted: Option<HashSet<String>>,
}

impl SampleReader {
    pub fn open(dir: &Path, run: &str) -> Result<Self> {
        Self::open_filtered(dir, run, None)
    }

    pub fn open_filtered(dir: &Path, run: &str, wanted: Option<HashSet<String>>) -> Result<Self> {
        let part = partition_dir(dir, run)?;
        let w = wanted.as_ref();
        let locus = BatchCursor::open(
            &part.join("locus.parquet"),
            &[
                "sample",
                "locus",
                "ref_len",
                "pairs_in",
                "pairs_merged",
                "pairs_joined",
                "pairs_dropped_short",
                "pairs_dropped_overlap",
                "pairs_dropped_n",
                "pairs_dropped_ee",
                "haplotypes",
            ],
            w,
        )?;
        let hap = BatchCursor::open(
            &part.join("haplotype.parquet"),
            &["sample", "locus", "hap", "seq", "pairs", "pairs_resolved", "ov_start", "ov_end"],
            w,
        )?;
        Ok(Self { locus, hap, wanted })
    }

    fn skip_cursor_sample(cur: &mut BatchCursor, sample: &str) -> Result<()> {
        while let Some((b, row)) = cur.current() {
            if col::<StringArray>(b, "sample")?.value(row) != sample {
                break;
            }
            cur.advance()?;
        }
        Ok(())
    }

    /// Advances a sorted cursor past any samples lexicographically smaller than `target_sample`.
    /// Required when row-group pruning starts `locus` and `hap` at different samples.
    fn advance_cursor_to(cur: &mut BatchCursor, target_sample: &str) -> Result<()> {
        while let Some((b, row)) = cur.current() {
            if col::<StringArray>(b, "sample")?.value(row) >= target_sample {
                break;
            }
            cur.advance()?;
        }
        Ok(())
    }

    /// Reads the next sample (skipping any not in `wanted`). Returns `None` at EOF.
    pub fn next_sample(&mut self) -> Result<Option<(String, Vec<LocusEvidence>)>> {
        loop {
            let Some((lb, lrow)) = self.locus.current() else {
                return Ok(None);
            };
            let sample = col::<StringArray>(lb, "sample")?.value(lrow).to_string();
            let keep = self.wanted.as_ref().map_or(true, |w| w.contains(&sample));
            if !keep {
                Self::skip_cursor_sample(&mut self.locus, &sample)?;
                continue;
            }
            Self::advance_cursor_to(&mut self.hap, &sample)?;

            let mut loci: Vec<LocusEvidence> = Vec::new();
            while let Some((lb, lrow)) = self.locus.current() {
                if col::<StringArray>(lb, "sample")?.value(lrow) != sample {
                    break;
                }
                let loc = col::<StringArray>(lb, "locus")?.value(lrow).to_string();
                let rl = col::<UInt32Array>(lb, "ref_len")?;
                let ref_len = (!rl.is_null(lrow)).then(|| rl.value(lrow) as usize);
                let mut le = LocusEvidence::new(&loc, ref_len);
                let u64_at = |name: &str| -> Result<u64> { Ok(col::<UInt64Array>(lb, name)?.value(lrow)) };
                le.pairs_in = u64_at("pairs_in")?;
                le.pairs_merged = u64_at("pairs_merged")?;
                le.pairs_joined = u64_at("pairs_joined")?;
                le.pairs_dropped_short = u64_at("pairs_dropped_short")?;
                le.pairs_dropped_overlap = u64_at("pairs_dropped_overlap")?;
                le.pairs_dropped_n = u64_at("pairs_dropped_n")?;
                le.pairs_dropped_ee = u64_at("pairs_dropped_ee")?;
                le.overlapping = le.pairs_merged > 0;
                let n_haps = col::<UInt32Array>(lb, "haplotypes")?.value(lrow) as usize;
                self.locus.advance()?;

                let mut haplotypes = Vec::with_capacity(n_haps);
                while let Some((hb, hrow)) = self.hap.current() {
                    if col::<StringArray>(hb, "sample")?.value(hrow) != sample
                        || col::<StringArray>(hb, "locus")?.value(hrow) != loc
                    {
                        break;
                    }
                    let hap_idx = col::<UInt32Array>(hb, "hap")?.value(hrow);
                    let seq = col::<StringArray>(hb, "seq")?.value(hrow).as_bytes().to_vec();
                    let reads = col::<UInt64Array>(hb, "pairs")?.value(hrow);
                    let pairs_resolved = col::<UInt64Array>(hb, "pairs_resolved")?.value(hrow);
                    let ov0 = col::<UInt32Array>(hb, "ov_start")?;
                    let ov1 = col::<UInt32Array>(hb, "ov_end")?;
                    let spans = if !ov0.is_null(hrow) && !ov1.is_null(hrow) {
                        Spans::One((ov0.value(hrow), ov1.value(hrow)), reads)
                    } else {
                        Spans::Empty
                    };
                    self.hap.advance()?;

                    if haplotypes.len() != hap_idx as usize {
                        bail!(
                            "level-1 haplotype rank mismatch for {sample}/{loc}: expected {}, got {hap_idx}",
                            haplotypes.len()
                        );
                    }

                    haplotypes.push(Haplotype {
                        seq,
                        reads,
                        pairs_with_disagreement: pairs_resolved,
                        spans,
                        disagreements: Disagreements::default(),
                    });
                }

                if haplotypes.len() != n_haps {
                    bail!(
                        "level-1 haplotype count mismatch for {sample}/{loc}: locus table has {n_haps}, haplotype table has {}",
                        haplotypes.len()
                    );
                }

                le.haplotypes = haplotypes;
                loci.push(le);
            }
            return Ok(Some((sample, loci)));
        }
    }

    /// Reads up to `limit` samples into a chunk (used for bounded parallel processing).
    pub fn next_chunk(&mut self, limit: usize) -> Result<Vec<(String, Vec<LocusEvidence>)>> {
        let mut out = Vec::with_capacity(limit);
        for _ in 0..limit {
            match self.next_sample()? {
                Some(item) => out.push(item),
                None => break,
            }
        }
        Ok(out)
    }
}

/// Streams only rank-0 (`hap == 0`) haplotypes with `pairs >= min_parent` from `haplotype.parquet`
/// in sorted `(sample, locus)` order (pruning row groups when `wanted` is given).
pub fn for_each_major_haplotype<F>(
    dir: &Path,
    run: &str,
    min_parent: u64,
    wanted: Option<&HashSet<String>>,
    mut f: F,
) -> Result<()>
where
    F: FnMut(&str, &str, &[u8], u64),
{
    let path = partition_dir(dir, run)?.join("haplotype.parquet");
    let reader = open_reader(&path, &["sample", "locus", "hap", "seq", "pairs"], wanted)?;
    for batch in reader {
        let b = batch?;
        let sample = col::<StringArray>(&b, "sample")?;
        let locus = col::<StringArray>(&b, "locus")?;
        let hap = col::<UInt32Array>(&b, "hap")?;
        let seq = col::<StringArray>(&b, "seq")?;
        let pairs = col::<UInt64Array>(&b, "pairs")?;
        for i in 0..b.num_rows() {
            if hap.value(i) == 0 && pairs.value(i) >= min_parent {
                let s = sample.value(i);
                if wanted.map_or(true, |w| w.contains(s)) {
                    f(s, locus.value(i), seq.value(i).as_bytes(), pairs.value(i));
                }
            }
        }
    }
    Ok(())
}

/// Streams `(sample, locus, seq, pairs)` from `haplotype.parquet` with zero per-row allocations
/// (pruning row groups when `wanted` is given). Used by streaming contamination Pass 2.
pub fn for_each_haplotype_reads<F>(
    dir: &Path,
    run: &str,
    wanted: Option<&HashSet<String>>,
    mut f: F,
) -> Result<()>
where
    F: FnMut(&str, &str, &[u8], u64),
{
    let path = partition_dir(dir, run)?.join("haplotype.parquet");
    let reader = open_reader(&path, &["sample", "locus", "seq", "pairs"], wanted)?;
    for batch in reader {
        let b = batch?;
        let sample = col::<StringArray>(&b, "sample")?;
        let locus = col::<StringArray>(&b, "locus")?;
        let seq = col::<StringArray>(&b, "seq")?;
        let pairs = col::<UInt64Array>(&b, "pairs")?;
        for i in 0..b.num_rows() {
            let s = sample.value(i);
            if wanted.map_or(true, |w| w.contains(s)) {
                f(s, locus.value(i), seq.value(i).as_bytes(), pairs.value(i));
            }
        }
    }
    Ok(())
}

/// Returns the distinct sample names present in `locus.parquet` (pruning row groups when `wanted`
/// is given, for fast `--sample` validation).
pub fn list_samples(dir: &Path, run: &str, wanted: Option<&HashSet<String>>) -> Result<HashSet<String>> {
    let path = partition_dir(dir, run)?.join("locus.parquet");
    let reader = open_reader(&path, &["sample"], wanted)?;
    let mut out = HashSet::new();
    let mut last = String::new();
    for batch in reader {
        let b = batch?;
        let s = col::<StringArray>(&b, "sample")?;
        for i in 0..b.num_rows() {
            let cur = s.value(i);
            if cur != last {
                last.clear();
                last.push_str(cur);
                if wanted.map_or(true, |w| w.contains(cur)) {
                    out.insert(cur.to_string());
                }
            }
        }
    }
    Ok(out)
}

/// Reads one run's level 1 back into pass-1 evidence: (sample names, evidence per sample), both
/// in sample-name order. Resolved disagreements are not read (pass 2 doesn't use them).
pub fn read(dir: &Path, run: &str) -> Result<(Vec<String>, Vec<Vec<LocusEvidence>>)> {
    let mut reader = SampleReader::open(dir, run)?;
    let mut names = Vec::new();
    let mut evidence = Vec::new();
    while let Some((name, loci)) = reader.next_sample()? {
        names.push(name);
        evidence.push(loci);
    }
    Ok((names, evidence))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streaming_roundtrip_and_modal_span_tiebreak() {
        let dir = std::env::temp_dir().join(format!("twain_l1_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);

        let mut sp1 = Spans::default();
        sp1.add((10, 50), 20);
        sp1.add((5, 45), 20); // tie: (5, 45) < (10, 50) must win
        sp1.add((12, 52), 5);

        let mut sp2 = Spans::default();
        sp2.add((8, 40), 10);

        let mut dz1 = Disagreements::default();
        dz1.add((15, b'A', b'G', b'A'), 3);

        let samples = vec!["sB".to_string(), "sA".to_string()];
        let ev = vec![
            vec![LocusEvidence {
                overlapping: true,
                pairs_in: 10,
                pairs_merged: 10,
                haplotypes: vec![Haplotype {
                    seq: b"ACGTACGT".to_vec(),
                    reads: 10,
                    pairs_with_disagreement: 0,
                    spans: sp2,
                    disagreements: Disagreements::default(),
                }],
                ..LocusEvidence::new("loc2", Some(60))
            }],
            vec![
                LocusEvidence {
                    overlapping: true,
                    pairs_in: 50,
                    pairs_merged: 45,
                    pairs_dropped_short: 1,
                    pairs_dropped_overlap: 2,
                    pairs_dropped_n: 1,
                    pairs_dropped_ee: 1,
                    haplotypes: vec![Haplotype {
                        seq: b"TTTTAAAA".to_vec(),
                        reads: 45,
                        pairs_with_disagreement: 3,
                        spans: sp1,
                        disagreements: dz1,
                    }],
                    ..LocusEvidence::new("loc1", Some(60))
                },
                LocusEvidence {
                    pairs_in: 5,
                    pairs_dropped_ee: 5,
                    ..LocusEvidence::new("loc_empty", Some(60))
                },
            ],
        ];

        write(&dir, "R1", &samples, &ev).unwrap();
        // Level 1 stores modal (ov_start, ov_end) inline on haplotype.parquet, so SampleReader
        // must succeed without even opening span.parquet!
        fs::remove_file(dir.join(format!("pass1={PASS1_VERSION}")).join("run=R1").join("span.parquet")).unwrap();
        let (names, loaded) = read(&dir, "R1").unwrap();
        assert_eq!(names, vec!["sA", "sB"]);
        assert_eq!(loaded[0].len(), 2);
        assert_eq!(loaded[0][0].locus, "loc1");
        assert_eq!(loaded[0][0].haplotypes[0].spans.modal(), (5, 45));
        assert_eq!(loaded[0][1].locus, "loc_empty");
        assert!(loaded[0][1].haplotypes.is_empty());
        assert_eq!(loaded[1][0].locus, "loc2");
        assert_eq!(loaded[1][0].haplotypes[0].spans.modal(), (8, 40));

        // Every Pass-1 counter survives the roundtrip, and the identity holds per locus and sample.
        let l1 = &loaded[0][0];
        assert_eq!(
            (l1.pairs_in, l1.pairs_merged, l1.pairs_joined, l1.pairs_dropped_short),
            (50, 45, 0, 1)
        );
        assert_eq!((l1.pairs_dropped_overlap, l1.pairs_dropped_n, l1.pairs_dropped_ee), (2, 1, 1));
        assert!(l1.overlapping);
        assert_eq!((loaded[0][1].pairs_dropped_ee, loaded[0][1].overlapping), (5, false));
        for (orig, back) in [(&ev[1], &loaded[0]), (&ev[0], &loaded[1])] {
            let t = Pass1Totals::from_evidence(back);
            assert_eq!(t, Pass1Totals::from_evidence(orig));
            assert!(t.is_consistent());
            for l in back.iter() {
                assert_eq!(l.pairs_in, l.pairs_kept() + l.pairs_dropped());
            }
        }
        let sample_file = File::open(dir.join(format!("pass1={PASS1_VERSION}")).join("run=R1").join("sample.parquet")).unwrap();
        let batch = ParquetRecordBatchReaderBuilder::try_new(sample_file).unwrap().build().unwrap().next().unwrap().unwrap();
        let u = |name: &str, row: usize| col::<UInt64Array>(&batch, name).unwrap().value(row);
        for row in 0..batch.num_rows() {
            let t = Pass1Totals {
                pairs_in: u("pairs_in", row),
                pairs_merged: u("pairs_merged", row),
                pairs_joined: u("pairs_joined", row),
                pairs_dropped_short: u("pairs_dropped_short", row),
                pairs_dropped_overlap: u("pairs_dropped_overlap", row),
                pairs_dropped_n: u("pairs_dropped_n", row),
                pairs_dropped_ee: u("pairs_dropped_ee", row),
                loci_with_reads: col::<UInt32Array>(&batch, "loci_with_reads").unwrap().value(row),
                haplotypes: col::<UInt32Array>(&batch, "haplotypes").unwrap().value(row),
            };
            assert!(t.is_consistent());
            assert_eq!(t, Pass1Totals::from_evidence(&loaded[row]));
        }

        // Filtered read for only sB
        let wanted = HashSet::from(["sB".to_string()]);
        let mut sr = SampleReader::open_filtered(&dir, "R1", Some(wanted)).unwrap();
        let (n, l) = sr.next_sample().unwrap().unwrap();
        assert_eq!(n, "sB");
        assert_eq!(l.len(), 1);
        assert!(sr.next_sample().unwrap().is_none());

        // Major scanner
        let mut majors = Vec::new();
        for_each_major_haplotype(&dir, "R1", 20, None, |s, loc, seq, n| {
            majors.push((s.to_string(), loc.to_string(), seq.to_vec(), n));
        })
        .unwrap();
        assert_eq!(majors, vec![("sA".to_string(), "loc1".to_string(), b"TTTTAAAA".to_vec(), 45)]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sample_parquet_matches_c6_with_and_without_demux() {
        use arrow_array::BooleanArray;
        let dir = std::env::temp_dir().join(format!("twain_l1_sample_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let demux = SampleDemux {
            stats: crate::demux::DemuxStats {
                input_pairs: 22,
                dropped_no_fwd_primer: 1,
                dropped_no_rev_primer: 2,
                dropped_mismatched_primers: 3,
                dropped_ambiguous_primer: 4,
                dropped_primer_dimer: 2,
                demuxed_pairs: 10,
                trimmed_readthrough: 5,
                dropped_short: 6,
                dropped_phix: 1,
                filtered_pairs: 3,
            },
            meta: crate::chemistry::FastqMetadata {
                instrument_id: Some("VH001".into()),
                platform: Some("NextSeq 1000/2000".into()),
                flowcell_id: None,
                sequencing_run: Some("VH001:1:FC".into()),
                nextseq_used: true,
                chemistry_source: "header".into(),
                multiple_runs_in_file: false,
            },
        };
        let ev = |n: u64| vec![LocusEvidence { pairs_in: n, pairs_dropped_ee: n, ..LocusEvidence::new("L", None) }];
        let mut w = Level1Writer::create(&dir, "R").unwrap();
        w.write_sample_with_demux("a", &ev(3), Some(&demux)).unwrap();
        w.write_sample("b", &ev(4)).unwrap();
        w.finish().unwrap();

        let f = File::open(dir.join(format!("pass1={PASS1_VERSION}")).join("run=R").join("sample.parquet")).unwrap();
        let batch = ParquetRecordBatchReaderBuilder::try_new(f).unwrap().build().unwrap().next().unwrap().unwrap();
        use DataType::{Boolean as B, UInt32 as U32, UInt64 as U64, Utf8 as S};
        let expected: &[(&str, DataType, bool)] = &[
            ("sample", S, false),
            ("input_pairs", U64, true),
            ("dropped_no_fwd_primer", U64, true),
            ("dropped_no_rev_primer", U64, true),
            ("dropped_mismatched_primers", U64, true),
            ("dropped_ambiguous_primer", U64, true),
            ("dropped_primer_dimer", U64, true),
            ("demuxed_pairs", U64, true),
            ("trimmed_readthrough", U64, true),
            ("dropped_short", U64, true),
            ("dropped_phix", U64, true),
            ("filtered_pairs", U64, true),
            ("nextseq_used", B, true),
            ("chemistry_source", S, true),
            ("platform", S, true),
            ("instrument_id", S, true),
            ("flowcell_id", S, true),
            ("sequencing_run", S, true),
            ("multiple_runs_in_file", B, true),
            ("pairs_in", U64, false),
            ("pairs_merged", U64, false),
            ("pairs_joined", U64, false),
            ("pairs_dropped_short", U64, false),
            ("pairs_dropped_overlap", U64, false),
            ("pairs_dropped_n", U64, false),
            ("pairs_dropped_ee", U64, false),
            ("loci_with_reads", U32, false),
            ("haplotypes", U32, false),
        ];
        let schema = batch.schema();
        let got: Vec<(&str, DataType, bool)> =
            schema.fields().iter().map(|f| (f.name().as_str(), f.data_type().clone(), f.is_nullable())).collect();
        assert_eq!(got, expected.to_vec());

        let u = |name: &str| col::<UInt64Array>(&batch, name).unwrap().clone();
        let s = |name: &str| col::<StringArray>(&batch, name).unwrap().clone();
        let b = |name: &str| col::<BooleanArray>(&batch, name).unwrap().clone();
        assert_eq!(u("dropped_mismatched_primers").value(0), 3);
        assert_eq!(u("dropped_primer_dimer").value(0), 2);
        assert_eq!(u("trimmed_readthrough").value(0), 5);
        assert_eq!(u("filtered_pairs").value(0), 3);
        assert!(b("nextseq_used").value(0));
        assert!(!b("multiple_runs_in_file").value(0));
        assert_eq!(s("chemistry_source").value(0), "header");
        assert_eq!(s("platform").value(0), "NextSeq 1000/2000");
        assert!(s("flowcell_id").is_null(0));
        assert_eq!(u("pairs_dropped_ee").value(0), 3);
        // `call --derep-dir` rows: every demux and chemistry column null, Pass-1 block filled.
        for (i, (name, _, nullable)) in expected.iter().enumerate().skip(1) {
            assert_eq!(batch.column(i).is_null(1), *nullable, "{name}");
        }
        assert_eq!(u("pairs_in").value(1), 4);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn row_group_pruning_handles_misaligned_row_groups() {
        let dir = std::env::temp_dir().join(format!("twain_l1_rg_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let part = dir.join(format!("pass1={PASS1_VERSION}")).join("run=RG");
        fs::create_dir_all(&part).unwrap();

        // Create misaligned row groups across the 2 tables read by SampleReader:
        // - locus.parquet: 1 row group (all 6 samples)
        // - haplotype.parquet: max_row_group_size = 2 (3 row groups: [s0..s1], [s2..s3], [s4..s5])
        let write_table = |name: &str, cols: &[(&str, DataType, bool)], max_rg: usize, batches: Vec<Vec<ArrayRef>>| {
            let schema = Arc::new(Schema::new(
                cols.iter().map(|(n, t, null)| Field::new(*n, t.clone(), *null)).collect::<Vec<_>>(),
            ));
            let props = WriterProperties::builder().set_max_row_group_size(max_rg).build();
            let mut w = ArrowWriter::try_new(File::create(part.join(name)).unwrap(), schema.clone(), Some(props)).unwrap();
            for arrays in batches {
                w.write(&RecordBatch::try_new(schema.clone(), arrays).unwrap()).unwrap();
            }
            w.close().unwrap();
        };

        use DataType::{UInt32 as U32, UInt64 as U64, Utf8 as Str};
        let samples = ["s0", "s1", "s2", "s3", "s4", "s5"];
        let loc_batches: Vec<Vec<ArrayRef>> = samples
            .iter()
            .map(|&s| {
                vec![
                    Arc::new(StringArray::from(vec![s])) as ArrayRef,
                    Arc::new(StringArray::from(vec!["L1"])),
                    Arc::new(UInt32Array::from(vec![Some(8u32)])),
                    Arc::new(UInt64Array::from(vec![100u64])),
                    Arc::new(UInt64Array::from(vec![100u64])),
                    Arc::new(UInt64Array::from(vec![0u64])),
                    Arc::new(UInt64Array::from(vec![0u64])),
                    Arc::new(UInt64Array::from(vec![0u64])),
                    Arc::new(UInt64Array::from(vec![0u64])),
                    Arc::new(UInt64Array::from(vec![0u64])),
                    Arc::new(UInt32Array::from(vec![1u32])),
                ]
            })
            .collect();
        write_table(
            "locus.parquet",
            &[
                ("sample", Str, false),
                ("locus", Str, false),
                ("ref_len", U32, true),
                ("pairs_in", U64, false),
                ("pairs_merged", U64, false),
                ("pairs_joined", U64, false),
                ("pairs_dropped_short", U64, false),
                ("pairs_dropped_overlap", U64, false),
                ("pairs_dropped_n", U64, false),
                ("pairs_dropped_ee", U64, false),
                ("haplotypes", U32, false),
            ],
            100,
            loc_batches,
        );

        let hap_batches: Vec<Vec<ArrayRef>> = samples
            .iter()
            .enumerate()
            .map(|(i, &s)| {
                let seq = format!("ACGTACG{}", (b'A' + (i as u8 % 4)) as char);
                vec![
                    Arc::new(StringArray::from(vec![s])) as ArrayRef,
                    Arc::new(StringArray::from(vec!["L1"])),
                    Arc::new(UInt32Array::from(vec![0u32])),
                    Arc::new(StringArray::from(vec![seq.as_str()])),
                    Arc::new(UInt64Array::from(vec![100u64 + i as u64])),
                    Arc::new(UInt64Array::from(vec![0u64])),
                    Arc::new(UInt32Array::from(vec![Some(i as u32)])),
                    Arc::new(UInt32Array::from(vec![Some(i as u32 + 5)])),
                ]
            })
            .collect();
        write_table(
            "haplotype.parquet",
            &[
                ("sample", Str, false),
                ("locus", Str, false),
                ("hap", U32, false),
                ("seq", Str, false),
                ("pairs", U64, false),
                ("pairs_resolved", U64, false),
                ("ov_start", U32, true),
                ("ov_end", U32, true),
            ],
            2,
            hap_batches,
        );

        // Query non-adjacent samples s3 and s5 (spanning distinct pruned row groups!)
        let wanted = HashSet::from(["s3".to_string(), "s5".to_string()]);
        let mut sr = SampleReader::open_filtered(&dir, "RG", Some(wanted.clone())).unwrap();
        let (n3, l3) = sr.next_sample().unwrap().unwrap();
        assert_eq!(n3, "s3");
        assert_eq!(l3[0].haplotypes[0].reads, 103);
        assert_eq!(l3[0].haplotypes[0].spans.modal(), (3, 8));
        let (n5, l5) = sr.next_sample().unwrap().unwrap();
        assert_eq!(n5, "s5");
        assert_eq!(l5[0].haplotypes[0].reads, 105);
        assert_eq!(l5[0].haplotypes[0].spans.modal(), (5, 10));
        assert!(sr.next_sample().unwrap().is_none());

        // Missing sample must return empty cleanly
        let missing = HashSet::from(["s99".to_string()]);
        assert!(list_samples(&dir, "RG", Some(&missing)).unwrap().is_empty());
        let mut sr_empty = SampleReader::open_filtered(&dir, "RG", Some(missing)).unwrap();
        assert!(sr_empty.next_sample().unwrap().is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn older_partition_is_named_in_the_error() {
        let dir = std::env::temp_dir().join(format!("twain_l1_old_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("pass1=4").join("run=R")).unwrap();
        let err = partition_dir(&dir, "R").unwrap_err().to_string();
        assert!(err.contains("found older"), "{err}");
        assert!(err.contains("pass1=4"), "{err}");
        assert!(err.contains(&format!("regenerate level-1 for pass1={PASS1_VERSION}")), "{err}");
        // No partition at all: the caller reports the missing path.
        assert!(partition_dir(&dir, "other").is_ok());
        let _ = fs::remove_dir_all(&dir);
    }
}
