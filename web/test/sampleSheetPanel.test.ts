import { describe, expect, it } from "vitest";
import { sampleSheetSummaryLine } from "../src/components/SampleSheetPanel";
import { mergeLayers, type SampleSheetLayer } from "../src/lib/sampleSheetMerge";

const layer = (rows: SampleSheetLayer["rows"]): SampleSheetLayer => ({
  id: "L1",
  kind: "manual-upload",
  label: "plate.csv",
  rows,
  rowOrder: false,
});

describe("sample-sheet summary line", () => {
  it("says 96-well for a plate that fits A–H × 1–12", () => {
    const merge = mergeLayers([layer([{ sample: "S1", well: "H12", plate: "P1" }])], ["S1"]);
    expect(sampleSheetSummaryLine(merge)).toBe("96-well layout ready");
  });

  it("says 384-well when any well is past row H or column 12", () => {
    for (const well of ["I1", "A13", "P24"]) {
      const merge = mergeLayers([layer([{ sample: "S1", well, plate: "P1" }])], ["S1"]);
      expect(sampleSheetSummaryLine(merge), well).toBe("384-well layout ready");
    }
  });
});
