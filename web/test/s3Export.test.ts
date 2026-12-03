import { describe, expect, it } from "vitest";
import { defaultExportPrefix, normalizeExportPrefix } from "../src/lib/s3/export";
import type { InputSourceRecord } from "../src/types";
import { fixtureRun } from "./fixtures/exportRun";

const TARGET = { bucket: "seq-runs", endpointHost: "minio.lab.example:9000" };

function s3Source(sample: string, uri: string, attributes: Record<string, string> = {}): InputSourceRecord {
  return {
    sample,
    provider: "s3",
    mates: [{ mate: 1, name: uri.split("/").pop()!, bytes: 10, uri, bytesVerified: true, md5Verified: false }],
    attributes,
  } as InputSourceRecord;
}

describe("default export prefix", () => {
  it("puts results under <source prefix>/twain/<run name>/ when the run came from this bucket", () => {
    const run = fixtureRun({
      inputSources: [
        s3Source("S1", "s3://seq-runs/2026/plate7/S1_R1.fastq.gz", { endpoint_host: "minio.lab.example:9000", prefix: "2026/plate7/" }),
        s3Source("NTC1", "s3://seq-runs/2026/plate7/NTC1_R1.fastq.gz", { endpoint_host: "minio.lab.example:9000", prefix: "2026/plate7/" }),
      ],
    });
    expect(defaultExportPrefix(run, TARGET)).toBe("2026/plate7/twain/Plate7/");
  });

  it("uses the deepest folder shared by every matching sample, falling back to the key's folder", () => {
    const run = fixtureRun({
      inputSources: [
        s3Source("S1", "s3://seq-runs/2026/plate7/lane1/S1_R1.fastq.gz"),
        s3Source("NTC1", "s3://seq-runs/2026/plate7/lane2/NTC1_R1.fastq.gz"),
      ],
    });
    expect(defaultExportPrefix(run, TARGET)).toBe("2026/plate7/twain/Plate7/");
  });

  it("writes under twain/<run>/ at the bucket root when the source keys were at the root", () => {
    const run = fixtureRun({ inputSources: [s3Source("S1", "s3://seq-runs/S1_R1.fastq.gz", { prefix: "" })] });
    expect(defaultExportPrefix(run, TARGET)).toBe("twain/Plate7/");
  });

  it("offers no default when the run came from another bucket, another endpoint or another provider", () => {
    const other = (sources: InputSourceRecord[]) => defaultExportPrefix(fixtureRun({ inputSources: sources }), TARGET);
    expect(other([s3Source("S1", "s3://other-bucket/x/S1_R1.fastq.gz")])).toBeNull();
    expect(other([s3Source("S1", "s3://seq-runs/x/S1_R1.fastq.gz", { endpoint_host: "s3.us-east-1.amazonaws.com" })])).toBeNull();
    expect(other([{ sample: "S1", provider: "local", mates: [], attributes: {} } as unknown as InputSourceRecord])).toBeNull();
    expect(defaultExportPrefix(fixtureRun({ inputSources: undefined }), TARGET)).toBeNull();
  });

  it("keeps slashes in the run name from adding folders", () => {
    const run = fixtureRun({ name: " a/b\\c ", inputSources: [s3Source("S1", "s3://seq-runs/in/S1.fastq.gz")] });
    expect(defaultExportPrefix(run, TARGET)).toBe("in/twain/a_b_c/");
  });
});

describe("normalizeExportPrefix", () => {
  it.each([
    ["results/plate7", "results/plate7/"],
    ["/results//plate7/", "results/plate7/"],
    ["  s3://seq-runs/results/plate7  ", "results/plate7/"],
  ])("%j → %j", (input, prefix) => {
    expect(normalizeExportPrefix(input, "seq-runs")).toEqual({ ok: true, prefix });
  });

  it.each([
    ["", /Enter/],
    ["s3://other/results", /other.*seq-runs/],
    ["results/../x", /\.\./],
    ["results?X-Amz-Signature=abc", /query|secret/i],
  ])("rejects %j", (input, error) => {
    const result = normalizeExportPrefix(input, "seq-runs");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(error);
  });
});
