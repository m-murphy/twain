//! WebAssembly bindings for local-first streaming `twain` execution in browsers and Node.js.
//!
//! Designed for Web Workers with `FileReaderSync` (chunked `std::io::Read` over arbitrarily large
//! `.fastq.gz` files) and OPFS scratch storage for compact per-sample Pass-1 evidence blobs.

use js_sys::{Function, Uint8Array};
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{self, Read};
use twain::sra::{self, ReadAt, SraError};
use twain::{annotate, call, chemistry, contam, db, demux, pass2, primers, provenance};
use wasm_bindgen::prelude::*;

fn js_err(e: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&e.to_string())
}

/// Synchronous chunked `std::io::Read` adapter backed by a JS callback `readChunk(offset, len) -> Uint8Array`.
struct JsChunkReader {
    cb: Function,
    offset: u64,
    buf: Vec<u8>,
    pos: usize,
    eof: bool,
}

impl JsChunkReader {
    fn new(cb: Function) -> Self {
        Self { cb, offset: 0, buf: Vec::new(), pos: 0, eof: false }
    }
}

impl Read for JsChunkReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        if self.pos < self.buf.len() {
            let n = (self.buf.len() - self.pos).min(out.len());
            out[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
            self.pos += n;
            return Ok(n);
        }
        if self.eof {
            return Ok(0);
        }
        let want = out.len().clamp(64 * 1024, 1024 * 1024) as u32;
        let ret = self
            .cb
            .call2(&JsValue::NULL, &JsValue::from_f64(self.offset as f64), &JsValue::from_f64(want as f64))
            .map_err(|e| io::Error::other(format!("JS read callback failed: {e:?}")))?;
        let arr: Uint8Array = ret
            .dyn_into()
            .map_err(|_| io::Error::other("JS read callback must return Uint8Array"))?;
        let len = arr.length() as usize;
        if len == 0 {
            self.eof = true;
            return Ok(0);
        }
        self.offset += len as u64;
        if len <= out.len() {
            arr.copy_to(&mut out[..len]);
            Ok(len)
        } else {
            self.buf.resize(len, 0);
            arr.copy_to(&mut self.buf);
            let n = out.len();
            out.copy_from_slice(&self.buf[..n]);
            self.pos = n;
            Ok(n)
        }
    }
}

/// Random-access [`ReadAt`] over the JS callback `readAt(offset, len) -> Uint8Array` (the
/// `JsChunkReader` convention, called at arbitrary offsets). A short or empty answer is an `io`
/// error; a throwing callback is an `io` error whose JS `cause` is the thrown value.
struct JsReadAt {
    cb: Function,
    len: u64,
    thrown: RefCell<Option<JsValue>>,
}

/// Largest exact integer in an `f64`; `total_bytes` must be a byte count up to it.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

impl JsReadAt {
    fn new(cb: Function, total_bytes: f64) -> Result<Self, JsValue> {
        if !(total_bytes.is_finite() && total_bytes >= 0.0 && total_bytes.fract() == 0.0 && total_bytes <= MAX_SAFE_INTEGER) {
            let msg = format!("total_bytes must be a whole number of bytes up to 2^53 - 1, got {total_bytes}");
            return Err(js_sys::TypeError::new(&msg).into());
        }
        Ok(Self { cb, len: total_bytes as u64, thrown: RefCell::new(None) })
    }

    /// Turns an `SraError` into the JS `SraUnsupportedError`, with the callback's exception (if
    /// that's what failed) as its `cause`.
    fn error(&self, e: &SraError) -> JsValue {
        sra_js_error(e, self.thrown.borrow_mut().take())
    }
}

impl ReadAt for JsReadAt {
    fn len(&self) -> u64 {
        self.len
    }

    // The short-read wording follows `twain::sra`'s native adapter (`src/sra/io.rs`, `short_read`).
    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> Result<(), SraError> {
        let io = |detail: String| SraError::Io { detail };
        if offset.checked_add(buf.len() as u64).is_none_or(|end| end > self.len) {
            return Err(io(format!("{} bytes at offset {offset} run past the {}-byte file", buf.len(), self.len)));
        }
        let mut done = 0;
        while done < buf.len() {
            let at = offset + done as u64;
            let want = buf.len() - done;
            let ret = self
                .cb
                .call2(&JsValue::NULL, &JsValue::from_f64(at as f64), &JsValue::from_f64(want as f64))
                .map_err(|thrown| {
                    let msg = thrown
                        .dyn_ref::<js_sys::Error>()
                        .map(|e| String::from(e.message()))
                        .unwrap_or_else(|| format!("{thrown:?}"));
                    *self.thrown.borrow_mut() = Some(thrown);
                    io(format!("the read callback threw at offset {at}: {msg}"))
                })?;
            let arr: Uint8Array =
                ret.dyn_into().map_err(|_| io("the read callback must return a Uint8Array".to_string()))?;
            let n = (arr.length() as usize).min(want);
            if n == 0 {
                return Err(io(format!("short read: {want} bytes at offset {at} of a {}-byte file", self.len)));
            }
            arr.subarray(0, n as u32).copy_to(&mut buf[done..done + n]);
            done += n;
        }
        Ok(())
    }
}

/// A JS `Error` named `SraUnsupportedError` whose message starts with the stable `code: `.
fn sra_js_error(e: &SraError, cause: Option<JsValue>) -> JsValue {
    let err = js_sys::Error::new(&format!("{}: {e}", e.code()));
    err.set_name("SraUnsupportedError");
    if let Some(c) = cause {
        err.set_cause(&c);
    }
    err.into()
}

/// `DemuxOutput.summary_json`'s `sra` object (`.sra` input only).
#[derive(Serialize)]
struct SraSummaryJson {
    spots: u64,
    schema: String,
    quality_column: String,
    /// The blob checksum the archive stores (`none` for 2025-era loads).
    blob_checksum: sra::BlobChecksum,
    /// Blobs whose checksum was verified while reading.
    blobs_verified: u64,
}

/// `demux_and_merge_stream` / `build_plate_provenance_json` options. All optional; unknown
/// keys are rejected so stale callers fail loudly.
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct DemuxOptsJson {
    chemistry: Option<String>,
    primer_errors: Option<f64>,
    quality: Option<i32>,
    min_len: Option<usize>,
    max_ee: Option<f64>,
    keep_phix: Option<bool>,
}

