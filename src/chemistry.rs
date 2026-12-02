//! Per-file sequencing chemistry and run-identity detection from FASTQ headers and read statistics.
//!
//! Used identically by native `twain demux` and WebAssembly `twain-wasm` so CLI and browser runs
//! produce bit-for-bit identical trimming decisions and run-grouping metadata:
//!
//! 1. **Header inspection (read 1, zero buffering):** Parses Illumina Casava 1.8+ / Element AVITI
//!    headers (`@<instrument>:<run>:<flowcell>:<lane>:<tile>:<x>:<y>`) and pre-Casava Illumina
//!    headers to extract `instrument_id`, `flowcell_id`, canonical `sequencing_run`
//!    (`<instrument>:<run>:<flowcell>`), platform label, and 2-colour vs. 4-colour chemistry.
//! 2. **Content fallback (only when `Auto` and header is stripped, e.g. `@SRR...`):** Inspects up
//!    to `PROBE_READS` pairs for Illumina RTA3/4 binned quality alphabets or 3' high-Q poly-G tail
//!    enrichment.

use crate::fastq::{Reader, Record};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::io::Read;

/// Maximum read pairs buffered when auto-detecting chemistry from stripped/non-Illumina headers.
pub const PROBE_READS: usize = 500;

/// User-selected chemistry policy for 3' quality trimming.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChemistryMode {
    /// Detect per file from instrument header, falling back to binned-Q / 3' poly-G heuristics.
    #[default]
    Auto,
    /// Always use two-colour (`--nextseq-trim`) poly-G trimming.
    #[serde(alias = "2colour", alias = "2color", alias = "nextseq")]
    TwoColour,
    /// Always use standard four-colour quality trimming.
    #[serde(alias = "4colour", alias = "4color", alias = "miseq")]
    FourColour,
}

impl ChemistryMode {
    pub fn parse_str(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "auto" => Ok(Self::Auto),
            "2colour" | "2color" | "two-colour" | "two-color" | "twocolour" | "nextseq" => {
                Ok(Self::TwoColour)
            }
            "4colour" | "4color" | "four-colour" | "four-color" | "fourcolour" | "miseq" => {
                Ok(Self::FourColour)
            }
            other => anyhow::bail!(
                "invalid --chemistry '{other}' (expected auto, 2colour, or 4colour)"
            ),
        }
    }

    /// Canonical name, as recorded in provenance: `"auto"`, `"2colour"` or `"4colour"`.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::TwoColour => "2colour",
            Self::FourColour => "4colour",
        }
    }
}

/// Detected per-file sequencing metadata and resolved trimming chemistry.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FastqMetadata {
    pub instrument_id: Option<String>,
    pub platform: Option<String>,
    pub flowcell_id: Option<String>,
    /// Canonical sequencing run key (`<instrument>:<run_number>:<flowcell>`), shared across lanes
    /// of the same flowcell and uniquely identifying the physical run for `calibrate-run`.
    pub sequencing_run: Option<String>,
    pub nextseq_used: bool,
    /// One of `"explicit"`, `"header"`, `"binned_q"`, `"polyg"`, or `"default"`.
    pub chemistry_source: String,
    /// True if reads from more than one `<instrument>:<run>:<flowcell>` appear in the same file.
    pub multiple_runs_in_file: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeaderInfo {
    pub instrument_id: String,
    pub platform: Option<&'static str>,
    pub is_two_colour: Option<bool>,
    pub flowcell_id: Option<String>,
    pub sequencing_run: Option<String>,
}

