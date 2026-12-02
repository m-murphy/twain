import { describe, expect, it } from "vitest";
import { buildSampleSheetTemplate, normalizeWell, parseSampleSheet } from "../src/lib/sampleSheet";

describe("sample sheet & plate map parsing", () => {
  it("normalizes well coordinates", () => {
    expect(normalizeWell("A01")).toBe("A1");
    expect(normalizeWell("h12")).toBe("H12");
    expect(normalizeWell("Z99")).toBeUndefined();
  });

  it("parses multi-column plate map and fuzzy-matches sample IDs", () => {
    const tsv = [
      "sample\tplate\twell\trole\tdensity",
      "ZNZ_101\tP1\tA01\tsample\t1250",
      "NTC_1\tP1\tH12\tneg\t",
      "CTRL_3D7\tP1\tH11\t3D7\t5000",
    ].join("\n");
    const parsed = parseSampleSheet(tsv, ["ZNZ_101_S1_L001", "NTC_1", "CTRL_3D7"]);
    expect(parsed.matchedCount).toBe(3);
    expect(parsed.hasWells).toBe(true);
    expect(parsed.hasDensities).toBe(true);
    expect(parsed.metaBySample["ZNZ_101_S1_L001"]).toMatchObject({
      well: "A1",
      plate: "P1",
      density: 1250,
    });
    expect(parsed.metaBySample["NTC_1"]?.role).toBe("neg");
    expect(parsed.metaBySample["CTRL_3D7"]).toMatchObject({ role: "pos", strain: "3D7" });
  });

  it("accepts twain's headerless 2-column sample/density TSV", () => {
    const parsed = parseSampleSheet("S1\t420.5\nS2\t85\n", ["S1", "S2"]);
    expect(parsed.hasWells).toBe(false);
    expect(parsed.hasDensities).toBe(true);
    expect(parsed.metaBySample["S1"]?.density).toBe(420.5);
  });

  it("builds a pre-filled template TSV", () => {
    const tsv = buildSampleSheetTemplate([
      { sample: "S1", detectedRole: "sample" },
      { sample: "NTC_1", detectedRole: "neg" },
    ]);
    expect(tsv).toContain("sample\tplate\twell\trole\tdensity");
    expect(tsv).toContain("NTC_1\tPlate 1\t\tneg\t");
  });
});
