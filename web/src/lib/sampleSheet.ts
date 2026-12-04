import type { SampleMeta, SampleRole } from "../types";
import { matchControlStrain } from "./fastqMatch";
import { attributeColumns, sanitizeAttributeValue } from "./sampleAttributes";
import { DEFAULT_PLATE, mergeLayers, type SampleSheetLayer } from "./sampleSheetMerge";

export { DEFAULT_PLATE };

/** One sheet row before matching: the sheet's own sample ID plus whatever metadata the row carries. */
export type SampleSheetRow = { sample: string } & Partial<Omit<SampleMeta, "sample" | "sheetSampleId">> & {
  /** Other IDs the row may be known by in FASTQ names (e.g. Illumina `Sample_Name`), tried when `sample` matches nothing. */
  sampleAliases?: string[];
};

const PLATE_ROWS = "ABCDEFGHIJKLMNOP";

/** True when a well (`A1` form) lies outside A–H × 1–12, so the plate must be 384-well. */
export function isWellBeyond96(well: string): boolean {
  const m = well.match(/^([A-P])(\d+)$/);
  return Boolean(m) && (m![1]! > "H" || Number(m![2]) > 12);
}

/** Normalises 96- and 384-well coordinates (`A1`/`A01` … `P24`) to `A1` form. */
export function normalizeWell(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const m = raw.trim().toUpperCase().match(/^([A-P])0?([1-9]|1[0-9]|2[0-4])$/);
  if (!m) return undefined;
  return `${m[1]}${Number(m[2])}`;
}

/**
 * Tolerant qPCR density parser: strips thousands separators and treats `NA`, `ND`, `<LOD`,
 * blank, zero and anything non-numeric as "no density".
 */
export function parseDensity(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().replace(/[,\s]/g, "");
  if (!v || /^(n\/?a|n\.?d\.?|<\s*lod|lod)$/i.test(v) || v.startsWith("<")) return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

const LEGACY_STRAINS: Array<[RegExp, string]> = [
  [/3d7/i, "3D7"],
  [/dd2/i, "Dd2"],
  [/hb3/i, "HB3"],
  [/nf54/i, "NF54"],
  [/w2/i, "W2"],
];

/**
 * Role classifier for a role/control cell (`NTC`, `blank`, `pos`, `3D7` …), returning canonical
 * strain names. `explicit` marks a dedicated role/strain column, where a bare `K1` means the strain;
 * elsewhere (grid cells hold sample names) `K1` is a well or site code.
 */
export function parseRole(
  raw: string | undefined,
  opts: { explicit?: boolean } = {}
): { role?: SampleRole; strain?: string } {
  if (!raw) return {};
  const v = raw.trim();
  const low = v.toLowerCase();
  if (!low || low === "sample" || low === "clinical" || low === "field") {
    return { role: "sample" };
  }
  if (["neg", "negative", "ntc", "blank", "water", "neg_ctrl"].includes(low)) {
    return { role: "neg" };
  }
  if (["pos", "positive", "pos_ctrl", "control"].includes(low)) {
    return { role: "pos" };
  }
  const strain = matchControlStrain(v, opts) ?? LEGACY_STRAINS.find(([re]) => re.test(v))?.[1];
  if (strain) return { role: "pos", strain };
  return {};
}

function splitRow(line: string, delim: string): string[] {
  if (delim === "\t") return line.split("\t").map((s) => s.trim());
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === delim && !inQuotes) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

/**
 * Splits TSV/CSV text into a 2-D cell array. Blank lines become empty rows (they separate stacked
 * grid blocks); `#` comment lines are dropped. The delimiter is taken from the first line that
 * contains a tab or comma.
 */
export function splitSampleSheetText(text: string): string[][] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => !l.startsWith("#"));
  const first = lines.find((l) => l.includes("\t") || l.includes(","));
  const delim = first && first.includes("\t") ? "\t" : ",";
  return lines.map((l) => (l.length === 0 ? [] : splitRow(l, delim)));
}

// ---------------------------------------------------------------------------------------------
// Grid (plate-map) detection
// ---------------------------------------------------------------------------------------------

interface GridBlock {
  headerRow: number;
  labelCol: number;
  nRows: number;
  nCols: number;
}

const cellAt = (cells: string[][], r: number, c: number): string => (cells[r]?.[c] ?? "").trim();

