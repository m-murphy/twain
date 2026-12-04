/**
 * Versioned clinical curation catalog synced from `panel/resistance_catalog.json`
 * (mirroring `src/annotate/catalog.rs` 1:1).
 */
import { EMBEDDED_RESISTANCE_CATALOG_JSON } from "./embeddedData";

export type MarkerCategory = "drug_resistance" | "vaccine_antigen" | "background";

export type DrugGroup =
  | "artemisinin"
  | "cq_aq"
  | "lumefantrine"
  | "piperaquine"
  | "sp"
  | "atovaquone"
  | "vaccine_csp"
  | "background";

export type ClinicalTier =
  | "who_validated"
  | "who_candidate"
  | "associated"
  | "benign"
  | "exploratory";

export type SelectiveDirection =
  | "resistance"
  | "reduced_susceptibility"
  | "increased_susceptibility"
  | "neutral";

export type ProfileKind = "and" | "any";

export interface GeneCatalogEntry {
  gene: string;
  gene_id: string;
  plasmodb_id: string;
  product: string;
  default_category: MarkerCategory;
  default_drug_group: DrugGroup;
}

export interface MarkerCatalogEntry {
  gene: string;
  gene_id: string;
  plasmodb_id: string;
  aa_position: number;
  category: MarkerCategory;
  drug_group: DrugGroup;
  sensitive_aa: string;
  sensitive_codon?: string;
  key_marker: boolean;
}

export interface AlleleCatalogEntry {
  gene: string;
  aa_position: number;
  aa: string;
  tier: ClinicalTier;
  direction: SelectiveDirection;
  drugs: string[];
  source: string;
}

export interface PhasedWindowDef {
  window_id: string;
  label: string;
  gene: string;
  positions: number[];
  sensitive_haplotype: string;
  fallback_for?: string;
  named_haplotypes: Record<string, string>;
}

export interface ProfileComponent {
  gene: string;
  aa_position: number;
  aa: string;
}

export interface MultiLocusProfileDef {
  profile_id: string;
  label: string;
  drug_group: DrugGroup;
  kind: ProfileKind;
  components: ProfileComponent[];
  preferred_windows: string[];
}

export interface ControlStrainDef {
  strain: string;
  aliases: string[];
  origin: string;
  source: string;
  notes?: string;
  expected_markers: Record<string, string>;
  expected_windows: Record<string, string>;
}

export interface ResistanceCatalog {
  catalog_version: number;
  markers_schema_version: number;
  genes: GeneCatalogEntry[];
  markers: MarkerCatalogEntry[];
  alleles: AlleleCatalogEntry[];
  windows: PhasedWindowDef[];
  profiles: MultiLocusProfileDef[];
  controls: ControlStrainDef[];
}

export const RESISTANCE_CATALOG: ResistanceCatalog = JSON.parse(
  EMBEDDED_RESISTANCE_CATALOG_JSON
) as ResistanceCatalog;

const geneByLower = new Map<string, GeneCatalogEntry>();
const markerByKey = new Map<string, MarkerCatalogEntry>();
const alleleByKey = new Map<string, AlleleCatalogEntry>();
const allelesByMarkerKey = new Map<string, AlleleCatalogEntry[]>();
const windowById = new Map<string, PhasedWindowDef>();
const profileById = new Map<string, MultiLocusProfileDef>();
const controlByLower = new Map<string, ControlStrainDef>();

for (const g of RESISTANCE_CATALOG.genes) {
  geneByLower.set(g.gene.toLowerCase(), g);
}
for (const m of RESISTANCE_CATALOG.markers) {
  markerByKey.set(`${m.gene.toLowerCase()}:${m.aa_position}`, m);
}
for (const a of RESISTANCE_CATALOG.alleles) {
  const mk = `${a.gene.toLowerCase()}:${a.aa_position}`;
  alleleByKey.set(`${mk}:${a.aa.toUpperCase()}`, a);
  const arr = allelesByMarkerKey.get(mk) ?? [];
  arr.push(a);
  allelesByMarkerKey.set(mk, arr);
}
for (const w of RESISTANCE_CATALOG.windows) {
  windowById.set(w.window_id, w);
}
for (const p of RESISTANCE_CATALOG.profiles) {
  profileById.set(p.profile_id, p);
}
for (const c of RESISTANCE_CATALOG.controls) {
  controlByLower.set(c.strain.toLowerCase(), c);
  for (const alias of c.aliases) {
    controlByLower.set(alias.toLowerCase(), c);
  }
}

