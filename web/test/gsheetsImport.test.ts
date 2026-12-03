import { describe, expect, it } from "vitest";
import { getSpreadsheet } from "../src/lib/google/rest/sheets";
import { splitSampleSheetText } from "../src/lib/sampleSheet";
import { layersToSourceRefs, mergeLayers } from "../src/lib/sampleSheetMerge";
import { importSheetTabs, refreshSheetLayer } from "../src/sampleSheet/gsheetsLayers";
import { sampleSheetTextToLayer } from "../src/sampleSheet/textLayer";

interface FixtureTab {
  sheetId: number;
  title: string;
  /** Displayed values, as Sheets returns them with FORMATTED_VALUE (trailing blanks trimmed). */
  values: string[][];
}

/** A fake Sheets API backed by an editable in-memory workbook. */
function fakeWorkbook(spreadsheetId: string, title: string, tabs: FixtureTab[]) {
  const book = { title, tabs };
  const requests: string[] = [];
  const unquote = (r: string) => r.slice(1, -1).replace(/''/g, "'");
  const fetch = async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    if (url.pathname === `/v4/spreadsheets/${spreadsheetId}`) {
      return Response.json({
        spreadsheetId,
        properties: { title: book.title },
        sheets: book.tabs.map((t, index) => ({
          properties: { sheetId: t.sheetId, title: t.title, index, gridProperties: { rowCount: 1000, columnCount: 26 } },
        })),
      });
    }
    if (url.pathname === `/v4/spreadsheets/${spreadsheetId}/values:batchGet`) {
      expect(url.searchParams.get("valueRenderOption")).toBe("FORMATTED_VALUE");
      const valueRanges = url.searchParams.getAll("ranges").map((r) => {
        const tab = book.tabs.find((t) => t.title === unquote(r));
        return { range: `${r}!A1:Z1000`, ...(tab && tab.values.length > 0 ? { values: tab.values } : {}) };
      });
      return Response.json({ spreadsheetId, valueRanges });
    }
    return new Response("{}", { status: 404 });
  };
  const deps = {
    fetch: fetch as typeof globalThis.fetch,
    getToken: async () => "ya29.SECRET-TOKEN",
    retry: { sleep: async () => {}, random: () => 0 },
  };
  return { deps, book, requests };
}

const LONG_TSV = [
  "sample\tplate\twell\trole\tdensity",
  "ZNZ_101\tP1\tA1\t\t1200",
  "ZNZ_102\tP1\tA2\t3D7\t",
  "NTC\tP1\tH12\tNTC\t",
].join("\n");

