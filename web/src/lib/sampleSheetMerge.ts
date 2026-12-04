import type { JsonValue, SampleMeta, SampleRole, SampleSheetSourceRef } from "../types";
import type { SampleSheetRow } from "./sampleSheet";

/** Plate name given to wells whose sheets name no plate. */
export const DEFAULT_PLATE = "Plate 1";

// ---------------------------------------------------------------------------------------------
// Layer model and precedence table
// ---------------------------------------------------------------------------------------------

/** Fields a layer can supply, in display order. `sheetSampleId` follows the placement group. */
export const PLACEMENT_FIELDS = ["well", "plate", "role", "strain", "density"] as const;
export const INDEX_FIELDS = ["i7", "i5", "i7Id", "i5Id", "project"] as const;
export type SampleSheetField = (typeof PLACEMENT_FIELDS)[number] | (typeof INDEX_FIELDS)[number] | "sheetSampleId";

/** Rank per field group for one layer kind: lower wins. Equal ranks form a tier (earlier-added layer wins). */
export interface PrecedenceRow {
  placement: number;
  index: number;
}
export type PrecedenceTable = Readonly<Record<string, PrecedenceRow>>;

const MANUAL_TIER: PrecedenceRow = { placement: 0, index: 1 };

/**
 * Every layer kind the shared foundation and its four features use. The manual tier wins
 * well/plate/role/strain/density; BaseSpace wins the index fields; ENA sits below both.
 * Adding a layer kind means adding one row here.
 */
export const SAMPLE_SHEET_PRECEDENCE = {
  "manual-upload": MANUAL_TIER,
  gsheets: MANUAL_TIER,
  "s3-companion": MANUAL_TIER,
  "delivery-manifest": MANUAL_TIER,
  basespace: { placement: 1, index: 0 },
  ena: { placement: 2, index: 2 },
} as const satisfies PrecedenceTable;

export type SampleSheetLayerKind = keyof typeof SAMPLE_SHEET_PRECEDENCE;


export interface SampleSheetLayer {
  id: string;
  kind: SampleSheetLayerKind | (string & {});
  label: string;
  externalIds?: string[];
  fetchedAt?: number;
  sheetVersion?: string;
  /** Restricts matching to these staged sample IDs (e.g. one BaseSpace run in a multi-run staging). */
  scope?: string[];
  rows: SampleSheetRow[];
  /** True when row order is the Illumina sample order, so `S<n>` can break ties. */
  rowOrder: boolean;
  /** Serialisable provider-specific reference (spreadsheet ID, tab, header row…). */
  sourceRef?: JsonValue;
  /** Proposed by an automatic producer and not yet accepted; ignored by the merge. */
  proposed?: boolean;
  /** Dropped when staged FASTQs change (the layer describes a specific staging). */
  tiedToStaging?: boolean;
}

// ---------------------------------------------------------------------------------------------
// Shared fuzzy sample-ID resolver
// ---------------------------------------------------------------------------------------------

const stripSuffixes = (id: string) =>
  id
    .replace(/\.(fastq|fq)(\.gz)?$/i, "")
    .replace(/_R[12](_001)?$/i, "")
    .replace(/_S\d+(_L\d+)?$/i, "")
    .toLowerCase();

const sanitize = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, "-");

const sOrdinal = (id: string): number | null => {
  const m = id.match(/_S(\d+)(?:_L\d+)?(?:_R[12](?:_001)?)?$/i);
  return m ? Number(m[1]) : null;
};

export const isUndetermined = (id: string) => /^undetermined/i.test(id);

/**
 * Resolves one sheet sample ID to the staged FASTQ sample IDs it describes. Tries exact, then
 * case-insensitive, then `_S<n>(_L<nnn>)?` / `_R[12](_001)?` stripping, then Illumina sanitisation.
 * Lane splits resolve to every lane. When candidates carry different `S<n>` numbers and the row's
 * Illumina ordinal is known, only the matching `S<n>` is kept.
 */
