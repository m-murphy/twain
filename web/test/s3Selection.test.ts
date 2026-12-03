import { describe, expect, it } from "vitest";
import { createS3Client } from "../src/lib/s3/client";
import type { S3Object } from "../src/lib/s3/client";
import { connectionIdFor } from "../src/lib/s3/connectionProfiles";
import type { S3Connection } from "../src/lib/s3/providers";
import {
  buildS3StagePairs,
  filterObjects,
  listFastqsRecursive,
  planS3Selection,
  s3Descriptor,
  stagePrefixFor,
  suggestRunName,
} from "../src/lib/s3/selection";
import { matchStagePayload } from "../src/sources/staging";

const obj = (key: string, size = 100): S3Object => ({ key, size });
const MINIO: S3Connection = { provider: "minio", bucket: "seq-runs", endpoint: "https://minio.lab.example:9000" };
const CTX = { connectionId: connectionIdFor(MINIO), connection: MINIO, prefix: "2026-11/plate-a/" };

describe("filterObjects", () => {
  const objects = [
    obj("2026-11/plate-a/S1_R1.fastq.gz"),
    obj("2026-11/plate-a/S1_R2.fastq.gz"),
    obj("2026-11/plate-a/NTC_R1.fastq.gz"),
    obj("2026-11/plate-a/sub/P2_S1_R1.fq.gz"),
    obj("2026-11/plate-a/SampleSheet.csv"),
  ];
  const keys = (pattern: string) => filterObjects(objects, pattern, "2026-11/plate-a/").map((o) => o.key.slice(16));

  it("keeps everything for an empty pattern", () => {
    expect(keys("  ")).toHaveLength(5);
  });

  it("matches plain text as a case-insensitive substring of the path below the prefix", () => {
    expect(keys("ntc")).toEqual(["NTC_R1.fastq.gz"]);
    expect(keys("sub/")).toEqual(["sub/P2_S1_R1.fq.gz"]);
    // The browsed prefix itself is not part of the match.
    expect(keys("plate-a")).toEqual([]);
  });

  it("matches a slash-free glob against the file name", () => {
    expect(keys("S1_*")).toEqual(["S1_R1.fastq.gz", "S1_R2.fastq.gz"]);
    expect(keys("*_R1.f*q.gz")).toEqual(["S1_R1.fastq.gz", "NTC_R1.fastq.gz", "sub/P2_S1_R1.fq.gz"]);
    expect(keys("s?_r2*")).toEqual(["S1_R2.fastq.gz"]);
    expect(keys("[NP]*")).toEqual(["NTC_R1.fastq.gz", "sub/P2_S1_R1.fq.gz"]);
  });

  it("matches a glob with a slash against the relative path, `*` within one folder and `**` across folders", () => {
    expect(keys("*/*.fq.gz")).toEqual(["sub/P2_S1_R1.fq.gz"]);
    expect(keys("*.fq.gz")).toEqual(["sub/P2_S1_R1.fq.gz"]);
    expect(keys("**/*R1*")).toEqual(["sub/P2_S1_R1.fq.gz"]);
  });
});

describe("planS3Selection", () => {
  it("pairs R1/R2 within a folder and reports orphans, unnamed FASTQs and the paired total", () => {
    const plan = planS3Selection([
      obj("run/S2_R2.fastq.gz", 20),
      obj("run/S1_R1.fastq.gz", 10),
      obj("run/S1_R2.fastq.gz", 11),
      obj("run/S2_R1.fastq.gz", 21),
      obj("run/NTC_R1.fastq.gz", 5),
      obj("run/reads.fastq.gz", 7),
      obj("run/notes.txt", 1),
    ]);
    expect(plan.pairs.map((p) => [p.sample, p.r1.key, p.r2.key])).toEqual([
      ["S1", "run/S1_R1.fastq.gz", "run/S1_R2.fastq.gz"],
      ["S2", "run/S2_R1.fastq.gz", "run/S2_R2.fastq.gz"],
    ]);
    expect(plan.orphans).toEqual(["run/NTC_R1.fastq.gz"]);
    expect(plan.unpaired).toEqual(["run/reads.fastq.gz"]);
    expect(plan.duplicates).toEqual([]);
    expect(plan.pairedBytes).toBe(62);
    expect(plan.fastqCount).toBe(6);
  });

  it("does not pair mates from different folders", () => {
    const plan = planS3Selection([obj("a/S1_R1.fastq.gz"), obj("b/S1_R2.fastq.gz")]);
    expect(plan.pairs).toEqual([]);
    expect(plan.orphans).toEqual(["a/S1_R1.fastq.gz", "b/S1_R2.fastq.gz"]);
  });

  it("keeps the first folder's pair when a sample name repeats in another folder and lists the rest as duplicates", () => {
    const plan = planS3Selection([
      obj("b/S1_R1.fastq.gz"),
      obj("b/S1_R2.fastq.gz"),
      obj("a/S1_R1.fastq.gz"),
      obj("a/S1_R2.fastq.gz"),
    ]);
    expect(plan.pairs.map((p) => p.r1.key)).toEqual(["a/S1_R1.fastq.gz"]);
    expect(plan.duplicates).toEqual(["b/S1_R1.fastq.gz", "b/S1_R2.fastq.gz"]);
  });
});

