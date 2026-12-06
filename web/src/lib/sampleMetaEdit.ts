/**
 * Pure helpers behind the Samples & Calls → Metadata & Roles editor: a string-valued draft of every
 * sample's metadata, its validation, base/current diffing, bulk edits, control auto-detection,
 * committing back to `SampleMeta`, and TSV export that round-trips through `parseSampleSheet`.
 *
 * Every function returns new objects; drafts are never mutated in place.
 */
import { RESISTANCE_CATALOG } from "../panels/resistanceCatalog";
import type { SampleMeta, SampleQcRow, SampleRole } from "../types";
import { detectRoleFromName } from "./fastqMatch";
import { looksLikeControlName } from "./resistance/aggregate";
import {
  MAX_ATTRIBUTE_COLUMNS,
  MAX_STRATA,
  MIN_STRATA,
  attributeKeyFromHeader,
  sanitizeAttributeValue,
} from "./sampleAttributes";
import { DEFAULT_PLATE, normalizeWell, parseDensity } from "./sampleSheet";

const naturalCompare = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

/** Canonical control strain names from the resistance catalog, sorted and unique. */
export const CURATED_CONTROL_STRAINS: readonly string[] = Object.freeze(
  [...new Set(RESISTANCE_CATALOG.controls.map((c) => c.strain))].sort(naturalCompare)
);

export interface SampleMetaDraftRow {
  sample: string;
  role: SampleRole;
  strain: string;
  plate: string;
  well: string;
  density: string;
  project: string;
  attributes: Record<string, string>;
}

export interface SampleMetaDraft {
  /** Rows keyed by sample ID. */
  rows: Record<string, SampleMetaDraftRow>;
  /** Attribute (custom) columns, in display order. */
  attributeKeys: string[];
}

export type SampleMetaBuiltinField = "role" | "strain" | "plate" | "well" | "density" | "project";
/** An editable column: a built-in field or `attr:<key>` for a custom attribute. */
export type SampleMetaField = SampleMetaBuiltinField | `attr:${string}`;

export interface SampleMetaValidation {
  /** Invalid well syntax or a duplicate `(plate, well)`, keyed by sample. */
  wellErrors: Record<string, string>;
  /** Unparseable density, keyed by sample. */
  densityErrors: Record<string, string>;
  /** Total number of cell errors. */
  errorCount: number;
}

const BUILTIN_FIELDS: readonly SampleMetaBuiltinField[] = ["role", "strain", "plate", "well", "density", "project"];
const ROLES: ReadonlySet<string> = new Set<SampleRole>(["sample", "neg", "pos"]);
const TSV_BUILTIN_HEADER = ["sample", "role", "strain", "plate", "well", "density", "project"] as const;

/**
 * Attribute names that would collide with built-in columns, including every header alias
 * `parseSampleSheet` claims for a built-in field, so exported TSVs keep custom columns as attributes.
 */
const RESERVED_ATTRIBUTE_NAMES: ReadonlySet<string> = new Set([
  "sample", "role", "strain", "plate", "well", "density", "project", "i7", "i5", "i7id", "i5id",
  "sampleid", "sample_id", "name", "id",
  "wellid", "well_id", "position", "pos",
  "plateid", "plate_id",
  "control", "type", "sampletype", "sample_type",
  "parasitemia", "qpcr", "copies", "genomes",
  "index", "index1", "i7_index", "i7index", "i7_seq", "i7_sequence",
  "index2", "i5_index", "i5index", "i5_seq", "i5_sequence",
  "i7_id", "i7_index_id", "index_id", "index1_id", "i5_id", "i5_index_id", "index2_id",
  "sample_project", "sampleproject",
]);

/** Density placeholders accepted as "no density" without an error. */
const DENSITY_PLACEHOLDER = /^(n\/?a|n\.?d\.?|<\s*lod)$/i;

function isAttrField(field: SampleMetaField): field is `attr:${string}` {
  return field.startsWith("attr:");
}

function emptyRow(sample: string): SampleMetaDraftRow {
  return { sample, role: "sample", strain: "", plate: "", well: "", density: "", project: "", attributes: {} };
}

