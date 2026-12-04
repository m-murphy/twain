import { afterEach, describe, expect, it, vi } from "vitest";
import gdriveTab from "../src/sources/tabs/gdrive";
import { fastqSourceTabs } from "../src/sources/sourceTabs";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Google Drive FASTQ source tab", () => {
  it("is hidden when the Google env config is missing", () => {
    expect(gdriveTab.available()).toBe(false);
    expect(fastqSourceTabs.map((t) => t.id)).not.toContain("gdrive");
  });

  it("appears after Local files and BaseSpace when all three Google values are configured", () => {
    vi.stubEnv("VITE_GOOGLE_CLIENT_ID", "id.apps.googleusercontent.com");
    vi.stubEnv("VITE_GOOGLE_API_KEY", "key");
    expect(gdriveTab.available()).toBe(false);
    vi.stubEnv("VITE_GOOGLE_PROJECT_NUMBER", "123");
    expect(gdriveTab.available()).toBe(true);
    expect(gdriveTab).toMatchObject({ id: "gdrive", label: "Google Drive" });
    expect(gdriveTab.order).toBeGreaterThan(20);
  });
});
