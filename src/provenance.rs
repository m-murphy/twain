//! Strictly deterministic runtime provenance for `twain` outputs (R7 & R10).
//!
//! Records resolved effective parameters (defaults + overrides), `twain` build metadata (version,
//! git SHA, `pass1_version`), and `fnv1a64` content digests of pinned inputs — omitting volatile
//! environment details (timestamps, hostnames, absolute paths, `--threads`) so identical semantic
//! runs always produce byte-identical provenance records.

use crate::contam;
use crate::pass2;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

/// 2: native preprocessing (`pass1=5`): demux params lose the cutadapt/filterAndTrim fields and
/// gain `chemistry`, `primer_errors`, `rm_phix`; Pass-1 `max_ee` moves to its own `pass1` block.
pub const PROVENANCE_SCHEMA_VERSION: u32 = 2;
/// 2: expanded marker table (`crt` PPQ, `arps10:128`, `coronin`, `ubp1`, `aat1`), curated clinical
/// catalog, and baseline-normalized `sensitive_effect` / `sensitive_mhap` columns on AA tables.
pub const MARKERS_SCHEMA_VERSION: u32 = 2;
pub const PARQUET_PROVENANCE_KEY: &str = "twain.provenance";

const FNV1A64_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
const FNV1A64_PRIME: u64 = 0x0000_0100_0000_01b3;

/// Streaming 64-bit FNV-1a hasher (matches `db.rs` and `pass2.rs` `content_hash`).
pub struct Fnv1a64 {
    state: u64,
}

impl Default for Fnv1a64 {
    fn default() -> Self {
        Self::new()
    }
}

impl Fnv1a64 {
    pub fn new() -> Self {
        Self { state: FNV1A64_OFFSET }
    }

    pub fn update(&mut self, bytes: &[u8]) {
        let mut h = self.state;
        for &b in bytes {
            h ^= b as u64;
            h = h.wrapping_mul(FNV1A64_PRIME);
        }
        self.state = h;
    }

    pub fn finish(&self) -> u64 {
        self.state
    }

    pub fn finish_hex(&self) -> String {
        format!("{:016x}", self.state)
    }
}

/// 64-bit FNV-1a hash over an in-memory byte slice.
pub fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut h = Fnv1a64::new();
    h.update(bytes);
    h.finish()
}

/// 16-character lowercase hex FNV-1a64 digest over an in-memory byte slice.
pub fn fnv1a64_hex(bytes: &[u8]) -> String {
    format!("{:016x}", fnv1a64(bytes))
}

/// Streams a file from disk and returns its 16-character lowercase hex FNV-1a64 digest.
pub fn hash_file_fnv1a64(path: &Path) -> Result<String> {
    let mut file = File::open(path).with_context(|| format!("hashing {}", path.display()))?;
    let mut hasher = Fnv1a64::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).with_context(|| format!("reading {}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finish_hex())
}

/// Content digest of an input file (basename + FNV-1a64 hex, never an absolute host path).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileDigest {
    pub name: String,
    pub fnv1a64: String,
}

impl FileDigest {
    pub fn from_path(path: &Path) -> Result<Self> {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.display().to_string());
        let fnv1a64 = hash_file_fnv1a64(path)?;
        Ok(Self { name, fnv1a64 })
    }

    pub fn from_bytes(name: impl Into<String>, bytes: &[u8]) -> Self {
        Self { name: name.into(), fnv1a64: fnv1a64_hex(bytes) }
    }
}

/// Build metadata for the running `twain` binary / WASM module.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BuildInfo {
    pub version: String,
    pub git_sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pass1_version: Option<String>,
}

impl BuildInfo {
    pub fn current(include_pass1: bool) -> Self {
        let raw_sha = option_env!("TWAIN_GIT_SHA").unwrap_or("");
        let git_sha = (!raw_sha.is_empty()).then(|| raw_sha.to_string());
        Self {
            version: env!("CARGO_PKG_VERSION").to_string(),
            git_sha,
            pass1_version: include_pass1.then(|| crate::call::PASS1_VERSION.to_string()),
        }
    }
}

/// Resolved `twain demux` preprocessing parameters.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DemuxParamsProvenance {
    /// Requested chemistry mode: `"auto"`, `"2colour"` or `"4colour"`. The per-file resolution
    /// lives in `sample.parquet` (`nextseq_used`, `chemistry_source`).
    pub chemistry: String,
    /// `--primer-errors` (`PrimerErrors::as_f64`): 0 = exact, ≥ 1 = count, 0 < x < 1 = rate.
    pub primer_errors: f64,
    pub min_len: usize,
    pub quality: i32,
    pub rm_phix: bool,
}

