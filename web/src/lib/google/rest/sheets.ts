/**
 * Google Sheets v4 REST client. Every function takes `GoogleRestDeps` (injected `fetch` and token
 * getter) and goes through `createGoogleFetch`.
 *
 * Call groups, appended by later tickets (append; don't reorganise):
 * - spreadsheet metadata + values `batchGet` with FORMATTED_VALUE (07)
 * - values `batchUpdate` with RAW + `addSheet` for the `twain_qc` tab (08)
 */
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
}