export function resolveSheetSampleId(
  raw: string,
  staged: readonly string[],
  opts: { ordinal?: number } = {}
): string[] {
  const id = raw.trim();
  if (!id) return [];
  const low = id.toLowerCase();
  const stripped = stripSuffixes(id);
  const sanitized = stripSuffixes(sanitize(id));
  const levels: Array<(s: string) => boolean> = [
    (s) => s === id,
    (s) => s.toLowerCase() === low,
    (s) => stripSuffixes(s) === stripped,
    (s) => stripSuffixes(sanitize(s)) === sanitized,
  ];
  for (const test of levels) {
    const hits = staged.filter(test);
    if (hits.length === 0) continue;
    const ordinals = new Set(hits.map(sOrdinal));
    if (ordinals.size > 1 && opts.ordinal !== undefined) {
      const tie = hits.filter((s) => sOrdinal(s) === opts.ordinal);
      if (tie.length > 0) return tie;
    }
    return hits;
  }
  return [];
}

// ---------------------------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------------------------

type FieldValue = string | number;

export interface SampleSheetConflict {
  sample: string;
  field: SampleSheetField;
  /** Every distinct layer value, winner first. */
  values: Array<{ layerId: string; value: FieldValue }>;
  winner: { layerId: string; value: FieldValue };
}

/** Two or more layers disagree on one study-metadata attribute of one sample. */
export interface SampleSheetAttributeConflict {
  sample: string;
  key: string;
  /** Every distinct layer value, winner first. */
  values: Array<{ layerId: string; value: string }>;
  winner: { layerId: string; value: string };
}

export interface SampleSheetMergeResult {
  metaBySample: Record<string, SampleMeta>;
  /** Per sample, per field: the ID of the layer that supplied the merged value. */
  provenance: Record<string, Partial<Record<SampleSheetField, string>>>;
  conflicts: SampleSheetConflict[];
  /** Per sample, per attribute key: the ID of the layer that supplied the merged value (samples with attributes only). */
  attributeProvenance: Record<string, Record<string, string>>;
  /** Attribute disagreements, resolved by placement precedence like well/plate/role. */
  attributeConflicts: SampleSheetAttributeConflict[];
  /** Per layer: sheet sample IDs that matched no staged sample (only layers with any). */
  unmatchedRows: Record<string, string[]>;
  /** Staged samples no layer row describes (excluding `Undetermined*`). */
  unmatchedSamples: string[];
  matchCounts: Record<string, { matched: number; total: number }>;
  /** Layers where fewer than half the rows matched. */
  lowMatch: Array<{ layerId: string; matched: number; total: number }>;
  /** Per layer, per row (sheet order): the staged samples the row resolved to (`[]` when unmatched). */
  rowTargets: Record<string, string[][]>;
  summary: { hasWells: boolean; hasDensities: boolean; hasIndexes: boolean; plates: string[] };
}

interface Contribution {
  layerId: string;
  layerIdx: number;
  rank: PrecedenceRow;
  value: FieldValue;
}

const FIELD_GROUP: Record<Exclude<SampleSheetField, "sheetSampleId">, keyof PrecedenceRow> = {
  well: "placement",
  plate: "placement",
  role: "placement",
  strain: "placement",
  density: "placement",
  i7: "index",
  i5: "index",
  i7Id: "index",
  i5Id: "index",
  project: "index",
};
const MERGED_FIELDS = [...PLACEMENT_FIELDS, ...INDEX_FIELDS];

const SAMPLE_ROLES: ReadonlySet<string> = new Set<SampleRole>(["sample", "neg", "pos"]);

const isSampleRole = (v: FieldValue): v is SampleRole => typeof v === "string" && SAMPLE_ROLES.has(v);

/** Writes one merged field, keeping only values of the field's type. */
function setMetaField(meta: SampleMeta, field: SampleSheetField, value: FieldValue): void {
  switch (field) {
    case "density":
      if (typeof value === "number") meta.density = value;
      return;
    case "role":
      if (isSampleRole(value)) meta.role = value;
      return;
    default:
      if (typeof value === "string") meta[field] = value;
  }
}

/** Illumina `S<n>` ordinal per row: 1-based position of the row's sample ID among unique IDs. */
function rowOrdinals(rows: SampleSheetRow[]): number[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const key = r.sample.trim();
    if (!seen.has(key)) seen.set(key, seen.size + 1);
    return seen.get(key)!;
  });
}

/**
 * Merges sample-sheet layers onto staged sample IDs under a per-field precedence table.
 * Pure: the single-sheet case is a one-layer merge.
 */
