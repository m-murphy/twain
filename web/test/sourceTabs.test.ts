import { describe, expect, it } from "vitest";
import { buildSourceTabList, fastqSourceTabs } from "../src/sources/sourceTabs";
import type { FastqSourceTab } from "../src/sources/sourceTab";

describe("FASTQ source tab plug-ins", () => {
  it("discovers Local files and BaseSpace from the plug-in directory, in order", () => {
    const ids = fastqSourceTabs.map((t) => t.id);
    expect(ids.slice(0, 2)).toEqual(["local", "basespace"]);
    expect(fastqSourceTabs.find((t) => t.id === "local")!.label).toBe("Local Files");
    expect(fastqSourceTabs.find((t) => t.id === "basespace")!.label).toBe("BaseSpace");
  });

  it("sorts by order, drops unavailable tabs and rejects duplicate ids", () => {
    const tab = (id: string, order: number, available = true): FastqSourceTab => ({
      id,
      label: id,
      order,
      available: () => available,
      component: () => null,
    });
    expect(buildSourceTabList([tab("b", 20), tab("a", 10), tab("x", 5, false)]).map((t) => t.id)).toEqual(["a", "b"]);
    expect(() => buildSourceTabList([tab("a", 1), tab("a", 2)])).toThrow(/Duplicate FASTQ source tab `a`/);
  });
});
