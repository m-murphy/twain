import { describe, expect, it } from "vitest";
import { detectRoleFromName, matchControlStrain, matchFastqFiles, parseFastqName } from "../src/lib/fastqMatch";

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

describe("positive-control strain recognition from names", () => {
  it.each([
    ["7G8_ctrl", "7G8"],
    ["Pos-7g8-1000p", "7G8"],
    ["V1S_control", "V1/S"],
    ["ctrl_V1-S", "V1/S"],
    ["V1_S_A", "V1/S"],
    ["GB4_100k", "GB4"],
    ["FCR3", "FCR3"],
    ["W2mef_ctrl", "W2mef"],
    ["W2_ctrl", "W2"],
  ])("detects %s as positive control %s", (name, strain) => {
    expect(detectRoleFromName(name)).toEqual({ role: "pos", strain });
  });

  it.each([
    ["pos_K1", "K1"],
    ["k1_pos", "K1"],
    ["K1-ctrl", "K1"],
    ["ctrl-K1", "K1"],
    ["K1_10k", "K1"],
    ["Pf_K1", "K1"],
  ])("detects control-tagged %s as %s", (name, strain) => {
    expect(detectRoleFromName(name)).toEqual({ role: "pos", strain });
  });

  it.each(["K1", "k1", "K1_S12_L001", "K1_001", "Plate2_K1", "ZNZ_K1_S12", "Run3_K1_1A", "K12_045", "SK1_003"])(
    "does not treat bare K1 in filename %s as a control",
    (name) => {
      expect(detectRoleFromName(name)).toEqual({ role: "sample" });
      expect(matchControlStrain(name)).toBeUndefined();
    }
  );

  it("matches bare K1 only when explicit === true (dedicated role/strain column)", () => {
    expect(matchControlStrain("K1")).toBeUndefined();
    expect(matchControlStrain("k1")).toBeUndefined();
    expect(matchControlStrain("K1", { explicit: true })).toBe("K1");
    expect(matchControlStrain("k1", { explicit: true })).toBe("K1");
  });
});
