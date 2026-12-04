import { describe, expect, it } from "vitest";
import { buildResistanceQueryInputs, markersSchemaVersionFromProvenance } from "../src/lib/resistance/bundleInputs";
import type { SampleMeta } from "../src/types";

const samples = [
  { sample: "S1", role: "sample", status: "pass" },
  { sample: "S2", role: "sample", status: "fail" },
  { sample: "POS", role: "pos", status: "pos-ok", strain: "Dd2" },
  { sample: "NTC", role: "neg", status: "neg-ok" },
] as const;
const sampleMeta: Record<string, SampleMeta> = {
  S1: { sample: "S1", plate: "P1", well: "A1", project: "TES", attributes: { site: "North" } },
  POS: { sample: "POS", strain: "dd2" },
};

describe("buildResistanceQueryInputs", () => {
  it("emits every sample in the universe and stable per-sample context for control validation", () => {
    const { universe, cohort } = buildResistanceQueryInputs(samples, sampleMeta);
    expect(universe).toEqual({ samples: ["S1", "S2", "POS", "NTC"], markers: [] });
    expect(cohort.samples).toEqual({
      S1: { role: "clinical", plate: "P1", well: "A1", project: "TES", attributes: { site: "North" } },
      S2: { role: "clinical" },
      POS: { role: "positive", strain: "Dd2" },
      NTC: { role: "negative" },
    });
    expect(cohort.controls).toBe("separate");
    expect(cohort.exclude_qc_fail).toBe(false);
  });

  it("does not change when QC verdicts change, so QC edits never re-project", () => {
    const a = buildResistanceQueryInputs(samples, sampleMeta);
    const b = buildResistanceQueryInputs(
      samples.map((s) => ({ ...s, status: s.role === "sample" ? ("warn" as const) : s.status })),
      sampleMeta
    );
    expect(b.key).toBe(a.key);
    const c = buildResistanceQueryInputs(samples, { ...sampleMeta, S2: { sample: "S2", plate: "P9" } });
    expect(c.key).not.toBe(a.key);
  });
});

describe("markersSchemaVersionFromProvenance", () => {
  it("reads rich_annotate.markers_schema_version and treats legacy / unparseable provenance as unknown", () => {
    expect(markersSchemaVersionFromProvenance(JSON.stringify({ rich_annotate: { markers_schema_version: 2 } }))).toBe(2);
    expect(markersSchemaVersionFromProvenance(JSON.stringify({ rich_annotate: { has_markers: true } }))).toBeNull();
    expect(markersSchemaVersionFromProvenance(JSON.stringify({ annotate: {} }))).toBeNull();
    expect(markersSchemaVersionFromProvenance("not json")).toBeNull();
  });
});
