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
pub const PASS1_VERSION: &str = "1";

enum Col {
    Str(Vec<String>),
    U32(Vec<u32>),
    U64(Vec<u64>),
}

impl Col {
    fn array(self) -> (DataType, ArrayRef) {
        match self {
            Col::Str(v) => (DataType::Utf8, Arc::new(StringArray::from(v))),
            Col::U32(v) => (DataType::UInt32, Arc::new(UInt32Array::from(v))),
            Col::U64(v) => (DataType::UInt64, Arc::new(UInt64Array::from(v))),
        }
    }
}

fn write_table(path: &Path, cols: Vec<(&str, Col, bool)>) -> Result<()> {
    let mut fields = Vec::new();
    let mut arrays = Vec::new();
    for (name, col, nullable) in cols {
        let (t, a) = col.array();
        fields.push(Field::new(name, t, nullable));
        arrays.push(a);
    }
    let schema = Arc::new(Schema::new(fields));
    let batch = RecordBatch::try_new(schema.clone(), arrays)?;
    let props = WriterProperties::builder()
        .set_compression(Compression::ZSTD(ZstdLevel::try_new(3)?))
        .set_created_by(format!("teaparty {}", env!("CARGO_PKG_VERSION")))
        .build();
    let file = File::create(path).with_context(|| format!("creating {}", path.display()))?;
    let mut w = ArrowWriter::try_new(file, schema, Some(props))?;
    w.write(&batch)?;
    w.close()?;
    Ok(())
}

fn base(b: u8) -> String {
    (b as char).to_string()
}

/// Writes one run's level 1. `samples[i]` owns `evidence[i]`. Refuses to overwrite an existing
/// partition: level 1 is write-once.
pub fn write(dir: &Path, run: &str, samples: &[String], evidence: &[Vec<LocusEvidence>]) -> Result<()> {
    let part = dir.join(format!("pass1={PASS1_VERSION}")).join(format!("run={run}"));
    if part.exists() {
        anyhow::bail!("{} exists; level 1 is write-once (remove it to regenerate)", part.display());
    }
    let tmp = dir.join(format!(".tmp-pass1={PASS1_VERSION}-run={run}"));
    if tmp.exists() {
        fs::remove_dir_all(&tmp)?;
    }
    fs::create_dir_all(&tmp)?;

    let mut order: Vec<usize> = (0..samples.len()).collect();
    order.sort_by(|&a, &b| samples[a].cmp(&samples[b]));

    // locus
    let (mut ls, mut ll, mut lref, mut lin, mut ldrop, mut ljoin, mut lhap) =
        (vec![], vec![], vec![], vec![], vec![], vec![], vec![]);
    // haplotype
    let (mut hs, mut hl, mut hh, mut hseq, mut hp, mut hr) = (vec![], vec![], vec![], vec![], vec![], vec![]);
    // span
    let (mut ss, mut sl, mut sh, mut s0, mut s1, mut sp) = (vec![], vec![], vec![], vec![], vec![], vec![]);
    // disagreement
    let (mut ds, mut dl, mut dh, mut dpos, mut df, mut dr, mut dc, mut dp) =
        (vec![], vec![], vec![], vec![], vec![], vec![], vec![], vec![]);

    for &i in &order {
        let s = &samples[i];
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
    }

    write_table(
        &tmp.join("run.parquet"),
        vec![
            ("run", Col::Str(vec![run.to_string()]), false),
            ("pass1_version", Col::Str(vec![PASS1_VERSION.to_string()]), false),
            ("teaparty_version", Col::Str(vec![env!("CARGO_PKG_VERSION").to_string()]), false),
            ("samples", Col::U32(vec![samples.len() as u32]), false),
        ],
    )?;
    // ref_len is nullable: written as an Arrow UInt32 with nulls.
    {
        let path = tmp.join("locus.parquet");
        let n = ls.len();
        let schema = Arc::new(Schema::new(vec![
            Field::new("sample", DataType::Utf8, false),
            Field::new("locus", DataType::Utf8, false),
            Field::new("ref_len", DataType::UInt32, true),
            Field::new("pairs_in", DataType::UInt64, false),
            Field::new("pairs_dropped", DataType::UInt64, false),
            Field::new("pairs_joined", DataType::UInt64, false),
            Field::new("haplotypes", DataType::UInt32, false),
        ]));
        let arrays: Vec<ArrayRef> = vec![
            Arc::new(StringArray::from(ls)),
            Arc::new(StringArray::from(ll)),
            Arc::new(UInt32Array::from(lref)),
            Arc::new(UInt64Array::from(lin)),
            Arc::new(UInt64Array::from(ldrop)),
            Arc::new(UInt64Array::from(ljoin)),
            Arc::new(UInt32Array::from(lhap)),
        ];
        debug_assert!(arrays.iter().all(|a| a.len() == n));
        let batch = RecordBatch::try_new(schema.clone(), arrays)?;
        let props = WriterProperties::builder()
            .set_compression(Compression::ZSTD(ZstdLevel::try_new(3)?))
            .set_created_by(format!("teaparty {}", env!("CARGO_PKG_VERSION")))
            .build();
        let mut w = ArrowWriter::try_new(File::create(&path)?, schema, Some(props))?;
        w.write(&batch)?;
        w.close()?;
    }
    write_table(
        &tmp.join("haplotype.parquet"),
        vec![
            ("sample", Col::Str(hs), false),
            ("locus", Col::Str(hl), false),
            ("hap", Col::U32(hh), false),
            ("seq", Col::Str(hseq), false),
            ("pairs", Col::U64(hp), false),
            ("pairs_resolved", Col::U64(hr), false),
        ],
    )?;
    write_table(
        &tmp.join("span.parquet"),
        vec![
            ("sample", Col::Str(ss), false),
            ("locus", Col::Str(sl), false),
            ("hap", Col::U32(sh), false),
            ("ov_start", Col::U32(s0), false),
            ("ov_end", Col::U32(s1), false),
            ("pairs", Col::U64(sp), false),
        ],
    )?;
    write_table(
        &tmp.join("disagreement.parquet"),
        vec![
            ("sample", Col::Str(ds), false),
            ("locus", Col::Str(dl), false),
            ("hap", Col::U32(dh), false),
            ("pos", Col::U32(dpos), false),
            ("f_base", Col::Str(df), false),
            ("r_base", Col::Str(dr), false),
            ("chosen", Col::Str(dc), false),
            ("pairs", Col::U64(dp), false),
        ],
    )?;
    fs::create_dir_all(part.parent().unwrap())?;
    fs::rename(&tmp, &part).with_context(|| format!("moving level 1 into {}", part.display()))?;
    Ok(())
}
