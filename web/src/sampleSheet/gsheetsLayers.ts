/** Google Sheets tabs → sample-sheet layers (kept outside `producers/` so it has no default export to discover). */
import { batchGetValues, getSpreadsheet, sheetRangeForTab, type GoogleRestDeps, type SheetTab, type SpreadsheetMeta } from "../lib/google/rest/sheets";
import { describeSheetLayout, parseSampleSheetRows, type SheetLayout } from "../lib/sampleSheet";
import { newLayerId, type SampleSheetLayer } from "../lib/sampleSheetMerge";
import type { JsonValue } from "../types";

export interface SheetTabRef {
  sheetId: number;
  title: string;
  layout: SheetLayout["layout"];
}

export type GsheetsTabRef = SheetTabRef & SheetLayout;

export interface GsheetsSourceSummary {
  spreadsheetId: string;
  spreadsheetTitle: string;
  tabs: SheetTabRef[];
}

/** Matches tabs by sheet id so renames don't count as missing. */
export function findMissingTab(
  tabs: readonly SheetTabRef[],
  spreadsheet: Pick<SpreadsheetMeta, "title" | "sheets">
): { tab: SheetTabRef; message: string } | undefined {
  const present = new Set(spreadsheet.sheets.map((t) => t.sheetId));
  const tab = tabs.find((t) => !present.has(t.sheetId));
  return tab && { tab, message: `The tab "${tab.title}" no longer exists in "${spreadsheet.title}".` };
}

/** The `gsheets` layer `sourceRef`: ids, names and layout only, never a token. */
export interface GsheetsSourceRef {
  spreadsheetId: string;
  spreadsheetTitle: string;
  tabs: GsheetsTabRef[];
  fetchedAt: string;
}

export interface ImportSheetTabsArgs {
  spreadsheet: SpreadsheetMeta;
  sheetIds: readonly number[];
  now?: number;
  signal?: AbortSignal;
  /** Reused layer ids by sheet id so refresh preserves layer identity. */
  layerIds?: ReadonlyMap<number, string>;
}

export function gsheetsLayerLabel(spreadsheetTitle: string, tabTitle: string): string {
  return `Google Sheets: ${spreadsheetTitle} › ${tabTitle}`;
}

function tabRefJson(tab: GsheetsTabRef): JsonValue {
  const out: { [key: string]: JsonValue } = { sheetId: tab.sheetId, title: tab.title, layout: tab.layout };
  if (tab.headerRowIndex !== undefined) out.headerRowIndex = tab.headerRowIndex;
  if (tab.sampleColumnIndex !== undefined) out.sampleColumnIndex = tab.sampleColumnIndex;
  return out;
}

function sourceRefJson(ref: GsheetsSourceRef): JsonValue {
  return {
    spreadsheetId: ref.spreadsheetId,
    spreadsheetTitle: ref.spreadsheetTitle,
    tabs: ref.tabs.map(tabRefJson),
    fetchedAt: ref.fetchedAt,
  };
}

export async function importSheetTabs(deps: GoogleRestDeps, args: ImportSheetTabsArgs): Promise<SampleSheetLayer[]> {
  const { spreadsheet } = args;
  const wanted = new Set(args.sheetIds);
  const tabs: SheetTab[] = spreadsheet.sheets.filter((t) => wanted.has(t.sheetId));
  if (tabs.length === 0) return [];
  const ranges = await batchGetValues(
    deps,
    spreadsheet.spreadsheetId,
    tabs.map((t) => sheetRangeForTab(t.title)),
    { signal: args.signal }
  );
  const now = args.now ?? Date.now();
  const fetchedAt = new Date(now).toISOString();
  return tabs.map((tab, i) => {
    const cells = ranges[i]!.values;
    const tabRef: GsheetsTabRef = { sheetId: tab.sheetId, title: tab.title, ...describeSheetLayout(cells) };
    return {
      id: args.layerIds?.get(tab.sheetId) ?? newLayerId(),
      kind: "gsheets",
      label: gsheetsLayerLabel(spreadsheet.title, tab.title),
      externalIds: [spreadsheet.spreadsheetId],
      fetchedAt: now,
      rows: parseSampleSheetRows(cells, { fallbackPlateName: tab.title }),
      rowOrder: false,
      sourceRef: sourceRefJson({
        spreadsheetId: spreadsheet.spreadsheetId,
        spreadsheetTitle: spreadsheet.title,
        tabs: [tabRef],
        fetchedAt,
      }),
    } satisfies SampleSheetLayer;
  });
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function readGsheetsSourceRef(value: JsonValue | undefined): GsheetsSourceSummary | null {
  if (!isRecord(value) || typeof value.spreadsheetId !== "string" || !Array.isArray(value.tabs)) return null;
  const tabs: SheetTabRef[] = [];
  for (const t of value.tabs) {
    if (!isRecord(t) || typeof t.sheetId !== "number") return null;
    tabs.push({
      sheetId: t.sheetId,
      title: typeof t.title === "string" ? t.title : String(t.sheetId),
      layout: t.layout === "grid" ? "grid" : "long",
    });
  }
  const spreadsheetTitle = typeof value.spreadsheetTitle === "string" ? value.spreadsheetTitle : value.spreadsheetId;
  return { spreadsheetId: value.spreadsheetId, spreadsheetTitle, tabs };
}

/** Re-reads tabs by sheet id (survives renames) and preserves the layer's id. */
export async function refreshSheetLayer(
  deps: GoogleRestDeps,
  layer: SampleSheetLayer,
  opts: { now?: number; signal?: AbortSignal } = {}
): Promise<SampleSheetLayer[]> {
  const ref = readGsheetsSourceRef(layer.sourceRef);
  if (!ref) throw new Error(`"${layer.label}" isn't linked to a Google Sheet, so it can't be refreshed.`);
  const spreadsheet = await getSpreadsheet(deps, ref.spreadsheetId, { signal: opts.signal });
  const missing = findMissingTab(ref.tabs, spreadsheet);
  if (missing) throw new Error(`${missing.message} Remove this layer or import another tab.`);
  const layerIds = new Map(ref.tabs.slice(0, 1).map((t) => [t.sheetId, layer.id] as const));
  return importSheetTabs(deps, {
    spreadsheet,
    sheetIds: ref.tabs.map((t) => t.sheetId),
    now: opts.now,
    signal: opts.signal,
    layerIds,
  });
}