/// Maps known Illumina, Element AVITI, and MGI/DNBSEQ instrument ID prefixes to
/// `(human_platform_name, uses_dark_g_polyg_trimming)`.
fn classify_instrument(inst: &str) -> Option<(&'static str, bool)> {
    // Check longer / specific prefixes first
    if inst.starts_with("HWI-M") {
        return Some(("MiSeq", false));
    }
    if inst.starts_with("HWI-") || inst.starts_with("HWUSI") || inst.starts_with("EAS") {
        return Some(("HiSeq/GAIIx", false));
    }
    if inst.starts_with("NDX") {
        return Some(("NextSeq 550Dx", true));
    }
    if inst.starts_with("ST-") {
        return Some(("HiSeq X", false));
    }
    if inst.starts_with("AV") && inst.len() >= 4 && inst.as_bytes()[2].is_ascii_digit() {
        return Some(("Element AVITI", false));
    }

    let b = inst.as_bytes();
    if b.len() < 3 {
        return None;
    }
    let p2 = &inst[..2];
    let has_digit = b[2].is_ascii_digit();

    match p2 {
        // 2-colour (and 1-colour iSeq where dark cycle = G)
        "A0" if has_digit => Some(("NovaSeq 6000", true)),
        "LH" if has_digit => Some(("NovaSeq X", true)),
        "NB" | "NS" if has_digit => Some(("NextSeq 500/550", true)),
        "VH" | "VL" if has_digit => Some(("NextSeq 1000/2000", true)),
        "MN" if has_digit => Some(("MiniSeq", true)),
        "SH" | "SL" if has_digit => Some(("MiSeq i100", true)),
        "FS" if has_digit => Some(("iSeq 100", true)),
        // 4-colour Illumina
        "M0" | "M7" if has_digit => Some(("MiSeq", false)),
        "SN" | "D0" | "J0" | "K0" | "E0" | "C0" if has_digit => Some(("HiSeq", false)),
        // MGI / DNBSEQ (4-colour)
        "V3" | "E1" | "CL" if has_digit => Some(("MGI/DNBSEQ", false)),
        _ => None,
    }
}

/// Extracts the `<instrument>:<run>:<flowcell>` byte prefix from a standard 7-field FASTQ header
/// (or `None` if the header does not follow Casava 1.8+ format). Used for O(1) per-read drift
/// checking without heap allocation.
#[inline]
pub fn run_prefix_bytes(head: &[u8]) -> Option<&[u8]> {
    let s = head.strip_prefix(b"@").unwrap_or(head);
    let end_tok = s.iter().position(|&c| c == b' ' || c == b'\t').unwrap_or(s.len());
    let tok = &s[..end_tok];
    let mut colons = 0usize;
    let mut third_colon = 0usize;
    for (idx, &c) in tok.iter().enumerate() {
        if c == b':' {
            colons += 1;
            if colons == 3 {
                third_colon = idx;
            }
        }
    }
    if colons >= 6 && third_colon > 0 {
        Some(&tok[..third_colon])
    } else {
        None
    }
}

/// Parses a single FASTQ header line (`@<instrument>:<run>:<flowcell>:<lane>:<tile>:<x>:<y> ...`).
pub fn parse_header(head: &[u8]) -> Option<HeaderInfo> {
    let s = head.strip_prefix(b"@").unwrap_or(head);
    let end_tok = s.iter().position(|&c| c == b' ' || c == b'\t').unwrap_or(s.len());
    let tok = std::str::from_utf8(&s[..end_tok]).ok()?;
    let parts: Vec<&str> = tok.split(':').collect();

    if parts.len() >= 7 {
        let inst = parts[0];
        let run_num = parts[1];
        let flowcell = parts[2];
        let lane = parts[3];
        // Sanity check: run_num and lane are numeric, flowcell is non-empty alphanumeric/hyphen
        let valid_casava = !inst.is_empty()
            && !run_num.is_empty()
            && run_num.bytes().all(|c| c.is_ascii_digit())
            && !flowcell.is_empty()
            && flowcell.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
            && !lane.is_empty()
            && lane.bytes().all(|c| c.is_ascii_digit());
        if valid_casava {
            let (platform, is_two_colour) = match classify_instrument(inst) {
                Some((p, tc)) => (Some(p), Some(tc)),
                None => (None, None),
            };
            return Some(HeaderInfo {
                instrument_id: inst.to_string(),
                platform,
                is_two_colour,
                flowcell_id: Some(flowcell.to_string()),
                sequencing_run: Some(format!("{inst}:{run_num}:{flowcell}")),
            });
        }
    }

    if parts.len() == 5 {
        let inst = parts[0];
        if let Some((platform, tc)) = classify_instrument(inst) {
            return Some(HeaderInfo {
                instrument_id: inst.to_string(),
                platform: Some(platform),
                is_two_colour: Some(tc),
                flowcell_id: None,
                sequencing_run: None,
            });
        }
    }

    None
}

