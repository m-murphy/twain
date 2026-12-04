import { describe, expect, it } from "vitest";
import { matchPutManifest, parsePutManifest } from "../src/lib/cloud/putManifest";

const SIG = "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=20261203T100000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=deadbeef";
const put = (key: string) => `https://bucket.s3.amazonaws.com/out/${key}?${SIG}`;

describe("parsePutManifest", () => {
  it("reads a TSV with a header, using header aliases", () => {
    const text = `filename\tupload_url\ncalls.tsv\t${put("calls.tsv")}\nprovenance.json\t${put("provenance.json")}\n`;
    const result = parsePutManifest(text);
    expect(result.errors).toEqual([]);
    expect(result.entries).toEqual([
      { line: 2, file: "calls.tsv", url: put("calls.tsv"), displayUrl: "https://bucket.s3.amazonaws.com/out/calls.tsv" },
      { line: 3, file: "provenance.json", url: put("provenance.json"), displayUrl: "https://bucket.s3.amazonaws.com/out/provenance.json" },
    ]);
  });

  it("reads a CSV with quoted cells and an optional content type column", () => {
    const text = `file,url,content_type\n"calls.tsv","${put("calls.tsv")}",text/plain\n`;
    const result = parsePutManifest(text);
    expect(result.entries).toMatchObject([{ file: "calls.tsv", url: put("calls.tsv"), contentType: "text/plain" }]);
  });

  it("reads a headerless two-column list and a one-column URL list (name from the URL path)", () => {
    expect(parsePutManifest(`calls.tsv,${put("calls.tsv")}`).entries.map((e) => e.file)).toEqual(["calls.tsv"]);
    expect(parsePutManifest(`${put("calls.tsv")}\n${put("db_bundle.tsv")}`).entries.map((e) => e.file)).toEqual([
      "calls.tsv",
      "db_bundle.tsv",
    ]);
  });

  it("reads JSON as an object map, an array of records, or a wrapped array", () => {
    const map = JSON.stringify({ "calls.tsv": put("calls.tsv") });
    const arr = JSON.stringify([{ name: "calls.tsv", put_url: put("calls.tsv") }]);
    const wrapped = JSON.stringify({ files: [{ path: "calls.tsv", url: put("calls.tsv") }] });
    for (const text of [map, arr, wrapped]) {
      const result = parsePutManifest(text);
      expect(result.errors).toEqual([]);
      expect(result.entries.map((e) => [e.file, e.url])).toEqual([["calls.tsv", put("calls.tsv")]]);
    }
  });

  it("reports row errors without the signature: http links, missing URLs, duplicates", () => {
    const text = [
      "file\turl",
      `calls.tsv\t${put("calls.tsv").replace("https:", "http:")}`,
      "samples.tsv\t",
      `db_bundle.tsv\t${put("db_bundle.tsv")}`,
      `db_bundle.tsv\t${put("db_bundle.tsv")}`,
    ].join("\n");
    const result = parsePutManifest(text);
    expect(result.entries.map((e) => e.file)).toEqual(["db_bundle.tsv"]);
    expect(result.errors.map((e) => e.line)).toEqual([2, 3, 5]);
    expect(result.errors[0]!.message).toMatch(/https/);
    expect(result.errors[2]!.message).toMatch(/more than once/);
    expect(JSON.stringify(result.errors)).not.toMatch(/Signature|X-Amz/);
  });

  it("reports invalid JSON as one error", () => {
    expect(parsePutManifest("{ nope").errors).toEqual([{ line: 1, message: expect.stringMatching(/JSON/) }]);
  });
});

describe("matchPutManifest", () => {
  const bundle = ["calls.tsv", "allele_data.txt", "evidence/S1.tpe1", "qc_summary.tsv", "twain_run.json"];

  it("matches exact paths, run-name-prefixed paths and unique base names; lists the leftovers", () => {
    const { entries } = parsePutManifest(
      [
        `calls.tsv\t${put("calls.tsv")}`,
        `Plate7/qc_summary.tsv\t${put("qc_summary.tsv")}`,
        `S1.tpe1\t${put("S1.tpe1")}`,
        `report.html\t${put("report.html")}`,
      ].join("\n")
    );
    const match = matchPutManifest(bundle, entries, { runName: "Plate7" });
    expect(match.matched.map((m) => [m.path, m.entry.file])).toEqual([
      ["calls.tsv", "calls.tsv"],
      ["evidence/S1.tpe1", "S1.tpe1"],
      ["qc_summary.tsv", "Plate7/qc_summary.tsv"],
    ]);
    expect(match.unmatchedFiles).toEqual(["allele_data.txt", "twain_run.json"]);
    expect(match.unmatchedEntries.map((e) => e.file)).toEqual(["report.html"]);
  });
});
