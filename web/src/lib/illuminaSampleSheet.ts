import type { SampleRole } from "../types";
import { detectRoleFromName } from "./fastqMatch";
import { normalizeWell, parseRole, type SampleSheetRow } from "./sampleSheet";
import { newLayerId, type SampleSheetLayer } from "./sampleSheetMerge";

/** One Illumina sample after lane rows are collapsed. */
export interface IlluminaSampleRow {
  sampleId: string;
  sampleName?: string;
  well?: string;
  plate?: string;
  project?: string;
  description?: string;
  /** i7 sequence, uppercased. */
  i7?: string;
  /** i5 sequence, uppercased, as written (never reverse-complemented). Absent when single-indexed. */
  i5?: string;
  i7Id?: string;
  i5Id?: string;
  /** Control hint from a role-like column or the ID/name/description; absent when nothing hints at a control. */
  role?: SampleRole;
  strain?: string;
  /** `[Cloud_Data]` `LibraryName` (v2). */
  libraryName?: string;
  /** Lanes the sample was listed on (empty when the sheet has no `Lane` column). */
  lanes: string[];
}

export interface IlluminaReads {
  read1Cycles?: number;
  read2Cycles?: number;
  index1Cycles?: number;
  index2Cycles?: number;
}

export interface IlluminaSampleSheet {
  version: "v1" | "v2";
  /** `[Header]` key/values as written. */
  header: Record<string, string>;
  /** Run name from the header (`RunName` in v2, `Experiment Name` in v1). */
  runName?: string;
  reads: IlluminaReads;
  /** Samples in sheet order (first appearance), one per `Sample_ID`. */
  rows: IlluminaSampleRow[];
  /** Other sections kept raw (cells per line), keyed by section name, e.g. `Cloud_Data`, `Settings`. */
  otherSections: Record<string, string[][]>;
  warnings: string[];
}

interface Section {
  name: string;
  lines: string[][];
}

const stripBom = (text: string) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

/** Splits one CSV line, honouring double quotes (with `""` escapes); cells are trimmed, trailing empties dropped. */
function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') inQuotes = false;
      else cur += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out;
}

const SECTION_RE = /^\[([^\]]+)\]$/;

function splitSections(text: string): Section[] {
  const sections: Section[] = [];
  let current: Section | null = null;
  for (const raw of stripBom(text).split(/\r?\n/)) {
    const cells = splitCsvLine(raw);
    if (cells.length === 0) continue;
    const m = cells.length === 1 ? cells[0]!.match(SECTION_RE) : null;
    if (m) {
      current = { name: m[1]!.trim(), lines: [] };
      sections.push(current);
    } else if (current) current.lines.push(cells);
  }
  return sections;
}

const normCol = (c: string) => c.toLowerCase().replace(/[^a-z0-9]/g, "");

const COLUMNS = {
  sampleId: ["sampleid"],
  sampleName: ["samplename"],
  well: ["samplewell", "well"],
  plate: ["sampleplate", "plate"],
  project: ["sampleproject", "project"],
  description: ["description"],
  i7: ["index", "index1", "i7index"],
  i5: ["index2", "i5index"],
  i7Id: ["i7indexid", "indexid", "index1id"],
  i5Id: ["i5indexid", "index2id"],
  roleValue: ["role", "control", "controltype", "sampletype", "type"],
  lane: ["lane"],
} as const;

type Column = keyof typeof COLUMNS;

/** Per-sample fields collapsed across lane rows. */
const COLLAPSED_FIELDS = [
  "sampleName",
  "well",
  "plate",
  "project",
  "description",
  "i7",
  "i5",
  "i7Id",
  "i5Id",
  "roleValue",
] as const;
type CollapsedField = (typeof COLLAPSED_FIELDS)[number];
const FIELD_LABEL: Record<CollapsedField, string> = {
  sampleName: "Sample_Name",
  well: "Sample_Well",
  plate: "Sample_Plate",
  project: "Sample_Project",
  description: "Description",
  i7: "index",
  i5: "index2",
  i7Id: "I7_Index_ID",
  i5Id: "I5_Index_ID",
  roleValue: "role column",
};

type CollapsingRow = IlluminaSampleRow & { roleValue?: string };

function keyValues(section: Section | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const cells of section?.lines ?? []) if (cells[0]) out[cells[0]] = cells[1] ?? "";
  return out;
}

const findSection = (sections: Section[], name: string) =>
  sections.find((s) => s.name.toLowerCase() === name.toLowerCase());

const positiveInt = (v: string | undefined) => {
  const n = Number(v);
  return v && Number.isInteger(n) && n > 0 ? n : undefined;
};

/**
 * Strongest control hint for a sample: an explicit role-like column (plate-map classifier) wins;
 * otherwise the name classifier over `Sample_ID`, `Sample_Name` and `Description`, negatives before
 * positives. Plain samples get no role, so twain's name-based detection still applies downstream.
 */
