import { describe, expect, it } from "vitest";
import { MAX_ATTRIBUTE_COLUMNS } from "../src/lib/sampleAttributes";
import {
  CURATED_CONTROL_STRAINS,
  addAttributeColumn,
  autoDetectControlDraft,
  bulkApplyField,
  commitSampleMetaDraft,
  countChangedRows,
  countDistinctAttributeValues,
  exportSampleMetaTsv,
  initSampleMetaDraft,
  isFieldChanged,
  isRowChanged,
  normalizeDraftRow,
  removeAttributeColumn,
  validateSampleMetaDraft,
  type SampleMetaDraft,
} from "../src/lib/sampleMetaEdit";
import { parseSampleSheet } from "../src/lib/sampleSheet";
import type { SampleMeta, SampleQcRow } from "../src/types";

const qc = (sample: string, extra: Partial<SampleQcRow> = {}): SampleQcRow =>
  ({ sample, role: "sample", status: "pass", ...extra }) as SampleQcRow;

const QC: SampleQcRow[] = [
  qc("S1", { plate: "P1", well: "A1" }),
  qc("S2", { strain: "ignored-by-meta" }),
  qc("CTRL", { role: "pos", strain: "3D7" }),
];

const META: Record<string, SampleMeta> = {
  S1: { sample: "S1", density: 1200, project: "Study", attributes: { site: "Kampala", arm: "A" }, i7: "ACGT" },
  S2: {
    sample: "S2",
    plate: "P2",
    well: "B3",
    strain: "",
    attributes: { district: "Tororo" },
    i7: "TTTT",
    i5: "GGGG",
    i7Id: "N701",
    i5Id: "S501",
    sheetSampleId: "S2_sheet",
  },
};

function edit(draft: SampleMetaDraft, sample: string, patch: Partial<SampleMetaDraft["rows"][string]>): SampleMetaDraft {
  return { ...draft, rows: { ...draft.rows, [sample]: { ...draft.rows[sample]!, ...patch } } };
}

describe("CURATED_CONTROL_STRAINS", () => {
  it("lists the catalog's control strains, sorted and unique", () => {
    expect(CURATED_CONTROL_STRAINS).toEqual(expect.arrayContaining(["3D7", "Dd2", "HB3", "7G8", "W2", "K1"]));
    expect(new Set(CURATED_CONTROL_STRAINS).size).toBe(CURATED_CONTROL_STRAINS.length);
    const sorted = [...CURATED_CONTROL_STRAINS].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    expect(CURATED_CONTROL_STRAINS).toEqual(sorted);
  });
});

describe("initSampleMetaDraft", () => {
  it("builds one row per QC sample with stored metadata over QC values", () => {
    const d = initSampleMetaDraft(QC, META);
    expect(Object.keys(d.rows)).toEqual(["S1", "S2", "CTRL"]);
    expect(d.rows.S1).toEqual({
      sample: "S1",
      role: "sample",
      strain: "",
      plate: "P1",
      well: "A1",
      density: "1200",
      project: "Study",
      attributes: { site: "Kampala", arm: "A" },
    });
    expect(d.rows.S2).toMatchObject({ plate: "P2", well: "B3", strain: "", density: "", project: "" });
    expect(d.rows.CTRL).toMatchObject({ role: "pos", strain: "3D7", attributes: {} });
    expect(d.attributeKeys).toEqual(["arm", "district", "site"]);
  });

  it("copies attributes so editing the draft never touches stored metadata", () => {
    const d = initSampleMetaDraft(QC, META);
    d.rows.S1!.attributes.site = "changed";
    expect(META.S1!.attributes!.site).toBe("Kampala");
  });
});

describe("normalizeDraftRow", () => {
  it("trims fields and canonicalises valid wells only", () => {
    const d = initSampleMetaDraft(QC, META);
    const n = normalizeDraftRow({ ...d.rows.S1!, well: " a01 ", plate: " P1 ", attributes: { site: " x " } });
    expect(n).toMatchObject({ well: "A1", plate: "P1", attributes: { site: "x" } });
    expect(normalizeDraftRow({ ...d.rows.S1!, well: " Z99 " }).well).toBe("Z99");
  });
});

