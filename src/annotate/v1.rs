//! `twain annotate`: one-pass replacement for the postprocessing chain of mad4hatter v1.0
//! (COLLAPSE_CONCATENATED_READS → ALIGN_TO_REFERENCE → FILTER_ASVS → MASK_REFERENCE_HOMOPOLYMERS
//! + MASK_SEQUENCES → BUILD_PSEUDOCIGAR ×2 → BUILD_ALLELETABLE). Tandem-repeat masks come from
//! a pre-computed `trf -m` `.mask` FASTA or are computed in pure Rust via [`crate::annotate::trf`].
//!
//! Outputs are byte-identical to the v1.0 scripts, quirks included (documented in
//! `docs/spec/postprocessing-semantics.md`). Where v1.0 crashes, this fails with an explanation
//! instead of guessing a new behaviour.

use crate::provenance::{
    self, AnnotateInputsProvenance, AnnotateParamsProvenance, AnnotateProvenance, BuildInfo,
    FileDigest, PROVENANCE_SCHEMA_VERSION,
};
use crate::panel;
use crate::pwalign;
use anyhow::{bail, Context, Result};
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::rc::Rc;

pub struct Options {
    pub clusters: PathBuf,
    pub reference: PathBuf,
    pub amplicon_info: PathBuf,
    /// `trf -m` output (tandem-repeat mask); used when masking is on.
    pub trf_mask: Option<PathBuf>,
    /// Homopolymer threshold, or None to skip homopolymer masking.
    pub homopolymer_threshold: Option<i64>,
    /// Masking at all (v1.0: off when `masked_fasta` is set or both mask types are disabled).
    pub masking: bool,
    pub alignment_threshold: f64,
    /// `just_concatenate`: collapse concatenated (10 N) reads first.
    pub collapse: bool,
    pub out_dir: PathBuf,
    /// Also write the v1.0 intermediate files (alignments, filtered, masked, pseudo-CIGARs) here.
    pub intermediates: Option<PathBuf>,
}

/// A clusters row as BUILD_ALLELETABLE and ALIGN_TO_REFERENCE see it.
#[derive(Clone)]
struct Cluster {
    sample: String,
    locus: String,
    asv: String,
    reads: i64,
    allele: String,
}

/// One row of `filtered.alignments.txt`, plus its masked versions when masking is on.
struct Aligned {
    sample: String,
    asv: String,
    hapseq: String,
    refseq: String,
    refid: String,
    score: f64,
    indels: usize,
    masked_refseq: String,
    masked_hapseq: String,
    pc_unmasked: String,
    pc_masked: String,
}

pub(super) fn read_tsv_str(text: &str) -> (Vec<String>, Vec<Vec<String>>) {
    let mut lines = text.lines().map(|l| l.trim_end_matches('\r'));
    let header: Vec<String> = lines.next().unwrap_or_default().split('\t').map(str::to_string).collect();
    let rows = lines.filter(|l| !l.is_empty()).map(|l| l.split('\t').map(str::to_string).collect()).collect();
    (header, rows)
}

#[cfg(test)]
fn read_tsv(path: &Path) -> Result<(Vec<String>, Vec<Vec<String>>)> {
    let text = fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    Ok(read_tsv_str(&text))
}

pub(super) fn column_named(header: &[String], name: &str, label: &str) -> Result<usize> {
    header.iter().position(|h| h == name).with_context(|| format!("{label} has no '{name}' column"))
}

/// FASTA records in file order: (full header line after '>', uppercase sequence).
pub(crate) fn read_fasta_str(text: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for line in text.lines() {
        if let Some(name) = line.strip_prefix('>') {
            out.push((name.to_string(), String::new()));
        } else if let Some((_, seq)) = out.last_mut() {
            seq.push_str(&line.trim().to_ascii_uppercase());
        }
    }
    out
}

pub(crate) fn read_fasta(path: &Path) -> Result<Vec<(String, String)>> {
    let text = fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    Ok(read_fasta_str(&text))
}

/// R `write.table` formatting for whole-number alignment scores.
fn r_number(x: f64) -> String {
    debug_assert!(x.fract() == 0.0 && x.abs() < 1e5);
    format!("{}", x as i64)
}

const JUNCTION: &str = "NNNNNNNNNN";

