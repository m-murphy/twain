import { describe, expect, it } from "vitest";
import { resolveCohort } from "../src/lib/resistance/aggregate";
import {
  buildControlsView,
  buildNovelVariantRows,
  controlCheckCells,
  resistanceLabFindings,
  type ControlCheck,
  type ControlsInput,
  type NovelRowOptions,
} from "../src/lib/resistance/novelControls";
import type { ControlValidationRow, NegativeControlLeak, NovelVariantCall } from "../src/lib/resistanceBundle";
import { RESISTANCE_CATALOG } from "../src/panels/resistanceCatalog";
import { call } from "./resistanceFixtures";

function nv(sample: string, change: string, extra: Partial<NovelVariantCall> = {}): NovelVariantCall {
  const m = /^(\w+):([A-Z*])(\d+)([A-Z*])$/.exec(change)!;
  const [, gene, ref, pos, aa] = m as unknown as [string, string, string, string, string];
  return {
    sample,
    gene,
    gene_id: gene,
    aa_position: Number(pos),
    ref_codon: "AAA",
    codon: "ACA",
    ref_aa: ref,
    sensitive_aa: ref,
    aa,
    effect: "nonsyn",
    sensitive_effect: "nonsyn",
    target: "T1",
    reads: 50,
    share: 0.5,
    category: gene === "csp" ? "vaccine_antigen" : "drug_resistance",
    group: "background",
    in_k13_propeller: gene === "k13" && Number(pos) >= 440 && Number(pos) <= 680,
    in_positive_control: false,
    flags: [],
    ...extra,
  };
}

const cohort = new Set(["S1", "S2", "S3"]);
const base: NovelRowOptions = {
  cohort,
  positiveControls: new Set(["POS"]),
  categories: ["drug_resistance"],
  minReads: 0,
  minSharePct: 0,
  showLowSupport: false,
};

const keys = (rows: { key: string }[]) => rows.map((r) => r.key);