export function getGeneMeta(gene: string): GeneCatalogEntry | undefined {
  return geneByLower.get(gene.trim().toLowerCase());
}

export function getMarkerMeta(gene: string, aaPosition: number): MarkerCatalogEntry | undefined {
  return markerByKey.get(`${gene.trim().toLowerCase()}:${aaPosition}`);
}

export function getAlleleMeta(
  gene: string,
  aaPosition: number,
  aa: string
): AlleleCatalogEntry | undefined {
  return alleleByKey.get(`${gene.trim().toLowerCase()}:${aaPosition}:${aa.trim().toUpperCase()}`);
}

export function getAllelesForMarker(gene: string, aaPosition: number): AlleleCatalogEntry[] {
  return allelesByMarkerKey.get(`${gene.trim().toLowerCase()}:${aaPosition}`) ?? [];
}

export function getWindowDef(windowId: string): PhasedWindowDef | undefined {
  return windowById.get(windowId);
}

export function getProfileDef(profileId: string): MultiLocusProfileDef | undefined {
  return profileById.get(profileId);
}

export function getControlStrain(name: string): ControlStrainDef | undefined {
  return controlByLower.get(name.trim().toLowerCase());
}

/**
 * Validates internal referential consistency of a `ResistanceCatalog` and (when supplied)
 * verifies 1:1 coverage against a 7-column `principal_resistance_marker_info_table.tsv`.
 */
