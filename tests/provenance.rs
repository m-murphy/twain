//! End-to-end integration tests for deterministic provenance across `demux`, Level-1 Parquet,
//! `db-bundle`, `db-build`, `db-merge`, `calibrate-run`, `call`, and `annotate`.

#![cfg(feature = "native")]

use std::fs;
use std::path::Path;
use std::process::Command;
use twain::provenance::{AnnotateProvenance, CallProvenance, FileDigest, Level1Provenance};

fn twain_bin() -> &'static str {
    env!("CARGO_BIN_EXE_twain")
}

fn revcomp(s: &str) -> String {
    s.bytes()
        .rev()
        .map(|b| match b {
            b'A' => 'T',
            b'C' => 'G',
            b'G' => 'C',
            b'T' => 'A',
            c => c as char,
        })
        .collect()
}

fn write_synthetic_fastq(
    dir: &Path,
    sample: &str,
    fwd_primer: &str,
    rev_primer: &str,
    insert: &str,
    copies: usize,
) -> (std::path::PathBuf, std::path::PathBuf) {
    let r1_seq = format!("{fwd_primer}{}", &insert[..50]);
    let r2_insert_rc = revcomp(&insert[20..]);
    let r2_seq = format!("{rev_primer}{r2_insert_rc}");
    let q1 = "I".repeat(r1_seq.len());
    let q2 = "I".repeat(r2_seq.len());
    let mut r1 = String::new();
    let mut r2 = String::new();
    for i in 0..copies {
        r1.push_str(&format!("@read_{i}/1\n{r1_seq}\n+\n{q1}\n"));
        r2.push_str(&format!("@read_{i}/2\n{r2_seq}\n+\n{q2}\n"));
    }
    let p1 = dir.join(format!("{sample}_R1.fastq"));
    let p2 = dir.join(format!("{sample}_R2.fastq"));
    fs::write(&p1, r1).unwrap();
    fs::write(&p2, r2).unwrap();
    (p1, p2)
}

