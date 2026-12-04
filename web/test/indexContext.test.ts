import { describe, expect, it } from "vitest";
import { buildIndexContext, indexExportCells, sharedIndexBetween } from "../src/lib/indexContext";
import type { SampleMeta } from "../src/types";

function meta(rows: SampleMeta[]): Record<string, SampleMeta> {
  return Object.fromEntries(rows.map((r) => [r.sample, r]));
}

describe("buildIndexContext", () => {
  it("reports no partners and unique dual indexing when every i7 and i5 is distinct", () => {
    const ctx = buildIndexContext(
      meta([
        { sample: "S1", i7: "ATTACTCG", i5: "TATAGCCT", i7Id: "D701", i5Id: "D501" },
        { sample: "S2", i7: "TCCGGAGA", i5: "ATAGAGGC", i7Id: "D702", i5Id: "D502" },
      ])
    );
    expect(ctx).toMatchObject({
      hasIndexes: true,
      sharedI7Groups: 0,
      sharedI5Groups: 0,
      uniqueDualIndexed: true,
    });
    expect(ctx.samples.get("S1")).toEqual({
      i7: "ATTACTCG",
      i5: "TATAGCCT",
      i7Id: "D701",
      i5Id: "D501",
      sharesI7With: [],
      sharesI5With: [],
      library: "S1",
    });
  });

  it("lists partners for combinatorial indexing where one i7 pairs with several i5s", () => {
    // 2 i7 x 2 i5 combinatorial grid: each sample shares its i7 with one and its i5 with one.
    const ctx = buildIndexContext(
      meta([
        { sample: "S10", i7: "ATTACTCG", i5: "TATAGCCT" },
        { sample: "S2", i7: "ATTACTCG", i5: "ATAGAGGC" },
        { sample: "S3", i7: "TCCGGAGA", i5: "TATAGCCT" },
        { sample: "S4", i7: "TCCGGAGA", i5: "ATAGAGGC" },
        { sample: "S1", i7: "attactcg", i5: "CCTATCCT" },
      ])
    );
    expect(ctx).toMatchObject({ sharedI7Groups: 2, sharedI5Groups: 2, uniqueDualIndexed: false });
    expect(ctx.samples.get("S10")).toMatchObject({
      sharesI7With: ["S1", "S2"],
      sharesI5With: ["S3"],
    });
    expect(ctx.samples.get("S1")).toMatchObject({ i7: "ATTACTCG", sharesI5With: [] });
  });

  it("compares i5 as written without reverse-complementing", () => {
    // AGGCTATA is the reverse complement of TATAGCCT.
    const ctx = buildIndexContext(
      meta([
        { sample: "A", i7: "ATTACTCG", i5: "TATAGCCT" },
        { sample: "B", i7: "TCCGGAGA", i5: "AGGCTATA" },
      ])
    );
    expect(ctx.samples.get("A")?.sharesI5With).toEqual([]);
    expect(ctx.uniqueDualIndexed).toBe(true);
  });

  it("handles single-indexed sheets: i7 partners only, never unique dual indexed", () => {
    const ctx = buildIndexContext(
      meta([
        { sample: "S1", i7: "ATTACTCG" },
        { sample: "S2", i7: "TCCGGAGA" },
        { sample: "S3", i7: "TCCGGAGA" },
      ])
    );
    expect(ctx).toMatchObject({
      hasIndexes: true,
      sharedI7Groups: 1,
      sharedI5Groups: 0,
      uniqueDualIndexed: false,
    });
    expect(ctx.samples.get("S2")).toMatchObject({ sharesI7With: ["S3"], sharesI5With: [] });
    expect(ctx.samples.get("S2")?.i5).toBeUndefined();
  });

  it("reports no index context when sampleMeta is missing or has no indexes", () => {
    for (const input of [undefined, {}, meta([{ sample: "S1", well: "A1" }, { sample: "S2", i7: " " }])]) {
      const ctx = buildIndexContext(input);
      expect(ctx).toMatchObject({
        hasIndexes: false,
        sharedI7Groups: 0,
        sharedI5Groups: 0,
        uniqueDualIndexed: false,
      });
      expect(ctx.samples.size).toBe(0);
    }
  });
});

describe("sharedIndexBetween", () => {
  const ctx = buildIndexContext(
    meta([
      { sample: "NEG1", i7: "ATTACTCG", i5: "TATAGCCT" },
      { sample: "ZNZ_101", i7: "ATTACTCG", i5: "ATAGAGGC" },
      { sample: "ZNZ_102", i7: "ATTACTCG", i5: "TATAGCCT" },
      { sample: "ZNZ_103", i7: "TCCGGAGA", i5: "CCTATCCT" },
    ])
  );

  it("returns the shared sequences for two samples", () => {
    expect(sharedIndexBetween(ctx, "NEG1", "ZNZ_101")).toEqual({ i7: "ATTACTCG" });
    expect(sharedIndexBetween(ctx, "NEG1", "ZNZ_102")).toEqual({
      i7: "ATTACTCG",
      i5: "TATAGCCT",
    });
  });

  it("returns null when nothing is shared, a sample is unknown, or a sample is compared with itself", () => {
    expect(sharedIndexBetween(ctx, "NEG1", "ZNZ_103")).toBeNull();
    expect(sharedIndexBetween(ctx, "NEG1", "MISSING")).toBeNull();
    expect(sharedIndexBetween(ctx, "NEG1", "NEG1")).toBeNull();
  });
});

