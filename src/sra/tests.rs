//! Reader tests at the public seam (`open` / `meta`), on synthetic archives from `testkit`.

use super::testkit::*;
use super::*;

fn meta_of(bytes: Vec<u8>) -> Result<SraMeta, SraError> {
    open(bytes).map(|run| run.meta().clone())
}

#[test]
fn paired_static_run_reports_its_meta() {
    let meta = meta_of(RunSpec::paired(10, 7).build()).unwrap();
    assert_eq!(
        meta,
        SraMeta {
            layout: ArchiveLayout::Database,
            schema: "NCBI:SRA:Illumina:tbl:phred:v2#2".into(),
            spot_count: 10,
            first_row_id: 1,
            read_lengths: Some(vec![7, 7]),
            quality_column: "ORIGINAL_QUALITY".into(),
            spot_descriptor: SpotDescriptorSource::Static,
            read_filter: ReadFilterSource::Static,
            blob_checksum: BlobChecksum::Crc32,
        }
    );
}


fn spec_with(f: impl FnOnce(&mut RunSpec)) -> RunSpec {
    let mut spec = RunSpec::paired(10, 7);
    f(&mut spec);
    spec
}

fn segments(types: &[u8], len: usize) -> Vec<Segment> {
    types.iter().map(|&t| Segment { bases: vec![b'A'; len], quals: vec![30; len], read_type: t }).collect()
}

#[test]
fn bare_table_is_accepted() {
    let meta = meta_of(spec_with(|s| s.database = false).build()).unwrap();
    assert_eq!((meta.layout, meta.spot_count), (ArchiveLayout::Table, 10));
}

#[test]
fn per_row_spot_descriptor_and_quality_column() {
    let meta = meta_of(
        spec_with(|s| {
            s.per_row_lengths = true;
            s.quality_column = Some("QUALITY".into());
            s.checksum = column::Checksum::None;
            s.static_read_filter = false;
        })
        .build(),
    )
    .unwrap();
    assert_eq!(meta.spot_descriptor, SpotDescriptorSource::PerRow);
    assert_eq!(meta.read_lengths, None);
    assert_eq!(meta.quality_column, "QUALITY");
    assert_eq!(meta.read_filter, ReadFilterSource::None);
    assert_eq!(meta.blob_checksum, BlobChecksum::None);
}

#[test]
fn codec_comes_from_schema_expr() {
    use column::Codec;
    let run = open(spec_with(|s| s.per_row_lengths = true).build()).unwrap();
    let codecs: Vec<(&str, Codec)> = run.table.columns().map(|c| (c.name.as_str(), c.codec)).collect();
    assert_eq!(
        codecs,
        [
            ("READ", Codec::Raw),
            ("ALTREAD", Codec::Zip),
            ("ORIGINAL_QUALITY", Codec::Zip),
            ("READ_LEN", Codec::Raw),
            ("READ_START", Codec::Raw)
        ]
    );
    let mut ar = RunSpec::paired(4, 4).archive();
    let expr = "<INSDC:quality:phred>delta_average_zip_encoding#1";
    replace_column_md(&mut ar, "ORIGINAL_QUALITY", "INSDC:quality:phred", Some(expr));
    assert_eq!(open(ar.build()).unwrap().table.quality.codec, Codec::DeltaAverageZip);
    let mut ar = RunSpec::paired(4, 4).archive();
    replace_column_md(&mut ar, "ORIGINAL_QUALITY", "INSDC:quality:phred", Some("<ascii>zip_encoding#1<0,1>"));
    assert_eq!(open(ar.build()).unwrap().table.quality.codec, Codec::Zip);
}

#[test]
fn original_quality_wins_over_quality() {
    let mut ar = RunSpec::paired(10, 7).archive();
    ar.dir("tbl/SEQUENCE/col/QUALITY");
    assert_eq!(meta_of(ar.build()).unwrap().quality_column, "ORIGINAL_QUALITY");
}

#[test]
fn technical_segments_are_not_read_lengths() {
    let spec = spec_with(|s| {
        s.spots = (0..6).map(|_| segments(&[TECHNICAL, BIOLOGICAL, TECHNICAL, BIOLOGICAL], 5)).collect();
        s.spots.iter_mut().for_each(|sp| sp[3].bases.push(b'C'));
        s.spots.iter_mut().for_each(|sp| sp[3].quals.push(30));
    });
    let meta = meta_of(spec.build()).unwrap();
    assert_eq!(meta.read_lengths, Some(vec![5, 6]));
}

#[test]
fn json_shape() {
    let meta = meta_of(RunSpec::paired(3, 4).build()).unwrap();
    let json: serde_json::Value = serde_json::to_value(&meta).unwrap();
    assert_eq!(
        json,
        serde_json::json!({
            "layout": "database",
            "schema": "NCBI:SRA:Illumina:tbl:phred:v2#2",
            "spot_count": 3,
            "first_row_id": 1,
            "read_lengths": [4, 4],
            "quality_column": "ORIGINAL_QUALITY",
            "spot_descriptor": "static",
            "read_filter": "static",
            "blob_checksum": "crc32"
        })
    );
}

#[test]
fn byte_swapped_archive_reads_the_same() {
    let plain = meta_of(RunSpec::paired(9, 5).build()).unwrap();
    let swapped = meta_of(RunSpec { swap: true, ..RunSpec::paired(9, 5) }.build()).unwrap();
    assert_eq!(plain, swapped);
}

// ---- typed errors ----------------------------------------------------------------------------

fn err_of(bytes: Vec<u8>) -> SraError {
    open(bytes).expect_err("should not open")
}

#[test]
fn not_sra() {
    for bytes in [Vec::new(), b"NCBI.sr".to_vec(), vec![0u8; 4096], b"\x1f\x8b\x08\x00 gzip, not sra".repeat(4)] {
        assert_eq!(err_of(bytes).code(), "not-sra");
    }
    let mut bad_version = RunSpec::paired(2, 4).build();
    bad_version[12] = 2;
    assert!(matches!(err_of(bad_version), SraError::NotSra { detail } if detail.contains("version 2")));
    let mut bad_order = RunSpec::paired(2, 4).build();
    bad_order[8] = 0x77;
    assert_eq!(err_of(bad_order).code(), "not-sra");
}

#[test]
fn aligned_by_table_or_cmp_read() {
    for table in ["PRIMARY_ALIGNMENT", "REFERENCE"] {
        let e = err_of(spec_with(|s| s.extra_tables = vec![table.into()]).build());
        assert!(matches!(&e, SraError::AlignedSraNotSupported { detail } if detail.contains(table)), "{e:?}");
    }
    let e = err_of(
        spec_with(|s| {
            s.omit_columns = vec!["READ".into()];
            s.extra_columns = vec!["CMP_READ".into()];
        })
        .build(),
    );
    assert!(matches!(&e, SraError::AlignedSraNotSupported { detail } if detail.contains("CMP_READ")), "{e:?}");
}

#[test]
fn unaligned_with_align_schema_name_is_accepted() {
    // SRR11867614's table schema is `NCBI:align:tbl:seq#1.1`, yet it is unaligned.
    let meta = meta_of(spec_with(|s| s.schema = "NCBI:align:tbl:seq#1.1".into()).build()).unwrap();
    assert_eq!(meta.schema, "NCBI:align:tbl:seq#1.1");
}

#[test]
fn no_quality_scores() {
    assert_eq!(err_of(spec_with(|s| s.quality_column = None).build()), SraError::NoQualityScores);
}

/// SRA Lite qualities are `syn_quality<30, 3>`: 30 for reads that pass the filter, 3 for those that
/// don't. A stored quality column whose load-time histogram holds only those values, or only one
/// value, is a placeholder.
#[test]
fn constant_placeholder_quality_is_no_quality_scores() {
    for stats in [vec![(30, 5000)], vec![(30, 4000), (3, 302)], vec![(40, 9)]] {
        let bytes = spec_with(|s| s.quality_stats = Some(stats.clone())).build();
        assert_eq!(err_of(bytes), SraError::NoQualityScores, "{stats:?}");
    }
    // Real histograms (binned NovaSeq qualities included) are fine, and so is a missing one.
    for stats in [Some(vec![(2, 10), (12, 20), (23, 30), (37, 400)]), Some(vec![(3, 1), (30, 9), (31, 1)]), None] {
        assert!(meta_of(spec_with(|s| s.quality_stats = stats.clone()).build()).is_ok(), "{stats:?}");
    }
}

#[test]
fn single_end() {
    let one = spec_with(|s| s.spots = (0..5).map(|_| segments(&[BIOLOGICAL], 8)).collect());
    assert_eq!(err_of(one.build()), SraError::SingleEndOnly);
    let with_index = spec_with(|s| s.spots = (0..5).map(|_| segments(&[TECHNICAL, BIOLOGICAL], 8)).collect());
    assert_eq!(err_of(with_index.build()), SraError::SingleEndOnly);
}

