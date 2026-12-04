import { describe, expect, it } from "vitest";
import { hasSheetsSource, prepareRunWriteBack } from "../src/lib/google/runWriteBack";
import {
  describeGridResize,
  planSheetWriteBack,
  type ReadyWriteBackPlan,
  type WriteBackInput,
  type WriteBackSample,
} from "../src/lib/google/writeBack";
import { applySheetWriteBack } from "../src/lib/google/writeBackApply";
import type { SampleSheetSourceRef } from "../src/types";
import { fixtureRun } from "./fixtures/exportRun";

const UPDATED = "2026-12-03T10:00:00.000Z";
const noSleep = { sleep: async () => {}, random: () => 0 };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function sample(sampleId: string, status: WriteBackSample["status"], extra: Partial<WriteBackSample> = {}): WriteBackSample {
  return { sample: sampleId, status, statusReason: undefined, lociCalled: 20, lociTotal: 24, medianDepth: 310, ...extra };
}

interface Recorded {
  url: URL;
  method: string;
  body: unknown;
}

function fakeFetch(respond: (call: Recorded) => Response) {
  const calls: Recorded[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Recorded = {
      url: new URL(String(input)),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return respond(call);
  };
  return {
    deps: { fetch: fetch as typeof globalThis.fetch, getToken: async () => "tok", retry: noSleep },
    calls,
  };
}

// ---------------------------------------------------------------------------
// Write-back planner
// ---------------------------------------------------------------------------

function planInput(overrides: Partial<WriteBackInput>): WriteBackInput {
  return {
    tabs: [],
    qcTab: null,
    samples: [],
    runName: "Zanzibar run 4",
    updatedAt: UPDATED,
    ...overrides,
  };
}

function wideLongSheet(width: number, ids: string[]): string[][] {
  const header = Array.from({ length: width }, (_, i) => `extra${i}`);
  header[0] = "Well";
  header[1] = "Sample";
  const rows = ids.map((id, r) => {
    const row = Array.from({ length: width }, () => "x");
    row[0] = `A${r + 1}`;
    row[1] = id;
    return row;
  });
  return [header, ...rows];
}

describe("write-back planner: long layout", () => {
  it("appends the twain_* columns after the last used column, past Z, with header and per-row ranges", () => {
    const plan = planSheetWriteBack(
      planInput({
        tabs: [
          {
            sheetId: 3,
            title: "Plate map",
            layout: "long",
            cells: wideLongSheet(27, ["S01", "S02"]),
            grid: { rowCount: 1000, columnCount: 27 },
          },
        ],
        samples: [sample("S01", "pass"), sample("S02", "fail", { statusReason: "low depth", lociCalled: 3, medianDepth: 12 })],
      })
    );
    expect(plan.kind).toBe("ready");
    if (plan.kind !== "ready") return;
    expect(plan.columnsToAdd).toEqual([
      { tab: "Plate map", header: "twain_status", column: "AB" },
      { tab: "Plate map", header: "twain_reason", column: "AC" },
      { tab: "Plate map", header: "twain_loci_called", column: "AD" },
      { tab: "Plate map", header: "twain_median_depth", column: "AE" },
      { tab: "Plate map", header: "twain_run", column: "AF" },
      { tab: "Plate map", header: "twain_updated", column: "AG" },
    ]);
    expect(plan.cellUpdates).toEqual([
      {
        a1Range: "'Plate map'!AB1:AG1",
        values: [["twain_status", "twain_reason", "twain_loci_called", "twain_median_depth", "twain_run", "twain_updated"]],
      },
      { a1Range: "'Plate map'!AB2:AG2", sample: "S01", values: [["pass", "", "20/24", 310, "Zanzibar run 4", UPDATED]] },
      { a1Range: "'Plate map'!AB3:AG3", sample: "S02", values: [["fail", "low depth", "3/24", 12, "Zanzibar run 4", UPDATED]] },
    ]);
    expect(plan.gridResizes).toEqual([{ sheetId: 3, tab: "Plate map", dimension: "COLUMNS", length: 6 }]);
    expect(plan.gridResizes.map(describeGridResize)).toEqual(['adds 6 columns to the end of "Plate map"']);
    expect(plan.unmatchedRunSamples).toEqual([]);
    expect(plan.unmatchedSheetRows).toEqual([]);
  });

  it("reuses existing twain_* columns on a re-run: no new columns, no header writes, non-contiguous columns split", () => {
    const cells = [
      ["Run sheet 2026"],
      [],
      ["Sample", "Plate", "twain_status", "Notes", "twain_reason", "twain_loci_called", "twain_median_depth", "twain_run", "twain_updated"],
      ["S01", "P1", "warn", "keep me", "old", "1/24", "5", "old run", "2026-01-01"],
    ];
    const plan = planSheetWriteBack(
      planInput({
        tabs: [{ sheetId: 0, title: "Samples", layout: "long", cells, grid: { rowCount: 100, columnCount: 9 } }],
        samples: [sample("S01", "pass")],
      })
    );
    expect(plan).toMatchObject({ kind: "ready", columnsToAdd: [], gridResizes: [] });
    if (plan.kind !== "ready") return;
    expect(plan.cellUpdates).toEqual([
      { a1Range: "'Samples'!C4:C4", sample: "S01", values: [["pass"]] },
      { a1Range: "'Samples'!E4:I4", sample: "S01", values: [["", "20/24", 310, "Zanzibar run 4", UPDATED]] },
    ]);
  });

  it("matches rows by sample ID after the sheet is re-sorted, fuzzily, and lists both kinds of unmatched", () => {
    const cells = [
      ["Sample", "Well"],
      ["s03", "C1"],
      ["Stray", "D1"],
      ["S01_S1", "A1"],
      ["", ""],
    ];
    const plan = planSheetWriteBack(
      planInput({
        tabs: [{ sheetId: 0, title: "Samples", layout: "long", cells, grid: { rowCount: 100, columnCount: 26 } }],
        samples: [sample("S01", "pass"), sample("S02", "warn"), sample("S03", "fail"), sample("Undetermined", "fail")],
      })
    );
    if (plan.kind !== "ready") throw new Error(plan.reason);
    const rows = plan.cellUpdates.filter((u) => u.sample).map((u) => [u.a1Range, u.sample, u.values[0]![0]]);
    expect(rows).toEqual([
      ["'Samples'!C2:H2", "S03", "fail"],
      ["'Samples'!C4:H4", "S01", "pass"],
    ]);
    expect(plan.rowsToUpdate).toBe(2);
    expect(plan.unmatchedRunSamples).toEqual(["S02"]);
    expect(plan.unmatchedSheetRows).toEqual([{ tab: "Samples", row: 3, sampleId: "Stray" }]);
  });

  it("refuses when the sample column header is gone", () => {
    const cells = [
      ["Specimen code", "Well", "Plate"],
      ["S01", "A1", "P1"],
    ];
    const plan = planSheetWriteBack(
      planInput({
        tabs: [{ sheetId: 0, title: "Samples", layout: "long", cells, grid: { rowCount: 100, columnCount: 26 } }],
        samples: [sample("S01", "pass")],
      })
    );
    expect(plan.kind).toBe("refused");
    if (plan.kind === "refused") expect(plan.reason).toMatch(/sample column in "Samples"/);
  });

  it("refuses when a tab imported as a sample list has no header at all now", () => {
    const plan = planSheetWriteBack(
      planInput({
        tabs: [{ sheetId: 0, title: "Samples", layout: "long", cells: [["S01", "12"]], grid: { rowCount: 10, columnCount: 2 } }],
        samples: [sample("S01", "pass")],
      })
    );
    expect(plan.kind).toBe("refused");
  });
});

function plateGrid(): string[][] {
  const head = ["", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"];
  const rows = "ABCDEFGH".split("").map((r) => [r, ...Array.from({ length: 12 }, (_, c) => (r === "A" && c < 2 ? `S0${c + 1}` : ""))]);
  return [head, ...rows];
}

describe("write-back planner: grid layout → twain_qc", () => {
  const gridTab = { sheetId: 5, title: "Plate 1", layout: "grid" as const, cells: plateGrid(), grid: { rowCount: 9, columnCount: 13 } };

  it("creates the twain_qc tab with a header and one row per run sample, never touching the grid tab", () => {
    const plan = planSheetWriteBack(
      planInput({ tabs: [gridTab], samples: [sample("S01", "pass"), sample("S02", "neg-ok"), sample("Undetermined", "fail")] })
    );
    if (plan.kind !== "ready") throw new Error(plan.reason);
    expect(plan.addQcTab).toEqual({ rowCount: 1000, columnCount: 26 });
    expect(plan.columnsToAdd).toEqual([]);
    expect(plan.cellUpdates).toEqual([
      {
        a1Range: "'twain_qc'!A1:G1",
        values: [["twain_run", "sample", "twain_status", "twain_reason", "twain_loci_called", "twain_median_depth", "twain_updated"]],
      },
      { a1Range: "'twain_qc'!A2:G2", sample: "S01", values: [["Zanzibar run 4", "S01", "pass", "", "20/24", 310, UPDATED]] },
      { a1Range: "'twain_qc'!A3:G3", sample: "S02", values: [["Zanzibar run 4", "S02", "neg-ok", "", "20/24", 310, UPDATED]] },
    ]);
    expect(plan.unmatchedRunSamples).toEqual([]);
  });

  it("upserts by (twain_run, sample): updates this run's rows in place, appends new ones, leaves other runs alone", () => {
    const header = ["twain_run", "sample", "twain_status", "twain_reason", "twain_loci_called", "twain_median_depth", "twain_updated"];
    const qcCells = [
      header,
      ["Older run", "S01", "fail", "", "1/24", "3", "2026-01-01"],
      ["Zanzibar run 4", "S02", "warn", "", "9/24", "40", "2026-11-01"],
    ];
    const plan = planSheetWriteBack(
      planInput({
        tabs: [gridTab],
        qcTab: { sheetId: 9, cells: qcCells, grid: { rowCount: 3, columnCount: 7 } },
        samples: [sample("S01", "pass"), sample("S02", "pass")],
      })
    );
    if (plan.kind !== "ready") throw new Error(plan.reason);
    expect(plan.addQcTab).toBeNull();
    expect(plan.rowsToUpdate).toBe(2);
    expect(plan.cellUpdates.map((u) => [u.a1Range, u.sample])).toEqual([
      ["'twain_qc'!A4:G4", "S01"],
      ["'twain_qc'!A3:G3", "S02"],
    ]);
    expect(plan.gridResizes).toEqual([{ sheetId: 9, tab: "twain_qc", dimension: "ROWS", length: 1 }]);
    expect(plan.gridResizes.map(describeGridResize)).toEqual(['adds 1 row to the end of "twain_qc"']);
  });
});

// ---------------------------------------------------------------------------
// Applying a write-back plan
// ---------------------------------------------------------------------------

interface ValuesBody {
  valueInputOption: string;
  data: { range: string; values: unknown[][] }[];
}

const isValuesCall = (c: Recorded) => c.url.pathname.endsWith("/values:batchUpdate");

function okValues(call: Recorded): Response {
  const body = call.body as ValuesBody;
  return json({ responses: body.data.map((d) => ({ updatedRange: d.range, updatedCells: d.values[0]!.length })) });
}

function longPlan(): ReadyWriteBackPlan {
  const cells = [
    ["Sample", "Well", "Notes"],
    ["S01", "A1", "keep"],
    ["S02", "A2", "keep"],
  ];
  const plan = planSheetWriteBack({
    tabs: [{ sheetId: 0, title: "Samples", layout: "long", cells, grid: { rowCount: 100, columnCount: 3 } }],
    qcTab: null,
    samples: [
      sample("S01", "pass", { medianDepth: 300 }),
      sample("S02", "fail", { statusReason: "low depth", lociCalled: 2, medianDepth: 4 }),
    ],
    runName: "Run 4",
    updatedAt: UPDATED,
  });
  if (plan.kind !== "ready") throw new Error(plan.reason);
  return plan;
}

describe("applying a write-back plan", () => {
  it("grows the grid, then sends one RAW values batchUpdate holding only twain_* cells", async () => {
    const { deps, calls } = fakeFetch((c) => (isValuesCall(c) ? okValues(c) : json({ replies: [{}] })));
    const result = await applySheetWriteBack(deps, "ss1", longPlan());

    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "POST /v4/spreadsheets/ss1:batchUpdate",
      "POST /v4/spreadsheets/ss1/values:batchUpdate",
    ]);
    expect(calls[0]!.body).toEqual({
      requests: [{ appendDimension: { sheetId: 0, dimension: "COLUMNS", length: 6 } }],
    });
    const values = calls[1]!.body as ValuesBody;
    expect(values.valueInputOption).toBe("RAW");
    expect(values.data.map((d) => d.range)).toEqual(["'Samples'!D1:I1", "'Samples'!D2:I2", "'Samples'!D3:I3"]);
    expect(values.data.every((d) => /^'Samples'!(D|E|F|G|H|I)\d+:/.test(d.range))).toBe(true);
    expect(values.data[0]!.values[0]!.every((h) => String(h).startsWith("twain_"))).toBe(true);

    expect(result).toEqual({ updatedRanges: 3, failed: [] });
  });

  it("creates the twain_qc tab before writing to it", async () => {
    const plan = planSheetWriteBack({
      tabs: [{ sheetId: 5, title: "Plate", layout: "grid", cells: [], grid: { rowCount: 9, columnCount: 13 } }],
      qcTab: null,
      samples: [sample("S01", "pass", { medianDepth: 300 })],
      runName: "Run 4",
      updatedAt: UPDATED,
    });
    if (plan.kind !== "ready") throw new Error(plan.reason);
    const { deps, calls } = fakeFetch((c) => (isValuesCall(c) ? okValues(c) : json({ replies: [{ addSheet: {} }] })));
    await applySheetWriteBack(deps, "ss1", plan);
    expect(calls[0]!.body).toEqual({
      requests: [{ addSheet: { properties: { title: "twain_qc", gridProperties: { rowCount: 1000, columnCount: 26 } } } }],
    });
    expect((calls[1]!.body as ValuesBody).data.every((d) => d.range.startsWith("'twain_qc'!"))).toBe(true);
  });

  it("reports a protected range per range, without claiming full success", async () => {
    const { deps, calls } = fakeFetch((c) => {
      if (!isValuesCall(c)) return json({ replies: [{}] });
      const body = c.body as ValuesBody;
      if (body.data.some((d) => d.range.endsWith("3:I3"))) {
        return json({ error: { code: 400, message: "You are trying to edit a protected cell or object." } }, 400);
      }
      return okValues(c);
    });
    const result = await applySheetWriteBack(deps, "ss1", longPlan());
    expect(result.updatedRanges).toBe(2);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toMatchObject({ range: "'Samples'!D3:I3", sample: "S02" });
    expect(result.failed[0]!.message).toMatch(/protected/i);
    const sent = calls.filter(isValuesCall).flatMap((c) => (c.body as ValuesBody).data.map((d) => d.range));
    expect(new Set(sent)).toEqual(new Set(["'Samples'!D1:I1", "'Samples'!D2:I2", "'Samples'!D3:I3"]));
  });

  it("writes nothing when the tab or grid can't be prepared", async () => {
    const { deps, calls } = fakeFetch(() => json({}, 403));
    await expect(applySheetWriteBack(deps, "ss1", longPlan())).rejects.toMatchObject({ kind: "forbidden" });
    expect(calls.some(isValuesCall)).toBe(false);
  });

  it("stops on an expired sign-in instead of retrying range by range", async () => {
    const { deps, calls } = fakeFetch((c) => (isValuesCall(c) ? json({}, 401) : json({ replies: [{}] })));
    await expect(applySheetWriteBack(deps, "ss1", longPlan())).rejects.toMatchObject({ kind: "unauthorized" });
    expect(calls.filter(isValuesCall)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Run-level write-back preparation
// ---------------------------------------------------------------------------

function gsheetsSource(tabs: { sheetId: number; title: string; layout: "long" | "grid" }[]): SampleSheetSourceRef {
  return {
    kind: "gsheets",
    label: "Google Sheets: Field 2026 › Samples",
    externalIds: ["ss1"],
    rowsMatched: 2,
    sourceRef: { spreadsheetId: "ss1", spreadsheetTitle: "Field 2026", tabs, fetchedAt: "2026-11-30T00:00:00.000Z" },
  };
}

function fakeSheetsRead(meta: unknown, valuesByRange: Record<string, string[][]>) {
  const requested: string[][] = [];
  const { deps } = fakeFetch((c) => {
    if (c.url.pathname.endsWith("/values:batchGet")) {
      const ranges = c.url.searchParams.getAll("ranges");
      requested.push(ranges);
      return json({ valueRanges: ranges.map((r) => ({ range: r, values: valuesByRange[r] ?? [] })) });
    }
    return json(meta);
  });
  return { deps, requested };
}

const runSamples = [sample("S01", "pass", { medianDepth: 300 }), sample("S02", "warn", { lociCalled: 15, medianDepth: 90 })];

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
    const { deps, requested } = fakeSheetsRead(meta, {
      "'Samples (final)'": [
        ["Sample", "Well"],
        ["S02", "A2"],
        ["S01", "A1"],
      ],
    });
    const run = fixtureRun({ name: "Run 4", sampleSheetSources: [gsheetsSource([{ sheetId: 4, title: "Samples", layout: "long" }])] });
    const [prepared, ...rest] = await prepareRunWriteBack(deps, { run, samples: runSamples, now: Date.parse(UPDATED) });
    expect(rest).toEqual([]);
    expect(requested).toEqual([["'Samples (final)'"]]);
    expect(prepared).toMatchObject({ spreadsheetId: "ss1", spreadsheetTitle: "Field 2026" });
    if (prepared!.plan.kind !== "ready") throw new Error(prepared!.plan.reason);
    const rows = prepared!.plan.cellUpdates.filter((u) => u.sample).map((u) => [u.a1Range, u.sample]);
    expect(rows).toEqual([
      ["'Samples (final)'!C2:H2", "S02"],
      ["'Samples (final)'!C3:H3", "S01"],
    ]);
    expect(prepared!.plan.cellUpdates[1]!.values[0]).toEqual(["warn", "", "15/24", 90, "Run 4", UPDATED]);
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
    const { deps, requested } = fakeSheetsRead(meta, { "'twain_qc'": [["twain_run", "sample"]] });
    const run = fixtureRun({ name: "Run 4", sampleSheetSources: [gsheetsSource([{ sheetId: 1, title: "Plate", layout: "grid" }])] });
    const [prepared] = await prepareRunWriteBack(deps, { run, samples: runSamples, now: 0 });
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
    const { deps } = fakeSheetsRead(meta, {});
    const run = fixtureRun({ sampleSheetSources: [gsheetsSource([{ sheetId: 4, title: "Samples", layout: "long" }])] });
    const [prepared] = await prepareRunWriteBack(deps, { run, samples: runSamples, now: 0 });
    expect(prepared!.plan).toEqual({ kind: "refused", reason: expect.stringMatching(/"Samples" no longer exists/) });
  });
});
