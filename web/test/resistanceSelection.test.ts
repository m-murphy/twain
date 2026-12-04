import { describe, expect, it } from "vitest";
import { formatResSelection, parseResSelection } from "../src/lib/resistance/selection";
import { DEFAULT_RESISTANCE_VIEW_PREFS, loadResistanceViewPrefs, saveResistanceViewPrefs } from "../src/lib/resistance/viewPrefs";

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

import { fmtCi, fmtPct } from "../src/lib/resistance/format";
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

describe("novel variant selection", () => {
  it("parses and round-trips novel:gene:pos:aa (stop allowed), rejecting a missing allele", () => {
    expect(parseResSelection("novel:k13:553:L")).toEqual({ kind: "novel", gene: "k13", aaPosition: 553, aa: "L" });
    expect(parseResSelection("novel:mdr1:189:*")).toEqual({ kind: "novel", gene: "mdr1", aaPosition: 189, aa: "*" });
    expect(parseResSelection("novel:k13:553")).toBeNull();
    for (const s of ["novel:k13:553:L", "novel:mdr1:189:*"]) expect(formatResSelection(parseResSelection(s)!)).toBe(s);
  });
});