describe("buildNovelVariantRows", () => {
  it("aggregates per variant across cohort carriers with p. notation, sample count, max share and total reads", () => {
    const rows = buildNovelVariantRows(
      [nv("S1", "mdr1:K189T", { share: 0.2, reads: 30 }), nv("S2", "mdr1:K189T", { share: 0.6, reads: 90, flags: ["low_complexity"] })],
      base
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      key: "mdr1:189:T",
      change: "p.K189T",
      samples: 2,
      maxShare: 0.6,
      totalReads: 120,
      flags: ["low_complexity"],
      inControls: false,
    });
    expect(rows[0]!.carriers.map((c) => c.sample)).toEqual(["S2", "S1"]);
  });

  it("puts k13 propeller (codons 440–680) variants first", () => {
    const rows = buildNovelVariantRows(
      [
        nv("S1", "crt:A100T"),
        nv("S2", "crt:A100T"),
        nv("S1", "k13:N150S"),
        nv("S2", "k13:N150S"),
        nv("S1", "k13:P553L"),
        nv("S2", "k13:P553L"),
      ],
      base
    );
    expect(keys(rows)).toEqual(["k13:553:L", "crt:100:T", "k13:150:S"]);
    expect(rows[0]!.inK13Propeller).toBe(true);
    expect(rows[2]!.inK13Propeller).toBe(false);
  });

  it("excludes csp (vaccine_antigen) unless its category is active", () => {
    const variants = [nv("S1", "csp:K317E"), nv("S2", "csp:K317E"), nv("S1", "mdr1:K189T"), nv("S2", "mdr1:K189T")];
    expect(keys(buildNovelVariantRows(variants, base))).toEqual(["mdr1:189:T"]);
    expect(keys(buildNovelVariantRows(variants, { ...base, categories: ["drug_resistance", "vaccine_antigen"] }))).toEqual([
      "csp:317:E",
      "mdr1:189:T",
    ]);
  });

  it("applies the active minReads / minSharePct thresholds to every carrier", () => {
    const variants = [nv("S1", "mdr1:K189T", { reads: 4, share: 0.5 }), nv("S2", "mdr1:K189T", { reads: 40, share: 0.01 }), nv("S3", "mdr1:K189T")];
    const rows = buildNovelVariantRows(variants, { ...base, minReads: 5, minSharePct: 2, showLowSupport: true });
    expect(rows[0]!.carriers.map((c) => c.sample)).toEqual(["S3"]);
  });

  it("hides low-support singletons (<2 samples and max share <10%) unless toggled on", () => {
    const variants = [
      nv("S1", "mdr1:K189T", { share: 0.05 }), // singleton, low share → hidden by default
      nv("S1", "dhps:A100T", { share: 0.1 }), // singleton, share ≥10% → kept
      nv("S1", "crt:A100T", { share: 0.03 }),
      nv("S2", "crt:A100T", { share: 0.03 }), // two samples → kept
    ];
    expect(keys(buildNovelVariantRows(variants, base))).toEqual(["crt:100:T", "dhps:100:T"]);
    const all = buildNovelVariantRows(variants, { ...base, showLowSupport: true });
    expect(keys(all)).toEqual(["crt:100:T", "dhps:100:T", "mdr1:189:T"]);
    expect(all.find((r) => r.key === "mdr1:189:T")!.lowSupport).toBe(true);
  });

  it("drops synonymous effects and keeps nonsyn / stop / frameshift / codon_indel", () => {
    const variants = ["nonsyn", "stop", "frameshift", "codon_indel", "syn"].map((eff, i) =>
      nv("S1", `crt:A${100 + i}T`, { sensitive_effect: eff, effect: eff })
    );
    expect(buildNovelVariantRows(variants, base).map((r) => r.effect)).toEqual(["nonsyn", "stop", "frameshift", "codon_indel"]);
  });

  it("flags variants also seen in a positive control, without counting the control as a cohort sample", () => {
    const rows = buildNovelVariantRows([nv("S1", "mdr1:K189T"), nv("S2", "mdr1:K189T"), nv("POS", "mdr1:K189T", { share: 0.9 })], base);
    expect(rows[0]).toMatchObject({ inControls: true, samples: 2, maxShare: 0.5 });
    expect(rows[0]!.carriers.map((c) => c.sample)).not.toContain("POS");
  });

  it("honours the Rust in_positive_control flag too", () => {
    const rows = buildNovelVariantRows([nv("S1", "mdr1:K189T", { in_positive_control: true, share: 0.5 })], base);
    expect(rows[0]!.inControls).toBe(true);
  });

  it("drops variants carried only by samples outside the clinical cohort", () => {
    const qc = [
      { sample: "S1", role: "sample", status: "pass" },
      { sample: "POS", role: "pos", status: "pos-ok" },
      { sample: "NTC", role: "neg", status: "neg-ok" },
    ] as const;
    const c = resolveCohort({ samples: qc, scope: "all_clinical" });
    const rows = buildNovelVariantRows([nv("POS", "mdr1:K189T", { share: 0.9 }), nv("NTC", "crt:A100T", { share: 0.9 })], { ...base, cohort: c.samples });
    expect(rows).toEqual([]);
  });

  it("filters by gene chip and free-text query over gene, change and carrier sample", () => {
    const variants = [nv("S1", "mdr1:K189T", { share: 0.5 }), nv("S2", "crt:A100T", { share: 0.5 })];
    expect(keys(buildNovelVariantRows(variants, { ...base, gene: "crt" }))).toEqual(["crt:100:T"]);
    expect(keys(buildNovelVariantRows(variants, { ...base, query: "k189" }))).toEqual(["mdr1:189:T"]);
    expect(keys(buildNovelVariantRows(variants, { ...base, query: "s2" }))).toEqual(["crt:100:T"]);
  });
});

const STRAIN_3D7 = RESISTANCE_CATALOG.controls.find((c) => c.strain === "3D7")!;

/** Rust-shaped validation rows for `sample` as a perfect 3D7, with per-target overrides. */
function validations3d7(sample: string, overrides: Record<string, Partial<ControlValidationRow>> = {}): ControlValidationRow[] {
  const markers = Object.entries(STRAIN_3D7.expected_markers).map(([k, exp]) => ({ k, exp, kind: "marker" }));
  const windows = Object.entries(STRAIN_3D7.expected_windows).map(([k, exp]) => ({ k, exp, kind: "window" }));
  return [...markers, ...windows].map(({ k, exp, kind }) => ({
    sample,
    strain: "3D7",
    kind,
    target_key: k,
    expected: exp,
    observed: exp,
    status: "WT",
    verdict: "match",
    total_reads: 120,
    ...overrides[k],
  }));
}

