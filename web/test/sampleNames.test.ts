import { describe, expect, it } from "vitest";
import { buildSampleDisplayMap, shortSampleName } from "../src/lib/sampleNames";

describe("buildSampleDisplayMap", () => {
  it("strips shared batch/date prefixes across multi-plate runs while preserving unique suffixes", () => {
    const names = [
      "SiteA_MH_07_Run1_2025-01-15_SMP0001_1A",
      "SiteA_MH_07_Run1_2025-01-15_SMP0002_1A",
      "SiteA_MH_07_Run1_2025-01-15_NegativeControlC2_1A",
      "SiteA_MH_07_Run1_2025-01-15_CTRL001_1Kpos",
      "SiteA_MH_09_Run1_2025-01-18_SMP0003_1A",
      "SiteA_MH_09_Run1_2025-01-18_SMP0004_1A",
      "SiteA_MH_09_Run1_2025-01-18_NegativeControlD2_1A",
      "SiteA_MH_09_Run1_2025-01-18_SMP0005_1A",
      "SiteA_MH_07_Run1_2025-01-15_SMP0006_1A",
      "SiteA_MH_07_Run1_2025-01-15_SMP0007_1A",
      "SiteA_MH_09_Run1_2025-01-18_SMP0008_1A",
      "SiteA_MH_09_Run1_2025-01-18_SMP0009_1A",
      "SiteA_MH_07_Run1_2025-01-15_SMP0010_1A",
      "SiteA_MH_07_Run1_2025-01-15_SMP0011_1A",
    ];
    const map = buildSampleDisplayMap(names);
    expect(map.strippedSummary).toContain("SiteA_MH_");
    expect(shortSampleName(map, "SiteA_MH_07_Run1_2025-01-15_NegativeControlC2_1A")).toBe(
      "NegativeControlC2_1A"
    );
    expect(shortSampleName(map, "SiteA_MH_07_Run1_2025-01-15_CTRL001_1Kpos")).toBe(
      "CTRL001_1Kpos"
    );
    expect(shortSampleName(map, "SiteA_MH_09_Run1_2025-01-18_SMP0004_1A")).toBe("SMP0004_1A");
  });

  it("disambiguates collisions when two batches share the same sample suffix", () => {
    const names = [
      "SiteA_MH_07_Run1_2025-01-15_NegA4_1A",
      "SiteA_MH_09_Run1_2025-01-18_NegA4_1A",
      "SiteA_MH_07_Run1_2025-01-15_1001_1A",
      "SiteA_MH_07_Run1_2025-01-15_1002_1A",
      "SiteA_MH_07_Run1_2025-01-15_1003_1A",
      "SiteA_MH_09_Run1_2025-01-18_1004_1A",
      "SiteA_MH_09_Run1_2025-01-18_1005_1A",
      "SiteA_MH_09_Run1_2025-01-18_1006_1A",
      "SiteA_MH_07_Run1_2025-01-15_1007_1A",
      "SiteA_MH_07_Run1_2025-01-15_1008_1A",
      "SiteA_MH_09_Run1_2025-01-18_1009_1A",
      "SiteA_MH_09_Run1_2025-01-18_1010_1A",
      "SiteA_MH_07_Run1_2025-01-15_1011_1A",
      "SiteA_MH_09_Run1_2025-01-18_1012_1A",
    ];
    const map = buildSampleDisplayMap(names);
    const a = shortSampleName(map, "SiteA_MH_07_Run1_2025-01-15_NegA4_1A");
    const b = shortSampleName(map, "SiteA_MH_09_Run1_2025-01-18_NegA4_1A");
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
