import { afterEach, describe, expect, it, vi } from "vitest";
import gsheets from "../src/sampleSheet/producers/gsheets";
import { listSampleSheetProducers } from "../src/sampleSheet/registry";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Google Sheets sample-sheet producer", () => {
  it("is discovered after the local-file upload, with an add action and a refresh hook", () => {
    const kinds = listSampleSheetProducers().map((p) => p.kind);
    expect(kinds.indexOf("gsheets")).toBeGreaterThan(kinds.indexOf("manual-upload"));
    expect(gsheets).toMatchObject({ kind: "gsheets", label: "Google Sheets", order: 10 });
    expect(gsheets.addAction).toBeDefined();
    expect(gsheets.refresh).toBeTypeOf("function");
  });

  it("is available only when the Google env config is complete", () => {
    expect(gsheets.available()).toBe(false);
    vi.stubEnv("VITE_GOOGLE_CLIENT_ID", "id.apps.googleusercontent.com");
    vi.stubEnv("VITE_GOOGLE_API_KEY", "key");
    vi.stubEnv("VITE_GOOGLE_PROJECT_NUMBER", "123");
    expect(gsheets.available()).toBe(true);
  });
});
