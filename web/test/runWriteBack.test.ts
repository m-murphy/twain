import { describe, expect, it } from "vitest";
import { hasSheetsSource, prepareRunWriteBack } from "../src/lib/google/runWriteBack";
import type { SampleSheetSourceRef } from "../src/types";
import { fixtureRun } from "./fixtures/exportRun";

function gsheetsSource(tabs: { sheetId: number; title: string; layout: "long" | "grid" }[]): SampleSheetSourceRef {
  return {
    kind: "gsheets",
    label: "Google Sheets: Field 2026 › Samples",
    externalIds: ["ss1"],
    rowsMatched: 2,
    sourceRef: { spreadsheetId: "ss1", spreadsheetTitle: "Field 2026", tabs, fetchedAt: "2026-11-30T00:00:00.000Z" },
  };
}

function fakeSheets(meta: unknown, valuesByRange: Record<string, string[][]>) {
  const requested: string[][] = [];
  const fetch = async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/values:batchGet")) {
      const ranges = url.searchParams.getAll("ranges");
      requested.push(ranges);
      return new Response(JSON.stringify({ valueRanges: ranges.map((r) => ({ range: r, values: valuesByRange[r] ?? [] })) }));
    }
    return new Response(JSON.stringify(meta));
  };
  return {
    deps: { fetch: fetch as typeof globalThis.fetch, getToken: async () => "tok", retry: { sleep: async () => {}, random: () => 0 } },
    requested,
  };
}

const samples = [
  { sample: "S01", status: "pass" as const, lociCalled: 20, lociTotal: 24, medianDepth: 300 },
  { sample: "S02", status: "warn" as const, lociCalled: 15, lociTotal: 24, medianDepth: 90 },
];

describe("run write-back availability", () => {
  it("needs a gsheets entry in the run's sample-sheet sources", () => {
    expect(hasSheetsSource(fixtureRun())).toBe(false);
    expect(hasSheetsSource(fixtureRun({ sampleSheetSources: [{ kind: "upload", label: "plate.csv", rowsMatched: 2 }] }))).toBe(false);
    expect(hasSheetsSource(fixtureRun({ sampleSheetSources: [gsheetsSource([{ sheetId: 0, title: "Samples", layout: "long" }])] }))).toBe(
      true
    );
  });
});

describe("preparing a run write-back", () => {
  it("re-reads the source tab by sheet id (renamed tabs still resolve) and plans against fresh rows", async () => {
    const meta = {
      spreadsheetId: "ss1",
      properties: { title: "Field 2026" },
      sheets: [{ properties: { sheetId: 4, title: "Samples (final)", index: 0, gridProperties: { rowCount: 50, columnCount: 2 } } }],
    };
    const { deps, requested } = fakeSheets(meta, {
      "'Samples (final)'": [
        ["Sample", "Well"],
        ["S02", "A2"],
        ["S01", "A1"],
      ],
    });
    const run = fixtureRun({ name: "Run 4", sampleSheetSources: [gsheetsSource([{ sheetId: 4, title: "Samples", layout: "long" }])] });
    const [prepared, ...rest] = await prepareRunWriteBack(deps, { run, samples, now: Date.parse("2026-12-03T10:00:00Z") });
    expect(rest).toEqual([]);
    expect(requested).toEqual([["'Samples (final)'"]]);
    expect(prepared).toMatchObject({ spreadsheetId: "ss1", spreadsheetTitle: "Field 2026" });
    if (prepared!.plan.kind !== "ready") throw new Error(prepared!.plan.reason);
    const rows = prepared!.plan.cellUpdates.filter((u) => u.sample).map((u) => [u.a1Range, u.sample]);
    expect(rows).toEqual([
      ["'Samples (final)'!C2:H2", "S02"],
      ["'Samples (final)'!C3:H3", "S01"],
    ]);
    expect(prepared!.plan.cellUpdates[1]!.values[0]).toEqual(["warn", "", "15/24", 90, "Run 4", "2026-12-03T10:00:00.000Z"]);
  });

  it("reads an existing twain_qc tab for grid sources", async () => {
    const meta = {
      spreadsheetId: "ss1",
      properties: { title: "Field 2026" },
      sheets: [
        { properties: { sheetId: 1, title: "Plate", index: 0, gridProperties: { rowCount: 9, columnCount: 13 } } },
        { properties: { sheetId: 8, title: "twain_qc", index: 1, gridProperties: { rowCount: 100, columnCount: 7 } } },
      ],
    };
    const { deps, requested } = fakeSheets(meta, { "'twain_qc'": [["twain_run", "sample"]] });
    const run = fixtureRun({ name: "Run 4", sampleSheetSources: [gsheetsSource([{ sheetId: 1, title: "Plate", layout: "grid" }])] });
    const [prepared] = await prepareRunWriteBack(deps, { run, samples, now: 0 });
    expect(requested).toEqual([["'Plate'", "'twain_qc'"]]);
    if (prepared!.plan.kind !== "ready") throw new Error(prepared!.plan.reason);
    expect(prepared!.plan.addQcTab).toBeNull();
    expect(prepared!.plan.cellUpdates.map((u) => u.a1Range)).toEqual([
      "'twain_qc'!C1:G1",
      "'twain_qc'!A2:G2",
      "'twain_qc'!A3:G3",
    ]);
  });

  it("refuses when a source tab was deleted", async () => {
    const meta = { spreadsheetId: "ss1", properties: { title: "Field 2026" }, sheets: [] };
    const { deps } = fakeSheets(meta, {});
    const run = fixtureRun({ sampleSheetSources: [gsheetsSource([{ sheetId: 4, title: "Samples", layout: "long" }])] });
    const [prepared] = await prepareRunWriteBack(deps, { run, samples, now: 0 });
    expect(prepared!.plan).toEqual({ kind: "refused", reason: expect.stringMatching(/"Samples" no longer exists/) });
  });
});
