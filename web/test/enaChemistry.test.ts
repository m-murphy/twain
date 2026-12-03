import { describe, expect, it } from "vitest";
import { chemistryHintForInstrument, chemistrySourceLabel } from "../src/lib/ena/chemistry";

describe("chemistryHintForInstrument", () => {
  it.each([
    "NextSeq 500",
    "Illumina NextSeq 500",
    "NextSeq 550",
    "Illumina NextSeq 1000",
    "NextSeq 2000",
    "Illumina NovaSeq 6000",
    "Illumina NovaSeq X",
    "Illumina NovaSeq X Plus",
    "Illumina iSeq 100",
    "Illumina MiniSeq",
  ])("%s is 2-colour", (model) => {
    expect(chemistryHintForInstrument(model)).toBe("2colour");
  });

  it.each([
    "Illumina MiSeq",
    "Illumina HiSeq 2000",
    "Illumina HiSeq 2500",
    "Illumina HiSeq 3000",
    "Illumina HiSeq 4000",
    "HiSeq X Ten",
    "HiSeq X Five",
    "Illumina HiSeq X",
    "Illumina Genome Analyzer",
    "Illumina Genome Analyzer II",
    "Illumina Genome Analyzer IIx",
  ])("%s is 4-colour", (model) => {
    expect(chemistryHintForInstrument(model)).toBe("4colour");
  });

  it.each([
    "",
    "unspecified",
    "Illumina HiSeq 1000",
    "Illumina HiScanSQ",
    "454 GS FLX",
    "Ion Torrent PGM",
    "PacBio RS II",
    "MinION",
    "Element AVITI",
    "DNBSEQ-G400",
  ])("%j has no hint, so auto detection stays in charge", (model) => {
    expect(chemistryHintForInstrument(model)).toBeUndefined();
  });
});

describe("chemistrySourceLabel", () => {
  const ena = { provider: "ena" as const, attributes: { instrument_model: "Illumina NextSeq 500" } };

  it("credits the archive instrument model when the run option is auto", () => {
    expect(chemistrySourceLabel({ runChemistry: "auto", inputSource: ena })).toBe(
      "ENA instrument_model: Illumina NextSeq 500"
    );
  });

  it("credits the run option when the user chose a chemistry, even over an archive hint", () => {
    expect(chemistrySourceLabel({ runChemistry: "4colour", inputSource: ena })).toBe("Run option (4-colour)");
  });

  it("falls back to read-based detection for unknown instruments and local files", () => {
    const unknown = { provider: "ena" as const, attributes: { instrument_model: "Ion Torrent PGM" } };
    expect(chemistrySourceLabel({ runChemistry: "auto", inputSource: unknown })).toBe("Detected from reads");
    expect(chemistrySourceLabel({ runChemistry: "auto", inputSource: undefined })).toBe("Detected from reads");
  });
});
