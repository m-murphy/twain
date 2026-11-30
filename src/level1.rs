//! Level-1 evidence store (docs/design/caller.md, "What level 1 holds").
//!
//! Pass 1's output for one run, as write-once Parquet tables under
//! `<dir>/pass1=<PASS1_VERSION>/run=<run>/`:
//!
//! | file | one row per | columns |
//! |---|---|---|
//! | `run.parquet` | run | run, pass1_version, teaparty_version, samples |
//! | `locus.parquet` | sample × locus | sample, locus, ref_len, pairs_in, pairs_dropped, pairs_joined, haplotypes |
//! | `haplotype.parquet` | sample × locus × haplotype | sample, locus, hap, seq, pairs, pairs_resolved |
//! | `span.parquet` | haplotype × overlap interval | sample, locus, hap, ov_start, ov_end, pairs |
//! | `disagreement.parquet` | haplotype × resolved disagreement | sample, locus, hap, pos, f_base, r_base, chosen, pairs |
//!
//! `hap` is the haplotype's rank at its locus in the sample (0 = most read pairs; ties by
//! sequence). Positions are 0-based in the haplotype. A span is [ov_start, ov_end): the bases
//! both reads covered; an empty span (ov_start = ov_end) is a joined pair, whose forward segment
//! ends at ov_start. Bases outside every span of a haplotype were read once.
//!
//! Rows are sorted, so the same input always gives byte-identical files. Read with DuckDB, e.g.
//! `SELECT * FROM 'level1/pass1=*/run=*/haplotype.parquet'` (hive partitioning).

use crate::call::LocusEvidence;
use anyhow::{Context, Result};
use arrow_array::{ArrayRef, RecordBatch, StringArray, UInt32Array, UInt64Array};
use arrow_schema::{DataType, Field, Schema};
use parquet::arrow::ArrowWriter;
use parquet::basic::{Compression, ZstdLevel};
use parquet::file::properties::WriterProperties;
use std::fs::{self, File};
use std::path::Path;
use std::sync::Arc;

/// Bumped whenever pass 1 changes what it writes; level 1 is regenerated from the demux stores.
/// 2: overlap decided per locus (majority of pairs); short pairs at overlapping loci dropped.
/// 3: non-overlapping loci joined from fixed 100-base segments (caller.md R5).
pub const PASS1_VERSION: &str = "3";

enum Col {
    Str(Vec<String>),
    U32(Vec<u32>),
    OptU32(Vec<Option<u32>>),
    U64(Vec<u64>),
}

impl Col {
    fn data_type(&self) -> DataType {
        match self {
            Col::Str(_) => DataType::Utf8,
            Col::U32(_) | Col::OptU32(_) => DataType::UInt32,
            Col::U64(_) => DataType::UInt64,
        }
    }
    fn array(self) -> ArrayRef {
        match self {
            Col::Str(v) => Arc::new(StringArray::from(v)),
            Col::U32(v) => Arc::new(UInt32Array::from(v)),
            Col::OptU32(v) => Arc::new(UInt32Array::from(v)),
            Col::U64(v) => Arc::new(UInt64Array::from(v)),
        }
    }
}

/// One Parquet file, written a batch at a time (one batch per sample keeps every Arrow string
/// array far below its 2 GB offset limit, and memory flat).
struct Table {
    schema: Arc<Schema>,
    writer: ArrowWriter<File>,
}