/** Builds the editable draft: one row per QC sample, with stored metadata over QC-row values. */
export function initSampleMetaDraft(
  qcSamples: readonly SampleQcRow[],
  sampleMeta: Readonly<Record<string, SampleMeta | undefined>>
): SampleMetaDraft {
  const rows: Record<string, SampleMetaDraftRow> = {};
  const keys = new Set<string>();
  for (const s of qcSamples) {
    const meta = Object.hasOwn(sampleMeta, s.sample) ? sampleMeta[s.sample] : undefined;
    const attributes = { ...(meta?.attributes ?? {}) };
    for (const k of Object.keys(attributes)) keys.add(k);
    rows[s.sample] = {
      sample: s.sample,
      role: s.role,
      strain: meta?.strain ?? s.strain ?? "",
      plate: meta?.plate ?? s.plate ?? "",
      well: meta?.well ?? s.well ?? "",
      density: meta?.density !== undefined ? String(meta.density) : "",
      project: meta?.project ?? "",
      attributes,
    };
  }
  return { rows, attributeKeys: [...keys].sort(naturalCompare) };
}

/** Trims every field and canonicalises a valid well (`a01` → `A1`); invalid wells stay as typed (trimmed). */
export function normalizeDraftRow(row: SampleMetaDraftRow): SampleMetaDraftRow {
  const well = row.well.trim();
  const attributes: Record<string, string> = {};
  for (const [k, v] of Object.entries(row.attributes)) attributes[k] = v.trim();
  return {
    sample: row.sample,
    role: row.role,
    strain: row.strain.trim(),
    plate: row.plate.trim(),
    well: normalizeWell(well) ?? well,
    density: row.density.trim(),
    project: row.project.trim(),
    attributes,
  };
}

/** Flags invalid wells, duplicate `(plate, well)` positions and unparseable densities. */
export function validateSampleMetaDraft(draft: SampleMetaDraft): SampleMetaValidation {
  const wellErrors: Record<string, string> = {};
  const densityErrors: Record<string, string> = {};
  const byPosition = new Map<string, string[]>();

  for (const raw of Object.values(draft.rows)) {
    const well = raw.well.trim();
    if (well) {
      const normalized = normalizeWell(well);
      if (!normalized) {
        wellErrors[raw.sample] = `Invalid well "${well}" (expected A1–P24)`;
      } else {
        const plate = raw.plate.trim() || DEFAULT_PLATE;
        const pos = `${plate}\u0000${normalized}`;
        const list = byPosition.get(pos);
        if (list) list.push(raw.sample);
        else byPosition.set(pos, [raw.sample]);
      }
    }
    const density = raw.density.trim();
    if (density && !DENSITY_PLACEHOLDER.test(density) && parseDensity(density) === undefined) {
      densityErrors[raw.sample] = `Invalid density "${density}" (expected a positive number, NA, ND or <LOD)`;
    }
  }

  for (const [pos, samples] of byPosition) {
    if (samples.length < 2) continue;
    const [plate, well] = pos.split("\u0000") as [string, string];
    for (const sample of samples) {
      const others = samples.filter((s) => s !== sample).sort(naturalCompare);
      wellErrors[sample] = `Duplicate well ${well} on ${plate} (also ${others.join(", ")})`;
    }
  }

  return {
    wellErrors,
    densityErrors,
    errorCount: Object.keys(wellErrors).length + Object.keys(densityErrors).length,
  };
}

/** `true` when one field differs between base and current, ignoring whitespace and well formatting. */
export function isFieldChanged(base: SampleMetaDraftRow, cur: SampleMetaDraftRow, field: SampleMetaField): boolean {
  const a = normalizeDraftRow(base);
  const b = normalizeDraftRow(cur);
  if (isAttrField(field)) {
    const key = field.slice("attr:".length);
    return (a.attributes[key] ?? "") !== (b.attributes[key] ?? "");
  }
  return a[field] !== b[field];
}

/** `true` when any built-in field or any of `attributeKeys` differs. */
export function isRowChanged(
  base: SampleMetaDraftRow,
  cur: SampleMetaDraftRow,
  attributeKeys: readonly string[]
): boolean {
  return (
    BUILTIN_FIELDS.some((f) => isFieldChanged(base, cur, f)) ||
    attributeKeys.some((k) => isFieldChanged(base, cur, `attr:${k}`))
  );
}

function unionKeys(base: SampleMetaDraft, cur: SampleMetaDraft): string[] {
  return [...new Set([...base.attributeKeys, ...cur.attributeKeys])];
}

function changedSampleList(base: SampleMetaDraft, cur: SampleMetaDraft): string[] {
  const keys = unionKeys(base, cur);
  const curKeys = new Set(cur.attributeKeys);
  return Object.values(cur.rows)
    .filter((row) => {
      const baseRow = base.rows[row.sample] ?? emptyRow(row.sample);
      // A removed column clears its values, so compare against the current row without them.
      const effective: SampleMetaDraftRow = {
        ...row,
        attributes: Object.fromEntries(Object.entries(row.attributes).filter(([k]) => curKeys.has(k))),
      };
      return isRowChanged(baseRow, effective, keys);
    })
    .map((row) => row.sample)
    .sort(naturalCompare);
}

