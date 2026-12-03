import { describe, expect, it } from "vitest";
import { summarizeExportProgress } from "../src/components/ExportProgressPanel";

describe("export progress summary", () => {
  it("uses bytes when the destination reports them", () => {
    expect(
      summarizeExportProgress({ done: 1, total: 4, path: "calls.tsv", bytesDone: 2048, bytesTotal: 8192 })
    ).toEqual({ percent: 25, detail: "1 of 4 files · 2.0 KB of 8.0 KB" });
  });

  it("falls back to file counts without byte totals", () => {
    expect(summarizeExportProgress({ done: 3, total: 4, path: "x" })).toEqual({ percent: 75, detail: "3 of 4 files" });
  });

  it("reports 0% before anything is known", () => {
    expect(summarizeExportProgress(null)).toEqual({ percent: 0, detail: "Starting…" });
    expect(summarizeExportProgress({ done: 0, total: 0, path: "", bytesDone: 0, bytesTotal: 0 }).percent).toBe(0);
  });
});
