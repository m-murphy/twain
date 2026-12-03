/**
 * QC write-back planner: given freshly read Google Sheets tabs and the run's QC rows under the
 * active profile, works out exactly which `twain_*` cells (and `twain_qc` tab rows) to write.
 * Pure: no network, no clock. Every range it returns lies inside a `twain_*` column of a source
 * tab or inside the `twain_qc` tab.
 */
import { describeSheetLayout, isSampleHeaderCell } from "../sampleSheet";
import { isUndetermined, resolveSheetSampleId } from "../sampleSheetMerge";
import type { SampleQcRow } from "../../types";
import { sheetRangeForTab } from "./rest/sheets";

/** The columns write-back owns in a long-format tab, in append order. */
export const TWAIN_COLUMNS = [
  "twain_status",
  "twain_reason",
  "twain_loci_called",
  "twain_median_depth",
  "twain_run",
  "twain_updated",
] as const;
export type TwainColumn = (typeof TWAIN_COLUMNS)[number];

/** The long-format tab grid plate maps write to instead of their own cells. */
export const TWAIN_QC_TAB = "twain_qc";
/** `twain_qc` columns; rows are keyed by (`twain_run`, `sample`). */
export const TWAIN_QC_COLUMNS = ["twain_run", "sample", ...TWAIN_COLUMNS.filter((c) => c !== "twain_run")] as const;
type TwainQcColumn = (typeof TWAIN_QC_COLUMNS)[number];

/** Size of a new `twain_qc` tab (Sheets' default grid), grown when the rows need more. */
const NEW_TAB_ROWS = 1000;
const NEW_TAB_COLUMNS = 26;

export type WriteBackSample = Pick<
  SampleQcRow,
  "sample" | "status" | "statusReason" | "lociCalled" | "lociTotal" | "medianDepth"
>;

export interface GridSize {
  rowCount: number;
  columnCount: number;
}

/** One source tab as just re-read, with the layout recorded at import. */
export interface WriteBackTab {
  sheetId: number;
  title: string;
  layout: "long" | "grid";
  cells: string[][];
  grid: GridSize;
}

export interface WriteBackInput {
  tabs: WriteBackTab[];
  /** The existing `twain_qc` tab, or null when the spreadsheet has none. */
  qcTab: { sheetId: number; cells: string[][]; grid: GridSize } | null;
  samples: WriteBackSample[];
  runName: string;
  /** ISO timestamp written to `twain_updated`. */
  updatedAt: string;
}

export type CellValue = string | number;

export interface CellUpdate {
  a1Range: string;
  values: CellValue[][];
  /** The run sample this row describes; absent for header rows. */
  sample?: string;
}

export interface GridResize {
  sheetId: number;
  /** The tab's title, for the preview. */
  tab: string;
  dimension: "ROWS" | "COLUMNS";
  /** Rows or columns to append (Sheets `appendDimension.length`). */
  length: number;
}

export interface ReadyWriteBackPlan {
  kind: "ready";
  columnsToAdd: { tab: string; header: string; column: string }[];
  cellUpdates: CellUpdate[];
  /** Grid size of the `twain_qc` tab to create first, or null when none is needed. */
  addQcTab: GridSize | null;
  gridResizes: GridResize[];
  /** Run samples no sheet row (and no `twain_qc` row) describes. */
  /** Sheet rows (and `twain_qc` rows) that get written. */
  rowsToUpdate: number;
  unmatchedRunSamples: string[];
  /** Sheet rows (1-based) whose sample ID matches no run sample. */
  unmatchedSheetRows: { tab: string; row: number; sampleId: string }[];
}

/** A resize in the preview's words: `adds 6 columns to the end of "Plate map"`. */
export function describeGridResize(r: GridResize): string {
  const unit = r.dimension === "COLUMNS" ? "column" : "row";
  return `adds ${r.length} ${unit}${r.length === 1 ? "" : "s"} to the end of "${r.tab}"`;
}

export type WriteBackPlan = ReadyWriteBackPlan | { kind: "refused"; reason: string };