/** Number of rows whose values differ from the base draft (removed columns count as changes). */
export function countChangedRows(base: SampleMetaDraft, cur: SampleMetaDraft): number {
  return changedSampleList(base, cur).length;
}

/**
 * Adds a custom attribute column. Rejects names `attributeKeyFromHeader` drops (empty, prototype,
 * secret-like), built-in column names, case-insensitive duplicates, and columns past the cap.
 */
export function addAttributeColumn(
  draft: SampleMetaDraft,
  rawName: string
): { draft: SampleMetaDraft; key: string } | { error: string } {
  const key = attributeKeyFromHeader(rawName);
  if (!key) return { error: "Column name is empty or not allowed (secret-like names are dropped)." };
  if (RESERVED_ATTRIBUTE_NAMES.has(key.toLowerCase())) return { error: `"${key}" is a built-in column.` };
  const lower = key.toLowerCase();
  if (draft.attributeKeys.some((k) => k.toLowerCase() === lower)) return { error: `Column "${key}" already exists.` };
  if (draft.attributeKeys.length >= MAX_ATTRIBUTE_COLUMNS) {
    return { error: `At most ${MAX_ATTRIBUTE_COLUMNS} custom columns are allowed.` };
  }
  return { draft: { rows: draft.rows, attributeKeys: [...draft.attributeKeys, key] }, key };
}

/** Removes a custom attribute column and its values from every row. */
export function removeAttributeColumn(draft: SampleMetaDraft, key: string): SampleMetaDraft {
  const rows: Record<string, SampleMetaDraftRow> = {};
  for (const [sample, row] of Object.entries(draft.rows)) {
    if (Object.hasOwn(row.attributes, key)) {
      const { [key]: _removed, ...rest } = row.attributes;
      rows[sample] = { ...row, attributes: rest };
    } else {
      rows[sample] = row;
    }
  }
  return { rows, attributeKeys: draft.attributeKeys.filter((k) => k !== key) };
}

/**
 * Sets one field on the given samples. Unknown samples are skipped; an invalid role or an
 * `attr:` key that isn't a column leaves the draft unchanged. An empty attribute value clears it.
 */
export function bulkApplyField(
  draft: SampleMetaDraft,
  samples: readonly string[],
  field: SampleMetaField,
  value: string
): SampleMetaDraft {
  const attrKey = isAttrField(field) ? field.slice("attr:".length) : null;
  if (field === "role" && !ROLES.has(value)) return draft;
  if (attrKey !== null && !draft.attributeKeys.includes(attrKey)) return draft;

  const rows = { ...draft.rows };
  for (const sample of samples) {
    const row = Object.hasOwn(rows, sample) ? rows[sample] : undefined;
    if (!row) continue;
    if (attrKey !== null) {
      const { [attrKey]: _old, ...rest } = row.attributes;
      rows[sample] = { ...row, attributes: value === "" ? rest : { ...rest, [attrKey]: value } };
    } else if (field === "role") {
      const nextRole = value as SampleRole;
      rows[sample] = { ...row, role: nextRole, ...(nextRole !== "pos" ? { strain: "" } : {}) };
    } else if (field === "strain") {
      if (row.role !== "pos") continue;
      rows[sample] = { ...row, strain: value };
    } else {
      rows[sample] = { ...row, [field]: value };
    }
  }
  return { rows, attributeKeys: draft.attributeKeys };
}

/**
 * Marks rows still set to `"sample"` whose names look like controls: negatives (`NTC_1`, `blank`)
 * become `neg`; named strains (`3D7_pos`) and control-like names (`DS2-DC1-10k`) become `pos`,
 * filling `strain` when one is detected and the row has none.
 */
export function autoDetectControlDraft(
  draft: SampleMetaDraft,
  negativePatterns?: string[]
): { draft: SampleMetaDraft; detectedCount: number } {
  const rows = { ...draft.rows };
  let detectedCount = 0;
  for (const [sample, row] of Object.entries(draft.rows)) {
    if (row.role !== "sample") continue;
    const detected = detectRoleFromName(sample, negativePatterns);
    if (detected.role === "neg") {
      rows[sample] = { ...row, role: "neg" };
    } else if (detected.role === "pos") {
      rows[sample] = { ...row, role: "pos", strain: row.strain.trim() || (detected.strain ?? "") };
    } else if (looksLikeControlName(sample)) {
      rows[sample] = { ...row, role: "pos" };
    } else {
      continue;
    }
    detectedCount++;
  }
  return { draft: { rows, attributeKeys: draft.attributeKeys }, detectedCount };
}