#[test]
fn three_biological_segments() {
    let spec = spec_with(|s| s.spots = (0..5).map(|_| segments(&[BIOLOGICAL; 3], 8)).collect());
    assert!(matches!(err_of(spec.build()), SraError::UnsupportedLayout { detail } if detail.contains("3 biological")));
}

#[test]
fn zero_length_static_mate() {
    let spec = spec_with(|s| {
        s.spots = (0..5).map(|_| segments(&[BIOLOGICAL, BIOLOGICAL], 8)).collect();
        s.spots.iter_mut().for_each(|sp| {
            sp[1].bases.clear();
            sp[1].quals.clear();
        });
    });
    assert!(matches!(err_of(spec.build()), SraError::UnsupportedLayout { detail } if detail.contains("length 0")));
}

#[test]
fn non_2na_read_and_log_odds_quality() {
    let mut ar = RunSpec::paired(4, 4).archive();
    replace_column_md(&mut ar, "READ", "INSDC:color:2cs:packed", None);
    assert_eq!(err_of(ar.build()).code(), "unsupported-layout");
    let mut ar = RunSpec::paired(4, 4).archive();
    replace_column_md(&mut ar, "ORIGINAL_QUALITY", "INSDC:quality:log_odds", Some("zip_encoding#1"));
    assert_eq!(err_of(ar.build()).code(), "unsupported-layout");
}

#[test]
fn unknown_codec_names_the_column() {
    let mut ar = RunSpec::paired(4, 4).archive();
    replace_column_md(&mut ar, "ORIGINAL_QUALITY", "INSDC:quality:phred", Some("<INSDC:quality:phred>zstd_encoding#1"));
    assert_eq!(
        err_of(ar.build()),
        SraError::UnsupportedCodec {
            column: "ORIGINAL_QUALITY".into(),
            codec: "<INSDC:quality:phred>zstd_encoding#1".into()
        }
    );
}

/// Rewrites a column's `md/cur` (and drops its now-stale `md5` file).
fn replace_column_md(ar: &mut Archive, col: &str, ty: &str, expr: Option<&str>) {
    let mut schema = MetaNode::new("schema").attr("type", ty);
    if let Some(e) = expr {
        schema = schema.attr("expr", e);
    }
    let dir = format!("tbl/SEQUENCE/col/{col}");
    ar.file(&format!("{dir}/md/cur"), MetaNode::new("/").child(schema).to_file(false));
    ar.files.remove(&format!("{dir}/md5"));
}

#[test]
fn error_messages_name_the_alternative() {
    let all = [
        SraError::NotSra { detail: "x".into() },
        SraError::AlignedSraNotSupported { detail: "x".into() },
        SraError::NoQualityScores,
        SraError::SingleEndOnly,
        SraError::UnsupportedLayout { detail: "x".into() },
        SraError::UnsupportedCodec { column: "c".into(), codec: "z".into() },
        SraError::Corrupt { column: "c".into(), detail: "x".into() },
    ];
    let codes: Vec<&str> = all.iter().map(SraError::code).collect();
    assert_eq!(
        codes,
        ["not-sra", "aligned", "no-quality", "single-end", "unsupported-layout", "unsupported-codec", "corrupt"]
    );
    for e in &all[1..] {
        let msg = e.to_string();
        assert!(msg.contains("fasterq-dump") || msg.contains("ENA FASTQ"), "{msg}");
    }
}

// ---- integrity -------------------------------------------------------------------------------

/// Position of `path`'s contents in a built archive.
fn file_pos(bytes: &[u8], path: &str) -> (usize, usize) {
    let kar = kar::Kar::read(bytes).unwrap();
    let (pos, size) = kar.file(path, bytes.len() as u64).unwrap().unwrap();
    (pos as usize, size as usize)
}

fn read_all_blobs<R: ReadAt>(run: &SraRun<R>) -> Result<usize, SraError> {
    let mut buf = Vec::new();
    let mut verified = 0;
    for col in run.table.columns() {
        for i in 0..col.blobs.len() {
            verified += col.read_blob(&run.reader, i, &mut buf)? as usize;
        }
    }
    Ok(verified)
}

#[test]
fn blob_checksums_verify_and_catch_corruption() {
    for checksum in [column::Checksum::Crc32, column::Checksum::Md5] {
        let mut bytes = spec_with(|s| s.checksum = checksum).build();
        let run = open(bytes.clone()).unwrap();
        // 10 spots / 4 per blob = 3 blobs in each of READ, ALTREAD, ORIGINAL_QUALITY.
        assert_eq!(read_all_blobs(&run).unwrap(), 9);

        let (pos, _) = file_pos(&bytes, "tbl/SEQUENCE/col/ORIGINAL_QUALITY/data");
        bytes[pos + 5] ^= 0x10;
        let run = open(bytes).expect("index and metadata are intact");
        let e = read_all_blobs(&run).unwrap_err();
        assert!(
            matches!(&e, SraError::Corrupt { column, detail }
                if column == "ORIGINAL_QUALITY" && detail.contains("mismatch")),
            "{e:?}"
        );
    }
}

#[test]
fn unchecksummed_blobs_read_unverified() {
    let run = open(spec_with(|s| s.checksum = column::Checksum::None).build()).unwrap();
    assert_eq!(read_all_blobs(&run).unwrap(), 0);
}

#[test]
fn corrupt_index_or_metadata_fails_its_md5() {
    for path in ["tbl/SEQUENCE/col/READ/idx2", "tbl/SEQUENCE/col/READ/idx", "tbl/SEQUENCE/md/cur"] {
        let mut bytes = RunSpec::paired(10, 7).build();
        let (pos, size) = file_pos(&bytes, path);
        bytes[pos + size - 1] ^= 0x01;
        let e = err_of(bytes);
        assert!(matches!(&e, SraError::Corrupt { detail, .. } if detail.contains("MD5")), "{path}: {e:?}");
    }
}

#[test]
fn truncated_archive_never_panics_and_is_typed() {
    let bytes = RunSpec::paired(10, 7).build();
    for cut in 0..bytes.len() {
        let e = err_of(bytes[..cut].to_vec());
        let ok = if cut < 24 { e.code() == "not-sra" } else { e.code() == "corrupt" };
        assert!(ok, "cut at {cut}: {e:?}");
    }
    let (pos, _) = file_pos(&bytes, "tbl/SEQUENCE/col/READ/data");
    assert!(matches!(err_of(bytes[..pos + 3].to_vec()), SraError::Corrupt { detail, .. } if detail.contains("truncated")));
}

#[test]
fn every_single_byte_flip_in_the_toc_and_indexes_is_handled() {
    // Corruption anywhere in TOC or metadata must be an error or a clean open, never a panic.
    let bytes = RunSpec::paired(6, 5).build();
    let toc_end = u64::from_le_bytes(bytes[16..24].try_into().unwrap()) as usize;
    for i in 0..toc_end {
        let mut b = bytes.clone();
        b[i] ^= 0xFF;
        let _ = open(b);
    }
}

// ---- column index ----------------------------------------------------------------------------

/// A single column with `n` equal-sized blobs of `rows` rows each.
fn equal_blobs_column(n: usize, rows: u64) -> ColumnSpec {
    let mut spec = ColumnSpec::new("U8", Encoding::Raw);
    spec.first_row = 101;
    spec.blobs = (0..n).map(|i| (rows, rows_blob(&vec![vec![i as u8; 3]; rows as usize], Encoding::Raw))).collect();
    spec
}

fn open_column(spec: &ColumnSpec) -> Result<(Vec<u8>, column::Column), SraError> {
    let mut ar = Archive::default();
    for (file, bytes) in spec.files(false) {
        ar.file(&format!("col/X/{file}"), bytes);
    }
    let bytes = ar.build();
    let kar = kar::Kar::read(&bytes[..])?;
    let col = column::Column::open(&kar, &bytes[..], "", "X")?;
    Ok((bytes, col))
}

#[test]
fn all_idx2_block_types_locate_every_blob() {
    use BlockType::*;
    for id in [Random, Uniform, Magnitude, Predictable] {
        for pg in [Random, Uniform, Magnitude, Predictable] {
            let mut spec = equal_blobs_column(7, 5);
            spec.blocks = vec![(id, pg, 4), (id, pg, 3)];
            let (bytes, col) = open_column(&spec).unwrap_or_else(|e| panic!("{id:?}/{pg:?}: {e:?}"));
            assert_eq!(col.row_range(), (101, 136), "{id:?}/{pg:?}");
            let mut buf = Vec::new();
            for (i, (_, payload)) in spec.blobs.iter().enumerate() {
                let row = 101 + 5 * i as i64 + 2;
                assert_eq!(col.blob_for_row(row), Some(i));
                col.read_blob(&bytes[..], i, &mut buf).unwrap();
                assert_eq!(&buf, payload, "{id:?}/{pg:?} blob {i}");
            }
            assert_eq!(col.blob_for_row(100), None);
            assert_eq!(col.blob_for_row(136), None);
        }
    }
}