export function validateResistanceCatalog(
  catalog: ResistanceCatalog,
  markersTsv?: string
): void {
  if (catalog.catalog_version < 2) {
    throw new Error(`catalog_version must be >= 2, got ${catalog.catalog_version}`);
  }
  if (catalog.markers_schema_version < 2) {
    throw new Error(`markers_schema_version must be >= 2, got ${catalog.markers_schema_version}`);
  }

  const genes = new Map<string, GeneCatalogEntry>();
  for (const g of catalog.genes) {
    if (genes.has(g.gene)) throw new Error(`Duplicate gene '${g.gene}'`);
    if (g.gene_id !== "mal_mito" && g.plasmodb_id !== `PF3D7_${g.gene_id}.1`) {
      throw new Error(`Gene '${g.gene}' has invalid plasmodb_id '${g.plasmodb_id}'`);
    }
    genes.set(g.gene, g);
  }

  const markers = new Map<string, MarkerCatalogEntry>();
  for (const m of catalog.markers) {
    const g = genes.get(m.gene);
    if (!g) throw new Error(`Marker ${m.gene}:${m.aa_position} references unknown gene`);
    if (m.gene_id !== g.gene_id || m.plasmodb_id !== g.plasmodb_id) {
      throw new Error(`Marker ${m.gene}:${m.aa_position} gene_id/plasmodb_id mismatch`);
    }
    const key = `${m.gene}:${m.aa_position}`;
    if (markers.has(key)) throw new Error(`Duplicate marker '${key}'`);
    markers.set(key, m);
  }

  if (markersTsv) {
    const lines = markersTsv.trim().split(/\r?\n/).filter((l) => l.trim().length > 0);
    const hdr = lines[0]?.split("\t").map((c) => c.trim()) ?? [];
    const cGid = hdr.indexOf("gene_id");
    const cGene = hdr.indexOf("gene");
    const cPos = hdr.indexOf("aa_position");
    const tsvKeys = new Set<string>();
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i]!.split("\t");
      const gid = cols[cGid]?.trim() ?? "";
      const gene = cols[cGene]?.trim() ?? "";
      const pos = Number(cols[cPos]?.trim());
      const key = `${gene}:${pos}`;
      if (tsvKeys.has(key)) throw new Error(`Duplicate marker '${key}' in markers TSV`);
      tsvKeys.add(key);
      const cm = markers.get(key);
      if (!cm) throw new Error(`Markers TSV contains '${key}' missing from catalog`);
      if (cm.gene_id !== gid) throw new Error(`Marker '${key}' gene_id mismatch`);
    }
    for (const key of markers.keys()) {
      if (!tsvKeys.has(key)) throw new Error(`Catalog contains '${key}' missing from markers TSV`);
    }
  }

  const seenAlleles = new Set<string>();
  for (const a of catalog.alleles) {
    const mk = `${a.gene}:${a.aa_position}`;
    if (!markers.has(mk)) throw new Error(`Allele ${mk}:${a.aa} references unknown marker`);
    const ak = `${mk}:${a.aa}`;
    if (seenAlleles.has(ak)) throw new Error(`Duplicate allele '${ak}'`);
    seenAlleles.add(ak);
  }

  const winById = new Map<string, PhasedWindowDef>();
  for (const w of catalog.windows) {
    if (winById.has(w.window_id)) throw new Error(`Duplicate window '${w.window_id}'`);
    let expectedSens = "";
    for (const pos of w.positions) {
      const m = markers.get(`${w.gene}:${pos}`);
      if (!m) throw new Error(`Window '${w.window_id}' references unknown marker ${w.gene}:${pos}`);
      expectedSens += m.sensitive_aa;
    }
    if (expectedSens !== w.sensitive_haplotype) {
      throw new Error(
        `Window '${w.window_id}' sensitive_haplotype '${w.sensitive_haplotype}' != '${expectedSens}'`
      );
    }
    winById.set(w.window_id, w);
  }
  for (const w of catalog.windows) {
    if (w.fallback_for && !winById.has(w.fallback_for)) {
      throw new Error(`Window '${w.window_id}' fallback_for '${w.fallback_for}' missing`);
    }
  }

  const seenProfiles = new Set<string>();
  for (const p of catalog.profiles) {
    if (seenProfiles.has(p.profile_id)) throw new Error(`Duplicate profile '${p.profile_id}'`);
    seenProfiles.add(p.profile_id);
    for (const c of p.components) {
      if (!markers.has(`${c.gene}:${c.aa_position}`)) {
        throw new Error(`Profile '${p.profile_id}' references unknown marker ${c.gene}:${c.aa_position}`);
      }
    }
    for (const wid of p.preferred_windows) {
      if (!winById.has(wid)) {
        throw new Error(`Profile '${p.profile_id}' references unknown window '${wid}'`);
      }
    }
  }

  const seenStrains = new Set<string>();
  for (const c of catalog.controls) {
    const low = c.strain.toLowerCase();
    if (seenStrains.has(low)) throw new Error(`Duplicate control strain '${c.strain}'`);
    seenStrains.add(low);
    for (const [mk, aa] of Object.entries(c.expected_markers)) {
      if (!markers.has(mk)) throw new Error(`Control '${c.strain}' references unknown marker '${mk}'`);
      if (!aa) throw new Error(`Control '${c.strain}' marker '${mk}' has empty expected allele`);
    }
    for (const [wid, expHap] of Object.entries(c.expected_windows)) {
      const win = winById.get(wid);
      if (!win) throw new Error(`Control '${c.strain}' references unknown window '${wid}'`);
      if (expHap.length !== win.positions.length) {
        throw new Error(`Control '${c.strain}' window '${wid}' length mismatch`);
      }
      win.positions.forEach((pos, idx) => {
        const mk = `${win.gene}:${pos}`;
        const expMarker = c.expected_markers[mk];
        if (expMarker && expMarker !== expHap[idx]) {
          throw new Error(
            `Control '${c.strain}' window '${wid}' disagrees with expected_markers['${mk}']`
          );
        }
      });
    }
  }
}
