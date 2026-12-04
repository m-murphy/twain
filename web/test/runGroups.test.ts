import { describe, expect, it } from "vitest";
import { groupPairsByRun, needsHeaderProbe, splitRunName } from "../src/lib/runGroups";
import type { EnaRemoteFastq, FastqMeta, MatchedFastqPair } from "../src/types";

function meta(over: Partial<FastqMeta> = {}): FastqMeta {
  return {
    instrument_id: null,
    platform: null,
    flowcell_id: null,
    sequencing_run: null,
    nextseq_used: false,
    chemistry_source: "default",
    multiple_runs_in_file: false,
    ...over,
  };
}

function enaPair(sample: string, instrumentModel: string, hint?: "2colour" | "4colour"): MatchedFastqPair {
  const mate = (m: 1 | 2): EnaRemoteFastq => ({
    kind: "ena",
    name: `${sample}_${m}.fastq.gz`,
    url: `https://ftp.sra.ebi.ac.uk/${sample}_${m}.fastq.gz`,
    runAccession: sample,
    mate: m,
    size: 10,
    sourceAttributes: { run_accession: sample, instrument_model: instrumentModel },
    ...(hint ? { chemistryHint: hint } : {}),
  });
  return {
    sample,
    r1: mate(1),
    r2: mate(2),
    totalBytes: 20,
    detectedRole: "sample",
    ...(hint ? { chemistryHint: hint } : {}),
  };
}

function localPair(sample: string): MatchedFastqPair {
  return {
    sample,
    r1: new File([""], `${sample}_R1.fastq.gz`),
    r2: new File([""], `${sample}_R2.fastq.gz`),
    totalBytes: 0,
    detectedRole: "sample",
  };
}

describe("groupPairsByRun", () => {
  it("groups by detected sequencing run when headers carry one", () => {
    const pairs = [localPair("a"), localPair("b"), localPair("c")];
    const groups = groupPairsByRun(pairs, {
      a: meta({ sequencing_run: "M01:12:FC1", nextseq_used: false, platform: "MiSeq" }),
      b: meta({ sequencing_run: "M01:12:FC1", nextseq_used: false, platform: "MiSeq" }),
      c: meta({ sequencing_run: "NB5:7:FC2", nextseq_used: true, platform: "NextSeq" }),
    });
    expect(groups.map((g) => [g.kind, g.label, g.pairs.map((p) => p.sample)])).toEqual([
      ["run", "M01:12:FC1", ["a", "b"]],
      ["run", "NB5:7:FC2", ["c"]],
    ]);
  });

  it("falls back to the archive instrument model when stripped headers carry no run ID", () => {
    const pairs = [
      enaPair("SRR1", "Illumina NextSeq 500", "2colour"),
      enaPair("SRR2", "Illumina MiSeq", "4colour"),
      enaPair("SRR3", "Illumina NextSeq 500", "2colour"),
      localPair("x"),
    ];
    const groups = groupPairsByRun(pairs, {
      SRR1: meta(),
      SRR2: meta(),
      SRR3: meta(),
      x: meta(),
    });
    expect(groups.map((g) => [g.kind, g.label, g.pairs.map((p) => p.sample)])).toEqual([
      ["instrument", "Illumina NextSeq 500", ["SRR1", "SRR3"]],
      ["instrument", "Illumina MiSeq", ["SRR2"]],
      ["unknown", "Unidentified run", ["x"]],
    ]);
    // The archive hint, not the header heuristic, decides the group's chemistry.
    expect(groups[0]!.twoColourCount).toBe(2);
    expect(groups[1]!.fourColourCount).toBe(1);
  });

  it("counts an explicit run chemistry over archive hints and header detection", () => {
    const pairs = [enaPair("SRR1", "Illumina NextSeq 500", "2colour"), localPair("x")];
    const probed = { SRR1: meta(), x: meta({ sequencing_run: "NB5:7:FC2", nextseq_used: true }) };
    const forced = groupPairsByRun(pairs, probed, { chemistry: "4colour" });
    expect(forced.map((g) => [g.twoColourCount, g.fourColourCount])).toEqual([
      [0, 1],
      [0, 1],
    ]);
    const auto = groupPairsByRun(pairs, probed, { chemistry: "auto" });
    expect(auto.map((g) => [g.twoColourCount, g.fourColourCount])).toEqual([
      [1, 0],
      [1, 0],
    ]);
  });

  it("names split submissions after the instrument model", () => {
    const groups = groupPairsByRun([enaPair("SRR1", "Illumina NextSeq 500"), localPair("x")], {
      SRR1: meta(),
      x: meta(),
    });
    expect(groups.map((g, i) => splitRunName(g, i, "PRJNA1"))).toEqual([
      "PRJNA1_Illumina-NextSeq-500",
      "PRJNA1_other_2",
    ]);
    expect(
      splitRunName(groupPairsByRun([localPair("a")], { a: meta({ sequencing_run: "M01:12:FC1" }) })[0]!, 0, "R")
    ).toBe("M01_12_FC1");
  });

  it("populates platforms from the archive instrument model when headers were not probed", () => {
    const groups = groupPairsByRun([enaPair("SRR1", "Illumina MiSeq", "4colour")], {});
    expect([...groups[0]!.platforms]).toEqual(["Illumina MiSeq"]);
    expect(groups[0]!.fourColourCount).toBe(1);
  });
});

describe("needsHeaderProbe", () => {
  it("skips probing for ENA pairs that already carry an instrument model or chemistry hint", () => {
    expect(needsHeaderProbe(enaPair("SRR1", "Illumina MiSeq", "4colour"))).toBe(false);
    expect(needsHeaderProbe(enaPair("SRR2", "Illumina NextSeq 500"))).toBe(false);
    expect(needsHeaderProbe(enaPair("SRR3", ""))).toBe(true);
    expect(needsHeaderProbe(localPair("sample1"))).toBe(true);
  });
});
