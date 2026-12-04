import { describe, expect, it } from "vitest";
import { detectDelimiter, splitDelimitedLine } from "../src/lib/cloud/delimited";
import {
  buildSampleSheetTemplate,
  describeSheetLayout,
  normalizeWell,
  parseDensity,
  parseSampleSheet,
  parseSampleSheetRows,
  splitSampleSheetText,
} from "../src/lib/sampleSheet";

const COLS_96 = ["", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"];

function gridBlock(cells: Record<string, string>, corner = ""): string[][] {
  const rows = [[corner, ...COLS_96.slice(1)]];
  for (const r of "ABCDEFGH") {
    const row = [r];
    for (let c = 1; c <= 12; c++) row.push(cells[`${r}${c}`] ?? "");
    rows.push(row);
  }
  return rows;
}

describe("sample sheet & plate map parsing", () => {
  it("parses multi-column plate map and fuzzy-matches sample IDs", () => {
    const tsv = [
      "sample\tplate\twell\trole\tdensity",
      "ZNZ_101\tP1\tA01\tsample\t1250",
      "NTC_1\tP1\tH12\tneg\t",
      "CTRL_3D7\tP1\tH11\t3D7\t5000",
    ].join("\n");
    const parsed = parseSampleSheet(tsv, ["ZNZ_101_S1_L001", "NTC_1", "CTRL_3D7"]);
    expect(parsed.matchedCount).toBe(3);
    expect(parsed.hasWells).toBe(true);
    expect(parsed.hasDensities).toBe(true);
    expect(parsed.metaBySample["ZNZ_101_S1_L001"]).toMatchObject({
      well: "A1",
      plate: "P1",
      density: 1250,
    });
    expect(parsed.metaBySample["NTC_1"]?.role).toBe("neg");
    expect(parsed.metaBySample["CTRL_3D7"]).toMatchObject({ role: "pos", strain: "3D7" });
  });

  it("accepts twain's headerless 2-column sample/density TSV", () => {
    const parsed = parseSampleSheet("S1\t420.5\nS2\t85\n", ["S1", "S2"]);
    expect(parsed.hasWells).toBe(false);
    expect(parsed.hasDensities).toBe(true);
    expect(parsed.metaBySample["S1"]?.density).toBe(420.5);
  });
});

describe("sample-sheet rows core: 96-well grid plate maps", () => {
  it("reads a single grid block into sample/plate/well rows using the fallback plate name", () => {
    const rows = parseSampleSheetRows(gridBlock({ A1: "ZNZ_101", B1: "ZNZ_102", A2: "ZNZ_109" }), {
      fallbackPlateName: "plate_map.csv",
    });
    expect(rows).toEqual([
      { sample: "ZNZ_101", plate: "plate_map.csv", well: "A1" },
      { sample: "ZNZ_109", plate: "plate_map.csv", well: "A2" },
      { sample: "ZNZ_102", plate: "plate_map.csv", well: "B1" },
    ]);
  });

  it("names an unlabelled block `Plate 1` when there is no fallback name", () => {
    const rows = parseSampleSheetRows(gridBlock({ H12: "S9" }));
    expect(rows).toEqual([{ sample: "S9", plate: "Plate 1", well: "H12" }]);
  });

  it("splits two stacked blocks into two plates named from the labels above them", () => {
    const cells = [
      ["Plate ZNZ-A"],
      ...gridBlock({ A1: "S1" }),
      [""],
      ["Plate ZNZ-B", ""],
      ...gridBlock({ A1: "S97" }),
    ];
    const rows = parseSampleSheetRows(cells, { fallbackPlateName: "file.csv" });
    expect(rows).toEqual([
      { sample: "S1", plate: "Plate ZNZ-A", well: "A1" },
      { sample: "S97", plate: "Plate ZNZ-B", well: "A1" },
    ]);
  });

  it("takes the plate name from the block's corner cell and numbers unlabelled stacked blocks", () => {
    const labelled = parseSampleSheetRows(gridBlock({ C3: "S5" }, "P7"));
    expect(labelled).toEqual([{ sample: "S5", plate: "P7", well: "C3" }]);

    const stacked = parseSampleSheetRows([...gridBlock({ A1: "S1" }), ...gridBlock({ A1: "S2" })]);
    expect(stacked.map((r) => r.plate)).toEqual(["Plate 1", "Plate 2"]);
  });

  it("reads a 384-well block (A–P × 1–24)", () => {
    const header = ["", ...Array.from({ length: 24 }, (_, i) => String(i + 1))];
    const body = "ABCDEFGHIJKLMNOP".split("").map((r) => {
      const row = [r, ...Array.from({ length: 24 }, () => "")];
      if (r === "P") row[24] = "LAST";
      if (r === "I") row[13] = "MID";
      return row;
    });
    const rows = parseSampleSheetRows([header, ...body], { fallbackPlateName: "big" });
    expect(rows).toEqual([
      { sample: "MID", plate: "big", well: "I13" },
      { sample: "LAST", plate: "big", well: "P24" },
    ]);
  });

  it("reads a partial 384-well block (A–H × 1–24) without losing columns 13–24", () => {
    const header = ["", ...Array.from({ length: 24 }, (_, i) => String(i + 1))];
    const body = "ABCDEFGH".split("").map((r) => {
      const row = [r, ...Array.from({ length: 24 }, () => "")];
      if (r === "A") row[1] = "FIRST";
      if (r === "H") row[24] = "LAST";
      return row;
    });
    expect(parseSampleSheetRows([header, ...body], { fallbackPlateName: "half" })).toEqual([
      { sample: "FIRST", plate: "half", well: "A1" },
      { sample: "LAST", plate: "half", well: "H24" },
    ]);
  });

  it("reads a 384-well block with only 12 columns but rows past H (A–P × 1–12)", () => {
    const header = ["", ...Array.from({ length: 12 }, (_, i) => String(i + 1))];
    const body = "ABCDEFGHIJKLMNOP".split("").map((r) => [r, ...Array.from({ length: 12 }, () => "")]);
    body[15]![12] = "P12S";
    expect(parseSampleSheetRows([header, ...body], { fallbackPlateName: "tall" })).toEqual([
      { sample: "P12S", plate: "tall", well: "P12" },
    ]);
  });

  it("maps control tokens in cells to roles and strains", () => {
    const rows = parseSampleSheetRows(
      gridBlock({ A1: "ZNZ_1", H9: "3D7", H10: "Dd2", H11: "HB3", H12: "NTC" })
    );
    expect(rows).toEqual([
      { sample: "ZNZ_1", plate: "Plate 1", well: "A1" },
      { sample: "3D7", plate: "Plate 1", well: "H9", role: "pos", strain: "3D7" },
      { sample: "Dd2", plate: "Plate 1", well: "H10", role: "pos", strain: "Dd2" },
      { sample: "HB3", plate: "Plate 1", well: "H11", role: "pos", strain: "HB3" },
      { sample: "NTC", plate: "Plate 1", well: "H12", role: "neg" },
    ]);
  });
});

describe("sample-sheet rows core: long format", () => {
  it("skips title rows above the header", () => {
    const rows = parseSampleSheetRows(
      splitSampleSheetText(
        [
          "Zanzibar MAD4HatTeR run 12 — plate map",
          "Prepared by: lab",
          "",
          "Sample ID,Plate,Well,Density",
          "ZNZ_101,P1,A01,1250",
        ].join("\n")
      )
    );
    expect(rows).toEqual([{ sample: "ZNZ_101", plate: "P1", well: "A1", density: 1250 }]);
  });

  it("reads densities with thousands separators and treats NA/ND/<LOD/blank/0 as absent", () => {
    const csv = [
      "sample,density",
      'A,"12,500"',
      "B,NA",
      "C,ND",
      "D,<LOD",
      "E,",
      "F,0",
      "G,85.5",
    ].join("\n");
    const rows = parseSampleSheetRows(splitSampleSheetText(csv));
    expect(rows).toEqual([
      { sample: "A", density: 12500 },
      { sample: "B" },
      { sample: "C" },
      { sample: "D" },
      { sample: "E" },
      { sample: "F" },
      { sample: "G", density: 85.5 },
    ]);
    expect(parseDensity("1,234,567")).toBe(1234567);
    expect(parseDensity("n/a")).toBeUndefined();
  });

  it("reads index columns, uppercasing sequences without reverse-complementing i5", () => {
    const tsv = [
      "Sample_ID\tI7_Index_ID\tindex\tI5_Index_ID\tindex2\tSample_Project",
      "ZNZ_101\tD701\tattactcg\tD501\ttatagcct\tZNZ",
    ].join("\n");
    expect(parseSampleSheetRows(splitSampleSheetText(tsv))).toEqual([
      { sample: "ZNZ_101", i7Id: "D701", i7: "ATTACTCG", i5Id: "D501", i5: "TATAGCCT", project: "ZNZ" },
    ]);
  });

  it("normalises 96-well and 384-well coordinates in a well column", () => {
    expect(normalizeWell("A01")).toBe("A1");
    expect(normalizeWell("h12")).toBe("H12");
    expect(normalizeWell("P24")).toBe("P24");
    expect(normalizeWell("i07")).toBe("I7");
    expect(normalizeWell("Q1")).toBeUndefined();
    expect(normalizeWell("A25")).toBeUndefined();
  });
});

describe("sample-sheet rows core: study metadata attributes", () => {
  const parse = (lines: string[]) => parseSampleSheetRows(splitSampleSheetText(lines.join("\n")));

  it("keeps extra study columns as attributes with original header case", () => {
    expect(
      parse([
        "sample\twell\tSite\tdistrict\tarm\tday",
        "S01\tA1\tKisumu\tNyando\tAL\t0",
        "S02\tA2\tBusia\t\tDP\t28",
      ])
    ).toEqual([
      { sample: "S01", well: "A1", attributes: { Site: "Kisumu", district: "Nyando", arm: "AL", day: "0" } },
      { sample: "S02", well: "A2", attributes: { Site: "Busia", arm: "DP", day: "28" } },
    ]);
  });

  it("omits attributes on rows whose extra cells are all empty", () => {
    expect(parse(["sample\tsite", "S01\t", "S02\tKisumu"])).toEqual([
      { sample: "S01" },
      { sample: "S02", attributes: { site: "Kisumu" } },
    ]);
  });

  it("rejects empty, duplicate, prototype and secret-like headers", () => {
    const [row] = parse([
      "sample\t\tsite\tSITE\t__proto__\tconstructor\tprototype\tapi_key\tAuthToken\tpassword\tarm",
      "S01\tx\tKisumu\tother\tp\tc\tpt\tk\tt\tpw\tAL",
    ]);
    expect(row).toEqual({ sample: "S01", attributes: { site: "Kisumu", arm: "AL" } });
    expect(Object.getPrototypeOf(row!.attributes)).toBe(Object.prototype);
  });

  it("caps attributes at 32 columns and values at 128 characters, collapsing whitespace", () => {
    const headers = Array.from({ length: 40 }, (_, i) => `col${i + 1}`);
    const values = headers.map((h) => `${h}v`);
    values[0] = "a".repeat(200);
    const [row] = parse(["sample\t" + headers.join("\t"), "S01\t" + values.join("\t")]);
    const keys = Object.keys(row!.attributes!);
    expect(keys).toHaveLength(32);
    expect(keys[31]).toBe("col32");
    expect(row!.attributes!.col1).toBe("a".repeat(128));

    const csv = parseSampleSheetRows(splitSampleSheetText('sample,site\nS01,"Kisumu   North\u0007"'));
    expect(csv[0]!.attributes).toEqual({ site: "Kisumu North" });
  });

  it("never turns built-in alias columns into attributes", () => {
    expect(parse(["sample\trole\tstrain\tsite", "C1\tpos\tDd2\tKisumu"])).toEqual([
      { sample: "C1", role: "pos", strain: "Dd2", attributes: { site: "Kisumu" } },
    ]);
  });
});

describe("sample-sheet rows core: control strains", () => {
  const parse = (lines: string[]) => parseSampleSheetRows(splitSampleSheetText(lines.join("\n")));

  it("recognises extended strains in role columns with canonical names", () => {
    const rows = parse([
      "sample\trole",
      "C1\t7G8",
      "C2\tV1-S",
      "C3\tgb4",
      "C4\tFCR3",
      "C5\tW2mef",
      "C6\tK1",
      "C7\tk1",
    ]);
    expect(rows.map((r) => [r.role, r.strain])).toEqual([
      ["pos", "7G8"],
      ["pos", "V1/S"],
      ["pos", "GB4"],
      ["pos", "FCR3"],
      ["pos", "W2mef"],
      ["pos", "K1"],
      ["pos", "K1"],
    ]);
  });

  it("reads K1 from a dedicated strain column next to a role column", () => {
    expect(parse(["sample\trole\tstrain", "C1\tpos\tK1"])).toEqual([{ sample: "C1", role: "pos", strain: "K1" }]);
  });

  it("does not read K1 sample names or 384-well K1 positions as controls", () => {
    const rows = parse(["sample\twell\tsite", "K1_001\tK1\tK1", "K1\tA1\tK1"]);
    expect(rows).toEqual([
      { sample: "K1_001", well: "K1", attributes: { site: "K1" } },
      { sample: "K1", well: "A1", attributes: { site: "K1" } },
    ]);
  });

  it("does not read K1-prefixed grid sample names as controls", () => {
    const header = ["", ...Array.from({ length: 24 }, (_, i) => String(i + 1))];
    const body = "ABCDEFGHIJKLMNOP".split("").map((r) => [r, ...Array.from({ length: 24 }, () => "")]);
    body[10]![1] = "K1_001";
    body[0]![1] = "7G8";
    expect(parseSampleSheetRows([header, ...body])).toEqual([
      { sample: "7G8", plate: "Plate 1", well: "A1", role: "pos", strain: "7G8" },
      { sample: "K1_001", plate: "Plate 1", well: "K1" },
    ]);
  });
});

describe("sample-sheet template download", () => {
  it("pre-fills known wells, plates and indexes so only densities need typing", () => {
    const tsv = buildSampleSheetTemplate(
      [
        { sample: "ZNZ_101_S1_L001", detectedRole: "sample" },
        { sample: "NTC_S2_L001", detectedRole: "neg" },
      ],
      {
        ZNZ_101_S1_L001: { sample: "ZNZ_101_S1_L001", plate: "P7", well: "C4", i7: "ACGT", i5: "TTGA" },
      }
    );
    const lines = tsv.split("\n");
    expect(lines[0]).toBe("sample\tplate\twell\trole\tdensity\ti7\ti5");
    expect(lines[1]).toBe("ZNZ_101_S1_L001\tP7\tC4\t\t\tACGT\tTTGA");
    expect(lines[2]).toBe("NTC_S2_L001\tPlate 1\t\tneg\t\t\t");

    const back = parseSampleSheet(tsv, ["ZNZ_101_S1_L001", "NTC_S2_L001"]);
    expect(back.metaBySample["ZNZ_101_S1_L001"]).toMatchObject({ well: "C4", plate: "P7", i7: "ACGT", i5: "TTGA" });
  });
});

describe("describeSheetLayout", () => {
  const GRID = [["", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"], ["A", "ZNZ_101"], ["B"], ["C"], ["D"], ["E"], ["F"], ["G"], ["H"]];

  it("reports a grid plate map as grid with no header or sample column", () => {
    expect(describeSheetLayout(GRID)).toEqual({ layout: "grid" });
  });

  it("reports the raw header row and sample column of a long sheet below title and blank rows", () => {
    const cells = [
      ["Plate 3 — 2026-11-20"],
      [],
      ["", ""],
      ["Well", "Notes", "Sample ID", "Density"],
      ["A1", "", "ZNZ_101", "1200"],
    ];
    expect(describeSheetLayout(cells)).toEqual({ layout: "long", headerRowIndex: 3, sampleColumnIndex: 2 });
  });

  it("falls back to the first column when the header names no sample column", () => {
    expect(describeSheetLayout([["well", "density"], ["S1", "5"]])).toEqual({
      layout: "long",
      headerRowIndex: 0,
      sampleColumnIndex: 0,
    });
  });

  it("reports a headerless two-column sheet as long with sample column 0 and no header", () => {
    expect(describeSheetLayout([["S1", "5"], ["S2", "7"]])).toEqual({ layout: "long", sampleColumnIndex: 0 });
  });

  it("reports an empty sheet as long with nothing else", () => {
    expect(describeSheetLayout([[], [""]])).toEqual({ layout: "long" });
  });
});

describe("delimited text helpers", () => {
  it("prefers tab, then comma, else none", () => {
    expect(detectDelimiter("a\tb,c")).toBe("\t");
    expect(detectDelimiter("a,b")).toBe(",");
    expect(detectDelimiter("just-one-cell")).toBeNull();
  });

  it("splits, trims, handles quoted cells, escaped quotes, embedded quotes and signed URLs", () => {
    expect(splitDelimitedLine(" S1 ,\tr1.fq.gz , ", ",")).toEqual(["S1", "r1.fq.gz", ""]);
    expect(splitDelimitedLine("S1\tr1\tr2", "\t")).toEqual(["S1", "r1", "r2"]);
    expect(splitDelimitedLine('"Plate 7, well A1","say ""hi""",x', ",")).toEqual(["Plate 7, well A1", 'say "hi"', "x"]);
    expect(splitDelimitedLine('a,  "b,c"', ",")).toEqual(["a", "b,c"]);
    expect(splitDelimitedLine('5" plate,x', ",")).toEqual(['5" plate', "x"]);
    const url = "https://b.s3.amazonaws.com/k?X-Amz-Signature=abc&X-Amz-Expires=3600";
    expect(splitDelimitedLine(`calls.tsv\t${url}`, "\t")).toEqual(["calls.tsv", url]);
  });
});
