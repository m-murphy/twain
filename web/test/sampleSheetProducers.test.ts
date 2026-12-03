import { describe, expect, it } from "vitest";
import { listSampleSheetProducers } from "../src/sampleSheet/registry";
import { sampleSheetTextToLayer } from "../src/sampleSheet/producers/manualUpload";
import type { SampleSheetSniffer } from "../src/sampleSheet/types";
import { mergeLayers } from "../src/lib/sampleSheetMerge";

describe("sample-sheet layer producers", () => {
  it("discovers the manual-upload producer from the plug-in directory", () => {
    const producers = listSampleSheetProducers();
    const manual = producers.find((p) => p.kind === "manual-upload");
    expect(manual).toBeDefined();
    expect(manual!.available()).toBe(true);
    expect(manual!.addAction).toBeDefined();
  });

  it("turns an uploaded grid CSV into a manual layer named after the file", () => {
    const csv = [",1,2,3,4,5,6,7,8,9,10,11,12", "A,ZNZ_101", "B", "C", "D", "E", "F", "G", "H,,,,,,,,,,,,NTC"].join("\n");
    const layer = sampleSheetTextToLayer(csv, "zanzibar_plate.csv");
    expect(layer).toMatchObject({ kind: "manual-upload", label: "zanzibar_plate.csv", rowOrder: false });
    expect(layer.rows).toEqual([
      { sample: "ZNZ_101", plate: "zanzibar_plate", well: "A1" },
      { sample: "NTC", plate: "zanzibar_plate", well: "H12", role: "neg" },
    ]);
  });

  it("lets a grid plate map and a qPCR TSV merge with attribution", () => {
    const grid = sampleSheetTextToLayer(
      [",1,2,3,4,5,6,7,8,9,10,11,12", "A,ZNZ_101", "B", "C", "D", "E", "F", "G", "H"].join("\n"),
      "plate.csv"
    );
    const qpcr = sampleSheetTextToLayer("sample\tdensity\twell\nZNZ_101\t1,250\tB7\n", "qpcr.tsv");
    const res = mergeLayers([grid, qpcr], ["ZNZ_101_S1_L001"]);
    expect(res.metaBySample["ZNZ_101_S1_L001"]).toMatchObject({ well: "A1", plate: "plate", density: 1250 });
    expect(res.provenance["ZNZ_101_S1_L001"]).toMatchObject({ well: grid.id, density: qpcr.id });
    expect(res.conflicts.map((c) => c.field)).toEqual(["well"]);
  });

  it("routes text claimed by a sniffer plug-in to that sniffer", () => {
    const illumina: SampleSheetSniffer = {
      id: "illumina-v2",
      sniff: (text) =>
        text.startsWith("[Header]") ? { rows: [{ sample: "ZNZ_101", i7: "ACGT" }], rowOrder: true, sheetVersion: "v2" } : null,
    };
    const layer = sampleSheetTextToLayer("[Header]\nFileFormatVersion,2\n[BCLConvert_Data]\n", "SampleSheet.csv", [illumina]);
    expect(layer).toMatchObject({ rows: [{ sample: "ZNZ_101", i7: "ACGT" }], rowOrder: true, sheetVersion: "v2" });

    const plain = sampleSheetTextToLayer("sample\tdensity\nS1\t5\n", "d.tsv", [illumina]);
    expect(plain.rows).toEqual([{ sample: "S1", density: 5 }]);
  });
});
