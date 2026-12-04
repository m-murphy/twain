//! Reference-anchored amino-acid & drug-resistance marker calling from rich canonical alignments.
//!
//! Operates strictly on exact, unmasked `(aligned_ref, aligned_hap)` alignments from
//! [`crate::annotate::rich`] so homopolymer / tandem-repeat masking never hides resistance codons
//! (e.g. `k13` 480/481/605/607, `pib7` 1484).
//!
//! Emits:
//! - `aa_calls.tsv`: per-`(sample, gene, aa_position, target, hap_id)` codon & amino-acid calls
//!   with `ref_aa`, `sensitive_aa` (accounting for 3D7-mutant sites like `dhps` G437), `codon`,
//!   `aa`, `effect`, `reads`, `share`, `aln_status`, and Pass-2/contam `flags`.
//! - `aa_haplotypes.tsv`: within-ASV physically phased multi-codon haplotypes (e.g. `crt 72–76`
//!   `CVMNK`/`CVIET`), carrying Pass-2 `chimera` flags.
//! - `aa_variants.tsv`: (when `cds.tsv` exon coordinates are provided) every non-reference codon
//!   anywhere across covered CDS exons, tagging `known_marker` (`true`/`false`) to catch novel
//!   emerging mutations (e.g. anywhere in the *kelch13* propeller) while safely ignoring intron
//!   indels in multi-exon genes like `crt`.

use crate::annotate::v1::{column_named, read_fasta_str, read_tsv_str};
use anyhow::{bail, Context, Result};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const AA_CALLS_HEADER: &str = "sample\tgene\tgene_id\taa_position\ttarget\thap_id\t\
    ref_codon\tcodon\tref_aa\tsensitive_aa\taa\teffect\tupstream_fs\treads\tshare\taln_status\tflags\tsensitive_effect\n";

pub const AA_HAPLOTYPES_HEADER: &str = "sample\tgene\tgene_id\ttarget\thap_id\tpositions\t\
    ref_mhap\tmhap\teffect\treads\tshare\taln_status\tflags\tsensitive_mhap\tsensitive_effect\n";

pub const AA_VARIANTS_HEADER: &str = "sample\tgene\tgene_id\taa_position\ttarget\thap_id\t\
    ref_codon\tcodon\tref_aa\taa\teffect\tknown_marker\treads\tshare\taln_status\tflags\tsensitive_aa\tsensitive_effect\n";

/// Output of [`annotate_aa_in_memory`].
pub struct AaAnnotateOutput {
    pub aa_calls_tsv: String,
    pub aa_haplotypes_tsv: String,
    pub aa_variants_tsv: String,
    pub summary: AaSummary,
}

#[derive(Debug, Clone, Default)]
pub struct AaSummary {
    pub aa_call_rows: usize,
    pub aa_haplotype_rows: usize,
    pub aa_variant_rows: usize,
    pub novel_nonsyn_rows: usize,
    pub covered_markers: usize,
}

#[derive(Debug, Clone)]
pub struct ResistanceMarker {
    pub gene_id: String,
    pub gene: String,
    pub aa_position: i64,
    pub strand: char,
    pub sensitive_aa: Option<char>,
    pub location: MarkerLocation,
}

#[derive(Debug, Clone)]
pub enum MarkerLocation {
    /// Genomic 0-based half-open `[start, stop)` on `chrom` (always 3 bp).
    Genomic { chrom: String, start: i64, stop: i64 },
    /// Record-relative 0-based start offset on a named `target_name` (for custom panels without genomic coords).
    RecordRelative { target_name: String, ref_pos: usize },
}

/// One coding exon interval `[start, stop)` (0-based half-open on `chrom`).
#[derive(Debug, Clone)]
pub struct CdsExon {
    pub gene_id: String,
    pub gene: String,
    pub chrom: String,
    pub start: i64,
    pub stop: i64,
    pub strand: char,
    pub exon_number: usize,
    /// 0-based coding-sequence base offset of the 5′-most base of this exon (in transcription order).
    pub cds_offset: usize,
}

/// Target genomic span corresponding to its reference FASTA record `[rec_start, rec_end)`.
#[derive(Debug, Clone)]
struct TargetRecordSpan {
    chrom: String,
    rec_start: i64,
    rec_end: i64,
}

/// Translates a 3-base uppercase DNA triplet (standard genetic code).
pub fn translate_codon(codon: &[u8]) -> Option<char> {
    if codon.len() != 3 {
        return None;
    }
    let aa = match codon {
        b"TTT" | b"TTC" => 'F',
        b"TTA" | b"TTG" | b"CTT" | b"CTC" | b"CTA" | b"CTG" => 'L',
        b"ATT" | b"ATC" | b"ATA" => 'I',
        b"ATG" => 'M',
        b"GTT" | b"GTC" | b"GTA" | b"GTG" => 'V',
        b"TCT" | b"TCC" | b"TCA" | b"TCG" | b"AGT" | b"AGC" => 'S',
        b"CCT" | b"CCC" | b"CCA" | b"CCG" => 'P',
        b"ACT" | b"ACC" | b"ACA" | b"ACG" => 'T',
        b"GCT" | b"GCC" | b"GCA" | b"GCG" => 'A',
        b"TAT" | b"TAC" => 'Y',
        b"TAA" | b"TAG" | b"TGA" => '*',
        b"CAT" | b"CAC" => 'H',
        b"CAA" | b"CAG" => 'Q',
        b"AAT" | b"AAC" => 'N',
        b"AAA" | b"AAG" => 'K',
        b"GAT" | b"GAC" => 'D',
        b"GAA" | b"GAG" => 'E',
        b"TGT" | b"TGC" => 'C',
        b"TGG" => 'W',
        b"CGT" | b"CGC" | b"CGA" | b"CGG" | b"AGA" | b"AGG" => 'R',
        b"GGT" | b"GGC" | b"GGA" | b"GGG" => 'G',
        _ => return None,
    };
    Some(aa)
}

fn revcomp(seq: &[u8]) -> Vec<u8> {
    seq.iter()
        .rev()
        .map(|&b| match b.to_ascii_uppercase() {
            b'A' => b'T',
            b'T' => b'A',
            b'C' => b'G',
            b'G' => b'C',
            other => other,
        })
        .collect()
}

/// Known drug-sensitive wild-type overrides where 3D7 carries a mutant allele.
pub fn default_sensitive_aa(gene: &str, aa_position: i64, ref_aa: char) -> char {
    if let Some(sens) = crate::annotate::catalog::bundled_catalog().sensitive_aa(gene, aa_position) {
        return sens;
    }
    match (gene.to_ascii_lowercase().as_str(), aa_position) {
        // 3D7 carries dhps G437 (GGT); drug-sensitive wild type is A437 (GCT).
        ("dhps", 437) => 'A',
        _ => ref_aa,
    }
}

/// Optional curated drug-sensitive baseline codon when `ref_aa != sensitive_aa` (e.g. `dhps:437` = `"GCT"`).
pub fn default_sensitive_codon(gene: &str, aa_position: i64) -> Option<&'static str> {
    crate::annotate::catalog::bundled_catalog().sensitive_codon(gene, aa_position)
}

/// Computes baseline-normalized `sensitive_effect` relative to `(sensitive_aa, sensitive_codon)`
/// instead of the 3D7 reference allele.
pub fn compute_sensitive_effect(
    effect_3d7: &str,
    ref_aa: char,
    ref_codon: &str,
    sensitive_aa: char,
    sensitive_codon: Option<&str>,
    aa: &str,
    codon: &str,
) -> &'static str {
    match effect_3d7 {
        "no_call" => "no_call",
        "frameshift" => "frameshift",
        "codon_indel" => "codon_indel",
        "stop" => "stop",
        _ => {
            if aa.len() == 1 && aa.as_bytes()[0] as char == sensitive_aa {
                let baseline_codon = if ref_aa == sensitive_aa {
                    Some(ref_codon)
                } else {
                    sensitive_codon
                };
                match baseline_codon {
                    Some(bc) if codon != bc => "syn",
                    _ => "wt",
                }
            } else {
                "nonsyn"
            }
        }
    }
}

