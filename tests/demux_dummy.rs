//! End-to-end checks of `twain demux` on the pipeline's small cutadapt test samples
//! (`tests/v1_fixtures/cutadapt_examples`: 8-bp primers, 11 pairs per sample, `-m 5`).

#![cfg(feature = "native")]

use arrow_array::{Array, BooleanArray, RecordBatch, StringArray, UInt32Array, UInt64Array};
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn example_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/v1_fixtures/cutadapt_examples")
}

fn read_batches(path: &Path) -> Vec<RecordBatch> {
    let file = fs::File::open(path).unwrap();
    ParquetRecordBatchReaderBuilder::try_new(file).unwrap().build().unwrap().map(|b| b.unwrap()).collect()
}

fn u64_at(b: &RecordBatch, name: &str, i: usize) -> u64 {
    b.column_by_name(name).unwrap().as_any().downcast_ref::<UInt64Array>().unwrap().value(i)
}

fn str_at(b: &RecordBatch, name: &str, i: usize) -> String {
    b.column_by_name(name).unwrap().as_any().downcast_ref::<StringArray>().unwrap().value(i).to_string()
}

const DEMUX_COLS: [&str; 11] = [
    "input_pairs",
    "dropped_no_fwd_primer",
    "dropped_no_rev_primer",
    "dropped_mismatched_primers",
    "dropped_ambiguous_primer",
    "dropped_primer_dimer",
    "demuxed_pairs",
    "trimmed_readthrough",
    "dropped_short",
    "dropped_phix",
    "filtered_pairs",
];

const PASS1_COLS: [&str; 7] = [
    "pairs_in",
    "pairs_merged",
    "pairs_joined",
    "pairs_dropped_short",
    "pairs_dropped_overlap",
    "pairs_dropped_n",
    "pairs_dropped_ee",
];

/// Asserts both §C2 identities, `filtered_pairs == pairs_in` and the §C3 identity for one row.
fn assert_identities(b: &RecordBatch, i: usize) {
    let c = |n: &str| u64_at(b, n, i);
    let s = str_at(b, "sample", i);
    assert_eq!(
        c("input_pairs"),
        c("dropped_no_fwd_primer")
            + c("dropped_no_rev_primer")
            + c("dropped_mismatched_primers")
            + c("dropped_ambiguous_primer")
            + c("dropped_primer_dimer")
            + c("demuxed_pairs"),
        "{s}: demux identity"
    );
    assert_eq!(c("demuxed_pairs"), c("dropped_short") + c("dropped_phix") + c("filtered_pairs"), "{s}: filter identity");
    assert!(c("trimmed_readthrough") <= c("demuxed_pairs"));
    assert_eq!(c("filtered_pairs"), c("pairs_in"), "{s}: demux and Pass 1 join");
    assert_eq!(c("pairs_in"), PASS1_COLS[1..].iter().map(|n| c(n)).sum::<u64>(), "{s}: Pass-1 identity");
}

fn manifest(work: &Path) -> PathBuf {
    let ex = example_dir();
    let manifest = work.join("manifest.tsv");
    // sample2 first, to also check that samples are sorted by ID.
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
    manifest
}

