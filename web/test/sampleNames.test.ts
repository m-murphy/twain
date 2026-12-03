import { describe, expect, it } from "vitest";
import { buildSampleDisplayMap, shortSampleName } from "../src/lib/sampleNames";

describe("buildSampleDisplayMap", () => {
  it("strips shared batch/date prefixes across multi-plate Zanzibar runs while preserving unique suffixes", () => {
    const names = [
      "Zanz_MH_07_AE_2024-08-16_1004874548_1A",
      "Zanz_MH_07_AE_2024-08-16_1016151583_1A",
      "Zanz_MH_07_AE_2024-08-16_NegativeControlC2_1A",
      "Zanz_MH_07_AE_2024-08-16_8068183650_1Kpos",
      "Zanz_MH_09_AE_2024-08-19_1043658762_1A",
      "Zanz_MH_09_AE_2024-08-19_1130856917_1A",
      "Zanz_MH_09_AE_2024-08-19_NegativeControlD2_1A",
      "Zanz_MH_09_AE_2024-08-19_1130856232_1A",
      "Zanz_MH_07_AE_2024-08-16_1016155592_1A",
      "Zanz_MH_07_AE_2024-08-16_1016155603_1A",
      "Zanz_MH_09_AE_2024-08-19_1043658508_1A",
      "Zanz_MH_09_AE_2024-08-19_1043658631_1A",
      "Zanz_MH_07_AE_2024-08-16_1043658999_1A",
      "Zanz_MH_07_AE_2024-08-16_1043659008_1A",
    ];
    const map = buildSampleDisplayMap(names);
    expect(map.strippedSummary).toContain("Zanz_MH_");
    expect(shortSampleName(map, "Zanz_MH_07_AE_2024-08-16_NegativeControlC2_1A")).toBe(
      "NegativeControlC2_1A"
    );
    expect(shortSampleName(map, "Zanz_MH_07_AE_2024-08-16_8068183650_1Kpos")).toBe(
      "8068183650_1Kpos"
    );
    expect(shortSampleName(map, "Zanz_MH_09_AE_2024-08-19_1130856917_1A")).toBe("1130856917_1A");
  });

  it("disambiguates collisions when two batches share the same sample suffix", () => {
    const names = [
      "Zanz_MH_07_AE_2024-08-16_NegA4_1A",
      "Zanz_MH_09_AE_2024-08-19_NegA4_1A",
      "Zanz_MH_07_AE_2024-08-16_1001_1A",
      "Zanz_MH_07_AE_2024-08-16_1002_1A",
      "Zanz_MH_07_AE_2024-08-16_1003_1A",
      "Zanz_MH_09_AE_2024-08-19_1004_1A",
      "Zanz_MH_09_AE_2024-08-19_1005_1A",
      "Zanz_MH_09_AE_2024-08-19_1006_1A",
      "Zanz_MH_07_AE_2024-08-16_1007_1A",
      "Zanz_MH_07_AE_2024-08-16_1008_1A",
      "Zanz_MH_09_AE_2024-08-19_1009_1A",
      "Zanz_MH_09_AE_2024-08-19_1010_1A",
      "Zanz_MH_07_AE_2024-08-16_1011_1A",
      "Zanz_MH_09_AE_2024-08-19_1012_1A",
    ];
    const map = buildSampleDisplayMap(names);
    const a = shortSampleName(map, "Zanz_MH_07_AE_2024-08-16_NegA4_1A");
    const b = shortSampleName(map, "Zanz_MH_09_AE_2024-08-19_NegA4_1A");
    expect(a).not.toBe(b);
    expect(new Set(map.byFull.values()).size).toBe(names.length);
  });

  it("leaves already-distinct short names untouched", () => {
    const names = ["SMP001_S1_L001", "SMP002_S2_L001", "SMP003_S3_L001", "NTC_01_S4_L001"];
    const map = buildSampleDisplayMap(names);
    expect(map.strippedSummary).toBeNull();
    expect(shortSampleName(map, "SMP001_S1_L001")).toBe("SMP001_S1_L001");
  });
});