const leak = (sample: string, marker: string, reads: number): NegativeControlLeak => {
  const [gene, pos] = marker.split(":") as [string, string];
  return { sample, gene, aa_position: Number(pos), genotype: "K", status: "WT", total_reads: reads };
};

const qcControls = [
  { sample: "S1", role: "sample" as const },
  { sample: "POS_3D7", role: "pos" as const, strain: "3D7" },
  { sample: "NTC", role: "neg" as const },
];

describe("buildControlsView: positive controls", () => {
  const view = (validations: ControlValidationRow[], qc: ControlsInput["qcSamples"] = qcControls, extra: Partial<Parameters<typeof buildControlsView>[0]> = {}) =>
    buildControlsView({ qcSamples: qc, sampleMeta: {}, validations, leaks: [], calls: [], ...extra });

  it("lists only controls, never clinical samples", () => {
    const v = view(validations3d7("POS_3D7"));
    expect(v.positives.map((p) => p.sample)).toEqual(["POS_3D7"]);
    expect(v.negatives.map((n) => n.sample)).toEqual(["NTC"]);
  });

  it("match: every expected marker observed pure", () => {
    const p = view(validations3d7("POS_3D7")).positives[0]!;
    expect(p).toMatchObject({ strain: "3D7", strainKnown: true, verdict: "match", verdictText: "✓ matches 3D7" });
    expect(p.checks).toHaveLength(Object.keys(STRAIN_3D7.expected_markers).length + 1);
  });

  it("mismatch: names the markers that differ", () => {
    const p = view(
      validations3d7("POS_3D7", {
        "crt:76": { observed: "T", status: "MUT", verdict: "mismatch" },
        "dhfr:108": { observed: "N", status: "MUT", verdict: "mismatch" },
      })
    ).positives[0]!;
    expect(p.verdict).toBe("mismatch");
    expect(p.verdictText).toBe("✗ 2 mismatches (crt 76, dhfr 108)");
    expect(p.mismatches.map((m) => m.targetKey)).toEqual(["crt:76", "dhfr:108"]);
  });

  it("unexpected_mixed: the expected allele plus an unexpected minor allele", () => {
    const p = view(validations3d7("POS_3D7", { "crt:76": { observed: "K/T", status: "MIXED", verdict: "mixed_unexpected" } })).positives[0]!;
    expect(p.verdict).toBe("unexpected_mixed");
    expect(p.verdictText).toBe("✗ unexpected mixed at crt 76");
    expect(p.checks.find((c) => c.targetKey === "crt:76")!.verdict).toBe("unexpected_mixed");
  });

  it("mismatch outranks unexpected mixed", () => {
    const p = view(
      validations3d7("POS_3D7", {
        "crt:76": { observed: "K/T", verdict: "mixed_unexpected" },
        "dhfr:108": { observed: "N", verdict: "mismatch" },
      })
    ).positives[0]!;
    expect(p.verdict).toBe("mismatch");
  });

  it("no_call: nothing genotyped, or the strain's markers are absent from the bundle", () => {
    const allNoCall = Object.fromEntries(Object.keys(STRAIN_3D7.expected_markers).concat("crt_72_76").map((k) => [k, { observed: ".", status: "NO_CALL", verdict: "no_call" }]));
    expect(view(validations3d7("POS_3D7", allNoCall)).positives[0]!.verdict).toBe("no_call");

    const missing = view([]).positives[0]!;
    expect(missing.verdict).toBe("no_call");
    expect(missing.verdictText).toBe("No-call at every expected marker");
    expect(missing.checks.every((c) => c.verdict === "no_call" && c.expected !== null)).toBe(true);
  });

  it("partial no-calls still match, and say how many markers were not called", () => {
    const p = view(validations3d7("POS_3D7", { "k13:580": { observed: ".", status: "NO_CALL", verdict: "no_call" } })).positives[0]!;
    expect(p.verdict).toBe("match");
    expect(p.verdictText).toBe("✓ matches 3D7 · 1 no-call");
  });

  it("validates against every curated strain via aliases (W2mef → W2)", () => {
    for (const def of RESISTANCE_CATALOG.controls) {
      const rows = Object.entries(def.expected_markers).map(([k, exp]) => ({
        sample: "P",
        strain: def.strain,
        kind: "marker",
        target_key: k,
        expected: exp,
        observed: exp,
        status: "WT",
        verdict: "match",
        total_reads: 50,
      }));
      const p = view(rows, [{ sample: "P", role: "pos", strain: def.strain }]).positives[0]!;
      expect(p.strain).toBe(def.strain);
      expect(p.checks.filter((c) => c.kind === "marker").every((c) => c.expected === def.expected_markers[c.targetKey])).toBe(true);
    }
    expect(view([], [{ sample: "P", role: "pos", strain: "W2mef" }]).positives[0]).toMatchObject({ strain: "W2", strainKnown: true });
  });

  it("unknown strain: clear state with observed calls only (no expected values)", () => {
    const p = view([], [{ sample: "POS_X", role: "pos" }], {
      calls: [call("POS_X", "crt:76", "MUT", { T: 1 }, { sensitive_aa: "K" })],
    }).positives[0]!;
    expect(p).toMatchObject({ strain: null, strainKnown: false, verdict: "unknown_strain", verdictText: "Strain unknown — set in sample sheet" });
    const crt76 = p.checks.find((c) => c.targetKey === "crt:76")!;
    expect(crt76).toMatchObject({ expected: null, observed: "T", verdict: "observed" });

    const odd = view([], [{ sample: "POS_Y", role: "pos", strain: "Mystery" }]).positives[0]!;
    expect(odd).toMatchObject({ strain: "Mystery", strainKnown: false, verdict: "unknown_strain" });
  });

  it("falls back to the sample sheet strain when the QC row has none", () => {
    const v = buildControlsView({
      qcSamples: [{ sample: "POS_3D7", role: "pos" }],
      sampleMeta: { POS_3D7: { sample: "POS_3D7", strain: "3D7" } },
      validations: validations3d7("POS_3D7"),
      leaks: [],
      calls: [],
    });
    expect(v.positives[0]!.verdict).toBe("match");
  });
});