#[test]
fn idx0_blobs_are_indexed() {
    let mut spec = equal_blobs_column(3, 2);
    spec.in_idx0 = true;
    let (bytes, col) = open_column(&spec).unwrap();
    assert_eq!(col.row_range(), (101, 107));
    let mut buf = Vec::new();
    col.read_blob(&bytes[..], 2, &mut buf).unwrap();
    assert_eq!(buf, spec.blobs[2].1);
}

#[test]
fn blob_index_gap_is_corrupt() {
    let mut spec = equal_blobs_column(3, 2);
    spec.blocks = vec![(BlockType::Random, BlockType::Random, 3)];
    let mut ar = Archive::default();
    for (file, mut bytes) in spec.files(false) {
        if file == "idx2" {
            // Second blob's start_id (random id section starts at 0): 103 -> 104.
            bytes[8] = 104;
        }
        if file != "md5" {
            ar.file(&format!("col/X/{file}"), bytes);
        }
    }
    let bytes = ar.build();
    let kar = kar::Kar::read(&bytes[..]).unwrap();
    let e = column::Column::open(&kar, &bytes[..], "", "X").unwrap_err();
    assert!(matches!(&e, SraError::Corrupt { detail, .. } if detail.contains("gap")), "{e:?}");
}

// ---- bytes read ------------------------------------------------------------------------------

/// Counts the bytes a reader hands out.
struct Counting<R> {
    inner: R,
    read: std::cell::Cell<u64>,
}

impl<R: ReadAt> ReadAt for Counting<R> {
    fn len(&self) -> u64 {
        self.inner.len()
    }
    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> Result<(), SraError> {
        self.read.set(self.read.get() + buf.len() as u64);
        self.inner.read_exact_at(offset, buf)
    }
}

#[test]
fn open_reads_only_toc_metadata_and_indexes() {
    let bytes = RunSpec { rows_per_blob: 500, ..RunSpec::paired(5000, 150) }.build();
    let total = bytes.len() as u64;
    let run = open(Counting { inner: bytes, read: Default::default() }).unwrap();
    let read = run.reader.read.get();
    assert!(read * 50 < total, "read {read} of {total} bytes");
}

// ---- real fixtures (gated) -------------------------------------------------------------------

#[cfg(feature = "native")]
fn fixture(acc: &str) -> Option<std::path::PathBuf> {
    let Ok(dir) = std::env::var("TWAIN_SRA_FIXTURE_DIR") else {
        eprintln!("TWAIN_SRA_FIXTURE_DIR not set; skipping {acc}");
        return None;
    };
    Some(std::path::Path::new(&dir).join(format!("{acc}.sra")))
}

#[cfg(feature = "native")]
#[test]
#[ignore = "needs TWAIN_SRA_FIXTURE_DIR"]
fn fixture_2025_meta() {
    let Some(path) = fixture("SRR33216516") else { return };
    let file = SraFile::open(&path).unwrap();
    let total = file.len();
    let run = open(Counting { inner: file, read: Default::default() }).unwrap();
    assert_eq!(
        *run.meta(),
        SraMeta {
            layout: ArchiveLayout::Database,
            schema: "NCBI:SRA:Illumina:tbl:phred:v2#2".into(),
            spot_count: 178_206,
            first_row_id: 1,
            read_lengths: Some(vec![151, 151]),
            quality_column: "ORIGINAL_QUALITY".into(),
            spot_descriptor: SpotDescriptorSource::Static,
            read_filter: ReadFilterSource::Static,
            blob_checksum: BlobChecksum::None,
        }
    );
    let read = run.reader.read.get();
    assert!(read * 100 < total, "read {read} of {total} bytes");
    eprintln!("SRR33216516: open read {read} of {total} bytes");
}

#[cfg(feature = "native")]
#[test]
#[ignore = "needs TWAIN_SRA_FIXTURE_DIR"]
fn fixture_2020_meta_and_crc() {
    let Some(path) = fixture("SRR11867614") else { return };
    let file = SraFile::open(&path).unwrap();
    let total = file.len();
    let run = open(Counting { inner: file, read: Default::default() }).unwrap();
    assert_eq!(
        *run.meta(),
        SraMeta {
            layout: ArchiveLayout::Database,
            schema: "NCBI:align:tbl:seq#1.1".into(),
            spot_count: 167_608,
            first_row_id: 1,
            read_lengths: None,
            quality_column: "QUALITY".into(),
            spot_descriptor: SpotDescriptorSource::PerRow,
            read_filter: ReadFilterSource::Static,
            blob_checksum: BlobChecksum::Crc32,
        }
    );
    let read = run.reader.read.get();
    assert!(read * 100 < total, "read {read} of {total} bytes");
    eprintln!("SRR11867614: open read {read} of {total} bytes");
    // Every blob of the needed columns verifies (notes: all 2,975 CRC'd blobs of the run do).
    let verified = read_all_blobs(&run).unwrap();
    assert_eq!(verified, 496 + 495 + 496 + 496 + 496);
}

#[cfg(feature = "native")]
#[test]
#[ignore = "needs TWAIN_SRA_FIXTURE_DIR"]
fn fixture_blob_counts_and_crc_vector() {
    let Some(path) = fixture("SRR11867614") else { return };
    let run = open(SraFile::open(&path).unwrap()).unwrap();
    let SpotField::PerRow(read_len) = &run.table.read_len else { panic!("READ_LEN should be per-row") };
    // notes/ncbi-vdb-format.md §5.1: READ_LEN blob 0 = rows 1..332, 537 bytes, CRC 0x267119F4.
    assert_eq!((read_len.blobs[0].start_id, read_len.blobs[0].rows, read_len.blobs[0].size), (1, 332, 537));
    let mut buf = Vec::new();
    assert!(read_len.read_blob(&run.reader, 0, &mut buf).unwrap());
    assert_eq!(buf.len(), 533);
    assert_eq!(crc32::crc32(&buf), 0x2671_19F4);
    assert_eq!(&buf[..4], &[0x80, 0x15, 0x02, 0x00]);
    assert_eq!(run.table.altread.as_ref().unwrap().blobs.len(), 495);
}

// ---- committed tiny archives -----------------------------------------------------------------

/// Tiny synthetic archives committed under `tests/data/sra/` for tests outside this crate's unit
/// tests (the `sra-info` CLI test, WASM contract tests). Regenerate with
/// `TWAIN_REGEN_SRA_FIXTURES=1 cargo test --lib committed_synthetic_archives`.
fn committed_archives() -> [(&'static str, Vec<u8>); 2] {
    let single = RunSpec { spots: (0..3).map(|_| segments(&[BIOLOGICAL], 8)).collect(), ..RunSpec::default() };
    [("paired.sra", RunSpec::paired(3, 8).build()), ("single_end.sra", single.build())]
}

#[cfg(feature = "native")]
#[test]
fn committed_synthetic_archives() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/data/sra");
    for (name, bytes) in committed_archives() {
        let path = dir.join(name);
        if std::env::var_os("TWAIN_REGEN_SRA_FIXTURES").is_some() {
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(&path, &bytes).unwrap();
        }
        // Compare what they read as, not bytes, so a DEFLATE implementation change can't break it.
        let committed = std::fs::read(&path).unwrap();
        assert_eq!(open(committed).map(|r| r.meta().clone()), open(bytes).map(|r| r.meta().clone()), "{name}");
    }
}

// ---- golden: reader record stream == ENA FASTQ ------------------------------------------------

/// Compares every spot's R1/R2 sequence and quality with the run's ENA FASTQs, in order, and
/// the spot count. Header lines differ by design (ENA carries Illumina names for 2025 runs), so
/// only the `{ACC}.{spot}` token is compared.
#[cfg(feature = "native")]
fn golden_stream(acc: &str) {
    use crate::fastq::{Reader, Record};
    let Some(path) = fixture(acc) else { return };
    let dir = path.parent().unwrap();
    let mut fq1 = Reader::open(&dir.join(format!("{acc}_1.fastq.gz"))).unwrap();
    let mut fq2 = Reader::open(&dir.join(format!("{acc}_2.fastq.gz"))).unwrap();
    let mut src = open(SraFile::open(&path).unwrap()).unwrap().pairs(acc).unwrap();
    let (mut a, mut b, mut e1, mut e2) = (Record::default(), Record::default(), Record::default(), Record::default());
    let mut spots = 0u64;
    let mut max_retained = 0;
    while src.next_spot(&mut a, &mut b).unwrap() {
        spots += 1;
        assert!(fq1.next_into(&mut e1).unwrap() && fq2.next_into(&mut e2).unwrap(), "ENA ends before spot {spots}");
        let token = |h: &[u8]| h.split(|&c| c == b' ').next().unwrap().to_vec();
        assert_eq!(token(&a.head), token(&e1.head), "spot {spots} R1 name");
        assert_eq!(token(&b.head), token(&e2.head), "spot {spots} R2 name");
        assert_eq!(a.head, format!("{acc}.{spots} {spots}/1").into_bytes());
        assert!(a.seq == e1.seq && a.qual == e1.qual, "spot {spots} R1 differs");
        assert!(b.seq == e2.seq && b.qual == e2.qual, "spot {spots} R2 differs");
        max_retained = max_retained.max(src.retained_bytes());
    }
    assert!(!fq1.next_into(&mut e1).unwrap() && !fq2.next_into(&mut e2).unwrap(), "ENA has more reads");
    eprintln!("{acc}: {spots} spots equal ENA; reader buffers peaked at {max_retained} bytes");
    assert!(max_retained < 10 << 20, "{max_retained}");
}