/// `DemuxOutput.summary_json`. Field order is the JSON key order.
#[derive(Serialize)]
struct DemuxSummaryJson {
    input_pairs: u64,
    dropped_no_fwd_primer: u64,
    dropped_no_rev_primer: u64,
    dropped_mismatched_primers: u64,
    dropped_ambiguous_primer: u64,
    dropped_primer_dimer: u64,
    demuxed_pairs: u64,
    trimmed_readthrough: u64,
    dropped_short: u64,
    dropped_phix: u64,
    filtered_pairs: u64,
    loci_with_reads: u32,
    haplotypes: u32,
    pairs_in: u64,
    pairs_merged: u64,
    pairs_joined: u64,
    pairs_dropped_short: u64,
    pairs_dropped_overlap: u64,
    pairs_dropped_n: u64,
    pairs_dropped_ee: u64,
    evidence_bytes: usize,
    nextseq_used: bool,
    chemistry_source: String,
    instrument_id: Option<String>,
    platform: Option<String>,
    flowcell_id: Option<String>,
    sequencing_run: Option<String>,
    multiple_runs_in_file: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    sra: Option<SraSummaryJson>,
}

impl DemuxSummaryJson {
    fn new(sum: demux::DemuxSummary, evidence_bytes: usize) -> Self {
        let demux::DemuxSummary { demux: demux::SampleDemux { stats: s, meta }, pass1: p } = sum;
        Self {
            input_pairs: s.input_pairs,
            dropped_no_fwd_primer: s.dropped_no_fwd_primer,
            dropped_no_rev_primer: s.dropped_no_rev_primer,
            dropped_mismatched_primers: s.dropped_mismatched_primers,
            dropped_ambiguous_primer: s.dropped_ambiguous_primer,
            dropped_primer_dimer: s.dropped_primer_dimer,
            demuxed_pairs: s.demuxed_pairs,
            trimmed_readthrough: s.trimmed_readthrough,
            dropped_short: s.dropped_short,
            dropped_phix: s.dropped_phix,
            filtered_pairs: s.filtered_pairs,
            loci_with_reads: p.loci_with_reads,
            haplotypes: p.haplotypes,
            pairs_in: p.pairs_in,
            pairs_merged: p.pairs_merged,
            pairs_joined: p.pairs_joined,
            pairs_dropped_short: p.pairs_dropped_short,
            pairs_dropped_overlap: p.pairs_dropped_overlap,
            pairs_dropped_n: p.pairs_dropped_n,
            pairs_dropped_ee: p.pairs_dropped_ee,
            evidence_bytes,
            nextseq_used: meta.nextseq_used,
            chemistry_source: meta.chemistry_source,
            instrument_id: meta.instrument_id,
            platform: meta.platform,
            flowcell_id: meta.flowcell_id,
            sequencing_run: meta.sequencing_run,
            multiple_runs_in_file: meta.multiple_runs_in_file,
            sra: None,
        }
    }
}

#[wasm_bindgen]
pub struct DemuxOutput {
    evidence: Vec<u8>,
    summary: String,
}

#[wasm_bindgen]
impl DemuxOutput {
    #[wasm_bindgen(getter)]
    pub fn evidence_bytes(&self) -> Vec<u8> {
        self.evidence.clone()
    }

    #[wasm_bindgen(getter)]
    pub fn summary_json(&self) -> String {
        self.summary.clone()
    }
}

/// Parses demux options onto `PreprocessParams::default()`, with the CLI's validation.
fn resolve_demux_opts(options_json: Option<&str>) -> Result<demux::PreprocessParams, JsValue> {
    let parsed: DemuxOptsJson = match options_json {
        Some(s) if !s.trim().is_empty() => serde_json::from_str(s).map_err(js_err)?,
        _ => DemuxOptsJson::default(),
    };
    let def = demux::PreprocessParams::default();
    let params = demux::PreprocessParams {
        chemistry: match parsed.chemistry.as_deref() {
            Some(s) => chemistry::ChemistryMode::parse_str(s).map_err(js_err)?,
            None => def.chemistry,
        },
        primer_errors: match parsed.primer_errors {
            Some(v) => primers::PrimerErrors::from_f64(v).map_err(js_err)?,
            None => def.primer_errors,
        },
        quality: parsed.quality.unwrap_or(def.quality),
        min_len: parsed.min_len.unwrap_or(def.min_len),
        rm_phix: !parsed.keep_phix.unwrap_or(!def.rm_phix),
        max_ee: parsed.max_ee.unwrap_or(def.max_ee),
    };
    params.validate().map_err(js_err)?;
    Ok(params)
}

/// Fast pre-flight probe on a single R1 FASTQ (or `.fastq.gz`) stream: inspects read 1's header
/// (or up to 500 reads if headers are stripped) and returns `FastqMetadata` JSON with detected
/// instrument, platform, flowcell, canonical `sequencing_run`, and 2-colour vs. 4-colour chemistry.
#[wasm_bindgen]
pub fn probe_fastq_meta(read_r1: Function, sample: &str) -> Result<String, JsValue> {
    let meta = chemistry::probe_fastq_reader(
        Box::new(JsChunkReader::new(read_r1)),
        &format!("{sample}_R1"),
        chemistry::ChemistryMode::Auto,
    )
    .map_err(js_err)?;
    serde_json::to_string(&meta).map_err(js_err)
}

/// Streams R1 and R2 FASTQ (or `.fastq.gz`) via synchronous JS chunk callbacks through fused
/// native preprocessing (joint primer-pair demux, read-through and quality trimming, phiX) +
/// derep + Pass 1, returning a compact zlib-compressed Pass-1 evidence blob (`TPE2`) ready for
/// OPFS scratch storage, and the summary JSON.
#[wasm_bindgen]
pub fn demux_and_merge_stream(
    read_r1: Function,
    read_r2: Function,
    sample: &str,
    amplicon_info_tsv: &str,
    reference_fasta: Option<String>,
    options_json: Option<String>,
) -> Result<DemuxOutput, JsValue> {
    let opts = resolve_demux_opts(options_json.as_deref())?;
    let (ev, sum) = demux::demux_to_evidence(
        Box::new(JsChunkReader::new(read_r1)),
        Box::new(JsChunkReader::new(read_r2)),
        sample,
        amplicon_info_tsv,
        reference_fasta.as_deref(),
        &opts,
    )
    .map_err(js_err)?;
    let bytes = call::encode_evidence(&ev).map_err(js_err)?;
    let summary = serde_json::to_string(&DemuxSummaryJson::new(sum, bytes.len())).map_err(js_err)?;
    Ok(DemuxOutput { evidence: bytes, summary })
}

