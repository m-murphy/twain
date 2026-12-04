/**
 * Google Sheets v4 REST client. Every function takes `GoogleRestDeps` (injected `fetch` and token
 * getter) and goes through `createGoogleFetch`.
 *
 * Call groups, appended by later tickets (append; don't reorganise):
 * - spreadsheet metadata + values `batchGet` with FORMATTED_VALUE (07)
 * - values `batchUpdate` with RAW + `addSheet` for the `twain_qc` tab (08)
 */
import { GoogleApiError } from "../errors";
import { createGoogleFetch, readGoogleJson, SHEETS_API, type GoogleRestDeps } from "./http";

export type { GoogleRestDeps } from "./http";
export { SHEETS_API } from "./http";

/** One tab, from `spreadsheets.get?fields=properties.title,sheets.properties`. */
export interface SheetTab {
  sheetId: number;
  title: string;
  index: number;
  rowCount: number;
  columnCount: number;
}

export interface SpreadsheetMeta {
  spreadsheetId: string;
  title: string;
  sheets: SheetTab[];
}

/** One range of cells as displayed (FORMATTED_VALUE), ragged rows padded by the caller. */
export interface SheetValueRange {
  range: string;
  values: string[][];
}

/** One A1 range to write with `valueInputOption=RAW`. */
export interface SheetValueUpdate {
  range: string;
  values: (string | number)[][];
}

export interface SheetBatchUpdateResult {
  totalUpdatedCells: number;
  /** Per requested range, in request order: the range Sheets reports updating, or null. */
  updatedRanges: (string | null)[];
}

// ---------------------------------------------------------------------------------------------
// Spreadsheet metadata + values batchGet (07)
// ---------------------------------------------------------------------------------------------

const SPREADSHEET_FIELDS =
  "spreadsheetId,properties.title,sheets.properties(sheetId,title,index,gridProperties(rowCount,columnCount))";