describe("validateSampleMetaDraft", () => {
  it("accepts a clean draft", () => {
    expect(validateSampleMetaDraft(initSampleMetaDraft(QC, META))).toEqual({
      wellErrors: {},
      densityErrors: {},
      errorCount: 0,
    });
  });

  it("flags invalid well syntax", () => {
    const d = edit(initSampleMetaDraft(QC, META), "S1", { well: "Q1" });
    const v = validateSampleMetaDraft(d);
    expect(Object.keys(v.wellErrors)).toEqual(["S1"]);
    expect(v.wellErrors.S1).toMatch(/Invalid well/);
    expect(v.errorCount).toBe(1);
  });

  it("flags duplicate (plate, well) after normalising, defaulting blank plates", () => {
    let d = initSampleMetaDraft(QC, META);
    d = edit(d, "S2", { plate: " P1 ", well: "a01" });
    let v = validateSampleMetaDraft(d);
    expect(Object.keys(v.wellErrors).sort()).toEqual(["S1", "S2"]);
    expect(v.wellErrors.S1).toMatch(/Duplicate well A1 on P1 \(also S2\)/);

    // Same well on different plates is fine.
    d = edit(d, "S2", { plate: "P2" });
    expect(validateSampleMetaDraft(d).errorCount).toBe(0);

    // Blank plates share the default plate.
    d = edit(edit(d, "S1", { plate: "" }), "CTRL", { plate: "", well: "A1" });
    v = validateSampleMetaDraft(d);
    expect(Object.keys(v.wellErrors).sort()).toEqual(["CTRL", "S1"]);
  });

  it("flags unparseable densities but accepts numbers and placeholders", () => {
    let d = initSampleMetaDraft(QC, META);
    for (const ok of ["", "1,200", "3.5e3", "NA", "nd", "<LOD", " 42 "]) {
      expect(validateSampleMetaDraft(edit(d, "S1", { density: ok })).errorCount).toBe(0);
    }
    for (const bad of ["abc", "-5", "0", "12x"]) {
      d = edit(d, "S1", { density: bad });
      const v = validateSampleMetaDraft(d);
      expect(Object.keys(v.densityErrors)).toEqual(["S1"]);
      expect(v.errorCount).toBe(1);
    }
  });
});

describe("change tracking", () => {
  it("ignores whitespace and well formatting", () => {
    const base = initSampleMetaDraft(QC, META);
    const cur = edit(base, "S1", { well: "a01", plate: " P1 " });
    expect(isFieldChanged(base.rows.S1!, cur.rows.S1!, "well")).toBe(false);
    expect(isRowChanged(base.rows.S1!, cur.rows.S1!, cur.attributeKeys)).toBe(false);
    expect(countChangedRows(base, cur)).toBe(0);
  });

  it("detects built-in and attribute edits", () => {
    const base = initSampleMetaDraft(QC, META);
    let cur = edit(base, "S1", { role: "neg" });
    cur = edit(cur, "S2", { attributes: { district: "Busia" } });
    expect(isFieldChanged(base.rows.S1!, cur.rows.S1!, "role")).toBe(true);
    expect(isFieldChanged(base.rows.S2!, cur.rows.S2!, "attr:district")).toBe(true);
    expect(isFieldChanged(base.rows.S2!, cur.rows.S2!, "attr:site")).toBe(false);
    expect(isRowChanged(base.rows.S2!, cur.rows.S2!, ["site"])).toBe(false);
    expect(countChangedRows(base, cur)).toBe(2);
  });

  it("counts rows that lose a removed column's value", () => {
    const base = initSampleMetaDraft(QC, META);
    expect(countChangedRows(base, removeAttributeColumn(base, "site"))).toBe(1);
    expect(countChangedRows(base, removeAttributeColumn(base, "nope"))).toBe(0);
  });
});