function findGridBlocks(cells: string[][]): GridBlock[] {
  const blocks: GridBlock[] = [];
  for (let r = 0; r < cells.length; r++) {
    const row = cells[r]!;
    for (let j = 1; j < row.length; j++) {
      if (Number(cellAt(cells, r, j)) !== 1) continue;
      let nCols = 0;
      while (nCols < 24 && Number(cellAt(cells, r, j + nCols)) === nCols + 1 && cellAt(cells, r, j + nCols) !== "") {
        nCols++;
      }
      let nRows = 0;
      while (nRows < 16 && cellAt(cells, r + 1 + nRows, j - 1).toUpperCase() === PLATE_ROWS[nRows]) nRows++;
      if (nCols < 12 || nRows < 8) continue;
      // Anything wider than 12 columns or taller than 8 rows is a (possibly partial) 384-well plate.
      const is384 = nCols > 12 || nRows > 8;
      blocks.push({ headerRow: r, labelCol: j - 1, nRows: is384 ? 16 : 8, nCols: is384 ? 24 : 12 });
      r += nRows; // skip past this block's body
      break;
    }
  }
  return blocks;
}

function gridBlockLabel(cells: string[][], block: GridBlock, floorRow: number): string | undefined {
  const corner = cellAt(cells, block.headerRow, block.labelCol);
  if (corner) return corner;
  for (let r = block.headerRow - 1; r >= floorRow; r--) {
    const label = (cells[r] ?? []).map((c) => c.trim()).find((c) => c.length > 0);
    if (label) return label;
  }
  return undefined;
}

