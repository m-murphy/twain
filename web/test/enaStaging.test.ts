/** ENA catalog runs → New Run stage payload, checked through `matchStagePayload` as New Run consumes it. */
import { describe, expect, it } from "vitest";
import { resolveEnaAccessions, type EnaRun, type EnaStageableRun } from "../src/lib/ena/catalog";
import { CURATED_EXAMPLES, curatedRunRoles } from "../src/lib/ena/curatedExamples";
import { enaStagePayload } from "../src/lib/ena/staging";
import { matchStagePayload } from "../src/sources/staging";
import { isRemoteFastq, type FastqInput } from "../src/types";
import srr11867614 from "./fixtures/ena/filereport-SRR11867614.tsv?raw";
import srr11867613 from "./fixtures/ena/filereport-SRR11867613.tsv?raw";
import err499391SingleEnd from "./fixtures/ena/filereport-ERR499391.tsv?raw";

const QUERY_TIME = "2026-12-03T10:15:00.000Z";

const fixtures: Record<string, string> = {
  SRR11867614: srr11867614,
  SRR11867613: srr11867613,
  ERR499391: err499391SingleEnd,
};

async function catalog(text: string): Promise<EnaRun[]> {
  const fn: typeof fetch = async (input) =>
    new Response(fixtures[new URL(String(input)).searchParams.get("accession") ?? ""] ?? "");
  return (await resolveEnaAccessions(text, { fetch: fn, now: () => new Date(QUERY_TIME) })).runs;
}

async function stageable(): Promise<EnaStageableRun> {
  const run = (await catalog("SRR11867614"))[0]!;
  if (run.availability !== "ok") throw new Error("fixture run should be stageable");
  return run;
}

function variant(base: EnaStageableRun, over: Partial<EnaStageableRun>): EnaStageableRun {
  return { ...base, ...over };
}

function enaInput(input: FastqInput) {
  if (!isRemoteFastq(input) || input.kind !== "ena") throw new Error("expected an ena descriptor");
  return input;
}

