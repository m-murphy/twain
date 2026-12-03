import { describe, expect, it } from "vitest";
import { pickerSpec, toPickedItems } from "../src/lib/google/picker";

describe("Google Picker modes", () => {
  it("FASTQ mode multi-selects files across folders and shared drives", () => {
    const spec = pickerSpec("fastq");
    expect(spec).toMatchObject({ viewId: "DOCS", includeFolders: true, selectFolders: false, multiselect: true, sharedDrives: true });
    expect(spec.mimeTypes).toEqual(expect.arrayContaining(["application/gzip", "application/x-gzip", "application/octet-stream"]));
  });

  it("spreadsheet mode picks a single Google Sheet", () => {
    expect(pickerSpec("spreadsheet")).toMatchObject({
      viewId: "SPREADSHEETS",
      mimeTypes: ["application/vnd.google-apps.spreadsheet"],
      multiselect: false,
    });
  });

  it("folder modes pick a single folder", () => {
    for (const mode of ["folder", "exportFolder"] as const) {
      expect(pickerSpec(mode)).toMatchObject({
        viewId: "FOLDERS",
        mimeTypes: ["application/vnd.google-apps.folder"],
        includeFolders: true,
        selectFolders: true,
        multiselect: false,
        sharedDrives: true,
      });
    }
  });

  it("export-files mode multi-selects files and the evidence folder inside a shared export", () => {
    expect(pickerSpec("exportFiles")).toMatchObject({
      viewId: "DOCS",
      includeFolders: true,
      selectFolders: true,
      multiselect: true,
      sharedDrives: true,
    });
    expect(pickerSpec("exportFiles").mimeTypes).toBeUndefined();
  });

  it("maps picked documents to plain descriptors", () => {
    expect(
      toPickedItems([
        {
          id: "f1",
          name: "S1_R1.fastq.gz",
          mimeType: "application/gzip",
          sizeBytes: "1048576",
          resourceKey: "rk",
          parentId: "folder-1",
          url: "https://drive.google.com/file/d/f1/view?usp=drive_web",
        },
        { id: "f2", name: "Plate map", mimeType: "application/vnd.google-apps.spreadsheet", sizeBytes: 0 },
        { name: "no id" },
      ])
    ).toEqual([
      { id: "f1", name: "S1_R1.fastq.gz", mimeType: "application/gzip", sizeBytes: 1048576, resourceKey: "rk", parentId: "folder-1" },
      { id: "f2", name: "Plate map", mimeType: "application/vnd.google-apps.spreadsheet" },
    ]);
  });
});
