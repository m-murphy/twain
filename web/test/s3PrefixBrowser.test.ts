import { describe, expect, it } from "vitest";
import type { ListObjectsOptions, ListObjectsPage, S3Client } from "../src/lib/s3/client";
import { breadcrumbsFor, isFastqKey, listPrefix, parsePrefixInput, prefixLabel } from "../src/lib/s3/prefixBrowser";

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

describe("prefixLabel", () => {
  it("names a child folder or object relative to its parent prefix", () => {
    expect(prefixLabel("runs/plate-7/", "runs/")).toBe("plate-7/");
    expect(prefixLabel("runs/a_R1.fastq.gz", "runs/")).toBe("a_R1.fastq.gz");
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