/// Parses either a genomic marker table (`principal_resistance_marker_info_table.tsv`) or a
/// record-relative custom marker table (`target_name`, `ref_pos`, `strand`, `gene`, `aa_position`).
pub fn parse_markers_tsv(text: &str) -> Result<Vec<ResistanceMarker>> {
    let (h, rows) = read_tsv_str(text);
    if h.is_empty() {
        return Ok(Vec::new());
    }
    let c_gene = column_named(&h, "gene", "markers.tsv")?;
    let c_pos = column_named(&h, "aa_position", "markers.tsv")?;
    let c_strand = column_named(&h, "strand", "markers.tsv")?;
    let c_gid = h.iter().position(|x| x == "gene_id");
    let c_sens = h.iter().position(|x| x == "sensitive_aa");

    let has_genomic = h.iter().any(|x| x == "chrom") && h.iter().any(|x| x == "start") && h.iter().any(|x| x == "stop");
    let has_rel = h.iter().any(|x| x == "target_name") && h.iter().any(|x| x == "ref_pos");
    if !has_genomic && !has_rel {
        bail!("markers.tsv must provide either (chrom, start, stop) or (target_name, ref_pos)");
    }

    let mut out = Vec::with_capacity(rows.len());
    for (ri, row) in rows.iter().enumerate() {
        let gene = row.get(c_gene).map(String::as_str).unwrap_or("").trim().to_string();
        if gene.is_empty() {
            continue;
        }
        let gene_id = c_gid
            .and_then(|ci| row.get(ci))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| gene.clone());
        let aa_position: i64 = row
            .get(c_pos)
            .with_context(|| format!("markers.tsv row {} missing aa_position", ri + 2))?
            .trim()
            .parse()
            .with_context(|| format!("markers.tsv row {} invalid aa_position", ri + 2))?;
        let strand = row
            .get(c_strand)
            .and_then(|s| s.trim().chars().next())
            .filter(|&c| c == '+' || c == '-')
            .with_context(|| format!("markers.tsv row {} invalid strand", ri + 2))?;
        let sensitive_aa = c_sens
            .and_then(|ci| row.get(ci))
            .and_then(|s| s.trim().chars().next())
            .map(|c| c.to_ascii_uppercase());

        let location = if has_genomic {
            let c_chr = column_named(&h, "chrom", "markers.tsv")?;
            let c_start = column_named(&h, "start", "markers.tsv")?;
            let c_stop = column_named(&h, "stop", "markers.tsv")?;
            let chrom = row[c_chr].trim().to_string();
            let start: i64 = row[c_start].trim().parse()?;
            let stop: i64 = row[c_stop].trim().parse()?;
            if stop - start != 3 {
                bail!("markers.tsv row {} ({gene}:{aa_position}) span is {} bp (expected 3)", ri + 2, stop - start);
            }
            MarkerLocation::Genomic { chrom, start, stop }
        } else {
            let c_t = column_named(&h, "target_name", "markers.tsv")?;
            let c_rp = column_named(&h, "ref_pos", "markers.tsv")?;
            MarkerLocation::RecordRelative {
                target_name: row[c_t].trim().to_string(),
                ref_pos: row[c_rp].trim().parse()?,
            }
        };
        out.push(ResistanceMarker { gene_id, gene, aa_position, strand, sensitive_aa, location });
    }
    Ok(out)
}

/// Parses a `cds.tsv` exon interval table (`gene_id, gene, chrom, start, stop, strand, exon_number, cds_offset`).
pub fn parse_cds_tsv(text: &str) -> Result<Vec<CdsExon>> {
    let (h, rows) = read_tsv_str(text);
    if h.is_empty() {
        return Ok(Vec::new());
    }
    let c_gid = column_named(&h, "gene_id", "cds.tsv")?;
    let c_gene = column_named(&h, "gene", "cds.tsv")?;
    let c_chr = column_named(&h, "chrom", "cds.tsv")?;
    let c_start = column_named(&h, "start", "cds.tsv")?;
    let c_stop = column_named(&h, "stop", "cds.tsv")?;
    let c_strand = column_named(&h, "strand", "cds.tsv")?;
    let c_ex = column_named(&h, "exon_number", "cds.tsv")?;
    let c_off = column_named(&h, "cds_offset", "cds.tsv")?;

    let mut out = Vec::with_capacity(rows.len());
    for (ri, row) in rows.iter().enumerate() {
        if row.len() <= c_off {
            continue;
        }
        let strand = row[c_strand]
            .trim()
            .chars()
            .next()
            .filter(|&c| c == '+' || c == '-')
            .with_context(|| format!("cds.tsv row {} invalid strand", ri + 2))?;
        out.push(CdsExon {
            gene_id: row[c_gid].trim().to_string(),
            gene: row[c_gene].trim().to_string(),
            chrom: row[c_chr].trim().to_string(),
            start: row[c_start].trim().parse()?,
            stop: row[c_stop].trim().parse()?,
            strand,
            exon_number: row[c_ex].trim().parse()?,
            cds_offset: row[c_off].trim().parse()?,
        });
    }
    Ok(out)
}

/// Resolves each target's reference record genomic span `[rec_start, rec_end)` accounting for
/// 1-bp pre-trimmed references (`insert_len - ref_len == 2 => trim_left = 1`) as well as
/// full-insert references (`trim_left = 0`).
fn resolve_target_spans(
    amplicon_info_tsv: &str,
    refs: &HashMap<&str, &str>,
) -> HashMap<String, TargetRecordSpan> {
    let (h, rows) = read_tsv_str(amplicon_info_tsv);
    let (Some(c_t), Some(c_chr), Some(c_s), Some(c_e)) = (
        h.iter().position(|x| x == "target_name"),
        h.iter().position(|x| x == "chrom"),
        h.iter().position(|x| x == "insert_start"),
        h.iter().position(|x| x == "insert_end"),
    ) else {
        return HashMap::new();
    };
    let mut out = HashMap::new();
    for row in &rows {
        let (Some(target), Some(chrom), Some(s_str), Some(e_str)) =
            (row.get(c_t), row.get(c_chr), row.get(c_s), row.get(c_e))
        else {
            continue;
        };
        if out.contains_key(target) {
            continue;
        }
        let Some(&ref_seq) = refs.get(target.as_str()) else { continue };
        let (Ok(istart), Ok(iend)) = (s_str.trim().parse::<i64>(), e_str.trim().parse::<i64>()) else {
            continue;
        };
        if iend <= istart {
            continue;
        }
        let insert_len = (iend - istart) as usize;
        let ref_len = ref_seq.len();
        // Only apply symmetric end-trimming when `insert_len - ref_len` is an even overhang (0, 2, 4).
        // Odd differences (1 or 3 bp) are asymmetric and would shift every codon if halved; skip them.
        if insert_len < ref_len || insert_len - ref_len > 4 || (insert_len - ref_len) % 2 != 0 {
            continue;
        }
        let trim_left = ((insert_len - ref_len) / 2) as i64;
        let rec_start = istart + trim_left;
        let rec_end = rec_start + ref_len as i64;
        out.insert(target.clone(), TargetRecordSpan { chrom: chrom.trim().to_string(), rec_start, rec_end });
    }
    out
}

/// Pre-indexed alignment for fast O(1) codon lookup across a single haplotype.
struct IndexedHapAlignment<'a> {
    aln_status: &'a str,
    aligned_ref: &'a [u8],
    aligned_hap: &'a [u8],
    /// `col_of_ref[r_idx]` is the column index in `aligned_ref` where reference base `r_idx` sits.
    col_of_ref: Vec<usize>,
}

impl<'a> IndexedHapAlignment<'a> {
    fn new(aln_status: &'a str, aligned_ref: &'a str, aligned_hap: &'a str) -> Self {
        let ar = aligned_ref.as_bytes();
        let ah = aligned_hap.as_bytes();
        let mut col_of_ref = Vec::with_capacity(ar.len());
        for (ci, &rb) in ar.iter().enumerate() {
            if rb != b'-' {
                col_of_ref.push(ci);
            }
        }
        Self { aln_status, aligned_ref: ar, aligned_hap: ah, col_of_ref }
    }

