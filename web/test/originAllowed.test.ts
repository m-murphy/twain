import { describe, expect, it } from "vitest";
import { isOriginAllowed } from "../src/lib/csp/allowed";

describe("isOriginAllowed against the deployed connect-src", () => {
  it("allows registry hosts, including path-style URLs with query strings", () => {
    expect(isOriginAllowed("https://www.ebi.ac.uk/ena/portal/api/filereport?accession=PRJEB1")).toBe(true);
    expect(isOriginAllowed("https://s3.us-west-2.amazonaws.com/my-bucket/run1/S1_R1.fastq.gz?X-Amz-Signature=abc")).toBe(true);
    expect(isOriginAllowed("https://storage.googleapis.com/bucket/key.fastq.gz")).toBe(true);
  });

  it("wildcards match any subdomain depth but not the apex", () => {
    expect(isOriginAllowed("https://bucket.s3.amazonaws.com/key")).toBe(true);
    expect(isOriginAllowed("https://a.b.c.s3.eu-central-1.amazonaws.com/key")).toBe(true);
    expect(isOriginAllowed("https://amazonaws.com/key")).toBe(false);
    expect(isOriginAllowed("https://evilamazonaws.com/key")).toBe(false);
  });

  it("rejects hosts that are not listed", () => {
    expect(isOriginAllowed("https://ebi.ac.uk/x")).toBe(false);
    expect(isOriginAllowed("https://ftp.ebi.ac.uk/x")).toBe(false);
    expect(isOriginAllowed("https://example.org/")).toBe(false);
  });

  it("rejects http: and other schemes, and malformed URLs", () => {
    expect(isOriginAllowed("http://www.ebi.ac.uk/ena")).toBe(false);
    expect(isOriginAllowed("ftp://ftp.sra.ebi.ac.uk/vol1/x.fastq.gz")).toBe(false);
    expect(isOriginAllowed("not a url")).toBe(false);
  });

  it("requires a non-default port to be listed explicitly", () => {
    expect(isOriginAllowed("https://www.ebi.ac.uk:8443/ena")).toBe(false);
    expect(isOriginAllowed("https://www.ebi.ac.uk:443/ena")).toBe(true);
  });
});

describe("isOriginAllowed with explicit sources", () => {
  const sources = ["'self'", "https://minio.lab.example.org:9000", "https://*.s3.example.net"];

  it("matches a listed port and only that port", () => {
    expect(isOriginAllowed("https://minio.lab.example.org:9000/bucket/k", sources)).toBe(true);
    expect(isOriginAllowed("https://minio.lab.example.org/bucket/k", sources)).toBe(false);
    expect(isOriginAllowed("https://minio.lab.example.org:9001/bucket/k", sources)).toBe(false);
  });

  it("matches wildcard extras at any depth, not the apex", () => {
    expect(isOriginAllowed("https://a.b.s3.example.net/k", sources)).toBe(true);
    expect(isOriginAllowed("https://s3.example.net/k", sources)).toBe(false);
  });

  it("treats 'self' as the page origin", () => {
    expect(isOriginAllowed("https://twain.eppi.center/version.json", sources, "https://twain.eppi.center")).toBe(true);
    expect(isOriginAllowed("https://other.eppi.center/x", sources, "https://twain.eppi.center")).toBe(false);
  });

  it("is case-insensitive for hosts", () => {
    expect(isOriginAllowed("https://MINIO.lab.example.org:9000/k", sources)).toBe(true);
  });
});
