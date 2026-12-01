//! End-to-end check of `twain demux` on the pipeline's small cutadapt test sample: the same
//! expectations the pipeline's DEMULTIPLEX_AMPLICONS nf-test made of the cutadapt step.

use flate2::read::MultiGzDecoder;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;

fn example_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/v1_fixtures/cutadapt_examples")
}

fn sequences(path: &Path) -> Vec<String> {
    let mut text = String::new();
    MultiGzDecoder::new(fs::File::open(path).unwrap()).read_to_string(&mut text).unwrap();
    text.lines().skip(1).step_by(4).map(str::to_string).collect()
}

#[test]
fn demux_matches_cutadapt_on_dummy_sample() {
    let ex = example_dir();
    let work = std::env::temp_dir().join(format!("twain-demux-dummy-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(&work).unwrap();

    let status = Command::new(env!("CARGO_BIN_EXE_twain"))
        .current_dir(&work)
        .args(["demux", "-m", "5", "-o", "demultiplexed_fastqs"])
        .arg("-1")
        .arg(ex.join("sample1_R1.fastq.gz"))
        .arg("-2")
        .arg(ex.join("sample1_R2.fastq.gz"))
        .arg("-a")
        .arg(ex.join("dummy_amplicon_info.tsv"))
        .status()
        .unwrap();
    assert!(status.success());

    for summary in ["sample1.SAMPLEsummary.txt", "sample1.AMPLICONsummary.txt"] {
        assert_eq!(
            fs::read_to_string(work.join(summary)).unwrap(),
            fs::read_to_string(ex.join(summary)).unwrap(),
            "{summary} differs from cutadapt's"
        );
    }

    let out = work.join("demultiplexed_fastqs");
    let amp1_r1 = sequences(&out.join("AMP1_sample1_trimmed_R1.fastq.gz"));
    let amp1_r2 = sequences(&out.join("AMP1_sample1_trimmed_R2.fastq.gz"));
    let amp2_r1 = sequences(&out.join("AMP2_sample1_trimmed_R1.fastq.gz"));
    let amp2_r2 = sequences(&out.join("AMP2_sample1_trimmed_R2.fastq.gz"));
    assert_eq!(amp1_r1, ["AAGTCAGGCGAAAAAGAGGAACATGTTA", "AAGAAGAAG", "TAGTC", "AAGTCAGGCGAAAAAGAGGGGGGGGGGG"]);
    assert_eq!(amp1_r2, ["GTATATCATATAAATTATCA"; 4]);
    assert_eq!(amp2_r1, ["CAAAATGACATGAACAAGTCAGGCGAAAGGG"]);
    assert_eq!(amp2_r2, ["GTATATCATATAAATTATCA"]);

    fs::remove_dir_all(&work).unwrap();
}

#[cfg(feature = "native")]
#[test]
fn fused_manifest_matches_twostep_and_records_sample_funnel() {
    use arrow_array::{Array, StringArray, UInt32Array, UInt64Array};
    use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;

    let ex = example_dir();
    let work = std::env::temp_dir().join(format!("twain-fused-manifest-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(work.join("twostep/derep")).unwrap();
    fs::create_dir_all(work.join("twostep/l1")).unwrap();
    fs::create_dir_all(work.join("fused_t1/l1")).unwrap();
    fs::create_dir_all(work.join("fused_t2/l1")).unwrap();

    // Two-step: demux --derep-dir per sample, then call --derep-dir --level1-dir
    for s in ["sample1", "sample2"] {
        let st = Command::new(env!("CARGO_BIN_EXE_twain"))
            .current_dir(&work)
            .args(["demux", "-m", "5", "--filter-min-len", "5", "--derep-dir"])
            .arg(work.join("twostep/derep"))
            .arg("--summary-dir")
            .arg(work.join("twostep/summaries"))
            .arg("-1")
            .arg(ex.join(format!("{s}_R1.fastq.gz")))
            .arg("-2")
            .arg(ex.join(format!("{s}_R2.fastq.gz")))
            .arg("-a")
            .arg(ex.join("dummy_amplicon_info.tsv"))
            .status()
            .unwrap();
        assert!(st.success());
    }
    let st = Command::new(env!("CARGO_BIN_EXE_twain"))
        .args(["call", "--derep-dir"])
        .arg(work.join("twostep/derep"))
        .arg("--amplicon-info")
        .arg(ex.join("dummy_amplicon_info.tsv"))
        .arg("--level1-dir")
        .arg(work.join("twostep/l1"))
        .args(["--run-name", "DUMMY", "-o"])
        .arg(work.join("twostep/clusters.txt"))
        .status()
        .unwrap();
    assert!(st.success());

    // Build manifest with sample2 first to also verify deterministic sorting by sample ID
    let manifest = work.join("manifest.tsv");
    fs::write(
        &manifest,
        format!(
            "# dummy manifest\nr1\tr2\n{}\t{}\n{}\t{}\n",
            ex.join("sample2_R1.fastq.gz").display(),
            ex.join("sample2_R2.fastq.gz").display(),
            ex.join("sample1_R1.fastq.gz").display(),
            ex.join("sample1_R2.fastq.gz").display(),
        ),
    )
    .unwrap();

    // Fused one-step at -t 1 and -t 2
    for (dir, t) in [("fused_t1", "1"), ("fused_t2", "2")] {
        let st = Command::new(env!("CARGO_BIN_EXE_twain"))
            .current_dir(work.join(dir))
            .args(["demux", "--manifest"])
            .arg(&manifest)
            .arg("-a")
            .arg(ex.join("dummy_amplicon_info.tsv"))
            .args(["-m", "5", "--filter-min-len", "5", "--level1-dir"])
            .arg(work.join(dir).join("l1"))
            .args(["--run-name", "DUMMY", "-t", t])
            .status()
            .unwrap();
        assert!(st.success());
        // Default fused mode writes no FASTQs and no .derep stores
        assert!(!work.join(dir).join("demultiplexed_fastqs").exists());
    }

    // All 4 evidence Parquet tables match byte-for-byte between two-step, fused -t 1, and fused -t 2
    let p_two = work.join("twostep/l1/pass1=4/run=DUMMY");
    let p_t1 = work.join("fused_t1/l1/pass1=4/run=DUMMY");
    let p_t2 = work.join("fused_t2/l1/pass1=4/run=DUMMY");
    for tbl in ["locus.parquet", "haplotype.parquet", "span.parquet", "disagreement.parquet"] {
        let b_two = fs::read(p_two.join(tbl)).unwrap();
        let b_t1 = fs::read(p_t1.join(tbl)).unwrap();
        let b_t2 = fs::read(p_t2.join(tbl)).unwrap();
        assert_eq!(b_two, b_t1, "{tbl} differs between two-step and fused -t 1");
        assert_eq!(b_t1, b_t2, "{tbl} differs between fused -t 1 and fused -t 2");
    }
    // run.parquet, sample.parquet, and provenance.json match byte-for-byte between -t 1 and -t 2
    for name in ["run.parquet", "sample.parquet", "provenance.json"] {
        assert_eq!(
            fs::read(p_t1.join(name)).unwrap(),
            fs::read(p_t2.join(name)).unwrap(),
            "{name} differs between fused -t 1 and fused -t 2"
        );
    }

    // Verify Level-1 provenance roundtrips from both sidecar provenance.json and run.parquet KV metadata
    let prov_fused = twain::level1::read_provenance(&work.join("fused_t1/l1"), "DUMMY").unwrap().unwrap();
    assert_eq!(prov_fused.command, "demux");
    assert_eq!(prov_fused.source, "fastq_fused");
    assert_eq!(prov_fused.run, "DUMMY");
    assert_eq!(prov_fused.inputs.amplicon_info.name, "dummy_amplicon_info.tsv");
    let dp = prov_fused.params.as_ref().expect("fused demux params");
    assert_eq!(dp.min_len, 5);
    assert_eq!(dp.filter.min_len, 5);
    assert!(!dp.nextseq);
    // Remove sidecar on fused_t2 and confirm fallback to run.parquet KV metadata yields identical provenance
    fs::remove_file(p_t2.join("provenance.json")).unwrap();
    let prov_kv = twain::level1::read_provenance(&work.join("fused_t2/l1"), "DUMMY").unwrap().unwrap();
    assert_eq!(prov_fused, prov_kv);

    // Two-step call --derep-dir --level1-dir records source="derep" and call.provenance.json
    let prov_two = twain::level1::read_provenance(&work.join("twostep/l1"), "DUMMY").unwrap().unwrap();
    assert_eq!(prov_two.command, "call");
    assert_eq!(prov_two.source, "derep");
    assert!(prov_two.params.is_none());
    let call_prov: twain::provenance::CallProvenance =
        serde_json::from_str(&fs::read_to_string(work.join("twostep/call.provenance.json")).unwrap()).unwrap();
    assert_eq!(call_prov.command, "call");
    assert_eq!(call_prov.run, "DUMMY");
    assert_eq!(call_prov.params.mode, "threshold");
    assert_eq!(call_prov.inputs.source, "derep");
    // Per-sample demux provenance was written alongside derep stores without races
    assert!(work.join("twostep/derep/sample1.provenance.json").exists());
    assert!(work.join("twostep/derep/sample2.provenance.json").exists());

    // Verify sample.parquet conservation identities on fused output
    let file = fs::File::open(p_t2.join("sample.parquet")).unwrap();
    let reader = ParquetRecordBatchReaderBuilder::try_new(file).unwrap().build().unwrap();
    let mut rows = 0usize;
    for batch in reader {
        let b = batch.unwrap();
        let u64col = |name: &str| b.column_by_name(name).unwrap().as_any().downcast_ref::<UInt64Array>().unwrap();
        let u32col = |name: &str| b.column_by_name(name).unwrap().as_any().downcast_ref::<UInt32Array>().unwrap();
        let names = b.column_by_name("sample").unwrap().as_any().downcast_ref::<StringArray>().unwrap();
        for i in 0..b.num_rows() {
            rows += 1;
            let s = names.value(i);
            let input = u64col("input_pairs").value(i);
            let d_dimer = u64col("dropped_dimer").value(i);
            let no_dim = u64col("no_dimers").value(i);
            let d_fwd = u64col("dropped_no_fwd_primer").value(i);
            let d_rev = u64col("dropped_no_rev_primer").value(i);
            let d_short = u64col("dropped_short_after_trim").value(i);
            let demuxed = u64col("demuxed_pairs").value(i);
            let f_short = u64col("filter_dropped_short").value(i);
            let f_n = u64col("filter_dropped_n").value(i);
            let f_ee = u64col("filter_dropped_ee").value(i);
            let f_phix = u64col("filter_dropped_phix").value(i);
            let p_in = u64col("pairs_in").value(i);
            let p_merged = u64col("pairs_merged").value(i);
            let p_drop = u64col("pairs_dropped").value(i);
            let p_join = u64col("pairs_joined").value(i);
            let loci = u32col("loci_with_reads").value(i);
            assert!(input > 0, "{s} should have input pairs");
            assert_eq!(input, d_dimer + no_dim, "{s}: input != dropped_dimer + no_dimers");
            assert_eq!(no_dim, d_fwd + d_rev + d_short + demuxed, "{s}: no_dimers conservation");
            assert_eq!(demuxed, f_short + f_n + f_ee + f_phix + p_in, "{s}: filter conservation");
            assert_eq!(p_in, p_merged + p_drop, "{s}: merge conservation");
            assert!(p_join <= p_merged, "{s}: joined > merged");
            assert!(loci <= 2);
        }
    }
    assert_eq!(rows, 2);

    // Verify two-step sample.parquet has NULL demux columns and non-null Pass-1 columns
    let file_two = fs::File::open(p_two.join("sample.parquet")).unwrap();
    let reader_two = ParquetRecordBatchReaderBuilder::try_new(file_two).unwrap().build().unwrap();
    for batch in reader_two {
        let b = batch.unwrap();
        let inp = b.column_by_name("input_pairs").unwrap().as_any().downcast_ref::<UInt64Array>().unwrap();
        assert_eq!(inp.null_count(), b.num_rows());
    }

    fs::remove_dir_all(&work).unwrap();
}