function roleHint(row: CollapsingRow): { role?: SampleRole; strain?: string } {
  const explicit = parseRole(row.roleValue, { explicit: true });
  if (explicit.role) return explicit;
  const hints = [row.sampleId, row.sampleName, row.description]
    .filter((v): v is string => Boolean(v))
    .map((v) => detectRoleFromName(v));
  return hints.find((h) => h.role === "neg") ?? hints.find((h) => h.role === "pos") ?? {};
}

/** Fills `project` (when absent) and `libraryName` from a v2 `[Cloud_Data]` section, joined on `Sample_ID`. */
function joinCloudData(rows: IlluminaSampleRow[], cloud: Section | undefined): void {
  if (!cloud) return;
  const [headRow = [], ...body] = cloud.lines;
  const head = headRow.map(normCol);
  const iId = head.indexOf("sampleid");
  const iProject = head.indexOf("projectname");
  const iLibrary = head.indexOf("libraryname");
  if (iId < 0) return;
  const byId = new Map<string, string[]>();
  for (const cells of body) if (cells[iId] && !byId.has(cells[iId]!)) byId.set(cells[iId]!, cells);
  for (const row of rows) {
    const cells = byId.get(row.sampleId);
    if (!cells) continue;
    const project = iProject >= 0 ? cells[iProject] : undefined;
    const libraryName = iLibrary >= 0 ? cells[iLibrary] : undefined;
    if (!row.project && project) row.project = project;
    if (libraryName) row.libraryName = libraryName;
  }
}

/** v2 `[Reads]` is key/value (`Index1Cycles,10`); v1 lists read lengths, so index lengths come from the data. */
function parseReads(section: Section | undefined, rows: IlluminaSampleRow[]): IlluminaReads {
  const reads: IlluminaReads = {};
  const lines = section?.lines ?? [];
  const isKeyValue = lines.some((c) => c.length >= 2 && !positiveInt(c[0]));
  if (isKeyValue) {
    const kv = keyValues(section);
    const pick = (name: string) => positiveInt(Object.entries(kv).find(([k]) => normCol(k) === name)?.[1]);
    const fields: Array<[keyof IlluminaReads, string]> = [
      ["read1Cycles", "read1cycles"],
      ["read2Cycles", "read2cycles"],
      ["index1Cycles", "index1cycles"],
      ["index2Cycles", "index2cycles"],
    ];
    for (const [key, name] of fields) {
      const n = pick(name);
      if (n !== undefined) reads[key] = n;
    }
    return reads;
  }
  const lengths = lines.map((c) => positiveInt(c[0])).filter((n): n is number => n !== undefined);
  if (lengths[0] !== undefined) reads.read1Cycles = lengths[0];
  if (lengths[1] !== undefined) reads.read2Cycles = lengths[1];
  const maxLen = (key: "i7" | "i5") => {
    const lens = rows.map((r) => r[key]?.length ?? 0).filter((n) => n > 0);
    return lens.length > 0 ? Math.max(...lens) : undefined;
  };
  const i1 = maxLen("i7");
  const i2 = maxLen("i5");
  if (i1 !== undefined) reads.index1Cycles = i1;
  if (i2 !== undefined) reads.index2Cycles = i2;
  return reads;
}

/**
 * Parses an Illumina `SampleSheet.csv` (v1 `[Data]` or v2 `[BCLConvert_Data]`, falling back to
 * `[Data]`). Pure: text in, structure out. Rows repeated per `Lane` collapse to one sample in sheet
 * order. Throws when the text has no data section.
 */