/// Inspects a sample of reads (up to `PROBE_READS`) to infer 2-colour chemistry when headers lack
/// a known instrument prefix (e.g. `@SRR...`).
pub fn infer_from_reads(reads: &[(&[u8], &[u8])]) -> (bool, &'static str) {
    if reads.is_empty() {
        return (false, "default");
    }

    let mut q_seen = [false; 94];
    let mut total_bases = 0usize;
    let mut long_reads = 0usize;
    let mut tail_counts = [0usize; 4]; // A, C, G, T with >= 8 trailing bases at mean Q >= 20

    for &(seq, qual) in reads {
        let len = seq.len().min(qual.len());
        if len == 0 {
            continue;
        }
        total_bases += len;
        for &q in &qual[..len] {
            let phred = q.saturating_sub(33) as usize;
            if phred < q_seen.len() {
                q_seen[phred] = true;
            }
        }
        if len >= 50 {
            long_reads += 1;
            let tail_len = 8usize;
            let tail_seq = &seq[len - tail_len..len];
            let tail_q = &qual[len - tail_len..len];
            let first = tail_seq[0].to_ascii_uppercase();
            if tail_seq.iter().all(|&b| b.to_ascii_uppercase() == first) {
                let q_sum: u32 = tail_q.iter().map(|&q| q.saturating_sub(33) as u32).sum();
                if q_sum >= (tail_len as u32) * 20 {
                    match first {
                        b'A' => tail_counts[0] += 1,
                        b'C' => tail_counts[1] += 1,
                        b'G' => tail_counts[2] += 1,
                        b'T' => tail_counts[3] += 1,
                        _ => {}
                    }
                }
            }
        }
    }

    // Signal 1: Known Illumina RTA3/4 2-colour binned quality alphabet (2..=4 distinct Q values,
    // excluding synthetic uniform-Q test reads which only have 1 distinct value).
    if total_bases >= 5000 {
        let distinct: Vec<usize> = q_seen
            .iter()
            .enumerate()
            .filter_map(|(q, &seen)| seen.then_some(q))
            .collect();
        if (2..=4).contains(&distinct.len()) {
            // NovaSeq 6000 / NextSeq 1000/2000 RTA3 bins: {2, 11, 12, 25, 37}
            // NovaSeq X / XLEAP-SBS RTA4 bins: {2, 9, 12, 23, 24, 37, 40}
            const RTA_BINS: &[usize] = &[2, 9, 11, 12, 23, 24, 25, 37, 40];
            if distinct.iter().all(|q| RTA_BINS.contains(q)) {
                return (true, "binned_q");
            }
        }
    }

    // Signal 2: Enriched high-Q 3' poly-G tails compared to A/C/T tails.
    if long_reads >= 50 {
        let g = tail_counts[2];
        let max_other = tail_counts[0].max(tail_counts[1]).max(tail_counts[3]);
        if g >= 5 && g * 50 >= long_reads && g >= max_other.saturating_mul(3).max(5) {
            return (true, "polyg");
        }
    }

    (false, "default")
}

/// Resolves `FastqMetadata` from an optional parsed header, user `ChemistryMode`, and optional
/// probed reads (needed only if `mode == Auto` and header didn't resolve chemistry).
pub fn resolve_metadata(
    mode: ChemistryMode,
    header: Option<&HeaderInfo>,
    probed_reads: &[(&[u8], &[u8])],
) -> FastqMetadata {
    let mut meta = FastqMetadata {
        instrument_id: header.map(|h| h.instrument_id.clone()),
        platform: header.and_then(|h| h.platform.map(str::to_string)),
        flowcell_id: header.and_then(|h| h.flowcell_id.clone()),
        sequencing_run: header.and_then(|h| h.sequencing_run.clone()),
        nextseq_used: false,
        chemistry_source: "default".to_string(),
        multiple_runs_in_file: false,
    };

    match mode {
        ChemistryMode::TwoColour => {
            meta.nextseq_used = true;
            meta.chemistry_source = "explicit".to_string();
        }
        ChemistryMode::FourColour => {
            meta.nextseq_used = false;
            meta.chemistry_source = "explicit".to_string();
        }
        ChemistryMode::Auto => {
            if let Some(tc) = header.and_then(|h| h.is_two_colour) {
                meta.nextseq_used = tc;
                meta.chemistry_source = "header".to_string();
            } else {
                let (tc, src) = infer_from_reads(probed_reads);
                meta.nextseq_used = tc;
                meta.chemistry_source = src.to_string();
            }
        }
    }
    meta
}

