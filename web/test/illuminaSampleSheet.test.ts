import { describe, expect, it } from "vitest";
import { illuminaSampleSheetLayer, parseIlluminaSampleSheet } from "../src/lib/illuminaSampleSheet";
import { mergeLayers } from "../src/lib/sampleSheetMerge";
import { attachSampleSheetToRun } from "../src/sampleSheet/attachToRun";
import { sampleSheetTextToLayer } from "../src/sampleSheet/textLayer";
import type { RunRecord } from "../src/types";

const MISEQ_V1 = [
  "[Header]",
  "IEMFileVersion,4",
  "Experiment Name,ZNZ_MAD4HATTER_01",
  "Date,2024-03-02",
  "Workflow,GenerateFASTQ",
  "Instrument Type,MiSeq",
  "Chemistry,Amplicon",
  "",
  "[Reads]",
  "151",
  "151",
  "",
  "[Settings]",
  "Adapter,CTGTCTCTTATACACATCT",
  "",
  "[Data]",
  "Sample_ID,Sample_Name,Sample_Plate,Sample_Well,I7_Index_ID,index,I5_Index_ID,index2,Sample_Project,Description",
  "ZNZ_101,ZNZ_101,P1,A01,D701,attactcg,D501,tatagcct,Zanzibar,",
  "ZNZ_102,ZNZ_102,P1,B01,D702,tccggaga,D501,tatagcct,Zanzibar,",
  "NTC_1,NTC_1,P1,H12,D703,cgctcatt,D502,atagaggc,Zanzibar,no template",
].join("\n");

const NEXTSEQ2000_V2 = [
  "[Header]",
  "FileFormatVersion,2",
  "RunName,ZNZ_NS2K_07",
  "InstrumentPlatform,NextSeq1k2k",
  "InstrumentType,NextSeq2000",
  "",
  "[Reads]",
  "Read1Cycles,151",
  "Read2Cycles,151",
  "Index1Cycles,10",
  "Index2Cycles,10",
  "",
  "[BCLConvert_Settings]",
  "SoftwareVersion,3.10.12",
  "FastqCompressionFormat,gzip",
  "",
  "[BCLConvert_Data]",
  "Sample_ID,Index,Index2",
  "ZNZ-201,GAACTGAGCG,TCGTGGAGCG",
  "ZNZ-202,AGGTCAGATA,CTACAAGATA",
  "",
  "[Cloud_Settings]",
  "GeneratedVersion,1.4.0",
  "",
  "[Cloud_Data]",
  "Sample_ID,ProjectName,LibraryName,LibraryPrepKitName,IndexAdapterKitName",
  "ZNZ-201,Zanzibar2024,ZNZ-201_GAACTGAGCG_TCGTGGAGCG,IlluminaDNAPrep,IDTIlluminaUDIndexes",
  "ZNZ-202,Zanzibar2024,ZNZ-202_AGGTCAGATA_CTACAAGATA,IlluminaDNAPrep,IDTIlluminaUDIndexes",
].join("\n");

const NOVASEQ_LANE_SPLIT_V1 = [
  "[Header]",
  "Experiment Name,NOVA_LANES",
  "[Reads]",
  "151",
  "151",
  "[Data]",
  "Lane,Sample_ID,Sample_Name,Sample_Well,index,index2,Sample_Project",
  "1,ZNZ_301,ZNZ_301,A1,ACGTACGT,TTGGCCAA,Nova",
  "1,ZNZ_302,ZNZ_302,A2,CCGTACGT,TTGGCCAT,Nova",
  "2,ZNZ_301,ZNZ_301,A1,ACGTACGT,TTGGCCAA,Nova",
  "2,ZNZ_302,ZNZ_302,A3,CCGTACGT,TTGGCCAT,Nova",
].join("\n");

const EXCEL_SAVED = [
  "\uFEFF[Header],,,,,,",
  "Experiment Name,\"Run, with comma\",,,,,",
  ",,,,,,",
  "[Data],,,,,,",
  "sample_id,SAMPLE_NAME,sample_well,Index_ID,INDEX,Index2_ID,Index2",
  "ZNZ_401,\"ZNZ \"\"401\"\"\",P24,N701,taaggcga,,,",
  "ZNZ_402,ZNZ_402,I13,N702,cgtactag,S502,ctctctat",
  ",,,,,,",
].join("\r\n");

