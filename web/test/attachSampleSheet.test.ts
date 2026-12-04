import { describe, expect, it } from "vitest";
import { attachSampleSheetToRun } from "../src/sampleSheet/attachToRun";
import type { RunRecord } from "../src/types";

const run = {
  sampleNames: ["ZNZ_101_S1_L001", "ZNZ_102_S2_L001", "NTC_S3_L001"],
  sampleMeta: {
    ZNZ_101_S1_L001: { sample: "ZNZ_101_S1_L001", sheetSampleId: "ZNZ 101", plate: "P1", well: "A1" },
    NTC_S3_L001: { sample: "NTC_S3_L001", role: "neg" },
  },
  sampleSheetSources: [{ kind: "manual-upload", label: "plate.csv", rowsMatched: 2 }],
} as unknown as RunRecord;

describe("Run Detail: attach plate map", () => {
  it("adds the file as a layer behind the run's existing metadata", () => {
    const tsv = "sample\twell\tdensity\nZNZ_101\tB2\t1,250\nZNZ_102\tA2\t80\nGHOST\tC1\t5\n";
    const res = attachSampleSheetToRun(run, tsv, "qpcr.tsv");

    expect(res.sampleMeta["ZNZ_101_S1_L001"]).toEqual({
      sample: "ZNZ_101_S1_L001",
      sheetSampleId: "ZNZ 101",
      plate: "P1",
      well: "A1",
      density: 1250,
    });
    expect(res.sampleMeta["ZNZ_102_S2_L001"]).toEqual({
      sample: "ZNZ_102_S2_L001",
      sheetSampleId: "ZNZ_102",
      plate: "Plate 1",
      well: "A2",
      density: 80,
    });
    expect(res.sampleMeta["NTC_S3_L001"]).toEqual({ sample: "NTC_S3_L001", role: "neg" });
    expect(res.matchedRows).toBe(2);
    expect(res.conflicts).toBe(1);
    expect(res.hasDensities).toBe(true);
    expect(res.sampleSheetSources).toEqual([
      { kind: "manual-upload", label: "plate.csv", rowsMatched: 2 },
      expect.objectContaining({ kind: "manual-upload", label: "qpcr.tsv", rowsMatched: 2 }),
    ]);
  });

  it("reports zero matches without changing metadata", () => {
    const res = attachSampleSheetToRun(run, "sample\tdensity\nOTHER\t5\n", "x.tsv");
    expect(res.matchedRows).toBe(0);
    expect(res.sampleMeta).toEqual(run.sampleMeta);
  });
});

describe("Run Detail: attach study metadata", () => {
  const withSite = {
    ...run,
    sampleMeta: {
      ...run.sampleMeta,
      ZNZ_101_S1_L001: { ...run.sampleMeta.ZNZ_101_S1_L001!, attributes: { site: "Pemba" } },
    },
  } as unknown as RunRecord;

  it("adds custom columns as attributes behind existing values and reports new keys", () => {
    const tsv = "sample\tsite\tarm\tday\tapi_token\nZNZ_101\tUnguja\tAL\t0\tsecret\nZNZ_102\tUnguja\tDP\t28\tsecret\n";
    const res = attachSampleSheetToRun(withSite, tsv, "metadata.tsv");
    expect(res.sampleMeta["ZNZ_101_S1_L001"]?.attributes).toEqual({ site: "Pemba", arm: "AL", day: "0" });
    expect(res.sampleMeta["ZNZ_102_S2_L001"]?.attributes).toEqual({ site: "Unguja", arm: "DP", day: "28" });
    expect(res.attributeKeys).toEqual(["arm", "day"]);
    expect(res.conflicts).toBe(1);
  });

  it("reports no attribute keys for a plain plate map", () => {
    const res = attachSampleSheetToRun(run, "sample\twell\nZNZ_102\tA2\n", "plate.tsv");
    expect(res.attributeKeys).toEqual([]);
    expect(res.sampleMeta["ZNZ_102_S2_L001"]).not.toHaveProperty("attributes");
  });
});