describe("suggestRunName", () => {
  it("uses the prefix's last segment", () => {
    expect(suggestRunName("deliveries/2026-11-plate-A/")).toBe("2026-11-plate-A");
    expect(suggestRunName("one")).toBe("one");
  });

  it("suggests nothing at the bucket root", () => {
    expect(suggestRunName("")).toBeUndefined();
  });
});

describe("stagePrefixFor", () => {
  it("keeps the browsed prefix when every selected key is under it", () => {
    expect(stagePrefixFor("d/plate-a/", ["d/plate-a/fastq/S1_R1.fq", "d/plate-a/fastq/S1_R2.fq"])).toBe("d/plate-a/");
  });

  it("falls back to the deepest folder shared by the keys when the selection spans other prefixes", () => {
    expect(stagePrefixFor("d/plate-b/", ["d/plate-a/S1_R1.fq", "d/plate-c/x/S2_R1.fq"])).toBe("d/");
    expect(stagePrefixFor("x/", ["a/S1_R1.fq", "b/S1_R2.fq"])).toBe("");
  });
});

describe("s3 descriptors", () => {
  it("carry endpoint, bucket, key, size and the browsed prefix, with no secrets, and survive structuredClone", () => {
    const d = s3Descriptor(CTX, obj("2026-11/plate-a/sub/S1_R1.fastq.gz", 1234));
    expect(structuredClone(d)).toEqual({
      kind: "s3",
      name: "S1_R1.fastq.gz",
      size: 1234,
      connectionId: CTX.connectionId,
      endpointHost: "minio.lab.example:9000",
      bucket: "seq-runs",
      key: "2026-11/plate-a/sub/S1_R1.fastq.gz",
      region: "us-east-1",
      addressing: "path",
      sourceAttributes: { prefix: "2026-11/plate-a/" },
    });
  });

  it("stage as explicit pairs that the staging matcher keeps", () => {
    const plan = planS3Selection([obj("2026-11/plate-a/NTC_R1.fastq.gz"), obj("2026-11/plate-a/NTC_R2.fastq.gz")]);
    const pairs = buildS3StagePairs(plan, CTX);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.r1).toMatchObject({ kind: "s3", key: "2026-11/plate-a/NTC_R1.fastq.gz" });
    const matched = matchStagePayload({ pairs, sourceLabel: "Cloud storage" });
    expect(matched.pairs.map((p) => p.sample)).toEqual(["NTC"]);
    expect(matched.pairs[0]!.detectedRole).toBe("neg");
  });
});

describe("listFastqsRecursive", () => {
  it("lists every page without a delimiter and keeps only FASTQ objects", async () => {
    const urls: URL[] = [];
    const pages = [
      `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok</NextContinuationToken>
        <Contents><Key>p/a/S1_R1.fastq.gz</Key><Size>3</Size></Contents>
        <Contents><Key>p/a/readme.txt</Key><Size>1</Size></Contents></ListBucketResult>`,
      `<ListBucketResult><IsTruncated>false</IsTruncated>
        <Contents><Key>p/b/S1_R2.fq</Key><Size>4</Size></Contents></ListBucketResult>`,
    ];
    const fetch = (async (input: RequestInfo | URL) => {
      urls.push(new URL(String(input)));
      return new Response(pages.shift(), { status: 200 });
    }) as typeof globalThis.fetch;
    const client = createS3Client({ connection: MINIO, credentials: { accessKeyId: "AK", secretAccessKey: "SK" }, fetch, isOriginAllowed: () => true });
    const progress: number[] = [];
    const result = await listFastqsRecursive(client, "p/", { onProgress: (n) => progress.push(n) });
    expect(result.objects.map((o) => o.key)).toEqual(["p/a/S1_R1.fastq.gz", "p/b/S1_R2.fq"]);
    expect(result.complete).toBe(true);
    expect(progress).toEqual([2, 3]);
    expect(urls.every((u) => !u.searchParams.has("delimiter"))).toBe(true);
    expect(urls[1]!.searchParams.get("continuation-token")).toBe("tok");
  });
});