#[cfg(feature = "native")]
#[test]
#[ignore = "needs TWAIN_SRA_FIXTURE_DIR"]
fn fixture_2025_stream_equals_ena_fastq() {
    golden_stream("SRR33216516");
}

#[cfg(feature = "native")]
#[test]
#[ignore = "needs TWAIN_SRA_FIXTURE_DIR"]
fn fixture_2020_stream_equals_ena_fastq() {
    golden_stream("SRR11867614");
}

/// A 2025 MAD4HatTeR run whose READ blobs are in legacy v1 framing (byte 0 `0x22`).
#[cfg(feature = "native")]
#[test]
#[ignore = "needs TWAIN_SRA_FIXTURE_DIR"]
fn fixture_v1_framing_stream_equals_ena_fastq() {
    golden_stream("SRR33216370");
}

// ---- pairs: the read stream -------------------------------------------------------------------

type Pair = (String, String, String, String, String, String);

/// What the pair source should yield for `spec`, straight from its segments: the biological
/// segments in order, bases as given (`N` stays `N`), qualities + 33.
fn expected_pairs(spec: &RunSpec, acc: &str) -> Vec<Pair> {
    let s = |b: &[u8]| String::from_utf8(b.to_vec()).unwrap();
    let q = |b: &[u8]| String::from_utf8(b.iter().map(|x| x + 33).collect()).unwrap();
    spec.spots
        .iter()
        .enumerate()
        .map(|(i, segs)| {
            let bio: Vec<&Segment> = segs.iter().filter(|g| g.read_type & 1 == 1).collect();
            let n = i + 1;
            (
                format!("{acc}.{n} {n}/1"),
                s(&bio[0].bases),
                q(&bio[0].quals),
                format!("{acc}.{n} {n}/2"),
                s(&bio[1].bases),
                q(&bio[1].quals),
            )
        })
        .collect()
}

fn read_pairs(bytes: Vec<u8>, acc: &str) -> Result<Vec<Pair>, SraError> {
    let mut src = open(bytes)?.pairs(acc)?;
    let (mut a, mut b) = Default::default();
    let mut out = Vec::new();
    let s = |b: &[u8]| String::from_utf8(b.to_vec()).unwrap();
    while src.next_spot(&mut a, &mut b)? {
        out.push((s(&a.head), s(&a.seq), s(&a.qual), s(&b.head), s(&b.seq), s(&b.qual)));
    }
    Ok(out)
}

fn assert_pairs(spec: &RunSpec) {
    assert_eq!(read_pairs(spec.build(), "SRR1").unwrap(), expected_pairs(spec, "SRR1"));
}

#[test]
fn pairs_follow_the_spots() {
    assert_pairs(&RunSpec::paired(10, 7));
    let got = read_pairs(RunSpec::paired(2, 3).build(), "ERR9").unwrap();
    assert_eq!((got[1].0.as_str(), got[1].3.as_str()), ("ERR9.2 2/1", "ERR9.2 2/2"));
}

#[test]
fn technical_segments_are_skipped() {
    let mut spec = RunSpec::paired(9, 6);
    for (i, spot) in spec.spots.iter_mut().enumerate() {
        let tech = |len: usize, b: u8| Segment { bases: vec![b; len], quals: vec![11; len], read_type: TECHNICAL };
        // Index read first, a barcode between the mates (READ_TYPE 2/4 bits are forward/reverse).
        spot.insert(0, tech(8, b'G'));
        spot.insert(2, tech(4, b'T'));
        spot[1].read_type = BIOLOGICAL | 2;
        spot[3].read_type = BIOLOGICAL | 4;
        spot[3].bases.push(b"ACGT"[i % 4]);
        spot[3].quals.push(40);
    }
    assert_pairs(&spec);
    spec.per_row_lengths = true;
    assert_pairs(&spec);
}

/// Puts `N`s at `positions` of the spot's concatenated segments.
fn with_ns(spec: &mut RunSpec, spot: usize, positions: &[usize]) {
    for &p in positions {
        let mut at = p;
        for seg in spec.spots[spot].iter_mut() {
            if at < seg.bases.len() {
                seg.bases[at] = b'N';
                break;
            }
            at -= seg.bases.len();
        }
    }
}

#[test]
fn altread_overlays_ns_from_the_end_of_the_spot() {
    let mut spec = RunSpec::paired(8, 9);
    with_ns(&mut spec, 0, &[0]); // first base: ALTREAD row as long as the spot
    with_ns(&mut spec, 2, &[17]); // last base: a one-element ALTREAD row
    with_ns(&mut spec, 3, &[8, 9]); // both sides of the mate boundary
    with_ns(&mut spec, 5, &[4, 6, 12]);
    let got = read_pairs(spec.build(), "SRR1").unwrap();
    assert_eq!(got, expected_pairs(&spec, "SRR1"));
    assert!(got[0].1.starts_with('N') && got[2].4.ends_with('N'));
    assert!(got[3].1.ends_with('N') && got[3].4.starts_with('N'));
}

#[test]
fn columns_with_different_blob_boundaries_pair_up() {
    let mut spec = RunSpec::paired(23, 5);
    for spot in [0, 4, 5, 11, 22] {
        with_ns(&mut spec, spot, &[spot % 10]);
    }
    spec.per_row_lengths = true;
    spec.rows_per_blob = 4;
    for (col, rows) in [("READ", 3), ("ALTREAD", 5), ("ORIGINAL_QUALITY", 7), ("READ_LEN", 2), ("READ_START", 23)] {
        spec.blob_rows_by_column.insert(col.into(), rows);
    }
    assert_pairs(&spec);
}

/// 2020-style spots: mates of different lengths that vary from spot to spot.
fn varied_lengths(spots: usize) -> RunSpec {
    let mut spec = RunSpec::paired(spots, 40);
    for (i, spot) in spec.spots.iter_mut().enumerate() {
        let (a, b) = (5 + (i * 7) % 31, 3 + (i * 11) % 37);
        spot[0].bases.truncate(a);
        spot[0].quals.truncate(a);
        spot[1].bases.truncate(b);
        spot[1].quals.truncate(b);
    }
    spec.per_row_lengths = true;
    spec.quality_column = Some("QUALITY".into());
    spec
}

const IZIP_FORMS: [Izip; 10] = [
    Izip::Plain,
    Izip::Offset,
    Izip::DeltaPos,
    Izip::DeltaNeg,
    Izip::DeltaBoth,
    Izip::Linear,
    Izip::TwoSeries,
    Izip::V0Zipped,
    Izip::V0Packed,
    Izip::V0PackedZipped,
];

#[test]
fn per_row_lengths_that_differ_between_neighbours() {
    let mut spec = varied_lengths(45);
    spec.rows_per_blob = 16; // the last blob has 13 rows; READ_LEN/READ_START have their own
    spec.blob_rows_by_column.insert("READ_START".into(), 20);
    let got = read_pairs(spec.build(), "SRR1").unwrap();
    assert_eq!(got, expected_pairs(&spec, "SRR1"));
    assert_ne!(got[0].1.len(), got[0].4.len());
    assert_ne!(got[0].1.len(), got[1].1.len());
}

#[test]
fn izip_spot_descriptor_in_every_stored_form() {
    for form in IZIP_FORMS {
        let mut spec = varied_lengths(45);
        spec.rows_per_blob = 16;
        spec.blob_rows_by_column.insert("READ_START".into(), 40); // 40 + a 5-row blob irzip skips
        spec.spot_descriptor_encoding = Encoding::Izip(form);
        assert_eq!(read_pairs(spec.build(), "SRR1"), Ok(expected_pairs(&spec, "SRR1")), "{form:?}");
        // Identical neighbouring spots: the decoded integers are per data record, not per row.
        let mut spec = deduped(spec);
        spec.per_row_lengths = true;
        assert_eq!(read_pairs(spec.build(), "SRR1"), Ok(expected_pairs(&spec, "SRR1")), "{form:?} deduplicated");
    }
}

