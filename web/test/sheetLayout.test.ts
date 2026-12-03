import { describe, expect, it } from "vitest";
import { describeSheetLayout } from "../src/lib/sampleSheet";

const GRID = [["", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"], ["A", "ZNZ_101"], ["B"], ["C"], ["D"], ["E"], ["F"], ["G"], ["H"]];

describe("describeSheetLayout", () => {
  it("reports a grid plate map as grid with no header or sample column", () => {
    expect(describeSheetLayout(GRID)).toEqual({ layout: "grid" });
  });

  it("reports the raw header row and sample column of a long sheet below title and blank rows", () => {
    const cells = [
      ["Plate 3 — 2026-11-20"],
      [],
      ["", ""],
      ["Well", "Notes", "Sample ID", "Density"],
      ["A1", "", "ZNZ_101", "1200"],
    ];
    expect(describeSheetLayout(cells)).toEqual({ layout: "long", headerRowIndex: 3, sampleColumnIndex: 2 });
  });

  it("falls back to the first column when the header names no sample column", () => {
    expect(describeSheetLayout([["well", "density"], ["S1", "5"]])).toEqual({
      layout: "long",
      headerRowIndex: 0,
      sampleColumnIndex: 0,
    });
  });

  it("reports a headerless two-column sheet as long with sample column 0 and no header", () => {
    expect(describeSheetLayout([["S1", "5"], ["S2", "7"]])).toEqual({ layout: "long", sampleColumnIndex: 0 });
  });

  it("reports an empty sheet as long with nothing else", () => {
    expect(describeSheetLayout([[], [""]])).toEqual({ layout: "long" });
  });
});