describe("buildControlsView: negative controls", () => {
  it("clean when no resistance codon has reads", () => {
    const v = buildControlsView({ qcSamples: qcControls, sampleMeta: {}, validations: [], leaks: [], calls: [] });
    expect(v.negatives[0]).toMatchObject({ sample: "NTC", verdict: "clean", codons: 0, maxReads: 0, verdictText: "✓ no resistance reads" });
  });

  it("leak: counts distinct codons and the max reads", () => {
    const v = buildControlsView({
      qcSamples: qcControls,
      sampleMeta: {},
      validations: [],
      leaks: [leak("NTC", "crt:76", 12), leak("NTC", "dhfr:108", 37), leak("NTC", "dhfr:51", 3), leak("NTC", "k13:580", 5)],
      calls: [],
    });
    expect(v.negatives[0]).toMatchObject({ verdict: "leak", codons: 4, maxReads: 37, verdictText: "✗ Leak: reads at 4 codons, max 37 reads" });
  });

  it("summarises controls for the Trust bar", () => {
    const v = buildControlsView({
      qcSamples: [...qcControls, { sample: "POS_B", role: "pos", strain: "3D7" }, { sample: "NTC2", role: "neg" }],
      sampleMeta: {},
      validations: [...validations3d7("POS_3D7"), ...validations3d7("POS_B", { "crt:76": { observed: "T", verdict: "mismatch" } })],
      leaks: [leak("NTC2", "crt:76", 9)],
      calls: [],
    });
    expect(v.summary).toEqual({ posOk: 1, posChecked: 2, posObserved: 0, posFailed: 1, posTotal: 2, negOk: 1, negTotal: 2 });
  });

  it("never counts unknown-strain or all-no-call positive controls as OK in summary", () => {
    const unknown = buildControlsView({
      qcSamples: [{ sample: "POS_UNKNOWN", role: "pos" }],
      sampleMeta: {},
      validations: [],
      leaks: [],
      calls: [],
    });
    expect(unknown.summary).toEqual({ posOk: 0, posChecked: 0, posObserved: 1, posFailed: 0, posTotal: 1, negOk: 0, negTotal: 0 });
    expect(unknown.positives[0]!.verdict).toBe("unknown_strain");

    const allNoCall = buildControlsView({
      qcSamples: [{ sample: "POS_3D7", role: "pos", strain: "3D7" }],
      sampleMeta: {},
      validations: [],
      leaks: [],
      calls: [],
    });
    expect(allNoCall.summary).toEqual({ posOk: 0, posChecked: 1, posObserved: 0, posFailed: 0, posTotal: 1, negOk: 0, negTotal: 0 });
    expect(allNoCall.positives[0]!.verdict).toBe("no_call");
  });
});