#[test]
fn izip_line_segment_form_is_an_unsupported_codec() {
    let mut spec = varied_lengths(12);
    spec.spot_descriptor_encoding = Encoding::Izip(Izip::V0LineSegments);
    let err = read_pairs(spec.build(), "SRR1").unwrap_err();
    assert!(matches!(&err, SraError::UnsupportedCodec { column, codec } if column == "READ_LEN" && codec.contains("izip")), "{err:?}");
}

#[test]
fn zero_length_per_row_mate() {
    let mut spec = varied_lengths(12);
    spec.spots[5][1].bases.clear();
    spec.spots[5][1].quals.clear();
    spec.spot_descriptor_encoding = Encoding::Izip(Izip::DeltaBoth);
    let err = read_pairs(spec.build(), "SRR1").unwrap_err();
    assert!(matches!(&err, SraError::UnsupportedLayout { detail } if detail.contains("spot 6")), "{err:?}");
}

#[test]
fn unknown_spot_descriptor_codec_names_the_column() {
    let mut ar = varied_lengths(6).archive();
    replace_column_md(&mut ar, "READ_LEN", "INSDC:coord:len", Some("<INSDC:coord:len>fzip_encoding#1"));
    assert_eq!(
        err_of(ar.build()),
        SraError::UnsupportedCodec { column: "READ_LEN".into(), codec: "<INSDC:coord:len>fzip_encoding#1".into() }
    );
}

#[test]
fn per_row_read_type_picks_the_biological_segments_of_each_spot() {
    // The technical segment moves: first in even spots, last in odd ones.
    let mut spec = varied_lengths(20);
    for (i, spot) in spec.spots.iter_mut().enumerate() {
        let tech = Segment { bases: b"GATTACA".to_vec(), quals: vec![12; 7], read_type: TECHNICAL };
        if i % 2 == 0 {
            spot.insert(0, tech);
        } else {
            spot.push(tech);
        }
    }
    spec.per_row_read_type = true;
    spec.spot_descriptor_encoding = Encoding::Izip(Izip::DeltaBoth);
    spec.rows_per_blob = 12;
    let meta = meta_of(spec.build()).unwrap();
    assert_eq!((meta.spot_descriptor, meta.read_lengths), (SpotDescriptorSource::PerRow, None));
    assert_pairs(&spec);
}

#[test]
fn per_row_read_filter_is_reported_and_filtered_reads_are_kept() {
    let mut spec = varied_lengths(9);
    spec.per_row_read_filter = Some((0..9).map(|i| if i % 3 == 0 { vec![1, 1] } else { vec![0, 0] }).collect());
    assert_eq!(meta_of(spec.build()).unwrap().read_filter, ReadFilterSource::PerRow);
    assert_pairs(&spec);
}

#[test]
fn read_filter_in_an_unknown_encoding_is_still_reported_and_never_read() {
    let mut spec = varied_lengths(9);
    spec.per_row_read_filter = Some(vec![vec![0, 0]; 9]);
    let mut ar = spec.archive();
    replace_column_md(&mut ar, "RD_FILTER", "INSDC:SRA:read_filter", Some("<INSDC:SRA:read_filter>zstd_encoding#1"));
    assert_eq!(meta_of(ar.build()).unwrap().read_filter, ReadFilterSource::PerRow);
    assert_eq!(read_pairs(ar.build(), "SRR1").unwrap(), expected_pairs(&spec, "SRR1"));
}

/// Real loads store identical neighbouring rows once and write version-1 page maps.
fn deduped(mut spec: RunSpec) -> RunSpec {
    for i in [3, 4, 5, 9] {
        spec.spots[i] = spec.spots[2].clone();
    }
    with_ns(&mut spec, 2, &[1]);
    for i in [3, 4, 5, 9] {
        spec.spots[i] = spec.spots[2].clone();
    }
    spec.style = BlobStyle { dedup: true, page_map_version: 1, ..BlobStyle::default() };
    spec
}

#[test]
fn deduplicated_rows_and_v1_page_maps() {
    let spec = deduped(RunSpec { rows_per_blob: 5, ..RunSpec::paired(12, 6) });
    assert_pairs(&spec);
    let mut varied = spec.clone();
    varied.spots[7][0].bases.truncate(3);
    varied.spots[7][0].quals.truncate(3);
    varied.per_row_lengths = true;
    assert_pairs(&varied);
}

#[test]
fn legacy_v1_framed_blobs() {
    // 2 x 7 bases a spot, 3 spots a blob: 84 bits of 2na, so the last byte carries 4 padding bits.
    let mut spec = RunSpec::paired(10, 7);
    spec.rows_per_blob = 3;
    spec.quality_encoding = Encoding::Raw;
    spec.style.v1_framing = true;
    let bytes = spec.build();
    let read = file_pos(&bytes, "tbl/SEQUENCE/col/READ/data").0;
    assert_eq!(bytes[read] & 0x80, 0, "READ is v1-framed");
    assert_pairs(&spec);
    // A long row length takes the 2-byte row-length code.
    let mut spec = RunSpec::paired(5, 150);
    spec.style.v1_framing = true;
    assert_pairs(&spec);
    // v1 blobs carry no transform headers, so an encoded column can't hold them.
    let mut ar = spec.archive();
    replace_column_md(&mut ar, "READ", "INSDC:2na:packed", Some("<INSDC:2na:packed>zip_encoding#1"));
    assert_eq!(
        read_pairs(ar.build(), "SRR1").unwrap_err(),
        SraError::UnsupportedCodec { column: "READ".into(), codec: "v1 blob framing of an encoded column".into() }
    );
}

#[test]
fn delta_average_quality() {
    let mut spec = RunSpec::paired(300, 12);
    spec.rows_per_blob = 300;
    spec.quality_encoding = Encoding::DeltaAverageZip;
    assert_pairs(&spec);
    let mut spec = deduped(RunSpec { quality_encoding: Encoding::DeltaAverageZip, ..spec });
    spec.spots[20][1].bases.truncate(5);
    spec.spots[20][1].quals.truncate(5);
    spec.per_row_lengths = true;
    assert_pairs(&spec);
}

#[test]
fn reader_buffers_stay_bounded_over_many_blobs() {
    // 4,000 spots of 2x60 in 8-row blobs: 500 blobs per column, ~1 MB of bases and qualities.
    let mut spec = RunSpec::paired(4000, 60);
    spec.rows_per_blob = 8;
    spec.blob_rows_by_column.insert("ALTREAD".into(), 13);
    for i in (0..4000).step_by(7) {
        with_ns(&mut spec, i, &[i % 120]);
    }
    let bytes = spec.build();
    let archive_len = bytes.len();
    let mut src = open(bytes).unwrap().pairs("SRR1").unwrap();
    let (mut a, mut b) = Default::default();
    let (mut spots, mut peak) = (0, 0);
    while src.next_spot(&mut a, &mut b).unwrap() {
        spots += 1;
        peak = peak.max(src.retained_bytes());
    }
    assert_eq!(spots, 4000);
    // One blob per column: 8 rows x 120 bytes of quality, 30 bytes of bases per row, row maps.
    assert!(peak < 16 * 1024, "reader buffers peaked at {peak} bytes for a {archive_len}-byte archive");
    assert_eq!(src.blobs_verified(), 500 + 308 + 500);
}

#[test]
fn page_map_that_disagrees_with_the_data_is_corrupt() {
    let spec = RunSpec::paired(4, 6);
    let mut ar = spec.archive();
    // READ blob 0 claims 13-base rows: its page map no longer matches its 2na data.
    let mut col = ColumnSpec::new("INSDC:2na:packed", Encoding::Raw);
    col.row_len = Some(12);
    col.blobs = vec![(4, encode_rows(&vec![vec![b'A'; 13]; 4], true, 1, Encoding::Raw, BlobStyle::default()))];
    let n = col.blobs[0].1.len() - 1;
    col.blobs[0].1.truncate(n);
    for (f, b) in col.files(false) {
        ar.file(&format!("tbl/SEQUENCE/col/READ/{f}"), b);
    }
    let err = read_pairs(ar.build(), "SRR1").unwrap_err();
    assert!(matches!(&err, SraError::Corrupt { column, .. } if column == "READ"), "{err:?}");
}

// ---- blob vectors cut from SRR33216516 --------------------------------------------------------

/// Spots `VECTOR_ROWS` of `SRR33216516` as a tiny archive: `READ` and `ORIGINAL_QUALITY` rows cut
/// from the real blob 0 (real 2na bits and phred bytes, re-framed as the loader frames them:
/// version-1 page maps with data runs, an odd record count in one READ blob so it ends on a
/// half byte, `0x84`), and the real `ALTREAD` blob 0 byte for byte (rows 1..8192, whose N overlay
/// covers spots 6353..6364). Expected reads: ENA's FASTQ records for the same spots.
const VECTOR_ROWS: std::ops::RangeInclusive<i64> = 6340..=6370;
const VECTOR_NAME: &str = "SRR33216516_rows6340-6370";