/// Validates a `.sra` held in a random-access source and returns its `SraMeta` JSON, reading only
/// the archive's metadata and indexes. `read_at(offset, len) -> Uint8Array` is called at arbitrary
/// offsets below `total_bytes`. Throws `SraUnsupportedError` (message `"<code>: ..."`) when twain
/// can't read the file.
#[wasm_bindgen]
pub fn probe_sra_meta(read_at: Function, total_bytes: f64) -> Result<String, JsValue> {
    let reader = JsReadAt::new(read_at, total_bytes)?;
    let meta = match sra::open(&reader) {
        Ok(run) => run.meta().clone(),
        Err(e) => return Err(reader.error(&e)),
    };
    serde_json::to_string(&meta).map_err(js_err)
}

/// `demux_and_merge_stream` over an unaligned paired-end `.sra` in a random-access source: the
/// same `DemuxOutput`, with an `sra` object in the summary. Reads are named
/// `{accession}.{spot} {spot}/1|2`, as ENA's FASTQs are. Throws `SraUnsupportedError` (message
/// `"<code>: ..."`) when the archive can't be read, at open or mid-stream.
#[wasm_bindgen]
pub fn demux_sra_stream(
    read_at: Function,
    total_bytes: f64,
    accession: &str,
    sample: &str,
    amplicon_info_tsv: &str,
    reference_fasta: Option<String>,
    options_json: Option<String>,
) -> Result<DemuxOutput, JsValue> {
    let opts = resolve_demux_opts(options_json.as_deref())?;
    let reader = JsReadAt::new(read_at, total_bytes)?;
    let run = sra::open(&reader).map_err(|e| reader.error(&e))?;
    let meta = run.meta().clone();
    let mut source = run.pairs(accession).map_err(|e| reader.error(&e))?;
    let (ev, sum) = demux::demux_pair_source_to_evidence(
        &mut source,
        sample,
        amplicon_info_tsv,
        reference_fasta.as_deref(),
        &opts,
    )
    .map_err(|e| match e.downcast_ref::<SraError>() {
        Some(sra) => reader.error(sra),
        None => js_err(format!("{e:#}")),
    })?;
    let bytes = call::encode_evidence(&ev).map_err(js_err)?;
    let mut summary = DemuxSummaryJson::new(sum, bytes.len());
    summary.sra = Some(SraSummaryJson {
        spots: meta.spot_count,
        schema: meta.schema,
        quality_column: meta.quality_column,
        blob_checksum: meta.blob_checksum,
        blobs_verified: source.blobs_verified(),
    });
    let summary = serde_json::to_string(&summary).map_err(js_err)?;
    Ok(DemuxOutput { evidence: bytes, summary })
}

/// Two-pass streaming `calibrate-run` builder: holds only one sample's evidence in memory at a time.
#[wasm_bindgen]
pub struct WasmCalibrationBuilder {
    inner: pass2::CalibrationBuilder,
}

#[wasm_bindgen]
impl WasmCalibrationBuilder {
    #[wasm_bindgen(constructor)]
    pub fn new(run_name: &str, min_parent: Option<u32>) -> Self {
        Self {
            inner: pass2::CalibrationBuilder::new(run_name.to_string(), min_parent.unwrap_or(50) as u64),
        }
    }

    pub fn observe_majors(&mut self, evidence_bytes: &[u8]) -> Result<(), JsValue> {
        let ev = call::decode_evidence(evidence_bytes).map_err(js_err)?;
        self.inner.observe_majors(&ev);
        Ok(())
    }

    pub fn begin_counts(&mut self) {
        self.inner.begin_counts();
    }

    pub fn observe_counts(&mut self, evidence_bytes: &[u8]) -> Result<(), JsValue> {
        let ev = call::decode_evidence(evidence_bytes).map_err(js_err)?;
        self.inner.observe_counts(&ev);
        Ok(())
    }