export interface SheetsRequestOptions {
  signal?: AbortSignal;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function unreadable(what: string): GoogleApiError {
  return new GoogleApiError({ kind: "server", status: 200, message: `Couldn't ${what}: Google returned an unexpected response.` });
}

function spreadsheetUrl(spreadsheetId: string, suffix = ""): string {
  return `${SHEETS_API}/spreadsheets/${encodeURIComponent(spreadsheetId)}${suffix}`;
}

/** The whole-tab A1 range for a tab title: quoted, with `'` doubled. */
export function sheetRangeForTab(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

function toSheetTab(raw: unknown, what: string): SheetTab {
  const props = isRecord(raw) ? raw.properties : undefined;
  if (!isRecord(props) || typeof props.sheetId !== "number" || typeof props.title !== "string") throw unreadable(what);
  const grid = isRecord(props.gridProperties) ? props.gridProperties : {};
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    sheetId: props.sheetId,
    title: props.title,
    index: num(props.index),
    rowCount: num(grid.rowCount),
    columnCount: num(grid.columnCount),
  };
}

/** Spreadsheet title and tabs (in tab order) with their grid sizes. */
export async function getSpreadsheet(
  deps: GoogleRestDeps,
  spreadsheetId: string,
  opts: SheetsRequestOptions = {}
): Promise<SpreadsheetMeta> {
  const what = "read the spreadsheet";
  const url = `${spreadsheetUrl(spreadsheetId)}?${new URLSearchParams({ fields: SPREADSHEET_FIELDS })}`;
  const res = await createGoogleFetch(deps)(url, { what, signal: opts.signal });
  const body = await readGoogleJson(res, what);
  if (!isRecord(body) || !Array.isArray(body.sheets)) throw unreadable(what);
  const props = isRecord(body.properties) ? body.properties : {};
  return {
    spreadsheetId: typeof body.spreadsheetId === "string" ? body.spreadsheetId : spreadsheetId,
    title: typeof props.title === "string" ? props.title : spreadsheetId,
    sheets: body.sheets.map((s) => toSheetTab(s, what)).sort((a, b) => a.index - b.index),
  };
}

function cellText(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number") return String(v);
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  return "";
}

/**
 * Displayed cell values (`FORMATTED_VALUE`: formula results and number formats as shown) for each
 * A1 range, in request order. Sheets trims trailing blank rows and cells, so rows are ragged.
 */
export async function batchGetValues(
  deps: GoogleRestDeps,
  spreadsheetId: string,
  ranges: readonly string[],
  opts: SheetsRequestOptions = {}
): Promise<SheetValueRange[]> {
  const what = "read the sheet tabs";
  const params = new URLSearchParams();
  for (const r of ranges) params.append("ranges", r);
  params.set("valueRenderOption", "FORMATTED_VALUE");
  params.set("majorDimension", "ROWS");
  const res = await createGoogleFetch(deps)(`${spreadsheetUrl(spreadsheetId, "/values:batchGet")}?${params}`, {
    what,
    signal: opts.signal,
  });
  const body = await readGoogleJson(res, what);
  const valueRanges = isRecord(body) ? body.valueRanges : undefined;
  if (!Array.isArray(valueRanges) || valueRanges.length !== ranges.length) throw unreadable(what);
  return valueRanges.map((vr: unknown, i) => {
    if (!isRecord(vr)) throw unreadable(what);
    const rows: unknown[] = Array.isArray(vr.values) ? vr.values : [];
    return {
      range: typeof vr.range === "string" ? vr.range : ranges[i]!,
      values: rows.map((row) => (Array.isArray(row) ? row.map(cellText) : [])),
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Values batchUpdate (RAW) + structural batchUpdate (`addSheet`, `appendDimension`) (08)
// ---------------------------------------------------------------------------------------------

/** The structural requests write-back sends; Sheets accepts many more. */
export type SpreadsheetRequest =
  | { addSheet: { properties: { title: string; gridProperties: { rowCount: number; columnCount: number } } } }
  | { appendDimension: { sheetId: number; dimension: "ROWS" | "COLUMNS"; length: number } };

const jsonPost = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/** `spreadsheets.batchUpdate`: applies the requests atomically (all or none). */
export async function batchUpdateSpreadsheet(
  deps: GoogleRestDeps,
  spreadsheetId: string,
  requests: readonly SpreadsheetRequest[],
  opts: SheetsRequestOptions = {}
): Promise<void> {
  const what = "prepare the sheet for writing";
  const res = await createGoogleFetch(deps)(spreadsheetUrl(spreadsheetId, ":batchUpdate"), {
    what,
    signal: opts.signal,
    ...jsonPost({ requests }),
  });
  await readGoogleJson(res, what);
}

/**
 * `values.batchUpdate` with `valueInputOption=RAW` (strings are never parsed as formulas or
 * dates). Sheets applies it atomically: one rejected range fails the whole request.
 */
export async function batchUpdateValues(
  deps: GoogleRestDeps,
  spreadsheetId: string,
  data: readonly SheetValueUpdate[],
  opts: SheetsRequestOptions = {}
): Promise<SheetBatchUpdateResult> {
  const what = "write to the sheet";
  const res = await createGoogleFetch(deps)(spreadsheetUrl(spreadsheetId, "/values:batchUpdate"), {
    what,
    signal: opts.signal,
    ...jsonPost({ valueInputOption: "RAW", data }),
  });
  const body = await readGoogleJson(res, what);
  if (!isRecord(body)) throw unreadable(what);
  const responses: unknown[] = Array.isArray(body.responses) ? body.responses : [];
  const updatedRanges = data.map((_, i) => {
    const r = responses[i];
    return isRecord(r) && typeof r.updatedRange === "string" ? r.updatedRange : null;
  });
  const totalUpdatedCells = typeof body.totalUpdatedCells === "number" ? body.totalUpdatedCells : 0;
  return { totalUpdatedCells, updatedRanges };
}