#[cfg(feature = "native")]
fn vector_path(ext: &str) -> std::path::PathBuf {
    named_vector_path(VECTOR_NAME, ext)
}

#[cfg(feature = "native")]
fn named_vector_path(name: &str, ext: &str) -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/data/sra").join(format!("{name}{ext}"))
}

/// Regenerates the committed vector files from the real fixture:
/// `TWAIN_REGEN_SRA_VECTORS=1 TWAIN_SRA_FIXTURE_DIR=... cargo test --lib cut_blob_vectors -- --ignored`.
#[cfg(feature = "native")]
#[test]
#[ignore = "needs TWAIN_SRA_FIXTURE_DIR and TWAIN_REGEN_SRA_VECTORS"]
fn cut_blob_vectors() {
    use crate::fastq::{Reader, Record};
    use std::io::{Read as _, Write as _};
    let Some(path) = fixture("SRR33216516") else { return };
    if std::env::var_os("TWAIN_REGEN_SRA_VECTORS").is_none() {
        return;
    }
    let run = open(SraFile::open(&path).unwrap()).unwrap();
    let (first, last) = (*VECTOR_ROWS.start(), *VECTOR_ROWS.end());
    let blob0 = |col: &column::Column| {
        assert!(col.blobs[0].end_id() > last);
        let mut buf = Vec::new();
        col.read_blob(&run.reader, 0, &mut buf).unwrap();
        buf
    };
    // Per-row (element offset, length) of a blob, from its page map.
    let rows_of = |pm: &blob::PageMap, rows: u64| {
        let (mut out, mut off) = (Vec::new(), 0u64);
        pm.for_each_record(rows, "", |len, run| {
            out.extend((0..run).map(|_| (off, len)));
            off += len;
        })
        .unwrap();
        out
    };

    // READ: real 2na elements of each stored record, re-packed into two blobs.
    let read = &run.table.read;
    let raw = blob0(read);
    let framed = blob::parse(&raw, read.blobs[0].rows, 2, "READ").unwrap();
    let rows = rows_of(framed.page_map.as_ref().unwrap(), read.blobs[0].rows);
    let base = |e: u64| b"ACGT"[((framed.data[(e >> 2) as usize] >> (6 - 2 * (e & 3))) & 3) as usize];
    let read_blob = |from: i64, to: i64| {
        let mut lens = Vec::new();
        let mut runs: Vec<u64> = Vec::new();
        let mut bases = Vec::new();
        let mut prev = None;
        for r in from..=to {
            let (off, len) = rows[(r - 1) as usize];
            lens.push(len);
            if prev == Some(off) {
                *runs.last_mut().unwrap() += 1;
            } else {
                runs.push(1);
                bases.extend((off..off + len).map(base));
            }
            prev = Some(off);
        }
        let map = page_map_v(&lens, Some(&runs), 1);
        ((to - from + 1) as u64, frame_blob(&map, &pack_2na(&bases), bases.len() as u64 * 2, Encoding::Raw))
    };
    let mut read_col = ColumnSpec::new("INSDC:2na:packed", Encoding::Raw);
    read_col.blobs = vec![read_blob(first, 6352), read_blob(6353, last)];
    assert_eq!(read_col.blobs.iter().filter(|b| b.1[0] == 0x84).count(), 1, "one blob should end mid-byte");

    // ORIGINAL_QUALITY: real phred rows, zipped again.
    let qcol = &run.table.quality;
    let raw = blob0(qcol);
    let framed = blob::parse(&raw, qcol.blobs[0].rows, 8, &qcol.name).unwrap();
    let mut quals = Vec::new();
    flate2::read::DeflateDecoder::new(framed.data).read_to_end(&mut quals).unwrap();
    let qrows: Vec<Vec<u8>> = rows_of(framed.page_map.as_ref().unwrap(), qcol.blobs[0].rows)[(first - 1) as usize..last as usize]
        .iter()
        .map(|&(off, len)| quals[off as usize..(off + len) as usize].to_vec())
        .collect();
    let mut qual_col = ColumnSpec::new("INSDC:quality:phred", Encoding::Zip);
    qual_col.blobs = vec![(qrows.len() as u64, encode_rows(&qrows, false, 1, Encoding::Zip, BlobStyle { dedup: false, page_map_version: 1, ..BlobStyle::default() }))];

    // ALTREAD: the real blob, untouched.
    let alt = run.table.altread.as_ref().unwrap();
    let mut alt_col = ColumnSpec::new("INSDC:4na:bin", Encoding::Zip);
    alt_col.blobs = vec![(alt.blobs[0].rows, blob0(alt))];
    alt_col.first_row = alt.blobs[0].start_id;

    // Static spot descriptor and table metadata for rows 1..8192 from the builder.
    let mut ar = RunSpec::paired(8192, 1).archive();
    for (name, mut col, first_row) in [("READ", read_col, first), ("ALTREAD", alt_col, 1), ("ORIGINAL_QUALITY", qual_col, first)] {
        col.checksum = column::Checksum::None;
        col.first_row = first_row;
        ar.files.retain(|p, _| !p.starts_with(&format!("tbl/SEQUENCE/col/{name}/")));
        for (f, b) in col.files(false) {
            ar.file(&format!("tbl/SEQUENCE/col/{name}/{f}"), b);
        }
    }
    let md = MetaNode::new("/")
        .child(MetaNode::new("schema").attr("name", "NCBI:SRA:Illumina:tbl:phred:v2#2").value("version 2;"))
        .child(
            MetaNode::new("col")
                .child(static_column("READ_LEN", "INSDC:coord:len", [151u32, 151].iter().flat_map(|x| x.to_le_bytes()).collect(), 1, 8192, false))
                .child(static_column("READ_START", "INSDC:coord:zero", [0u32, 151].iter().flat_map(|x| x.to_le_bytes()).collect(), 1, 8192, false))
                .child(static_column("READ_TYPE", "INSDC:SRA:xread_type", vec![1, 1], 1, 8192, false))
                .child(static_column("RD_FILTER", "INSDC:SRA:read_filter", vec![0, 0], 1, 8192, false)),
        )
        .to_file(false);
    ar.file("tbl/SEQUENCE/md5", md5_file(&[("md/cur", &md)]));
    ar.file("tbl/SEQUENCE/md/cur", md);
    std::fs::write(vector_path(".sra"), ar.build()).unwrap();

    // Expected: ENA's records for the same spots.
    let dir = path.parent().unwrap();
    for mate in [1, 2] {
        let mut rd = Reader::open(&dir.join(format!("SRR33216516_{mate}.fastq.gz"))).unwrap();
        let mut rec = Record::default();
        let mut out = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
        for spot in 1..=last {
            assert!(rd.next_into(&mut rec).unwrap());
            if spot >= first {
                out.write_all(&[b"@", &rec.head[..], b"\n", &rec.seq, b"\n+\n", &rec.qual, b"\n"].concat()).unwrap();
            }
        }
        std::fs::write(vector_path(&format!("_{mate}.fastq.gz")), out.finish().unwrap()).unwrap();
    }
}

#[cfg(feature = "native")]
#[test]
fn real_blob_vectors_decode_to_ena_reads() {
    use crate::fastq::{Reader, Record};
    let bytes = std::fs::read(vector_path(".sra")).unwrap();
    let run = open(bytes).unwrap();
    assert_eq!((run.meta().first_row_id, run.meta().spot_count), (*VECTOR_ROWS.start(), 31));
    let mut src = run.pairs("SRR33216516").unwrap();
    let mut ena: Vec<Reader> = (1..=2).map(|m| Reader::open(&vector_path(&format!("_{m}.fastq.gz"))).unwrap()).collect();
    let (mut a, mut b, mut e) = (Record::default(), Record::default(), Record::default());
    let mut ns = 0;
    for spot in VECTOR_ROWS {
        assert!(src.next_spot(&mut a, &mut b).unwrap(), "spot {spot}");
        for (rec, rd) in [&a, &b].into_iter().zip(&mut ena) {
            assert!(rd.next_into(&mut e).unwrap());
            assert!(e.head.starts_with(format!("SRR33216516.{spot} ").as_bytes()));
            assert_eq!(String::from_utf8_lossy(&rec.seq), String::from_utf8_lossy(&e.seq), "spot {spot}");
            assert_eq!(rec.qual, e.qual, "spot {spot}");
            ns += rec.seq.iter().filter(|&&c| c == b'N').count();
        }
    }
    assert!(!src.next_spot(&mut a, &mut b).unwrap());
    // Spots 6353..6364 carry ALTREAD Ns (notes/ncbi-vdb-format.md §10).
    assert!(ns >= 12, "{ns} Ns");
}