    /// Consumes the builder and returns the pinned `calibration.tsv` text (bit-for-bit identical to
    /// native `twain calibrate-run`).
    pub fn finish(self) -> Result<String, JsValue> {
        self.inner.finish().to_tsv().map_err(js_err)
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct CallOptsJson {
    log10p: Option<f64>,
    min_share: Option<f64>,
    min_reads: Option<u64>,
    min_parent: Option<u64>,
    pseudo: Option<f64>,
    phi: Option<f64>,
    db_weight: Option<f64>,
    kappa: Option<f64>,
    eta: Option<f64>,
    cycles: Option<f64>,
    alpha: Option<f64>,
    cmax: Option<usize>,
    max_depth_ratio: Option<f64>,
    min_depth_ratio: Option<f64>,
    sigma_n: Option<f64>,
    no_site_rates: Option<bool>,
    no_double_jackpots: Option<bool>,
    leave_one_out: Option<bool>,
}

#[derive(Serialize)]
struct CallSummaryJson {
    sample: String,
    pairs: u64,
    loci_called: usize,
    total_calls: usize,
    minor_calls: usize,
    prior_genomes: Option<f64>,
    genomes: f64,
    damage: f64,
    detection_share: f64,
}

#[wasm_bindgen]
pub struct CallOutput {
    clusters_rows: String,
    calls_rows: String,
    sample_row: String,
    summary: String,
}

#[wasm_bindgen]
impl CallOutput {
    #[wasm_bindgen(getter)]
    pub fn clusters_rows(&self) -> String {
        self.clusters_rows.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn calls_rows(&self) -> String {
        self.calls_rows.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn sample_row(&self) -> String {
        self.sample_row.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn summary_json(&self) -> String {
        self.summary.clone()
    }
}

/// Reusable calibrated caller (holds pinned `CalibratedContext` and optional `db.tsv` once per
/// worker, calls any number of samples independently with exact R7 batch invariance and zero
/// per-sample cloning of `Calibration` or `db`).
#[wasm_bindgen]
pub struct WasmCaller {
    ctx: pass2::CalibratedContext,
    params: pass2::Params,
}

fn resolve_call_opts(
    options_json: Option<&str>,
    db: HashMap<(String, Vec<u8>), f64>,
) -> Result<(pass2::Params, bool, bool), JsValue> {
    let o: CallOptsJson = match options_json {
        Some(s) if !s.trim().is_empty() => serde_json::from_str(s).map_err(js_err)?,
        _ => CallOptsJson::default(),
    };
    let sigma_val = o.sigma_n.unwrap_or(0.7);
    let site_rates = !o.no_site_rates.unwrap_or(false);
    let leave_one_out = o.leave_one_out.unwrap_or(true);
    let jackpot = pass2::Jackpot {
        kappa: o.kappa.unwrap_or(0.03),
        eta: o.eta.unwrap_or(0.9),
        cycles: o.cycles.unwrap_or(30.0),
        alpha: o.alpha.unwrap_or(8.0),
        cmax: o.cmax.unwrap_or(8),
        max_depth_ratio: o.max_depth_ratio.unwrap_or(1.0),
        min_depth_ratio: o.min_depth_ratio.unwrap_or(1.0),
        sigma_n: (sigma_val > 0.0).then_some(sigma_val),
        site_rates,
        densities: HashMap::new(),
    };
    let params = pass2::Params {
        log10p: o.log10p.unwrap_or(5.0),
        min_share: o.min_share.unwrap_or(0.005),
        min_reads: o.min_reads.unwrap_or(3),
        min_parent: o.min_parent.unwrap_or(50),
        pseudo: o.pseudo.unwrap_or(2000.0),
        phi: o.phi.unwrap_or(0.25),
        jackpot: Some(jackpot),
        double_jackpots: !o.no_double_jackpots.unwrap_or(false),
        db,
        db_weight: o.db_weight.unwrap_or(1.0),
    };
    Ok((params, site_rates, leave_one_out))
}

#[wasm_bindgen]
impl WasmCaller {
    #[wasm_bindgen(constructor)]
    pub fn new(
        calibration_tsv: &str,
        db_tsv: Option<String>,
        options_json: Option<String>,
    ) -> Result<WasmCaller, JsValue> {
        let cal = pass2::Calibration::parse(calibration_tsv).map_err(js_err)?;
        let db = match db_tsv.as_deref() {
            Some(s) if !s.trim().is_empty() => pass2::parse_db_str(s).map_err(js_err)?,
            _ => HashMap::new(),
        };
        let (params, site_rates, leave_one_out) = resolve_call_opts(options_json.as_deref(), db)?;
        let ctx = pass2::CalibratedContext::new(cal, leave_one_out, site_rates);
        Ok(Self { ctx, params })
    }

    pub fn call_sample(
        &mut self,
        sample: &str,
        evidence_bytes: &[u8],
        density: Option<f64>,
    ) -> Result<CallOutput, JsValue> {
        let ev = call::decode_evidence(evidence_bytes).map_err(js_err)?;
        if let Some(j) = &mut self.params.jackpot {
            j.densities.clear();
            if let Some(d) = density {
                if d.is_finite() && d > 0.0 {
                    j.densities.insert(sample.to_string(), d);
                }
            }
        }
        let res = call::call_sample_with_context(sample, &ev, &self.ctx, &self.params).map_err(js_err)?;
        let summary = serde_json::to_string(&CallSummaryJson {
            sample: sample.to_string(),
            pairs: res.pairs,
            loci_called: res.loci_called,
            total_calls: res.total_calls,
            minor_calls: res.minor_calls,
            prior_genomes: res.prior_genomes,
            genomes: res.genomes,
            damage: res.damage,
            detection_share: res.detection_share,
        })
        .map_err(js_err)?;
        Ok(CallOutput {
            clusters_rows: res.clusters_rows,
            calls_rows: res.calls_rows,
            sample_row: res.sample_row,
            summary,
        })
    }
}

#[wasm_bindgen]
pub fn clusters_header() -> String {
    call::CLUSTERS_HEADER.to_string()
}

#[wasm_bindgen]
pub fn calls_header() -> String {
    call::CALLS_HEADER.to_string()
}

#[wasm_bindgen]
pub fn samples_header() -> String {
    call::SAMPLES_HEADER.to_string()
}

fn deserialize_nullable_i64<'de, D>(deserializer: D) -> Result<Option<Option<i64>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<i64>::deserialize(deserializer)?))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct AnnotateOptsJson {
    /// Omitted (`None`) -> default (`Some(5)`); explicit `null` (`Some(None)`) -> disable homopolymer masking.
    #[serde(deserialize_with = "deserialize_nullable_i64")]
    homopolymer_threshold: Option<Option<i64>>,
    masking: Option<bool>,
    alignment_threshold: Option<f64>,
    collapse: Option<bool>,
}

#[wasm_bindgen]
pub struct AnnotateOutput {
    allele_data: String,
    allele_data_collapsed: String,
    alignments_filename: String,
    alignments: String,
}

#[wasm_bindgen]
impl AnnotateOutput {
    #[wasm_bindgen(getter)]
    pub fn allele_data(&self) -> String {
        self.allele_data.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn allele_data_collapsed(&self) -> String {
        self.allele_data_collapsed.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn alignments_filename(&self) -> String {
        self.alignments_filename.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn alignments(&self) -> String {
        self.alignments.clone()
    }
}

fn resolve_annotate_opts(options_json: Option<&str>) -> Result<annotate::InMemoryOptions, JsValue> {
    let o: AnnotateOptsJson = match options_json {
        Some(s) if !s.trim().is_empty() => serde_json::from_str(s).map_err(js_err)?,
        _ => AnnotateOptsJson::default(),
    };
    let def = annotate::InMemoryOptions::default();
    Ok(annotate::InMemoryOptions {
        homopolymer_threshold: o.homopolymer_threshold.unwrap_or(def.homopolymer_threshold),
        masking: o.masking.unwrap_or(def.masking),
        alignment_threshold: o.alignment_threshold.unwrap_or(def.alignment_threshold),
        collapse: o.collapse.unwrap_or(def.collapse),
    })
}

#[wasm_bindgen]
pub fn annotate_clusters(
    clusters_tsv: &str,
    reference_fasta: &str,
    amplicon_info_tsv: &str,
    trf_mask_fasta: Option<String>,
    options_json: Option<String>,
) -> Result<AnnotateOutput, JsValue> {
    let opts = resolve_annotate_opts(options_json.as_deref())?;
    let out = annotate::annotate_in_memory(
        clusters_tsv,
        reference_fasta,
        amplicon_info_tsv,
        trf_mask_fasta.as_deref(),
        &opts,
    )
    .map_err(js_err)?;
    Ok(AnnotateOutput {
        allele_data: out.allele_data,
        allele_data_collapsed: out.allele_data_collapsed,
        alignments_filename: out.alignments_filename,
        alignments: out.alignments,
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct RichAnnotateOptsJson {
    alignment_threshold: Option<f64>,
    hp_min_run: Option<usize>,
    str_min_copies_p2: Option<usize>,
    str_min_copies: Option<usize>,
    str_max_period: Option<usize>,
}

#[wasm_bindgen]
pub struct RichAnnotateWasmOutput {
    haplotypes_tsv: String,
    alleles_tsv: String,
    tracts_tsv: String,
    aa_calls_tsv: String,
    aa_haplotypes_tsv: String,
    aa_variants_tsv: String,
    summary_json: String,
}

#[wasm_bindgen]
impl RichAnnotateWasmOutput {
    #[wasm_bindgen(getter)]
    pub fn haplotypes_tsv(&self) -> String {
        self.haplotypes_tsv.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn alleles_tsv(&self) -> String {
        self.alleles_tsv.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn tracts_tsv(&self) -> String {
        self.tracts_tsv.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn aa_calls_tsv(&self) -> String {
        self.aa_calls_tsv.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn aa_haplotypes_tsv(&self) -> String {
        self.aa_haplotypes_tsv.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn aa_variants_tsv(&self) -> String {
        self.aa_variants_tsv.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn summary_json(&self) -> String {
        self.summary_json.clone()
    }
}

/// Lossless canonical annotation from `calls.tsv` plus optional amino-acid / resistance marker
/// calling (`markers_tsv`, `cds_tsv`), completely in memory.
#[wasm_bindgen]
pub fn annotate_rich_calls(
    calls_tsv: &str,
    reference_fasta: &str,
    amplicon_info_tsv: &str,
    markers_tsv: Option<String>,
    cds_tsv: Option<String>,
    options_json: Option<String>,
) -> Result<RichAnnotateWasmOutput, JsValue> {
    let o: RichAnnotateOptsJson = match options_json.as_deref() {
        Some(s) if !s.trim().is_empty() => serde_json::from_str(s).map_err(js_err)?,
        _ => RichAnnotateOptsJson::default(),
    };
    let def = annotate::rich::RichOptions::default();
    let rich_opts = annotate::rich::RichOptions {
        alignment_threshold: o.alignment_threshold.unwrap_or(def.alignment_threshold),
        hp_min_run: o.hp_min_run.unwrap_or(def.hp_min_run),
        str_min_copies_p2: o.str_min_copies_p2.unwrap_or(def.str_min_copies_p2),
        str_min_copies: o.str_min_copies.unwrap_or(def.str_min_copies),
        str_max_period: o.str_max_period.unwrap_or(def.str_max_period),
    };
    let rich = annotate::rich::annotate_rich_in_memory(
        calls_tsv,
        reference_fasta,
        amplicon_info_tsv,
        &rich_opts,
    )
    .map_err(js_err)?;

    let (aa_calls_tsv, aa_haplotypes_tsv, aa_variants_tsv, aa_summary) =
        if markers_tsv.as_deref().is_some_and(|s| !s.trim().is_empty())
            || cds_tsv.as_deref().is_some_and(|s| !s.trim().is_empty())
        {
            let aa = annotate::aa::annotate_aa_in_memory(
                &rich.haplotypes_tsv,
                &rich.alleles_tsv,
                reference_fasta,
                amplicon_info_tsv,
                markers_tsv.as_deref(),
                cds_tsv.as_deref(),
            )
            .map_err(js_err)?;
            (aa.aa_calls_tsv, aa.aa_haplotypes_tsv, aa.aa_variants_tsv, Some(aa.summary))
        } else {
            (String::new(), String::new(), String::new(), None)
        };

    let summary_json = serde_json::json!({
        "total_allele_rows": rich.summary.total_allele_rows,
        "unique_haplotypes": rich.summary.unique_haplotypes,
        "unique_core_haplotypes": rich.summary.unique_core_haplotypes,
        "status_counts": rich.summary.status_counts,
        "core_unstable_count": rich.summary.core_unstable_count,
        "repeat_complex_count": rich.summary.repeat_complex_count,
        "aa": aa_summary.map(|s| serde_json::json!({
            "aa_call_rows": s.aa_call_rows,
            "aa_haplotype_rows": s.aa_haplotype_rows,
            "aa_variant_rows": s.aa_variant_rows,
            "novel_nonsyn_rows": s.novel_nonsyn_rows,
            "covered_markers": s.covered_markers,
        })),
    })
    .to_string();

    Ok(RichAnnotateWasmOutput {
        haplotypes_tsv: rich.haplotypes_tsv,
        alleles_tsv: rich.alleles_tsv,
        tracts_tsv: rich.tracts_tsv,
        aa_calls_tsv,
        aa_haplotypes_tsv,
        aa_variants_tsv,
        summary_json,
    })
}

#[wasm_bindgen]
pub struct ProjectWasmOutput {
    primary_tsv: String,
    uncollapsed_tsv: String,
    report_json: String,
}

#[wasm_bindgen]
impl ProjectWasmOutput {
    #[wasm_bindgen(getter)]
    pub fn primary_tsv(&self) -> String {
        self.primary_tsv.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn uncollapsed_tsv(&self) -> String {
        self.uncollapsed_tsv.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn report_json(&self) -> String {
        self.report_json.clone()
    }
}

fn parse_policy_json(policy_json: Option<&str>) -> Result<annotate::project::FilterPolicy, JsValue> {
    match policy_json {
        Some(s) if !s.trim().is_empty() => {
            annotate::project::FilterPolicy::from_json_with_preset_defaults(s).map_err(js_err)
        }
        _ => Ok(annotate::project::FilterPolicy::default()),
    }
}

/// Pure, stateless projection of `alleles.tsv` + `haplotypes.tsv` into collapsed and uncollapsed
/// allele tables according to `policy_json`.
#[wasm_bindgen]
pub fn project_alleles_tsv(
    alleles_tsv: &str,
    haplotypes_tsv: &str,
    policy_json: Option<String>,
    reference_fasta: Option<String>,
    trf_mask_fasta: Option<String>,
) -> Result<ProjectWasmOutput, JsValue> {
    let policy = parse_policy_json(policy_json.as_deref())?;
    let proj = annotate::project::project_alleles_with_mask(
        alleles_tsv,
        haplotypes_tsv,
        reference_fasta.as_deref(),
        trf_mask_fasta.as_deref(),
        &policy,
    )
    .map_err(js_err)?;
    let report_json = serde_json::to_string(&proj.report).map_err(js_err)?;
    Ok(ProjectWasmOutput {
        primary_tsv: proj.primary_tsv,
        uncollapsed_tsv: proj.uncollapsed_tsv,
        report_json,
    })
}

/// Pure, stateless rollup of `aa_calls.tsv` into `resistance_summary.tsv` v2.
#[wasm_bindgen]
pub fn project_resistance_tsv(
    aa_calls_tsv: &str,
    policy_json: Option<String>,
) -> Result<ProjectWasmOutput, JsValue> {
    let policy = parse_policy_json(policy_json.as_deref())?;
    let (primary_tsv, report) = annotate::project::project_resistance_summary(aa_calls_tsv, &policy)
        .map_err(js_err)?;
    let report_json = serde_json::to_string(&report).map_err(js_err)?;
    Ok(ProjectWasmOutput {
        primary_tsv,
        uncollapsed_tsv: String::new(),
        report_json,
    })
}

/// Unified Rust/WASM resistance projection engine: returns the complete structured
/// `ResistanceBundle` JSON (calls, curated phased windows, 4-state multi-locus profiles & OR
/// rollups, stratified per-allele & haplotype prevalence with Wilson 95% CIs, filtered novel
/// CDS variants, control validation, negative-control leaks, and read-accounting report).
#[wasm_bindgen]
pub fn project_resistance_bundle_wasm(
    aa_calls_tsv: &str,
    aa_variants_tsv: Option<String>,
    alleles_tsv: Option<String>,
    haplotypes_tsv: Option<String>,
    policy_json: Option<String>,
    universe_json: Option<String>,
    cohort_json: Option<String>,
) -> Result<String, JsValue> {
    let policy = parse_policy_json(policy_json.as_deref())?;
    let universe: Option<annotate::resistance::ResistanceUniverse> = match universe_json.as_deref() {
        Some(s) if !s.trim().is_empty() => Some(serde_json::from_str(s).map_err(js_err)?),
        _ => None,
    };
    let cohort: Option<annotate::resistance::CohortConfig> = match cohort_json.as_deref() {
        Some(s) if !s.trim().is_empty() => Some(serde_json::from_str(s).map_err(js_err)?),
        _ => None,
    };
    let input = annotate::resistance::ResistanceProjectInput {
        aa_calls_tsv,
        aa_variants_tsv: aa_variants_tsv.as_deref().filter(|s| !s.trim().is_empty()),
        alleles_tsv: alleles_tsv.as_deref().filter(|s| !s.trim().is_empty()),
        haplotypes_tsv: haplotypes_tsv.as_deref().filter(|s| !s.trim().is_empty()),
        catalog: None,
        universe: universe.as_ref(),
        cohort: cohort.as_ref(),
    };
    let bundle = annotate::resistance::project_resistance_bundle(&input, &policy).map_err(js_err)?;
    serde_json::to_string(&bundle).map_err(js_err)
}

/// Deterministic TSV formatter over the unified resistance projection engine for Export Studio
/// and CLI parity. Supported `format` values: `summary`, `allele_prev`, `haplotype_prev`,
/// `sample_profiles`, `matrix`, `wsaf_matrix`, `novel`, `resmarker`, `resmarker_mhap`.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn project_resistance_export_wasm(
    aa_calls_tsv: &str,
    aa_haplotypes_tsv: Option<String>,
    aa_variants_tsv: Option<String>,
    alleles_tsv: Option<String>,
    haplotypes_tsv: Option<String>,
    policy_json: Option<String>,
    format: &str,
    universe_json: Option<String>,
    cohort_json: Option<String>,
) -> Result<ProjectWasmOutput, JsValue> {
    let policy = parse_policy_json(policy_json.as_deref())?;
    let universe: Option<annotate::resistance::ResistanceUniverse> = match universe_json.as_deref() {
        Some(s) if !s.trim().is_empty() => Some(serde_json::from_str(s).map_err(js_err)?),
        _ => None,
    };
    let cohort: Option<annotate::resistance::CohortConfig> = match cohort_json.as_deref() {
        Some(s) if !s.trim().is_empty() => Some(serde_json::from_str(s).map_err(js_err)?),
        _ => None,
    };
    let alleles_opt = alleles_tsv.as_deref().filter(|s| !s.trim().is_empty());
    let haps_opt = haplotypes_tsv.as_deref().filter(|s| !s.trim().is_empty());
    let variants_opt = aa_variants_tsv.as_deref().filter(|s| !s.trim().is_empty());
    let aa_haps_opt = aa_haplotypes_tsv.as_deref().filter(|s| !s.trim().is_empty());

    let fmt_lc = format.trim().to_ascii_lowercase();
    let (primary_tsv, report) = match fmt_lc.as_str() {
        "resmarker" => {
            let tsv = annotate::resistance::format_mad4hatter_resmarker_tsv(
                aa_calls_tsv,
                alleles_opt,
                haps_opt,
                &policy,
            )
            .map_err(js_err)?;
            let input = annotate::resistance::ResistanceProjectInput {
                aa_calls_tsv,
                aa_variants_tsv: None,
                alleles_tsv: alleles_opt,
                haplotypes_tsv: haps_opt,
                catalog: None,
                universe: universe.as_ref(),
                cohort: cohort.as_ref(),
            };
            let bundle = annotate::resistance::project_resistance_bundle(&input, &policy).map_err(js_err)?;
            (tsv, bundle.report)
        }
        "resmarker_mhap" => {
            let tsv = annotate::resistance::format_mad4hatter_mhap_tsv(
                aa_calls_tsv,
                aa_haps_opt,
                alleles_opt,
                haps_opt,
                &policy,
            )
            .map_err(js_err)?;
            let input = annotate::resistance::ResistanceProjectInput {
                aa_calls_tsv,
                aa_variants_tsv: None,
                alleles_tsv: alleles_opt,
                haplotypes_tsv: haps_opt,
                catalog: None,
                universe: universe.as_ref(),
                cohort: cohort.as_ref(),
            };
            let bundle = annotate::resistance::project_resistance_bundle(&input, &policy).map_err(js_err)?;
            (tsv, bundle.report)
        }
        _ => {
            let input = annotate::resistance::ResistanceProjectInput {
                aa_calls_tsv,
                aa_variants_tsv: variants_opt,
                alleles_tsv: alleles_opt,
                haplotypes_tsv: haps_opt,
                catalog: None,
                universe: universe.as_ref(),
                cohort: cohort.as_ref(),
            };
            let bundle = annotate::resistance::project_resistance_bundle(&input, &policy).map_err(js_err)?;
            let tsv = match fmt_lc.as_str() {
                "summary" => annotate::resistance::format_resistance_summary_tsv(&bundle, &policy.columns),
                "allele_prev" | "prevalence" | "sl_summary" => {
                    annotate::resistance::format_allele_prevalence_tsv(&bundle)
                }
                "haplotype_prev" | "haplotypes" | "ml_summary" => {
                    annotate::resistance::format_haplotype_prevalence_tsv(&bundle)
                }
                "sample_profiles" => annotate::resistance::format_sample_profiles_tsv(&bundle),
                "matrix" | "genotype_matrix" => {
                    annotate::resistance::format_genotype_matrix_tsv(&bundle, cohort.as_ref(), false)
                }
                "wsaf_matrix" => {
                    annotate::resistance::format_genotype_matrix_tsv(&bundle, cohort.as_ref(), true)
                }
                "novel" => annotate::resistance::format_novel_variants_tsv(&bundle),
                other => {
                    return Err(js_err(format!(
                        "unknown resistance export format '{other}' (expected summary, allele_prev, haplotype_prev, sample_profiles, matrix, wsaf_matrix, novel, resmarker, or resmarker_mhap)"
                    )))
                }
            }
            .map_err(js_err)?;
            (tsv, bundle.report)
        }
    };
    let report_json = serde_json::to_string(&report).map_err(js_err)?;
    Ok(ProjectWasmOutput {
        primary_tsv,
        uncollapsed_tsv: String::new(),
        report_json,
    })
}

/// Returns the bundled curated clinical resistance catalog JSON (`panel/resistance_catalog.json`).
#[wasm_bindgen]
pub fn resistance_catalog_json() -> String {
    annotate::catalog::BUNDLED_CATALOG_JSON.to_string()
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ContamOptsJson {
    negative_patterns: Option<Vec<String>>,
    default_rate: Option<f64>,
    match_fraction: Option<f64>,
    rate_quantile: Option<f64>,
    max_negative_fraction: Option<f64>,
    plate_match: Option<bool>,
}

#[derive(Serialize)]
struct ContamSummaryJson {
    rate: f64,
    negatives: usize,
    n_flags: usize,
}

#[wasm_bindgen]
pub struct ContamOutput {
    calls_tsv: String,
    flags_tsv: String,
    contamination_tsv: String,
    summary: String,
}

#[wasm_bindgen]
impl ContamOutput {
    #[wasm_bindgen(getter)]
    pub fn calls_tsv(&self) -> String {
        self.calls_tsv.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn flags_tsv(&self) -> String {
        self.flags_tsv.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn contamination_tsv(&self) -> String {
        self.contamination_tsv.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn summary_json(&self) -> String {
        self.summary.clone()
    }
}

/// Two-pass streaming plate-level contamination detector (`cross_talk` + `plate_match`).
#[wasm_bindgen]
pub struct WasmContamBuilder {
    inner: contam::StreamingContam,
}

fn resolve_contam_opts(options_json: Option<&str>) -> Result<contam::Params, JsValue> {
    let o: ContamOptsJson = match options_json {
        Some(s) if !s.trim().is_empty() => serde_json::from_str(s).map_err(js_err)?,
        _ => ContamOptsJson::default(),
    };
    Ok(contam::Params {
        negative_patterns: o
            .negative_patterns
            .unwrap_or_else(|| vec!["neg".into(), "blank".into(), "water".into(), "ntc".into()])
            .into_iter()
            .map(|s| s.to_ascii_lowercase())
            .collect(),
        default_rate: o.default_rate.unwrap_or(1e-5),
        match_fraction: o.match_fraction.unwrap_or(0.5),
        rate_quantile: o.rate_quantile.unwrap_or(0.75),
        max_negative_fraction: o.max_negative_fraction.unwrap_or(1e-4),
        plate_match: o.plate_match.unwrap_or(false),
    })
}

#[wasm_bindgen]
impl WasmContamBuilder {
    #[wasm_bindgen(constructor)]
    pub fn new(options_json: Option<String>) -> Result<WasmContamBuilder, JsValue> {
        let params = resolve_contam_opts(options_json.as_deref())?;
        Ok(Self { inner: contam::StreamingContam::new(params) })
    }

    /// Pass 1: observe one sample's evidence blob and its `calls_rows` (without header).
    pub fn observe_sample(&mut self, sample: &str, evidence_bytes: &[u8], calls_rows: &str) -> Result<(), JsValue> {
        let ev = call::decode_evidence(evidence_bytes).map_err(js_err)?;
        self.inner.observe_sample(sample, &ev, calls_rows);
        Ok(())
    }

    /// Pass 2: sum plate-wide read totals for alleles that are major in at least one sample.
    pub fn observe_totals(&mut self, evidence_bytes: &[u8]) -> Result<(), JsValue> {
        let ev = call::decode_evidence(evidence_bytes).map_err(js_err)?;
        self.inner.observe_totals(&ev);
        Ok(())
    }

    /// Consumes the builder and returns enriched `calls.tsv`, `flags.tsv`, and `contamination.tsv`.
    pub fn finish(self) -> Result<ContamOutput, JsValue> {
        let out = self.inner.finish().map_err(js_err)?;
        let summary = serde_json::to_string(&ContamSummaryJson {
            rate: out.rate,
            negatives: out.negatives,
            n_flags: out.n_flags,
        })
        .map_err(js_err)?;
        Ok(ContamOutput {
            calls_tsv: out.calls_tsv,
            flags_tsv: out.flags_tsv,
            contamination_tsv: out.contamination_tsv,
            summary,
        })
    }
}

/// Builds the canonical deterministic `PlateProvenance` JSON for a completed plate run using the
/// exact resolved defaults, `BuildInfo`, and `fnv1a64` input digests shared with native `twain`.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn build_plate_provenance_json(
    run_name: &str,
    amplicon_info_tsv: &str,
    reference_fasta: &str,
    trf_mask_fasta: Option<String>,
    densities_canonical: Option<String>,
    calibration_tsv: &str,
    calibration_pinned: bool,
    db_tsv: Option<String>,
    demux_options_json: Option<String>,
    call_options_json: Option<String>,
    contam_enabled: bool,
    contam_options_json: Option<String>,
    annotate_enabled: bool,
    annotate_options_json: Option<String>,
    input_sources_json: Option<String>,
    rich_annotate_json: Option<String>,
) -> Result<String, JsValue> {
    let input_sources = input_sources_json
        .as_deref()
        .map(provenance::parse_input_sources_json)
        .transpose()
        .map_err(|e| JsValue::from_str(&format!("{e:#}")))?;
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct RichProvArgs {
        alignment_threshold: Option<f64>,
        hp_min_run: Option<usize>,
        str_min_copies_p2: Option<usize>,
        str_min_copies: Option<usize>,
        str_max_period: Option<usize>,
        markers_tsv: Option<String>,
        cds_tsv: Option<String>,
        default_projection: Option<String>,
        markers_schema_version: Option<u32>,
    }
    let rich_annotate = match rich_annotate_json.as_deref() {
        Some(s) if !s.trim().is_empty() => {
            let r: RichProvArgs = serde_json::from_str(s).map_err(js_err)?;
            let def = annotate::rich::RichOptions::default();
            Some(provenance::RichAnnotateProvenance {
                input: "calls.tsv".to_string(),
                alignment_threshold: r.alignment_threshold.unwrap_or(def.alignment_threshold),
                hp_min_run: r.hp_min_run.unwrap_or(def.hp_min_run),
                str_min_copies_p2: r.str_min_copies_p2.unwrap_or(def.str_min_copies_p2),
                str_min_copies: r.str_min_copies.unwrap_or(def.str_min_copies),
                str_max_period: r.str_max_period.unwrap_or(def.str_max_period),
                markers: r
                    .markers_tsv
                    .as_deref()
                    .filter(|t| !t.trim().is_empty())
                    .map(|t| provenance::FileDigest::from_bytes("markers.tsv", t.as_bytes())),
                cds: r
                    .cds_tsv
                    .as_deref()
                    .filter(|t| !t.trim().is_empty())
                    .map(|t| provenance::FileDigest::from_bytes("cds.tsv", t.as_bytes())),
                default_projection: r
                    .default_projection
                    .unwrap_or_else(|| "on_demand".to_string()),
                markers_schema_version: Some(
                    r.markers_schema_version
                        .unwrap_or(provenance::MARKERS_SCHEMA_VERSION),
                ),
            })
        }
        _ => None,
    };
    let demux_opts = resolve_demux_opts(demux_options_json.as_deref())?;
    let (call_params, _site_rates, leave_one_out) =
        resolve_call_opts(call_options_json.as_deref(), HashMap::new())?;
    let contam_params = if contam_enabled {
        Some(resolve_contam_opts(contam_options_json.as_deref())?)
    } else {
        None
    };
    let annotate_opts = if annotate_enabled {
        Some(resolve_annotate_opts(annotate_options_json.as_deref())?)
    } else {
        None
    };
    let cal = pass2::Calibration::parse(calibration_tsv).map_err(js_err)?;
    let db_ref = match db_tsv.as_deref() {
        Some(s) if !s.trim().is_empty() => Some(provenance::DbRef {
            name: "db.tsv".to_string(),
            content_hash: pass2::db_content_hash(s),
        }),
        _ => None,
    };
    let densities_fnv1a64 = densities_canonical
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|s| provenance::fnv1a64_hex(s.as_bytes()));
    let use_trf = annotate_opts.as_ref().is_some_and(|a| a.masking);
    let trf_mask = if use_trf {
        trf_mask_fasta
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|s| provenance::FileDigest::from_bytes("trf_mask.fasta", s.as_bytes()))
    } else {
        None
    };
    let prov = provenance::PlateProvenance {
        schema_version: provenance::PROVENANCE_SCHEMA_VERSION,
        twain: provenance::BuildInfo::current(true),
        run: run_name.to_string(),
        inputs: provenance::PlateInputsProvenance {
            amplicon_info: provenance::FileDigest::from_bytes("amplicon_info.tsv", amplicon_info_tsv.as_bytes()),
            reference: provenance::FileDigest::from_bytes("reference.fasta", reference_fasta.as_bytes()),
            trf_mask,
            densities_fnv1a64,
            calibration: provenance::CalibrationRef::from_calibration(&cal, calibration_pinned, leave_one_out),
            db: db_ref,
        },
        demux: provenance::DemuxParamsProvenance::from(&demux_opts),
        pass1: provenance::Pass1ParamsProvenance { max_ee: demux_opts.max_ee },
        call: provenance::CallParamsProvenance {
            mode: "model".to_string(),
            min_reads: call_params.min_reads,
            min_share: call_params.min_share,
            model: Some(provenance::ModelParamsProvenance::from(&call_params)),
            contamination: contam_params.as_ref().map(provenance::ContamParamsProvenance::from),
        },
        annotate: annotate_opts.map(|a| provenance::AnnotateParamsProvenance {
            collapse: a.collapse,
            alignment_threshold: a.alignment_threshold,
            masking: a.masking,
            homopolymer_threshold: if a.masking { a.homopolymer_threshold } else { None },
        }),
        rich_annotate,
        input_sources,
    };
    provenance::to_pretty_json(&prov).map_err(js_err)
}

/// Computes a MAD4HatTeR-compatible TRF tandem-repeat mask FASTA (`2 7 7 80 10 25 3`) in pure
/// Rust for custom panels that do not ship a pre-computed `*_trf.mask` file.
#[wasm_bindgen]
pub fn compute_trf_mask_fasta(reference_fasta: &str) -> String {
    annotate::trf::compute_trf_mask_fasta(reference_fasta)
}

/// Streaming single-run allele evidence bundle builder directly from Pass-1 `.tpe1` files (TPE2
/// format).
/// Produces a canonical, sample-ID-free `db_bundle.tsv` identical to native `twain db-bundle`.
#[wasm_bindgen]
pub struct WasmBundleBuilder {
    inner: db::EvidenceBundleBuilder,
}

#[wasm_bindgen]
impl WasmBundleBuilder {
    #[wasm_bindgen(constructor)]
    pub fn new(run_name: &str, panel: Option<String>) -> Self {
        Self {
            inner: db::EvidenceBundleBuilder::new(
                run_name.to_string(),
                db::BundleThresholds::default(),
                db::BundleMetadata { panel, ..Default::default() },
            ),
        }
    }

    pub fn observe_sample(&mut self, evidence_bytes: &[u8]) -> Result<(), JsValue> {
        let ev = call::decode_evidence(evidence_bytes).map_err(js_err)?;
        self.inner.observe_sample(&ev);
        Ok(())
    }

    pub fn finish(self) -> Result<String, JsValue> {
        self.inner.finish().to_tsv().map_err(js_err)
    }
}

/// Compiles one or more per-run `db_bundle.tsv` strings (passed as a JSON array of strings)
/// into a canonical `db.tsv` allele prior snapshot ready for `WasmCaller`.
#[wasm_bindgen]
pub fn compile_prior_from_bundles(bundle_tsvs_json: &str) -> Result<String, JsValue> {
    let tsvs: Vec<String> = serde_json::from_str(bundle_tsvs_json).map_err(js_err)?;
    let mut bundles = Vec::with_capacity(tsvs.len());
    for text in &tsvs {
        bundles.push(db::Bundle::parse(text).map_err(js_err)?);
    }
    db::compile_snapshot_from_bundles(&bundles, &db::CompileOptions::default()).map_err(js_err)
}
