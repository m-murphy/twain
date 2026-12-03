import { describe, expect, it } from "vitest";
import { describeGridResize, planSheetWriteBack, type WriteBackInput, type WriteBackSample } from "../src/lib/google/writeBack";

const UPDATED = "2026-12-03T10:00:00.000Z";

function sample(sampleId: string, status: WriteBackSample["status"], extra: Partial<WriteBackSample> = {}): WriteBackSample {
  return { sample: sampleId, status, statusReason: undefined, lociCalled: 20, lociTotal: 24, medianDepth: 310, ...extra };
}

function input(overrides: Partial<WriteBackInput>): WriteBackInput {
  return {
    tabs: [],
    qcTab: null,
    samples: [],
    runName: "Zanzibar run 4",
    updatedAt: UPDATED,
    ...overrides,
  };
}

/** A long sheet whose header spans `width` columns (A..), sample IDs in column B. */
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
      input({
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
      input({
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
      input({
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
      input({
        tabs: [{ sheetId: 0, title: "Samples", layout: "long", cells, grid: { rowCount: 100, columnCount: 26 } }],
        samples: [sample("S01", "pass")],
      })
    );
    expect(plan.kind).toBe("refused");
    if (plan.kind === "refused") expect(plan.reason).toMatch(/sample column in "Samples"/);
  });

  it("refuses when a tab imported as a sample list has no header at all now", () => {
    const plan = planSheetWriteBack(
      input({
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
      input({ tabs: [gridTab], samples: [sample("S01", "pass"), sample("S02", "neg-ok"), sample("Undetermined", "fail")] })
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
      input({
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