// ---- blob vectors cut from SRR11867614 (2020 layout) ------------------------------------------

/// Spots `VECTOR_2020_ROWS` of `SRR11867614` as a tiny archive in the 2020 layout: per-row
/// `READ_LEN`/`READ_START` (the real irzip blobs holding those rows, byte for byte), the real
/// `ALTREAD` blob holding them (spot 850 is all `N`), and `READ` and `QUALITY` rows cut from the
/// real blobs and re-framed as the loader frames them: `0x90` framing (u16 page-map size), with
/// `adjust` bits on `READ`, and version-1 variable-length page maps. CRC-32 on every blob.
/// Expected reads: ENA's FASTQ records for the same spots.
const VECTOR_2020_ROWS: std::ops::RangeInclusive<i64> = 840..=871;
const VECTOR_2020_NAME: &str = "SRR11867614_rows840-871";

/// `0x8X` framing (u8 sizes) rewritten as `0x9X` (u16 page-map size), as the 2020 loader wrote.
#[cfg(feature = "native")]
fn widen_framing(blob: &[u8]) -> Vec<u8> {
    assert_eq!(blob[0] & 0xF8, 0x80);
    let mut out = vec![0x90 | (blob[0] & 7), blob[1]];
    out.extend((blob[2] as u16).to_le_bytes());
    out.extend(&blob[3..]);
    out
}

/// Regenerates the committed 2020 vector files from the real fixture:
/// `TWAIN_REGEN_SRA_VECTORS=1 TWAIN_SRA_FIXTURE_DIR=... cargo test --lib cut_2020_blob_vectors -- --ignored`.
#[cfg(feature = "native")]
#[test]
#[ignore = "needs TWAIN_SRA_FIXTURE_DIR and TWAIN_REGEN_SRA_VECTORS"]
fn cut_2020_blob_vectors() {
    use crate::fastq::{Reader, Record};
    use std::io::Write as _;
    let acc = "SRR11867614";
    let Some(path) = fixture(acc) else { return };
    if std::env::var_os("TWAIN_REGEN_SRA_VECTORS").is_none() {
        return;
    }
    let run = open(SraFile::open(&path).unwrap()).unwrap();
    let (first, last) = (*VECTOR_2020_ROWS.start(), *VECTOR_2020_ROWS.end());
    // The blob of `col` holding the vector rows: (index, payload, per-row (offset, len)).
    let holding = |col: &column::Column| {
        let i = col.blob_for_row(first).unwrap();
        let loc = col.blobs[i];
        assert!(loc.end_id() > last, "{} blob {i} ends inside the vector rows", col.name);
        let mut buf = Vec::new();
        assert!(col.read_blob(&run.reader, i, &mut buf).unwrap(), "{} blob {i} should be CRC'd", col.name);
        let framed = blob::parse(&buf, loc.rows, super::elem_bits(&col.elem_type).unwrap() as u64, &col.name).unwrap();
        let (mut rows, mut off) = (Vec::new(), 0u64);
        framed.page_map.as_ref().unwrap().for_each_record(loc.rows, "", |len, run| {
            rows.extend((0..run).map(|_| (off, len)));
            off += len;
        })
        .unwrap();
        let rows: Vec<(u64, u64)> = rows[(first - loc.start_id) as usize..=(last - loc.start_id) as usize].to_vec();
        (i, buf.clone(), rows)
    };
    let mut cols = Vec::new();

    // READ: real 2na bases of the vector rows.
    let read = &run.table.read;
    let (_, raw, rows) = holding(read);
    let framed = blob::parse(&raw, read.blobs[read.blob_for_row(first).unwrap()].rows, 2, "READ").unwrap();
    let base = |e: u64| b"ACGT"[((framed.data[(e >> 2) as usize] >> (6 - 2 * (e & 3))) & 3) as usize];
    let spots: Vec<Vec<u8>> = rows.iter().map(|&(off, len)| (off..off + len).map(base).collect()).collect();
    let blob = widen_framing(&encode_rows(&spots, true, 1, Encoding::Raw, BlobStyle { dedup: false, page_map_version: 1, ..BlobStyle::default() }));
    assert_ne!(blob[0] & 7, 0, "the READ vector should end mid-byte (adjust bits)");
    let mut c = ColumnSpec::new("INSDC:2na:packed", Encoding::Raw);
    c.blobs = vec![(spots.len() as u64, blob)];
    c.first_row = first;
    cols.push(("READ", c));

    // QUALITY: real phred rows, zipped again.
    let q = &run.table.quality;
    assert_eq!(q.name, "QUALITY");
    let (i, raw, rows) = holding(q);
    let framed = blob::parse(&raw, q.blobs[i].rows, 8, "QUALITY").unwrap();
    let mut quals = Vec::new();
    std::io::Read::read_to_end(&mut flate2::read::DeflateDecoder::new(framed.data), &mut quals).unwrap();
    let qrows: Vec<Vec<u8>> = rows.iter().map(|&(off, len)| quals[off as usize..(off + len) as usize].to_vec()).collect();
    let mut c = ColumnSpec::new("INSDC:quality:phred", Encoding::Zip);
    c.blobs = vec![(qrows.len() as u64, widen_framing(&encode_rows(&qrows, false, 1, Encoding::Zip, BlobStyle { dedup: false, page_map_version: 1, ..BlobStyle::default() })))];
    c.first_row = first;
    cols.push(("QUALITY", c));

    // ALTREAD, READ_LEN, READ_START: the real blobs, untouched.
    let real = |col: &column::Column, ty: &str, enc: Encoding, row_len: Option<u64>| {
        let (i, raw, _) = holding(col);
        let mut c = ColumnSpec::new(ty, enc);
        c.blobs = vec![(col.blobs[i].rows, raw)];
        c.first_row = col.blobs[i].start_id;
        c.row_len = row_len;
        c
    };
    let SpotField::PerRow(read_len) = &run.table.read_len else { panic!() };
    let SpotField::PerRow(read_start) = &run.table.read_start else { panic!() };
    cols.push(("ALTREAD", real(run.table.altread.as_ref().unwrap(), "INSDC:4na:bin", Encoding::Zip, None)));
    cols.push(("READ_LEN", real(read_len, "INSDC:coord:len", Encoding::Izip(Izip::Plain), Some(2))));
    cols.push(("READ_START", real(read_start, "INSDC:coord:zero", Encoding::Izip(Izip::Plain), Some(2))));

    let mut ar = Archive::default();
    for (name, c) in cols {
        for (f, b) in c.files(false) {
            ar.file(&format!("tbl/SEQUENCE/col/{name}/{f}"), b);
        }
    }
    let md = MetaNode::new("/")
        .child(MetaNode::new("schema").attr("name", "NCBI:align:tbl:seq#1.1").value("version 1;"))
        .child(
            MetaNode::new("col")
                .child(static_column("READ_TYPE", "INSDC:SRA:xread_type", vec![1, 1], 1, 167_608, false))
                .child(static_column("RD_FILTER", "INSDC:SRA:read_filter", vec![0, 0], 1, 167_608, false)),
        )
        .to_file(false);
    ar.file("tbl/SEQUENCE/md5", md5_file(&[("md/cur", &md)]));
    ar.file("tbl/SEQUENCE/md/cur", md);
    ar.file("md/cur", MetaNode::new("/").child(MetaNode::new("schema").attr("name", "NCBI:align:db:alignment_sorted#1.3")).to_file(false));
    ar.file("lock", Vec::new());
    std::fs::write(named_vector_path(VECTOR_2020_NAME, ".sra"), ar.build()).unwrap();

    let dir = path.parent().unwrap();
    for mate in [1, 2] {
        let mut rd = Reader::open(&dir.join(format!("{acc}_{mate}.fastq.gz"))).unwrap();
        let mut rec = Record::default();
        let mut out = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
        for spot in 1..=last {
            assert!(rd.next_into(&mut rec).unwrap());
            if spot >= first {
                out.write_all(&[b"@", &rec.head[..], b"\n", &rec.seq, b"\n+\n", &rec.qual, b"\n"].concat()).unwrap();
            }
        }
        std::fs::write(named_vector_path(VECTOR_2020_NAME, &format!("_{mate}.fastq.gz")), out.finish().unwrap()).unwrap();
    }
}

