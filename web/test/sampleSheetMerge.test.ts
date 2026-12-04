import { describe, expect, it } from "vitest";
import type { SampleSheetRow } from "../src/lib/sampleSheet";
import {
  mergeLayers,
  resolveSheetSampleId,
  SAMPLE_SHEET_PRECEDENCE,
  sampleSheetSummaryLine,
  sliceSampleSheetForSamples,
  type SampleSheetLayer,
} from "../src/lib/sampleSheetMerge";
import { attachSampleSheetToRun } from "../src/sampleSheet/attachToRun";
import { listSampleSheetProducers } from "../src/sampleSheet/registry";
import { sampleSheetTextToLayer } from "../src/sampleSheet/textLayer";
import type { SampleSheetSniffer } from "../src/sampleSheet/types";
import type { RunRecord } from "../src/types";

function layer(
  id: string,
  kind: SampleSheetLayer["kind"],
  rows: SampleSheetRow[],
  extra: Partial<SampleSheetLayer> = {}
): SampleSheetLayer {
  return { id, kind, label: id, rows, rowOrder: false, ...extra };
}

describe("shared sample-ID resolver", () => {
  it("strips Illumina _S<n>_L<nnn> suffixes", () => {
    expect(resolveSheetSampleId("ZNZ_101", ["ZNZ_101_S1_L001", "ZNZ_102_S2_L001"])).toEqual(["ZNZ_101_S1_L001"]);
  });

  it("matches case-insensitively and after _R1_001 stripping", () => {
    expect(resolveSheetSampleId("znz_101", ["ZNZ_101"])).toEqual(["ZNZ_101"]);
    expect(resolveSheetSampleId("ZNZ_101_S1_L001_R1_001", ["ZNZ_101_S1_L001"])).toEqual(["ZNZ_101_S1_L001"]);
  });

  it("applies Illumina sanitisation", () => {
    expect(resolveSheetSampleId("ZNZ 101.a", ["ZNZ-101-a_S1_L001"])).toEqual(["ZNZ-101-a_S1_L001"]);
  });

  it("fans one row out to every lane", () => {
    const staged = ["ZNZ_101_S1_L001", "ZNZ_101_S1_L002", "ZNZ_101_S1_L003", "ZNZ_101_S1_L004", "ZNZ_1010_S9_L001"];
    expect(resolveSheetSampleId("ZNZ_101", staged)).toEqual(staged.slice(0, 4));
  });

  it("breaks ties on the S<n> ordinal when the layer has a row order", () => {
    const staged = ["dup_S1_L001", "dup_S2_L001"];
    expect(resolveSheetSampleId("dup", staged, { ordinal: 2 })).toEqual(["dup_S2_L001"]);
    expect(resolveSheetSampleId("dup", staged)).toEqual(staged);
  });

  it("prefers an exact match over a looser one", () => {
    expect(resolveSheetSampleId("S1", ["S1", "s1_S3_L001"])).toEqual(["S1"]);
  });
});