impl From<&crate::demux::PreprocessParams> for DemuxParamsProvenance {
    fn from(p: &crate::demux::PreprocessParams) -> Self {
        Self {
            chemistry: p.chemistry.as_str().to_string(),
            primer_errors: p.primer_errors.as_f64(),
            min_len: p.min_len,
            quality: p.quality,
            rm_phix: p.rm_phix,
        }
    }
}

/// Pass-1 filter parameters, recorded wherever Pass 1 ran.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Pass1ParamsProvenance {
    pub max_ee: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Level1InputsProvenance {
    pub amplicon_info: FileDigest,
    pub reference: Option<FileDigest>,
}

/// Provenance embedded in Level-1 Parquet partitions (`provenance.json` + `run.parquet`
/// `twain.provenance` key-value metadata) and standalone `demux` runs.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Level1Provenance {
    pub schema_version: u32,
    pub command: String,
    pub twain: BuildInfo,
    pub run: String,
    pub source: String,
    pub inputs: Level1InputsProvenance,
    /// Demux preprocessing; `None` when Level 1 was written by `call --derep-dir`.
    pub params: Option<DemuxParamsProvenance>,
    /// Pass-1 filters; `None` for source `"fastq_derep"` (demux without Pass 1).
    pub pass1: Option<Pass1ParamsProvenance>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CalibrationRef {
    pub pinned: bool,
    pub run: String,
    pub samples: usize,
    pub min_parent: u64,
    pub leave_one_out: bool,
    pub content_hash: String,
}

