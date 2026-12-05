import { describe, expect, it } from "vitest";
import { buildResistanceQueryInputs, markersSchemaVersionFromProvenance } from "../src/lib/resistance/bundleInputs";
import { fmtCi, fmtPct } from "../src/lib/resistance/format";
import { genotypeOfCall, genotypeOfProfileState } from "../src/lib/resistance/genotype";
import { findSelectionIndex, formatResSelection, parseResSelection, resSelectionsMatch } from "../src/lib/resistance/selection";
import { DEFAULT_RESISTANCE_VIEW_PREFS, loadResistanceViewPrefs, saveResistanceViewPrefs } from "../src/lib/resistance/viewPrefs";
import type { SampleMeta } from "../src/types";
import { call } from "./resistanceFixtures";

describe("genotypeOfCall", () => {
  it("maps every call state to a biological cell state and a glyph", () => {
    expect(genotypeOfCall(call("S", "crt:76", "WT", { K: 1 }))).toEqual({ state: "wt", glyph: "·" });
    expect(genotypeOfCall(call("S", "crt:76", "SYN", { K: 1 }))).toEqual({ state: "wt", glyph: "·" });
    expect(genotypeOfCall(call("S", "crt:76", "MUT", { T: 1 }))).toEqual({ state: "mut", glyph: "T" });
    expect(genotypeOfCall(call("S", "crt:76", "MIXED", { K: 0.6, T: 0.4 }))).toEqual({ state: "mixed", glyph: "K/T" });
    expect(genotypeOfCall(call("S", "crt:76", "POLY_MUT", { N: 0.3, T: 0.7 }))).toEqual({ state: "poly", glyph: "T+" });
    expect(genotypeOfCall(call("S", "crt:76", "NO_CALL"))).toEqual({ state: "nocall", glyph: "" });
    expect(genotypeOfCall(call("S", "crt:76", "ARTEFACT"))).toEqual({ state: "uncallable", glyph: "fs" });
    expect(genotypeOfCall(undefined)).toEqual({ state: "nocall", glyph: "" });
  });

  it("shows a mutant that isn't the focus allele as 'other'", () => {
    expect(genotypeOfCall(call("S", "crt:76", "MUT", { N: 1 }), "T")).toEqual({ state: "other", glyph: "N" });
    expect(genotypeOfCall(call("S", "crt:76", "MUT", { T: 1 }), "T")).toEqual({ state: "mut", glyph: "T" });
  });

  it("maps multi-locus profile states", () => {
    expect(genotypeOfProfileState("CONFIRMED")).toEqual({ state: "confirmed", glyph: "✓" });
    expect(genotypeOfProfileState("POSSIBLE")).toEqual({ state: "possible", glyph: "?" });
    expect(genotypeOfProfileState("ABSENT")).toEqual({ state: "absent", glyph: "·" });
    expect(genotypeOfProfileState("INCOMPLETE")).toEqual({ state: "incomplete", glyph: "" });
  });
});

describe("resistance selection strings", () => {
  it("parses every selection kind from the rsel URL param", () => {
    expect(parseResSelection("marker:crt:76:T")).toEqual({ kind: "marker", gene: "crt", aaPosition: 76, allele: "T" });
    expect(parseResSelection("marker:crt:76")).toEqual({ kind: "marker", gene: "crt", aaPosition: 76, allele: null });
    expect(parseResSelection("cell:S01|crt:76")).toEqual({ kind: "cell", sample: "S01", gene: "crt", aaPosition: 76 });
    expect(parseResSelection("sample:S:01")).toEqual({ kind: "sample", sample: "S:01" });
    expect(parseResSelection("hap:sp_quintuple")).toEqual({ kind: "hap", id: "sp_quintuple" });
    expect(parseResSelection("control:POS_3D7")).toEqual({ kind: "control", sample: "POS_3D7" });
    expect(parseResSelection("marker:crt:x")).toBeNull();
    expect(parseResSelection("bogus")).toBeNull();
    expect(parseResSelection(null)).toBeNull();
  });

  it("round-trips through formatResSelection", () => {
    for (const s of ["marker:crt:76:T", "marker:k13:580", "cell:S01|crt:76", "sample:S1", "hap:crt_72_76", "control:NTC"]) {
      expect(formatResSelection(parseResSelection(s)!)).toBe(s);
    }
  });

  it("parses and round-trips novel:gene:pos:aa (stop allowed), rejecting a missing allele", () => {
    expect(parseResSelection("novel:k13:553:L")).toEqual({ kind: "novel", gene: "k13", aaPosition: 553, aa: "L" });
    expect(parseResSelection("novel:mdr1:189:*")).toEqual({ kind: "novel", gene: "mdr1", aaPosition: 189, aa: "*" });
    expect(parseResSelection("novel:k13:553")).toBeNull();
    for (const s of ["novel:k13:553:L", "novel:mdr1:189:*"]) expect(formatResSelection(parseResSelection(s)!)).toBe(s);
  });
});

