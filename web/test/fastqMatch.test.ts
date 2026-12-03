import { describe, expect, it } from "vitest";
import { detectRoleFromName, matchFastqFiles, parseFastqName } from "../src/lib/fastqMatch";

function fakeFile(name: string, size = 1024): File {
  return new File([new Uint8Array(size)], name);
}

describe("FASTQ pairing and control detection", () => {
  it("parses Illumina and MADHatTeR R1/R2 names", () => {
    expect(parseFastqName("SiteA_MH_07_SMP0001_1A_R1.fastq.gz")).toEqual({
      sample: "SiteA_MH_07_SMP0001_1A",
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
    expect(detectRoleFromName("SiteA_MH_07_Run1_2025-01-15_CTRL001_1Kpos")).toEqual({
      role: "pos",
      strain: "Positive",
    });
    expect(detectRoleFromName("SiteA_MH_07_Run1_2025-01-15_NeagtiveControlG8_1A")).toEqual({
      role: "neg",
    });
  });
});
