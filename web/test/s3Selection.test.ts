import { describe, expect, it } from "vitest";
import { createS3Client, type ListObjectsOptions, type ListObjectsPage, type S3Client, type S3Object } from "../src/lib/s3/client";
import { connectionIdFor } from "../src/lib/s3/connectionProfiles";
import { breadcrumbsFor, isFastqKey, listPrefix, parsePrefixInput } from "../src/lib/s3/prefixBrowser";
import type { S3Connection } from "../src/lib/s3/providers";
import { filterObjects, listFastqsRecursive, planS3Selection, s3Descriptor, stagePrefixFor, suggestRunName } from "../src/lib/s3/selection";
import { fakeS3Fetch, listXml } from "./fixtures/fakeS3";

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
  it("uses the prefix's last segment, and suggests nothing at the bucket root", () => {
    expect(suggestRunName("deliveries/2026-11-plate-A/")).toBe("2026-11-plate-A");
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
});

describe("listFastqsRecursive", () => {
  it("lists every page without a delimiter and keeps only FASTQ objects", async () => {
    const { fetch, requests } = fakeS3Fetch([
      { status: 200, body: listXml([{ key: "p/a/S1_R1.fastq.gz", size: 3 }, "p/a/readme.txt"], { truncated: true, nextToken: "tok" }) },
      { status: 200, body: listXml([{ key: "p/b/S1_R2.fq", size: 4 }]) },
    ]);
    const urls = () => requests.map((r) => r.url);
    const client = createS3Client({ connection: MINIO, credentials: { accessKeyId: "AK", secretAccessKey: "SK" }, fetch, isOriginAllowed: () => true });
    const progress: number[] = [];
    const result = await listFastqsRecursive(client, "p/", { onProgress: (n) => progress.push(n) });
    expect(result.objects.map((o) => o.key)).toEqual(["p/a/S1_R1.fastq.gz", "p/b/S1_R2.fq"]);
    expect(result.complete).toBe(true);
    expect(progress).toEqual([2, 3]);
    expect(urls().every((u) => !u.searchParams.has("delimiter"))).toBe(true);
    expect(urls()[1]!.searchParams.get("continuation-token")).toBe("tok");
  });
});

describe("parsePrefixInput", () => {
  it("accepts plain prefixes and normalizes them to folder form", () => {
    expect(parsePrefixInput("runs/2026-11", "seq-runs")).toEqual({ ok: true, prefix: "runs/2026-11/" });
    expect(parsePrefixInput("/runs/2026-11/", "seq-runs")).toEqual({ ok: true, prefix: "runs/2026-11/" });
    expect(parsePrefixInput("  ", "seq-runs")).toEqual({ ok: true, prefix: "" });
    expect(parsePrefixInput("/", "seq-runs")).toEqual({ ok: true, prefix: "" });
  });

  it("accepts s3:// URIs for the connected bucket", () => {
    expect(parsePrefixInput("s3://seq-runs/runs/plate 7/", "seq-runs")).toEqual({ ok: true, prefix: "runs/plate 7/" });
    expect(parsePrefixInput("S3://seq-runs", "seq-runs")).toEqual({ ok: true, prefix: "" });
    expect(parsePrefixInput("s3://seq-runs/", "seq-runs")).toEqual({ ok: true, prefix: "" });
  });

  it("rejects an s3:// URI for another bucket", () => {
    const r = parsePrefixInput("s3://other-bucket/runs/", "seq-runs");
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/other-bucket/);
  });

  it("collapses repeated slashes", () => {
    expect(parsePrefixInput("runs//2026//", "b")).toEqual({ ok: true, prefix: "runs/2026/" });
  });
});

describe("breadcrumbsFor", () => {
  it("lists the bucket root, then each folder level", () => {
    expect(breadcrumbsFor("seq-runs", "runs/2026-11/plate-7/")).toEqual([
      { label: "seq-runs", prefix: "" },
      { label: "runs", prefix: "runs/" },
      { label: "2026-11", prefix: "runs/2026-11/" },
      { label: "plate-7", prefix: "runs/2026-11/plate-7/" },
    ]);
    expect(breadcrumbsFor("seq-runs", "")).toEqual([{ label: "seq-runs", prefix: "" }]);
  });
});

describe("isFastqKey", () => {
  it("recognises FASTQ objects by extension", () => {
    expect(isFastqKey("runs/a_R1.fastq.gz")).toBe(true);
    expect(isFastqKey("runs/a_R1.FQ")).toBe(true);
    expect(isFastqKey("runs/samples.tsv")).toBe(false);
    expect(isFastqKey("runs/fastq.gz/")).toBe(false);
  });
});

/** A client whose `listObjects` serves pages from a script keyed by continuation token. */
function pagedClient(pages: ListObjectsPage[], calls: ListObjectsOptions[] = []): S3Client {
  return {
    async listObjects(opts: ListObjectsOptions = {}) {
      calls.push(opts);
      const i = opts.continuationToken ? Number(opts.continuationToken) : 0;
      return pages[i]!;
    },
  } as unknown as S3Client;
}

describe("listPrefix", () => {
  const pages: ListObjectsPage[] = [
    { objects: [{ key: "runs/", size: 0 }, { key: "runs/a_R1.fastq.gz", size: 10 }], commonPrefixes: ["runs/p1/"], isTruncated: true, nextContinuationToken: "1" },
    { objects: [{ key: "runs/a_R2.fastq.gz", size: 12 }], commonPrefixes: ["runs/p2/"], isTruncated: true, nextContinuationToken: "2" },
    { objects: [{ key: "runs/notes.txt", size: 3 }], commonPrefixes: [], isTruncated: false },
  ];

  it("follows continuation tokens and reports a running count", async () => {
    const calls: ListObjectsOptions[] = [];
    const progress: number[] = [];
    const listing = await listPrefix(pagedClient(pages, calls), "runs/", { onProgress: (p) => progress.push(p.objects.length + p.folders.length) });
    expect(calls.map((c) => [c.prefix, c.continuationToken, c.recursive])).toEqual([
      ["runs/", undefined, false],
      ["runs/", "1", false],
      ["runs/", "2", false],
    ]);
    expect(listing.folders).toEqual(["runs/p1/", "runs/p2/"]);
    // The zero-byte folder marker equal to the prefix itself is not an object.
    expect(listing.objects.map((o) => o.key)).toEqual(["runs/a_R1.fastq.gz", "runs/a_R2.fastq.gz", "runs/notes.txt"]);
    expect(listing.pages).toBe(3);
    expect(listing.complete).toBe(true);
    expect(progress).toEqual([2, 4, 5]);
  });

  it("stops between pages when aborted", async () => {
    const ctl = new AbortController();
    const listing = listPrefix(pagedClient(pages), "runs/", { signal: ctl.signal, onProgress: () => ctl.abort() });
    await expect(listing).rejects.toMatchObject({ name: "AbortError" });
  });

  it("stops at the object cap and says the listing is incomplete", async () => {
    const listing = await listPrefix(pagedClient(pages), "runs/", { maxObjects: 3 });
    expect(listing.complete).toBe(false);
    expect(listing.pages).toBe(2);
  });
});
