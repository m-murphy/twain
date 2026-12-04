import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleApiError } from "../src/lib/google/errors";
import { batchGetValues, getSpreadsheet, sheetRangeForTab } from "../src/lib/google/rest/sheets";
import { splitSampleSheetText } from "../src/lib/sampleSheet";
import { layersToSourceRefs, mergeLayers } from "../src/lib/sampleSheetMerge";
import { importSheetTabs, refreshSheetLayer } from "../src/sampleSheet/gsheetsLayers";
import gsheets, { defaultSelectedTabs } from "../src/sampleSheet/producers/gsheets";
import { sampleSheetTextToLayer } from "../src/sampleSheet/textLayer";

const noSleep = { sleep: async () => {}, random: () => 0 };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

// ---------------------------------------------------------------------------
// Sheets REST client (metadata + batchGet)
// ---------------------------------------------------------------------------

interface Recorded {
  url: URL;
  method: string;
  auth: string | null;
}

function fakeSheetsFetch(respond: (url: URL) => Response) {
  const calls: Recorded[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, method: init?.method ?? "GET", auth: new Headers(init?.headers).get("Authorization") });
    return respond(url);
  };
  return {
    deps: { fetch: fetch as typeof globalThis.fetch, getToken: async () => "tok-sheets", retry: noSleep },
    calls,
  };
}

describe("Sheets spreadsheet metadata", () => {
  it("requests the title and tab properties and returns tabs in sheet order", async () => {
    const { deps, calls } = fakeSheetsFetch(() =>
      json({
        spreadsheetId: "ss1",
        properties: { title: "Zanzibar 2026" },
        sheets: [
          { properties: { sheetId: 7, title: "qPCR", index: 1, gridProperties: { rowCount: 120, columnCount: 6 } } },
          { properties: { sheetId: 0, title: "Plate map", index: 0, gridProperties: { rowCount: 1000, columnCount: 26 } } },
        ],
      })
    );
    const meta = await getSpreadsheet(deps, "ss1");
    expect(meta).toEqual({
      spreadsheetId: "ss1",
      title: "Zanzibar 2026",
      sheets: [
        { sheetId: 0, title: "Plate map", index: 0, rowCount: 1000, columnCount: 26 },
        { sheetId: 7, title: "qPCR", index: 1, rowCount: 120, columnCount: 6 },
      ],
    });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.method).toBe("GET");
    expect(call!.auth).toBe("Bearer tok-sheets");
    expect(`${call!.url.origin}${call!.url.pathname}`).toBe("https://sheets.googleapis.com/v4/spreadsheets/ss1");
    expect(call!.url.searchParams.get("fields")).toBe(
      "spreadsheetId,properties.title,sheets.properties(sheetId,title,index,gridProperties(rowCount,columnCount))"
    );
  });

  it("maps a missing spreadsheet to a not_found error naming the operation", async () => {
    const { deps } = fakeSheetsFetch(() => json({ error: { code: 404 } }, 404));
    const err = await getSpreadsheet(deps, "gone").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).toMatchObject({ kind: "not_found", status: 404 });
    expect((err as Error).message).toMatch(/^Couldn't read the spreadsheet/);
  });

  it("maps a 403 to forbidden and a malformed body to a server error", async () => {
    await expect(getSpreadsheet(fakeSheetsFetch(() => json({}, 403)).deps, "x")).rejects.toMatchObject({ kind: "forbidden" });
    await expect(getSpreadsheet(fakeSheetsFetch(() => new Response("<html>", { status: 200 })).deps, "x")).rejects.toMatchObject({
      kind: "server",
    });
    await expect(getSpreadsheet(fakeSheetsFetch(() => json({ sheets: "nope" })).deps, "x")).rejects.toMatchObject({ kind: "server" });
  });
});

