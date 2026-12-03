import { describe, expect, it } from "vitest";
import type { PickedItem } from "../src/lib/google/picker";
import { addDrivePicks, commonDriveParent, driveStagePayload } from "../src/sources/gdriveSelection";
import { matchStagePayload } from "../src/sources/staging";
import { buildInputSources, inputSourcesProvenanceJson } from "../src/lib/inputSources";
import { buildResolverRegistry } from "../src/lib/remote/resolverRegistry";
import { createGDriveResolver } from "../src/lib/remote/resolvers/gdrive";
import { isRemoteFastq } from "../src/types";

const pick = (id: string, name: string, sizeBytes?: number, extra: Partial<PickedItem> = {}): PickedItem => ({
  id,
  name,
  mimeType: "application/gzip",
  ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  parentId: "run-folder",
  ...extra,
});

describe("Drive FASTQ selection", () => {
  it("turns picks into secret-free gdrive descriptors and skips non-FASTQ files", () => {
    const { selection, skipped } = addDrivePicks([], [
      pick("1", "S1_R1_001.fastq.gz", 1000, { resourceKey: "rk" }),
      pick("2", "S1_R2_001.fq", undefined, { parentId: undefined }),
      pick("3", "SampleSheet.csv", 20, { mimeType: "text/plain" }),
    ]);
    expect(selection).toEqual([
      { kind: "gdrive", fileId: "1", name: "S1_R1_001.fastq.gz", size: 1000, resourceKey: "rk", parentId: "run-folder" },
      { kind: "gdrive", fileId: "2", name: "S1_R2_001.fq", size: null },
    ]);
    expect(skipped).toEqual(["SampleSheet.csv"]);
  });

  it("adds more picks to an existing selection without duplicating a file", () => {
    const first = addDrivePicks([], [pick("1", "A_R1.fastq.gz", 10)]).selection;
    const { selection } = addDrivePicks(first, [pick("1", "A_R1.fastq.gz", 10), pick("2", "A_R2.fastq.gz", 12)]);
    expect(selection.map((d) => d.fileId)).toEqual(["1", "2"]);
  });

  it("finds the common parent folder, or none when picks span folders", () => {
    const same = addDrivePicks([], [pick("1", "A_R1.fastq.gz"), pick("2", "A_R2.fastq.gz")]).selection;
    expect(commonDriveParent(same)).toBe("run-folder");
    const mixed = addDrivePicks(same, [pick("3", "B_R1.fastq.gz", 1, { parentId: "other" })]).selection;
    expect(commonDriveParent(mixed)).toBeNull();
    expect(commonDriveParent([])).toBeNull();
  });

  it("suggests the run name from the common folder name and records the folder name", () => {
    const sel = addDrivePicks([], [pick("1", "A_R1.fastq.gz", 5)]).selection;
    expect(driveStagePayload(sel, { folderName: "Run 42 / MAD4HatTeR" })).toEqual({
      files: sel,
      sourceLabel: "Google Drive",
      suggestedRunName: "Run_42_MAD4HatTeR",
      inputSourceHints: { parent_name: "Run 42 / MAD4HatTeR" },
    });
    expect(driveStagePayload(sel, {})).toEqual({ files: sel, sourceLabel: "Google Drive" });
  });

  it("pairs Drive R1/R2 files and detects controls like the generic matcher", () => {
    const { selection } = addDrivePicks([], [
      pick("1", "SIMPLSEQ-10_S10_L001_R1_001.fastq.gz", 1000),
      pick("2", "SIMPLSEQ-10_S10_L001_R2_001.fastq.gz", 1100),
      pick("3", "SIMPLSEQ-NEG-CTRL_S4_L001_R1_001.fastq.gz", 500),
      pick("4", "SIMPLSEQ-NEG-CTRL_S4_L001_R2_001.fastq.gz", 500),
      pick("5", "Orphan_S9_L001_R1_001.fastq.gz", 200),
    ]);

    const res = matchStagePayload(driveStagePayload(selection, {}));
    expect(res.pairs).toHaveLength(2);
    expect(res.orphans).toEqual(["Orphan_S9_L001_R1_001.fastq.gz"]);
    expect(res.negCount).toBe(1);
    expect(res.totalBytes).toBe(3100);
    expect(isRemoteFastq(res.pairs[0]!.r1)).toBe(true);
    expect(res.pairs[0]!.r1).toMatchObject({ kind: "gdrive" });
  });

  it("records Drive file ids, names and the folder in input sources, never a token", () => {
    const { selection } = addDrivePicks([], [pick("f1", "S1_R1_001.fastq.gz", 10), pick("f2", "S1_R2_001.fastq.gz", 12)]);
    const { pairs } = matchStagePayload(driveStagePayload(selection, { folderName: "Run 42" }));
    const registry = buildResolverRegistry([
      createGDriveResolver({ session: { getAccessToken: async () => "ya29.secret-token" } }),
    ]);
    const [record] = buildInputSources(pairs, {}, registry);
    expect(record).toMatchObject({
      provider: "gdrive",
      mates: [
        { mate: 1, name: "S1_R1_001.fastq.gz", uri: "gdrive://files/f1", bytes: 10 },
        { mate: 2, name: "S1_R2_001.fastq.gz", uri: "gdrive://files/f2", bytes: 12 },
      ],
      attributes: { parent_id: "run-folder", parent_name: "Run 42" },
    });
    expect(inputSourcesProvenanceJson([record!])).not.toContain("ya29");
  });
});
