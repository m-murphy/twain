/** Google Sheets v4 REST client. */
import { GoogleApiError } from "../errors";
import { createGoogleFetch, readGoogleJson, SHEETS_API, type GoogleRestDeps } from "./http";

export type { GoogleRestDeps } from "./http";
export { SHEETS_API } from "./http";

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

export interface SheetValueRange {
  range: string;
  values: string[][];
}

export interface SheetValueUpdate {
  range: string;
  values: (string | number)[][];
}

export interface SheetBatchUpdateResult {
  totalUpdatedCells: number;
  /** Per requested range, in request order (null if Sheets omitted it). */
  updatedRanges: (string | null)[];
}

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

/** Uses `FORMATTED_VALUE` (displayed values); Sheets trims trailing blanks, so rows are ragged. */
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

export type SpreadsheetRequest =
  | { addSheet: { properties: { title: string; gridProperties: { rowCount: number; columnCount: number } } } }
  | { appendDimension: { sheetId: number; dimension: "ROWS" | "COLUMNS"; length: number } };

const jsonPost = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/** Atomic structural `spreadsheets.batchUpdate`. */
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

/** Atomic `valueInputOption=RAW` update (strings are never parsed as formulas or dates). */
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