fn collapse(rows: Vec<Cluster>) -> Result<Vec<Cluster>> {
    let is_concat = |c: &Cluster| c.asv.bytes().filter(|&b| b == b'N').count() == 10;
    let (conc, mut out): (Vec<Cluster>, Vec<Cluster>) = rows.into_iter().partition(is_concat);
    if !conc.is_empty() {
        // Groups by (sampleID, locus) in order of first appearance (groupby sort=False).
        let mut order: Vec<(String, String)> = Vec::new();
        let mut groups: HashMap<(String, String), Vec<Cluster>> = HashMap::new();
        for c in conc {
            let key = (c.sample.clone(), c.locus.clone());
            if !groups.contains_key(&key) {
                order.push(key.clone());
            }
            groups.entry(key).or_default().push(c);
        }
        for key in order {
            let g = &groups[&key];
            let mut sides = Vec::with_capacity(g.len());
            for c in g {
                let parts: Vec<&str> = c.asv.split(JUNCTION).collect();
                if parts.len() != 2 {
                    bail!(
                        "ASV {} in {} {} has 10 N that are not one contiguous junction; \
                         v1.0's collapse step fails on this (Q2)",
                        c.asv,
                        c.sample,
                        c.locus
                    );
                }
                sides.push((parts[0].to_string(), parts[1].to_string()));
            }
            // Each read takes the shortest compatible left and right independently (first on ties).
            let mut sums: Vec<((String, String), i64)> = Vec::new();
            for (c, (left, right)) in g.iter().zip(&sides) {
                let (mut nl, mut nr) = (left.clone(), right.clone());
                for (ol, or) in &sides {
                    let lm = left.starts_with(ol.as_str()) || ol.starts_with(left.as_str());
                    let rm = right.ends_with(or.as_str()) || or.ends_with(right.as_str());
                    if lm && rm {
                        if ol.len() < nl.len() {
                            nl = ol.clone();
                        }
                        if or.len() < nr.len() {
                            nr = or.clone();
                        }
                    }
                }
                match sums.iter_mut().find(|(k, _)| *k == (nl.clone(), nr.clone())) {
                    Some((_, s)) => *s += c.reads,
                    None => sums.push(((nl, nr), c.reads)),
                }
            }
            sums.sort_by(|a, b| a.0.cmp(&b.0)); // groupby(...) default sort=True
            // allele lookup against the group's original ASVs (distinct (locus, asv, allele)).
            let mut alleles: Vec<(&str, &str)> = Vec::new();
            for c in g {
                if !alleles.contains(&(c.asv.as_str(), c.allele.as_str())) {
                    alleles.push((c.asv.as_str(), c.allele.as_str()));
                }
            }
            for ((nl, nr), reads) in sums {
                let joined = format!("{nl}{JUNCTION}{nr}");
                let matches: Vec<&str> = alleles.iter().filter(|(a, _)| *a == joined).map(|(_, al)| *al).collect();
                if matches.is_empty() {
                    bail!(
                        "concatenated reads in {} {} collapse to {}, which is not one of the \
                         original ASVs; v1.0 gives it an empty allele and ALIGN_TO_REFERENCE \
                         then crashes (Q3)",
                        key.0,
                        key.1,
                        joined
                    );
                }
                for allele in matches {
                    out.push(Cluster {
                        sample: key.0.clone(),
                        locus: key.1.clone(),
                        asv: joined.replace(JUNCTION, "N"),
                        reads,
                        allele: allele.to_string(),
                    });
                }
            }
        }
    }
    // Stable sort by (sampleID, locus, asv), code point order.
    out.sort_by(|a, b| (&a.sample, &a.locus, &a.asv).cmp(&(&b.sample, &b.locus, &b.asv)));
    Ok(out)
}

/// `mask_homopolymers.R`'s run-length logic, quirks included.
pub(super) fn homopolymer_mask(seq: &str, threshold: i64) -> String {
    let mut v: Vec<u8> = Vec::new();
    let mut l: Vec<i64> = Vec::new();
    for b in seq.bytes() {
        if v.last() == Some(&b) {
            *l.last_mut().unwrap() += 1;
        } else {
            v.push(b);
            l.push(1);
        }
    }
    let k = v.len();
    if k == 0 {
        return String::new();
    }
    let over = |l: &[i64]| l.iter().map(|&x| x > threshold).collect::<Vec<bool>>();
    let h = over(&l);
    for i in 0..k {
        if h[i] {
            v[i] = b'N';
            l[i] += 2;
        }
    }
    let h2 = over(&l);
    for i in 1..k {
        if h2[i - 1] {
            l[i] -= 1;
        }
    }
    let h3 = over(&l);
    for i in 0..k - 1 {
        if h3[i + 1] {
            l[i] -= 1;
        }
    }
    let minus_one: Vec<bool> = l.iter().map(|&x| x == -1).collect();
    for i in 0..k - 1 {
        if minus_one[i + 1] {
            l[i] -= 1;
        }
    }
    // l[c(1, k)] <- l[c(1, k)] - (v[c(1, k)] == "N"): with k == 1 that is one decrement.
    let (first, last) = (l[0] - (v[0] == b'N') as i64, l[k - 1] - (v[k - 1] == b'N') as i64);
    l[0] = first;
    l[k - 1] = last;
    let mut out = String::new();
    for i in 0..k {
        for _ in 0..l[i].max(0) {
            out.push(v[i] as char);
        }
    }
    out
}

/// 1-based positions of N/n in a mask sequence.
pub(super) fn n_positions(seq: &str) -> Vec<usize> {
    seq.bytes().enumerate().filter(|(_, b)| matches!(b, b'N' | b'n')).map(|(i, _)| i + 1).collect()
}

pub(super) fn mask_refseq(refseq: &str, mask: &HashSet<usize>) -> String {
    let mut j = 0;
    refseq
        .bytes()
        .map(|c| {
            if c == b'-' {
                '-'
            } else {
                j += 1;
                if mask.contains(&j) {
                    'N'
                } else {
                    c as char
                }
            }
        })
        .collect()
}

