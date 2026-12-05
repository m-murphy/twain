//! `twain demux --sra`: CLI behaviour on the committed synthetic archives, and (gated on
//! `TWAIN_SRA_FIXTURE_DIR`, see `scripts/fetch-sra-fixtures.sh`) byte-identity with `-1`/`-2` on
//! the run's ENA FASTQs.

#![cfg(feature = "native")]

use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

fn data(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/data/sra").join(name)
}

fn workdir(name: &str) -> PathBuf {
    let work = std::env::temp_dir().join(format!("twain-sra-demux-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(&work).unwrap();
    work
}

fn twain(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_twain")).args(args).output().unwrap()
}

fn s(p: &Path) -> &str {
    p.to_str().unwrap()
}

/// A one-target panel; the synthetic archives' random reads match nothing, which is fine here.
fn tiny_panel(work: &Path) -> PathBuf {
    let amp = work.join("amp.tsv");
    fs::write(&amp, "target_name\tfwd_primer\trev_primer\nT1\tACGTACGTACGTACGTACGT\tTTTTGGGGCCCCAAAATTTT\n").unwrap();
    amp
}

fn provenance_source(path: &Path) -> String {
    let json: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    json["source"].as_str().unwrap().to_string()
}

#[test]
fn sample_defaults_to_the_file_stem_and_provenance_says_sra() {
    let work = workdir("stem");
    let amp = tiny_panel(&work);
    let (l1, derep) = (work.join("l1"), work.join("derep"));
    let out = twain(&[
        "demux", "--sra", s(&data("paired.sra")), "-a", s(&amp), "--level1-dir", s(&l1), "--run-name", "R",
        "--derep-dir", s(&derep),
    ]);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(derep.join("paired.derep.tsv").exists());
    assert_eq!(provenance_source(&derep.join("paired.provenance.json")), "sra_derep");
    assert_eq!(provenance_source(&l1.join("pass1=5/run=R/provenance.json")), "sra_fused");

    let out = twain(&["demux", "--sra", s(&data("paired.sra")), "--sample", "S7", "-a", s(&amp), "--derep-dir", s(&derep)]);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(derep.join("S7.derep.tsv").exists());
}

#[test]
fn unsupported_sra_names_the_alternative() {
    let work = workdir("unsupported");
    let amp = tiny_panel(&work);
    let out = twain(&["demux", "--sra", s(&data("single_end.sra")), "-a", s(&amp), "--derep-dir", s(&work)]);
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("single_end.sra") && err.contains("single-end") && err.contains("ENA FASTQ"), "{err}");

    let out = twain(&["demux", "--sra", s(&amp), "-a", s(&amp), "--derep-dir", s(&work)]);
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(!out.status.success() && err.contains("not an SRA (.sra) file"), "{err}");

    let missing = work.join("no_such_run.sra");
    let out = twain(&["demux", "--sra", s(&missing), "-a", s(&amp), "--derep-dir", s(&work)]);
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(!out.status.success() && err.matches("no_such_run.sra").count() == 1, "{err}");
}

#[test]
fn sra_conflicts_with_fastq_and_manifest_inputs() {
    for extra in [&["-1", "a_R1.fq", "-2", "a_R2.fq"][..], &["--manifest", "m.tsv"]] {
        let mut args = vec!["demux", "--sra", "x.sra", "-a", "amp.tsv", "--derep-dir", "d"];
        args.extend(extra);
        let out = twain(&args);
        assert!(!out.status.success());
        assert!(String::from_utf8_lossy(&out.stderr).contains("cannot be used with"));
    }
    let out = twain(&["demux", "-1", "a_R1.fq", "-2", "a_R2.fq", "--sample", "S", "-a", "amp.tsv", "--derep-dir", "d"]);
    assert!(!out.status.success());
}

// ---- golden: `--sra` vs `-1`/`-2` on ENA FASTQs ----------------------------------------------

/// MAD4HatTeR D1 + R1 + R2 pools, the panel the fixture run was sequenced with.
fn mad4hatter_panel(work: &Path) -> PathBuf {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("panel");
    let mut tsv = String::new();
    for (i, pool) in ["D1.1", "R1.2", "R2.1"].iter().enumerate() {
        let text = fs::read_to_string(root.join(pool).join(format!("{pool}_amplicon_info.tsv"))).unwrap();
        tsv.extend(text.lines().skip(usize::from(i > 0)).map(|l| format!("{l}\n")));
    }
    let path = work.join("mad4hatter_amplicon_info.tsv");
    fs::write(&path, tsv).unwrap();
    path
}

fn files(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for e in fs::read_dir(dir).unwrap() {
        let p = e.unwrap().path();
        if p.is_dir() {
            out.extend(files(&p).into_iter().map(|f| Path::new(p.file_name().unwrap()).join(f)));
        } else {
            out.push(PathBuf::from(p.file_name().unwrap()));
        }
    }
    out.sort();
    out
}

type ParquetContent = (Vec<arrow_array::RecordBatch>, Option<Vec<(String, Option<String>)>>);

/// Rows and key-value metadata of a Parquet file, with the provenance source normalised.
fn parquet_content(path: &Path) -> ParquetContent {
    let b = ParquetRecordBatchReaderBuilder::try_new(fs::File::open(path).unwrap()).unwrap();
    let kv = b.metadata().file_metadata().key_value_metadata().map(|kv| {
        kv.iter().map(|e| (e.key.clone(), e.value.as_ref().map(|v| v.replace("\"sra_fused\"", "\"fastq_fused\"")))).collect()
    });
    (b.build().unwrap().map(Result::unwrap).collect(), kv)
}

#[cfg(unix)]
#[test]
#[ignore = "needs TWAIN_SRA_FIXTURE_DIR"]
fn sra_and_ena_fastq_give_identical_outputs() {
    golden_demux("SRR33216516", mad4hatter_panel, 1_000_000);
}

/// The 2020 layout: per-row spot descriptor (mates of 35..251 bases), `QUALITY`, CRC-32 blobs.
#[cfg(unix)]
#[test]
#[ignore = "needs TWAIN_SRA_FIXTURE_DIR"]
fn sra_and_ena_fastq_give_identical_outputs_2020() {
    golden_demux("SRR11867614", srr11867614_panel, 5_000);
}

/// A 2025 MAD4HatTeR run (same study as SRR33216516) whose READ blobs are in legacy v1 framing.
/// Few of its reads start with a panel primer (R2s carry 5 leading non-primer bases), so the
/// derep store is small (~2.5 KB); `sra::tests::fixture_v1_framing_stream_equals_ena_fastq` checks
/// every spot against ENA.
#[cfg(unix)]
#[test]
#[ignore = "needs TWAIN_SRA_FIXTURE_DIR"]
fn sra_and_ena_fastq_give_identical_outputs_v1_framing() {
    golden_demux("SRR33216370", mad4hatter_panel, 2_000);
}

/// SRR11867614's reads are primer-trimmed and match no bundled panel, so this panel's "primers"
/// are the run's most common distinct R1/R2 20-mer read starts. That's enough to drive the whole
/// pipeline (matching, trimming, derep, Pass 1) over real per-row-length reads.
fn srr11867614_panel(work: &Path) -> PathBuf {
    let pairs = [
        ("TATATGTATTTACCATTATC", "CAGTATATCCTCCACATATC"),
        ("TGTTGTAACTGCACGAAAAT", "GAACAAGTCTGCGACGTTTT"),
        ("GTTCTAGACAATATAACATT", "GTTACAACATATGTGAATGA"),
        ("ATATATATGTTTAATCACAT", "GTATTTATGTATTTCTTTTC"),
    ];
    let mut tsv = String::from("target_name\tfwd_primer\trev_primer\n");
    for (i, (f, r)) in pairs.iter().enumerate() {
        tsv.push_str(&format!("T{}\t{f}\t{r}\n", i + 1));
    }
    let path = work.join("srr11867614_amplicon_info.tsv");
    fs::write(&path, tsv).unwrap();
    path
}

/// `demux --sra` on the fixture run vs `-1/-2` on its ENA FASTQs.
#[cfg(unix)]
fn golden_demux(acc: &str, panel: fn(&Path) -> PathBuf, min_derep_bytes: u64) {
    let Ok(dir) = std::env::var("TWAIN_SRA_FIXTURE_DIR") else {
        eprintln!("TWAIN_SRA_FIXTURE_DIR not set; skipping");
        return;
    };
    let fixtures = Path::new(&dir);
    let work = workdir(&format!("golden-{acc}"));
    let amp = panel(&work);
    // `-1/-2` names the sample from `<sample>_R1`; link ENA's `_1`/`_2` files under that pattern.
    for m in [1, 2] {
        std::os::unix::fs::symlink(fixtures.join(format!("{acc}_{m}.fastq.gz")), work.join(format!("{acc}_R{m}.fastq.gz")))
            .unwrap();
    }
    let run = |label: &str, input: &[&str]| {
        let (l1, derep) = (work.join(format!("{label}_l1")), work.join(format!("{label}_derep")));
        let mut args = vec!["demux"];
        args.extend(input);
        args.extend(["-a", s(&amp), "--level1-dir", s(&l1), "--run-name", "R", "--derep-dir", s(&derep)]);
        let out = twain(&args);
        assert!(out.status.success(), "{label}: {}", String::from_utf8_lossy(&out.stderr));
        (l1, derep)
    };
    let (r1, r2) = (work.join(format!("{acc}_R1.fastq.gz")), work.join(format!("{acc}_R2.fastq.gz")));
    let (fq_l1, fq_derep) = run("fastq", &["-1", s(&r1), "-2", s(&r2)]);
    let sra = fixtures.join(format!("{acc}.sra"));
    let (sra_l1, sra_derep) = run("sra", &["--sra", s(&sra)]);

    for (fq, sr) in [(&fq_l1, &sra_l1), (&fq_derep, &sra_derep)] {
        let names = files(fq);
        assert_eq!(names, files(sr));
        for name in names {
            let (a, b) = (fs::read(fq.join(&name)).unwrap(), fs::read(sr.join(&name)).unwrap());
            let file = name.file_name().unwrap().to_str().unwrap();
            if file == "run.parquet" {
                assert_eq!(parquet_content(&fq.join(&name)), parquet_content(&sr.join(&name)), "{name:?}");
            } else if file.ends_with("provenance.json") {
                let b = String::from_utf8(b).unwrap().replace("\"sra_fused\"", "\"fastq_fused\"");
                let b = b.replace("\"sra_derep\"", "\"fastq_derep\"");
                assert_eq!(String::from_utf8(a).unwrap(), b, "{name:?}");
            } else {
                assert!(a == b, "{name:?} differs");
            }
        }
    }
    let bin = fs::metadata(sra_derep.join(format!("{acc}.derep.bin"))).unwrap().len();
    assert!(bin > min_derep_bytes, "the panel should match the run's reads ({bin}-byte derep store)");
    eprintln!("{acc}: --sra and -1/-2 outputs identical ({bin}-byte derep store)");
}