/**
 * Distinct non-empty values of an attribute column across clinical (`role === "sample"`) rows and
 * how many clinical rows have one. `stratifiable` matches Resistance `Group by` (2–30 distinct).
 */
export function countDistinctAttributeValues(
  draft: SampleMetaDraft,
  key: string
): { distinct: number; coverage: number; stratifiable: boolean } {
  const values = new Set<string>();
  let coverage = 0;
  for (const row of Object.values(draft.rows)) {
    if (row.role !== "sample") continue;
    const v = (Object.hasOwn(row.attributes, key) ? row.attributes[key] : undefined)?.trim();
    if (!v) continue;
    values.add(v);
    coverage++;
  }
  const distinct = values.size;
  return { distinct, coverage, stratifiable: distinct >= MIN_STRATA && distinct <= MAX_STRATA };
}

const trimmedOrUndefined = (v: string) => v.trim() || undefined;

/**
 * Merges the edited draft into stored metadata. Only changed rows (including rows that lost a
 * removed column's value) are rewritten; their index fields (`i7`, `i5`, `i7Id`, `i5Id`) and
 * `sheetSampleId` are kept. Untouched samples keep their stored entry as is.
 */
export function commitSampleMetaDraft(
  existingMeta: Readonly<Record<string, SampleMeta | undefined>>,
  baseDraft: SampleMetaDraft,
  curDraft: SampleMetaDraft
): { mergedMeta: Record<string, SampleMeta>; changedSamples: string[] } {
  const mergedMeta: Record<string, SampleMeta> = {};
  for (const [sample, meta] of Object.entries(existingMeta)) if (meta) mergedMeta[sample] = meta;

  const changedSamples = changedSampleList(baseDraft, curDraft);
  for (const sample of changedSamples) {
    const row = curDraft.rows[sample]!;
    const prev = Object.hasOwn(existingMeta, sample) ? existingMeta[sample] : undefined;
    const next: SampleMeta = { ...prev, sample, role: row.role };
    const assign = <K extends "strain" | "plate" | "well" | "density" | "project">(k: K, v: SampleMeta[K]) => {
      if (v === undefined) delete next[k];
      else next[k] = v;
    };
    assign("strain", row.role === "pos" ? trimmedOrUndefined(row.strain) : undefined);
    assign("plate", trimmedOrUndefined(row.plate));
    assign("well", normalizeWell(row.well));
    assign("density", parseDensity(row.density));
    assign("project", trimmedOrUndefined(row.project));

    const attributes: Record<string, string> = {};
    for (const key of curDraft.attributeKeys) {
      const raw = Object.hasOwn(row.attributes, key) ? row.attributes[key] : undefined;
      const value = raw === undefined ? undefined : sanitizeAttributeValue(raw);
      if (value !== undefined) attributes[key] = value;
    }
    if (Object.keys(attributes).length > 0) next.attributes = attributes;
    else delete next.attributes;

    const hasMetadata =
      next.role !== "sample" ||
      next.strain !== undefined ||
      next.plate !== undefined ||
      next.well !== undefined ||
      next.density !== undefined ||
      next.project !== undefined ||
      next.attributes !== undefined ||
      next.i7 !== undefined ||
      next.i5 !== undefined ||
      next.i7Id !== undefined ||
      next.i5Id !== undefined ||
      next.sheetSampleId !== undefined;
    if (!hasMetadata && prev === undefined) {
      delete mergedMeta[sample];
    } else {
      mergedMeta[sample] = next;
    }
  }
  return { mergedMeta, changedSamples };
}

/** A TSV cell: tabs and line breaks become spaces. */
function tsvCell(v: string): string {
  return v.replace(/[\t\r\n]+/g, " ").trim();
}

/**
 * A TSV of the draft in QC-sample order: `sample role strain plate well density project` plus one
 * column per attribute key. Wells are canonicalised; it re-imports through `parseSampleSheet`.
 */
export function exportSampleMetaTsv(qcSamples: readonly SampleQcRow[], draft: SampleMetaDraft): string {
  const lines = [[...TSV_BUILTIN_HEADER, ...draft.attributeKeys].map(tsvCell).join("\t")];
  for (const s of qcSamples) {
    const raw = Object.hasOwn(draft.rows, s.sample) ? draft.rows[s.sample] : undefined;
    if (!raw) continue;
    const row = normalizeDraftRow(raw);
    const cells = [row.sample, row.role, row.strain, row.plate, row.well, row.density, row.project];
    for (const key of draft.attributeKeys) cells.push(row.attributes[key] ?? "");
    lines.push(cells.map(tsvCell).join("\t"));
  }
  return `${lines.join("\n")}\n`;
}