describe("resistanceLabFindings (Overview & QC)", () => {
  const k13Call = (s: string, aa: string) => call(s, "k13:580", "MUT", { [aa]: 1 }, { sensitive_aa: "C", category: "drug_resistance", group: "artemisinin" });

  it("surfaces WHO-validated k13 in the cohort with a Resistance deep link", () => {
    const f = resistanceLabFindings({ calls: [k13Call("S1", "Y")], cohort: new Set(["S1"]), controlValidations: [], negativeLeaks: [], categories: ["drug_resistance"], convention: "carrier" });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ id: "k13-validated", tone: "bio", link: { tab: "resistance", resView: "overview", resGene: "k13" } });
    expect(f[0]!.message).toContain("C580Y");
  });

  it("ignores k13 carried only by controls", () => {
    const f = resistanceLabFindings({ calls: [k13Call("POS", "Y")], cohort: new Set(["S1"]), controlValidations: [], negativeLeaks: [], categories: ["drug_resistance"], convention: "carrier" });
    expect(f).toEqual([]);
  });

  it("surfaces control mismatch and negative leak with a Controls deep link", () => {
    const f = resistanceLabFindings({
      calls: [],
      cohort: new Set(["S1"]),
      controlValidations: validations3d7("POS_3D7", { "crt:76": { observed: "T", verdict: "mismatch" } }),
      negativeLeaks: [leak("NTC", "crt:76", 9)],
      categories: ["drug_resistance"],
      convention: "carrier",
    });
    expect(f.map((x) => x.id)).toEqual(["pos-control-mismatch", "neg-control-leak"]);
    for (const x of f) expect(x.link).toEqual({ tab: "resistance", resView: "controls", resSelection: null });
  });

  it("reports control problems even when the cohort is empty, and nothing else", () => {
    const f = resistanceLabFindings({
      calls: [],
      cohort: new Set(),
      controlValidations: [],
      negativeLeaks: [leak("NTC", "crt:76", 9)],
      categories: ["drug_resistance"],
      convention: "carrier",
    });
    expect(f.map((x) => x.id)).toEqual(["neg-control-leak"]);
  });
});

describe("controlCheckCells", () => {
  const chk = (targetKey: string, expected: string | null, observed: string, verdict: ControlCheck["verdict"]): ControlCheck => ({
    targetKey,
    kind: targetKey.includes(":") ? "marker" : "window",
    expected,
    observed,
    status: "",
    verdict,
    totalReads: 10,
  });

  it("maps observed and expected alleles to biological glyph states against the sensitive allele", () => {
    expect(controlCheckCells(chk("crt:76", "K", "K", "match"))).toEqual({
      observed: { state: "wt", glyph: "K" },
      expected: { state: "wt", glyph: "K" },
      mismatch: false,
    });
    expect(controlCheckCells(chk("crt:76", "K", "T", "mismatch"))).toEqual({
      observed: { state: "mut", glyph: "T" },
      expected: { state: "wt", glyph: "K" },
      mismatch: true,
    });
    expect(controlCheckCells(chk("crt:76", "T", "K/T", "unexpected_mixed"))).toMatchObject({ observed: { state: "mixed", glyph: "K/T" }, mismatch: true });
    expect(controlCheckCells(chk("crt:76", "T", ".", "no_call"))).toMatchObject({ observed: { state: "nocall", glyph: "" }, expected: { state: "mut", glyph: "T" } });
    expect(controlCheckCells(chk("crt_72_76", "CVIET", "CVIET", "match"))).toMatchObject({ observed: { state: "mut", glyph: "CVIET" }, expected: { state: "mut" } });
    expect(controlCheckCells(chk("crt:76", null, "T", "observed"))).toEqual({ observed: { state: "mut", glyph: "T" }, expected: null, mismatch: false });
  });
});