export function parseIlluminaSampleSheet(text: string): IlluminaSampleSheet {
  const sections = splitSections(text);
  const header = keyValues(findSection(sections, "Header"));
  const bclConvert = findSection(sections, "BCLConvert_Data");
  const data = bclConvert ?? findSection(sections, "Data");
  if (!data) {
    throw new Error("Not an Illumina sample sheet: no [Data] or [BCLConvert_Data] section found.");
  }
  const version = bclConvert || header["FileFormatVersion"] === "2" ? "v2" : "v1";
  const warnings: string[] = [];

  const [headRow = [], ...body] = data.lines;
  const head = headRow.map(normCol);
  const idx = {} as Record<Column, number>;
  for (const [key, names] of Object.entries(COLUMNS) as Array<[Column, readonly string[]]>) {
    idx[key] = head.findIndex((c) => names.includes(c));
  }
  const cell = (cells: string[], key: Column) => (idx[key] >= 0 ? cells[idx[key]]?.trim() || undefined : undefined);

  const rows: CollapsingRow[] = [];
  const byId = new Map<string, CollapsingRow>();
  for (const cells of body) {
    const sampleId = cell(cells, "sampleId");
    if (!sampleId) continue;
    const rawWell = cell(cells, "well");
    const well = normalizeWell(rawWell);
    if (rawWell && !well) warnings.push(`${sampleId}: unrecognised well "${rawWell}"`);
    const fields: Partial<Record<CollapsedField, string>> = {
      sampleName: cell(cells, "sampleName"),
      well,
      plate: cell(cells, "plate"),
      project: cell(cells, "project"),
      description: cell(cells, "description"),
      i7: cell(cells, "i7")?.toUpperCase(),
      i5: cell(cells, "i5")?.toUpperCase(),
      i7Id: cell(cells, "i7Id"),
      i5Id: cell(cells, "i5Id"),
      roleValue: cell(cells, "roleValue"),
    };
    const lane = cell(cells, "lane");
    let row = byId.get(sampleId);
    if (!row) {
      row = { sampleId, lanes: [] };
      byId.set(sampleId, row);
      rows.push(row);
    }
    if (lane && !row.lanes.includes(lane)) row.lanes.push(lane);
    for (const key of COLLAPSED_FIELDS) {
      const value = fields[key];
      if (!value) continue;
      const prior = row[key];
      if (prior === undefined) row[key] = value;
      else if (prior !== value) {
        warnings.push(`${sampleId}: conflicting ${FIELD_LABEL[key]} across rows ("${prior}" vs "${value}"); kept "${prior}"`);
      }
    }
  }

  const samples: IlluminaSampleRow[] = rows.map((row) => {
    const { role, strain } = roleHint(row);
    const { roleValue: _roleValue, ...sample } = row;
    return { ...sample, ...(role && { role }), ...(strain && { strain }) };
  });
  joinCloudData(samples, findSection(sections, "Cloud_Data"));

  const otherSections: Record<string, string[][]> = {};
  for (const s of sections) {
    if (s !== data && s.name.toLowerCase() !== "header") otherSections[s.name] = s.lines;
  }
  const runName = (version === "v2" ? header["RunName"] : header["Experiment Name"]) || undefined;
  return {
    version,
    header,
    ...(runName && { runName }),
    reads: parseReads(findSection(sections, "Reads"), samples),
    rows: samples,
    otherSections,
    warnings,
  };
}

const SECTION_LINE_RE = /^\[[A-Za-z0-9_ ]+\][\s,;]*$/m;

/** True when the text has Illumina-style `[Section]` lines, so the Illumina parser (not the plate-map parser) owns it. */
export function looksLikeIlluminaSampleSheet(text: string): boolean {
  return SECTION_LINE_RE.test(stripBom(text));
}

/**
 * Converts parsed Illumina samples to sample-sheet layer rows (sheet order, keyed by `Sample_ID`).
 * A differing `Sample_Name` becomes an alias for FASTQs that bcl2fastq named by `Sample_Name`.
 */
export function illuminaSheetToRows(sheet: IlluminaSampleSheet): SampleSheetRow[] {
  return sheet.rows.map((r) => {
    const row: SampleSheetRow = { sample: r.sampleId };
    if (r.sampleName && r.sampleName !== r.sampleId) row.sampleAliases = [r.sampleName];
    if (r.well) row.well = r.well;
    if (r.plate) row.plate = r.plate;
    if (r.role) row.role = r.role;
    if (r.strain) row.strain = r.strain;
    if (r.project) row.project = r.project;
    if (r.i7) row.i7 = r.i7;
    if (r.i5) row.i5 = r.i5;
    if (r.i7Id) row.i7Id = r.i7Id;
    if (r.i5Id) row.i5Id = r.i5Id;
    return row;
  });
}

/** Where a fetched sheet came from; everything except the rows of the resulting layer. */
export interface IlluminaLayerSource
  extends Pick<
    SampleSheetLayer,
    "label" | "externalIds" | "fetchedAt" | "scope" | "sourceRef" | "proposed" | "tiedToStaging"
  > {
  /** Defaults to `basespace`. */
  kind?: SampleSheetLayer["kind"];
  /** Defaults to a fresh layer ID. */
  id?: string;
}

/**
 * Builds a sample-sheet layer (by default `basespace` kind) from fetched `SampleSheet.csv` text, or
 * from a sheet already parsed. Returns the parsed sheet too, for its run name, reads and warnings.
 * Throws like `parseIlluminaSampleSheet` when the text has no data section.
 */
export function illuminaSampleSheetLayer(
  input: string | IlluminaSampleSheet,
  source: IlluminaLayerSource
): { layer: SampleSheetLayer; sheet: IlluminaSampleSheet } {
  const sheet = typeof input === "string" ? parseIlluminaSampleSheet(input) : input;
  const { id = newLayerId(), kind = "basespace", ...rest } = source;
  const layer: SampleSheetLayer = {
    ...rest,
    id,
    kind,
    sheetVersion: sheet.version,
    rows: illuminaSheetToRows(sheet),
    rowOrder: true,
  };
  return { layer, sheet };
}
