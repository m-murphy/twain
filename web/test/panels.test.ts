import { describe, expect, it } from "vitest";
import { resolvePresetPanel, normalizeCustomAmpliconInfo } from "../src/panels/catalog";

describe("embedded panel catalog", () => {
  it("deduplicates the 3 shared ldh loci between D1.1 and R1.2", () => {
    const p = resolvePresetPanel("preset:d1.1+r1.2");
    expect(p.targetCount).toBe(214);
    expect(p.duplicateCount).toBe(3);
    expect(p.ampliconInfo.split("\n")[0]).toContain("\tpool");
    expect(p.referenceFasta).toContain(">");
  });

  it("merges D1.1 + R1.2 + R2.1 into 243 unique loci", () => {
    const p = resolvePresetPanel("preset:d1.1+r1.2+r2.1");
    expect(p.targetCount).toBe(243);
  });

  it("normalizes custom amplicon_info without a pool column", () => {
    const raw = "target_name\tfwd_primer\trev_primer\nLOC1\tACGT\tTGCA\nLOC2\tAAAA\tTTTT\n";
    const norm = normalizeCustomAmpliconInfo(raw, "my_pool");
    expect(norm.targetCount).toBe(2);
    expect(norm.locusToPool).toEqual({ LOC1: "my_pool", LOC2: "my_pool" });
    expect(norm.tsv).toContain("LOC1\tACGT\tTGCA\tmy_pool");
  });
});