describe("Sheets values batchGet", () => {
  it("requests every tab as a quoted range with FORMATTED_VALUE and row-major values", async () => {
    const { deps, calls } = fakeSheetsFetch(() =>
      json({
        spreadsheetId: "ss1",
        valueRanges: [
          { range: "'Plate map'!A1:Z1000", values: [["", "1", "2"], ["A", "ZNZ_101"]] },
          { range: "'Bob''s qPCR'!A1:F120", values: [["sample", "density"], ["ZNZ_101", "12,500"]] },
        ],
      })
    );
    const ranges = await batchGetValues(deps, "ss1", ["Plate map", "Bob's qPCR"].map(sheetRangeForTab));
    expect(ranges).toEqual([
      { range: "'Plate map'!A1:Z1000", values: [["", "1", "2"], ["A", "ZNZ_101"]] },
      { range: "'Bob''s qPCR'!A1:F120", values: [["sample", "density"], ["ZNZ_101", "12,500"]] },
    ]);
    const [call] = calls;
    expect(`${call!.url.origin}${call!.url.pathname}`).toBe("https://sheets.googleapis.com/v4/spreadsheets/ss1/values:batchGet");
    expect(call!.url.searchParams.getAll("ranges")).toEqual(["'Plate map'", "'Bob''s qPCR'"]);
    expect(call!.url.searchParams.get("valueRenderOption")).toBe("FORMATTED_VALUE");
    expect(call!.url.searchParams.get("majorDimension")).toBe("ROWS");
  });

  it("returns an empty grid for a blank tab and stringifies stray non-string cells", async () => {
    const { deps } = fakeSheetsFetch(() =>
      json({ valueRanges: [{ range: "'Empty'!A1:Z1000" }, { range: "'N'!A1:B2", values: [["x", 5, true, null]] }] })
    );
    expect(await batchGetValues(deps, "ss1", ["'Empty'", "'N'"])).toEqual([
      { range: "'Empty'!A1:Z1000", values: [] },
      { range: "'N'!A1:B2", values: [["x", "5", "TRUE", ""]] },
    ]);
  });

  it("maps errors with the operation name and refuses a short response", async () => {
    const err = await batchGetValues(fakeSheetsFetch(() => json({}, 401)).deps, "ss1", ["'A'"]).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "unauthorized", status: 401 });
    expect((err as Error).message).toMatch(/^Couldn't read the sheet tabs/);
    await expect(batchGetValues(fakeSheetsFetch(() => json({ valueRanges: [] })).deps, "ss1", ["'A'"])).rejects.toMatchObject({
      kind: "server",
    });
  });
});

// ---------------------------------------------------------------------------
// Sample-sheet import & refresh
// ---------------------------------------------------------------------------

interface FixtureTab {
  sheetId: number;
  title: string;
  values: string[][];
}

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
    retry: noSleep,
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
      expect.objectContaining({
        kind: "gsheets",
        label: "Google Sheets: Zanzibar 2026 › Plate map",
        externalIds: ["ss1"],
        rowsMatched: 3,
        fetchedAt: NOW,
      }),
      expect.objectContaining({ kind: "gsheets", label: "Google Sheets: Zanzibar 2026 › qPCR", rowsMatched: 1 }),
    ]);
    expect(sources[1]!.sourceRef).toMatchObject({ spreadsheetId: "ss1", tabs: [{ sheetId: 9, title: "qPCR" }] });
    expect(JSON.stringify(sources)).not.toContain("SECRET-TOKEN");
    expect(merge.metaBySample["ZNZ_101_S1_L001"]?.density).toBe(12500);
  });
});

// ---------------------------------------------------------------------------
// Producer availability & tab picker defaults
// ---------------------------------------------------------------------------

describe("Google Sheets sample-sheet producer", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_GOOGLE_CLIENT_ID", "");
    vi.stubEnv("VITE_GOOGLE_API_KEY", "");
    vi.stubEnv("VITE_GOOGLE_PROJECT_NUMBER", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is available only when the Google env config is complete", () => {
    expect(gsheets.available()).toBe(false);
    vi.stubEnv("VITE_GOOGLE_CLIENT_ID", "id.apps.googleusercontent.com");
    vi.stubEnv("VITE_GOOGLE_API_KEY", "key");
    vi.stubEnv("VITE_GOOGLE_PROJECT_NUMBER", "123");
    expect(gsheets.available()).toBe(true);
  });

  it("selects the first tab by default, however many tabs there are", () => {
    const tab = (sheetId: number, title: string) => ({ sheetId, title, index: sheetId, rowCount: 10, columnCount: 4 });
    expect([...defaultSelectedTabs([tab(7, "Plate"), tab(3, "qPCR"), tab(9, "Notes")])]).toEqual([7]);
    expect([...defaultSelectedTabs([tab(5, "Only")])]).toEqual([5]);
    expect([...defaultSelectedTabs([])]).toEqual([]);
  });
});
