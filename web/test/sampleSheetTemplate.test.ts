import { describe, expect, it } from "vitest";
import { buildSampleSheetTemplate, parseSampleSheet } from "../src/lib/sampleSheet";

describe("sample-sheet template download", () => {
  it("pre-fills known wells, plates and indexes so only densities need typing", () => {
    const tsv = buildSampleSheetTemplate(
      [
        { sample: "ZNZ_101_S1_L001", detectedRole: "sample" },
        { sample: "NTC_S2_L001", detectedRole: "neg" },
      ],
      {
        ZNZ_101_S1_L001: { sample: "ZNZ_101_S1_L001", plate: "P7", well: "C4", i7: "ACGT", i5: "TTGA" },
      }
    );
    const lines = tsv.split("\n");
    expect(lines[0]).toBe("sample\tplate\twell\trole\tdensity\ti7\ti5");
    expect(lines[1]).toBe("ZNZ_101_S1_L001\tP7\tC4\t\t\tACGT\tTTGA");
    expect(lines[2]).toBe("NTC_S2_L001\tPlate 1\t\tneg\t\t\t");

    const back = parseSampleSheet(tsv, ["ZNZ_101_S1_L001", "NTC_S2_L001"]);
    expect(back.metaBySample["ZNZ_101_S1_L001"]).toMatchObject({ well: "C4", plate: "P7", i7: "ACGT", i5: "TTGA" });
  });
});