describe("attribute columns", () => {
  it("adds a valid column at the end without touching rows", () => {
    const d = initSampleMetaDraft(QC, META);
    const r = addAttributeColumn(d, "  Visit   day ");
    expect("draft" in r && r.key).toBe("Visit day");
    if (!("draft" in r)) throw new Error("expected draft");
    expect(r.draft.attributeKeys).toEqual(["arm", "district", "site", "Visit day"]);
    expect(r.draft.rows).toBe(d.rows);
  });

  it("rejects empty, secret-like, reserved and duplicate names", () => {
    const d = initSampleMetaDraft(QC, META);
    for (const bad of ["", "   ", "__proto__", "api_key", "Password", "Well", "density", "i7id", "Type", "Site"]) {
      expect(addAttributeColumn(d, bad)).toHaveProperty("error");
    }
  });

  it("enforces MAX_ATTRIBUTE_COLUMNS", () => {
    const d: SampleMetaDraft = {
      rows: {},
      attributeKeys: Array.from({ length: MAX_ATTRIBUTE_COLUMNS }, (_, i) => `k${i}`),
    };
    expect(addAttributeColumn(d, "extra")).toEqual({ error: expect.stringContaining(String(MAX_ATTRIBUTE_COLUMNS)) });
  });

  it("removes a column and its values", () => {
    const d = removeAttributeColumn(initSampleMetaDraft(QC, META), "site");
    expect(d.attributeKeys).toEqual(["arm", "district"]);
    expect(d.rows.S1!.attributes).toEqual({ arm: "A" });
  });

  it("counts distinct values and Group-by readiness across clinical samples only", () => {
    let d = initSampleMetaDraft(QC, META);
    expect(countDistinctAttributeValues(d, "site")).toEqual({ distinct: 1, coverage: 1, stratifiable: false });
    d = bulkApplyField(d, ["CTRL"], "attr:site", "Gulu");
    // Controls never enter Resistance Group by, so CTRL alone does not make it stratifiable.
    expect(countDistinctAttributeValues(d, "site")).toEqual({ distinct: 1, coverage: 1, stratifiable: false });
    d = bulkApplyField(d, ["S2"], "attr:site", " Gulu ");
    expect(countDistinctAttributeValues(d, "site")).toEqual({ distinct: 2, coverage: 2, stratifiable: true });
    expect(countDistinctAttributeValues(d, "missing")).toEqual({ distinct: 0, coverage: 0, stratifiable: false });
  });
});

describe("bulkApplyField", () => {
  it("sets a built-in field on the chosen samples only", () => {
    const d = initSampleMetaDraft(QC, META);
    const out = bulkApplyField(d, ["S1", "S2", "unknown"], "plate", "Plate 9");
    expect(out.rows.S1!.plate).toBe("Plate 9");
    expect(out.rows.S2!.plate).toBe("Plate 9");
    expect(out.rows.CTRL!.plate).toBe("");
    expect(d.rows.S1!.plate).toBe("P1");
    expect(out.rows.unknown).toBeUndefined();
  });

  it("applies bulk strain only to positive controls and clears strain when leaving pos role", () => {
    let d = initSampleMetaDraft(QC, META);
    d = bulkApplyField(d, ["S1", "CTRL"], "strain", "Dd2");
    expect(d.rows.S1!.strain).toBe("");
    expect(d.rows.CTRL!.strain).toBe("Dd2");
    d = bulkApplyField(d, ["CTRL"], "role", "sample");
    expect(d.rows.CTRL!.strain).toBe("");
  });

  it("validates roles and attribute keys", () => {
    const d = initSampleMetaDraft(QC, META);
    expect(bulkApplyField(d, ["S1"], "role", "pos").rows.S1!.role).toBe("pos");
    expect(bulkApplyField(d, ["S1"], "role", "bogus")).toBe(d);
    expect(bulkApplyField(d, ["S1"], "attr:nope", "x")).toBe(d);
  });

  it("sets and clears attribute values", () => {
    const d = initSampleMetaDraft(QC, META);
    expect(bulkApplyField(d, ["S2"], "attr:arm", "B").rows.S2!.attributes).toEqual({ district: "Tororo", arm: "B" });
    expect(bulkApplyField(d, ["S1"], "attr:arm", "").rows.S1!.attributes).toEqual({ site: "Kampala" });
  });
});

describe("autoDetectControlDraft", () => {
  const names = ["DS2-DC1-10k", "NTC_1", "3D7_pos", "AG-07-001", "Already"];
  const d = initSampleMetaDraft(
    names.map((n) => qc(n, n === "Already" ? { role: "neg" } : {})),
    {}
  );

  it("marks negatives, named strains and control-like names", () => {
    const { draft, detectedCount } = autoDetectControlDraft(d);
    expect(detectedCount).toBe(3);
    expect(draft.rows["DS2-DC1-10k"]).toMatchObject({ role: "pos", strain: "" });
    expect(draft.rows.NTC_1).toMatchObject({ role: "neg" });
    expect(draft.rows["3D7_pos"]).toMatchObject({ role: "pos", strain: "3D7" });
    expect(draft.rows["AG-07-001"]).toMatchObject({ role: "sample" });
    expect(draft.rows.Already).toMatchObject({ role: "neg" });
  });

  it("honours custom negative patterns and leaves non-sample rows alone", () => {
    const { draft } = autoDetectControlDraft(d, ["blank"]);
    expect(draft.rows.NTC_1!.role).toBe("pos"); // still control-like by name, but not a negative by pattern
    const again = autoDetectControlDraft(autoDetectControlDraft(d).draft);
    expect(again.detectedCount).toBe(0);
  });

  it("keeps an existing strain", () => {
    const withStrain = edit(d, "3D7_pos", { strain: "NF54" });
    expect(autoDetectControlDraft(withStrain).draft.rows["3D7_pos"]!.strain).toBe("NF54");
  });
});

