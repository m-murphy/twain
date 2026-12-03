import { describe, expect, it } from "vitest";
import { detectRoleFromName, matchFastqFiles, parseFastqName } from "../src/lib/fastqMatch";

function fakeFile(name: string, size = 1024): File {
  return new File([new Uint8Array(size)], name);
}

describe("FASTQ pairing and control detection", () => {
  it("parses Illumina and MADHatTeR R1/R2 names", () => {
    expect(parseFastqName("Zanz_MH_07_1016151583_1A_R1.fastq.gz")).toEqual({
      sample: "Zanz_MH_07_1016151583_1A",
      mate: 1,
    });
    expect(parseFastqName("SampleA_S12_L001_R2_001.fastq.gz")).toEqual({
      sample: "SampleA_S12_L001",
      mate: 2,
    });
    expect(parseFastqName("readme.txt")).toBeNull();
  });

  it("matches pairs, detects controls, and flags orphans", () => {
    const res = matchFastqFiles([
      fakeFile("S1_R1.fastq.gz", 500),
      fakeFile("S1_R2.fastq.gz", 600),
      fakeFile("NTC_water_R1.fastq.gz", 100),
      fakeFile("NTC_water_R2.fastq.gz", 100),
      fakeFile("3D7_ctrl_R1.fastq.gz", 400),
      fakeFile("3D7_ctrl_R2.fastq.gz", 400),
      fakeFile("Orphan_R1.fastq.gz", 200),
    ]);
    expect(res.pairs).toHaveLength(3);
    expect(res.orphans).toEqual(["Orphan_R1.fastq.gz"]);
    expect(res.negCount).toBe(1);
    expect(res.posCount).toBe(1);
    expect(res.totalBytes).toBe(2100);
    expect(detectRoleFromName("Dd2_control")).toEqual({ role: "pos", strain: "Dd2" });
    expect(detectRoleFromName("Zanz_MH_07_AE_2024-08-16_8068183650_1Kpos")).toEqual({
      role: "pos",
      strain: "Positive",
    });
    expect(detectRoleFromName("Zanz_MH_07_AE_2024-08-16_NeagtiveControlG8_1A")).toEqual({
      role: "neg",
    });
  });
});
