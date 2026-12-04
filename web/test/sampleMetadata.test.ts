import { describe, expect, it } from "vitest";
import { getStratifiableFields, stratumValue } from "../src/lib/sampleAttributes";
import { buildSampleDisplayMap, shortSampleName } from "../src/lib/sampleNames";
import type { SampleMeta } from "../src/types";

const meta = (sample: string, extra: Partial<SampleMeta> = {}): SampleMeta => ({ sample, ...extra });

describe("stratifiable metadata fields", () => {
  it("offers plate, project and categorical attribute keys with 2–30 distinct values", () => {
    const metas = [
      meta("S1", { plate: "P1", project: "A", attributes: { site: "Kisumu", arm: "AL", id: "x1" } }),
      meta("S2", { plate: "P2", project: "A", attributes: { site: "Busia", arm: "DP", id: "x2" } }),
      meta("S3", { plate: "P2", project: "A", attributes: { site: "Siaya", id: "x3", day: "0" } }),
      meta("S4", { plate: "P1", attributes: { site: "Kisumu", day: "28" } }),
    ];
    expect(getStratifiableFields(metas).map((f) => [f.id, f.values, f.coverage])).toEqual([
      ["plate", ["P1", "P2"], 4],
      ["attributes.site", ["Busia", "Kisumu", "Siaya"], 4],
      ["attributes.id", ["x1", "x2", "x3"], 3],
      ["attributes.arm", ["AL", "DP"], 2],
      ["attributes.day", ["0", "28"], 2],
    ]);
  });

  it("drops fields with more than 30 distinct values", () => {
    const metas = Array.from({ length: 31 }, (_, i) => meta(`S${i}`, { attributes: { barcode: `b${i}`, arm: i % 2 ? "AL" : "DP" } }));
    expect(getStratifiableFields(metas).map((f) => f.id)).toEqual(["attributes.arm"]);
  });

  it("returns nothing for a cohort without metadata", () => {
    expect(getStratifiableFields([meta("S1"), meta("S2")])).toEqual([]);
  });

  it("reads a sample's stratum value, undefined when missing", () => {
    const m = meta("S1", { plate: "P1", attributes: { site: "Kisumu" } });
    expect(stratumValue(m, "plate")).toBe("P1");
    expect(stratumValue(m, "attributes.site")).toBe("Kisumu");
    expect(stratumValue(m, "attributes.arm")).toBeUndefined();
    expect(stratumValue(m, "project")).toBeUndefined();
  });
});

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
    expect(shortSampleName(map, "SiteA_MH_07_Run1_2025-01-15_NegativeControlC2_1A")).toBe("NegativeControlC2_1A");
    expect(shortSampleName(map, "SiteA_MH_07_Run1_2025-01-15_CTRL001_1Kpos")).toBe("CTRL001_1Kpos");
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