describe("mergeLayers", () => {
  const staged = ["ZNZ_101_S1_L001", "ZNZ_102_S2_L001", "NTC_S3_L001", "Undetermined_S0_L001"];

  it("treats a single layer as today's single-sheet result", () => {
    const res = mergeLayers(
      [
        layer("plate", "manual-upload", [
          { sample: "ZNZ_101", plate: "P1", well: "A1", density: 1250 },
          { sample: "NTC", plate: "P1", well: "H12", role: "neg" },
          { sample: "GHOST", plate: "P1", well: "B1" },
        ]),
      ],
      staged
    );
    expect(res.metaBySample).toEqual({
      ZNZ_101_S1_L001: { sample: "ZNZ_101_S1_L001", sheetSampleId: "ZNZ_101", plate: "P1", well: "A1", density: 1250 },
      NTC_S3_L001: { sample: "NTC_S3_L001", sheetSampleId: "NTC", plate: "P1", well: "H12", role: "neg" },
    });
    expect(res.unmatchedRows).toEqual({ plate: ["GHOST"] });
    expect(res.unmatchedSamples).toEqual(["ZNZ_102_S2_L001"]);
    expect(res.matchCounts).toEqual({ plate: { matched: 2, total: 3 } });
    expect(res.summary).toEqual({ hasWells: true, hasDensities: true, hasIndexes: false, plates: ["P1"] });
    expect(res.conflicts).toEqual([]);
    expect(res.provenance["ZNZ_101_S1_L001"]).toEqual({
      sheetSampleId: "plate",
      plate: "plate",
      well: "plate",
      density: "plate",
    });
  });

  it("lets the manual tier win placement fields and BaseSpace win index fields, reporting conflicts", () => {
    const res = mergeLayers(
      [
        layer("bs", "basespace", [
          { sample: "ZNZ_101", well: "B1", plate: "BS", i7: "AAAA", i5: "CCCC", i7Id: "D701", project: "BSPROJ" },
        ]),
        layer("ena", "ena", [{ sample: "ZNZ_101", well: "C1", density: 9, i7: "TTTT", project: "PRJ" }]),
        layer("map", "manual-upload", [
          { sample: "ZNZ_101", well: "A1", plate: "P1", role: "sample", density: 100, i7: "GGGG", i5Id: "D501" },
        ]),
      ],
      staged
    );
    expect(res.metaBySample["ZNZ_101_S1_L001"]).toEqual({
      sample: "ZNZ_101_S1_L001",
      sheetSampleId: "ZNZ_101",
      well: "A1",
      plate: "P1",
      role: "sample",
      density: 100,
      i7: "AAAA",
      i5: "CCCC",
      i7Id: "D701",
      i5Id: "D501",
      project: "BSPROJ",
    });
    expect(res.provenance["ZNZ_101_S1_L001"]).toMatchObject({
      well: "map",
      plate: "map",
      density: "map",
      i7: "bs",
      i5Id: "map",
      project: "bs",
      sheetSampleId: "map",
    });
    expect(res.conflicts).toEqual(
      expect.arrayContaining([
        {
          sample: "ZNZ_101_S1_L001",
          field: "well",
          values: [
            { layerId: "map", value: "A1" },
            { layerId: "bs", value: "B1" },
            { layerId: "ena", value: "C1" },
          ],
          winner: { layerId: "map", value: "A1" },
        },
        {
          sample: "ZNZ_101_S1_L001",
          field: "i7",
          values: [
            { layerId: "bs", value: "AAAA" },
            { layerId: "map", value: "GGGG" },
            { layerId: "ena", value: "TTTT" },
          ],
          winner: { layerId: "bs", value: "AAAA" },
        },
      ])
    );
    expect(res.conflicts.map((c) => c.field).sort()).toEqual(["density", "i7", "plate", "project", "well"]);
  });

  it("within a tier, the earlier layer wins and later layers fill gaps only", () => {
    const res = mergeLayers(
      [
        layer("map", "manual-upload", [{ sample: "ZNZ_101", well: "A1", plate: "P1" }]),
        layer("qpcr", "gsheets", [{ sample: "ZNZ_101", density: 1250, well: "D4", plate: "P1" }]),
      ],
      staged
    );
    expect(res.metaBySample["ZNZ_101_S1_L001"]).toMatchObject({ well: "A1", plate: "P1", density: 1250 });
    expect(res.provenance["ZNZ_101_S1_L001"]).toMatchObject({ well: "map", density: "qpcr" });
    expect(res.conflicts).toEqual([
      {
        sample: "ZNZ_101_S1_L001",
        field: "well",
        values: [
          { layerId: "map", value: "A1" },
          { layerId: "qpcr", value: "D4" },
        ],
        winner: { layerId: "map", value: "A1" },
      },
    ]);
  });

  it("restricts a scoped layer to its subset of staged samples", () => {
    const res = mergeLayers(
      [layer("bs1", "basespace", [{ sample: "ZNZ_101" }, { sample: "ZNZ_102", i7: "AC" }], { scope: ["ZNZ_102_S2_L001"] })],
      staged
    );
    expect(Object.keys(res.metaBySample)).toEqual(["ZNZ_102_S2_L001"]);
    expect(res.unmatchedRows).toEqual({ bs1: ["ZNZ_101"] });
    expect(res.summary.hasIndexes).toBe(true);
  });

  it("ignores proposed layers until they are accepted", () => {
    const proposed = layer("auto", "s3-companion", [{ sample: "ZNZ_101", role: "neg" }], { proposed: true });
    expect(mergeLayers([proposed], staged).metaBySample).toEqual({});
    expect(mergeLayers([{ ...proposed, proposed: false }], staged).metaBySample["ZNZ_101_S1_L001"]?.role).toBe("neg");
  });

  it("warns when fewer than half of a layer's rows match staged samples", () => {
    const res = mergeLayers(
      [
        layer("good", "manual-upload", [{ sample: "ZNZ_101" }, { sample: "ZNZ_102" }]),
        layer("wrong-run", "manual-upload", [{ sample: "ZNZ_101" }, { sample: "X1" }, { sample: "X2" }]),
      ],
      staged
    );
    expect(res.lowMatch).toEqual([{ layerId: "wrong-run", matched: 1, total: 3 }]);
  });

  it("never reports Undetermined as unmatched", () => {
    const res = mergeLayers([layer("m", "manual-upload", [{ sample: "Undetermined" }, { sample: "ZNZ_101" }])], staged);
    expect(res.unmatchedSamples).not.toContain("Undetermined_S0_L001");
    expect(res.unmatchedRows).toEqual({});
  });

  it("supports a new layer kind with nothing more than a precedence-table row", () => {
    const precedence = { ...SAMPLE_SHEET_PRECEDENCE, lims: { placement: -1, index: 5 } };
    const res = mergeLayers(
      [
        layer("map", "manual-upload", [{ sample: "ZNZ_101", well: "A1" }]),
        { id: "lims", kind: "lims", label: "LIMS", rows: [{ sample: "ZNZ_101", well: "B2" }], rowOrder: false },
      ],
      staged,
      precedence
    );
    expect(res.metaBySample["ZNZ_101_S1_L001"]?.well).toBe("B2");
  });

  it("rejects a layer kind missing from the precedence table", () => {
    expect(() =>
      mergeLayers([{ id: "x", kind: "mystery", label: "x", rows: [], rowOrder: false }], staged)
    ).toThrow(/mystery/);
  });
});