pub(super) fn mask_hapseq(refseq: &str, hapseq: &str, mask: &HashSet<usize>) -> String {
    if mask.is_empty() {
        return hapseq.to_string();
    }
    let mut h: Vec<u8> = hapseq.bytes().collect();
    let mut j = 0;
    for (col, c) in refseq.bytes().enumerate() {
        if c != b'-' {
            j += 1;
            if mask.contains(&j) {
                h[col] = b'n';
            }
        }
    }
    // Matches R's `gsub("n[ACTG]n", "nn", h)`: non-overlapping, left to right.
    let mut out = Vec::with_capacity(h.len());
    let mut i = 0;
    while i < h.len() {
        if i + 2 < h.len() && h[i] == b'n' && b"ACTG".contains(&h[i + 1]) && h[i + 2] == b'n' {
            out.extend_from_slice(b"nn");
            i += 3;
        } else {
            out.push(h[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap()
}

pub(super) fn pseudocigar(reference: &str, query: &str) -> Result<String> {
    let (r, q) = (reference.as_bytes(), query.as_bytes());
    if r.len() != q.len() {
        bail!("pseudo-CIGAR: reference and query alignments differ in length");
    }
    let n = r.len();
    let mut rp = vec![0usize; n];
    let mut count = 0;
    for i in 0..n {
        if r[i] != b'-' {
            count += 1;
        }
        rp[i] = count;
    }
    // Masks: `N[N-]*`, non-overlapping, left to right (absorbs trailing insertions).
    let mut masked = vec![false; n];
    let mut events: Vec<(usize, String)> = Vec::new();
    let mut i = 0;
    while i < n {
        if r[i] == b'N' {
            let mut e = i;
            while e + 1 < n && matches!(r[e + 1], b'N' | b'-') {
                e += 1;
            }
            let len = r[i..=e].iter().filter(|&&c| c != b'-').count();
            events.push((i, format!("{}+{}N", rp[i], len)));
            masked[i..=e].iter_mut().for_each(|m| *m = true);
            i = e + 1;
        } else {
            i += 1;
        }
    }
    // Insertions (ref '-') and deletions (query '-'): maximal runs of unmasked columns.
    let mut i = 0;
    while i < n {
        if !masked[i] && r[i] == b'-' {
            let s = i;
            while i < n && !masked[i] && r[i] == b'-' {
                i += 1;
            }
            events.push((s, format!("{}I={}", rp[s] + 1, &query[s..i])));
        } else if !masked[i] && q[i] == b'-' {
            let s = i;
            while i < n && !masked[i] && q[i] == b'-' {
                i += 1;
            }
            events.push((s, format!("{}D={}", rp[s], &reference[s..i])));
        } else {
            if !masked[i] && r[i] != q[i] {
                events.push((i, format!("{}{}", rp[i], q[i] as char)));
            }
            i += 1;
        }
    }
    events.sort_by_key(|(s, _)| *s);
    Ok(if events.is_empty() {
        ".".to_string()
    } else {
        events.into_iter().map(|(_, e)| e).collect()
    })
}

fn read_clusters_str(text: &str, label: &str) -> Result<Vec<Cluster>> {
    let (h, rows) = read_tsv_str(text);
    let (s, l, a, r, al) = (
        column_named(&h, "sampleID", label)?,
        column_named(&h, "locus", label)?,
        column_named(&h, "asv", label)?,
        column_named(&h, "reads", label)?,
        column_named(&h, "allele", label)?,
    );
    rows.iter()
        .map(|f| {
            Ok(Cluster {
                sample: f[s].clone(),
                locus: f[l].clone(),
                asv: f[a].clone(),
                reads: f[r].parse().with_context(|| format!("reads '{}' in {label}", f[r]))?,
                allele: f.get(al).cloned().unwrap_or_default(),
            })
        })
        .collect()
}

fn read_clusters(path: &Path) -> Result<Vec<Cluster>> {
    let text = fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    read_clusters_str(&text, &path.display().to_string())
}

/// Union of mask positions per reference name.
fn mask_positions_from(
    trf_records: Option<Vec<(String, String)>>,
    homopolymer_threshold: Option<i64>,
    reference: &[(String, String)],
) -> Result<HashMap<String, HashSet<usize>>> {
    let mut sources: Vec<Vec<(String, String)>> = Vec::new();
    if let Some(trf) = trf_records {
        sources.push(trf);
    }
    if let Some(t) = homopolymer_threshold {
        sources.push(reference.iter().map(|(name, seq)| (name.clone(), homopolymer_mask(seq, t))).collect());
    }
    let mut positions: HashMap<String, HashSet<usize>> = HashMap::new();
    for source in &sources {
        for (name, seq) in source {
            positions.entry(name.clone()).or_default().extend(n_positions(seq));
        }
    }
    if positions.values().all(|p| p.is_empty()) {
        bail!("no reference has any masked base; v1.0's MASK_SEQUENCES fails on this (Q8)");
    }
    let lengths: HashMap<&str, usize> = reference.iter().map(|(n, s)| (n.as_str(), s.len())).collect();
    for (name, p) in &positions {
        if let (Some(&len), Some(&max)) = (lengths.get(name.as_str()), p.iter().max()) {
            if max > len {
                bail!(
                    "mask for {name} extends past the reference (position {max} of {len}); v1.0 \
                     writes garbage into the masked ASV in this case (homopolymer quirk, Q7)"
                );
            }
        }
    }
    Ok(positions)
}

fn mask_positions(opts: &Options, reference: &[(String, String)]) -> Result<HashMap<String, HashSet<usize>>> {
    let trf = match &opts.trf_mask {
        Some(p) => Some(read_fasta(p)?),
        None => None,
    };
    mask_positions_from(trf, opts.homopolymer_threshold, reference)
}

fn write_rows(path: &Path, header: &str, rows: impl Iterator<Item = String>) -> Result<()> {
    let mut out = String::from(header);
    out.push('\n');
    for r in rows {
        out.push_str(&r);
        out.push('\n');
    }
    fs::write(path, out).with_context(|| format!("writing {}", path.display()))
}

/// Largest reference overhang (`insert_len - fasta_len`) that annotate clips. Larger differences
/// mean the panel and reference disagree, and the ASV is aligned unclipped.
const MAX_OVERHANG: usize = 4;

/// Result of aligning one ASV to its reference, after optional end clipping.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct AsvAlignment {
    pub(super) aligned_ref: String,
    pub(super) aligned_hap: String,
    pub(super) score: f64,
    /// Bases removed from the N-stripped ASV before alignment (left, right). (0, 0) when d = 0.
    pub(super) clip: (usize, usize),
}

impl AsvAlignment {
    pub(super) fn indels(&self) -> usize {
        self.aligned_ref.matches('-').count() + self.aligned_hap.matches('-').count()
    }
}

/// Aligns `hap` (the N-stripped ASV) to `refseq`. `d` is the locus's expected overhang: with
/// `d > 0`, every split of `d` bases between the ASV's two ends is clipped off, each clipped ASV
/// is globally aligned with the unchanged Biostrings-exact aligner, and the best is kept (ties:
/// smallest `|l - r|`, then smallest `l`). Pre-trimmed references then score full-insert ASVs
/// without end gaps, and positions stay relative to the reference record.
pub(super) fn align_asv(refseq: &[u8], hap: &[u8], d: usize) -> Result<AsvAlignment> {
    if d == 0 || hap.len() <= d {
        let (aligned_ref, aligned_hap, score) = pwalign::align(refseq, hap)?;
        return Ok(AsvAlignment { aligned_ref, aligned_hap, score, clip: (0, 0) });
    }
    let mut best: Option<AsvAlignment> = None;
    // Increasing `l`, replacing only on a strict improvement: equal keys keep the smaller `l`.
    for l in 0..=d {
        let r = d - l;
        let (aligned_ref, aligned_hap, score) = pwalign::align(refseq, &hap[l..hap.len() - r])?;
        let better = match &best {
            None => true,
            Some(b) => score > b.score || (score == b.score && l.abs_diff(r) < b.clip.0.abs_diff(b.clip.1)),
        };
        if better {
            best = Some(AsvAlignment { aligned_ref, aligned_hap, score, clip: (l, r) });
        }
    }
    Ok(best.expect("d >= 1 gives at least one candidate"))
}

/// locus -> expected overhang `d`, from `amplicon_info` insert coordinates and the reference
/// records. `d = insert_len - fasta_len` when that is in `1..=MAX_OVERHANG`, else 0 (no
/// coordinates, a full-insert reference, or an inconsistent panel). Loci without a reference
/// record are absent; callers treat absent as 0.
pub(super) fn overhangs(amplicon_info_text: &str, label: &str, refs: &HashMap<&str, &str>) -> Result<HashMap<String, usize>> {
    let coords = panel::read_insert_coords(amplicon_info_text, label)?;
    Ok(coords
        .into_iter()
        .filter_map(|(target, (start, end))| {
            let fasta_len = refs.get(target.as_str())?.len();
            let d = usize::try_from(end - start).ok()?.saturating_sub(fasta_len);
            Some((target, if (1..=MAX_OVERHANG).contains(&d) { d } else { 0 }))
        })
        .collect())
}

/// Steps 2-3, shared by `run` and `annotate_in_memory`: one alignment per cluster row, computed
/// once per distinct (locus, asv). `d` is per locus, so the cache key stays (locus, asv).
fn align_clusters(
    clusters: &[Cluster],
    ref_seq: &HashMap<&str, &str>,
    overhang: &HashMap<String, usize>,
) -> Result<Vec<Rc<AsvAlignment>>> {
    let mut cache: HashMap<(&str, &str), Rc<AsvAlignment>> = HashMap::new();
    let mut out = Vec::with_capacity(clusters.len());
    for c in clusters {
        let key = (c.locus.as_str(), c.asv.as_str());
        if let Some(a) = cache.get(&key) {
            out.push(Rc::clone(a));
            continue;
        }
        let refseq = ref_seq
            .get(c.locus.as_str())
            .with_context(|| format!("no reference sequence named {}", c.locus))?;
        let hap: String = c.asv.chars().filter(|&ch| ch != 'N').collect();
        let d = overhang.get(c.locus.as_str()).copied().unwrap_or(0);
        let aln = Rc::new(
            align_asv(refseq.as_bytes(), hap.as_bytes(), d)
                .with_context(|| format!("aligning {} {} to its reference", c.locus, c.asv))?,
        );
        cache.insert(key, Rc::clone(&aln));
        out.push(aln);
    }
    Ok(out)
}

/// Filters aligned ASVs (`score > threshold`), applies masking, and computes pseudo-CIGARs.
fn filter_aligned(
    clusters: &[Cluster],
    alignments: &[Rc<AsvAlignment>],
    masks: Option<&HashMap<String, HashSet<usize>>>,
    threshold: f64,
) -> Result<Vec<Aligned>> {
    let empty = HashSet::new();
    let mut pc_cache: HashMap<(String, String), String> = HashMap::new();
    let mut pc = |r: &str, q: &str| -> Result<String> {
        if let Some(v) = pc_cache.get(&(r.to_string(), q.to_string())) {
            return Ok(v.clone());
        }
        let v = pseudocigar(r, q)?;
        pc_cache.insert((r.to_string(), q.to_string()), v.clone());
        Ok(v)
    };

    let mut filtered: Vec<Aligned> = Vec::new();
    for (c, aln) in clusters.iter().zip(alignments) {
        if aln.score <= threshold {
            continue;
        }
        let (refseq, hapseq) = (&aln.aligned_ref, &aln.aligned_hap);
        let (masked_refseq, masked_hapseq) = match masks {
            Some(m) => {
                let p = m.get(c.locus.as_str()).unwrap_or(&empty);
                (mask_refseq(refseq, p), mask_hapseq(refseq, hapseq, p))
            }
            None => (refseq.clone(), hapseq.clone()),
        };
        let pc_unmasked = pc(refseq, hapseq)?;
        let pc_masked = if masks.is_some() { pc(&masked_refseq, hapseq)? } else { pc_unmasked.clone() };
        filtered.push(Aligned {
            sample: c.sample.clone(),
            asv: c.asv.clone(),
            hapseq: hapseq.clone(),
            refseq: refseq.clone(),
            refid: c.locus.clone(),
            score: aln.score,
            indels: aln.indels(),
            masked_refseq,
            masked_hapseq,
            pc_unmasked,
            pc_masked,
        });
    }
    if filtered.is_empty() {
        bail!(
            "no ASV aligned with a score above {threshold}; v1.0's BUILD_PSEUDOCIGAR fails on an empty table (Q16)"
        );
    }
    Ok(filtered)
}

pub fn run(opts: &Options) -> Result<()> {
    let reference = read_fasta(&opts.reference)?;
    let ref_seq: HashMap<&str, &str> = reference.iter().map(|(n, s)| (n.as_str(), s.as_str())).collect();

    let mut clusters = read_clusters(&opts.clusters)?;
    if opts.collapse {
        clusters = collapse(clusters)?;
    }

    let amplicon_info = fs::read_to_string(&opts.amplicon_info)
        .with_context(|| format!("reading {}", opts.amplicon_info.display()))?;
    let overhang = overhangs(&amplicon_info, &opts.amplicon_info.display().to_string(), &ref_seq)?;
    let alignments = align_clusters(&clusters, &ref_seq, &overhang)?;

    let masks = if opts.masking { Some(mask_positions(opts, &reference)?) } else { None };
    let filtered = filter_aligned(&clusters, &alignments, masks.as_ref(), opts.alignment_threshold)?;

    fs::create_dir_all(&opts.out_dir)?;
    let filtered_header = "sampleID\tasv\thapseq\trefseq\trefid\tscore\tindels";
    let filtered_row = |a: &Aligned| {
        format!("{}\t{}\t{}\t{}\t{}\t{}\t{}", a.sample, a.asv, a.hapseq, a.refseq, a.refid, r_number(a.score), a.indels)
    };
    let masked_header = "sampleID\tasv\trefid\thapseq\trefseq\tmasked_hapseq\tscore\tindels";
    let masked_row = |a: &Aligned| {
        format!(
            "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            a.sample, a.asv, a.refid, a.hapseq, a.masked_refseq, a.masked_hapseq, r_number(a.score), a.indels
        )
    };
    if masks.is_some() {
        write_rows(&opts.out_dir.join("masked.alignments.txt"), masked_header, filtered.iter().map(masked_row))?;
    } else {
        write_rows(&opts.out_dir.join("filtered.alignments.txt"), filtered_header, filtered.iter().map(filtered_row))?;
    }
    if let Some(dir) = &opts.intermediates {
        fs::create_dir_all(dir)?;
        write_rows(
            &dir.join("alignments.txt"),
            filtered_header,
            clusters.iter().zip(&alignments).map(|(c, a)| {
                format!(
                    "{}\t{}\t{}\t{}\t{}\t{}\t{}",
                    c.sample,
                    c.asv,
                    a.aligned_hap,
                    a.aligned_ref,
                    c.locus,
                    r_number(a.score),
                    a.indels()
                )
            }),
        )?;
        write_rows(&dir.join("filtered.alignments.txt"), filtered_header, filtered.iter().map(filtered_row))?;
        if masks.is_some() {
            write_rows(&dir.join("masked.alignments.txt"), masked_header, filtered.iter().map(masked_row))?;
        }
        let pc_header = "sampleID\trefid\tasv\tpseudo_cigar";
        for (name, masked) in [("alignments.pseudocigar.unmasked.txt", false), ("alignments.pseudocigar.masked.txt", true)] {
            write_rows(
                &dir.join(name),
                pc_header,
                filtered.iter().map(|a| {
                    format!("{}\t{}\t{}\t{}", a.sample, a.refid, a.asv, if masked { &a.pc_masked } else { &a.pc_unmasked })
                }),
            )?;
        }
    }

    write_allele_tables(opts, &clusters, &filtered, &amplicon_info)?;
    let prov = AnnotateProvenance {
        schema_version: PROVENANCE_SCHEMA_VERSION,
        command: "annotate".to_string(),
        twain: BuildInfo::current(false),
        inputs: AnnotateInputsProvenance {
            clusters: FileDigest::from_path(&opts.clusters)?,
            reference: FileDigest::from_path(&opts.reference)?,
            amplicon_info: FileDigest::from_path(&opts.amplicon_info)?,
            trf_mask: if opts.masking {
                opts.trf_mask.as_deref().map(FileDigest::from_path).transpose()?
            } else {
                None
            },
        },
        params: AnnotateParamsProvenance {
            collapse: opts.collapse,
            alignment_threshold: opts.alignment_threshold,
            masking: opts.masking,
            homopolymer_threshold: if opts.masking { opts.homopolymer_threshold } else { None },
        },
    };
    provenance::write_json(&opts.out_dir.join("annotate.provenance.json"), &prov)
}

/// Builds `allele_data.txt` and `allele_data_collapsed.txt` (shared by CLI and WASM).
fn build_allele_tables(
    clusters: &[Cluster],
    filtered: &[Aligned],
    amplicon_info_tsv: &str,
    amplicon_label: &str,
) -> Result<(String, String)> {
    // Inner joins on (sampleID, locus, asv): each clusters row × matching filtered rows, three
    // times over (unmasked pc, masked pc, aligned table), in the joined tables' order.
    let mut by_key: HashMap<(&str, &str, &str), Vec<&Aligned>> = HashMap::new();
    for a in filtered {
        by_key.entry((a.sample.as_str(), a.refid.as_str(), a.asv.as_str())).or_default().push(a);
    }
    type Row = (String, String, String, i64, String, String, String);
    let mut rows: Vec<Row> = Vec::new();
    for c in clusters {
        let Some(m) = by_key.get(&(c.sample.as_str(), c.locus.as_str(), c.asv.as_str())) else { continue };
        for u in m {
            for k in m {
                for a in m {
                    rows.push((
                        c.sample.clone(),
                        c.locus.clone(),
                        c.asv.clone(),
                        c.reads,
                        u.pc_unmasked.clone(),
                        k.pc_masked.clone(),
                        a.masked_hapseq.clone(),
                    ));
                }
            }
        }
    }
    rows.sort_by(|a, b| a.1.as_bytes().cmp(b.1.as_bytes())); // arrange(locus): stable, byte order
    let mut seen = HashSet::new();
    rows.retain(|r| seen.insert(r.clone())); // distinct()

    // left join pool by target_name
    let (h, info) = read_tsv_str(amplicon_info_tsv);
    let (t, p) = (column_named(&h, "target_name", amplicon_label)?, column_named(&h, "pool", amplicon_label)?);
    let mut pools: HashMap<&str, Vec<&str>> = HashMap::new();
    for f in &info {
        pools.entry(f[t].as_str()).or_default().push(f[p].as_str());
    }
    let na = vec!["NA"];
    let mut allele_data = String::from(
        "sample_name\ttarget_name\tasv\tpseudocigar_unmasked\tasv_masked\tpseudocigar_masked\treads\tpool\n",
    );
    let mut with_pool: Vec<(&Row, &str)> = Vec::new();
    for r in &rows {
        for pool in pools.get(r.1.as_str()).unwrap_or(&na) {
            with_pool.push((r, pool));
            writeln!(allele_data, "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}", r.0, r.1, r.2, r.4, r.6, r.5, r.3, pool)?;
        }
    }

    // allele_data_collapsed: reads summed per (sample, target, asv_masked, pc_masked), then distinct.
    let key = |(r, _): &(&Row, &str)| (r.0.clone(), r.1.clone(), r.6.clone(), r.5.clone());
    let mut sums: HashMap<(String, String, String, String), i64> = HashMap::new();
    for x in &with_pool {
        *sums.entry(key(x)).or_default() += x.0 .3;
    }
    let mut allele_data_collapsed =
        String::from("sample_name\ttarget_name\tasv_masked\tpseudocigar_masked\treads\tpool\n");
    let mut seen = HashSet::new();
    for x in &with_pool {
        let k = key(x);
        let line = format!("{}\t{}\t{}\t{}\t{}\t{}", k.0, k.1, k.2, k.3, sums[&k], x.1);
        if seen.insert(line.clone()) {
            allele_data_collapsed.push_str(&line);
            allele_data_collapsed.push('\n');
        }
    }
    Ok((allele_data, allele_data_collapsed))
}

fn write_allele_tables(opts: &Options, clusters: &[Cluster], filtered: &[Aligned], amplicon_info: &str) -> Result<()> {
    let label = opts.amplicon_info.display().to_string();
    let (table, collapsed) = build_allele_tables(clusters, filtered, amplicon_info, &label)?;
    fs::write(opts.out_dir.join("allele_data.txt"), table)?;
    fs::write(opts.out_dir.join("allele_data_collapsed.txt"), collapsed)?;
    Ok(())
}

/// Output of `annotate_in_memory` (exact same TSVs written by `twain annotate`, zero disk I/O).
pub struct AnnotateOutput {
    pub allele_data: String,
    pub allele_data_collapsed: String,
    pub alignments_filename: String,
    pub alignments: String,
}

/// Options for `annotate_in_memory`.
pub struct InMemoryOptions {
    pub homopolymer_threshold: Option<i64>,
    pub masking: bool,
    pub alignment_threshold: f64,
    pub collapse: bool,
}

impl Default for InMemoryOptions {
    fn default() -> Self {
        Self {
            homopolymer_threshold: Some(5),
            masking: true,
            alignment_threshold: 60.0,
            collapse: true,
        }
    }
}

/// Runs `twain annotate` completely in memory (WASM / library friendly).
pub fn annotate_in_memory(
    clusters_tsv: &str,
    reference_fasta: &str,
    amplicon_info_tsv: &str,
    trf_mask_fasta: Option<&str>,
    opts: &InMemoryOptions,
) -> Result<AnnotateOutput> {
    let reference = read_fasta_str(reference_fasta);
    let ref_seq: HashMap<&str, &str> = reference.iter().map(|(n, s)| (n.as_str(), s.as_str())).collect();

    let mut clusters = read_clusters_str(clusters_tsv, "clusters")?;
    if opts.collapse {
        clusters = collapse(clusters)?;
    }

    let overhang = overhangs(amplicon_info_tsv, "amplicon_info", &ref_seq)?;
    let alignments = align_clusters(&clusters, &ref_seq, &overhang)?;

    let masks = if opts.masking {
        let trf = trf_mask_fasta.map(read_fasta_str);
        Some(mask_positions_from(trf, opts.homopolymer_threshold, &reference)?)
    } else {
        None
    };
    let filtered = filter_aligned(&clusters, &alignments, masks.as_ref(), opts.alignment_threshold)?;

    let (alignments_filename, alignments) = if masks.is_some() {
        let mut s = String::from("sampleID\tasv\trefid\thapseq\trefseq\tmasked_hapseq\tscore\tindels\n");
        for a in &filtered {
            writeln!(
                s,
                "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                a.sample, a.asv, a.refid, a.hapseq, a.masked_refseq, a.masked_hapseq, r_number(a.score), a.indels
            )?;
        }
        ("masked.alignments.txt".to_string(), s)
    } else {
        let mut s = String::from("sampleID\tasv\thapseq\trefseq\trefid\tscore\tindels\n");
        for a in &filtered {
            writeln!(
                s,
                "{}\t{}\t{}\t{}\t{}\t{}\t{}",
                a.sample, a.asv, a.hapseq, a.refseq, a.refid, r_number(a.score), a.indels
            )?;
        }
        ("filtered.alignments.txt".to_string(), s)
    };

    let (allele_data, allele_data_collapsed) =
        build_allele_tables(&clusters, &filtered, amplicon_info_tsv, "amplicon_info")?;
    Ok(AnnotateOutput { allele_data, allele_data_collapsed, alignments_filename, alignments })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn homopolymer_cases_match_r() {
        let t = 5;
        assert_eq!(homopolymer_mask("AAAAAA", t), "NNNNNNN");
        assert_eq!(homopolymer_mask("AAAAAAAAAA", t), "N".repeat(11));
        assert_eq!(homopolymer_mask("CAAAAAA", t), "NNNNNNN");
        assert_eq!(homopolymer_mask("AAAAAAC", t), "NNNNNNN");
        assert_eq!(homopolymer_mask("AAAAAACTTTTTT", t), "N".repeat(13));
        assert_eq!(homopolymer_mask("AAAAAACCTTTTTT", t), "N".repeat(14));
        assert_eq!(homopolymer_mask("NACGT", t), "ACGT");
        assert_eq!(homopolymer_mask("GCAAAAAGC", t), "GCAAAAAGC"); // run of exactly T is not masked
        assert_eq!(homopolymer_mask("GCAAAAAAGC", t), "GNNNNNNNNC"); // T+1 masked, ±1 flank
        let real = "GAAAAAACTTTTTTTATTTTTTTTG";
        // Three merged homopolymers and their flanks become 25 N.
        assert_eq!(homopolymer_mask(&format!("CC{real}CC"), t), format!("CC{}CC", "N".repeat(25)));
    }

    #[test]
    fn hap_mask_gsub_shortens_single_bases_between_masks() {
        let mask: HashSet<usize> = [1, 3, 5].into_iter().collect();
        assert_eq!(mask_hapseq("ACGTA", "AAAAA", &mask), "nnAn");
    }

    /// Every expectation from v1.0's tests/bin/test_build_pseudocigar.R, except one case with a
    /// gap in both sequences at the same column, which a pairwise alignment cannot produce.
    #[test]
    fn pseudocigar_matches_v1_unit_tests() {
        for (r, q, expected) in [
            ("ACT---GT", "ACTACTGT", "4I=ACT"),
            ("ACTGT", "ACTGT", "."),
            ("AGCT--GT-CA--T", "A-CTAGGTGCAACT", "2D=G5I=AG7I=G9I=AC"),
            ("AGCT--GT-CA--TGGGTTNNNNNGGGG", "A-CTAGGTGCAACT---TTAAAAAG--G", "2D=G5I=AG7I=G9I=AC10D=GGG15+5N21D=GG"),
            ("ACTNNT", "ACTGGT", "4+2N"),
            ("ACTNNNNT", "ACTG---T", "4+4N"),
            ("------", "ACTGNT", "1I=ACTGNT"),
            ("ACTGNNNNNTA", "----------A", "1D=ACTG5+5N10D=T"),
            ("GGGACTGNNNNNTA", "GGG-------AA-A", "4D=ACTG8+5N13D=T"),
            ("GGGCCCAAA", "GGG--C--A", "4D=CC7D=AA"),
            ("GGNNNNNGG", "G-------G", "2D=G3+5N8D=G"),
            ("NN--NN", "GGGGGG", "1+4N"),
            ("NN--NN--", "GGGGGGGG", "1+4N"),
            ("NN--NN--G", "GGGGGGGGG", "1+4N"),
            ("NN--NN--G-", "GGGGGGGGGT", "1+4N6I=T"),
            ("GGGGGG", "-GGGGG", "1D=G"),
            ("GGGGGG", "GGGGG-", "6D=G"),
            ("NNNNNN", "GGGGG-", "1+6N"),
            ("NGGGGGN", "GGGGGGG", "1+1N7+1N"),
            ("ACTCCG", "ACTTCG", "4T"),
            ("ACTCCGAATC", "ACTTCGATTC", "4T8T"),
            ("ANNNNNNNNC", "ACTTCGATTC", "2+8N"),
            ("ANNNNNNNNC", "ACTT-GATTC", "2+8N"),
            ("ACTCCGAAT-C", "ACTT-GATTGC", "4T5D=C8T10I=G"),
            ("ACTCAGCGAATC", "ACTTGACGATTC", "4T5G6A10T"),
        ] {
            assert_eq!(pseudocigar(r, q).unwrap(), expected, "ref {r} query {q}");
        }
        assert!(pseudocigar("ACTG", "ACTGT").is_err());
        assert!(pseudocigar("ACATGT", "ACTGT").is_err());
    }

    #[test]
    fn collapse_matches_v1_fixture() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/v1_fixtures");
        let got = collapse(read_clusters(&dir.join("example_input_collapse_concat.tsv")).unwrap()).unwrap();
        let (h, rows) = read_tsv(&dir.join("expected_output_collapse_concat.tsv")).unwrap();
        let col = |n: &str| h.iter().position(|x| x == n).unwrap();
        let expected: Vec<(String, String, String, i64, String)> = rows
            .iter()
            .map(|f| (f[col("sampleID")].clone(), f[col("locus")].clone(), f[col("asv")].clone(), f[col("reads")].parse().unwrap(), f[col("allele")].clone()))
            .collect();
        let got: Vec<(String, String, String, i64, String)> =
            got.into_iter().map(|c| (c.sample, c.locus, c.asv, c.reads, c.allele)).collect();
        assert_eq!(got, expected);

        // Collapsing to a new combination absent from the original ASVs errors (v1.0 crash).
        let c = |a: &str, r: i64, al: &str| Cluster {
            sample: "s2".into(),
            locus: "L1".into(),
            asv: a.into(),
            reads: r,
            allele: al.into(),
        };
        assert!(collapse(vec![c("ACGTACNNNNNNNNNNGGTT", 5, "L1.1"), c("ACGTNNNNNNNNNNTTGGTT", 7, "L1.2")]).is_err());
    }

    fn random_seq(len: usize, seed: &mut u64) -> String {
        (0..len)
            .map(|_| {
                *seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                b"ACGT"[(*seed >> 62) as usize] as char
            })
            .collect()
    }

    #[test]
    fn align_asv_overhang_clipping() {
        let r = random_seq(98, &mut 7);
        let insert = format!("G{r}C");
        let mut snp_asv = insert.clone().into_bytes();
        let snp_base = if snp_asv[50] == b'A' { b'C' } else { b'A' };
        snp_asv[50] = snp_base;
        let snp_str = String::from_utf8(snp_asv).unwrap();
        let mid_ins = format!("{}AAA{}", &insert[..61], &insert[61..]);
        let lead_hp = format!("{}{r}C", &r[..1]);
        let trail_hp = format!("G{r}{}", &r[r.len() - 1..]);

        for (label, ref_s, hap_s, d, exp_clip, exp_score, exp_indels, exp_pc) in [
            ("full_insert", r.as_str(), insert.as_str(), 2, (1, 1), 196.0, 0, Some(".")),
            ("unclipped_d0", r.as_str(), insert.as_str(), 0, (0, 0), 170.0, 2, None),
            ("snp_ref_relative", r.as_str(), snp_str.as_str(), 2, (1, 1), 193.0, 0, None),
            ("mid_insertion", r.as_str(), mid_ins.as_str(), 2, (1, 1), 173.0, 3, None),
            ("lead_homopolymer_edge", r.as_str(), lead_hp.as_str(), 2, (1, 1), 196.0, 0, Some(".")),
            ("trail_homopolymer_edge", r.as_str(), trail_hp.as_str(), 2, (1, 1), 196.0, 0, Some(".")),
            ("equal_to_trimmed_ref", r.as_str(), r.as_str(), 2, (0, 2), 174.0, 2, None),
        ] {
            let a = align_asv(ref_s.as_bytes(), hap_s.as_bytes(), d).unwrap();
            assert_eq!((a.clip, a.score, a.indels()), (exp_clip, exp_score, exp_indels), "{label}");
            let pc = pseudocigar(&a.aligned_ref, &a.aligned_hap).unwrap();
            if let Some(epc) = exp_pc {
                assert_eq!(pc, epc, "{label}");
            } else if label == "snp_ref_relative" {
                assert_eq!(pc, format!("50{}", snp_base as char));
            } else if label == "mid_insertion" {
                let (pos, bases) = pc.split_once("I=").unwrap_or_else(|| panic!("not an insertion: {pc}"));
                assert!(pos.parse::<usize>().is_ok() && bases == "AAA", "{pc}");
            }
        }

        // Tie-break: balanced clip beats unbalanced on equal score; smaller l breaks remaining ties.
        let hp = "A".repeat(40);
        let a_hp = align_asv(hp.as_bytes(), "A".repeat(42).as_bytes(), 2).unwrap();
        assert_eq!((a_hp.clip, a_hp.score), ((1, 1), 80.0));
        let rep = "AC".repeat(30);
        let a_rep = align_asv(rep.as_bytes(), format!("AC{rep}").as_bytes(), 2).unwrap();
        assert_eq!((a_rep.clip, a_rep.score), ((0, 2), 120.0));

        // hap.len() <= d falls back to plain global alignment without clipping.
        assert_eq!(align_asv(b"ACGT", b"AC", 2).unwrap().clip, (0, 0));
    }

    #[test]
    fn overhangs_map() {
        let full = "ACGTACGTAC";
        let refs: HashMap<&str, &str> =
            [("full", full), ("trim2", &full[1..9]), ("trim5", &full[..5]), ("long", "ACGTACGTACGTAC")]
                .into_iter()
                .collect();
        let with_coords = "target_name\tinsert_start\tinsert_end\tpool\n\
                           full\t100\t110\t1A\ntrim2\t200\t210\t1A\ntrim5\t300\t310\t1A\n\
                           long\t400\t410\t1A\nnoref\t500\t510\t1A\n";
        let d = overhangs(with_coords, "amp.tsv", &refs).unwrap();
        let expected: HashMap<String, usize> =
            [("full", 0), ("trim2", 2), ("trim5", 0), ("long", 0)].into_iter().map(|(k, v)| (k.to_string(), v)).collect();
        assert_eq!(d, expected);
        let without = "target_name\tpool\nfull\t1A\ntrim2\t1A\n";
        assert!(overhangs(without, "amp.tsv", &refs).unwrap().is_empty());
    }
}
