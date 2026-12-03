import { describe, expect, it } from "vitest";
import { parseUrlList } from "../src/lib/cloud/urlList";

const sig = "?X-Amz-Date=20261203T100000Z&X-Amz-Expires=3600&X-Amz-Signature=abc";

describe("parseUrlList", () => {
  it("keeps HTTPS FASTQ links with file names from the URL path", () => {
    const r = parseUrlList(
      [`https://b.s3.amazonaws.com/run/S1_R1.fastq.gz${sig}`, `https://b.s3.amazonaws.com/run/S1_R2.fastq.gz${sig}`].join("\n")
    );
    expect(r.links.map((l) => l.fileName)).toEqual(["S1_R1.fastq.gz", "S1_R2.fastq.gz"]);
    expect(r.links[0]).toMatchObject({ line: 1, url: `https://b.s3.amazonaws.com/run/S1_R1.fastq.gz${sig}` });
    expect(r.skipped).toEqual([]);
    expect(r.skippedCount).toBe(0);
  });

  it("skips and counts blank lines, comments and non-FASTQ URLs, naming the non-FASTQ files", () => {
    const text = [
      "# delivery batch 7",
      "",
      "   ",
      "// another comment",
      `https://h.example/S1_R1.fq.gz${sig}`,
      `https://h.example/S1_R1.fq.gz.md5${sig}`,
      "https://h.example/report.html",
    ].join("\r\n");
    const r = parseUrlList(text);
    expect(r.links).toHaveLength(1);
    expect(r.skippedCount).toBe(6);
    expect(r.skipped).toEqual([
      { line: 1, reason: "comment" },
      { line: 4, reason: "comment" },
      { line: 6, reason: "not-fastq", label: "S1_R1.fq.gz.md5" },
      { line: 7, reason: "not-fastq", label: "report.html" },
    ]);
  });

  it("pulls links out of a pasted email body and ignores prose lines", () => {
    const text = [
      "Hi, your data is ready:",
      `  R1: <https://h.example/A_R1.fastq.gz${sig}>`,
      `  R2: https://h.example/A_R2.fastq.gz${sig}.`,
      "Thanks!",
    ].join("\n");
    const r = parseUrlList(text);
    expect(r.links.map((l) => l.fileName)).toEqual(["A_R1.fastq.gz", "A_R2.fastq.gz"]);
    expect(r.links[1]!.url.endsWith("abc")).toBe(true);
    expect(r.skipped.map((s) => s.reason)).toEqual(["no-url", "no-url"]);
  });

  it("accepts several URLs on one line (CSV/TSV pastes)", () => {
    const r = parseUrlList(`S1\thttps://h.example/S1_R1.fq.gz\thttps://h.example/S1_R2.fq.gz`);
    expect(r.links.map((l) => l.fileName)).toEqual(["S1_R1.fq.gz", "S1_R2.fq.gz"]);
  });

  it("rejects plain http:// links by name and never keeps them", () => {
    const r = parseUrlList(`http://h.example/S1_R1.fastq.gz${sig}`);
    expect(r.links).toEqual([]);
    expect(r.rejected).toEqual([
      { line: 1, reason: "insecure", label: "S1_R1.fastq.gz", displayUrl: "http://h.example/S1_R1.fastq.gz" },
    ]);
  });

  it("reports duplicate links once and keeps the first", () => {
    const u = `https://h.example/S1_R1.fq.gz${sig}`;
    const r = parseUrlList(`${u}\n${u}`);
    expect(r.links).toHaveLength(1);
    expect(r.rejected).toEqual([{ line: 2, reason: "duplicate", label: "S1_R1.fq.gz", displayUrl: "https://h.example/S1_R1.fq.gz" }]);
  });

  it("never puts a signed query string in a skipped or rejected entry", () => {
    const r = parseUrlList(
      [`http://h.example/x_R1.fq.gz${sig}`, `https://h.example/x.md5${sig}`, `https://h.example/y_R1.fq.gz${sig}`, `https://h.example/y_R1.fq.gz${sig}`].join("\n")
    );
    expect(JSON.stringify([r.skipped, r.rejected])).not.toMatch(/Signature|X-Amz/);
  });
});