impl Table {
    fn create(path: &Path, cols: &[(&str, DataType, bool)]) -> Result<Table> {
        let schema = Arc::new(Schema::new(
            cols.iter().map(|(n, t, null)| Field::new(*n, t.clone(), *null)).collect::<Vec<_>>(),
        ));
        let props = WriterProperties::builder()
            .set_compression(Compression::ZSTD(ZstdLevel::try_new(3)?))
            .set_created_by(format!("teaparty {}", env!("CARGO_PKG_VERSION")))
            .build();
        let file = File::create(path).with_context(|| format!("creating {}", path.display()))?;
        Ok(Table { schema: schema.clone(), writer: ArrowWriter::try_new(file, schema, Some(props))? })
    }
    fn write(&mut self, cols: Vec<Col>) -> Result<()> {
        debug_assert!(cols.iter().zip(self.schema.fields()).all(|(c, f)| &c.data_type() == f.data_type()));
        let arrays: Vec<ArrayRef> = cols.into_iter().map(Col::array).collect();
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

fn base(b: u8) -> String {
    (b as char).to_string()
}

/// Writes one run's level 1. `samples[i]` owns `evidence[i]`. Refuses to overwrite an existing
/// partition: level 1 is write-once. Files appear only when complete (written to a temporary
/// directory, then renamed).
pub fn write(dir: &Path, run: &str, samples: &[String], evidence: &[Vec<LocusEvidence>]) -> Result<()> {
    use DataType::{UInt32 as U32, UInt64 as U64, Utf8 as Str};
    let part = dir.join(format!("pass1={PASS1_VERSION}")).join(format!("run={run}"));
    if part.exists() {
        anyhow::bail!("{} exists; level 1 is write-once (remove it to regenerate)", part.display());
    }
    let tmp = dir.join(format!(".tmp-pass1={PASS1_VERSION}-run={run}"));
    if tmp.exists() {
        fs::remove_dir_all(&tmp)?;
    }
    fs::create_dir_all(&tmp)?;

    let mut run_t = Table::create(
        &tmp.join("run.parquet"),
        &[("run", Str, false), ("pass1_version", Str, false), ("teaparty_version", Str, false), ("samples", U32, false)],
    )?;
    run_t.write(vec![
        Col::Str(vec![run.to_string()]),
        Col::Str(vec![PASS1_VERSION.to_string()]),
        Col::Str(vec![env!("CARGO_PKG_VERSION").to_string()]),
        Col::U32(vec![samples.len() as u32]),
    ])?;
    run_t.close()?;
    let mut locus_t = Table::create(
        &tmp.join("locus.parquet"),
        &[
            ("sample", Str, false),
            ("locus", Str, false),
            ("ref_len", U32, true),
            ("pairs_in", U64, false),
            ("pairs_dropped", U64, false),
            ("pairs_joined", U64, false),
            ("haplotypes", U32, false),
        ],
    )?;
    let mut hap_t = Table::create(
        &tmp.join("haplotype.parquet"),
        &[
            ("sample", Str, false),
            ("locus", Str, false),
            ("hap", U32, false),
            ("seq", Str, false),
            ("pairs", U64, false),
            ("pairs_resolved", U64, false),
        ],
    )?;
    let mut span_t = Table::create(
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
    let mut dis_t = Table::create(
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

    let mut order: Vec<usize> = (0..samples.len()).collect();
    order.sort_by(|&a, &b| samples[a].cmp(&samples[b]));
    for &i in &order {
        let s = &samples[i];
        let (mut ls, mut ll, mut lref, mut lin, mut ldrop, mut ljoin, mut lhap) =
            (vec![], vec![], vec![], vec![], vec![], vec![], vec![]);
        let (mut hs, mut hl, mut hh, mut hseq, mut hp, mut hr) = (vec![], vec![], vec![], vec![], vec![], vec![]);
        let (mut ss, mut sl, mut sh, mut s0, mut s1, mut sp) = (vec![], vec![], vec![], vec![], vec![], vec![]);
        let (mut ds, mut dl, mut dh, mut dpos, mut df, mut dr, mut dc, mut dp) =
            (vec![], vec![], vec![], vec![], vec![], vec![], vec![], vec![]);
        let mut loci: Vec<&LocusEvidence> = evidence[i].iter().collect();
        loci.sort_by(|a, b| a.locus.cmp(&b.locus));
        for l in loci {
            ls.push(s.clone());
            ll.push(l.locus.clone());
            lref.push(l.ref_len.map(|x| x as u32));
            lin.push(l.pairs_in);
            ldrop.push(l.pairs_dropped);
            ljoin.push(l.pairs_joined);
            lhap.push(l.haplotypes.len() as u32);
            // haplotypes are already sorted by (pairs desc, seq)
            for (k, h) in l.haplotypes.iter().enumerate() {
                let k = k as u32;
                hs.push(s.clone());
                hl.push(l.locus.clone());
                hh.push(k);
                hseq.push(String::from_utf8_lossy(&h.seq).into_owned());
                hp.push(h.reads);
                hr.push(h.pairs_with_disagreement);
                let mut spans: Vec<_> = h.spans.iter().collect();
                spans.sort();
                for (&(a, b), &n) in spans {
                    ss.push(s.clone());
                    sl.push(l.locus.clone());
                    sh.push(k);
                    s0.push(a);
                    s1.push(b);
                    sp.push(n);
                }
                let mut dz: Vec<_> = h.disagreements.iter().collect();
                dz.sort();
                for (&(pos, f, r, c), &n) in dz {
                    ds.push(s.clone());
                    dl.push(l.locus.clone());
                    dh.push(k);
                    dpos.push(pos);
                    df.push(base(f));
                    dr.push(base(r));
                    dc.push(base(c));
                    dp.push(n);
                }
            }
        }
        locus_t.write(vec![
            Col::Str(ls),
            Col::Str(ll),
            Col::OptU32(lref),
            Col::U64(lin),
            Col::U64(ldrop),
            Col::U64(ljoin),
            Col::U32(lhap),
        ])?;
        hap_t.write(vec![Col::Str(hs), Col::Str(hl), Col::U32(hh), Col::Str(hseq), Col::U64(hp), Col::U64(hr)])?;
        span_t.write(vec![Col::Str(ss), Col::Str(sl), Col::U32(sh), Col::U32(s0), Col::U32(s1), Col::U64(sp)])?;
        dis_t.write(vec![
            Col::Str(ds),
            Col::Str(dl),
            Col::U32(dh),
            Col::U32(dpos),
            Col::Str(df),
            Col::Str(dr),
            Col::Str(dc),
            Col::U64(dp),
        ])?;
    }
    for t in [locus_t, hap_t, span_t, dis_t] {
        t.close()?;
    }
    fs::create_dir_all(part.parent().unwrap())?;
    fs::rename(&tmp, &part).with_context(|| format!("moving level 1 into {}", part.display()))?;
    Ok(())
}

/// Reads one run's level 1 back into pass-1 evidence: (sample names, evidence per sample), both
/// in sample-name order. Resolved disagreements are not read (pass 2 doesn't use them).
pub fn read(dir: &Path, run: &str) -> Result<(Vec<String>, Vec<Vec<LocusEvidence>>)> {
    use crate::call::Haplotype;
    use arrow_array::Array;
    use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
    use std::collections::{BTreeMap, HashMap};

    let part = dir.join(format!("pass1={PASS1_VERSION}")).join(format!("run={run}"));
    let batches = |name: &str| -> Result<Vec<RecordBatch>> {
        let path = part.join(name);
        let f = File::open(&path).with_context(|| format!("opening {}", path.display()))?;
        Ok(ParquetRecordBatchReaderBuilder::try_new(f)?.with_batch_size(65_536).build()?.collect::<Result<Vec<_>, _>>()?)
    };
    fn col<'a, T: 'static>(b: &'a RecordBatch, name: &str) -> Result<&'a T> {
        b.column_by_name(name).and_then(|c| c.as_any().downcast_ref::<T>()).with_context(|| format!("level 1 column {name}"))
    }
    // sample -> locus -> evidence
    let mut ev: BTreeMap<String, BTreeMap<String, LocusEvidence>> = BTreeMap::new();
    for b in batches("locus.parquet")? {
        let (s, l, rl, pin, pd, pj) = (
            col::<StringArray>(&b, "sample")?,
            col::<StringArray>(&b, "locus")?,
            col::<UInt32Array>(&b, "ref_len")?,
            col::<UInt64Array>(&b, "pairs_in")?,
            col::<UInt64Array>(&b, "pairs_dropped")?,
            col::<UInt64Array>(&b, "pairs_joined")?,
        );
        for i in 0..b.num_rows() {
            ev.entry(s.value(i).to_string()).or_default().insert(
                l.value(i).to_string(),
                LocusEvidence {
                    locus: l.value(i).to_string(),
                    ref_len: (!rl.is_null(i)).then(|| rl.value(i) as usize),
                    overlapping: pj.value(i) < pin.value(i) - pd.value(i),
                    pairs_in: pin.value(i),
                    pairs_dropped: pd.value(i),
                    pairs_joined: pj.value(i),
                    haplotypes: Vec::new(),
                },
            );
        }
    }
    let mut spans: HashMap<(String, String, u32), HashMap<(u32, u32), u64>> = HashMap::new();
    for b in batches("span.parquet")? {
        let (s, l, h, a, e, n) = (
            col::<StringArray>(&b, "sample")?,
            col::<StringArray>(&b, "locus")?,
            col::<UInt32Array>(&b, "hap")?,
            col::<UInt32Array>(&b, "ov_start")?,
            col::<UInt32Array>(&b, "ov_end")?,
            col::<UInt64Array>(&b, "pairs")?,
        );
        for i in 0..b.num_rows() {
            spans
                .entry((s.value(i).to_string(), l.value(i).to_string(), h.value(i)))
                .or_default()
                .insert((a.value(i), e.value(i)), n.value(i));
        }
    }
    for b in batches("haplotype.parquet")? {
        let (s, l, h, q, n, r) = (
            col::<StringArray>(&b, "sample")?,
            col::<StringArray>(&b, "locus")?,
            col::<UInt32Array>(&b, "hap")?,
            col::<StringArray>(&b, "seq")?,
            col::<UInt64Array>(&b, "pairs")?,
            col::<UInt64Array>(&b, "pairs_resolved")?,
        );
        for i in 0..b.num_rows() {
            let key = (s.value(i).to_string(), l.value(i).to_string(), h.value(i));
            let locus = ev
                .get_mut(&key.0)
                .and_then(|m| m.get_mut(&key.1))
                .with_context(|| format!("haplotype of {}/{} has no locus row", key.0, key.1))?;
            debug_assert_eq!(locus.haplotypes.len(), key.2 as usize, "haplotypes are stored in rank order");
            locus.haplotypes.push(Haplotype {
                seq: q.value(i).as_bytes().to_vec(),
                reads: n.value(i),
                pairs_with_disagreement: r.value(i),
                spans: spans.remove(&key).unwrap_or_default(),
                disagreements: HashMap::new(),
            });
        }
    }
    let names: Vec<String> = ev.keys().cloned().collect();
    let evidence = ev.into_values().map(|m| m.into_values().collect()).collect();
    Ok((names, evidence))
}
