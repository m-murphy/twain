//! Versioned clinical curation catalog for antimalarial drug-resistance markers,
//! allele-specific clinical tiers, physically phased microhaplotype windows,
//! multi-locus clinical profiles & OR-rollups, and expected control-strain genotypes.
//!
//! Embedded from `panel/resistance_catalog.json` (and synchronized into the web app via
//! `web/scripts/sync-panels.mjs`) so Rust/WASM, CLI, and Web share one validated source of truth.

use crate::annotate::aa::{parse_markers_tsv, MarkerLocation};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;

pub const BUNDLED_CATALOG_JSON: &str = include_str!("../../panel/resistance_catalog.json");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MarkerCategory {
    DrugResistance,
    VaccineAntigen,
    Background,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DrugGroup {
    Artemisinin,
    CqAq,
    Lumefantrine,
    Piperaquine,
    Sp,
    Atovaquone,
    VaccineCsp,
    Background,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClinicalTier {
    WhoValidated,
    WhoCandidate,
    Associated,
    Benign,
    Exploratory,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SelectiveDirection {
    Resistance,
    ReducedSusceptibility,
    IncreasedSusceptibility,
    Neutral,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProfileKind {
    And,
    Any,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GeneCatalogEntry {
    pub gene: String,
    pub gene_id: String,
    pub plasmodb_id: String,
    pub product: String,
    pub default_category: MarkerCategory,
    pub default_drug_group: DrugGroup,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MarkerCatalogEntry {
    pub gene: String,
    pub gene_id: String,
    pub plasmodb_id: String,
    pub aa_position: i64,
    pub category: MarkerCategory,
    pub drug_group: DrugGroup,
    pub sensitive_aa: char,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sensitive_codon: Option<String>,
    pub key_marker: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AlleleCatalogEntry {
    pub gene: String,
    pub aa_position: i64,
    pub aa: String,
    pub tier: ClinicalTier,
    pub direction: SelectiveDirection,
    pub drugs: Vec<String>,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PhasedWindowDef {
    pub window_id: String,
    pub label: String,
    pub gene: String,
    pub positions: Vec<i64>,
    pub sensitive_haplotype: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_for: Option<String>,
    #[serde(default)]
    pub named_haplotypes: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProfileComponent {
    pub gene: String,
    pub aa_position: i64,
    pub aa: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MultiLocusProfileDef {
    pub profile_id: String,
    pub label: String,
    pub drug_group: DrugGroup,
    pub kind: ProfileKind,
    pub components: Vec<ProfileComponent>,
    #[serde(default)]
    pub preferred_windows: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ControlStrainDef {
    pub strain: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    pub origin: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    /// Keyed by `"<gene>:<aa_position>"` (e.g. `"crt:76": "K"`, `"dhps:437": "G"`).
    pub expected_markers: BTreeMap<String, String>,
    /// Keyed by `window_id` (e.g. `"crt_72_76": "CVMNK"`).
    #[serde(default)]
    pub expected_windows: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResistanceCatalog {
    pub catalog_version: u32,
    pub markers_schema_version: u32,
    pub genes: Vec<GeneCatalogEntry>,
    pub markers: Vec<MarkerCatalogEntry>,
    pub alleles: Vec<AlleleCatalogEntry>,
    pub windows: Vec<PhasedWindowDef>,
    pub profiles: Vec<MultiLocusProfileDef>,
    pub controls: Vec<ControlStrainDef>,
}

impl ResistanceCatalog {
    pub fn from_json(json: &str) -> Result<Self> {
        serde_json::from_str(json).context("parsing resistance catalog JSON")
    }

    pub fn marker(&self, gene: &str, aa_position: i64) -> Option<&MarkerCatalogEntry> {
        self.markers
            .iter()
            .find(|m| m.gene.eq_ignore_ascii_case(gene) && m.aa_position == aa_position)
    }

    pub fn allele(&self, gene: &str, aa_position: i64, aa: &str) -> Option<&AlleleCatalogEntry> {
        self.alleles.iter().find(|a| {
            a.gene.eq_ignore_ascii_case(gene)
                && a.aa_position == aa_position
                && a.aa.eq_ignore_ascii_case(aa)
        })
    }

    pub fn sensitive_aa(&self, gene: &str, aa_position: i64) -> Option<char> {
        self.marker(gene, aa_position).map(|m| m.sensitive_aa)
    }

    pub fn sensitive_codon(&self, gene: &str, aa_position: i64) -> Option<&str> {
        self.marker(gene, aa_position)
            .and_then(|m| m.sensitive_codon.as_deref())
    }

    pub fn window(&self, window_id: &str) -> Option<&PhasedWindowDef> {
        self.windows.iter().find(|w| w.window_id == window_id)
    }

    pub fn profile(&self, profile_id: &str) -> Option<&MultiLocusProfileDef> {
        self.profiles.iter().find(|p| p.profile_id == profile_id)
    }

    pub fn control_strain(&self, name: &str) -> Option<&ControlStrainDef> {
        let trimmed = name.trim();
        self.controls.iter().find(|c| {
            c.strain.eq_ignore_ascii_case(trimmed)
                || c.aliases.iter().any(|a| a.eq_ignore_ascii_case(trimmed))
        })
    }

    /// Validates internal consistency of the catalog and (when provided) 1:1 coverage against
    /// a `principal_resistance_marker_info_table.tsv`.
    pub fn validate(&self, markers_tsv: Option<&str>) -> Result<()> {
        if self.catalog_version < 2 {
            bail!("catalog_version must be >= 2, got {}", self.catalog_version);
        }
        if self.markers_schema_version < 2 {
            bail!("markers_schema_version must be >= 2, got {}", self.markers_schema_version);
        }

        let mut gene_map: HashMap<&str, &GeneCatalogEntry> = HashMap::new();
        for g in &self.genes {
            if gene_map.insert(g.gene.as_str(), g).is_some() {
                bail!("duplicate gene entry '{}'", g.gene);
            }
            if g.gene_id != "mal_mito" {
                let expected = format!("PF3D7_{}.1", g.gene_id);
                if g.plasmodb_id != expected {
                    bail!(
                        "gene '{}' has plasmodb_id '{}', expected '{}'",
                        g.gene,
                        g.plasmodb_id,
                        expected
                    );
                }
            } else if g.plasmodb_id.is_empty() {
                bail!("mitochondrial gene '{}' missing plasmodb_id", g.gene);
            }
        }

        let mut marker_map: HashMap<(&str, i64), &MarkerCatalogEntry> = HashMap::new();
        for m in &self.markers {
            let Some(g) = gene_map.get(m.gene.as_str()) else {
                bail!("marker {}:{} references unknown gene '{}'", m.gene, m.aa_position, m.gene);
            };
            if m.gene_id != g.gene_id || m.plasmodb_id != g.plasmodb_id {
                bail!(
                    "marker {}:{} gene_id/plasmodb_id ({}/{}) disagrees with gene table ({}/{})",
                    m.gene,
                    m.aa_position,
                    m.gene_id,
                    m.plasmodb_id,
                    g.gene_id,
                    g.plasmodb_id
                );
            }
            if marker_map.insert((m.gene.as_str(), m.aa_position), m).is_some() {
                bail!("duplicate marker entry {}:{}", m.gene, m.aa_position);
            }
            if !m.sensitive_aa.is_ascii_uppercase() {
                bail!("marker {}:{} invalid sensitive_aa '{}'", m.gene, m.aa_position, m.sensitive_aa);
            }
            if let Some(sc) = &m.sensitive_codon {
                let translated = crate::annotate::aa::translate_codon(sc.as_bytes());
                if translated != Some(m.sensitive_aa) {
                    bail!(
                        "marker {}:{} sensitive_codon '{}' translates to {:?}, expected '{}'",
                        m.gene,
                        m.aa_position,
                        sc,
                        translated,
                        m.sensitive_aa
                    );
                }
            }
        }

        if let Some(tsv) = markers_tsv {
            let parsed = parse_markers_tsv(tsv)?;
            let mut tsv_keys: HashSet<(&str, i64)> = HashSet::new();
            for pm in &parsed {
                let key = (pm.gene.as_str(), pm.aa_position);
                if !tsv_keys.insert(key) {
                    bail!("duplicate marker {}:{} in markers TSV", pm.gene, pm.aa_position);
                }
                let Some(cm) = marker_map.get(&key) else {
                    bail!("markers TSV contains {}:{}, missing from clinical catalog", pm.gene, pm.aa_position);
                };
                if cm.gene_id != pm.gene_id {
                    bail!(
                        "marker {}:{} gene_id mismatch: catalog='{}' vs tsv='{}'",
                        pm.gene,
                        pm.aa_position,
                        cm.gene_id,
                        pm.gene_id
                    );
                }
            }
            for &(gene, pos) in marker_map.keys() {
                if !tsv_keys.contains(&(gene, pos)) {
                    bail!("clinical catalog contains {}:{}, missing from markers TSV", gene, pos);
                }
            }
        }

        let mut seen_alleles: HashSet<(&str, i64, &str)> = HashSet::new();
        for a in &self.alleles {
            if !marker_map.contains_key(&(a.gene.as_str(), a.aa_position)) {
                bail!("allele {}:{}:{} references unknown marker", a.gene, a.aa_position, a.aa);
            }
            if !seen_alleles.insert((a.gene.as_str(), a.aa_position, a.aa.as_str())) {
                bail!("duplicate allele entry {}:{}:{}", a.gene, a.aa_position, a.aa);
            }
            if a.drugs.is_empty() {
                bail!("allele {}:{}:{} must list at least one drug", a.gene, a.aa_position, a.aa);
            }
        }

        let mut window_ids: HashSet<&str> = HashSet::new();
        for w in &self.windows {
            if !window_ids.insert(w.window_id.as_str()) {
                bail!("duplicate window_id '{}'", w.window_id);
            }
            if w.positions.len() < 2 {
                bail!("window '{}' must have >= 2 positions", w.window_id);
            }
            if w.sensitive_haplotype.len() != w.positions.len() {
                bail!(
                    "window '{}' sensitive_haplotype '{}' length != positions len {}",
                    w.window_id,
                    w.sensitive_haplotype,
                    w.positions.len()
                );
            }
            let mut expected_sens = String::with_capacity(w.positions.len());
            for &pos in &w.positions {
                let Some(m) = marker_map.get(&(w.gene.as_str(), pos)) else {
                    bail!("window '{}' references unknown marker {}:{}", w.window_id, w.gene, pos);
                };
                expected_sens.push(m.sensitive_aa);
            }
            if expected_sens != w.sensitive_haplotype {
                bail!(
                    "window '{}' sensitive_haplotype '{}' disagrees with catalog markers '{}'",
                    w.window_id,
                    w.sensitive_haplotype,
                    expected_sens
                );
            }
        }
        for w in &self.windows {
            if let Some(parent) = &w.fallback_for {
                if !window_ids.contains(parent.as_str()) {
                    bail!("window '{}' fallback_for '{}' does not exist", w.window_id, parent);
                }
            }
        }

        let mut profile_ids: HashSet<&str> = HashSet::new();
        for p in &self.profiles {
            if !profile_ids.insert(p.profile_id.as_str()) {
                bail!("duplicate profile_id '{}'", p.profile_id);
            }
            if p.components.is_empty() {
                bail!("profile '{}' must have >= 1 component", p.profile_id);
            }
            for c in &p.components {
                if !marker_map.contains_key(&(c.gene.as_str(), c.aa_position)) {
                    bail!(
                        "profile '{}' references unknown marker {}:{}",
                        p.profile_id,
                        c.gene,
                        c.aa_position
                    );
                }
            }
            for wid in &p.preferred_windows {
                if !window_ids.contains(wid.as_str()) {
                    bail!("profile '{}' references unknown preferred_window '{}'", p.profile_id, wid);
                }
            }
        }

        let mut strain_names: HashSet<String> = HashSet::new();
        for c in &self.controls {
            if !strain_names.insert(c.strain.to_ascii_lowercase()) {
                bail!("duplicate control strain '{}'", c.strain);
            }
            if c.expected_markers.is_empty() {
                bail!("control strain '{}' has no expected_markers", c.strain);
            }
            for (mk, aa) in &c.expected_markers {
                let Some((gene, pos_str)) = mk.split_once(':') else {
                    bail!("control '{}' invalid marker key '{}'", c.strain, mk);
                };
                let pos: i64 = pos_str
                    .parse()
                    .with_context(|| format!("control '{}' invalid marker pos '{}'", c.strain, mk))?;
                if !marker_map.contains_key(&(gene, pos)) {
                    bail!("control '{}' references unknown marker '{}'", c.strain, mk);
                }
                if aa.is_empty() {
                    bail!("control '{}' marker '{}' has empty expected allele", c.strain, mk);
                }
            }
            for (wid, exp_hap) in &c.expected_windows {
                let Some(win) = self.window(wid) else {
                    bail!("control '{}' references unknown window '{}'", c.strain, wid);
                };
                if exp_hap.len() != win.positions.len() {
                    bail!(
                        "control '{}' window '{}' expected '{}' length != {}",
                        c.strain,
                        wid,
                        exp_hap,
                        win.positions.len()
                    );
                }
                // Cross-check window alleles against expected_markers when present.
                for (idx, &pos) in win.positions.iter().enumerate() {
                    let mk = format!("{}:{pos}", win.gene);
                    if let Some(exp_aa) = c.expected_markers.get(&mk) {
                        let win_aa = &exp_hap[idx..idx + 1];
                        if exp_aa != win_aa {
                            bail!(
                                "control '{}' window '{}' disagrees with expected_markers['{}'] ('{}' vs '{}')",
                                c.strain,
                                wid,
                                mk,
                                win_aa,
                                exp_aa
                            );
                        }
                    }
                }
            }
        }

        Ok(())
    }
}

static BUNDLED_CATALOG: OnceLock<ResistanceCatalog> = OnceLock::new();

pub fn bundled_catalog() -> &'static ResistanceCatalog {
    BUNDLED_CATALOG.get_or_init(|| {
        ResistanceCatalog::from_json(BUNDLED_CATALOG_JSON)
            .expect("bundled panel/resistance_catalog.json must be valid")
    })
}

/// Helper checking whether every curated window in `catalog` is physically covered on at least
/// one single amplicon across the supplied `(amplicon_info_tsv, reference_fasta)` pools.
pub fn verify_windows_covered_by_pools(
    catalog: &ResistanceCatalog,
    markers_tsv: &str,
    pools: &[(&str, &str)],
) -> Result<()> {
    let parsed_markers = parse_markers_tsv(markers_tsv)?;
    let mut coords: HashMap<(&str, i64), (&str, i64, i64)> = HashMap::new();
    for m in &parsed_markers {
        if let MarkerLocation::Genomic { chrom, start, stop } = &m.location {
            coords.insert((m.gene.as_str(), m.aa_position), (chrom.as_str(), *start, *stop));
        }
    }

    let mut all_spans: Vec<(String, i64, i64)> = Vec::new();
    for &(amp_tsv, ref_fa) in pools {
        let refs = crate::annotate::read_fasta_str(ref_fa);
        let ref_map: HashMap<&str, usize> = refs.iter().map(|(k, v)| (k.as_str(), v.len())).collect();
        let (h, rows) = crate::annotate::v1::read_tsv_str(amp_tsv);
        let (Some(ct), Some(cc), Some(cs), Some(ce)) = (
            h.iter().position(|x| x == "target_name"),
            h.iter().position(|x| x == "chrom"),
            h.iter().position(|x| x == "insert_start"),
            h.iter().position(|x| x == "insert_end"),
        ) else {
            continue;
        };
        for row in &rows {
            let Some(t) = row.get(ct) else { continue };
            let Some(&rlen) = ref_map.get(t.as_str()) else { continue };
            let (Ok(ist), Ok(ien)) = (row[cs].trim().parse::<i64>(), row[ce].trim().parse::<i64>()) else {
                continue;
            };
            if ien <= ist {
                continue;
            }
            let ilen = (ien - ist) as usize;
            if ilen < rlen || ilen - rlen > 4 || (ilen - rlen) % 2 != 0 {
                continue;
            }
            let trim = ((ilen - rlen) / 2) as i64;
            all_spans.push((row[cc].trim().to_string(), ist + trim, ist + trim + rlen as i64));
        }
    }

    for w in &catalog.windows {
        let covered = all_spans.iter().any(|(chrom, rs, re)| {
            w.positions.iter().all(|&pos| {
                coords
                    .get(&(w.gene.as_str(), pos))
                    .is_some_and(|&(mc, ms, me)| mc == chrom && ms >= *rs && me <= *re)
            })
        });
        if !covered {
            bail!(
                "curated window '{}' ({} {:?}) is not covered by any single amplicon in bundled pools",
                w.window_id,
                w.gene,
                w.positions
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;

    #[test]
    fn bundled_catalog_validates_against_markers_tsv_and_bundled_pools() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("panel");
        let markers_tsv = fs::read_to_string(root.join("principal_resistance_marker_info_table.tsv")).unwrap();
        let cat = bundled_catalog();
        cat.validate(Some(&markers_tsv)).unwrap();

        let pool_names = ["R1.2", "R2.1", "R1.1", "M1.1", "M2.1", "spotmalaria_grc1", "spotmalaria_grc2"];
        let loaded: Vec<(String, String)> = pool_names
            .iter()
            .map(|p| {
                (
                    fs::read_to_string(root.join(format!("{p}/{p}_amplicon_info.tsv"))).unwrap(),
                    fs::read_to_string(root.join(format!("{p}/{p}_reference.fasta"))).unwrap(),
                )
            })
            .collect();
        let refs: Vec<(&str, &str)> = loaded.iter().map(|(a, r)| (a.as_str(), r.as_str())).collect();
        verify_windows_covered_by_pools(cat, &markers_tsv, &refs).unwrap();
    }

    #[test]
    fn catalog_lookup_methods_resolve_case_insensitively_and_by_alias() {
        let cat = bundled_catalog();
        assert_eq!(cat.sensitive_aa("DHPS", 437), Some('A'));
        assert_eq!(cat.sensitive_codon("dhps", 437), Some("GCT"));
        assert_eq!(cat.allele("K13", 469, "y").unwrap().tier, ClinicalTier::WhoValidated);
        assert_eq!(cat.allele("k13", 469, "F").unwrap().tier, ClinicalTier::WhoCandidate);
        assert!(cat.markers.iter().any(|m| m.gene == "csp"));
        assert!(cat.markers.iter().filter(|m| m.gene == "csp").all(|m| m.category == MarkerCategory::VaccineAntigen));
        assert_eq!(cat.profile("k13_who_validated_any").unwrap().kind, ProfileKind::Any);
        assert_eq!(cat.profile("sp_quintuple").unwrap().kind, ProfileKind::And);
        assert_eq!(cat.control_strain(" 3d7 ").unwrap().strain, "3D7");
        assert!(cat.control_strain("nonexistent_strain").is_none());
    }

    #[test]
    fn catalog_validation_rejects_broken_allele_or_window_references() {
        let mut broken = bundled_catalog().clone();
        broken.alleles.push(AlleleCatalogEntry {
            gene: "k13".into(),
            aa_position: 9999,
            aa: "X".into(),
            tier: ClinicalTier::Exploratory,
            direction: SelectiveDirection::Neutral,
            drugs: vec!["artemisinin".into()],
            source: "test".into(),
        });
        assert!(broken.validate(None).is_err());

        let mut broken_win = bundled_catalog().clone();
        broken_win.windows[0].sensitive_haplotype = "ZZZZZ".into();
        assert!(broken_win.validate(None).is_err());
    }
}