#[test]
fn end_to_end_provenance_is_complete_and_deterministic() {
    let work = std::env::temp_dir().join(format!("twain-prov-e2e-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(&work).unwrap();

    let fwd_primer = "ACGTACGTACGT";
    let rev_primer = "TGCATGCATGCA";
    // 70bp insert -> F takes [0..50], R(rc) takes [20..70] -> 30bp exact overlap. The ASV is the
    // full insert; the reference is pre-trimmed by 1 bp at each end (MAD4HatTeR geometry).
    let insert_full = "GCTGACTGACTGACGTACGTTTAGCCATGACGTTAGCAGTCCATGGATCAAGTCCATGCGATCGATCGAT";
    let insert_trimmed = &insert_full[1..insert_full.len() - 1];

    let amp_info = work.join("amplicon_info.tsv");
    fs::write(
        &amp_info,
        format!(
            "chrom\tinsert_start\tinsert_end\ttarget_name\tfwd_primer\trev_primer\tpool\n\
             chr1\t1000\t1070\tLOC1\t{fwd_primer}\t{rev_primer}\t1A\n"
        ),
    )
    .unwrap();
    let ref_fa = work.join("reference.fasta");
    fs::write(&ref_fa, format!(">LOC1\n{insert_trimmed}\n")).unwrap();
    let trf_fa = work.join("reference.trf.mask");
    let trf_masked = format!("{}NNN{}", &insert_trimmed[..10], &insert_trimmed[13..]);
    fs::write(&trf_fa, format!(">LOC1\n{trf_masked}\n")).unwrap();
    let densities = work.join("densities.tsv");
    fs::write(&densities, "sample\tdensity\nsample1\t1000\nsample2\t500\n").unwrap();

    let (s1_r1, s1_r2) = write_synthetic_fastq(&work, "sample1", fwd_primer, rev_primer, insert_full, 120);
    let (s2_r1, s2_r2) = write_synthetic_fastq(&work, "sample2", fwd_primer, rev_primer, insert_full, 120);

    // 1. Fused demux -> Level-1 Parquet
    let manifest = work.join("manifest.tsv");
    fs::write(
        &manifest,
        format!(
            "r1\tr2\tsample_id\n{}\t{}\tsample1\n{}\t{}\tsample2\n",
            s1_r1.display(),
            s1_r2.display(),
            s2_r1.display(),
            s2_r2.display(),
        ),
    )
    .unwrap();
    let l1_dir = work.join("l1");
    let st = Command::new(twain_bin())
        .args(["demux", "--manifest"])
        .arg(&manifest)
        .arg("-a")
        .arg(&amp_info)
        .arg("--reference")
        .arg(&ref_fa)
        .args([
            "-m",
            "20",
            "-q",
            "15",
            "--chemistry",
            "2colour",
            "--max-ee",
            "4",
            "--level1-dir",
        ])
        .arg(&l1_dir)
        .args(["--run-name", "R_PROV", "-t", "2"])
        .status()
        .unwrap();
    assert!(st.success());

    let l1_prov: Level1Provenance = twain::level1::read_provenance(&l1_dir, "R_PROV").unwrap().unwrap();
    assert_eq!(l1_prov.schema_version, 2);
    assert_eq!(l1_prov.command, "demux");
    assert_eq!(l1_prov.source, "fastq_fused");
    assert_eq!(l1_prov.run, "R_PROV");
    assert_eq!(l1_prov.twain.version, env!("CARGO_PKG_VERSION"));
    assert_eq!(l1_prov.twain.pass1_version.as_deref(), Some(twain::call::PASS1_VERSION));
    assert_eq!(l1_prov.inputs.amplicon_info, FileDigest::from_path(&amp_info).unwrap());
    assert_eq!(l1_prov.inputs.reference, Some(FileDigest::from_path(&ref_fa).unwrap()));
    assert_eq!(l1_prov.twain.pass1_version.as_deref(), Some("5"));
    let dp = l1_prov.params.as_ref().unwrap();
    assert_eq!(dp.chemistry, "2colour");
    assert_eq!(dp.primer_errors, 1.0);
    assert_eq!(dp.min_len, 20);
    assert_eq!(dp.quality, 15);
    assert!(dp.rm_phix);
    assert_eq!(l1_prov.pass1.as_ref().unwrap().max_ee, 4.0);

    // 2. db-bundle + db-merge + db-build headers include min_locus_pairs and bundle_hashes
    let bundle_path = work.join("r_prov.bundle.tsv");
    let st = Command::new(twain_bin())
        .args(["db-bundle", "--level1-dir"])
        .arg(&l1_dir)
        .args(["--runs", "R_PROV", "--min-locus-pairs", "50", "--major-pairs", "50", "-o"])
        .arg(&bundle_path)
        .status()
        .unwrap();
    assert!(st.success());
    let bundle_text = fs::read_to_string(&bundle_path).unwrap();
    let bundle_hash = bundle_text
        .lines()
        .find_map(|l| l.strip_prefix("# content_hash: "))
        .unwrap()
        .to_string();

    let db_merged = work.join("db_merged.tsv");
    let st = Command::new(twain_bin())
        .args(["db-merge", "--group"])
        .arg(&bundle_path)
        .arg("-o")
        .arg(&db_merged)
        .status()
        .unwrap();
    assert!(st.success());
    let db_merged_text = fs::read_to_string(&db_merged).unwrap();
    assert!(db_merged_text.contains("min_locus_pairs=50"));
    assert!(db_merged_text.contains(&format!("# bundle_hashes: {bundle_hash}")));
    assert!(db_merged_text.contains("LOC1\t"));
    let db_hash = db_merged_text
        .lines()
        .find_map(|l| l.strip_prefix("# content_hash: "))
        .unwrap()
        .to_string();

    let db_direct = work.join("db_direct.tsv");
    let st = Command::new(twain_bin())
        .args(["db-build", "--level1-dir"])
        .arg(&l1_dir)
        .args(["--runs", "R_PROV", "--min-locus-pairs", "50", "--major-pairs", "50", "-o"])
        .arg(&db_direct)
        .status()
        .unwrap();
    assert!(st.success());
    assert!(fs::read_to_string(&db_direct).unwrap().contains("min_locus_pairs=50"));

    // 3. calibrate-run + call --model --calibration --db --densities --contamination (at -t 1 and -t 2)
    let cal_path = work.join("calibration.tsv");
    let st = Command::new(twain_bin())
        .args(["calibrate-run", "--from-level1"])
        .arg(&l1_dir)
        .args(["--run-name", "R_PROV", "--min-parent", "25", "-o"])
        .arg(&cal_path)
        .status()
        .unwrap();
    assert!(st.success());
    let cal_hash = fs::read_to_string(&cal_path)
        .unwrap()
        .lines()
        .find_map(|l| l.strip_prefix("# content_hash: "))
        .unwrap()
        .to_string();

    let call1_dir = work.join("call_t1");
    let call2_dir = work.join("call_t2");
    fs::create_dir_all(&call1_dir).unwrap();
    fs::create_dir_all(&call2_dir).unwrap();
    for (dir, threads, sample_order) in [
        (&call1_dir, "1", ["sample2", "sample1"]),
        (&call2_dir, "2", ["sample1", "sample2"]),
    ] {
        let st = Command::new(twain_bin())
            .args(["call", "--from-level1"])
            .arg(&l1_dir)
            .args(["--run-name", "R_PROV", "--amplicon-info"])
            .arg(&amp_info)
            .arg("--reference")
            .arg(&ref_fa)
            .args(["--model", "--log10p", "4.5", "--kappa", "0.15", "--min-reads", "3", "--calibration"])
            .arg(&cal_path)
            .arg("--db")
            .arg(&db_merged)
            .args(["--db-weight", "2.0", "--densities"])
            .arg(&densities)
            .args([
                "--contamination",
                "--plate-match",
                "--sample",
                sample_order[0],
                "--sample",
                sample_order[1],
                "-t",
                threads,
                "-o",
            ])
            .arg(dir.join("dada2.clusters.txt"))
            .status()
            .unwrap();
        assert!(st.success());
    }

    // Strict determinism: -t 1 vs -t 2 and reversed --sample order produce byte-identical provenance!
    let prov1_text = fs::read_to_string(call1_dir.join("call.provenance.json")).unwrap();
    let prov2_text = fs::read_to_string(call2_dir.join("call.provenance.json")).unwrap();
    assert_eq!(prov1_text, prov2_text);
    // No absolute temp path leaks into provenance
    assert!(!prov1_text.contains(&work.display().to_string()));

    let call_prov: CallProvenance = serde_json::from_str(&prov1_text).unwrap();
    assert_eq!(call_prov.schema_version, 2);
    assert_eq!(call_prov.command, "call");
    assert_eq!(call_prov.run, "R_PROV");
    assert_eq!(call_prov.inputs.source, "level1");
    assert_eq!(call_prov.inputs.samples_filter, Some(vec!["sample1".into(), "sample2".into()]));
    assert_eq!(call_prov.inputs.densities, Some(FileDigest::from_path(&densities).unwrap()));
    let cal_ref = call_prov.inputs.calibration.as_ref().unwrap();
    assert!(cal_ref.pinned);
    assert!(cal_ref.leave_one_out);
    assert_eq!(cal_ref.content_hash, cal_hash);
    assert_eq!(cal_ref.min_parent, 25);
    assert_eq!(cal_ref.samples, 2);
    let db_ref = call_prov.inputs.db.as_ref().unwrap();
    assert_eq!(db_ref.name, "db_merged.tsv");
    assert_eq!(db_ref.content_hash, db_hash);
    assert_eq!(call_prov.params.mode, "model");
    assert_eq!(call_prov.params.min_reads, 3);
    let mp = call_prov.params.model.as_ref().unwrap();
    assert_eq!(mp.log10p, 4.5);
    assert_eq!(mp.db_weight, 2.0);
    assert_eq!(mp.jackpot.as_ref().unwrap().kappa, 0.15);
    assert!(call_prov.params.contamination.as_ref().unwrap().plate_match);

    // Verify no `#` header comments leaked into rectangular call TSVs (R11)
    for tsv in ["dada2.clusters.txt", "calls.tsv", "samples.tsv", "candidates.tsv", "genomes.tsv", "flags.tsv"] {
        let first = fs::read_to_string(call1_dir.join(tsv)).unwrap().lines().next().unwrap().to_string();
        assert!(!first.starts_with('#'), "{tsv} unexpectedly starts with '#'");
    }

    // 4. annotate (with masking and without masking) writes annotate.provenance.json without touching TSVs
    let ann_masked = work.join("ann_masked");
    let st = Command::new(twain_bin())
        .args(["annotate", "--clusters"])
        .arg(call1_dir.join("dada2.clusters.txt"))
        .arg("--reference")
        .arg(&ref_fa)
        .arg("--amplicon-info")
        .arg(&amp_info)
        .arg("--trf-mask")
        .arg(&trf_fa)
        .args(["--alignment-threshold", "10", "--homopolymer-threshold", "6", "-o"])
        .arg(&ann_masked)
        .status()
        .unwrap();
    assert!(st.success());
    let ann_prov: AnnotateProvenance =
        serde_json::from_str(&fs::read_to_string(ann_masked.join("annotate.provenance.json")).unwrap()).unwrap();
    assert_eq!(ann_prov.command, "annotate");
    assert_eq!(ann_prov.inputs.clusters, FileDigest::from_path(&call1_dir.join("dada2.clusters.txt")).unwrap());
    assert_eq!(ann_prov.inputs.trf_mask, Some(FileDigest::from_path(&trf_fa).unwrap()));
    assert!(ann_prov.params.masking);
    assert_eq!(ann_prov.params.homopolymer_threshold, Some(6));
    assert_eq!(ann_prov.params.alignment_threshold, 10.0);
    assert!(ann_prov.params.collapse);
    for tsv in ["allele_data.txt", "allele_data_collapsed.txt", "masked.alignments.txt"] {
        let first = fs::read_to_string(ann_masked.join(tsv)).unwrap().lines().next().unwrap().to_string();
        assert!(!first.starts_with('#'), "{tsv} unexpectedly starts with '#'");
    }

    let ann_unmasked = work.join("ann_unmasked");
    let st = Command::new(twain_bin())
        .args(["annotate", "--clusters"])
        .arg(call1_dir.join("dada2.clusters.txt"))
        .arg("--reference")
        .arg(&ref_fa)
        .arg("--amplicon-info")
        .arg(&amp_info)
        .arg("--trf-mask")
        .arg(&trf_fa)
        .args(["--no-masking", "--no-collapse", "--alignment-threshold", "10", "-o"])
        .arg(&ann_unmasked)
        .status()
        .unwrap();
    assert!(st.success());
    let ann_unmasked_prov: AnnotateProvenance =
        serde_json::from_str(&fs::read_to_string(ann_unmasked.join("annotate.provenance.json")).unwrap()).unwrap();
    assert!(!ann_unmasked_prov.params.masking);
    assert!(!ann_unmasked_prov.params.collapse);
    assert_eq!(ann_unmasked_prov.params.homopolymer_threshold, None);
    assert_eq!(ann_unmasked_prov.inputs.trf_mask, None);

    // The dominant ASV is the full 70 bp insert; aligned to the pre-trimmed reference it is
    // reference-identical, so its pseudo-CIGAR is `.` (no spurious terminal indels).
    // allele_data: sample_name target_name asv pseudocigar_unmasked ...
    let allele_data = fs::read_to_string(ann_unmasked.join("allele_data.txt")).unwrap();
    let rows: Vec<Vec<&str>> = allele_data.lines().skip(1).map(|l| l.split('\t').collect()).collect();
    assert!(!rows.is_empty());
    for s in ["sample1", "sample2"] {
        let row = rows.iter().find(|f| f[0] == s && f[2] == insert_full).unwrap_or_else(|| panic!("{s}: no full-insert ASV"));
        assert_eq!(row[3], ".", "{s}: pseudo-CIGAR of the full-insert ASV");
    }

    fs::remove_dir_all(&work).unwrap();
}
