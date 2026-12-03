import { describe, expect, it } from "vitest";
import { fastqSourceTabs } from "../src/sources/sourceTabs";
import { buildCloudModeList, cloudStorageModes } from "../src/sources/cloud/cloudModes";
import type { CloudStorageMode } from "../src/sources/cloud/cloudMode";

describe("Cloud storage source tab", () => {
  it("is discovered from the source-tab plug-in directory after Local Files and BaseSpace", () => {
    const tab = fastqSourceTabs.find((t) => t.id === "cloud");
    expect(tab?.label).toBe("Cloud storage");
    expect(fastqSourceTabs.map((t) => t.id).indexOf("cloud")).toBeGreaterThan(fastqSourceTabs.map((t) => t.id).indexOf("basespace"));
  });

  it("discovers the Presigned links mode from the cloud mode plug-in directory", () => {
    expect(cloudStorageModes.map((m) => m.id)).toContain("presigned");
    expect(cloudStorageModes.find((m) => m.id === "presigned")!.label).toBe("Presigned links");
  });

  it("sorts modes by order, drops unavailable ones and rejects duplicate ids", () => {
    const mode = (id: string, order: number, available = true): CloudStorageMode => ({
      id,
      label: id,
      order,
      available: () => available,
      component: () => null,
    });
    expect(buildCloudModeList([mode("s3", 20), mode("presigned", 10), mode("x", 1, false)]).map((m) => m.id)).toEqual(["presigned", "s3"]);
    expect(() => buildCloudModeList([mode("a", 1), mode("a", 2)])).toThrow(/Duplicate cloud storage mode `a`/);
  });
});