const GRID: string[][] = [
  ["Plate 3 — 2026-11-20"],
  [],
  ["", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"],
  ["A", "ZNZ_101", "ZNZ_102"],
  ["B"],
  ["C"],
  ["D"],
  ["E"],
  ["F"],
  ["G"],
  ["H", "", "", "", "", "", "", "", "", "", "", "", "NTC"],
];

const STAGED = ["ZNZ_101_S1_L001", "ZNZ_102_S2_L001", "NTC_S3_L001"];
const NOW = 1_764_000_000_000;

describe("Google Sheets sample-sheet import", () => {
  it("merges a long-format tab exactly like the same data uploaded as TSV", async () => {
    const wb = fakeWorkbook("ss1", "Zanzibar 2026", [{ sheetId: 3, title: "Samples", values: splitSampleSheetText(LONG_TSV) }]);
    const spreadsheet = await getSpreadsheet(wb.deps, "ss1");
    const layers = await importSheetTabs(wb.deps, { spreadsheet, sheetIds: [3], now: NOW });
    const fromSheets = mergeLayers(layers, STAGED);
    const fromTsv = mergeLayers([sampleSheetTextToLayer(LONG_TSV, "samples.tsv")], STAGED);
    expect(fromSheets.metaBySample).toEqual(fromTsv.metaBySample);
    expect(fromSheets.unmatchedSamples).toEqual([]);
  });

  it("adds one layer per tab in tab order, labelled and referenced for the run record", async () => {
    const wb = fakeWorkbook("ss1", "Zanzibar 2026", [
      { sheetId: 0, title: "Plate map", values: GRID },
      { sheetId: 9, title: "qPCR", values: [["Sample ID", "Well", "Parasitemia"], ["ZNZ_101", "B7", "12,500"]] },
    ]);
    const spreadsheet = await getSpreadsheet(wb.deps, "ss1");
    const layers = await importSheetTabs(wb.deps, { spreadsheet, sheetIds: [9, 0], now: NOW });

    expect(layers.map((l) => l.label)).toEqual(["Google Sheets: Zanzibar 2026 › Plate map", "Google Sheets: Zanzibar 2026 › qPCR"]);
    expect(layers[0]).toMatchObject({ kind: "gsheets", externalIds: ["ss1"], fetchedAt: NOW, rowOrder: false });
    expect(layers[0]!.sourceRef).toEqual({
      spreadsheetId: "ss1",
      spreadsheetTitle: "Zanzibar 2026",
      tabs: [{ sheetId: 0, title: "Plate map", layout: "grid" }],
      fetchedAt: new Date(NOW).toISOString(),
    });
    expect(layers[1]!.sourceRef).toMatchObject({
      tabs: [{ sheetId: 9, title: "qPCR", layout: "long", headerRowIndex: 0, sampleColumnIndex: 0 }],
    });
  });

  it("merges grid wells with qPCR densities and reports the conflicting well", async () => {
    const wb = fakeWorkbook("ss1", "Zanzibar 2026", [
      { sheetId: 0, title: "Plate map", values: GRID },
      { sheetId: 9, title: "qPCR", values: [["Sample ID", "Well", "Parasitemia"], ["ZNZ_101", "B7", "12,500"]] },
    ]);
    const spreadsheet = await getSpreadsheet(wb.deps, "ss1");
    const [grid, qpcr] = await importSheetTabs(wb.deps, { spreadsheet, sheetIds: [0, 9], now: NOW });
    const merge = mergeLayers([grid!, qpcr!], STAGED);

    expect(merge.metaBySample["ZNZ_101_S1_L001"]).toMatchObject({ plate: "Plate 3 — 2026-11-20", well: "A1", density: 12500 });
    expect(merge.metaBySample["NTC_S3_L001"]).toMatchObject({ well: "H12", role: "neg" });
    expect(merge.provenance["ZNZ_101_S1_L001"]).toMatchObject({ well: grid!.id, density: qpcr!.id });
    expect(merge.conflicts).toEqual([
      expect.objectContaining({ sample: "ZNZ_101_S1_L001", field: "well", winner: expect.objectContaining({ value: "A1" }) }),
    ]);
  });

  it("names unlabelled grid plates after the tab", async () => {
    const wb = fakeWorkbook("ss1", "Book", [{ sheetId: 4, title: "Plate 7", values: GRID.slice(2) }]);
    const spreadsheet = await getSpreadsheet(wb.deps, "ss1");
    const [layer] = await importSheetTabs(wb.deps, { spreadsheet, sheetIds: [4], now: NOW });
    expect(layer!.rows[0]).toEqual({ sample: "ZNZ_101", plate: "Plate 7", well: "A1" });
  });

  it("reads displayed values: formatted numbers count, NA, <LOD and blanks are absent", async () => {
    const wb = fakeWorkbook("ss1", "Book", [
      {
        sheetId: 1,
        title: "qPCR",
        values: [
          ["qPCR run 2026-11-21"],
          ["sample", "density"],
          ["ZNZ_101", "1,234.50"],
          ["ZNZ_102", "NA"],
          ["NTC_1", "<LOD"],
          ["ZNZ_103", ""],
          ["ZNZ_104"],
        ],
      },
    ]);
    const spreadsheet = await getSpreadsheet(wb.deps, "ss1");
    const [layer] = await importSheetTabs(wb.deps, { spreadsheet, sheetIds: [1], now: NOW });
    expect(layer!.rows).toEqual([
      { sample: "ZNZ_101", density: 1234.5 },
      { sample: "ZNZ_102" },
      { sample: "NTC_1" },
      { sample: "ZNZ_103" },
      { sample: "ZNZ_104" },
    ]);
    expect(layer!.sourceRef).toMatchObject({ tabs: [{ layout: "long", headerRowIndex: 1, sampleColumnIndex: 0 }] });
  });

  it("refresh re-reads the same tab by sheet id, keeping the layer id, after edits and a rename", async () => {
    const wb = fakeWorkbook("ss1", "Zanzibar 2026", [
      { sheetId: 0, title: "Plate map", values: GRID },
      { sheetId: 9, title: "qPCR", values: [["sample", "density"], ["ZNZ_101", "100"]] },
    ]);
    const spreadsheet = await getSpreadsheet(wb.deps, "ss1");
    const [, qpcr] = await importSheetTabs(wb.deps, { spreadsheet, sheetIds: [0, 9], now: NOW });

    wb.book.tabs[1] = { sheetId: 9, title: "qPCR (final)", values: [["sample", "density"], ["ZNZ_101", "250"]] };
    const refreshed = await refreshSheetLayer(wb.deps, qpcr!, { now: NOW + 60_000 });

    expect(refreshed).toHaveLength(1);
    expect(refreshed[0]).toMatchObject({
      id: qpcr!.id,
      label: "Google Sheets: Zanzibar 2026 › qPCR (final)",
      fetchedAt: NOW + 60_000,
      rows: [{ sample: "ZNZ_101", density: 250 }],
    });
    expect(mergeLayers(refreshed, STAGED).metaBySample["ZNZ_101_S1_L001"]?.density).toBe(250);
  });

  it("refresh fails with a clear message when the tab was deleted", async () => {
    const wb = fakeWorkbook("ss1", "Zanzibar 2026", [{ sheetId: 9, title: "qPCR", values: [["sample"], ["ZNZ_101"]] }]);
    const spreadsheet = await getSpreadsheet(wb.deps, "ss1");
    const [qpcr] = await importSheetTabs(wb.deps, { spreadsheet, sheetIds: [9], now: NOW });
    wb.book.tabs = [];
    await expect(refreshSheetLayer(wb.deps, qpcr!)).rejects.toThrow(/tab "qPCR" no longer exists in "Zanzibar 2026"/i);
  });

  it("refuses to refresh a layer that carries no Sheets reference", async () => {
    const wb = fakeWorkbook("ss1", "Book", []);
    const layer = sampleSheetTextToLayer("sample\nS1\n", "x.tsv");
    await expect(refreshSheetLayer(wb.deps, layer)).rejects.toThrow(/isn't linked to a Google Sheet/);
  });

  it("persists the gsheets sourceRef on the run's sample-sheet sources without the token", async () => {
    const wb = fakeWorkbook("ss1", "Zanzibar 2026", [
      { sheetId: 0, title: "Plate map", values: GRID },
      { sheetId: 9, title: "qPCR", values: [["sample", "density"], ["ZNZ_101", "12,500"]] },
    ]);
    const spreadsheet = await getSpreadsheet(wb.deps, "ss1");
    const layers = await importSheetTabs(wb.deps, { spreadsheet, sheetIds: [0, 9], now: NOW });
    const merge = mergeLayers(layers, STAGED);
    const sources = layersToSourceRefs(layers, merge);

    expect(sources).toEqual([
      expect.objectContaining({ kind: "gsheets", label: "Google Sheets: Zanzibar 2026 › Plate map", externalIds: ["ss1"], rowsMatched: 3, fetchedAt: NOW }),
      expect.objectContaining({ kind: "gsheets", label: "Google Sheets: Zanzibar 2026 › qPCR", rowsMatched: 1 }),
    ]);
    expect(sources[1]!.sourceRef).toMatchObject({ spreadsheetId: "ss1", tabs: [{ sheetId: 9, title: "qPCR" }] });
    expect(JSON.stringify(sources)).not.toContain("SECRET-TOKEN");
    expect(merge.metaBySample["ZNZ_101_S1_L001"]?.density).toBe(12500);
  });
});