describe("hap selection focus and selection matching", () => {
  it("parses and round-trips hap:<id>|<focus>", () => {
    expect(parseResSelection("hap:crt_72_76|CVIET")).toEqual({ kind: "hap", id: "crt_72_76", focus: "CVIET" });
    expect(parseResSelection("hap:k13_who_validated_any|AG-07-016")).toEqual({ kind: "hap", id: "k13_who_validated_any", focus: "AG-07-016" });
    expect(parseResSelection("hap:crt_72_76|")).toEqual({ kind: "hap", id: "crt_72_76", focus: null });
    expect(parseResSelection("hap:|CVIET")).toBeNull();
    for (const s of ["hap:crt_72_76|CVIET", "hap:k13_cis_double:493/539|S2"]) expect(formatResSelection(parseResSelection(s)!)).toBe(s);
    expect(formatResSelection({ kind: "hap", id: "crt_72_76", focus: null })).toBe("hap:crt_72_76");
  });

  it("matches exact, marker codon vs allele, and hap id vs focus in either direction", () => {
    expect(resSelectionsMatch("sample:S1", "sample:S1")).toBe(true);
    expect(resSelectionsMatch("marker:crt:76", "marker:crt:76:T")).toBe(true);
    expect(resSelectionsMatch("marker:crt:76:T", "marker:crt:76")).toBe(true);
    expect(resSelectionsMatch("marker:crt:76:T", "marker:crt:76:N")).toBe(false);
    expect(resSelectionsMatch("marker:crt:76", "marker:crt:72")).toBe(false);
    expect(resSelectionsMatch("hap:crt_72_76", "hap:crt_72_76|CVIET")).toBe(true);
    expect(resSelectionsMatch("hap:crt_72_76|CVIET", "hap:crt_72_76")).toBe(true);
    expect(resSelectionsMatch("hap:crt_72_76|CVIET", "hap:crt_72_76|CVMNK")).toBe(false);
    expect(resSelectionsMatch("hap:crt_72_76", "hap:crt_72_76_x")).toBe(false);
    expect(resSelectionsMatch("cell:S1|crt:76", "marker:crt:76")).toBe(false);
    expect(resSelectionsMatch(null, "sample:S1")).toBe(false);
    expect(resSelectionsMatch(undefined, undefined)).toBe(false);
  });

  it("finds a selection in a visible list, preferring an exact match", () => {
    const list = ["marker:crt:76:T", "marker:crt:76", "hap:crt_72_76", "sample:S1"];
    expect(findSelectionIndex(list, "marker:crt:76")).toBe(1);
    expect(findSelectionIndex(list, "marker:crt:76:N")).toBe(1);
    expect(findSelectionIndex(["marker:crt:76:T"], "marker:crt:76")).toBe(0);
    expect(findSelectionIndex(list, "hap:crt_72_76|CVIET")).toBe(2);
    expect(findSelectionIndex(list, "sample:S9")).toBe(-1);
    expect(findSelectionIndex(list, null)).toBe(-1);
  });
});

describe("resistance view prefs", () => {
  it("defaults to Mean WSAF only and survives corrupt storage", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(loadResistanceViewPrefs(storage)).toEqual(DEFAULT_RESISTANCE_VIEW_PREFS);
    expect(DEFAULT_RESISTANCE_VIEW_PREFS.overview.meanWsaf).toBe(true);
    saveResistanceViewPrefs({ ...DEFAULT_RESISTANCE_VIEW_PREFS, overview: { ...DEFAULT_RESISTANCE_VIEW_PREFS.overview, noCall: true } }, storage);
    expect(loadResistanceViewPrefs(storage).overview.noCall).toBe(true);
    store.set("twain-resistance-view-v1", "{not json");
    expect(loadResistanceViewPrefs(storage)).toEqual(DEFAULT_RESISTANCE_VIEW_PREFS);
    store.set("twain-resistance-view-v1", JSON.stringify({ overview: { targets: "yes" }, matrix: { showExcluded: true } }));
    const p = loadResistanceViewPrefs(storage);
    expect(p.overview.targets).toBe(false);
    expect(p.matrix.showExcluded).toBe(true);
  });
});

describe("resistance number formatting", () => {
  it("formats prevalences and Wilson intervals as percentages", () => {
    expect(fmtPct(0.412)).toBe("41.2%");
    expect(fmtPct(0.5)).toBe("50%");
    expect(fmtPct(null)).toBe("—");
    expect(fmtCi([0.0258, 0.1986])).toBe("[2.6–19.9]");
    expect(fmtCi([0, 1])).toBe("[0–100]");
    expect(fmtCi(null)).toBe("");
  });
});

describe("buildResistanceQueryInputs & markersSchemaVersionFromProvenance", () => {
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

  it("reads rich_annotate.markers_schema_version and treats legacy / unparseable provenance as unknown", () => {
    expect(markersSchemaVersionFromProvenance(JSON.stringify({ rich_annotate: { markers_schema_version: 2 } }))).toBe(2);
    expect(markersSchemaVersionFromProvenance(JSON.stringify({ rich_annotate: { has_markers: true } }))).toBeNull();
    expect(markersSchemaVersionFromProvenance(JSON.stringify({ annotate: {} }))).toBeNull();
    expect(markersSchemaVersionFromProvenance("not json")).toBeNull();
  });
});