/// Lightweight stream probe: reads only read 1 if the header identifies a known instrument,
/// or up to `PROBE_READS` records for stripped headers. Designed for instant pre-flight UI checks.
pub fn probe_fastq_reader(r1: Box<dyn Read>, name: &str, mode: ChemistryMode) -> Result<FastqMetadata> {
    let mut rd = Reader::from_reader(r1, name)?;
    let mut rec = Record::default();
    if !rd.next_into(&mut rec)? {
        return Ok(resolve_metadata(mode, None, &[]));
    }
    let header = parse_header(&rec.head);
    let need_content = mode == ChemistryMode::Auto && header.as_ref().and_then(|h| h.is_two_colour).is_none();
    if !need_content {
        return Ok(resolve_metadata(mode, header.as_ref(), &[]));
    }

    let mut seqs: Vec<Vec<u8>> = Vec::with_capacity(PROBE_READS);
    let mut quals: Vec<Vec<u8>> = Vec::with_capacity(PROBE_READS);
    seqs.push(rec.seq.clone());
    quals.push(rec.qual.clone());
    while seqs.len() < PROBE_READS && rd.next_into(&mut rec)? {
        seqs.push(rec.seq.clone());
        quals.push(rec.qual.clone());
    }
    let slices: Vec<(&[u8], &[u8])> = seqs
        .iter()
        .zip(&quals)
        .map(|(s, q)| (s.as_slice(), q.as_slice()))
        .collect();
    Ok(resolve_metadata(mode, header.as_ref(), &slices))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn as_str_roundtrips_through_parse_str() {
        for m in [ChemistryMode::Auto, ChemistryMode::TwoColour, ChemistryMode::FourColour] {
            assert_eq!(ChemistryMode::parse_str(m.as_str()).unwrap(), m);
        }
        assert_eq!(ChemistryMode::parse_str("nextseq").unwrap().as_str(), "2colour");
        assert_eq!(ChemistryMode::parse_str("miseq").unwrap().as_str(), "4colour");
    }

    #[test]
    fn parses_novaseq_and_miseq_headers() {
        let h1 = parse_header(b"@A00354:1260:HTMJGDSXC:3:1448:17490:30060 1:N:0:CTCACT").unwrap();
        assert_eq!(h1.instrument_id, "A00354");
        assert_eq!(h1.platform, Some("NovaSeq 6000"));
        assert_eq!(h1.is_two_colour, Some(true));
        assert_eq!(h1.flowcell_id.as_deref(), Some("HTMJGDSXC"));
        assert_eq!(h1.sequencing_run.as_deref(), Some("A00354:1260:HTMJGDSXC"));

        let h2 = parse_header(b"@M04512:89:000000000-K9M2L:1:1101:14231:1982 1:N:0:1").unwrap();
        assert_eq!(h2.platform, Some("MiSeq"));
        assert_eq!(h2.is_two_colour, Some(false));
        assert_eq!(h2.sequencing_run.as_deref(), Some("M04512:89:000000000-K9M2L"));

        let h3 = parse_header(b"@LH00214:15:22GG5HLT3:1:1101:1000:1000 1:N:0:AAA").unwrap();
        assert_eq!(h3.platform, Some("NovaSeq X"));
        assert_eq!(h3.is_two_colour, Some(true));

        assert!(parse_header(b"@SRR12345678.1 1 length=150").is_none());
    }

    #[test]
    fn infers_binned_q_and_ignores_uniform_synthetic_reads() {
        // Uniform Q40 synthetic test reads must NOT trigger binned_q
        let seq = vec![b'A'; 120];
        let uniform_q = vec![b'I'; 120];
        let synth: Vec<(&[u8], &[u8])> = (0..100).map(|_| (seq.as_slice(), uniform_q.as_slice())).collect();
        assert_eq!(infer_from_reads(&synth), (false, "default"));

        // NovaSeq 6000 4-bin Q alphabet (# , : F -> Q2, Q11, Q25, Q37)
        let mut binned_q = vec![b'F'; 120];
        binned_q[0] = b'#';
        binned_q[1] = b',';
        binned_q[2] = b':';
        let nova: Vec<(&[u8], &[u8])> = (0..100).map(|_| (seq.as_slice(), binned_q.as_slice())).collect();
        assert_eq!(infer_from_reads(&nova), (true, "binned_q"));
    }

    #[test]
    fn infers_high_q_polyg_tails_on_unbinned_sra_reads() {
        let normal_seq: Vec<u8> = b"ACGT".repeat(25);
        let mut polyg_seq = normal_seq.clone();
        for b in &mut polyg_seq[90..100] {
            *b = b'G';
        }
        // Unbinned varied Q scores (Q15..Q38) so binned_q doesn't trigger
        let varied_q: Vec<u8> = (0..100).map(|i| 33 + 15 + (i % 24) as u8).collect();
        let mut reads: Vec<(&[u8], &[u8])> = Vec::new();
        for _ in 0..90 {
            reads.push((normal_seq.as_slice(), varied_q.as_slice()));
        }
        for _ in 0..10 {
            reads.push((polyg_seq.as_slice(), varied_q.as_slice()));
        }
        assert_eq!(infer_from_reads(&reads), (true, "polyg"));
    }
}
