//! The SRA reader's typed errors.

use std::fmt;

/// Why a `.sra` can't be read. Closed: every variant except [`SraError::Io`] and
/// [`SraError::Corrupt`] means "a valid file outside what twain reads", and callers (the web
/// client) fall back to ENA FASTQ for every variant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SraError {
    /// Not a KAR archive: bad magic, byte-order marker or container version.
    NotSra { detail: String },
    /// Reference-aligned (cSRA): alignment tables, or `SEQUENCE` stores `CMP_READ` instead of `READ`.
    AlignedSraNotSupported { detail: String },
    /// SRA Lite: no stored `QUALITY` or `ORIGINAL_QUALITY`.
    NoQualityScores,
    /// One biological segment per spot.
    SingleEndOnly,
    /// Some other layout twain doesn't read (more than two biological segments, no `SEQUENCE`
    /// table, a non-2na `READ`, ...).
    UnsupportedLayout { detail: String },
    /// A column uses a transform or blob framing twain doesn't decode.
    UnsupportedCodec { column: String, codec: String },
    /// Checksum mismatch, out-of-range offsets, truncated data or inconsistent structure.
    /// `column` names the column, or the archive part (`TOC`, a metadata path) for non-column data.
    Corrupt { column: String, detail: String },
    /// The random-access reader failed or returned too few bytes.
    Io { detail: String },
}

impl SraError {
    /// Stable machine-readable code (the WASM layer's error message prefix).
    pub fn code(&self) -> &'static str {
        match self {
            SraError::NotSra { .. } => "not-sra",
            SraError::AlignedSraNotSupported { .. } => "aligned",
            SraError::NoQualityScores => "no-quality",
            SraError::SingleEndOnly => "single-end",
            SraError::UnsupportedLayout { .. } => "unsupported-layout",
            SraError::UnsupportedCodec { .. } => "unsupported-codec",
            SraError::Corrupt { .. } => "corrupt",
            SraError::Io { .. } => "io",
        }
    }

    pub(crate) fn corrupt(column: impl Into<String>, detail: impl Into<String>) -> Self {
        SraError::Corrupt { column: column.into(), detail: detail.into() }
    }

    pub(crate) fn layout(detail: impl Into<String>) -> Self {
        SraError::UnsupportedLayout { detail: detail.into() }
    }
}

const USE_FASTERQ: &str = "convert it with `fasterq-dump` or use the run's ENA FASTQ files instead";

impl fmt::Display for SraError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SraError::NotSra { detail } => write!(f, "not an SRA (.sra) file: {detail}"),
            SraError::AlignedSraNotSupported { detail } => write!(
                f,
                "reference-aligned SRA (cSRA) is not supported ({detail}); use the run's ENA FASTQ files, \
                 or `fasterq-dump`, which needs the reference"
            ),
            SraError::NoQualityScores => write!(
                f,
                "this .sra stores no quality scores (SRA Lite); use the run's ENA FASTQ files or download \
                 the full-quality .sra (`prefetch --type sra`)"
            ),
            SraError::SingleEndOnly => write!(
                f,
                "this .sra is single-end (one biological read per spot) and twain needs paired-end reads; \
                 if ENA lists two FASTQ files for the run, use the ENA FASTQ files"
            ),
            SraError::UnsupportedLayout { detail } => write!(f, "unsupported .sra layout: {detail}; {USE_FASTERQ}"),
            SraError::UnsupportedCodec { column, codec } => {
                write!(f, "unsupported encoding {codec:?} in .sra column {column}; {USE_FASTERQ}")
            }
            SraError::Corrupt { column, detail } => {
                write!(f, "corrupt .sra ({column}): {detail}; download the file again or use the run's ENA FASTQ files")
            }
            SraError::Io { detail } => write!(f, "reading .sra failed: {detail}"),
        }
    }
}

impl std::error::Error for SraError {}
