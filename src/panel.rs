//! Panel model: targets, deduplicated primers, primer-pair rows and expected insert lengths, loaded
//! once from `amplicon_info` plus an optional reference FASTA (§C1, §C5).

use crate::iupac::{is_primer_code, normalize_primer};
use anyhow::{bail, Context, Result};
use std::collections::HashMap;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, PartialEq)]
pub struct Target {
    pub name: String,
    pub chrom: Option<String>,
    /// 0-based, half-open insert coordinates (primer-exclusive), when amplicon_info has them.
    pub insert: Option<(u64, u64)>,
    /// Length of the reference FASTA record whose first header word equals `name`.
    pub fasta_len: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PrimerPairRow {
    /// Index into `Panel::targets`.
    pub target: u32,
    /// Index into `Panel::fwd_primers`.
    pub fwd: u32,
    /// Index into `Panel::rev_primers`.
    pub rev: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Panel {
    /// Unique by name, first-appearance order.
    pub targets: Vec<Target>,
    /// Unique normalized sequences, first-appearance order.
    pub fwd_primers: Vec<Vec<u8>>,
    pub rev_primers: Vec<Vec<u8>>,
    /// Unique (target, fwd, rev), file order.
    pub rows: Vec<PrimerPairRow>,
}

/// Header columns of an amplicon_info table (whitespace-split, as the R/awk scripts do).
struct Header<'a> {
    label: &'a str,
    cols: Vec<&'a str>,
}

impl<'a> Header<'a> {
    fn parse(text: &'a str, label: &'a str) -> (Self, impl Iterator<Item = (usize, &'a str)>) {
        let mut lines = text.lines().enumerate().map(|(i, l)| (i + 1, l));
        let cols = lines.next().map(|(_, l)| l.split_whitespace().collect()).unwrap_or_default();
        (Header { label, cols }, lines.filter(|(_, l)| !l.trim().is_empty()))
    }

    fn find(&self, name: &str) -> Option<usize> {
        self.cols.iter().position(|h| *h == name)
    }

    fn require(&self, name: &str) -> Result<usize> {
        self.find(name).with_context(|| format!("{} has no '{name}' column", self.label))
    }

    /// Both insert columns or neither.
    fn insert_cols(&self) -> Result<Option<(usize, usize)>> {
        match (self.find("insert_start"), self.find("insert_end")) {
            (Some(s), Some(e)) => Ok(Some((s, e))),
            (None, None) => Ok(None),
            (Some(_), None) => bail!("{} has insert_start but no insert_end", self.label),
            (None, Some(_)) => bail!("{} has insert_end but no insert_start", self.label),
        }
    }
}

fn parse_coord(v: &str, col: &str, label: &str, line: usize) -> Result<u64> {
    v.parse::<u64>().ok().with_context(|| format!("{label}:{line}: {col} '{v}' is not a non-negative integer"))
}

fn parse_insert(f: &[&str], (s, e): (usize, usize), target: &str, label: &str, line: usize) -> Result<(u64, u64)> {
    let start = parse_coord(f[s], "insert_start", label, line)?;
    let end = parse_coord(f[e], "insert_end", label, line)?;
    if end <= start {
        bail!("{label}:{line}: {target} has insert_end {end} <= insert_start {start}");
    }
    Ok((start, end))
}

fn parse_primer(raw: &str, target: &str, label: &str, line: usize) -> Result<Vec<u8>> {
    let p = normalize_primer(raw);
    if p.is_empty() {
        bail!("{label}:{line}: empty primer for {target}");
    }
    if let Some(&c) = p.iter().find(|&&c| !is_primer_code(c)) {
        bail!(
            "{label}:{line}: primer {} for {target} has '{}', which is not a valid IUPAC code \
             (use ACGTRYSWKMBDHVN; U and I are accepted)",
            String::from_utf8_lossy(&p),
            c as char
        );
    }
    if p.iter().all(|&c| c == b'N') {
        bail!("{label}:{line}: primer for {target} is all N");
    }
    Ok(p)
}

/// Index of `seq` in `pool`, appending it if new.
fn intern(pool: &mut Vec<Vec<u8>>, seq: Vec<u8>) -> u32 {
    let i = pool.iter().position(|p| *p == seq).unwrap_or_else(|| {
        pool.push(seq);
        pool.len() - 1
    });
    i as u32
}

impl Panel {
    pub fn from_tsv_str(text: &str, label: &str) -> Result<Self> {
        let (header, lines) = Header::parse(text, label);
        let (name_i, fwd_i, rev_i) =
            (header.require("target_name")?, header.require("fwd_primer")?, header.require("rev_primer")?);
        let chrom_i = header.find("chrom");
        let insert_i = header.insert_cols()?;
        let n = header.cols.len();

        let mut panel =
            Panel { targets: Vec::new(), fwd_primers: Vec::new(), rev_primers: Vec::new(), rows: Vec::new() };
        let mut by_name: HashMap<String, u32> = HashMap::new();
        let mut by_pair: HashMap<(u32, u32), u32> = HashMap::new();

        for (line, l) in lines {
            let f: Vec<&str> = l.split_whitespace().collect();
            if f.len() < n {
                bail!("{label}:{line}: expected {n} columns, found {}", f.len());
            }
            let name = f[name_i];
            let insert = insert_i.map(|cols| parse_insert(&f, cols, name, label, line)).transpose()?;
            let chrom = chrom_i.map(|i| f[i].to_string());
            let fwd = parse_primer(f[fwd_i], name, label, line)?;
            let rev = parse_primer(f[rev_i], name, label, line)?;

            let target = match by_name.get(name) {
                Some(&t) => {
                    let existing = &panel.targets[t as usize];
                    if existing.insert != insert || existing.chrom != chrom {
                        bail!("{label}:{line}: {name}: rows disagree on insert coordinates");
                    }
                    t
                }
                None => {
                    let t = panel.targets.len() as u32;
                    panel.targets.push(Target { name: name.to_string(), chrom, insert, fasta_len: None });
                    by_name.insert(name.to_string(), t);
                    t
                }
            };
            let fwd = intern(&mut panel.fwd_primers, fwd);
            let rev = intern(&mut panel.rev_primers, rev);
            match by_pair.get(&(fwd, rev)) {
                Some(&t) if t != target => bail!(
                    "{label}:{line}: primer pair {}/{} is listed for both {} and {name}; reads cannot be assigned",
                    String::from_utf8_lossy(&panel.fwd_primers[fwd as usize]),
                    String::from_utf8_lossy(&panel.rev_primers[rev as usize]),
                    panel.targets[t as usize].name,
                ),
                Some(_) => {} // exact duplicate row
                None => {
                    by_pair.insert((fwd, rev), target);
                    panel.rows.push(PrimerPairRow { target, fwd, rev });
                }
            }
        }
        if panel.rows.is_empty() {
            bail!("{label} has no targets");
        }
        Ok(panel)
    }