describe("split-by-run slicing", () => {
  it("gives each sub-run only its samples' metadata and the sources that matched them", () => {
    const layers: SampleSheetLayer[] = [
      layer("map", "manual-upload", [
        { sample: "A", well: "A1", plate: "P1" },
        { sample: "B", well: "B1", plate: "P1" },
      ]),
      layer("bs-run2", "basespace", [{ sample: "B", i7: "ACGT" }], { externalIds: ["run-2"], fetchedAt: 5 }),
    ];
    const merge = mergeLayers(layers, ["A_S1_L001", "B_S2_L001"]);

    const run1 = sliceSampleSheetForSamples(merge, layers, ["A_S1_L001"]);
    expect(run1.sampleMeta).toEqual({ A_S1_L001: merge.metaBySample["A_S1_L001"] });
    expect(run1.sampleSheetSources).toEqual([{ kind: "manual-upload", label: "map", rowsMatched: 1 }]);

    const run2 = sliceSampleSheetForSamples(merge, layers, ["B_S2_L001"]);
    expect(Object.keys(run2.sampleMeta)).toEqual(["B_S2_L001"]);
    expect(run2.sampleSheetSources).toEqual([
      { kind: "manual-upload", label: "map", rowsMatched: 1 },
      { kind: "basespace", label: "bs-run2", rowsMatched: 1, externalIds: ["run-2"], fetchedAt: 5 },
    ]);
  });
});

describe("merging study metadata attributes", () => {
  it("merges attributes key-wise by placement precedence and reports conflicts separately", () => {
    const res = mergeLayers(
      [
        layer("ena", "ena", [{ sample: "S1", attributes: { site: "Busia", year: "2024" } }]),
        layer("bs", "basespace", [{ sample: "S1", attributes: { site: "Kisumu", arm: "DP" } }]),
        layer("sheet", "manual-upload", [{ sample: "S1", attributes: { site: "Siaya", day: "0" } }]),
      ],
      ["S1"]
    );
    expect(res.metaBySample.S1).toEqual({
      sample: "S1",
      sheetSampleId: "S1",
      attributes: { site: "Siaya", year: "2024", arm: "DP", day: "0" },
    });
    expect(res.attributeProvenance).toEqual({ S1: { site: "sheet", year: "ena", arm: "bs", day: "sheet" } });
    expect(res.attributeConflicts).toEqual([
      {
        sample: "S1",
        key: "site",
        values: [
          { layerId: "sheet", value: "Siaya" },
          { layerId: "bs", value: "Kisumu" },
          { layerId: "ena", value: "Busia" },
        ],
        winner: { layerId: "sheet", value: "Siaya" },
      },
    ]);
    expect(res.conflicts).toEqual([]);
  });

  it("leaves metadata without attributes untouched", () => {
    const res = mergeLayers([layer("a", "manual-upload", [{ sample: "S1", well: "A1" }])], ["S1"]);
    expect(res.metaBySample.S1).toEqual({ sample: "S1", sheetSampleId: "S1", well: "A1", plate: "Plate 1" });
    expect(res.attributeConflicts ?? []).toEqual([]);
  });
});