    /// Extracts the codon at 0-based reference record offset `off` (`[off, off+3)`), optionally
    /// checking for an upstream frameshift strictly within the enclosing exon `[ex_start, ex_end)`
    /// (in record coordinates).
    fn extract_codon(
        &self,
        off: usize,
        strand: char,
        exon_rec_bounds: Option<(usize, usize)>,
    ) -> CodonCall {
        if self.aligned_ref.is_empty()
            || self.aligned_ref.len() != self.aligned_hap.len()
            || off + 3 > self.col_of_ref.len()
        {
            return CodonCall::no_call("NA", '?');
        }
        let c0 = self.col_of_ref[off];
        let c1 = self.col_of_ref[off + 1];
        let c2 = self.col_of_ref[off + 2];
        let raw_ref = [self.aligned_ref[c0], self.aligned_ref[c1], self.aligned_ref[c2]];
        let oriented_ref = if strand == '-' { revcomp(&raw_ref) } else { raw_ref.to_vec() };
        let ref_codon = String::from_utf8(oriented_ref.clone()).unwrap_or_else(|_| "NNN".into());
        let ref_aa = translate_codon(&oriented_ref).unwrap_or('?');

        if matches!(self.aln_status, "no_reference" | "unalignable" | "junction_unaligned") {
            return CodonCall::no_call(&ref_codon, ref_aa);
        }

        // Check if any column in `[c0, c2]` is uncovered ('N' from junction) or has a gap.
        let mut has_gap = false;
        let mut hap_bases: Vec<u8> = Vec::with_capacity(6);
        let mut raw_hap: Vec<u8> = Vec::with_capacity(6);
        for ci in c0..=c2 {
            let q = self.aligned_hap[ci];
            let r = self.aligned_ref[ci];
            if q == b'N' {
                return CodonCall::no_call(&ref_codon, ref_aa);
            }
            if q == b'-' || r == b'-' {
                has_gap = true;
            }
            raw_hap.push(q);
            if q != b'-' {
                hap_bases.push(q);
            }
        }

        // Check for an upstream in-exon frameshift when CDS exon bounds are known.
        let upstream_fs = if let Some((ex_s, ex_e)) = exon_rec_bounds {
            let ex_e_clamped = ex_e.min(self.col_of_ref.len());
            if ex_s < ex_e_clamped {
                let (col_start, col_end) = if strand == '+' {
                    (self.col_of_ref[ex_s], c0)
                } else {
                    (c2 + 1, self.col_of_ref[ex_e_clamped - 1] + 1)
                };
                let mut net: isize = 0;
                let mut saw_n = false;
                for ci in col_start..col_end {
                    let (r, q) = (self.aligned_ref[ci], self.aligned_hap[ci]);
                    if q == b'N' {
                        saw_n = true;
                        break;
                    }
                    if r == b'-' && q != b'-' {
                        net += 1;
                    } else if q == b'-' && r != b'-' {
                        net -= 1;
                    }
                }
                !saw_n && net.rem_euclid(3) != 0
            } else {
                false
            }
        } else {
            false
        };

        if has_gap {
            if hap_bases.is_empty() {
                return CodonCall {
                    ref_codon,
                    codon: "---".to_string(),
                    ref_aa,
                    aa: "-".to_string(),
                    effect: "codon_indel",
                    upstream_fs,
                };
            }
            if hap_bases.len() % 3 == 0 {
                let oriented = if strand == '-' { revcomp(&hap_bases) } else { hap_bases };
                let mut aas = String::with_capacity(oriented.len() / 3);
                for chunk in oriented.chunks_exact(3) {
                    aas.push(translate_codon(chunk).unwrap_or('X'));
                }
                return CodonCall {
                    ref_codon,
                    codon: String::from_utf8(oriented).unwrap_or_else(|_| "NA".into()),
                    ref_aa,
                    aa: aas,
                    effect: "codon_indel",
                    upstream_fs,
                };
            }
            let raw_str = if strand == '-' {
                String::from_utf8(revcomp(&raw_hap)).unwrap_or_else(|_| "NA".into())
            } else {
                String::from_utf8(raw_hap).unwrap_or_else(|_| "NA".into())
            };
            return CodonCall {
                ref_codon,
                codon: raw_str,
                ref_aa,
                aa: "FS".to_string(),
                effect: "frameshift",
                upstream_fs,
            };
        }

        // Clean 3-base codon (no internal gaps): translate in reference frame and report any
        // upstream in-exon frameshift separately via `upstream_fs` instead of overwriting `aa`.
        let oriented_hap = if strand == '-' { revcomp(&hap_bases) } else { hap_bases };
        let alt_codon = String::from_utf8(oriented_hap.clone()).unwrap_or_else(|_| "NNN".into());
        let Some(alt_aa) = translate_codon(&oriented_hap) else {
            return CodonCall::no_call(&ref_codon, ref_aa);
        };
        let effect = if alt_codon == ref_codon {
            "ref"
        } else if alt_aa == ref_aa {
            "syn"
        } else if alt_aa == '*' {
            "stop"
        } else {
            "nonsyn"
        };
        CodonCall { ref_codon, codon: alt_codon, ref_aa, aa: alt_aa.to_string(), effect, upstream_fs }
    }
}

#[derive(Debug, Clone)]
struct CodonCall {
    ref_codon: String,
    codon: String,
    ref_aa: char,
    aa: String,
    effect: &'static str,
    upstream_fs: bool,
}

impl CodonCall {
    fn no_call(ref_codon: &str, ref_aa: char) -> Self {
        Self {
            ref_codon: ref_codon.to_string(),
            codon: "NA".to_string(),
            ref_aa,
            aa: "NA".to_string(),
            effect: "no_call",
            upstream_fs: false,
        }
    }
}

/// Resolved marker placement on a specific target reference record.
#[derive(Debug, Clone)]
struct TargetMarker {
    gene_id: String,
    gene: String,
    aa_position: i64,
    strand: char,
    sensitive_aa: Option<char>,
    rec_offset: usize,
    exon_rec_bounds: Option<(usize, usize)>,
}

/// Resolved coding codon placement on a specific target reference record (from `cds.tsv`).
#[derive(Debug, Clone)]
struct TargetCdsCodon {
    gene_id: String,
    gene: String,
    aa_position: i64,
    strand: char,
    rec_offset: usize,
    exon_rec_bounds: (usize, usize),
    known_marker: bool,
}

