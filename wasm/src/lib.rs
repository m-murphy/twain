//! WebAssembly bindings for local-first streaming `twain` execution in browsers and Node.js.
//!
//! Designed for Web Workers with `FileReaderSync` (chunked `std::io::Read` over arbitrarily large
//! `.fastq.gz` files) and OPFS scratch storage for compact per-sample Pass-1 evidence blobs.

use js_sys::{Function, Uint8Array};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{self, Read};
use twain::{annotate, call, chemistry, contam, db, demux, filter, pass2, provenance};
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

#[derive(Deserialize, Default)]
#[serde(default)]
struct DemuxOptsJson {
    min_len: Option<usize>,
    quality: Option<i32>,
    nextseq: Option<bool>,
    chemistry: Option<String>,
    errors: Option<f64>,
    trim_left: Option<usize>,
    trunc_q: Option<u8>,
    filter_min_len: Option<usize>,
    max_ee: Option<f64>,
    keep_phix: Option<bool>,
}

#[derive(Serialize)]
struct DemuxSummaryJson {
    input_pairs: u64,
    no_dimers: u64,
    amplicon_pairs: u64,
    filtered_pairs: u64,
    loci_with_reads: usize,
    merged_pairs: u64,
    dropped_pairs: u64,
    evidence_bytes: usize,
    dropped_dimer: u64,
    dropped_no_fwd_primer: u64,
    dropped_no_rev_primer: u64,
    dropped_short_after_trim: u64,
    filter_dropped_short: u64,
    filter_dropped_n: u64,
    filter_dropped_ee: u64,
    filter_dropped_phix: u64,
    nextseq_used: bool,
    chemistry_source: String,
    instrument_id: Option<String>,
    platform: Option<String>,
    flowcell_id: Option<String>,
    sequencing_run: Option<String>,
    multiple_runs_in_file: bool,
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

fn resolve_demux_opts(options_json: Option<&str>) -> Result<demux::StreamOptions, JsValue> {
    let parsed: DemuxOptsJson = match options_json {
        Some(s) if !s.trim().is_empty() => serde_json::from_str(s).map_err(js_err)?,
        _ => DemuxOptsJson::default(),
    };
    let def = demux::StreamOptions::default();
    let chemistry_mode = match parsed.chemistry.as_deref() {
        Some(s) if !s.trim().is_empty() => Some(chemistry::ChemistryMode::parse_str(s).map_err(js_err)?),
        _ => None,
    };
    Ok(demux::StreamOptions {
        min_len: parsed.min_len.unwrap_or(def.min_len),
        quality: parsed.quality.unwrap_or(def.quality),
        nextseq: parsed.nextseq.unwrap_or(def.nextseq),
        chemistry: chemistry_mode,
        errors: parsed.errors.unwrap_or(def.errors),
        filter: filter::FilterParams {
            trim_left: parsed.trim_left.unwrap_or(def.filter.trim_left),
            trunc_q: parsed.trunc_q.unwrap_or(def.filter.trunc_q),
            min_len: parsed.filter_min_len.unwrap_or(def.filter.min_len),
            max_ee: parsed.max_ee.unwrap_or(def.filter.max_ee),
            rm_phix: !parsed.keep_phix.unwrap_or(false),
        },
    })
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
/// demux + trim + filter + derep + Pass-1 pair merging, returning a compact zlib-compressed
/// Pass-1 evidence blob ready for OPFS scratch storage.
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
    let summary = serde_json::to_string(&DemuxSummaryJson {
        input_pairs: sum.input_pairs,
        no_dimers: sum.no_dimers,
        amplicon_pairs: sum.amplicon_pairs,
        filtered_pairs: sum.filtered_pairs,
        loci_with_reads: sum.loci_with_reads,
        merged_pairs: sum.merged_pairs,
        dropped_pairs: sum.dropped_pairs,
        evidence_bytes: bytes.len(),
        dropped_dimer: sum.stats.dropped_dimer,
        dropped_no_fwd_primer: sum.stats.dropped_no_fwd_primer,
        dropped_no_rev_primer: sum.stats.dropped_no_rev_primer,
        dropped_short_after_trim: sum.stats.dropped_short_after_trim,
        filter_dropped_short: sum.stats.filter_dropped_short,
        filter_dropped_n: sum.stats.filter_dropped_n,
        filter_dropped_ee: sum.stats.filter_dropped_ee,
        filter_dropped_phix: sum.stats.filter_dropped_phix,
        nextseq_used: sum.meta.nextseq_used,
        chemistry_source: sum.meta.chemistry_source,
        instrument_id: sum.meta.instrument_id,
        platform: sum.meta.platform,
        flowcell_id: sum.meta.flowcell_id,
        sequencing_run: sum.meta.sequencing_run,
        multiple_runs_in_file: sum.meta.multiple_runs_in_file,
    })
    .map_err(js_err)?;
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
) -> Result<String, JsValue> {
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
        demux: provenance::DemuxParamsProvenance {
            min_len: demux_opts.min_len,
            quality: demux_opts.quality,
            nextseq: demux_opts.nextseq,
            errors: demux_opts.errors,
            filter: provenance::FilterProvenance::from(&demux_opts.filter),
        },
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
    };
    provenance::to_pretty_json(&prov).map_err(js_err)
}

/// Streaming single-run allele evidence bundle builder directly from Pass-1 `.tpe1` blobs.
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