describe("buildNovelVariantRows: codon deletions and display-label search", () => {
  const base: NovelRowOptions = {
    cohort: new Set(["S1", "S2"]),
    positiveControls: new Set(),
    categories: ["drug_resistance"],
    minReads: 5,
    minSharePct: 1,
    showLowSupport: true,
  };
  const del = (sample: string, pos: number, ref: string, extra: Partial<NovelVariantCall> = {}) =>
    nv(sample, `mdr2:${ref}${pos}A`, { aa: "-", codon: "---", effect: "codon_indel", sensitive_effect: "codon_indel", ...extra });

  it("groups contiguous deleted codons of one sample / target into one HGVS row", () => {
    const rows = buildNovelVariantRows(
      [del("S1", 1520, "K", { reads: 40 }), del("S1", 1521, "Y", { reads: 60 }), del("S1", 1522, "D", { reads: 50 }), del("S2", 1526, "K")],
      base
    );
    expect(rows.map((r) => [r.key, r.change, r.positions, r.endPosition, r.isDeletion])).toEqual([
      ["mdr2:1520:-1522", "p.K1520_D1522del", [1520, 1521, 1522], 1522, true],
      ["mdr2:1526:-", "p.K1526del", [1526], undefined, true],
    ]);
    // Reads are not triple-counted across the run.
    expect(rows[0]!.totalReads).toBe(60);
  });

  it("keeps runs from different targets or with a gap apart", () => {
    const rows = buildNovelVariantRows(
      [del("S1", 1520, "K"), del("S1", 1522, "D"), del("S2", 1520, "K", { target: "T1" }), del("S2", 1521, "Y", { target: "T2" })],
      base
    );
    expect(rows.map((r) => r.change).sort()).toEqual(["p.D1522del", "p.K1520del", "p.Y1521del"]);
    expect(rows.find((r) => r.change === "p.K1520del")!.samples).toBe(2);
  });

  it("matches compact display labels, codon notation and the change without `p.`", () => {
    const variants = [nv("SiteA_2025_S1", "k13:C580Y"), nv("SiteA_2025_S2", "crt:K76T")];
    const displayMap = { byFull: new Map([["SiteA_2025_S1", "S1"], ["SiteA_2025_S2", "S2"]]), strippedSummary: "SiteA_2025_" };
    const opts = { ...base, cohort: new Set(["SiteA_2025_S1", "SiteA_2025_S2"]), displayMap };
    expect(buildNovelVariantRows(variants, { ...opts, query: "s1" }).map((r) => r.gene)).toEqual(["k13"]);
    expect(buildNovelVariantRows(variants, { ...opts, query: "k13:580" }).map((r) => r.gene)).toEqual(["k13"]);
    expect(buildNovelVariantRows(variants, { ...opts, query: "K76T" }).map((r) => r.gene)).toEqual(["crt"]);
  });
});

describe("buildControlsView: polyclonal mixture controls", () => {
  it("labels DS2-DC1 dilution-series and mixture controls instead of `Strain unknown`", () => {
    const view = buildControlsView({
      qcSamples: [
        { sample: "DS2-DC1-10k", role: "pos" },
        { sample: "POS_A", role: "pos", strain: "lab mixture 3D7+Dd2" },
        { sample: "POS_B", role: "pos" },
      ],
      sampleMeta: {},
      validations: [],
      leaks: [],
      calls: [],
    });
    const [ds, mix, unknown] = view.positives;
    expect(ds).toMatchObject({
      isMixture: true,
      verdict: "unknown_strain",
      verdictText: "Polyclonal mixture control (DS2-DC1) — expected multi-allele ratios not in clonal strain catalog",
    });
    expect(mix).toMatchObject({ isMixture: true, strainNote: "Polyclonal mixture control — expected multi-allele ratios not in clonal strain catalog" });
    expect(unknown!.isMixture).toBeUndefined();
    expect(unknown!.verdictText).toBe("Strain unknown — set in sample sheet");
  });
});