/// Runs reference-anchored amino-acid & resistance-marker calling completely in memory (CLI + WASM).
pub fn annotate_aa_in_memory(
    haplotypes_tsv: &str,
    alleles_tsv: &str,
    reference_fasta: &str,
    amplicon_info_tsv: &str,
    markers_tsv: Option<&str>,
    cds_tsv: Option<&str>,
) -> Result<AaAnnotateOutput> {
    let reference = read_fasta_str(reference_fasta);
    let ref_seq: HashMap<&str, &str> = reference.iter().map(|(n, s)| (n.as_str(), s.as_str())).collect();
    let target_spans = resolve_target_spans(amplicon_info_tsv, &ref_seq);

    let markers = match markers_tsv {
        Some(t) if !t.trim().is_empty() => parse_markers_tsv(t)?,
        _ => Vec::new(),
    };
    let cds_exons = match cds_tsv {
        Some(t) if !t.trim().is_empty() => parse_cds_tsv(t)?,
        _ => Vec::new(),
    };

    // Index CDS exons by chrom for fast overlap lookup.
    let mut exons_by_chrom: HashMap<&str, Vec<&CdsExon>> = HashMap::new();
    for ex in &cds_exons {
        exons_by_chrom.entry(ex.chrom.as_str()).or_default().push(ex);
    }

    // Resolve markers onto each target's reference record coordinates.
    let mut markers_by_target: HashMap<String, Vec<TargetMarker>> = HashMap::new();
    let mut known_marker_set: HashSet<(String, i64)> = HashSet::new();
    let mut covered_marker_keys: HashSet<(String, i64)> = HashSet::new();

    for m in &markers {
        known_marker_set.insert((m.gene.clone(), m.aa_position));
        match &m.location {
            MarkerLocation::Genomic { chrom, start, stop } => {
                for (target, span) in &target_spans {
                    if span.chrom != *chrom || *start < span.rec_start || *stop > span.rec_end {
                        continue;
                    }
                    let rec_offset = (*start - span.rec_start) as usize;
                    // Find enclosing exon bounds on this record (if cds.tsv supplied).
                    let exon_rec_bounds = exons_by_chrom.get(chrom.as_str()).and_then(|exs| {
                        exs.iter().find(|ex| ex.gene == m.gene && *start >= ex.start && *stop <= ex.stop).map(|ex| {
                            let s = (ex.start.max(span.rec_start) - span.rec_start) as usize;
                            let e = (ex.stop.min(span.rec_end) - span.rec_start) as usize;
                            (s, e)
                        })
                    });
                    covered_marker_keys.insert((m.gene.clone(), m.aa_position));
                    markers_by_target.entry(target.clone()).or_default().push(TargetMarker {
                        gene_id: m.gene_id.clone(),
                        gene: m.gene.clone(),
                        aa_position: m.aa_position,
                        strand: m.strand,
                        sensitive_aa: m.sensitive_aa,
                        rec_offset,
                        exon_rec_bounds,
                    });
                }
            }
            MarkerLocation::RecordRelative { target_name, ref_pos } => {
                if let Some(&rseq) = ref_seq.get(target_name.as_str()) {
                    if *ref_pos + 3 <= rseq.len() {
                        covered_marker_keys.insert((m.gene.clone(), m.aa_position));
                        markers_by_target.entry(target_name.clone()).or_default().push(TargetMarker {
                            gene_id: m.gene_id.clone(),
                            gene: m.gene.clone(),
                            aa_position: m.aa_position,
                            strand: m.strand,
                            sensitive_aa: m.sensitive_aa,
                            rec_offset: *ref_pos,
                            exon_rec_bounds: None,
                        });
                    }
                }
            }
        }
    }
    for list in markers_by_target.values_mut() {
        list.sort_by(|a, b| a.gene.cmp(&b.gene).then_with(|| a.aa_position.cmp(&b.aa_position)));
    }

    // Resolve all full-CDS codons covered by each target (for novel nonsynonymous scanning).
    let mut cds_codons_by_target: HashMap<String, Vec<TargetCdsCodon>> = HashMap::new();
    for (target, span) in &target_spans {
        let Some(exs) = exons_by_chrom.get(span.chrom.as_str()) else { continue };
        for ex in exs {
            let ov_start = ex.start.max(span.rec_start);
            let ov_end = ex.stop.min(span.rec_end);
            if ov_end - ov_start < 3 {
                continue;
            }
            let ex_rec_s = (ov_start - span.rec_start) as usize;
            let ex_rec_e = (ov_end - span.rec_start) as usize;

            // Enumerate all complete 3-bp codons strictly inside `[ov_start, ov_end)`.
            if ex.strand == '+' {
                let first_cds = ex.cds_offset + (ov_start - ex.start) as usize;
                let rem = first_cds % 3;
                let pad = if rem == 0 { 0 } else { 3 - rem };
                let mut g = ov_start + pad as i64;
                while g + 3 <= ov_end {
                    let cds_pos = ex.cds_offset + (g - ex.start) as usize;
                    let aa_pos = (cds_pos / 3 + 1) as i64;
                    cds_codons_by_target.entry(target.clone()).or_default().push(TargetCdsCodon {
                        gene_id: ex.gene_id.clone(),
                        gene: ex.gene.clone(),
                        aa_position: aa_pos,
                        strand: '+',
                        rec_offset: (g - span.rec_start) as usize,
                        exon_rec_bounds: (ex_rec_s, ex_rec_e),
                        known_marker: known_marker_set.contains(&(ex.gene.clone(), aa_pos)),
                    });
                    g += 3;
                }
            } else {
                // Minus strand: codon 5' end is `g_end` descending from `ex.stop`.
                let first_cds = ex.cds_offset + (ex.stop - ov_end) as usize;
                let rem = first_cds % 3;
                let pad = if rem == 0 { 0 } else { 3 - rem };
                let mut g_end = ov_end - pad as i64;
                while g_end - 3 >= ov_start {
                    let g_start = g_end - 3;
                    let cds_pos = ex.cds_offset + (ex.stop - g_end) as usize;
                    let aa_pos = (cds_pos / 3 + 1) as i64;
                    cds_codons_by_target.entry(target.clone()).or_default().push(TargetCdsCodon {
                        gene_id: ex.gene_id.clone(),
                        gene: ex.gene.clone(),
                        aa_position: aa_pos,
                        strand: '-',
                        rec_offset: (g_start - span.rec_start) as usize,
                        exon_rec_bounds: (ex_rec_s, ex_rec_e),
                        known_marker: known_marker_set.contains(&(ex.gene.clone(), aa_pos)),
                    });
                    g_end -= 3;
                }
            }
        }
    }
    for list in cds_codons_by_target.values_mut() {
        list.sort_by(|a, b| a.gene.cmp(&b.gene).then_with(|| a.aa_position.cmp(&b.aa_position)));
    }

    // Parse haplotypes.tsv and index alignments per `(locus, hap_id)`.
    let (hh, hrows) = read_tsv_str(haplotypes_tsv);
    let h_id = column_named(&hh, "hap_id", "haplotypes.tsv")?;
    let h_loc = column_named(&hh, "locus", "haplotypes.tsv")?;
    let h_st = column_named(&hh, "aln_status", "haplotypes.tsv")?;
    let h_ar = column_named(&hh, "aligned_ref", "haplotypes.tsv")?;
    let h_ah = column_named(&hh, "aligned_hap", "haplotypes.tsv")?;

    // Pre-compute marker calls and novel CDS variants ONCE per unique `(locus, hap_id)`!
    let mut marker_calls_by_hap: HashMap<(String, String), Vec<(&TargetMarker, CodonCall)>> = HashMap::new();
    let mut cds_vars_by_hap: HashMap<(String, String), Vec<(&TargetCdsCodon, CodonCall, char, &'static str)>> =
        HashMap::new();

    for row in &hrows {
        let locus = row.get(h_loc).map(String::as_str).unwrap_or("");
        let hap_id = row.get(h_id).map(String::as_str).unwrap_or("");
        let has_m = markers_by_target.contains_key(locus);
        let has_c = cds_codons_by_target.contains_key(locus);
        if !has_m && !has_c {
            continue;
        }
        let aln_status = row.get(h_st).map(String::as_str).unwrap_or("unalignable");
        let ar = row.get(h_ar).map(String::as_str).unwrap_or("");
        let ah = row.get(h_ah).map(String::as_str).unwrap_or("");
        let idx_aln = IndexedHapAlignment::new(aln_status, ar, ah);

        if let Some(tmarkers) = markers_by_target.get(locus) {
            let calls: Vec<(&TargetMarker, CodonCall)> = tmarkers
                .iter()
                .map(|tm| (tm, idx_aln.extract_codon(tm.rec_offset, tm.strand, tm.exon_rec_bounds)))
                .collect();
            marker_calls_by_hap.insert((locus.to_string(), hap_id.to_string()), calls);
        }
        if let Some(tcodons) = cds_codons_by_target.get(locus) {
            if aln_status == "ok" || aln_status == "junction" {
                let vars: Vec<(&TargetCdsCodon, CodonCall, char, &'static str)> = tcodons
                    .iter()
                    .filter_map(|tc| {
                        let call = idx_aln.extract_codon(tc.rec_offset, tc.strand, Some(tc.exon_rec_bounds));
                        if call.effect == "no_call" {
                            return None;
                        }
                        let sens_aa = default_sensitive_aa(&tc.gene, tc.aa_position, call.ref_aa);
                        let sens_codon = default_sensitive_codon(&tc.gene, tc.aa_position);
                        let sens_eff = compute_sensitive_effect(
                            call.effect,
                            call.ref_aa,
                            &call.ref_codon,
                            sens_aa,
                            sens_codon,
                            &call.aa,
                            &call.codon,
                        );
                        // Emit whenever 3D7-different OR non-sensitive (so 3D7-identical resistant codons
                        // such as dhps G437 are emitted with sensitive_effect = nonsyn).
                        if call.effect == "ref" && sens_eff == "wt" {
                            None
                        } else {
                            Some((tc, call, sens_aa, sens_eff))
                        }
                    })
                    .collect();
                if !vars.is_empty() {
                    cds_vars_by_hap.insert((locus.to_string(), hap_id.to_string()), vars);
                }
            }
        }
    }

    // Walk alleles.tsv and emit aa_calls.tsv, aa_haplotypes.tsv, and aa_variants.tsv.
    let (ah, arows) = read_tsv_str(alleles_tsv);
    let a_sample = column_named(&ah, "sample", "alleles.tsv")?;
    let a_locus = column_named(&ah, "locus", "alleles.tsv")?;
    let a_reads = column_named(&ah, "reads", "alleles.tsv")?;
    let a_share = column_named(&ah, "share", "alleles.tsv")?;
    let a_flags = column_named(&ah, "flags", "alleles.tsv")?;
    let a_hap_id = column_named(&ah, "hap_id", "alleles.tsv")?;
    let a_status = column_named(&ah, "aln_status", "alleles.tsv")?;

    let mut aa_call_records: Vec<(String, String, i64, String, i64, String, String)> = Vec::new();
    let mut aa_hap_records: Vec<(String, String, String, i64, String, String)> = Vec::new();
    let mut aa_var_records: Vec<(String, String, i64, String, i64, String, String)> = Vec::new();
    let mut novel_nonsyn_rows = 0usize;

    for row in &arows {
        let sample = row.get(a_sample).map(String::as_str).unwrap_or("");
        let locus = row.get(a_locus).map(String::as_str).unwrap_or("");
        let reads_str = row.get(a_reads).map(String::as_str).unwrap_or("0");
        let reads: i64 = reads_str.parse().unwrap_or(0);
        let share = row.get(a_share).map(String::as_str).unwrap_or("0");
        let flags = row.get(a_flags).map(String::as_str).unwrap_or("");
        let hap_id = row.get(a_hap_id).map(String::as_str).unwrap_or("");
        let aln_status = row.get(a_status).map(String::as_str).unwrap_or("");

        let key = (locus.to_string(), hap_id.to_string());
        if let Some(mcalls) = marker_calls_by_hap.get(&key) {
            // Group by gene on this amplicon for within-ASV phased microhaplotypes.
            let mut by_gene: BTreeMap<(&str, &str), Vec<(&TargetMarker, &CodonCall, char, &'static str)>> =
                BTreeMap::new();
            for (tm, cc) in mcalls {
                let sens = tm
                    .sensitive_aa
                    .unwrap_or_else(|| default_sensitive_aa(&tm.gene, tm.aa_position, cc.ref_aa));
                let sens_codon = default_sensitive_codon(&tm.gene, tm.aa_position);
                let sens_eff = compute_sensitive_effect(
                    cc.effect,
                    cc.ref_aa,
                    &cc.ref_codon,
                    sens,
                    sens_codon,
                    &cc.aa,
                    &cc.codon,
                );
                let line = format!(
                    "{sample}\t{}\t{}\t{}\t{locus}\t{hap_id}\t{}\t{}\t{}\t{sens}\t{}\t{}\t{}\t{reads_str}\t{share}\t{aln_status}\t{flags}\t{sens_eff}",
                    tm.gene, tm.gene_id, tm.aa_position, cc.ref_codon, cc.codon, cc.ref_aa, cc.aa, cc.effect, cc.upstream_fs
                );
                aa_call_records.push((
                    sample.to_string(),
                    tm.gene.clone(),
                    tm.aa_position,
                    locus.to_string(),
                    reads,
                    hap_id.to_string(),
                    line,
                ));
                by_gene
                    .entry((tm.gene.as_str(), tm.gene_id.as_str()))
                    .or_default()
                    .push((tm, cc, sens, sens_eff));
            }
            for ((gene, gene_id), items) in by_gene {
                let positions = items.iter().map(|(tm, _, _, _)| tm.aa_position.to_string()).collect::<Vec<_>>().join("/");
                let ref_mhap = items.iter().map(|(_, cc, _, _)| cc.ref_aa.to_string()).collect::<Vec<_>>().join("/");
                let mhap = items.iter().map(|(_, cc, _, _)| cc.aa.as_str()).collect::<Vec<_>>().join("/");
                let sensitive_mhap = items.iter().map(|(_, _, sens, _)| sens.to_string()).collect::<Vec<_>>().join("/");
                let effect = if items.iter().any(|(_, cc, _, _)| cc.effect == "no_call") {
                    "partial"
                } else if items.iter().any(|(_, cc, _, _)| cc.effect == "frameshift") {
                    "frameshift"
                } else if items.iter().any(|(_, cc, _, _)| matches!(cc.effect, "nonsyn" | "stop" | "codon_indel")) {
                    "alt"
                } else if items.iter().any(|(_, cc, _, _)| cc.effect == "syn") {
                    "syn"
                } else {
                    "ref"
                };
                let sensitive_effect = if items.iter().any(|(_, _, _, se)| *se == "no_call") {
                    "partial"
                } else if items.iter().any(|(_, _, _, se)| *se == "frameshift") {
                    "frameshift"
                } else if items.iter().any(|(_, _, _, se)| matches!(*se, "nonsyn" | "stop" | "codon_indel")) {
                    "alt"
                } else if items.iter().any(|(_, _, _, se)| *se == "syn") {
                    "syn"
                } else {
                    "wt"
                };
                let line = format!(
                    "{sample}\t{gene}\t{gene_id}\t{locus}\t{hap_id}\t{positions}\t{ref_mhap}\t{mhap}\t{effect}\t{reads_str}\t{share}\t{aln_status}\t{flags}\t{sensitive_mhap}\t{sensitive_effect}"
                );
                aa_hap_records.push((
                    sample.to_string(),
                    gene.to_string(),
                    locus.to_string(),
                    reads,
                    hap_id.to_string(),
                    line,
                ));
            }
        }

        if let Some(cvars) = cds_vars_by_hap.get(&key) {
            for (tc, cc, sens_aa, sens_eff) in cvars {
                if !tc.known_marker && matches!(*sens_eff, "nonsyn" | "stop" | "codon_indel" | "frameshift") {
                    novel_nonsyn_rows += 1;
                }
                let line = format!(
                    "{sample}\t{}\t{}\t{}\t{locus}\t{hap_id}\t{}\t{}\t{}\t{}\t{}\t{}\t{reads_str}\t{share}\t{aln_status}\t{flags}\t{sens_aa}\t{sens_eff}",
                    tc.gene,
                    tc.gene_id,
                    tc.aa_position,
                    cc.ref_codon,
                    cc.codon,
                    cc.ref_aa,
                    cc.aa,
                    cc.effect,
                    tc.known_marker
                );
                aa_var_records.push((
                    sample.to_string(),
                    tc.gene.clone(),
                    tc.aa_position,
                    locus.to_string(),
                    reads,
                    hap_id.to_string(),
                    line,
                ));
            }
        }
    }

    aa_call_records.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.3.cmp(&b.3))
            .then_with(|| b.4.cmp(&a.4))
            .then_with(|| a.5.cmp(&b.5))
    });
    aa_hap_records.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| b.3.cmp(&a.3))
            .then_with(|| a.4.cmp(&b.4))
    });
    aa_var_records.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.3.cmp(&b.3))
            .then_with(|| b.4.cmp(&a.4))
            .then_with(|| a.5.cmp(&b.5))
    });

    let mut aa_calls_tsv = String::from(AA_CALLS_HEADER);
    for r in &aa_call_records {
        aa_calls_tsv.push_str(&r.6);
        aa_calls_tsv.push('\n');
    }
    let mut aa_haplotypes_tsv = String::from(AA_HAPLOTYPES_HEADER);
    for r in &aa_hap_records {
        aa_haplotypes_tsv.push_str(&r.5);
        aa_haplotypes_tsv.push('\n');
    }
    let mut aa_variants_tsv = String::from(AA_VARIANTS_HEADER);
    for r in &aa_var_records {
        aa_variants_tsv.push_str(&r.6);
        aa_variants_tsv.push('\n');
    }

    let summary = AaSummary {
        aa_call_rows: aa_call_records.len(),
        aa_haplotype_rows: aa_hap_records.len(),
        aa_variant_rows: aa_var_records.len(),
        novel_nonsyn_rows,
        covered_markers: covered_marker_keys.len(),
    };
    Ok(AaAnnotateOutput { aa_calls_tsv, aa_haplotypes_tsv, aa_variants_tsv, summary })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::annotate::rich::{annotate_rich_in_memory, RichOptions};
    use crate::call::CALLS_HEADER;
    use std::fs;
    use std::path::Path;

    fn call_row(sample: &str, locus: &str, asv: &str, reads: i64, flags: &str) -> String {
        format!("{sample}\t{locus}\t{asv}\t{reads}\t1.0000\t0.0\t50.0\tfalse\t10.0\t0.0\t0.0\t0.0\t0.0\t1.0\t0.0\t{flags}\n")
    }

    #[test]
    fn bundled_markers_translate_consistently_across_all_bundled_pools_without_stops() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("panel");
        let markers_tsv = fs::read_to_string(root.join("principal_resistance_marker_info_table.tsv")).unwrap();
        let cds_tsv = fs::read_to_string(root.join("cds.tsv")).unwrap();
        let parsed_markers = parse_markers_tsv(&markers_tsv).unwrap();
        let parsed_cds = parse_cds_tsv(&cds_tsv).unwrap();
        // Verify aat1 258/313 are present in the marker table and coronin/ubp1/aat1 in cds.tsv.
        assert!(parsed_markers.iter().any(|m| m.gene == "aat1" && m.aa_position == 258));
        assert!(parsed_markers.iter().any(|m| m.gene == "aat1" && m.aa_position == 313));
        assert!(parsed_cds.iter().any(|e| e.gene == "coronin"));
        assert!(parsed_cds.iter().any(|e| e.gene == "ubp1"));
        assert!(parsed_cds.iter().any(|e| e.gene == "aat1"));

        let mut seen: HashMap<(String, i64), (String, String)> = HashMap::new();

        for pool in ["R1.2", "R2.1", "R1.1", "M1.1", "M2.1", "spotmalaria_grc1", "spotmalaria_grc2"] {
            let ref_fasta = fs::read_to_string(root.join(format!("{pool}/{pool}_reference.fasta"))).unwrap();
            let amp_tsv = fs::read_to_string(root.join(format!("{pool}/{pool}_amplicon_info.tsv"))).unwrap();
            let refs = read_fasta_str(&ref_fasta);
            let mut calls = String::from(CALLS_HEADER);
            for (locus, seq) in &refs {
                calls.push_str(&call_row("REF3D7", locus, seq, 100, ""));
            }
            let rich = annotate_rich_in_memory(&calls, &ref_fasta, &amp_tsv, &RichOptions::default()).unwrap();
            let aa = annotate_aa_in_memory(
                &rich.haplotypes_tsv,
                &rich.alleles_tsv,
                &ref_fasta,
                &amp_tsv,
                Some(&markers_tsv),
                Some(&cds_tsv),
            )
            .unwrap();
            assert!(aa.summary.covered_markers > 0, "{pool} had 0 covered markers");
            for line in aa.aa_calls_tsv.lines().skip(1) {
                let f: Vec<&str> = line.split('\t').collect();
                let key = (f[1].to_string(), f[3].parse::<i64>().unwrap());
                let val = (f[6].to_string(), f[8].to_string());
                assert_ne!(val.1, "*", "unexpected stop codon for {pool} {key:?}");
                assert_eq!(f[11], "ref", "3D7 reference should be effect=ref for {key:?}");
                if let Some(prev) = seen.get(&key) {
                    assert_eq!(prev, &val, "cross-pool mismatch for {key:?}");
                } else {
                    seen.insert(key, val);
                }
            }
            // Verify every covered CDS exon codon on 3D7 translates with zero internal stops
            // (the final 3 bp of a gene's last exon may be its true terminal stop codon).
            let ref_map: HashMap<&str, &str> = refs.iter().map(|(n, s)| (n.as_str(), s.as_str())).collect();
            let spans = resolve_target_spans(&amp_tsv, &ref_map);
            let mut max_exon_by_gene: HashMap<&str, usize> = HashMap::new();
            for ex in &parsed_cds {
                let entry = max_exon_by_gene.entry(ex.gene.as_str()).or_insert(0);
                *entry = (*entry).max(ex.exon_number);
            }
            for ex in &parsed_cds {
                let is_last_exon = max_exon_by_gene[ex.gene.as_str()] == ex.exon_number;
                for (target, span) in &spans {
                    if span.chrom != ex.chrom {
                        continue;
                    }
                    let ov_s = ex.start.max(span.rec_start);
                    let ov_e = ex.stop.min(span.rec_end);
                    if ov_e - ov_s < 3 {
                        continue;
                    }
                    let seq = ref_map[target.as_str()].as_bytes();
                    if ex.strand == '+' {
                        let first_cds = ex.cds_offset + (ov_s - ex.start) as usize;
                        let pad = (3 - first_cds % 3) % 3;
                        let mut g = ov_s + pad as i64;
                        while g + 3 <= ov_e {
                            let is_terminal_stop = is_last_exon && g + 3 == ex.stop;
                            let off = (g - span.rec_start) as usize;
                            let aa_ch = translate_codon(&seq[off..off + 3]).unwrap();
                            if !is_terminal_stop {
                                assert_ne!(
                                    aa_ch, '*',
                                    "internal stop codon in {pool}/{target} {} exon {} at {g}",
                                    ex.gene, ex.exon_number
                                );
                            }
                            g += 3;
                        }
                    } else {
                        let first_cds = ex.cds_offset + (ex.stop - ov_e) as usize;
                        let pad = (3 - first_cds % 3) % 3;
                        let mut g_end = ov_e - pad as i64;
                        while g_end - 3 >= ov_s {
                            let is_terminal_stop = is_last_exon && g_end - 3 == ex.start;
                            let off = (g_end - 3 - span.rec_start) as usize;
                            let rc = revcomp(&seq[off..off + 3]);
                            let aa_ch = translate_codon(&rc).unwrap();
                            if !is_terminal_stop {
                                assert_ne!(
                                    aa_ch, '*',
                                    "internal stop codon in {pool}/{target} {} exon {} at {}",
                                    ex.gene, ex.exon_number, g_end - 3
                                );
                            }
                            g_end -= 3;
                        }
                    }
                }
            }
        }
        // Spot-check canonical codons + dhps 437 sensitive_aa override.
        assert_eq!(seen.get(&("crt".into(), 76)), Some(&("AAA".into(), "K".into())));
        assert_eq!(seen.get(&("dhfr".into(), 108)), Some(&("AGC".into(), "S".into())));
        assert_eq!(seen.get(&("mdr1".into(), 86)), Some(&("AAT".into(), "N".into())));
        assert_eq!(seen.get(&("k13".into(), 580)), Some(&("TGT".into(), "C".into())));
        assert_eq!(seen.get(&("dhps".into(), 437)), Some(&("GGT".into(), "G".into())));
        assert_eq!(default_sensitive_aa("dhps", 437, 'G'), 'A');
        // Newly added covered markers: crt PPQ, arps10:128, coronin, ubp1.
        assert_eq!(seen.get(&("crt".into(), 93)), Some(&("ACA".into(), "T".into())));
        assert_eq!(seen.get(&("crt".into(), 145)), Some(&("TTC".into(), "F".into())));
        assert_eq!(seen.get(&("crt".into(), 218)), Some(&("ATT".into(), "I".into())));
        assert_eq!(seen.get(&("crt".into(), 343)), Some(&("ATG".into(), "M".into())));
        assert_eq!(seen.get(&("crt".into(), 353)), Some(&("GGT".into(), "G".into())));
        assert_eq!(seen.get(&("arps10".into(), 128)), Some(&("GAT".into(), "D".into())));
        assert_eq!(seen.get(&("coronin".into(), 50)), Some(&("GGA".into(), "G".into())));
        assert_eq!(seen.get(&("coronin".into(), 76)), Some(&("CCC".into(), "P".into())));
        assert_eq!(seen.get(&("coronin".into(), 100)), Some(&("AGA".into(), "R".into())));
        assert_eq!(seen.get(&("coronin".into(), 107)), Some(&("GAG".into(), "E".into())));
        assert_eq!(seen.get(&("ubp1".into(), 1525)), Some(&("GAC".into(), "D".into())));
        assert_eq!(seen.get(&("ubp1".into(), 1528)), Some(&("GAA".into(), "E".into())));
    }

    #[test]
    fn coronin_ubp1_and_aat1_exons_scan_for_novel_cds_variants() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("panel");
        let markers_tsv = fs::read_to_string(root.join("principal_resistance_marker_info_table.tsv")).unwrap();
        let cds_tsv = fs::read_to_string(root.join("cds.tsv")).unwrap();
        let ref_fasta = fs::read_to_string(root.join("R1.1/R1.1_reference.fasta")).unwrap();
        let amp_tsv = fs::read_to_string(root.join("R1.1/R1.1_amplicon_info.tsv")).unwrap();
        let refs: HashMap<String, String> = read_fasta_str(&ref_fasta).into_iter().collect();

        let mutate_middle = |locus: &str, offset: usize| -> String {
            let mut b = refs[locus].as_bytes().to_vec();
            b[offset] = match b[offset] {
                b'A' => b'C',
                b'C' => b'G',
                b'G' => b'T',
                _ => b'A',
            };
            String::from_utf8(b).unwrap()
        };

        // Mutate a non-marker coding base in coronin, ubp1, and aat1 amplicons on R1.1.
        let cor_loc = "Pf3D7_12_v3-2092558-2092765";
        let ubp_loc = "Pf3D7_01_v3-0194763-0194942";
        let aat_loc = "Pf3D7_06_v3-1215267-1215479";
        let calls = format!(
            "{CALLS_HEADER}{}{}{}",
            call_row("S1", cor_loc, &mutate_middle(cor_loc, 31), 80, ""),
            call_row("S1", ubp_loc, &mutate_middle(ubp_loc, 31), 80, ""),
            call_row("S1", aat_loc, &mutate_middle(aat_loc, 31), 80, ""),
        );
        let rich = annotate_rich_in_memory(&calls, &ref_fasta, &amp_tsv, &RichOptions::default()).unwrap();
        let aa = annotate_aa_in_memory(
            &rich.haplotypes_tsv,
            &rich.alleles_tsv,
            &ref_fasta,
            &amp_tsv,
            Some(&markers_tsv),
            Some(&cds_tsv),
        )
        .unwrap();
        assert!(aa.aa_variants_tsv.lines().any(|l| l.contains("\tcoronin\t1251200\t") && l.contains("\tfalse\t")));
        assert!(aa.aa_variants_tsv.lines().any(|l| l.contains("\tubp1\t0104300\t") && l.contains("\tfalse\t")));
        assert!(aa.aa_variants_tsv.lines().any(|l| l.contains("\taat1\t0629500\t") && l.contains("\tfalse\t")));
    }

    #[test]
    fn crt_72_76_cviet_multi_snp_codon_and_phased_microhaplotype_translate_cleanly() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("panel");
        let markers_tsv = fs::read_to_string(root.join("principal_resistance_marker_info_table.tsv")).unwrap();
        let ref_fasta = fs::read_to_string(root.join("R1.2/R1.2_reference.fasta")).unwrap();
        let amp_tsv = fs::read_to_string(root.join("R1.2/R1.2_amplicon_info.tsv")).unwrap();
        let refs: HashMap<String, String> = read_fasta_str(&ref_fasta).into_iter().collect();
        let locus = "Pf3D7_07_v3-0403499-0403683";
        let wt = &refs[locus];
        // Mutate CVMNK (TGTGTAATGAATAAA at offset 111) -> CVIET (TGTGTAATTGAAACA: M74I + N75E 2-SNP codon + K76T)
        assert_eq!(&wt[111..126], "TGTGTAATGAATAAA");
        let cviet = format!("{}TGTGTAATTGAAACA{}", &wt[..111], &wt[126..]);
        let calls = format!(
            "{CALLS_HEADER}{}{}",
            call_row("S1", locus, wt, 60, ""),
            call_row("S1", locus, &cviet, 40, "")
        );
        let rich = annotate_rich_in_memory(&calls, &ref_fasta, &amp_tsv, &RichOptions::default()).unwrap();
        let aa = annotate_aa_in_memory(
            &rich.haplotypes_tsv,
            &rich.alleles_tsv,
            &ref_fasta,
            &amp_tsv,
            Some(&markers_tsv),
            None,
        )
        .unwrap();
        assert!(aa.aa_haplotypes_tsv.contains("72/73/74/75/76/93\tC/V/M/N/K/T\tC/V/M/N/K/T\tref\t60"));
        assert!(aa.aa_haplotypes_tsv.contains("72/73/74/75/76/93\tC/V/M/N/K/T\tC/V/I/E/T/T\talt\t40"));
        // Verify N75E multi-SNP codon (AAT -> GAA) and K76T (AAA -> ACA).
        assert!(aa.aa_calls_tsv.contains("crt\t0709000\t75\t") && aa.aa_calls_tsv.contains("\tAAT\tGAA\tN\tN\tE\tnonsyn\tfalse\t40"));
        assert!(aa.aa_calls_tsv.contains("crt\t0709000\t76\t") && aa.aa_calls_tsv.contains("\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t40"));
    }

    #[test]
    fn cds_scan_detects_novel_k13_propeller_mutation_and_ignores_crt_intron_indels() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("panel");
        let cds_path = root.join("cds.tsv");
        if !cds_path.exists() {
            return;
        }
        let markers_tsv = fs::read_to_string(root.join("principal_resistance_marker_info_table.tsv")).unwrap();
        let cds_tsv = fs::read_to_string(&cds_path).unwrap();
        let ref_fasta = fs::read_to_string(root.join("R1.2/R1.2_reference.fasta")).unwrap();
        let amp_tsv = fs::read_to_string(root.join("R1.2/R1.2_amplicon_info.tsv")).unwrap();
        let refs: HashMap<String, String> = read_fasta_str(&ref_fasta).into_iter().collect();

        // 1. Novel nonsynonymous mutation in k13 (minus strand, outside the 44 listed codons)
        let k13_loc = "Pf3D7_13_v3-1725231-1725441";
        let k13_wt = &refs[k13_loc];
        // k13:580 is at record offset 25..28; offset 28..31 is codon 579 (not in marker list!)
        let mut k13_mut = k13_wt.as_bytes().to_vec();
        k13_mut[29] = if k13_mut[29] == b'A' { b'G' } else { b'A' }; // middle base of codon 579 -> nonsyn!
        let k13_mut_s = String::from_utf8(k13_mut).unwrap();

        // 2. Indel strictly inside crt intron on R1.2 crt-356 amplicon must NOT trigger frameshift at crt 356!
        let crt_loc = "Pf3D7_07_v3-0405597-0405815";
        let crt_wt = &refs[crt_loc];
        // Record offset 120 is deep in the crt intron (poly-T run); delete 1 T!
        let crt_intron_del = format!("{}{}", &crt_wt[..120], &crt_wt[121..]);

        let calls = format!(
            "{CALLS_HEADER}{}{}",
            call_row("S1", k13_loc, &k13_mut_s, 80, ""),
            call_row("S1", crt_loc, &crt_intron_del, 80, "")
        );
        let rich = annotate_rich_in_memory(&calls, &ref_fasta, &amp_tsv, &RichOptions::default()).unwrap();
        let aa = annotate_aa_in_memory(
            &rich.haplotypes_tsv,
            &rich.alleles_tsv,
            &ref_fasta,
            &amp_tsv,
            Some(&markers_tsv),
            Some(&cds_tsv),
        )
        .unwrap();
        // Novel k13:579 nonsyn mutation detected with known_marker = false!
        assert!(
            aa.aa_variants_tsv.lines().any(|l| l.contains("\tk13\t1343700\t579\t") && l.contains("\tfalse\t")),
            "expected novel k13:579 in aa_variants.tsv:\n{}",
            aa.aa_variants_tsv
        );
        // crt:356 remains effect = ref and upstream_fs = false despite 1-bp intron deletion!
        assert!(
            aa.aa_calls_tsv.lines().any(|l| l.contains("\tcrt\t0709000\t356\t") && l.contains("\tref\tfalse\t80")),
            "crt:356 should remain ref (upstream_fs=false) despite intron indel:\n{}",
            aa.aa_calls_tsv
        );
    }

    #[test]
    fn baseline_normalized_columns_anchor_dhps_437_to_sensitive_a_and_preserve_3d7_columns() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("panel");
        let markers_tsv = fs::read_to_string(root.join("principal_resistance_marker_info_table.tsv")).unwrap();
        let cds_tsv = fs::read_to_string(root.join("cds.tsv")).unwrap();
        let ref_fasta = fs::read_to_string(root.join("R1.2/R1.2_reference.fasta")).unwrap();
        let amp_tsv = fs::read_to_string(root.join("R1.2/R1.2_amplicon_info.tsv")).unwrap();
        let refs: HashMap<String, String> = read_fasta_str(&ref_fasta).into_iter().collect();

        // R1.2 dhps 431/436/437 amplicon: insert_start=549609, trim_left=1 -> rec_start=549610.
        // dhps:437 genomic [549683, 549686) -> record offset 73..76, 3D7 codon is GGT (G).
        let dhps_loc = "Pf3D7_08_v3-0549609-0549776";
        let dhps_3d7 = &refs[dhps_loc];
        assert_eq!(&dhps_3d7[73..76], "GGT");
        let dhps_sens_wt = format!("{}GCT{}", &dhps_3d7[..73], &dhps_3d7[76..]); // A437 (GCT)
        let dhps_sens_syn = format!("{}GCC{}", &dhps_3d7[..73], &dhps_3d7[76..]); // A437 (GCC, syn to GCT)

        // Also include crt:76 synonymous (AAA -> AAG) to verify standard sensitive_effect = syn.
        let crt_loc = "Pf3D7_07_v3-0403499-0403683";
        let crt_wt = &refs[crt_loc];
        assert_eq!(&crt_wt[123..126], "AAA");
        let crt_syn = format!("{}AAG{}", &crt_wt[..123], &crt_wt[126..]);

        let calls = format!(
            "{CALLS_HEADER}{}{}{}{}",
            call_row("S_3D7", dhps_loc, dhps_3d7, 100, ""),
            call_row("S_WT", dhps_loc, &dhps_sens_wt, 100, ""),
            call_row("S_SYN", dhps_loc, &dhps_sens_syn, 100, ""),
            call_row("S_CRT_SYN", crt_loc, &crt_syn, 100, ""),
        );
        let rich = annotate_rich_in_memory(&calls, &ref_fasta, &amp_tsv, &RichOptions::default()).unwrap();
        let aa = annotate_aa_in_memory(
            &rich.haplotypes_tsv,
            &rich.alleles_tsv,
            &ref_fasta,
            &amp_tsv,
            Some(&markers_tsv),
            Some(&cds_tsv),
        )
        .unwrap();

        // 1. Headers append new columns without removing or reordering existing ones.
        let calls_hdr: Vec<&str> = aa.aa_calls_tsv.lines().next().unwrap().split('\t').collect();
        assert_eq!(calls_hdr.len(), 18);
        assert_eq!(calls_hdr[11], "effect");
        assert_eq!(calls_hdr[16], "flags");
        assert_eq!(calls_hdr[17], "sensitive_effect");

        let haps_hdr: Vec<&str> = aa.aa_haplotypes_tsv.lines().next().unwrap().split('\t').collect();
        assert_eq!(haps_hdr.len(), 15);
        assert_eq!(haps_hdr[8], "effect");
        assert_eq!(haps_hdr[12], "flags");
        assert_eq!(haps_hdr[13], "sensitive_mhap");
        assert_eq!(haps_hdr[14], "sensitive_effect");

        let vars_hdr: Vec<&str> = aa.aa_variants_tsv.lines().next().unwrap().split('\t').collect();
        assert_eq!(vars_hdr.len(), 18);
        assert_eq!(vars_hdr[10], "effect");
        assert_eq!(vars_hdr[11], "known_marker");
        assert_eq!(vars_hdr[15], "flags");
        assert_eq!(vars_hdr[16], "sensitive_aa");
        assert_eq!(vars_hdr[17], "sensitive_effect");

        // 2. aa_calls sensitive_effect assertions for dhps:437 and crt:76.
        let find_call = |sample: &str, gene: &str, pos: &str| -> Vec<&str> {
            aa.aa_calls_tsv
                .lines()
                .skip(1)
                .map(|l| l.split('\t').collect::<Vec<_>>())
                .find(|f| f[0] == sample && f[1] == gene && f[3] == pos)
                .unwrap_or_else(|| panic!("missing call {sample} {gene}:{pos}"))
        };
        let c_3d7 = find_call("S_3D7", "dhps", "437");
        assert_eq!(c_3d7[9], "A"); // sensitive_aa
        assert_eq!(c_3d7[10], "G"); // aa
        assert_eq!(c_3d7[11], "ref"); // 3D7-relative effect preserved
        assert_eq!(c_3d7[17], "nonsyn"); // sensitive_effect!

        let c_wt = find_call("S_WT", "dhps", "437");
        assert_eq!(c_wt[7], "GCT");
        assert_eq!(c_wt[10], "A");
        assert_eq!(c_wt[11], "nonsyn");
        assert_eq!(c_wt[17], "wt");

        let c_syn = find_call("S_SYN", "dhps", "437");
        assert_eq!(c_syn[7], "GCC");
        assert_eq!(c_syn[10], "A");
        assert_eq!(c_syn[11], "nonsyn");
        assert_eq!(c_syn[17], "syn");

        let c_crt_syn = find_call("S_CRT_SYN", "crt", "76");
        assert_eq!(c_crt_syn[11], "syn");
        assert_eq!(c_crt_syn[17], "syn");

        // 3. aa_haplotypes sensitive_mhap + sensitive_effect assertions.
        let find_hap = |sample: &str, gene: &str| -> Vec<&str> {
            aa.aa_haplotypes_tsv
                .lines()
                .skip(1)
                .map(|l| l.split('\t').collect::<Vec<_>>())
                .find(|f| f[0] == sample && f[1] == gene)
                .unwrap_or_else(|| panic!("missing hap {sample} {gene}"))
        };
        let h_3d7 = find_hap("S_3D7", "dhps");
        assert_eq!(h_3d7[6], "I/S/G"); // ref_mhap
        assert_eq!(h_3d7[7], "I/S/G"); // mhap
        assert_eq!(h_3d7[8], "ref");
        assert_eq!(h_3d7[13], "I/S/A"); // sensitive_mhap
        assert_eq!(h_3d7[14], "alt"); // sensitive_effect

        let h_wt = find_hap("S_WT", "dhps");
        assert_eq!(h_wt[7], "I/S/A");
        assert_eq!(h_wt[8], "alt");
        assert_eq!(h_wt[13], "I/S/A");
        assert_eq!(h_wt[14], "wt");

        let h_syn = find_hap("S_SYN", "dhps");
        assert_eq!(h_syn[13], "I/S/A");
        assert_eq!(h_syn[14], "syn");

        // 4. aa_variants emits 3D7-identical non-sensitive dhps G437 with sensitive_aa=A, sensitive_effect=nonsyn.
        let v_3d7: Vec<&str> = aa
            .aa_variants_tsv
            .lines()
            .skip(1)
            .map(|l| l.split('\t').collect::<Vec<_>>())
            .find(|f| f[0] == "S_3D7" && f[1] == "dhps" && f[3] == "437")
            .unwrap_or_else(|| panic!("expected 3D7 dhps:437 in aa_variants:\n{}", aa.aa_variants_tsv));
        assert_eq!(v_3d7[10], "ref");
        assert_eq!(v_3d7[11], "true"); // known_marker
        assert_eq!(v_3d7[16], "A"); // sensitive_aa
        assert_eq!(v_3d7[17], "nonsyn"); // sensitive_effect
        assert_eq!(aa.summary.novel_nonsyn_rows, 0);
    }
}
