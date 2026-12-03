/**
 * Run-level QC write-back: finds the Google Sheets tabs a run's sample sheet came from, re-reads
 * them, and plans the write for each spreadsheet. Network goes through injected REST deps.
 */
import { readGsheetsSourceRef } from "../../sampleSheet/gsheetsLayers";
import type { RunRecord } from "../../types";
import { batchGetValues, getSpreadsheet, sheetRangeForTab, type GoogleRestDeps } from "./rest/sheets";
import {
  planSheetWriteBack,
  TWAIN_QC_TAB,
  type WriteBackPlan,
  type WriteBackSample,
  type WriteBackTab,
} from "./writeBack";

type SourceTab = { sheetId: number; title: string; layout: WriteBackTab["layout"] };

interface SheetsSource {
  spreadsheetId: string;
  spreadsheetTitle: string;
  tabs: SourceTab[];
}

/** The run's `gsheets` sample-sheet sources, one per spreadsheet, tabs de-duplicated by sheet id. */
export function sheetsSourcesOf(run: RunRecord): SheetsSource[] {
  const bySpreadsheet = new Map<string, SheetsSource>();
  for (const entry of run.sampleSheetSources ?? []) {
    if (entry.kind !== "gsheets") continue;
    const ref = readGsheetsSourceRef(entry.sourceRef);
    if (!ref) continue;
    const source = bySpreadsheet.get(ref.spreadsheetId) ?? { ...ref, tabs: [] };
    for (const tab of ref.tabs) {
      if (!source.tabs.some((t) => t.sheetId === tab.sheetId)) source.tabs.push(tab);
    }
    bySpreadsheet.set(ref.spreadsheetId, source);
  }
  return [...bySpreadsheet.values()].filter((s) => s.tabs.length > 0);
}

export function hasSheetsSource(run: RunRecord): boolean {
  return sheetsSourcesOf(run).length > 0;
}

export interface SpreadsheetWriteBack {
  spreadsheetId: string;
  spreadsheetTitle: string;
  plan: WriteBackPlan;
}

export interface PrepareWriteBackArgs {
  run: RunRecord;
  /** The run's QC rows under the active profile. */
  samples: WriteBackSample[];
  now: number;
  signal?: AbortSignal;
}

async function prepareOne(
  deps: GoogleRestDeps,
  source: SheetsSource,
  args: PrepareWriteBackArgs
): Promise<SpreadsheetWriteBack> {
  const opts = { signal: args.signal };
  const meta = await getSpreadsheet(deps, source.spreadsheetId, opts);
  const result = (plan: WriteBackPlan): SpreadsheetWriteBack => ({
    spreadsheetId: source.spreadsheetId,
    spreadsheetTitle: meta.title,
    plan,
  });

  const live = new Map(meta.sheets.map((t) => [t.sheetId, t] as const));
  const missing = source.tabs.find((t) => !live.has(t.sheetId));
  if (missing) {
    return result({
      kind: "refused",
      reason: `The tab "${missing.title}" no longer exists in "${meta.title}", so twain can't find its rows.`,
    });
  }
  const tabs = source.tabs.map((t) => ({ ...t, live: live.get(t.sheetId)! }));
  const qcMeta = tabs.some((t) => t.layout === "grid") ? meta.sheets.find((t) => t.title === TWAIN_QC_TAB) : undefined;
  const titles = [...tabs.map((t) => t.live.title), ...(qcMeta ? [qcMeta.title] : [])];
  const values = await batchGetValues(deps, source.spreadsheetId, titles.map(sheetRangeForTab), opts);

  const plan = planSheetWriteBack({
    tabs: tabs.map((t, i) => ({
      sheetId: t.sheetId,
      title: t.live.title,
      layout: t.layout,
      cells: values[i]!.values,
      grid: { rowCount: t.live.rowCount, columnCount: t.live.columnCount },
    })),
    qcTab: qcMeta
      ? {
          sheetId: qcMeta.sheetId,
          cells: values[tabs.length]!.values,
          grid: { rowCount: qcMeta.rowCount, columnCount: qcMeta.columnCount },
        }
      : null,
    samples: args.samples,
    runName: args.run.name,
    updatedAt: new Date(args.now).toISOString(),
  });
  return result(plan);
}

/** Re-reads every source spreadsheet and plans its write-back, one plan per spreadsheet. */
export async function prepareRunWriteBack(deps: GoogleRestDeps, args: PrepareWriteBackArgs): Promise<SpreadsheetWriteBack[]> {
  const out: SpreadsheetWriteBack[] = [];
  for (const source of sheetsSourcesOf(args.run)) out.push(await prepareOne(deps, source, args));
  return out;
}