export function mergeLayers(
  layers: readonly SampleSheetLayer[],
  stagedSampleIds: readonly string[],
  precedence: PrecedenceTable = SAMPLE_SHEET_PRECEDENCE
): SampleSheetMergeResult {
  const active = layers.filter((l) => !l.proposed);
  for (const l of active) {
    if (!precedence[l.kind]) {
      throw new Error(`Sample-sheet layer kind "${l.kind}" has no row in the precedence table`);
    }
  }

  const contributions = new Map<string, Map<SampleSheetField, Contribution[]>>();
  const sampleOrder: string[] = [];
  const unmatchedRows: Record<string, string[]> = {};
  const matchCounts: Record<string, { matched: number; total: number }> = {};
  const rowTargets: Record<string, string[][]> = {};

  const attrContributions = new Map<string, Map<string, Contribution[]>>();

  const push = (sample: string, field: SampleSheetField, c: Contribution) => {
    let byField = contributions.get(sample);
    if (!byField) {
      byField = new Map();
      contributions.set(sample, byField);
      sampleOrder.push(sample);
    }
    const list = byField.get(field) ?? [];
    list.push(c);
    byField.set(field, list);
  };

  active.forEach((layer, layerIdx) => {
    const rank = precedence[layer.kind]!;
    const candidates = layer.scope ? stagedSampleIds.filter((s) => layer.scope!.includes(s)) : stagedSampleIds;
    const ordinals = rowOrdinals(layer.rows);
    let matched = 0;
    let total = 0;
    const targetsByRow: string[][] = [];
    layer.rows.forEach((row, rowIdx) => {
      const resolveOpts = layer.rowOrder ? { ordinal: ordinals[rowIdx] } : {};
      let targets = resolveSheetSampleId(row.sample, candidates, resolveOpts);
      for (const alias of row.sampleAliases ?? []) {
        if (targets.length > 0) break;
        targets = resolveSheetSampleId(alias, candidates, resolveOpts);
      }
      targetsByRow.push(targets);
      const undetermined = isUndetermined(row.sample);
      if (!undetermined) total += 1;
      if (targets.length === 0) {
        if (!undetermined) (unmatchedRows[layer.id] ??= []).push(row.sample);
        return;
      }
      if (!undetermined) matched += 1;
      for (const sample of targets) {
        const base = { layerId: layer.id, layerIdx, rank };
        push(sample, "sheetSampleId", { ...base, value: row.sample });
        for (const field of MERGED_FIELDS) {
          const value = row[field];
          if (value !== undefined && value !== "") push(sample, field, { ...base, value });
        }
        for (const [key, value] of Object.entries(row.attributes ?? {})) {
          if (typeof value !== "string" || value === "") continue;
          let byKey = attrContributions.get(sample);
          if (!byKey) attrContributions.set(sample, (byKey = new Map()));
          byKey.set(key, [...(byKey.get(key) ?? []), { ...base, value }]);
        }
      }
    });
    matchCounts[layer.id] = { matched, total };
    rowTargets[layer.id] = targetsByRow;
  });

  const metaBySample: Record<string, SampleMeta> = {};
  const provenance: SampleSheetMergeResult["provenance"] = {};
  const conflicts: SampleSheetConflict[] = [];
  const attributeProvenance: SampleSheetMergeResult["attributeProvenance"] = {};
  const attributeConflicts: SampleSheetAttributeConflict[] = [];
  const order = (group: keyof PrecedenceRow) => (a: Contribution, b: Contribution) =>
    a.rank[group] - b.rank[group] || a.layerIdx - b.layerIdx;

  for (const sample of sampleOrder) {
    const byField = contributions.get(sample)!;
    const meta: SampleMeta = { sample };
    const prov: Partial<Record<SampleSheetField, string>> = {};
    for (const [field, list] of byField) {
      const group = field === "sheetSampleId" ? "placement" : FIELD_GROUP[field];
      const sorted = [...list].sort(order(group));
      const winner = sorted[0]!;
      setMetaField(meta, field, winner.value);
      prov[field] = winner.layerId;
      if (field === "sheetSampleId") continue;
      const distinct: SampleSheetConflict["values"] = [];
      for (const c of sorted) {
        if (!distinct.some((d) => d.value === c.value && d.layerId === c.layerId)) {
          distinct.push({ layerId: c.layerId, value: c.value });
        }
      }
      if (new Set(distinct.map((d) => d.value)).size > 1) {
        conflicts.push({
          sample,
          field,
          values: distinct,
          winner: { layerId: winner.layerId, value: winner.value },
        });
      }
    }
    if (meta.well !== undefined && meta.plate === undefined) {
      // Wells without a named plate land on the default plate, attributed to the well's layer.
      meta.plate = DEFAULT_PLATE;
      prov.plate = prov.well;
    }
    const byKey = attrContributions.get(sample);
    if (byKey && byKey.size > 0) {
      const attributes: Record<string, string> = {};
      const attrProv: Record<string, string> = {};
      for (const [key, list] of byKey) {
        const sorted = [...list].sort(order("placement"));
        const winner = sorted[0]!;
        attributes[key] = String(winner.value);
        attrProv[key] = winner.layerId;
        const distinct: SampleSheetAttributeConflict["values"] = [];
        for (const c of sorted) {
          if (!distinct.some((d) => d.value === c.value && d.layerId === c.layerId)) {
            distinct.push({ layerId: c.layerId, value: String(c.value) });
          }
        }
        if (new Set(distinct.map((d) => d.value)).size > 1) {
          attributeConflicts.push({ sample, key, values: distinct, winner: distinct[0]! });
        }
      }
      meta.attributes = attributes;
      attributeProvenance[sample] = attrProv;
    }
    metaBySample[sample] = meta;
    provenance[sample] = prov;
  }

  const metas = Object.values(metaBySample);
  const plates: string[] = [];
  for (const m of metas) if (m.well && m.plate && !plates.includes(m.plate)) plates.push(m.plate);

  return {
    metaBySample,
    provenance,
    conflicts,
    attributeProvenance,
    attributeConflicts,
    unmatchedRows,
    unmatchedSamples: stagedSampleIds.filter((s) => !contributions.has(s) && !isUndetermined(s)),
    matchCounts,
    lowMatch: active
      .filter((l) => matchCounts[l.id]!.total > 0 && matchCounts[l.id]!.matched / matchCounts[l.id]!.total < 0.5)
      .map((l) => ({ layerId: l.id, ...matchCounts[l.id]! })),
    rowTargets,
    summary: {
      hasWells: metas.some((m) => Boolean(m.well)),
      hasDensities: metas.some((m) => m.density !== undefined),
      hasIndexes: metas.some((m) => Boolean(m.i7 || m.i5)),
      plates,
    },
  };
}