    pub fn from_path(path: &Path) -> Result<Self> {
        let text = fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
        Self::from_tsv_str(&text, &path.display().to_string())
    }

    /// Fills `fasta_len` from a FASTA (first header word). Records for unknown names are ignored.
    pub fn with_reference_str(mut self, fasta: &str) -> Result<Self> {
        let mut lens: HashMap<&str, usize> = HashMap::new();
        let records = crate::annotate::read_fasta_str(fasta);
        for (header, seq) in &records {
            let Some(name) = header.split_whitespace().next() else { continue };
            // First record wins for duplicate names. The old loaders collected into a HashMap, so
            // the last one won; this only differs for malformed references.
            lens.entry(name).or_insert(seq.len());
        }
        for t in &mut self.targets {
            t.fasta_len = lens.get(t.name.as_str()).copied();
        }
        Ok(self)
    }

    pub fn with_reference_path(self, path: &Path) -> Result<Self> {
        let text = fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
        self.with_reference_str(&text)
    }

    pub fn target_index(&self, name: &str) -> Option<usize> {
        self.targets.iter().position(|t| t.name == name)
    }

    /// Length of the insert from amplicon_info coordinates.
    fn insert_len(&self, t: usize) -> Option<usize> {
        self.targets[t].insert.map(|(s, e)| (e - s) as usize)
    }

