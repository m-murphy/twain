/**
 * Curated example datasets: the data module the ENA tab's example cards read. These checks guard
 * the edits a maintainer makes by hand (a typo'd accession, a panel id that no longer exists).
 */
import { describe, expect, it } from "vitest";
import { classifyAccession } from "../src/lib/ena/accessions";
import { CURATED_EXAMPLES, CURATED_EXAMPLES_VERSION } from "../src/lib/ena/curatedExamples";
import { PANEL_PRESETS } from "../src/panels/catalog";

describe("curated ENA examples", () => {
  it("opens with the PRJNA1252738 MAD4HatTeR workshop subset and a full-BioProject option", () => {
    expect(CURATED_EXAMPLES_VERSION).toBeGreaterThanOrEqual(1);
    const [workshop] = CURATED_EXAMPLES;
    expect(workshop?.study).toBe("PRJNA1252738");
    expect(workshop?.panelHint).toBe("preset:d1.1+r1.2+r2.1");
    expect(workshop?.full).toMatchObject({ accessions: ["PRJNA1252738"], runCount: 291 });

    const samples = workshop!.runs.filter((r) => r.role === "sample");
    expect(samples.length).toBeGreaterThanOrEqual(6);
    expect(samples.length).toBeLessThanOrEqual(12);
    expect(workshop!.runs.some((r) => r.role === "control")).toBe(true);
  });

  it("lists only valid run accessions, consistent counts and embedded panel presets", () => {
    const presets = new Set(PANEL_PRESETS.map((p) => p.id));
    for (const ex of CURATED_EXAMPLES) {
      for (const r of ex.runs) expect(classifyAccession(r.run)?.kind).toBe("run");
      expect(new Set(ex.runs.map((r) => r.run)).size).toBe(ex.runs.length);
      if (ex.panelHint) expect(presets.has(ex.panelHint)).toBe(true);
      for (const acc of ex.full?.accessions ?? []) expect(classifyAccession(acc)).not.toBeNull();
    }
    expect(new Set(CURATED_EXAMPLES.map((e) => e.id)).size).toBe(CURATED_EXAMPLES.length);
  });
});
