import { describe, expect, it } from "vitest";
import { detectDelimiter, splitDelimitedLine } from "../src/lib/cloud/delimited";

describe("detectDelimiter", () => {
  it("prefers tab, then comma, else none", () => {
    expect(detectDelimiter("a\tb,c")).toBe("\t");
    expect(detectDelimiter("a,b")).toBe(",");
    expect(detectDelimiter("just-one-cell")).toBeNull();
  });
});

describe("splitDelimitedLine", () => {
  it("splits and trims cells", () => {
    expect(splitDelimitedLine(" S1 ,\tr1.fq.gz , ", ",")).toEqual(["S1", "r1.fq.gz", ""]);
    expect(splitDelimitedLine("S1\tr1\tr2", "\t")).toEqual(["S1", "r1", "r2"]);
  });

  it("keeps the delimiter inside a quoted cell and reads a doubled quote as one quote", () => {
    expect(splitDelimitedLine('"Plate 7, well A1","say ""hi""",x', ",")).toEqual(["Plate 7, well A1", 'say "hi"', "x"]);
  });

  it("opens a quoted cell after leading spaces", () => {
    expect(splitDelimitedLine('a,  "b,c"', ",")).toEqual(["a", "b,c"]);
  });

  it("keeps a quote that isn't at the start of a cell", () => {
    expect(splitDelimitedLine('5" plate,x', ",")).toEqual(['5" plate', "x"]);
  });

  it("keeps a signed URL's query string intact", () => {
    const url = "https://b.s3.amazonaws.com/k?X-Amz-Signature=abc&X-Amz-Expires=3600";
    expect(splitDelimitedLine(`calls.tsv\t${url}`, "\t")).toEqual(["calls.tsv", url]);
  });
});