describe("sample-sheet summary line", () => {
  it("says 96-well for a plate that fits A–H × 1–12 and 384-well past row H or column 12", () => {
    const m96 = mergeLayers([layer("L1", "manual-upload", [{ sample: "S1", well: "H12", plate: "P1" }])], ["S1"]);
    expect(sampleSheetSummaryLine(m96)).toBe("96-well layout ready");
    for (const well of ["I1", "A13", "P24"]) {
      const m384 = mergeLayers([layer("L1", "manual-upload", [{ sample: "S1", well, plate: "P1" }])], ["S1"]);
      expect(sampleSheetSummaryLine(m384), well).toBe("384-well layout ready");
    }
  });
});

describe("sample-sheet layer producers & sniffers", () => {
  it("discovers the manual-upload producer from the plug-in directory", () => {
    const producers = listSampleSheetProducers();
    const manual = producers.find((p) => p.kind === "manual-upload");
    expect(manual).toBeDefined();
    expect(manual!.available()).toBe(true);
    expect(manual!.addAction).toBeDefined();
  });

  it("turns an uploaded grid CSV into a manual layer named after the file", () => {
    const csv = [",1,2,3,4,5,6,7,8,9,10,11,12", "A,ZNZ_101", "B", "C", "D", "E", "F", "G", "H,,,,,,,,,,,,NTC"].join("\n");
    const l = sampleSheetTextToLayer(csv, "zanzibar_plate.csv");
    expect(l).toMatchObject({ kind: "manual-upload", label: "zanzibar_plate.csv", rowOrder: false });
    expect(l.rows).toEqual([
      { sample: "ZNZ_101", plate: "zanzibar_plate", well: "A1" },
      { sample: "NTC", plate: "zanzibar_plate", well: "H12", role: "neg" },
    ]);
  });

  it("routes text claimed by a sniffer plug-in to that sniffer", () => {
    const illumina: SampleSheetSniffer = {
      id: "illumina-v2",
      sniff: (text) =>
        text.startsWith("[Header]") ? { rows: [{ sample: "ZNZ_101", i7: "ACGT" }], rowOrder: true, sheetVersion: "v2" } : null,
    };
    const l = sampleSheetTextToLayer("[Header]\nFileFormatVersion,2\n[BCLConvert_Data]\n", "SampleSheet.csv", [illumina]);
    expect(l).toMatchObject({ rows: [{ sample: "ZNZ_101", i7: "ACGT" }], rowOrder: true, sheetVersion: "v2" });

    const plain = sampleSheetTextToLayer("sample\tdensity\nS1\t5\n", "d.tsv", [illumina]);
    expect(plain.rows).toEqual([{ sample: "S1", density: 5 }]);
  });
});

describe("Run Detail: attach plate map & study metadata", () => {
  const run = {
    sampleNames: ["ZNZ_101_S1_L001", "ZNZ_102_S2_L001", "NTC_S3_L001"],
    sampleMeta: {
      ZNZ_101_S1_L001: { sample: "ZNZ_101_S1_L001", sheetSampleId: "ZNZ 101", plate: "P1", well: "A1" },
      NTC_S3_L001: { sample: "NTC_S3_L001", role: "neg" },
    },
    sampleSheetSources: [{ kind: "manual-upload", label: "plate.csv", rowsMatched: 2 }],
  } as unknown as RunRecord;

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

  it("adds custom columns as attributes behind existing values and reports new keys", () => {
    const withSite = {
      ...run,
      sampleMeta: {
        ...run.sampleMeta,
        ZNZ_101_S1_L001: { ...run.sampleMeta.ZNZ_101_S1_L001!, attributes: { site: "Pemba" } },
      },
    } as unknown as RunRecord;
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
