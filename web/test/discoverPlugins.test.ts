import { describe, expect, it } from "vitest";
import { discoverPlugins } from "../src/lib/discoverPlugins";

interface Plugin {
  id: string;
}

describe("discoverPlugins", () => {
  it("collects each module's default export, in module order, skipping modules without one", () => {
    const modules: Record<string, { default?: Plugin }> = {
      "./a.ts": { default: { id: "a" } },
      "./helpers.ts": {},
      "./b.ts": { default: { id: "b" } },
    };
    expect(discoverPlugins(modules, (p) => p.id, "widget").map((p) => p.id)).toEqual(["a", "b"]);
  });

  it("rejects two plug-ins with the same id, naming the plug-in type", () => {
    const modules = { "./a.ts": { default: { id: "x" } }, "./b.ts": { default: { id: "x" } } };
    expect(() => discoverPlugins(modules, (p: Plugin) => p.id, "FASTQ source tab")).toThrow(
      /Duplicate FASTQ source tab `x`/
    );
  });
});