describe("commitSampleMetaDraft", () => {
  it("rewrites only changed rows and preserves index fields and sheetSampleId", () => {
    const base = initSampleMetaDraft(QC, META);
    let cur = edit(base, "S2", {
      role: "pos",
      strain: " Dd2 ",
      plate: " ",
      well: "c05",
      density: "2,500",
      project: " Proj ",
      attributes: { district: "  Busia  ", arm: "" },
    });
    cur = edit(cur, "CTRL", { well: "H12" });
    const { mergedMeta, changedSamples } = commitSampleMetaDraft(META, base, cur);
    expect(changedSamples).toEqual(["CTRL", "S2"]);
    expect(mergedMeta.S1).toBe(META.S1);
    expect(mergedMeta.S2).toEqual({
      sample: "S2",
      role: "pos",
      strain: "Dd2",
      well: "C5",
      density: 2500,
      project: "Proj",
      attributes: { district: "Busia" },
      i7: "TTTT",
      i5: "GGGG",
      i7Id: "N701",
      i5Id: "S501",
      sheetSampleId: "S2_sheet",
    });
    expect(mergedMeta.CTRL).toEqual({ sample: "CTRL", role: "pos", strain: "3D7", well: "H12" });
  });

  it("drops cleared fields and empty attributes", () => {
    const base = initSampleMetaDraft(QC, META);
    const cur = edit(base, "S1", { density: "NA", project: "", attributes: {} });
    const { mergedMeta } = commitSampleMetaDraft(META, base, cur);
    expect(mergedMeta.S1).toEqual({ sample: "S1", role: "sample", plate: "P1", well: "A1", i7: "ACGT" });
  });

  it("applies removed attribute columns to rows that had them", () => {
    const base = initSampleMetaDraft(QC, META);
    const { mergedMeta, changedSamples } = commitSampleMetaDraft(META, base, removeAttributeColumn(base, "district"));
    expect(changedSamples).toEqual(["S2"]);
    expect(mergedMeta.S2!.attributes).toBeUndefined();
    expect(mergedMeta.S2!.sheetSampleId).toBe("S2_sheet");
  });

  it("returns no changes for an untouched draft", () => {
    const base = initSampleMetaDraft(QC, META);
    expect(commitSampleMetaDraft(META, base, base).changedSamples).toEqual([]);
  });
});

describe("exportSampleMetaTsv", () => {
  it("writes a clean TSV in QC order with attribute columns", () => {
    let d = initSampleMetaDraft(QC, META);
    d = edit(d, "S2", { well: "b03", attributes: { district: "Tororo\tEast\nside" } });
    const tsv = exportSampleMetaTsv(QC, d);
    expect(tsv.endsWith("\n")).toBe(true);
    const lines = tsv.slice(0, -1).split("\n");
    expect(lines[0]).toBe("sample\trole\tstrain\tplate\twell\tdensity\tproject\tarm\tdistrict\tsite");
    expect(lines[1]).toBe("S1\tsample\t\tP1\tA1\t1200\tStudy\tA\t\tKampala");
    expect(lines[2]).toBe("S2\tsample\t\tP2\tB3\t\t\t\tTororo East side\t");
    expect(lines[3]).toBe("CTRL\tpos\t3D7\t\t\t\t\t\t\t");
    expect(lines).toHaveLength(4);
  });

  it("round-trips through parseSampleSheet", () => {
    let d = initSampleMetaDraft(QC, META);
    d = edit(d, "S2", { role: "neg" });
    const parsed = parseSampleSheet(exportSampleMetaTsv(QC, d)).metaBySample;
    expect(parsed.S1).toMatchObject({ plate: "P1", well: "A1", density: 1200, project: "Study", attributes: { arm: "A", site: "Kampala" } });
    expect(parsed.S2).toMatchObject({ role: "neg", plate: "P2", well: "B3", attributes: { district: "Tororo" } });
    expect(parsed.CTRL).toMatchObject({ role: "pos", strain: "3D7" });
  });
});