describe("parseIlluminaSampleSheet", () => {
  it("parses a MiSeq v1 sheet: header, reads, and data rows in sheet order", () => {
    const sheet = parseIlluminaSampleSheet(MISEQ_V1);
    expect(sheet.version).toBe("v1");
    expect(sheet.header).toMatchObject({ "Experiment Name": "ZNZ_MAD4HATTER_01", "Instrument Type": "MiSeq" });
    expect(sheet.runName).toBe("ZNZ_MAD4HATTER_01");
    expect(sheet.reads).toEqual({ read1Cycles: 151, read2Cycles: 151, index1Cycles: 8, index2Cycles: 8 });
    expect(sheet.rows.map((r) => r.sampleId)).toEqual(["ZNZ_101", "ZNZ_102", "NTC_1"]);
    expect(sheet.rows[0]).toMatchObject({
      sampleId: "ZNZ_101",
      sampleName: "ZNZ_101",
      plate: "P1",
      well: "A1",
      project: "Zanzibar",
      i7: "ATTACTCG",
      i5: "TATAGCCT",
      i7Id: "D701",
      i5Id: "D501",
    });
    expect(sheet.warnings).toEqual([]);
  });

  it("parses a NextSeq 2000 v2 sheet, filling the project from [Cloud_Data]", () => {
    const sheet = parseIlluminaSampleSheet(NEXTSEQ2000_V2);
    expect(sheet.version).toBe("v2");
    expect(sheet.runName).toBe("ZNZ_NS2K_07");
    expect(sheet.reads).toEqual({ read1Cycles: 151, read2Cycles: 151, index1Cycles: 10, index2Cycles: 10 });
    expect(sheet.rows).toEqual([
      {
        sampleId: "ZNZ-201",
        i7: "GAACTGAGCG",
        i5: "TCGTGGAGCG",
        project: "Zanzibar2024",
        libraryName: "ZNZ-201_GAACTGAGCG_TCGTGGAGCG",
        lanes: [],
      },
      {
        sampleId: "ZNZ-202",
        i7: "AGGTCAGATA",
        i5: "CTACAAGATA",
        project: "Zanzibar2024",
        libraryName: "ZNZ-202_AGGTCAGATA_CTACAAGATA",
        lanes: [],
      },
    ]);
    expect(sheet.otherSections["Cloud_Data"]?.[0]).toEqual([
      "Sample_ID",
      "ProjectName",
      "LibraryName",
      "LibraryPrepKitName",
      "IndexAdapterKitName",
    ]);
  });

  it("collapses rows repeated per lane into one sample, warning on conflicting fields", () => {
    const sheet = parseIlluminaSampleSheet(NOVASEQ_LANE_SPLIT_V1);
    expect(sheet.rows.map((r) => [r.sampleId, r.well, r.lanes])).toEqual([
      ["ZNZ_301", "A1", ["1", "2"]],
      ["ZNZ_302", "A2", ["1", "2"]],
    ]);
    expect(sheet.warnings).toHaveLength(1);
    expect(sheet.warnings[0]).toMatch(/ZNZ_302.*well.*A2.*A3/i);
  });

  it("tolerates an Excel-saved sheet: BOM, CRLF, quoted cells, trailing commas, any column case", () => {
    const sheet = parseIlluminaSampleSheet(EXCEL_SAVED);
    expect(sheet.runName).toBe("Run, with comma");
    expect(sheet.rows).toEqual([
      { sampleId: "ZNZ_401", sampleName: 'ZNZ "401"', well: "P24", i7Id: "N701", i7: "TAAGGCGA", lanes: [] },
      {
        sampleId: "ZNZ_402",
        sampleName: "ZNZ_402",
        well: "I13",
        i7Id: "N702",
        i7: "CGTACTAG",
        i5Id: "S502",
        i5: "CTCTCTAT",
        lanes: [],
      },
    ]);
    expect(sheet.warnings).toEqual([]);
  });

  it("rejects text with neither a [Data] nor a [BCLConvert_Data] section", () => {
    expect(() => parseIlluminaSampleSheet("[Header]\nRunName,x\n[Reads]\n151\n")).toThrow(
      /no \[Data\] or \[BCLConvert_Data\] section/
    );
  });
});

describe("Illumina SampleSheet upload as a sample-sheet layer", () => {
  const sheet = (dataHeader: string, ...rows: string[]) =>
    ["[Header]", "Experiment Name,RUN_X", "", "[Data]", dataHeader, ...rows].join("\n");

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