describe("enaStagePayload", () => {
  it("stages ok runs as explicit pairs of ena descriptors named by sample alias", async () => {
    const runs = await catalog("SRR11867614 SRR11867613 ERR499391");
    const payload = enaStagePayload(runs);
    const res = matchStagePayload(payload);
    expect(res.pairs.map((p) => p.sample)).toEqual(["19CIxx00x0215PfB1191", "19xxxx00x0023PfB1191"]);
    expect(res.totalBytes).toBe(15812449 + 18074777 + 37086946 + 37727521);
    expect(payload.sourceLabel).toBe("ENA");
    expect(payload.suggestedRunName).toBe("PRJNA428490");

    const r1 = enaInput(res.pairs[0]!.r1);
    const r2 = enaInput(res.pairs[0]!.r2);
    expect(r1).toEqual({
      kind: "ena",
      name: "SRR11867614_1.fastq.gz",
      url: "https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR118/014/SRR11867614/SRR11867614_1.fastq.gz",
      runAccession: "SRR11867614",
      mate: 1,
      size: 15812449,
      expectedMd5: "052bbcdb980600ff9d7a8d42c72cc942",
      chemistryHint: "4colour",
      sourceAttributes: {
        study_accession: "PRJNA428490",
        secondary_study_accession: "SRP128900",
        run_accession: "SRR11867614",
        sample_accession: "SAMN15037156",
        secondary_sample_accession: "SRS6729676",
        experiment_accession: "SRX8418045",
        instrument_model: "Illumina MiSeq",
        ena_query_time: QUERY_TIME,
      },
    });
    expect(r2).toMatchObject({ name: "SRR11867614_2.fastq.gz", mate: 2, size: 18074777 });
  });

  it("falls back from sample alias to sample title to run accession, sanitised", async () => {
    const base = await stageable();
    const runs = [
      variant(base, { runAccession: "SRR1000001", sampleAlias: "plate 1/A01", sampleTitle: "ignored" }),
      variant(base, { runAccession: "SRR1000002", sampleAlias: "", sampleTitle: "Isolate E00.7866" }),
      variant(base, { runAccession: "SRR1000003", sampleAlias: "", sampleTitle: "" }),
      variant(base, { runAccession: "SRR1000004", sampleAlias: "..", sampleTitle: "" }),
    ];
    expect(matchStagePayload(enaStagePayload(runs)).pairs.map((p) => p.sample)).toEqual([
      "plate-1-A01",
      "Isolate-E00-7866",
      "SRR1000003",
      "SRR1000004",
    ]);
  });

  it("suffixes every colliding name with its run accession, independent of order", async () => {
    const base = await stageable();
    const a = variant(base, { runAccession: "SRR2000001", sampleAlias: "S1" });
    const b = variant(base, { runAccession: "SRR2000002", sampleAlias: "S1" });
    const c = variant(base, { runAccession: "SRR2000003", sampleAlias: "S2" });
    const names = (runs: EnaRun[]) => matchStagePayload(enaStagePayload(runs)).pairs.map((p) => p.sample).sort();
    expect(names([a, b, c])).toEqual(["S1_SRR2000001", "S1_SRR2000002", "S2"]);
    expect(names([c, b, a])).toEqual(names([a, b, c]));
  });

  it("names a multi-study selection ENA_<first run>_+N, N counting the other runs", async () => {
    const base = await stageable();
    const sibling = variant(base, { runAccession: "SRR4000002", sampleAlias: "sib" });
    const other = variant(base, { runAccession: "ERR4000001", studyAccession: "PRJEB6285", sampleAlias: "x" });
    expect(enaStagePayload([base, sibling, other]).suggestedRunName).toBe(`ENA_${base.runAccession}_+2`);
  });

  it("carries the instrument model's chemistry hint on the catalog row, descriptors and staged pair", async () => {
    const [miseq, gs] = await catalog("SRR11867614 ERR499391");
    expect(miseq!.chemistryHint).toBe("4colour");
    expect(gs!.chemistryHint).toBeUndefined();

    const base = await stageable();
    const res = matchStagePayload(
      enaStagePayload([
        variant(base, { runAccession: "SRR5000001", sampleAlias: "a", instrumentModel: "NextSeq 500", chemistryHint: "2colour" }),
        variant(base, { runAccession: "SRR5000002", sampleAlias: "b", instrumentModel: "Illumina MiSeq", chemistryHint: "4colour" }),
        variant(base, { runAccession: "SRR5000003", sampleAlias: "c", instrumentModel: "Ion Torrent PGM", chemistryHint: undefined }),
      ])
    );
    expect(res.pairs.map((p) => p.chemistryHint)).toEqual(["2colour", "4colour", undefined]);
    expect(enaInput(res.pairs[0]!.r1).chemistryHint).toBe("2colour");
    expect(enaInput(res.pairs[0]!.r2).chemistryHint).toBe("2colour");
    expect(enaInput(res.pairs[2]!.r1)).not.toHaveProperty("chemistryHint");
  });

  it("carries each run's ENA read_count in its pair's input-source hints (the .sra spot check) when the fast path exists", async () => {
    const run = await stageable();
    const runs = [variant(run, { readCount: 6340 }), variant(run, { runAccession: "SRR2", sampleAlias: "B", readCount: null })];
    const res = matchStagePayload(enaStagePayload(runs, { readCount: true }));
    expect(res.pairs[0]!.inputSourceHints).toEqual({ read_count: "6340" });
    expect(res.pairs[1]).not.toHaveProperty("inputSourceHints");
    // Without an SRA proxy, staging is as before the fast path.
    expect(matchStagePayload(enaStagePayload(runs)).pairs[0]).not.toHaveProperty("inputSourceHints");
  });

  it("stages curated controls as positive controls and leaves field samples to name rules", async () => {
    const base = await stageable();
    const workshop = CURATED_EXAMPLES.find((ex) => ex.id === "prjna1252738-workshop")!;
    const runRoles = curatedRunRoles(workshop.runs);
    expect(runRoles).toEqual({ SRR33216365: "pos", SRR33216364: "pos", SRR33216357: "pos", SRR33216360: "pos" });

    const runs = workshop.runs.map((r) => variant(base, { runAccession: r.run, sampleAlias: r.sampleAlias }));
    const payload = enaStagePayload(runs, { runRoles });
    const roleOf = Object.fromEntries((payload.pairs ?? []).map((p) => [p.sample, p.role]));
    expect(roleOf["DS2-DC1-10"]).toBe("pos");
    expect(roleOf["DS2-DC1-100"]).toBe("pos");
    expect(roleOf["DS2-DC1-1K"]).toBe("pos");
    expect(roleOf["DS2-DC1-10k"]).toBe("pos");
    expect(payload.pairs!.find((p) => p.sample === "AG-07-001")).not.toHaveProperty("role");

    const matched = matchStagePayload(payload);
    expect(matched.posCount).toBe(4);
    expect(matched.pairs.find((p) => p.sample === "AG-07-001")!.detectedRole).toBe("sample");
    expect(matched.pairs.find((p) => p.sample === "DS2-DC1-10k")!.detectedRole).toBe("pos");
    // Without roles, the DS2-DC1 names alone don't mark them as controls.
    expect(matchStagePayload(enaStagePayload(runs)).posCount).toBe(0);
  });
});
