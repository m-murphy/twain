import { describe, expect, it } from "vitest";
import { parseIlluminaSampleSheet } from "../src/lib/illuminaSampleSheet";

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
