import { describe, expect, it } from "vitest";
import { normalizeWell, parseDensity, parseSampleSheetRows, splitSampleSheetText } from "../src/lib/sampleSheet";

const COLS_96 = ["", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"];

/** An empty 8×12 grid block whose cells are filled from `cells` (keyed "A1".."H12"). */
function gridBlock(cells: Record<string, string>, corner = ""): string[][] {
  const rows = [[corner, ...COLS_96.slice(1)]];
  for (const r of "ABCDEFGH") {
    const row = [r];
    for (let c = 1; c <= 12; c++) row.push(cells[`${r}${c}`] ?? "");
    rows.push(row);
  }
  return rows;
}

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

  it("normalises 384-well coordinates in a well column", () => {
    expect(normalizeWell("P24")).toBe("P24");
    expect(normalizeWell("i07")).toBe("I7");
    expect(normalizeWell("Q1")).toBeUndefined();
    expect(normalizeWell("A25")).toBeUndefined();
  });
});