/** 0 → A, 25 → Z, 26 → AA. */
export function columnLetters(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** A1 range of one row segment: `'Tab'!C5:E5`. `row` is 0-based. */
function rowRange(title: string, row: number, firstCol: number, lastCol: number): string {
  return `${sheetRangeForTab(title)}!${columnLetters(firstCol)}${row + 1}:${columnLetters(lastCol)}${row + 1}`;
}

const normCell = (c: string | undefined) => (c ?? "").trim().toLowerCase();

function valueFor(column: TwainColumn | TwainQcColumn, s: WriteBackSample, input: WriteBackInput): CellValue {
  switch (column) {
    case "twain_status":
      return s.status;
    case "twain_reason":
      return s.statusReason ?? "";
    case "twain_loci_called":
      return `${s.lociCalled}/${s.lociTotal}`;
    case "twain_median_depth":
      return s.medianDepth;
    case "twain_run":
      return input.runName;
    case "twain_updated":
      return input.updatedAt;
    case "sample":
      return s.sample;
    default: {
      const _exhaustive: never = column;
      return _exhaustive;
    }
  }
}

/**
 * Where each named column sits in a header row: existing ones are reused, missing ones are
 * appended after `lastUsedColumn`.
 */
function placeColumns<C extends string>(
  header: readonly string[],
  names: readonly C[],
  lastUsedColumn: number
): { columns: Map<C, number>; appended: C[] } {
  const columns = new Map<C, number>();
  const appended: C[] = [];
  let next = lastUsedColumn + 1;
  for (const name of names) {
    const existing = header.findIndex((c) => normCell(c) === name);
    if (existing >= 0) {
      columns.set(name, existing);
    } else {
      columns.set(name, next++);
      appended.push(name);
    }
  }
  return { columns, appended };
}

/** One range per contiguous run of columns in a row, values in column order. */
function rowSegments<C extends string>(
  title: string,
  row: number,
  columns: Map<C, number>,
  valueOf: (c: C) => CellValue,
  sampleId?: string
): CellUpdate[] {
  const cells = [...columns.entries()].sort((a, b) => a[1] - b[1]);
  const out: CellUpdate[] = [];
  let start = 0;
  for (let i = 1; i <= cells.length; i++) {
    if (i < cells.length && cells[i]![1] === cells[i - 1]![1] + 1) continue;
    const seg = cells.slice(start, i);
    const update: CellUpdate = {
      a1Range: rowRange(title, row, seg[0]![1], seg[seg.length - 1]![1]),
      values: [seg.map(([c]) => valueOf(c))],
    };
    if (sampleId !== undefined) update.sample = sampleId;
    out.push(update);
    start = i;
  }
  return out;
}

const maxWidth = (cells: string[][]) => cells.reduce((m, r) => Math.max(m, r.length), 0);

interface TabPlan {
  columnsToAdd: ReadyWriteBackPlan["columnsToAdd"];
  cellUpdates: CellUpdate[];
  gridResizes: GridResize[];
  matched: Set<string>;
  rowsToUpdate: number;
  unmatchedSheetRows: ReadyWriteBackPlan["unmatchedSheetRows"];
}

function planLongTab(tab: WriteBackTab, input: WriteBackInput, byId: Map<string, WriteBackSample>): TabPlan | string {
  const layout = describeSheetLayout(tab.cells);
  if (layout.layout === "grid") {
    return `The tab "${tab.title}" now looks like a plate map, not a sample list. Re-import it before writing QC status.`;
  }
  const headerRow = layout.headerRowIndex;
  const sampleCol = layout.sampleColumnIndex;
  const header = headerRow === undefined ? undefined : tab.cells[headerRow];
  if (headerRow === undefined || sampleCol === undefined || !header || !isSampleHeaderCell(header[sampleCol] ?? "")) {
    return `Couldn't find the sample column in "${tab.title}" any more. Restore a "Sample" header, then try again.`;
  }

  const { columns, appended } = placeColumns(header, TWAIN_COLUMNS, maxWidth(tab.cells) - 1);
  const plan: TabPlan = {
    columnsToAdd: appended.map((name) => ({ tab: tab.title, header: name, column: columnLetters(columns.get(name)!) })),
    cellUpdates: [],
    gridResizes: [],
    matched: new Set(),
    rowsToUpdate: 0,
    unmatchedSheetRows: [],
  };
  if (appended.length > 0) {
    const appendedCols = new Map(appended.map((name) => [name, columns.get(name)!] as const));
    plan.cellUpdates.push(...rowSegments(tab.title, headerRow, appendedCols, (c) => c));
  }

  const runIds = [...byId.keys()];
  for (let r = headerRow + 1; r < tab.cells.length; r++) {
    const raw = (tab.cells[r]![sampleCol] ?? "").trim();
    if (!raw) continue;
    const hits = resolveSheetSampleId(raw, runIds);
    if (hits.length !== 1) {
      plan.unmatchedSheetRows.push({ tab: tab.title, row: r + 1, sampleId: raw });
      continue;
    }
    const s = byId.get(hits[0]!)!;
    plan.matched.add(s.sample);
    plan.rowsToUpdate++;
    plan.cellUpdates.push(...rowSegments(tab.title, r, columns, (c) => valueFor(c, s, input), s.sample));
  }

  const neededColumns = Math.max(...columns.values()) + 1;
  if (neededColumns > tab.grid.columnCount) {
    plan.gridResizes.push({
      sheetId: tab.sheetId,
      tab: tab.title,
      dimension: "COLUMNS",
      length: neededColumns - tab.grid.columnCount,
    });
  }
  return plan;
}

/** Upserts one `twain_qc` row per run sample, keyed by (`twain_run`, `sample`). */
function planQcTab(
  input: WriteBackInput,
  samples: WriteBackSample[]
): Pick<ReadyWriteBackPlan, "cellUpdates" | "gridResizes" | "addQcTab"> {
  const cells = input.qcTab?.cells ?? [];
  const header = cells[0] ?? [];
  const { columns } = placeColumns(header, TWAIN_QC_COLUMNS, maxWidth(header.length > 0 ? [header] : []) - 1);
  const cellUpdates: CellUpdate[] = [];
  const missingHeader = new Map([...columns].filter(([name]) => normCell(header[columns.get(name)!]) !== name));
  if (missingHeader.size > 0) cellUpdates.push(...rowSegments(TWAIN_QC_TAB, 0, missingHeader, (c) => c));

  const runCol = columns.get("twain_run")!;
  const sampleCol = columns.get("sample")!;
  const existingRows = new Map<string, number>();
  cells.forEach((row, r) => {
    if (r === 0) return;
    const key = JSON.stringify([(row[runCol] ?? "").trim(), (row[sampleCol] ?? "").trim()]);
    if (!existingRows.has(key)) existingRows.set(key, r);
  });

  let nextRow = Math.max(cells.length, 1);
  for (const s of samples) {
    const key = JSON.stringify([input.runName, s.sample]);
    const row = existingRows.get(key) ?? nextRow++;
    cellUpdates.push(...rowSegments(TWAIN_QC_TAB, row, columns, (c) => valueFor(c, s, input), s.sample));
  }

  const neededRows = nextRow;
  const neededColumns = Math.max(...columns.values()) + 1;
  if (!input.qcTab) {
    return {
      cellUpdates,
      gridResizes: [],
      addQcTab: { rowCount: Math.max(NEW_TAB_ROWS, neededRows), columnCount: Math.max(NEW_TAB_COLUMNS, neededColumns) },
    };
  }
  const gridResizes: GridResize[] = [];
  const { sheetId, grid } = input.qcTab;
  const tab = TWAIN_QC_TAB;
  if (neededRows > grid.rowCount) gridResizes.push({ sheetId, tab, dimension: "ROWS", length: neededRows - grid.rowCount });
  if (neededColumns > grid.columnCount) {
    gridResizes.push({ sheetId, tab, dimension: "COLUMNS", length: neededColumns - grid.columnCount });
  }
  return { cellUpdates, gridResizes, addQcTab: null };
}

/**
 * Plans a write-back of the run's QC status into the source tabs. Long tabs get `twain_*` cells
 * on the rows whose sample ID matches a run sample (by the sample-sheet fuzzy matcher, so
 * re-sorted rows still line up); grid tabs send every run sample to the `twain_qc` tab instead.
 * Refuses when a long tab's sample column can't be found again.
 */
export function planSheetWriteBack(input: WriteBackInput): WriteBackPlan {
  const samples = input.samples.filter((s) => !isUndetermined(s.sample));
  const byId = new Map(samples.map((s) => [s.sample, s] as const));
  const plan: ReadyWriteBackPlan = {
    kind: "ready",
    columnsToAdd: [],
    cellUpdates: [],
    addQcTab: null,
    gridResizes: [],
    unmatchedRunSamples: [],
    rowsToUpdate: 0,
    unmatchedSheetRows: [],
  };
  const matched = new Set<string>();

  for (const tab of input.tabs.filter((t) => t.layout === "long")) {
    const tabPlan = planLongTab(tab, input, byId);
    if (typeof tabPlan === "string") return { kind: "refused", reason: tabPlan };
    plan.columnsToAdd.push(...tabPlan.columnsToAdd);
    plan.cellUpdates.push(...tabPlan.cellUpdates);
    plan.gridResizes.push(...tabPlan.gridResizes);
    plan.unmatchedSheetRows.push(...tabPlan.unmatchedSheetRows);
    for (const id of tabPlan.matched) matched.add(id);
    plan.rowsToUpdate += tabPlan.rowsToUpdate;
  }

  if (input.tabs.some((t) => t.layout === "grid")) {
    const qc = planQcTab(input, samples);
    plan.cellUpdates.push(...qc.cellUpdates);
    plan.gridResizes.push(...qc.gridResizes);
    plan.addQcTab = qc.addQcTab;
    for (const s of samples) matched.add(s.sample);
    plan.rowsToUpdate += samples.length;
  }

  plan.unmatchedRunSamples = samples.map((s) => s.sample).filter((id) => !matched.has(id));
  return plan;
}
