import { describe, expect, it } from "vitest";
import { matchStagePayload } from "../src/sources/staging";
import type { EnaRemoteFastq, GDriveRemoteFastq } from "../src/types";

const ena = (run: string, mate: 1 | 2, size: number): EnaRemoteFastq => ({
  kind: "ena",
  name: `${run}_${mate}.fastq.gz`,
  size,
  url: `https://ftp.sra.ebi.ac.uk/vol1/fastq/${run}/${run}_${mate}.fastq.gz`,
  runAccession: run,
  mate,
});

describe("matchStagePayload", () => {
  it("pairs files by name, like the local and BaseSpace matchers", () => {
    const g = (name: string, size: number): GDriveRemoteFastq => ({ kind: "gdrive", fileId: name, name, size });
    const res = matchStagePayload(
      { files: [g("A_R1.fastq.gz", 10), g("A_R2.fastq.gz", 12), g("B-NTC_R1.fastq.gz", 1)], sourceLabel: "Drive" },
      ["ntc"]
    );
    expect(res.pairs.map((p) => p.sample)).toEqual(["A"]);
    expect(res.orphans).toEqual(["B-NTC_R1.fastq.gz"]);
    expect(res.totalBytes).toBe(22);
  });

  it("takes explicit pairs as given, bypassing name-based pairing, and keeps chemistryHint", () => {
    // Names that would never pair by filename rules.
    const r1 = { ...ena("SRR9", 1, 100), name: "weird-one.fastq.gz" };
    const r2 = { ...ena("SRR9", 2, 50), name: "other-name.fq.gz" };
    const neg = { ...ena("SRR8", 1, 5) };
    const res = matchStagePayload(
      {
        pairs: [
          { sample: "Patient-7", r1, r2, chemistryHint: "2colour" },
          { sample: "plate1-NEG", r1: neg, r2: ena("SRR8", 2, 5) },
        ],
        sourceLabel: "ENA",
      },
      ["neg"]
    );
    expect(res.pairs).toEqual([
      { sample: "Patient-7", r1, r2, totalBytes: 150, detectedRole: "sample", chemistryHint: "2colour" },
      {
        sample: "plate1-NEG",
        r1: neg,
        r2: ena("SRR8", 2, 5),
        totalBytes: 10,
        detectedRole: "neg",
      },
    ]);
    expect(res.negCount).toBe(1);
    expect(res.totalBytes).toBe(160);
    expect(res.orphans).toEqual([]);
  });

  it("treats unknown remote sizes as zero bytes", () => {
    const r1 = { ...ena("SRR1", 1, 0), size: null };
    const res = matchStagePayload({ pairs: [{ sample: "S", r1, r2: ena("SRR1", 2, 7) }], sourceLabel: "ENA" });
    expect(res.pairs[0]!.totalBytes).toBe(7);
  });

  it("keeps a remote descriptor's chemistryHint on name-matched pairs", () => {
    const g = (name: string): GDriveRemoteFastq => ({ kind: "gdrive", fileId: name, name, size: 1, chemistryHint: "4colour" });
    const res = matchStagePayload({ files: [g("A_R1.fastq.gz"), g("A_R2.fastq.gz")], sourceLabel: "Drive" });
    expect(res.pairs[0]!.chemistryHint).toBe("4colour");
    const plain = matchStagePayload({ files: [ena("SRR1", 1, 1), ena("SRR1", 2, 1)], sourceLabel: "ENA" });
    expect(plain.pairs[0]).not.toHaveProperty("chemistryHint");
  });

  it("carries inputSourceHints onto every staged pair, dropping secret-bearing entries", () => {
    const res = matchStagePayload({
      files: [ena("SRR1", 1, 1), ena("SRR1", 2, 1)],
      pairs: [{ sample: "P", r1: ena("SRR2", 1, 1), r2: ena("SRR2", 2, 1) }],
      sourceLabel: "ENA",
      inputSourceHints: { study: "PRJEB1", link: "https://x.example/f?X-Amz-Signature=abc", access_token: "t" },
    });
    expect(res.pairs).toHaveLength(2);
    for (const p of res.pairs) expect(p.inputSourceHints).toEqual({ study: "PRJEB1" });
    const none = matchStagePayload({ files: [ena("SRR1", 1, 1), ena("SRR1", 2, 1)], sourceLabel: "ENA" });
    expect(none.pairs[0]).not.toHaveProperty("inputSourceHints");
  });

  it("merges an explicit pair's own hints over the payload's, dropping secret-bearing ones", () => {
    const res = matchStagePayload({
      pairs: [
        { sample: "P", r1: ena("SRR2", 1, 1), r2: ena("SRR2", 2, 1), inputSourceHints: { read_count: "7", study: "own", token: "Bearer x" } },
        { sample: "Q", r1: ena("SRR3", 1, 1), r2: ena("SRR3", 2, 1) },
      ],
      sourceLabel: "ENA",
      inputSourceHints: { study: "PRJEB1" },
    });
    expect(res.pairs[0]!.inputSourceHints).toEqual({ study: "own", read_count: "7" });
    expect(res.pairs[1]!.inputSourceHints).toEqual({ study: "PRJEB1" });
  });

  it("keeps an explicit pair's role over the name-based guess, and guesses for pairs without one", () => {
    const res = matchStagePayload(
      {
        pairs: [
          { sample: "DS2-DC1-10k", r1: ena("SRR33216360", 1, 10), r2: ena("SRR33216360", 2, 10), role: "pos" },
          { sample: "AG-07-001", r1: ena("SRR33216516", 1, 10), r2: ena("SRR33216516", 2, 10) },
        ],
        sourceLabel: "ENA",
      },
      ["ntc"]
    );
    expect(res.pairs.map((p) => [p.sample, p.detectedRole])).toEqual([
      ["DS2-DC1-10k", "pos"],
      ["AG-07-001", "sample"],
    ]);
    expect(res.posCount).toBe(1);
  });
});
