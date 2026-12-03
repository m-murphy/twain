import { describe, expect, it } from "vitest";
import { fastqSourceTabs } from "../src/sources/sourceTabs";

describe("ENA source tab plug-in", () => {
  it("is discovered after Local files and BaseSpace", () => {
    const ids = fastqSourceTabs.map((t) => t.id);
    expect(ids.indexOf("ena")).toBeGreaterThan(ids.indexOf("basespace"));
    expect(fastqSourceTabs.find((t) => t.id === "ena")!.label).toBe("Public archive (ENA / SRA)");
  });
});