/// Exact funnel for each fixture sample. Both samples hold the same 11 pairs (sample2's
/// `amp2_ok` R1 is 3 bases shorter), so the counters agree:
///
/// - `primer_fwd_primer_mismatch` (ACGTAAAT, 2 mismatches) and `adapter_dimer`: no forward primer;
/// - `cross_target` (AMP1 forward, AMP2 reverse): mismatched primers;
/// - `short_read` (3 insert bases left on R1): short;
/// - kept (7): `amp1_ok`, `amp2_ok`, `amp2_1error` (1 forward mismatch), `rev_primer_mismatch`
///   (1 reverse mismatch), `short_read2` (9 bases), `low_qual_tail` (Q0 tail trimmed to 5 bases)
///   and `amp1_polyG_tail` (kept whole: the headers start with the read name, so `auto` finds no
///   instrument, the reads show no 2-colour signal, and the 4-colour trim keeps the Q34 Gs).
///
/// No read runs into the opposite primer and there is no phiX.
#[test]
fn dummy_sample_counters() {
    let ex = example_dir();
    let work = std::env::temp_dir().join(format!("twain-demux-dummy-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(&work).unwrap();
    let manifest = manifest(&work);
    let st = Command::new(env!("CARGO_BIN_EXE_twain"))
        .args(["demux", "-m", "5", "--manifest"])
        .arg(&manifest)
        .arg("-a")
        .arg(ex.join("dummy_amplicon_info.tsv"))
        .arg("--level1-dir")
        .arg(work.join("l1"))
        .args(["--run-name", "DUMMY"])
        .status()
        .unwrap();
    assert!(st.success());

    let part = work.join(format!("l1/pass1={}/run=DUMMY", twain::call::PASS1_VERSION));
    let batches = read_batches(&part.join("sample.parquet"));
    let mut seen = Vec::new();
    for b in &batches {
        for i in 0..b.num_rows() {
            let s = str_at(b, "sample", i);
            let got: Vec<u64> = DEMUX_COLS.iter().map(|n| u64_at(b, n, i)).collect();
            assert_eq!(got, [11, 2, 0, 1, 0, 0, 8, 0, 1, 0, 7], "{s}: {DEMUX_COLS:?}");
            assert_identities(b, i);
            // The fixture's headers start with the read name, so auto falls back to read content.
            let nextseq = b.column_by_name("nextseq_used").unwrap().as_any().downcast_ref::<BooleanArray>().unwrap();
            assert_eq!((nextseq.value(i), str_at(b, "chemistry_source", i).as_str()), (false, "default"), "{s}");
            assert!(b.column_by_name("sequencing_run").unwrap().is_null(i));
            seen.push(s);
        }
    }
    assert_eq!(seen, ["sample1", "sample2"]);
    fs::remove_dir_all(&work).unwrap();
}

#[test]
fn fused_manifest_matches_twostep_and_records_sample_funnel() {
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
            .args(["demux", "-m", "5", "--derep-dir"])
            .arg(work.join("twostep/derep"))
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
    // demux writes nothing but the stores and their provenance: no FASTQs, no summaries.
    let mut written: Vec<String> =
        fs::read_dir(&work).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    written.sort();
    assert_eq!(written, ["fused_t1", "fused_t2", "twostep"]);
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

    let manifest = manifest(&work);
    for (dir, t) in [("fused_t1", "1"), ("fused_t2", "2")] {
        let st = Command::new(env!("CARGO_BIN_EXE_twain"))
            .current_dir(work.join(dir))
            .args(["demux", "--manifest"])
            .arg(&manifest)
            .arg("-a")
            .arg(ex.join("dummy_amplicon_info.tsv"))
            .args(["-m", "5", "--level1-dir"])
            .arg(work.join(dir).join("l1"))
            .args(["--run-name", "DUMMY", "-t", t])
            .status()
            .unwrap();
        assert!(st.success());
    }

    // All 4 evidence Parquet tables match byte-for-byte between two-step, fused -t 1, and fused -t 2
    let part = format!("l1/pass1={}/run=DUMMY", twain::call::PASS1_VERSION);
    assert_eq!(twain::call::PASS1_VERSION, "5");
    let p_two = work.join("twostep").join(&part);
    let p_t1 = work.join("fused_t1").join(&part);
    let p_t2 = work.join("fused_t2").join(&part);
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

    // Level-1 provenance roundtrips from both the provenance.json sidecar and run.parquet metadata
    let prov_fused = twain::level1::read_provenance(&work.join("fused_t1/l1"), "DUMMY").unwrap().unwrap();
    assert_eq!(prov_fused.schema_version, 2);
    assert_eq!(prov_fused.command, "demux");
    assert_eq!(prov_fused.source, "fastq_fused");
    assert_eq!(prov_fused.run, "DUMMY");
    assert_eq!(prov_fused.inputs.amplicon_info.name, "dummy_amplicon_info.tsv");
    let dp = prov_fused.params.as_ref().expect("fused demux params");
    assert_eq!(dp.chemistry, "auto");
    assert_eq!(dp.primer_errors, 1.0);
    assert_eq!(dp.min_len, 5);
    assert_eq!(dp.quality, 20);
    assert!(dp.rm_phix);
    assert_eq!(prov_fused.pass1.as_ref().expect("fused Pass-1 params").max_ee, 3.0);
    fs::remove_file(p_t2.join("provenance.json")).unwrap();
    let prov_kv = twain::level1::read_provenance(&work.join("fused_t2/l1"), "DUMMY").unwrap().unwrap();
    assert_eq!(prov_fused, prov_kv);

    // Two-step call --derep-dir --level1-dir: source "derep", no demux params, Pass-1 params.
    let prov_two = twain::level1::read_provenance(&work.join("twostep/l1"), "DUMMY").unwrap().unwrap();
    assert_eq!(prov_two.command, "call");
    assert_eq!(prov_two.source, "derep");
    assert!(prov_two.params.is_none());
    assert_eq!(prov_two.pass1.as_ref().expect("call Pass-1 params").max_ee, 3.0);
    let call_prov: twain::provenance::CallProvenance =
        serde_json::from_str(&fs::read_to_string(work.join("twostep/call.provenance.json")).unwrap()).unwrap();
    assert_eq!(call_prov.command, "call");
    assert_eq!(call_prov.run, "DUMMY");
    assert_eq!(call_prov.params.mode, "threshold");
    assert_eq!(call_prov.inputs.source, "derep");
    // Per-sample demux provenance next to the stores: demux params, no Pass 1.
    for s in ["sample1", "sample2"] {
        let p: twain::provenance::Level1Provenance = serde_json::from_str(
            &fs::read_to_string(work.join(format!("twostep/derep/{s}.provenance.json"))).unwrap(),
        )
        .unwrap();
        assert_eq!(p.source, "fastq_derep");
        assert_eq!(p.params.as_ref().unwrap().min_len, 5);
        assert!(p.pass1.is_none());
    }

    // Fused sample.parquet: identities hold for both samples.
    let mut rows = 0;
    for b in read_batches(&p_t2.join("sample.parquet")) {
        for i in 0..b.num_rows() {
            rows += 1;
            assert!(u64_at(&b, "input_pairs", i) > 0);
            assert_identities(&b, i);
            let loci = b.column_by_name("loci_with_reads").unwrap().as_any().downcast_ref::<UInt32Array>().unwrap();
            assert!(loci.value(i) <= 2);
        }
    }
    assert_eq!(rows, 2);

    // Two-step sample.parquet: demux and chemistry columns null, Pass-1 columns filled.
    for b in read_batches(&p_two.join("sample.parquet")) {
        for name in DEMUX_COLS.iter().chain(&["nextseq_used", "chemistry_source", "platform", "multiple_runs_in_file"]) {
            assert_eq!(b.column_by_name(name).unwrap().null_count(), b.num_rows(), "{name}");
        }
        for i in 0..b.num_rows() {
            let c = |n: &str| u64_at(&b, n, i);
            assert_eq!(c("pairs_in"), PASS1_COLS[1..].iter().map(|n| c(n)).sum::<u64>(), "two-step Pass-1 identity");
        }
    }

    fs::remove_dir_all(&work).unwrap();
}