/** Persistable source references for the active layers of a merge. */
export function layersToSourceRefs(
  layers: readonly SampleSheetLayer[],
  merge: SampleSheetMergeResult,
  onlySamples?: ReadonlySet<string>
): SampleSheetSourceRef[] {
  const out: SampleSheetSourceRef[] = [];
  for (const l of layers) {
    if (l.proposed) continue;
    const rowsMatched = (merge.rowTargets[l.id] ?? []).filter(
      (targets) => targets.length > 0 && (!onlySamples || targets.some((s) => onlySamples.has(s)))
    ).length;
    if (onlySamples && rowsMatched === 0) continue;
    const ref: SampleSheetSourceRef = { kind: l.kind, label: l.label, rowsMatched };
    if (l.externalIds) ref.externalIds = l.externalIds;
    if (l.fetchedAt !== undefined) ref.fetchedAt = l.fetchedAt;
    if (l.sheetVersion !== undefined) ref.sheetVersion = l.sheetVersion;
    if (l.sourceRef !== undefined) ref.sourceRef = l.sourceRef;
    out.push(ref);
  }
  return out;
}

/** Metadata and sources for one split-by-run submission: only these samples, only sources that matched them. */
export function sliceSampleSheetForSamples(
  merge: SampleSheetMergeResult,
  layers: readonly SampleSheetLayer[],
  samples: readonly string[]
): { sampleMeta: Record<string, SampleMeta>; sampleSheetSources: SampleSheetSourceRef[] } {
  const set = new Set(samples);
  const sampleMeta: Record<string, SampleMeta> = {};
  for (const [k, v] of Object.entries(merge.metaBySample)) if (set.has(k)) sampleMeta[k] = v;
  return { sampleMeta, sampleSheetSources: layersToSourceRefs(layers, merge, set) };
}

/** A fresh, unique layer ID. */
export function newLayerId(): string {
  return `layer_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}
