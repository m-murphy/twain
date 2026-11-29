//! End-to-end check of `teaparty demux` on the pipeline's small cutadapt test sample: the same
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
    let work = std::env::temp_dir().join(format!("teaparty-demux-dummy-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(&work).unwrap();

    let status = Command::new(env!("CARGO_BIN_EXE_teaparty"))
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
