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
