import { describe, expect, it, vi } from "vitest";
import { listRunActions } from "../src/lib/export/runActionRegistry";
import { fixtureRun } from "./fixtures/exportRun";

const sheetsSource = {
  kind: "gsheets",
  label: "Google Sheets: Field 2026 › Samples",
  rowsMatched: 2,
  sourceRef: { spreadsheetId: "ss1", spreadsheetTitle: "Field 2026", tabs: [{ sheetId: 0, title: "Samples", layout: "long" }] },
};

describe("run action registry", () => {
  it("discovers the Google Sheets QC write-back action", () => {
    const action = listRunActions().find((a) => a.id === "gsheets-writeback");
    expect(action?.label).toBe("Write QC status to Google Sheet…");
    const orders = listRunActions().map((a) => a.order);
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
  });

  it("hides write-back for runs without a gsheets sample-sheet source", () => {
    const action = listRunActions().find((a) => a.id === "gsheets-writeback")!;
    expect(action.available(fixtureRun())).toBe(false);
    expect(action.available(fixtureRun({ sampleSheetSources: [{ kind: "upload", label: "plate.csv", rowsMatched: 2 }] }))).toBe(false);
  });

  it("offers write-back on a completed run with a gsheets source when Google is configured", () => {
    vi.stubEnv("VITE_GOOGLE_CLIENT_ID", "client");
    vi.stubEnv("VITE_GOOGLE_API_KEY", "key");
    vi.stubEnv("VITE_GOOGLE_PROJECT_NUMBER", "123");
    try {
      const action = listRunActions().find((a) => a.id === "gsheets-writeback")!;
      expect(action.available(fixtureRun({ sampleSheetSources: [sheetsSource] }))).toBe(true);
      expect(action.available(fixtureRun({ status: "failed", sampleSheetSources: [sheetsSource] }))).toBe(false);
      expect(action.available(fixtureRun())).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
