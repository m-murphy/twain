import { describe, expect, it } from "vitest";
import { companionSearchPrefixes, rankCompanionCandidates } from "../src/lib/s3/companionSheets";
import type { S3Object } from "../src/lib/s3/client";

const obj = (key: string, size = 2048, lastModified?: string): S3Object => ({ key, size, ...(lastModified ? { lastModified } : {}) });
const PREFIX = "runs/plate-a/";

describe("companionSearchPrefixes", () => {
  it.each([
    ["runs/plate-a/", ["runs/plate-a/", "runs/"]],
    ["runs/", ["runs/", ""]],
    ["", [""]],
    ["a/b/c/", ["a/b/c/", "a/b/"]],
  ])("searches %j and its parent", (prefix, expected) => {
    expect(companionSearchPrefixes(prefix)).toEqual(expected);
  });
});

describe("rankCompanionCandidates", () => {
  it.each<[string, string[], string[]]>([
    [
      "Illumina SampleSheet.csv beats a named plate map, which beats a bare table",
      ["runs/plate-a/results.tsv", "runs/plate-a/plate_map.tsv", "runs/plate-a/SampleSheet.csv"],
      ["runs/plate-a/SampleSheet.csv", "runs/plate-a/plate_map.tsv", "runs/plate-a/results.tsv"],
    ],
    [
      "a sheet in the staged folder beats the same kind of sheet in the parent",
      ["runs/samplesheet.tsv", "runs/plate-a/sample-sheet.csv"],
      ["runs/plate-a/sample-sheet.csv", "runs/samplesheet.tsv"],
    ],
    [
      "a named sheet in the parent beats a bare table in the staged folder",
      ["runs/plate-a/notes.csv", "runs/PlateMap.csv"],
      ["runs/PlateMap.csv", "runs/plate-a/notes.csv"],
    ],
    [
      "naming variants are recognised",
      ["runs/plate-a/Sample_Sheet.csv", "runs/plate-a/plate-layout.tsv", "runs/plate-a/batch7_metadata.tsv"],
      ["runs/plate-a/Sample_Sheet.csv", "runs/plate-a/plate-layout.tsv", "runs/plate-a/batch7_metadata.tsv"],
    ],
    [
      ".txt only counts with a sample-sheet name",
      ["runs/plate-a/README.txt", "runs/plate-a/md5sums.txt", "runs/plate-a/samples.txt"],
      ["runs/plate-a/samples.txt"],
    ],
    [
      "FASTQs, spreadsheets, hidden files and twain outputs are ignored",
      [
        "runs/plate-a/S1_R1.fastq.gz",
        "runs/plate-a/plate_map.xlsx",
        "runs/plate-a/.samplesheet.csv",
        "runs/plate-a/calls.tsv",
        "runs/plate-a/qc_summary.tsv",
        "runs/plate-a/calibration.tsv",
      ],
      [],
    ],
    [
      "keys outside the staged folder and its parent are ignored",
      ["runs/plate-a/sub/SampleSheet.csv", "other/SampleSheet.csv", "SampleSheet.csv", "runs/plate-a/map.tsv"],
      ["runs/plate-a/map.tsv"],
    ],
  ])("%s", (_name, keys, expected) => {
    expect(rankCompanionCandidates(keys.map((k) => obj(k)), PREFIX).map((c) => c.key)).toEqual(expected);
  });

  it("skips empty and oversized objects", () => {
    const ranked = rankCompanionCandidates(
      [obj("runs/plate-a/SampleSheet.csv", 0), obj("runs/plate-a/plate_map.tsv", 50 * 1024 * 1024), obj("runs/plate-a/x.tsv")],
      PREFIX
    );
    expect(ranked.map((c) => c.key)).toEqual(["runs/plate-a/x.tsv"]);
  });

  it("breaks ties by newest, then by key", () => {
    const ranked = rankCompanionCandidates(
      [
        obj("runs/plate-a/b.tsv", 10, "2026-01-01T00:00:00Z"),
        obj("runs/plate-a/a.tsv", 10, "2026-01-01T00:00:00Z"),
        obj("runs/plate-a/c.tsv", 10, "2026-06-01T00:00:00Z"),
      ],
      PREFIX
    );
    expect(ranked.map((c) => c.key)).toEqual(["runs/plate-a/c.tsv", "runs/plate-a/a.tsv", "runs/plate-a/b.tsv"]);
  });

  it("describes each candidate (file name, folder, why)", () => {
    const [illumina, parent] = rankCompanionCandidates([obj("runs/plate-a/SampleSheet.csv", 900), obj("runs/plate_map.tsv")], PREFIX);
    expect(illumina).toMatchObject({ fileName: "SampleSheet.csv", size: 900, location: "prefix", reason: "illumina" });
    expect(parent).toMatchObject({ fileName: "plate_map.tsv", location: "parent", reason: "plate-map" });
  });

  it("caps the list", () => {
    const many = Array.from({ length: 30 }, (_, i) => obj(`runs/plate-a/t${String(i).padStart(2, "0")}.tsv`));
    expect(rankCompanionCandidates(many, PREFIX, { limit: 5 })).toHaveLength(5);
  });

  it("at the bucket root searches only the root", () => {
    expect(rankCompanionCandidates([obj("SampleSheet.csv"), obj("x/plate_map.tsv")], "").map((c) => c.key)).toEqual(["SampleSheet.csv"]);
  });
});