#[cfg(feature = "native")]
#[test]
fn real_2020_blob_vectors_decode_to_ena_reads() {
    use crate::fastq::{Reader, Record};
    let bytes = std::fs::read(named_vector_path(VECTOR_2020_NAME, ".sra")).unwrap();
    let run = open(bytes).unwrap();
    let meta = run.meta().clone();
    assert_eq!((meta.first_row_id, meta.spot_count), (*VECTOR_2020_ROWS.start(), 32));
    assert_eq!((meta.spot_descriptor, meta.quality_column.as_str()), (SpotDescriptorSource::PerRow, "QUALITY"));
    let SpotField::PerRow(read_len) = &run.table.read_len else { panic!("READ_LEN should be per-row") };
    assert_eq!(read_len.codec, column::Codec::Izip);
    // What the vectors exercise: 0x90 framing with adjust bits on READ, an irzip v2 READ_LEN blob.
    let mut buf = Vec::new();
    run.table.read.read_blob(&run.reader, 0, &mut buf).unwrap();
    assert!(buf[0] & 0xF8 == 0x90 && buf[0] & 7 != 0, "READ framing {:#04x}", buf[0]);
    run.table.quality.read_blob(&run.reader, 0, &mut buf).unwrap();
    assert_eq!(buf[0], 0x90);
    read_len.read_blob(&run.reader, 0, &mut buf).unwrap();
    let frame = &blob::parse(&buf, read_len.blobs[0].rows, 32, "READ_LEN").unwrap().frames[0];
    assert_eq!((frame.version, frame.args.get(1).copied()), (2, Some(0x7fff_ffff_ffff_fff2)), "irzip v2, DELTA_BOTH");
    let mut src = run.pairs("SRR11867614").unwrap();
    let mut ena: Vec<Reader> =
        (1..=2).map(|m| Reader::open(&named_vector_path(VECTOR_2020_NAME, &format!("_{m}.fastq.gz"))).unwrap()).collect();
    let (mut a, mut b, mut e) = (Record::default(), Record::default(), Record::default());
    let (mut ns, mut unequal) = (0, 0);
    for spot in VECTOR_2020_ROWS {
        assert!(src.next_spot(&mut a, &mut b).unwrap(), "spot {spot}");
        unequal += usize::from(a.seq.len() != b.seq.len());
        for (rec, rd) in [&a, &b].into_iter().zip(&mut ena) {
            assert!(rd.next_into(&mut e).unwrap());
            assert!(e.head.starts_with(format!("SRR11867614.{spot} ").as_bytes()));
            assert_eq!(String::from_utf8_lossy(&rec.seq), String::from_utf8_lossy(&e.seq), "spot {spot}");
            assert_eq!(rec.qual, e.qual, "spot {spot}");
            ns += rec.seq.iter().filter(|&&c| c == b'N').count();
        }
    }
    assert!(!src.next_spot(&mut a, &mut b).unwrap());
    assert!(ns > 0 && unequal > 0, "{ns} Ns, {unequal} spots with unequal mates");
    // Every blob read (READ, QUALITY, ALTREAD, READ_LEN, READ_START) carries a CRC-32.
    assert_eq!(src.blobs_verified(), 5);
}

// ---- blob vectors cut from SRR33216370 (legacy v1 blob framing) -------------------------------

/// Spots `VECTOR_V1_ROWS` of `SRR33216370` as a tiny archive: `READ` is the first rows of the real
/// v1-framed blob 0 (its real header byte `0x22` and 2-byte row length 302, data truncated after
/// spot 31, so the last byte is half padding and byte 0 becomes `0x32`, as in SRR33216511), and
/// `ORIGINAL_QUALITY` rows cut from the real blob 0 and zipped again. Expected reads: ENA's FASTQ
/// records for the same spots.
const VECTOR_V1_ROWS: std::ops::RangeInclusive<i64> = 1..=31;
const VECTOR_V1_NAME: &str = "SRR33216370_rows1-31";

/// Regenerates the committed v1 vector files from the real fixture:
/// `TWAIN_REGEN_SRA_VECTORS=1 TWAIN_SRA_FIXTURE_DIR=... cargo test --lib cut_v1_blob_vectors -- --ignored`.
#[cfg(feature = "native")]
#[test]
#[ignore = "needs TWAIN_SRA_FIXTURE_DIR and TWAIN_REGEN_SRA_VECTORS"]
fn cut_v1_blob_vectors() {
    use crate::fastq::{Reader, Record};
    use std::io::{Read as _, Write as _};
    let acc = "SRR33216370";
    let Some(path) = fixture(acc) else { return };
    if std::env::var_os("TWAIN_REGEN_SRA_VECTORS").is_none() {
        return;
    }
    let run = open(SraFile::open(&path).unwrap()).unwrap();
    let last = *VECTOR_V1_ROWS.end();
    let blob0 = |col: &column::Column| {
        assert!(col.blobs[0].start_id == 1 && col.blobs[0].end_id() > last);
        let mut buf = Vec::new();
        col.read_blob(&run.reader, 0, &mut buf).unwrap();
        buf
    };

    let raw = blob0(&run.table.read);
    assert_eq!(raw[..3], [0x22, 0x2E, 0x01], "v1 framing, little endian, row length 302");
    let bits = last as usize * 302 * 2;
    let mut read = raw[..3 + bits.div_ceil(8)].to_vec();
    read[0] |= (((8 - bits % 8) % 8) as u8) << 2;
    let mut read_col = ColumnSpec::new("INSDC:2na:packed", Encoding::Raw);
    read_col.blobs = vec![(last as u64, read)];

    let qcol = &run.table.quality;
    let raw = blob0(qcol);
    let framed = blob::parse(&raw, qcol.blobs[0].rows, 8, &qcol.name).unwrap();
    let mut quals = Vec::new();
    flate2::read::DeflateDecoder::new(framed.data).read_to_end(&mut quals).unwrap();
    let qrows: Vec<Vec<u8>> = (0..last as usize).map(|i| quals[i * 302..(i + 1) * 302].to_vec()).collect();
    let mut qual_col = ColumnSpec::new("INSDC:quality:phred", Encoding::Zip);
    let style = BlobStyle { page_map_version: 1, ..BlobStyle::default() };
    qual_col.blobs = vec![(last as u64, encode_rows(&qrows, false, 1, Encoding::Zip, style))];

    let mut ar = RunSpec::paired(last as usize, 151).archive();
    for (name, mut col) in [("READ", read_col), ("ORIGINAL_QUALITY", qual_col)] {
        col.checksum = column::Checksum::None;
        ar.files.retain(|p, _| !p.starts_with(&format!("tbl/SEQUENCE/col/{name}/")));
        for (f, b) in col.files(false) {
            ar.file(&format!("tbl/SEQUENCE/col/{name}/{f}"), b);
        }
    }
    ar.files.retain(|p, _| !p.starts_with("tbl/SEQUENCE/col/ALTREAD/"));
    std::fs::write(named_vector_path(VECTOR_V1_NAME, ".sra"), ar.build()).unwrap();

    let dir = path.parent().unwrap();
    for mate in [1, 2] {
        let mut rd = Reader::open(&dir.join(format!("{acc}_{mate}.fastq.gz"))).unwrap();
        let mut rec = Record::default();
        let mut out = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
        for _ in VECTOR_V1_ROWS {
            assert!(rd.next_into(&mut rec).unwrap());
            out.write_all(&[b"@", &rec.head[..], b"\n", &rec.seq, b"\n+\n", &rec.qual, b"\n"].concat()).unwrap();
        }
        std::fs::write(named_vector_path(VECTOR_V1_NAME, &format!("_{mate}.fastq.gz")), out.finish().unwrap()).unwrap();
    }
}

#[cfg(feature = "native")]
#[test]
fn real_v1_blob_vector_decodes_to_ena_reads() {
    use crate::fastq::{Reader, Record};
    let run = open(std::fs::read(named_vector_path(VECTOR_V1_NAME, ".sra")).unwrap()).unwrap();
    assert_eq!((run.meta().first_row_id, run.meta().spot_count), (1, 31));
    let mut buf = Vec::new();
    run.table.read.read_blob(&run.reader, 0, &mut buf).unwrap();
    assert_eq!(buf[..3], [0x32, 0x2E, 0x01], "v1 framing, 4 padding bits, row length 302");
    let mut src = run.pairs("SRR33216370").unwrap();
    let mut ena: Vec<Reader> =
        (1..=2).map(|m| Reader::open(&named_vector_path(VECTOR_V1_NAME, &format!("_{m}.fastq.gz"))).unwrap()).collect();
    let (mut a, mut b, mut e) = (Record::default(), Record::default(), Record::default());
    for spot in VECTOR_V1_ROWS {
        assert!(src.next_spot(&mut a, &mut b).unwrap(), "spot {spot}");
        for (rec, rd) in [&a, &b].into_iter().zip(&mut ena) {
            assert!(rd.next_into(&mut e).unwrap());
            assert!(e.head.starts_with(format!("SRR33216370.{spot} ").as_bytes()));
            assert_eq!(String::from_utf8_lossy(&rec.seq), String::from_utf8_lossy(&e.seq), "spot {spot}");
            assert_eq!(rec.qual, e.qual, "spot {spot}");
        }
    }
    assert!(!src.next_spot(&mut a, &mut b).unwrap());
}