describe("indexExportCells", () => {
  it("gives i7, i5 and semicolon-joined partners for an indexed sample", () => {
    const ctx = buildIndexContext(
      meta([
        { sample: "S1", i7: "ATTACTCG", i5: "TATAGCCT" },
        { sample: "S2", i7: "ATTACTCG", i5: "ATAGAGGC" },
        { sample: "S3", i7: "ATTACTCG", i5: "CCTATCCT" },
      ])
    );
    expect(indexExportCells(ctx, "S1")).toEqual(["ATTACTCG", "TATAGCCT", "S2;S3", ""]);
  });

  it("gives empty cells for runs or samples without indexes", () => {
    expect(indexExportCells(buildIndexContext(undefined), "S1")).toEqual(["", "", "", ""]);
  });
});

describe("lane-split libraries and multiple flowcells", () => {
  // NovaSeq/NextSeq lane splits: one sheet row, one FASTQ pair per lane, all with the same indexes.
  const lanes = (lib: string, i7: string, i5: string, sheetSampleId = lib): SampleMeta[] =>
    [1, 2, 3, 4].map((l) => ({ sample: `${lib}_L00${l}`, sheetSampleId, i7, i5 }));

  it("never flags the lanes of one library as sharing an index, and keeps unique dual indexing", () => {
    const ctx = buildIndexContext(
      meta([...lanes("Lib1", "ATTACTCG", "TATAGCCT"), ...lanes("Lib2", "TCCGGAGA", "ATAGAGGC")])
    );
    expect(ctx.sharedI7Groups).toBe(0);
    expect(ctx.sharedI5Groups).toBe(0);
    expect(ctx.uniqueDualIndexed).toBe(true);
    expect(ctx.samples.get("Lib1_L001")).toMatchObject({ sharesI7With: [], sharesI5With: [] });
    expect(sharedIndexBetween(ctx, "Lib1_L001", "Lib1_L003")).toBeNull();
  });

  it("still flags two different libraries with the same index, naming each lane", () => {
    const ctx = buildIndexContext(
      meta([...lanes("Lib1", "ATTACTCG", "TATAGCCT"), ...lanes("Lib2", "ATTACTCG", "ATAGAGGC")])
    );
    expect(ctx.sharedI7Groups).toBe(1);
    expect(ctx.uniqueDualIndexed).toBe(false);
    expect(ctx.samples.get("Lib1_L001")!.sharesI7With).toEqual(["Lib2_L001", "Lib2_L002", "Lib2_L003", "Lib2_L004"]);
    expect(sharedIndexBetween(ctx, "Lib1_L001", "Lib2_L002")).toEqual({ i7: "ATTACTCG" });
  });

  it("compares samples only within their flowcell when it's known", () => {
    const m = meta([
      { sample: "A_S1", i7: "ATTACTCG", i5: "TATAGCCT" },
      { sample: "B_S1", i7: "ATTACTCG", i5: "TATAGCCT" },
      { sample: "A_S2", i7: "TCCGGAGA", i5: "ATAGAGGC" },
      { sample: "A_S3", i7: "TCCGGAGA", i5: "GGCTCTGA" },
    ]);
    const flowcell = (s: string) => (s.startsWith("A_") ? "HFLOWA" : "HFLOWB");
    const ctx = buildIndexContext(m, flowcell);
    expect(ctx.samples.get("A_S1")!.sharesI7With).toEqual([]);
    expect(sharedIndexBetween(ctx, "A_S1", "B_S1")).toBeNull();
    // Same flowcell, same i7: still flagged.
    expect(ctx.samples.get("A_S2")!.sharesI7With).toEqual(["A_S3"]);
    expect(ctx.sharedI7Groups).toBe(1);
    // Without run information every sample is compared, as before.
    expect(buildIndexContext(m).samples.get("A_S1")!.sharesI7With).toEqual(["B_S1"]);
  });

  it("treats an unknown flowcell the same way in partner lists and pairwise checks", () => {
    const m = meta([
      { sample: "A_S1", i7: "ATTACTCG", i5: "TATAGCCT" },
      { sample: "U_S1", i7: "ATTACTCG", i5: "GGCTCTGA" },
      { sample: "U_S2", i7: "ATTACTCG", i5: "AGGCGAAG" },
    ]);
    // A_S1 is on a known flowcell; the U_ samples' flowcell is unknown.
    const ctx = buildIndexContext(m, (s) => (s.startsWith("A_") ? "HFLOWA" : undefined));
    const names = [...ctx.samples.keys()];
    for (const a of names) {
      for (const b of names) {
        if (a === b) continue;
        const listed = ctx.samples.get(a)!.sharesI7With.includes(b);
        expect(sharedIndexBetween(ctx, a, b)?.i7 !== undefined, `${a} vs ${b}`).toBe(listed);
      }
    }
    expect(ctx.samples.get("A_S1")!.sharesI7With).toEqual([]);
    expect(sharedIndexBetween(ctx, "A_S1", "U_S1")).toBeNull();
    expect(ctx.samples.get("U_S1")!.sharesI7With).toEqual(["U_S2"]);
    expect(sharedIndexBetween(ctx, "U_S1", "U_S2")).toEqual({ i7: "ATTACTCG" });
  });

  it("flowcellOf reads the flowcell, else the sequencing run, from demux summaries", async () => {
    const { flowcellOf } = await import("../src/lib/indexContext");
    const of = flowcellOf([
      { sample: "S1", flowcell_id: "HFC1", sequencing_run: "R1" },
      { sample: "S2", flowcell_id: null, sequencing_run: "R2" },
      { sample: "S3", flowcell_id: null, sequencing_run: null },
    ]);
    expect([of("S1"), of("S2"), of("S3"), of("S4")]).toEqual(["HFC1", "R2", undefined, undefined]);
  });
});