impl CalibrationRef {
    pub fn from_calibration(cal: &pass2::Calibration, pinned: bool, leave_one_out: bool) -> Self {
        Self {
            pinned,
            run: cal.run_name.clone(),
            samples: cal.n_samples,
            min_parent: cal.min_parent,
            leave_one_out,
            content_hash: cal.content_hash.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DbRef {
    pub name: String,
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CallInputsProvenance {
    pub source: String,
    pub amplicon_info: Option<FileDigest>,
    pub reference: Option<FileDigest>,
    pub samples_filter: Option<Vec<String>>,
    pub densities: Option<FileDigest>,
    pub calibration: Option<CalibrationRef>,
    pub db: Option<DbRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct JackpotParamsProvenance {
    pub kappa: f64,
    pub eta: f64,
    pub cycles: f64,
    pub alpha: f64,
    pub cmax: usize,
    pub min_depth_ratio: f64,
    pub max_depth_ratio: f64,
    pub sigma_n: Option<f64>,
    pub site_rates: bool,
}

impl From<&pass2::Jackpot> for JackpotParamsProvenance {
    fn from(j: &pass2::Jackpot) -> Self {
        Self {
            kappa: j.kappa,
            eta: j.eta,
            cycles: j.cycles,
            alpha: j.alpha,
            cmax: j.cmax,
            min_depth_ratio: j.min_depth_ratio,
            max_depth_ratio: j.max_depth_ratio,
            sigma_n: j.sigma_n,
            site_rates: j.site_rates,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ModelParamsProvenance {
    pub log10p: f64,
    pub min_parent: u64,
    pub pseudo: f64,
    pub phi: f64,
    pub double_jackpots: bool,
    pub db_weight: f64,
    pub jackpot: Option<JackpotParamsProvenance>,
}

impl From<&pass2::Params> for ModelParamsProvenance {
    fn from(p: &pass2::Params) -> Self {
        Self {
            log10p: p.log10p,
            min_parent: p.min_parent,
            pseudo: p.pseudo,
            phi: p.phi,
            double_jackpots: p.double_jackpots,
            db_weight: p.db_weight,
            jackpot: p.jackpot.as_ref().map(JackpotParamsProvenance::from),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ContamParamsProvenance {
    pub negative_patterns: Vec<String>,
    pub crosstalk_rate: f64,
    pub match_fraction: f64,
    pub crosstalk_quantile: f64,
    pub max_negative_fraction: f64,
    pub plate_match: bool,
}

impl From<&contam::Params> for ContamParamsProvenance {
    fn from(c: &contam::Params) -> Self {
        Self {
            negative_patterns: c.negative_patterns.clone(),
            crosstalk_rate: c.default_rate,
            match_fraction: c.match_fraction,
            crosstalk_quantile: c.rate_quantile,
            max_negative_fraction: c.max_negative_fraction,
            plate_match: c.plate_match,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CallParamsProvenance {
    pub mode: String,
    pub min_reads: u64,
    pub min_share: f64,
    pub model: Option<ModelParamsProvenance>,
    pub contamination: Option<ContamParamsProvenance>,
}

/// Sidecar provenance written alongside `twain call` outputs (`call.provenance.json`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CallProvenance {
    pub schema_version: u32,
    pub command: String,
    pub twain: BuildInfo,
    pub run: String,
    pub inputs: CallInputsProvenance,
    pub params: CallParamsProvenance,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AnnotateInputsProvenance {
    pub clusters: FileDigest,
    pub reference: FileDigest,
    pub amplicon_info: FileDigest,
    pub trf_mask: Option<FileDigest>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AnnotateParamsProvenance {
    pub collapse: bool,
    pub alignment_threshold: f64,
    pub masking: bool,
    pub homopolymer_threshold: Option<i64>,
}

/// Sidecar provenance written alongside `twain annotate` outputs (`annotate.provenance.json`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AnnotateProvenance {
    pub schema_version: u32,
    pub command: String,
    pub twain: BuildInfo,
    pub inputs: AnnotateInputsProvenance,
    pub params: AnnotateParamsProvenance,
}

/// Rich canonical annotation provenance recorded when `annotate_rich` (native exact-period
/// HP/STR variant typing + optional AA/CDS calling + MAD4HatTeR-like projection) ran instead of
/// legacy v1 TRF/homopolymer N-masking.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RichAnnotateProvenance {
    pub input: String,
    pub alignment_threshold: f64,
    pub hp_min_run: usize,
    pub str_min_copies_p2: usize,
    pub str_min_copies: usize,
    pub str_max_period: usize,
    pub markers: Option<FileDigest>,
    pub cds: Option<FileDigest>,
    pub default_projection: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub markers_schema_version: Option<u32>,
}

/// Unified end-to-end provenance record for in-memory / WASM plate runs (`twain-ts`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PlateProvenance {
    pub schema_version: u32,
    pub twain: BuildInfo,
    pub run: String,
    pub inputs: PlateInputsProvenance,
    pub demux: DemuxParamsProvenance,
    pub pass1: Pass1ParamsProvenance,
    pub call: CallParamsProvenance,
    pub annotate: Option<AnnotateParamsProvenance>,
    /// Present when rich canonical annotation ran (omitted on v1 runs so v1 provenance stays byte-identical).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rich_annotate: Option<RichAnnotateProvenance>,
    /// Where each sample's FASTQs came from (set only by the web app via WASM; the native CLI never
    /// sets it, so native and parity output stay byte-identical).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_sources: Option<Vec<InputSource>>,
}

/// Origin of a sample's FASTQ input, mirroring the web app's `InputSourceRecord` in snake_case.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum InputProvider {
    Local,
    Basespace,
    Presigned,
    S3,
    Gdrive,
    Ena,
}

/// One sample's input FASTQs. `uri` values are stable, secret-free identifiers; `attributes` is a
/// sorted map so serialisation is deterministic.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct InputSource {
    pub sample: String,
    pub provider: InputProvider,
    pub mates: Vec<InputSourceMate>,
    /// A single file holding both mates (an AWS ODP `.sra`), set instead of `mates`. Omitted when
    /// absent, so records without it (and native output) stay byte-identical.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub container: Option<InputSourceContainer>,
    #[serde(default)]
    pub attributes: BTreeMap<String, String>,
}

/// Format of an input container file.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ContainerFormat {
    Sra,
}

/// A container file's verification. `md5_verified` is false when the source publishes no MD5 (AWS
/// ODP); `crc_verified` is true only when every blob carried a checksum and all of them matched.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct InputSourceContainer {
    pub name: String,
    pub bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub md5: Option<String>,
    pub bytes_verified: bool,
    pub md5_verified: bool,
    pub crc_verified: bool,
    pub format: ContainerFormat,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct InputSourceMate {
    pub mate: u8,
    pub name: String,
    pub bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub md5: Option<String>,
    pub bytes_verified: bool,
    pub md5_verified: bool,
}

/// Parses and validates an `input_sources` JSON array (unknown keys and providers are rejected;
/// `mate` must be 1 or 2).
pub fn parse_input_sources_json(json: &str) -> Result<Vec<InputSource>> {
    let sources: Vec<InputSource> = serde_json::from_str(json).context("invalid input_sources JSON")?;
    for s in &sources {
        for m in &s.mates {
            if m.mate != 1 && m.mate != 2 {
                anyhow::bail!("input_sources: sample {:?} has mate {} (expected 1 or 2)", s.sample, m.mate);
            }
        }
    }
    Ok(sources)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlateInputsProvenance {
    pub amplicon_info: FileDigest,
    pub reference: FileDigest,
    pub trf_mask: Option<FileDigest>,
    pub densities_fnv1a64: Option<String>,
    pub calibration: CalibrationRef,
    pub db: Option<DbRef>,
}

/// Canonical deterministic pretty-printed JSON with trailing newline.
pub fn to_pretty_json<T: Serialize>(value: &T) -> Result<String> {
    let mut s = serde_json::to_string_pretty(value)?;
    s.push('\n');
    Ok(s)
}

/// Writes a provenance struct as pretty-printed JSON, creating parent directories if needed.
pub fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let text = to_pretty_json(value)?;
    fs::write(path, text).with_context(|| format!("writing {}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streaming_fnv1a64_matches_oneshot() {
        let data = b"ACGTACGT_twain_provenance_test_0123456789";
        let mut h = Fnv1a64::new();
        h.update(&data[..11]);
        h.update(&data[11..]);
        assert_eq!(h.finish(), fnv1a64(data));
        assert_eq!(h.finish_hex(), fnv1a64_hex(data));
        assert_eq!(h.finish_hex().len(), 16);
    }

    /// A plate record without input sources, exactly as emitted before `input_sources` existed.
    const PLATE_GOLDEN: &str = r#"{
  "schema_version": 2,
  "twain": {
    "version": "0.0.0",
    "git_sha": null,
    "pass1_version": "5"
  },
  "run": "RUN",
  "inputs": {
    "amplicon_info": {
      "name": "amplicon_info.tsv",
      "fnv1a64": "0123456789abcdef"
    },
    "reference": {
      "name": "reference.fasta",
      "fnv1a64": "0123456789abcdef"
    },
    "trf_mask": null,
    "densities_fnv1a64": null,
    "calibration": {
      "pinned": false,
      "run": "RUN",
      "samples": 2,
      "min_parent": 25,
      "leave_one_out": true,
      "content_hash": "0123456789abcdef"
    },
    "db": null
  },
  "demux": {
    "chemistry": "2colour",
    "primer_errors": 1.0,
    "min_len": 20,
    "quality": 20,
    "rm_phix": true
  },
  "pass1": {
    "max_ee": 4.0
  },
  "call": {
    "mode": "model",
    "min_reads": 1,
    "min_share": 0.0,
    "model": null,
    "contamination": null
  },
  "annotate": null
}
"#;

    #[test]
    fn plate_input_sources_omitted_when_none() {
        let prov: PlateProvenance = serde_json::from_str(PLATE_GOLDEN).unwrap();
        assert_eq!(prov.input_sources, None);
        assert_eq!(to_pretty_json(&prov).unwrap(), PLATE_GOLDEN);
    }

    #[test]
    fn plate_input_sources_serialise_deterministically() {
        let mut prov: PlateProvenance = serde_json::from_str(PLATE_GOLDEN).unwrap();
        let sources = parse_input_sources_json(
            r#"[{"sample":"S1","provider":"basespace","attributes":{"z":"last","a":"first"},
                "mates":[{"mate":1,"name":"S1_R1.fastq.gz","bytes":10,"uri":"basespace://files/1",
                          "bytes_verified":true,"md5_verified":false},
                         {"mate":2,"name":"S1_R2.fastq.gz","bytes":null,"md5":"abc",
                          "bytes_verified":false,"md5_verified":true}]}]"#,
        )
        .unwrap();
        prov.input_sources = Some(sources);
        let a = to_pretty_json(&prov).unwrap();
        assert_eq!(a, to_pretty_json(&prov.clone()).unwrap());
        let tail = &a[a.find("\"input_sources\"").unwrap()..];
        assert_eq!(
            tail,
            r#""input_sources": [
    {
      "sample": "S1",
      "provider": "basespace",
      "mates": [
        {
          "mate": 1,
          "name": "S1_R1.fastq.gz",
          "bytes": 10,
          "uri": "basespace://files/1",
          "bytes_verified": true,
          "md5_verified": false
        },
        {
          "mate": 2,
          "name": "S1_R2.fastq.gz",
          "bytes": null,
          "md5": "abc",
          "bytes_verified": false,
          "md5_verified": true
        }
      ],
      "attributes": {
        "a": "first",
        "z": "last"
      }
    }
  ]
}
"#
        );
    }

    #[test]
    fn input_sources_json_rejects_unknown_keys_and_bad_values() {
        let ok = r#"[{"sample":"S","provider":"local","mates":[{"mate":1,"name":"a","bytes":1,"bytes_verified":false,"md5_verified":false}]}]"#;
        assert!(parse_input_sources_json(ok).is_ok());
        assert!(parse_input_sources_json(&ok.replace("\"sample\"", "\"token\":\"x\",\"sample\"")).is_err());
        assert!(parse_input_sources_json(&ok.replace("\"mate\":1,", "\"mate\":1,\"extra\":0,")).is_err());
        assert!(parse_input_sources_json(&ok.replace("local", "ftp")).is_err());
        assert!(parse_input_sources_json(&ok.replace("\"mate\":1", "\"mate\":3")).is_err());
    }

    /// An ODP `.sra` sample: no mates, one container file.
    const SRA_SOURCE: &str = r#"[{"sample":"S1","provider":"ena","mates":[],
        "container":{"name":"SRR33216516.sra","bytes":26608227,
                     "uri":"https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR33216516/SRR33216516",
                     "md5":"0123456789abcdef0123456789abcdef","bytes_verified":true,
                     "md5_verified":false,"crc_verified":false,"format":"sra"},
        "attributes":{"transport":"aws-odp-sra","run_accession":"SRR33216516"}}]"#;

    #[test]
    fn input_source_container_round_trips() {
        let sources = parse_input_sources_json(SRA_SOURCE).unwrap();
        let c = sources[0].container.as_ref().expect("container parsed");
        assert_eq!(c.name, "SRR33216516.sra");
        assert_eq!(c.bytes, Some(26608227));
        assert!(c.bytes_verified && !c.md5_verified && !c.crc_verified);
        assert_eq!(c.format, ContainerFormat::Sra);
        assert!(sources[0].mates.is_empty());

        let mut prov: PlateProvenance = serde_json::from_str(PLATE_GOLDEN).unwrap();
        prov.input_sources = Some(sources.clone());
        let json = to_pretty_json(&prov).unwrap();
        assert!(json.contains(
            r#"      "mates": [],
      "container": {
        "name": "SRR33216516.sra",
        "bytes": 26608227,
        "uri": "https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR33216516/SRR33216516",
        "md5": "0123456789abcdef0123456789abcdef",
        "bytes_verified": true,
        "md5_verified": false,
        "crc_verified": false,
        "format": "sra"
      },
      "attributes": {"#
        ));
        let back: PlateProvenance = serde_json::from_str(&json).unwrap();
        assert_eq!(back.input_sources, Some(sources));
    }

    #[test]
    fn input_source_without_container_parses_and_serialises_unchanged() {
        let old = r#"[{"sample":"S","provider":"ena","mates":[{"mate":1,"name":"a","bytes":1,"bytes_verified":false,"md5_verified":false}],"attributes":{}}]"#;
        let sources = parse_input_sources_json(old).unwrap();
        assert_eq!(sources[0].container, None);
        let mut prov: PlateProvenance = serde_json::from_str(PLATE_GOLDEN).unwrap();
        prov.input_sources = Some(sources);
        assert!(!to_pretty_json(&prov).unwrap().contains("container"));
    }

    #[test]
    fn input_source_container_rejects_unknown_keys_and_formats() {
        let bad_format = SRA_SOURCE.replace(r#""format":"sra""#, r#""format":"bam""#);
        assert!(parse_input_sources_json(&bad_format).is_err());
        let extra_key = SRA_SOURCE.replace(r#""crc_verified":false,"#, r#""crc_verified":false,"token":"x","#);
        assert!(parse_input_sources_json(&extra_key).is_err());
        let missing = SRA_SOURCE.replace(r#""crc_verified":false,"#, "");
        assert!(parse_input_sources_json(&missing).is_err());
    }

    #[test]
    fn rich_annotate_provenance_records_markers_schema_version_2_and_accepts_legacy_omission() {
        let legacy = r#"{
            "input": "calls.tsv",
            "alignment_threshold": 60.0,
            "hp_min_run": 5,
            "str_min_copies_p2": 4,
            "str_min_copies": 3,
            "str_max_period": 6,
            "markers": null,
            "cds": null,
            "default_projection": "on_demand"
        }"#;
        let parsed_legacy: RichAnnotateProvenance = serde_json::from_str(legacy).unwrap();
        assert_eq!(parsed_legacy.markers_schema_version, None);

        let v2 = RichAnnotateProvenance {
            markers_schema_version: Some(MARKERS_SCHEMA_VERSION),
            ..parsed_legacy
        };
        let json = to_pretty_json(&v2).unwrap();
        assert!(json.contains("\"markers_schema_version\": 2"));
        let roundtrip: RichAnnotateProvenance = serde_json::from_str(&json).unwrap();
        assert_eq!(roundtrip.markers_schema_version, Some(2));
    }
}
