//! `twain sra-info` on the tiny synthetic archives in `tests/data/sra/` (built by the SRA
//! reader's test-only archive builder).

#![cfg(feature = "native")]

use std::path::Path;
use std::process::Command;

fn sra_info(name: &str) -> std::process::Output {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/data/sra").join(name);
    Command::new(env!("CARGO_BIN_EXE_twain")).arg("sra-info").arg(path).output().unwrap()
}

#[test]
fn prints_meta_as_json() {
    let out = sra_info("paired.sra");
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let json: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        json,
        serde_json::json!({
            "layout": "database",
            "schema": "NCBI:SRA:Illumina:tbl:phred:v2#2",
            "spot_count": 3,
            "first_row_id": 1,
            "read_lengths": [8, 8],
            "quality_column": "ORIGINAL_QUALITY",
            "spot_descriptor": "static",
            "read_filter": "static",
            "blob_checksum": "crc32"
        })
    );
}

#[test]
fn unsupported_file_exits_non_zero_with_the_reason() {
    let out = sra_info("single_end.sra");
    assert!(!out.status.success());
    assert!(out.stdout.is_empty());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("single_end.sra") && err.contains("single-end") && err.contains("ENA FASTQ"), "{err}");
}

#[test]
fn not_an_sra_file() {
    let out = Command::new(env!("CARGO_BIN_EXE_twain")).arg("sra-info").arg(file!()).output().unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("not an SRA (.sra) file"));
}