    /// §C5: insert_end - insert_start, else fasta_len, else None.
    pub fn expected_insert_len(&self, t: usize) -> Option<usize> {
        self.insert_len(t).or(self.targets[t].fasta_len)
    }

    /// insert_len - fasta_len when both are known and the difference is in 1..=4; else 0.
    pub fn reference_overhang(&self, t: usize) -> usize {
        match (self.insert_len(t), self.targets[t].fasta_len) {
            (Some(i), Some(f)) if i > f && i - f <= 4 => i - f,
            _ => 0,
        }
    }

    /// name -> expected_insert_len for targets where it is Some (drop-in for call::load_ref_lens).
    pub fn ref_lens(&self) -> HashMap<String, usize> {
        (0..self.targets.len())
            .filter_map(|t| self.expected_insert_len(t).map(|len| (self.targets[t].name.clone(), len)))
            .collect()
    }

    /// Human-readable warnings: targets whose insert_len - fasta_len is outside {0, 1, 2}
    /// (including negative), naming the target and both lengths. Empty when nothing is wrong.
    pub fn consistency_warnings(&self) -> Vec<String> {
        (0..self.targets.len())
            .filter_map(|t| {
                let (i, f) = (self.insert_len(t)?, self.targets[t].fasta_len?);
                let diff = i as i64 - f as i64;
                (!(0..=2).contains(&diff)).then(|| {
                    format!(
                        "{}: insert length {i} from amplicon_info differs from reference length {f} by {diff} \
                         (expected 0, 1 or 2)",
                        self.targets[t].name
                    )
                })
            })
            .collect()
    }
}

/// Lenient reader for annotate, whose amplicon_info may lack primer columns: target_name ->
/// (insert_start, insert_end) for rows that have both. Missing columns → empty map.
pub fn read_insert_coords(text: &str, label: &str) -> Result<HashMap<String, (u64, u64)>> {
    let (header, lines) = Header::parse(text, label);
    let mut out = HashMap::new();
    let (Some(name_i), Some((s, e))) = (header.find("target_name"), header.insert_cols()?) else {
        return Ok(out);
    };
    for (line, l) in lines {
        let f: Vec<&str> = l.split_whitespace().collect();
        if f.len() <= name_i.max(s).max(e) {
            continue;
        }
        let coords = parse_insert(&f, (s, e), f[name_i], label, line)?;
        out.entry(f[name_i].to_string()).or_insert(coords);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const HDR: &str = "chrom\tinsert_start\tinsert_end\ttarget_name\tfwd_primer\trev_primer\n";

    fn err(text: &str) -> String {
        format!("{:#}", Panel::from_tsv_str(text, "amp.tsv").unwrap_err())
    }

    #[test]
    fn shared_forward_primer_dedupes() {
        let p = Panel::from_tsv_str(
            &format!("{HDR}c1\t0\t100\tAMP1\tACGTAC\tGGGTTT\nc1\t200\t300\tAMP2\tacgtac\tCCCAAA\n"),
            "amp.tsv",
        )
        .unwrap();
        assert_eq!(p.targets.len(), 2);
        assert_eq!(p.fwd_primers, vec![b"ACGTAC".to_vec()]);
        assert_eq!(p.rev_primers.len(), 2);
        assert_eq!(
            p.rows,
            vec![PrimerPairRow { target: 0, fwd: 0, rev: 0 }, PrimerPairRow { target: 1, fwd: 0, rev: 1 }]
        );
    }

    #[test]
    fn primer_variants_pool_into_one_target() {
        let p = Panel::from_tsv_str(
            &format!("{HDR}c1\t0\t100\tAMP1\tACGTAC\tGGGTTT\nc1\t0\t100\tAMP1\tACGTAA\tGGGTTT\nc1\t0\t100\tAMP1\tACGTAA\tGGGTTT\n"),
            "amp.tsv",
        )
        .unwrap();
        assert_eq!(p.targets.len(), 1);
        assert_eq!((p.fwd_primers.len(), p.rev_primers.len(), p.rows.len()), (2, 1, 2));
    }

    #[test]
    fn same_pair_for_two_targets_is_rejected() {
        let e = err(&format!("{HDR}c1\t0\t100\tAMP1\tACGTAC\tGGGTTT\nc1\t200\t300\tAMP2\tACGTAC\tGGGTTT\n"));
        assert!(e.contains("primer pair ACGTAC/GGGTTT is listed for both AMP1 and AMP2"), "{e}");
        assert!(e.contains("amp.tsv:3"), "{e}");
    }

    #[test]
    fn variant_rows_must_agree_on_coordinates() {
        let e = err(&format!("{HDR}c1\t0\t100\tAMP1\tACGTAC\tGGGTTT\nc1\t0\t101\tAMP1\tACGTAA\tGGGTTT\n"));
        assert!(e.contains("AMP1: rows disagree on insert coordinates"), "{e}");
    }

    #[test]
    fn empty_insert_is_rejected() {
        let e = err(&format!("{HDR}c1\t100\t100\tAMP1\tACGTAC\tGGGTTT\n"));
        assert!(
            e.contains("amp.tsv:2") && e.contains("AMP1") && e.contains("insert_end 100 <= insert_start 100"),
            "{e}"
        );
    }

    #[test]
    fn non_numeric_coordinate_is_rejected() {
        let e = err(&format!("{HDR}c1\t-5\t100\tAMP1\tACGTAC\tGGGTTT\n"));
        assert!(e.contains("amp.tsv:2: insert_start '-5' is not a non-negative integer"), "{e}");
        let e = err(&format!("{HDR}c1\t5\tx\tAMP1\tACGTAC\tGGGTTT\n"));
        assert!(e.contains("insert_end 'x' is not a non-negative integer"), "{e}");
    }

    #[test]
    fn half_present_coordinates_are_rejected() {
        let e = err("insert_start\ttarget_name\tfwd_primer\trev_primer\n0\tA\tACGT\tACGT\n");
        assert!(e.contains("amp.tsv has insert_start but no insert_end"), "{e}");
        let e = err("insert_end\ttarget_name\tfwd_primer\trev_primer\n0\tA\tACGT\tACGT\n");
        assert!(e.contains("amp.tsv has insert_end but no insert_start"), "{e}");
    }

    #[test]
    fn missing_required_column_is_rejected() {
        let e = err("target_name\tfwd_primer\nA\tACGT\n");
        assert!(e.contains("amp.tsv has no 'rev_primer' column"), "{e}");
    }

    #[test]
    fn short_row_is_rejected() {
        let e = err("target_name\tfwd_primer\trev_primer\nA\tACGT\n");
        assert!(e.contains("amp.tsv:2: expected 3 columns, found 2"), "{e}");
    }

    #[test]
    fn invalid_primers_are_rejected() {
        let e = err("target_name\tfwd_primer\trev_primer\nAMP1\tACXT\tACGT\n");
        assert!(e.contains("amp.tsv:2: primer ACXT for AMP1 has 'X', which is not a valid IUPAC code"), "{e}");
        let e = err("target_name\tfwd_primer\trev_primer\nAMP1\tACGT\tnNi\n");
        assert!(e.contains("primer for AMP1 is all N"), "{e}");
        // U and I normalize to valid codes.
        let p = Panel::from_tsv_str("target_name\tfwd_primer\trev_primer\nAMP1\tACGU\tAIGT\n", "x").unwrap();
        assert_eq!((p.fwd_primers[0].as_slice(), p.rev_primers[0].as_slice()), (&b"ACGT"[..], &b"ANGT"[..]));
    }

    #[test]
    fn no_rows_is_rejected() {
        assert!(err("target_name\tfwd_primer\trev_primer\n\n  \n").contains("amp.tsv has no targets"));
    }

    #[test]
    fn unknown_columns_and_blank_lines_are_ignored() {
        let p = Panel::from_tsv_str("pool target_name fwd_primer rev_primer\n\n1A AMP1 ACGT GGCC\n", "x").unwrap();
        assert_eq!(p.targets[0], Target { name: "AMP1".into(), chrom: None, insert: None, fasta_len: None });
    }

    #[test]
    fn reference_lengths_and_overhang() {
        let p = Panel::from_tsv_str(
            &format!("{HDR}c1\t0\t10\tAMP1\tACGT\tGGCC\nc1\t20\t30\tAMP2\tACGA\tGGCA\nc1\t40\t50\tAMP3\tACGG\tGGCG\n"),
            "x",
        )
        .unwrap()
        .with_reference_str(">AMP1 desc\nACGTACGT\n>OTHER\nAAAA\n>AMP2\nACGTACGTACGTAC\n>AMP1\nAC\n")
        .unwrap();
        assert_eq!(p.targets[0].fasta_len, Some(8)); // first record wins
        assert_eq!(p.targets[2].fasta_len, None); // missing from FASTA
        assert_eq!(p.target_index("OTHER"), None); // unknown FASTA record ignored
        assert_eq!(p.expected_insert_len(0), Some(10));
        assert_eq!(p.reference_overhang(0), 2);
        assert_eq!(p.reference_overhang(1), 0); // fasta longer than insert
        assert_eq!(p.reference_overhang(2), 0);
        let w = p.consistency_warnings();
        assert_eq!(w.len(), 1, "{w:?}");
        assert!(w[0].contains("AMP2") && w[0].contains("10") && w[0].contains("14"), "{w:?}");
        assert_eq!(p.ref_lens(), HashMap::from([("AMP1".into(), 10), ("AMP2".into(), 10), ("AMP3".into(), 10)]));
    }

    #[test]
    fn fallbacks() {
        let tsv = "target_name\tfwd_primer\trev_primer\nAMP1\tACGT\tGGCC\n";
        let p = Panel::from_tsv_str(tsv, "x").unwrap();
        assert_eq!(p.expected_insert_len(0), None);
        assert!(p.ref_lens().is_empty());
        let p = p.with_reference_str(">AMP1\nACGTACGTAC\n").unwrap();
        assert_eq!(p.expected_insert_len(0), Some(10));
        assert_eq!(p.reference_overhang(0), 0);
        assert!(p.consistency_warnings().is_empty());
    }

    #[test]
    fn read_insert_coords_without_primers() {
        let m = read_insert_coords("pool\ttarget_name\tinsert_start\tinsert_end\n1A\tAMP1\t5\t15\n1B\tAMP2\n", "x")
            .unwrap();
        assert_eq!(m, HashMap::from([("AMP1".to_string(), (5, 15))]));
        assert!(read_insert_coords("pool\ttarget_name\n1A\tAMP1\n", "x").unwrap().is_empty());
        assert!(read_insert_coords("target_name\tinsert_start\tinsert_end\nA\t5\t5\n", "x").is_err());
    }

    #[test]
    fn bundled_panels_have_two_base_overhang() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("panel");
        let mut dirs: Vec<PathBuf> =
            fs::read_dir(&root).unwrap().map(|e| e.unwrap().path()).filter(|p| p.is_dir()).collect();
        dirs.sort();
        assert_eq!(dirs.len(), 15, "{dirs:?}");
        for dir in dirs {
            let name = dir.file_name().unwrap().to_str().unwrap().to_string();
            let p = Panel::from_path(&dir.join(format!("{name}_amplicon_info.tsv")))
                .unwrap()
                .with_reference_path(&dir.join(format!("{name}_reference.fasta")))
                .unwrap();
            // No bundled panel shares primers between targets (documents the current state).
            assert_eq!(p.fwd_primers.len(), p.rows.len(), "{name}: shared fwd primer");
            assert_eq!(p.rev_primers.len(), p.rows.len(), "{name}: shared rev primer");
            for (t, target) in p.targets.iter().enumerate() {
                let (s, e) = target.insert.unwrap_or_else(|| panic!("{name}/{}: no coordinates", target.name));
                if name == "4cast" {
                    assert_eq!(target.fasta_len, None, "{name}/{}", target.name);
                    assert_eq!(p.expected_insert_len(t), Some((e - s) as usize));
                } else {
                    let f = target.fasta_len.unwrap_or_else(|| panic!("{name}/{}: not in FASTA", target.name));
                    assert_eq!(p.expected_insert_len(t), Some(f + 2), "{name}/{}", target.name);
                    assert_eq!(p.reference_overhang(t), 2, "{name}/{}", target.name);
                }
            }
            assert!(p.consistency_warnings().is_empty(), "{name}: {:?}", p.consistency_warnings());
        }
    }
}