function parseGridBlocks(cells: string[][], blocks: GridBlock[], fallbackPlateName?: string): SampleSheetRow[] {
  const out: SampleSheetRow[] = [];
  let floorRow = 0;
  blocks.forEach((block, i) => {
    const label = gridBlockLabel(cells, block, floorRow);
    const fallback = fallbackPlateName
      ? blocks.length > 1
        ? `${fallbackPlateName} ${i + 1}`
        : fallbackPlateName
      : `Plate ${i + 1}`;
    const plate = label ?? fallback;
    for (let ri = 0; ri < block.nRows; ri++) {
      for (let ci = 0; ci < block.nCols; ci++) {
        const sample = cellAt(cells, block.headerRow + 1 + ri, block.labelCol + 1 + ci);
        if (!sample) continue;
        const row: SampleSheetRow = { sample, plate, well: `${PLATE_ROWS[ri]}${ci + 1}` };
        const { role, strain } = parseRole(sample);
        if (role && role !== "sample") row.role = role;
        if (strain) row.strain = strain;
        out.push(row);
      }
    }
    floorRow = block.headerRow + block.nRows + 1;
  });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Long-format (one row per sample) parsing
// ---------------------------------------------------------------------------------------------

const normHeader = (c: string) => c.toLowerCase().replace(/[^a-z0-9_]/g, "");

const SAMPLE_NAMES = new Set(["sample", "sampleid", "sample_id", "name", "id"]);
const WELL_NAMES = new Set(["well", "wellid", "well_id", "position", "pos"]);
const PLATE_NAMES = new Set(["plate", "plateid", "plate_id"]);
const ROLE_NAMES = new Set(["role", "control", "type", "sampletype", "sample_type", "strain"]);
const DENSITY_NAMES = new Set(["density", "parasitemia", "qpcr", "copies", "genomes"]);
const I7_NAMES = new Set(["i7", "index", "index1", "i7_index", "i7index", "i7_seq", "i7_sequence"]);
const I5_NAMES = new Set(["i5", "index2", "i5_index", "i5index", "i5_seq", "i5_sequence"]);
const I7_ID_NAMES = new Set(["i7_id", "i7id", "i7_index_id", "index_id", "index1_id"]);
const I5_ID_NAMES = new Set(["i5_id", "i5id", "i5_index_id", "index2_id"]);
const PROJECT_NAMES = new Set(["project", "sample_project", "sampleproject"]);
const ALL_HEADER_SETS = [
  SAMPLE_NAMES,
  WELL_NAMES,
  PLATE_NAMES,
  ROLE_NAMES,
  DENSITY_NAMES,
  I7_NAMES,
  I5_NAMES,
  I7_ID_NAMES,
  I5_ID_NAMES,
  PROJECT_NAMES,
];

const aliasCount = (row: string[]) =>
  row.map(normHeader).filter((c) => ALL_HEADER_SETS.some((s) => s.has(c))).length;

/** Index of the header row: the first row with ≥2 recognised aliases, else the first row if it has one. */
function findHeaderRow(rows: string[][]): number {
  const strong = rows.findIndex((r) => aliasCount(r) >= 2);
  if (strong >= 0) return strong;
  return rows.length > 0 && aliasCount(rows[0]!) >= 1 ? 0 : -1;
}

const isNonEmptyRow = (r: string[]) => r.some((c) => c.trim().length > 0);

/** Header row (index into the non-empty rows, or -1), its normalised cells, and the sample column. */
function locateLongHeader(rows: string[][]): { headerIdx: number; head: string[]; iSample: number } {
  const headerIdx = findHeaderRow(rows);
  const head = headerIdx >= 0 ? rows[headerIdx]!.map(normHeader) : [];
  const iSample = head.findIndex((c) => SAMPLE_NAMES.has(c));
  // Headerless sheets and headers without a sample alias both read sample IDs from column 0.
  return { headerIdx, head, iSample: iSample >= 0 ? iSample : 0 };
}

/** True when a header cell is one of the sample-ID column aliases ("Sample", "sample_id", …). */
export function isSampleHeaderCell(cell: string): boolean {
  return SAMPLE_NAMES.has(normHeader(cell));
}

export interface SheetLayout {
  layout: "long" | "grid";
  /** Raw row index in the cells (title and blank rows included) of a long sheet's header. */
  headerRowIndex?: number;
  /** Column holding sample IDs in a long sheet. */
  sampleColumnIndex?: number;
}

/**
 * Describes how `parseSampleSheetRows` reads these cells: a grid plate map, or a long sheet with
 * its header row (raw index) and sample column.
 */
export function describeSheetLayout(cells: string[][]): SheetLayout {
  if (findGridBlocks(cells).length > 0) return { layout: "grid" };
  const rows = cells.filter(isNonEmptyRow);
  if (rows.length === 0) return { layout: "long" };
  const { headerIdx, iSample } = locateLongHeader(rows);
  if (headerIdx < 0) return { layout: "long", sampleColumnIndex: iSample };
  return { layout: "long", headerRowIndex: cells.indexOf(rows[headerIdx]!), sampleColumnIndex: iSample };
}

function parseLongFormat(cells: string[][]): SampleSheetRow[] {
  const rows = cells.filter(isNonEmptyRow);
  if (rows.length === 0) return [];
  const { headerIdx, head, iSample } = locateLongHeader(rows);
  const hasHeader = headerIdx >= 0;
  const col = (names: Set<string>) => head.findIndex((c) => names.has(c));

  let iWell = col(WELL_NAMES);
  const iPlate = col(PLATE_NAMES);
  const iRole = col(ROLE_NAMES);
  let iDensity = col(DENSITY_NAMES);
  const iI7 = col(I7_NAMES);
  const iI5 = col(I5_NAMES);
  const iI7Id = col(I7_ID_NAMES);
  const iI5Id = col(I5_ID_NAMES);
  const iProject = col(PROJECT_NAMES);
  // A dedicated `strain` column alongside a separate role column still supplies the strain.
  const iStrainCol = head.indexOf("strain");
  const iStrain = iStrainCol >= 0 && iStrainCol !== iRole ? iStrainCol : -1;

  if (!hasHeader) {
    // twain's headerless 2-column `sample<TAB>density` (or `sample<TAB>well`)
    const second = rows[0]![1];
    if (Number.isFinite(Number(second))) iDensity = 1;
    else if (normalizeWell(second)) iWell = 1;
  }

  const builtinCols = new Set(
    head.flatMap((c, i) => (ALL_HEADER_SETS.some((set) => set.has(c)) ? [i] : []))
  );
  builtinCols.add(iSample);
  const attrCols = hasHeader ? attributeColumns(rows[headerIdx]!, builtinCols) : [];

  const text = (cols: string[], i: number) => (i >= 0 ? cols[i]?.trim() || undefined : undefined);
  const out: SampleSheetRow[] = [];
  for (let i = hasHeader ? headerIdx + 1 : 0; i < rows.length; i++) {
    const cols = rows[i]!;
    const sample = cols[iSample]?.trim();
    if (!sample) continue;
    const row: SampleSheetRow = { sample };
    const well = iWell >= 0 ? normalizeWell(cols[iWell]) : undefined;
    const plate = text(cols, iPlate);
    if (well) row.well = well;
    if (plate) row.plate = plate;
    if (iRole >= 0) {
      const { role, strain } = parseRole(cols[iRole], { explicit: true });
      if (role) row.role = role;
      if (strain) row.strain = strain;
    }
    if (iStrain >= 0 && !row.strain) {
      const { role, strain } = parseRole(cols[iStrain], { explicit: true });
      if (strain) {
        row.strain = strain;
        if (!row.role && role) row.role = role;
      }
    }
    const density = iDensity >= 0 ? parseDensity(cols[iDensity]) : undefined;
    if (density !== undefined) row.density = density;
    const i7 = text(cols, iI7)?.toUpperCase();
    const i5 = text(cols, iI5)?.toUpperCase();
    if (i7) row.i7 = i7;
    if (i5) row.i5 = i5;
    const i7Id = text(cols, iI7Id);
    const i5Id = text(cols, iI5Id);
    const project = text(cols, iProject);
    if (i7Id) row.i7Id = i7Id;
    if (i5Id) row.i5Id = i5Id;
    if (project) row.project = project;
    const attributes: Record<string, string> = {};
    for (const [ci, key] of attrCols) {
      const value = sanitizeAttributeValue(cols[ci] ?? "");
      if (value !== undefined) attributes[key] = value;
    }
    if (Object.keys(attributes).length > 0) row.attributes = attributes;
    out.push(row);
  }
  return out;
}

export interface ParseRowsOptions {
  /** Plate name for grid blocks without a label (tab or file name). */
  fallbackPlateName?: string;
}

/**
 * Rows core: a 2-D array of cell strings in, partial sample-metadata rows out (sheet order).
 * Recognises 96/384-well grid plate maps; otherwise reads a long-format sheet (one row per sample),
 * tolerating title rows above the header.
 */
export function parseSampleSheetRows(cells: string[][], options: ParseRowsOptions = {}): SampleSheetRow[] {
  const blocks = findGridBlocks(cells);
  if (blocks.length > 0) return parseGridBlocks(cells, blocks, options.fallbackPlateName);
  return parseLongFormat(cells);
}

export interface ParsedSampleSheet {
  metaBySample: Record<string, SampleMeta>;
  matchedCount: number;
  hasWells: boolean;
  hasDensities: boolean;
  plates: string[];
}

/**
 * Forgiving sample-sheet / plate-map / density TSV or CSV parser.
 * Accepts:
 * - Multi-column TSV/CSV with `sample` + optional `well`, `plate`, `role`/`control`, `density`
 * - `twain`'s existing headerless or headed 2-column `sample\tdensity` TSV
 * - 96/384-well grid plate maps
 */
export function parseSampleSheet(text: string, knownSamples?: string[]): ParsedSampleSheet {
  const rows = parseSampleSheetRows(splitSampleSheetText(text));
  const plates: string[] = [];
  for (const r of rows) {
    const plate = r.plate ?? DEFAULT_PLATE;
    if (r.well && !plates.includes(plate)) plates.push(plate);
  }
  const summary = {
    hasWells: rows.some((r) => Boolean(r.well)),
    hasDensities: rows.some((r) => r.density !== undefined),
    plates,
  };

  if (!knownSamples || knownSamples.length === 0) {
    const metaBySample: Record<string, SampleMeta> = {};
    for (const row of rows) {
      metaBySample[row.sample] = row.well && !row.plate ? { ...row, plate: DEFAULT_PLATE } : { ...row };
    }
    return { metaBySample, matchedCount: rows.length, ...summary };
  }

  // The single-sheet case is a one-layer merge; unmatched rows stay keyed by their sheet ID.
  const layer: SampleSheetLayer = { id: "sheet", kind: "manual-upload", label: "sheet", rows, rowOrder: false };
  const merged = mergeLayers([layer], knownSamples);
  const metaBySample: Record<string, SampleMeta> = { ...merged.metaBySample };
  for (const raw of merged.unmatchedRows[layer.id] ?? []) {
    const row = rows.find((r) => r.sample === raw);
    if (row && !metaBySample[raw]) {
      metaBySample[raw] = row.well && !row.plate ? { ...row, plate: DEFAULT_PLATE } : { ...row };
    }
  }
  return { metaBySample, matchedCount: merged.matchCounts[layer.id]?.matched ?? 0, ...summary };
}

/**
 * Generates a pre-filled TSV template populated with the matched FASTQ sample IDs
 * so users can paste wells, control roles, or qPCR densities in Excel and drop it right back.
 */
export function buildSampleSheetTemplate(
  samples: Array<{ sample: string; detectedRole?: SampleRole; detectedStrain?: string }>,
  known: Record<string, SampleMeta> = {}
): string {
  const rows = ["sample\tplate\twell\trole\tdensity\ti7\ti5"];
  for (const s of samples) {
    const k = known[s.sample];
    const strain = k?.strain ?? s.detectedStrain;
    const roleValue = k?.role ?? s.detectedRole;
    const role = strain || (roleValue && roleValue !== "sample" ? roleValue : "");
    const cols = [s.sample, k?.plate ?? "Plate 1", k?.well ?? "", role, k?.density ?? "", k?.i7 ?? "", k?.i5 ?? ""];
    rows.push(cols.join("\t"));
  }
  return rows.join("\n") + "\n";
}
