import { afterEach, describe, expect, it, vi } from "vitest";
import { fastqSourceTabs } from "../src/sources/sourceTabs";

const enaTab = () => fastqSourceTabs.find((t) => t.id === "ena")!;

describe("ENA source tab plug-in", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is discovered after Local files and BaseSpace", () => {
    const ids = fastqSourceTabs.map((t) => t.id);
    expect(ids.indexOf("ena")).toBeGreaterThan(ids.indexOf("basespace"));
    expect(enaTab().label).toBe("Public archive (ENA / SRA)");
  });

  it("selects itself when New Run opens from an ENA deep link", () => {
    const at = (hash: string) => vi.stubGlobal("window", { location: { hash }, history: { state: null } });
    at("#/new?source=ena&acc=PRJNA1252738&runs=SRR33216419");
    expect(enaTab().autoSelect?.()).toBe(true);
    at("#/new");
    expect(enaTab().autoSelect?.()).toBe(false);
    at("#/new?source=ena&acc=not-an-accession");
    expect(enaTab().autoSelect?.()).toBe(false);
  });
});
