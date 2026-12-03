import { describe, expect, it } from "vitest";
import { createPresignedLinkStore } from "../src/lib/remote/presignedLinkStore";
import { parseUrlList } from "../src/lib/cloud/urlList";
import { buildPresignedStage, pairParsedLinks } from "../src/lib/cloud/presignedStaging";
import type { LinkCheckResult } from "../src/lib/cloud/linkCheck";

const u = (name: string) => `https://b.s3.amazonaws.com/run/${name}?X-Amz-Signature=sekrit`;

describe("pairParsedLinks", () => {
  it("pairs R1/R2 by the FASTQ name rules and reports orphans and unpairable names", () => {
    const { links } = parseUrlList(
      [u("S1_L001_R1_001.fastq.gz"), u("S1_L001_R2_001.fastq.gz"), u("S2_R1.fq.gz"), u("weird.fastq.gz")].join("\n")
    );
    const plan = pairParsedLinks(links);
    expect(plan.pairs.map((p) => [p.sample, p.r1.fileName, p.r2.fileName])).toEqual([
      ["S1_L001", "S1_L001_R1_001.fastq.gz", "S1_L001_R2_001.fastq.gz"],
    ]);
    expect(plan.orphans).toEqual(["S2_R1.fq.gz"]);
    expect(plan.unpaired).toEqual(["weird.fastq.gz"]);
  });
});

describe("buildPresignedStage", () => {
  const { links } = parseUrlList([u("A_R1.fq.gz"), u("A_R2.fq.gz"), u("B_R1.fq.gz"), u("B_R2.fq.gz")].join("\n"));
  const plan = pairParsedLinks(links);
  const ok = (size: number | null): Omit<LinkCheckResult, "id"> => ({ size, expiryStatus: "unknown", diagnosis: null });

  it("stages pairs whose mates both passed, as secret-free presigned descriptors with checked sizes", () => {
    const store = createPresignedLinkStore();
    const results = new Map<string, Omit<LinkCheckResult, "id">>([
      [plan.pairs[0]!.r1.url, ok(100)],
      [plan.pairs[0]!.r2.url, ok(null)],
      [plan.pairs[1]!.r1.url, ok(5)],
      [plan.pairs[1]!.r2.url, { size: null, expiryStatus: "unknown", diagnosis: { code: "forbidden" } as LinkCheckResult["diagnosis"] }],
    ]);
    const stage = buildPresignedStage(plan.pairs, results, store);
    expect(stage.pairs.map((p) => p.sample)).toEqual(["A"]);
    expect(stage.pairs[0]!.r1).toMatchObject({ kind: "presigned", name: "A_R1.fq.gz", size: 100 });
    expect(stage.pairs[0]!.r2).toMatchObject({ kind: "presigned", size: null });
    expect(stage.excluded).toEqual([{ sample: "B", files: ["B_R2.fq.gz"] }]);
    expect(JSON.stringify(stage.pairs)).not.toContain("sekrit");
  });

  it("excludes pairs that were never checked", () => {
    const stage = buildPresignedStage(plan.pairs, new Map(), createPresignedLinkStore());
    expect(stage.pairs).toEqual([]);
    expect(stage.excluded.map((e) => e.sample)).toEqual(["A", "B"]);
  });
});
