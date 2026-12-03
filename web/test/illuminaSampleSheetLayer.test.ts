import { describe, expect, it } from "vitest";
import { sampleSheetTextToLayer } from "../src/sampleSheet/textLayer";
import { mergeLayers } from "../src/lib/sampleSheetMerge";
import { illuminaSampleSheetLayer } from "../src/lib/illuminaSampleSheet";
import { attachSampleSheetToRun } from "../src/sampleSheet/attachToRun";
import type { RunRecord } from "../src/types";

const sheet = (dataHeader: string, ...rows: string[]) =>
  ["[Header]", "Experiment Name,RUN_X", "", "[Data]", dataHeader, ...rows].join("\n");

describe("Illumina SampleSheet upload as a sample-sheet layer", () => {
  it("becomes a manual-upload layer in sheet order whose rows fill well, plate, project and indexes", () => {
    const text = sheet(
      "Sample_ID,Sample_Plate,Sample_Well,I7_Index_ID,index,I5_Index_ID,index2,Sample_Project",
      "ZNZ_101,P1,A01,D701,attactcg,D501,tatagcct,Zanzibar",
      "ZNZ_102,P1,B01,D702,tccggaga,D501,tatagcct,Zanzibar"
    );
    const layer = sampleSheetTextToLayer(text, "SampleSheet.csv");
    expect(layer).toMatchObject({ kind: "manual-upload", label: "SampleSheet.csv", rowOrder: true, sheetVersion: "v1" });

    const res = mergeLayers([layer], ["ZNZ_101_S1_L001", "ZNZ_102_S2_L001", "Undetermined_S0_L001"]);
    expect(res.metaBySample["ZNZ_101_S1_L001"]).toEqual({
      sample: "ZNZ_101_S1_L001",
      sheetSampleId: "ZNZ_101",
      plate: "P1",
      well: "A1",
      i7: "ATTACTCG",
      i5: "TATAGCCT",
      i7Id: "D701",
      i5Id: "D501",
      project: "Zanzibar",
    });
    expect(res.unmatchedSamples).toEqual([]);
    expect(res.summary).toMatchObject({ hasWells: true, hasIndexes: true, plates: ["P1"] });
  });

  it("matches Illumina-sanitised FASTQ names and applies one row to every lane", () => {
    const text = sheet("Sample_ID,Sample_Well,index", "ZNZ 101.a,A1,ACGTACGT", "ZNZ_102,A2,CCGTACGT");
    const layer = sampleSheetTextToLayer(text, "SampleSheet.csv");
    const res = mergeLayers([layer], ["ZNZ-101-a_S1_L001", "ZNZ_102_S2_L001", "ZNZ_102_S2_L002"]);
    expect(res.metaBySample["ZNZ-101-a_S1_L001"]).toMatchObject({ sheetSampleId: "ZNZ 101.a", well: "A1" });
    expect(res.metaBySample["ZNZ_102_S2_L001"]).toMatchObject({ well: "A2", i7: "CCGTACGT" });
    expect(res.metaBySample["ZNZ_102_S2_L002"]).toMatchObject({ well: "A2", i7: "CCGTACGT" });
  });

  it("breaks ties between near-duplicate IDs by the S<n> sheet ordinal, counting lane rows once", () => {
    // Both sheet IDs sanitise to `ZNZ-1`; FASTQ S<n> is the 1-based sample order in the sheet.
    const text = sheet(
      "Lane,Sample_ID,Sample_Well",
      "1,ZNZ.1,A1",
      "1,ZNZ 1,A2",
      "2,ZNZ.1,A1",
      "2,ZNZ 1,A2"
    );
    const layer = sampleSheetTextToLayer(text, "SampleSheet.csv");
    const res = mergeLayers([layer], ["ZNZ-1_S1_L001", "ZNZ-1_S2_L001", "ZNZ-1_S1_L002", "ZNZ-1_S2_L002"]);
    expect(res.metaBySample["ZNZ-1_S1_L001"]?.well).toBe("A1");
    expect(res.metaBySample["ZNZ-1_S1_L002"]?.well).toBe("A1");
    expect(res.metaBySample["ZNZ-1_S2_L001"]?.well).toBe("A2");
    expect(res.metaBySample["ZNZ-1_S2_L002"]?.well).toBe("A2");
    expect(res.conflicts).toEqual([]);
  });

  it("falls back to Sample_Name when the FASTQs were named by Sample_Name (bcl2fastq)", () => {
    const text = sheet("Sample_ID,Sample_Name,Sample_Well", "LIB001,ZNZ_501,C3", "LIB002,ZNZ_502,C4");
    const layer = sampleSheetTextToLayer(text, "SampleSheet.csv");
    const res = mergeLayers([layer], ["ZNZ_501_S1_L001", "LIB002_S2_L001"]);
    expect(res.metaBySample["ZNZ_501_S1_L001"]).toMatchObject({ sheetSampleId: "LIB001", well: "C3" });
    expect(res.metaBySample["LIB002_S2_L001"]).toMatchObject({ sheetSampleId: "LIB002", well: "C4" });
    expect(res.unmatchedRows).toEqual({});
  });

  it("turns control hints in Sample_ID, Sample_Name, Description and role-like columns into roles", () => {
    const text = sheet(
      "Sample_ID,Sample_Name,Description,Sample_Type",
      "NTC_1,NTC_1,,",
      "CTRL_A,CTRL_A,3D7 positive control,",
      "PLATE_X,water_blank,,",
      "ZNZ_601,ZNZ_601,,blank",
      "ZNZ_602,ZNZ_602,field sample,"
    );
    const rows = sampleSheetTextToLayer(text, "SampleSheet.csv").rows;
    expect(rows.map(({ sample, role, strain }) => ({ sample, role, strain }))).toEqual([
      { sample: "NTC_1", role: "neg", strain: undefined },
      { sample: "CTRL_A", role: "pos", strain: "3D7" },
      { sample: "PLATE_X", role: "neg", strain: undefined },
      { sample: "ZNZ_601", role: "neg", strain: undefined },
      // No hint: no role, so twain's name-based negative detection still applies.
      { sample: "ZNZ_602", role: undefined, strain: undefined },
    ]);
  });

  it("reports a clear error for an Illumina-style file with no data section", () => {
    expect(() => sampleSheetTextToLayer("[Header]\nRunName,x\n[Reads]\nRead1Cycles,151\n", "SampleSheet.csv")).toThrow(
      /no \[Data\] or \[BCLConvert_Data\] section/
    );
  });

  it("builds a basespace-kind layer from fetched sheet text, beating a manual upload on indexes only", () => {
    const text = [
      "[Header]",
      "FileFormatVersion,2",
      "RunName,ZNZ_NS2K_07",
      "[BCLConvert_Data]",
      "Lane,Sample_ID,Index,Index2",
      "1,ZNZ_701,GAACTGAGCG,TCGTGGAGCG",
      "2,ZNZ_701,GAACTGAGCG,TCGTGGAGCG",
    ].join("\n");
    const { layer, sheet: parsed } = illuminaSampleSheetLayer(text, {
      label: "From BaseSpace: ZNZ_NS2K_07 / SampleSheet.csv",
      externalIds: ["run:12345"],
      fetchedAt: 1_700_000_000_000,
      scope: ["ZNZ_701_S1_L001", "ZNZ_701_S1_L002"],
      tiedToStaging: true,
    });
    expect(parsed.runName).toBe("ZNZ_NS2K_07");
    expect(layer).toMatchObject({
      kind: "basespace",
      label: "From BaseSpace: ZNZ_NS2K_07 / SampleSheet.csv",
      externalIds: ["run:12345"],
      fetchedAt: 1_700_000_000_000,
      sheetVersion: "v2",
      rowOrder: true,
      tiedToStaging: true,
      scope: ["ZNZ_701_S1_L001", "ZNZ_701_S1_L002"],
    });
    expect(layer.id).toEqual(expect.any(String));

    const manual = sampleSheetTextToLayer("sample\twell\ti7\tdensity\nZNZ_701\tB2\tAAAAAAAAAA\t900\n", "qpcr.tsv");
    const res = mergeLayers([layer, manual], ["ZNZ_701_S1_L001", "ZNZ_701_S1_L002"]);
    expect(res.metaBySample["ZNZ_701_S1_L002"]).toMatchObject({ well: "B2", density: 900, i7: "GAACTGAGCG" });
  });

  it("attaches to a finished run, filling indexes and project beside its existing wells", () => {
    const run = {
      sampleNames: ["ZNZ_101_S1_L001", "ZNZ_102_S2_L001"],
      sampleMeta: { ZNZ_101_S1_L001: { sample: "ZNZ_101_S1_L001", plate: "P1", well: "A1" } },
    } as unknown as RunRecord;
    const text = sheet(
      "Sample_ID,Sample_Well,index,index2,Sample_Project",
      "ZNZ_101,A01,attactcg,tatagcct,Zanzibar",
      "ZNZ_102,B01,tccggaga,tatagcct,Zanzibar"
    );
    const res = attachSampleSheetToRun(run, text, "SampleSheet.csv");
    expect(res.matchedRows).toBe(2);
    expect(res.sampleMeta["ZNZ_101_S1_L001"]).toEqual({
      sample: "ZNZ_101_S1_L001",
      plate: "P1",
      well: "A1",
      i7: "ATTACTCG",
      i5: "TATAGCCT",
      project: "Zanzibar",
    });
    expect(res.sampleMeta["ZNZ_102_S2_L001"]).toMatchObject({ sheetSampleId: "ZNZ_102", well: "B1", i7: "TCCGGAGA" });
    expect(res.sampleSheetSources).toEqual([
      expect.objectContaining({ kind: "manual-upload", label: "SampleSheet.csv", sheetVersion: "v1", rowsMatched: 2 }),
    ]);
  });

  it("lets an explicit role-like column win over a name hint", () => {
    const text = sheet("Sample_ID,Control", "NEG_LIKE_3D7,pos");
    expect(sampleSheetTextToLayer(text, "SampleSheet.csv").rows[0]).toMatchObject({ role: "pos" });
  });
});
