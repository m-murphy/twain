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
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

/// 2: native preprocessing (`pass1=5`): demux params lose the cutadapt/filterAndTrim fields and
/// gain `chemistry`, `primer_errors`, `rm_phix`; Pass-1 `max_ee` moves to its own `pass1` block.
pub const PROVENANCE_SCHEMA_VERSION: u32 = 2;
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

/// Resolved `twain demux` preprocessing parameters (§C8).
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

    #[test]
    fn file_digest_matches_bytes_digest() {
        let dir = std::env::temp_dir().join(format!("twain_prov_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("panel.tsv");
        let body = b"target_name\tfwd_primer\trev_primer\nL1\tAAAA\tTTTT\n";
        fs::write(&path, body).unwrap();
        let from_file = FileDigest::from_path(&path).unwrap();
        let from_bytes = FileDigest::from_bytes("panel.tsv", body);
        assert_eq!(from_file, from_bytes);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn build_info_captures_version() {
        let b = BuildInfo::current(true);
        assert_eq!(b.version, env!("CARGO_PKG_VERSION"));
        assert_eq!(b.pass1_version.as_deref(), Some(crate::call::PASS1_VERSION));
    }
}
