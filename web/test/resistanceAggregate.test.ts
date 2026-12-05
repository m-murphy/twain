import { describe, expect, it } from "vitest";
import { UNASSIGNED_STRATUM, summarizeMarkerTargets, buildPrevalenceTable, buildDrugClassCards, computeProfilePrevalence, classifyEmptyState, detectSuspectedControls, looksLikeControlName, needsMarkerRefresh, panelHasResistanceMarkers, computeAlerts, computeAllelePrevalence, computeGroupedPrevalence, resolveCohort, stratifyCohort, wilsonCi95 } from "../src/lib/resistance/aggregate";
import { computeMultiLocusProfiles } from "../src/lib/resistance/haplotypes";
import type { SampleQcRow } from "../src/types";
import type { CallStatus, PhasedWindowCall, ResistanceCall } from "../src/lib/resistanceBundle";
import { call, profCall } from "./resistanceFixtures";

const f4 = (ci: readonly [number, number] | null) => ci && ci.map((v) => v.toFixed(4));

describe("wilsonCi95", () => {
  it("matches exact Wilson score reference values (z = 1.959963984540054)", () => {
    expect(wilsonCi95(0, 0)).toBeNull();
    expect(f4(wilsonCi95(0, 10))).toEqual(["0.0000", "0.2775"]);
    expect(f4(wilsonCi95(5, 10))).toEqual(["0.2366", "0.7634"]);
    expect(f4(wilsonCi95(10, 10))).toEqual(["0.7225", "1.0000"]);
    expect(f4(wilsonCi95(3, 40))).toEqual(["0.0258", "0.1986"]);
    expect(f4(wilsonCi95(1, 1))).toEqual(["0.2065", "1.0000"]);
  });
});

const qcRows = [
  { sample: "P1", role: "sample", status: "pass" },
  { sample: "P2", role: "sample", status: "pass" },
  { sample: "W1", role: "sample", status: "warn" },
  { sample: "F1", role: "sample", status: "fail" },
  { sample: "POS", role: "pos", status: "pos-ok" },
  { sample: "NTC", role: "neg", status: "neg-ok" },
] as const;

describe("resolveCohort", () => {
  it("scopes clinical samples by QC verdict and never admits controls", () => {
    const passing = resolveCohort({ samples: qcRows, scope: "passing_clinical" });
    expect([...passing.samples].sort()).toEqual(["P1", "P2"]);
    expect(passing.clinicalTotal).toBe(4);
    expect(passing.excluded).toEqual({ warn: 1, fail: 1 });

    expect([...resolveCohort({ samples: qcRows, scope: "pass_warn_clinical" }).samples].sort()).toEqual(["P1", "P2", "W1"]);
    const all = resolveCohort({ samples: qcRows, scope: "all_clinical" });
    expect([...all.samples].sort()).toEqual(["F1", "P1", "P2", "W1"]);
    expect(all.excluded).toEqual({ warn: 0, fail: 0 });
  });

  it("intersects the QC cohort with an active brush", () => {
    const c = resolveCohort({ samples: qcRows, scope: "passing_clinical", brushed: new Set(["P2", "W1", "POS"]) });
    expect([...c.scoped].sort()).toEqual(["P1", "P2"]);
    expect([...c.samples]).toEqual(["P2"]);
    expect(c.brushSize).toBe(3);

    const none = resolveCohort({ samples: qcRows, scope: "passing_clinical", brushed: new Set() });
    expect(none.brushSize).toBe(0);
    expect([...none.samples].sort()).toEqual(["P1", "P2"]);
  });
});

// crt K76T fixture covering every call state.
const crtCalls = [
  call("S1", "crt:76", "WT", { K: 1 }),
  call("S2", "crt:76", "SYN", { K: 1 }),
  call("S3", "crt:76", "MUT", { T: 1 }),
  call("S4", "crt:76", "MIXED", { K: 0.6, T: 0.4 }),
  call("S5", "crt:76", "POLY_MUT", { T: 0.7, N: 0.3 }),
  call("S6", "crt:76", "MUT", { N: 1 }),
  call("S7", "crt:76", "ARTEFACT"),
  call("S8", "crt:76", "NO_CALL"),
  call("OUT", "crt:76", "MUT", { T: 1 }),
  call("S1", "csp:300", "MUT", { Q: 1 }, { sensitive_aa: "N", category: "vaccine_antigen", group: "vaccine_csp" }),
];
const cohort8 = new Set(["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"]);

describe("computeAllelePrevalence", () => {
  const rows = computeAllelePrevalence(crtCalls, { cohort: cohort8, convention: "carrier", categories: ["drug_resistance"] });
  const row = (key: string) => rows.find((r) => r.key === key)!;

  it("splits every genotyped sample into Pure + Mixed + Other + WT = Genotyped", () => {
    expect(rows.map((r) => r.key).sort()).toEqual(["crt:76:K", "crt:76:N", "crt:76:T"]);
    for (const r of rows) {
      expect(r.nGenotyped).toBe(6);
      expect(r.nArtefact).toBe(1);
      expect(r.nNoCall).toBe(1);
      expect(r.nEligible).toBe(8);
      expect(r.pure + r.mixed + r.other + r.wt).toBe(r.nGenotyped);
    }
    expect(row("crt:76:T")).toMatchObject({ pure: 2, mixed: 1, other: 1, wt: 2, alleleRole: "listed", tier: "associated" });
    expect(row("crt:76:N")).toMatchObject({ pure: 2, mixed: 0, other: 2, wt: 2, alleleRole: "unlisted", tier: null });
    expect(row("crt:76:K")).toMatchObject({ pure: 2, mixed: 1, other: 3, wt: 0, alleleRole: "sensitive" });
    expect([...row("crt:76:T").carriers].sort()).toEqual(["S3", "S4", "S5"]);
  });

  it("applies the carrier, pure-only and exclude-mixed conventions", () => {
    expect(row("crt:76:T")).toMatchObject({ k: 3, n: 6, prevalence: 0.5, ci: wilsonCi95(3, 6) });
    const pure = computeAllelePrevalence(crtCalls, { cohort: cohort8, convention: "pure_only", categories: ["drug_resistance"] });
    expect(pure.find((r) => r.key === "crt:76:T")).toMatchObject({ k: 2, n: 6 });
    const excl = computeAllelePrevalence(crtCalls, { cohort: cohort8, convention: "exclude_mixed", categories: ["drug_resistance"] });
    // Single-allele genotyped samples: S1, S2, S3, S6; of those only S3 carries T.
    expect(excl.find((r) => r.key === "crt:76:T")).toMatchObject({ k: 1, n: 4, prevalence: 0.25 });
  });

  it("reports naive mean WSAF and panel-proxy monoclonal frequency", () => {
    const t = row("crt:76:T");
    expect(t.meanWsaf).toBeCloseTo(0.35, 10); // (0 + 0 + 1 + 0.4 + 0.7 + 0) / 6
    expect(t.nMono).toBe(4); // S4 MIXED and S5 POLY_MUT are polyclonal
    expect(t.monoclonalFreq).toBe(0.25);
    expect(t.monoclonalRule).toBe("panel_proxy");
  });

  it("filters marker categories and reports n = 0 as no prevalence", () => {
    const withCsp = computeAllelePrevalence(crtCalls, { cohort: cohort8, convention: "carrier", categories: ["vaccine_antigen"] });
    expect(withCsp.map((r) => r.key)).toEqual(["csp:300:Q"]);
    const empty = computeAllelePrevalence(crtCalls, { cohort: new Set(["S7", "S8"]), convention: "carrier", categories: ["drug_resistance"] });
    const t = empty.find((r) => r.key === "crt:76:T")!;
    expect(t).toMatchObject({ nGenotyped: 0, prevalence: null, ci: null, meanWsaf: null });
  });
});

describe("Group by stratification", () => {
  const sampleMeta = {
    S1: { sample: "S1", attributes: { site: "North" } },
    S2: { sample: "S2", attributes: { site: "South" } },
    S3: { sample: "S3", attributes: { site: "North" } },
    S4: { sample: "S4", attributes: { site: "" } },
    S5: { sample: "S5", plate: "P1" },
    S6: { sample: "S6", attributes: { site: "South" } },
  };
  const cohort = new Set(["S1", "S2", "S3", "S4", "S5", "S6"]);

  it("buckets cohort samples by field value and puts missing values in Unassigned (last)", () => {
    expect(stratifyCohort(cohort, sampleMeta, "attributes.site")).toEqual([
      { value: "North", samples: ["S1", "S3"] },
      { value: "South", samples: ["S2", "S6"] },
      { value: UNASSIGNED_STRATUM, samples: ["S4", "S5"] },
    ]);
  });

  it("computes per-stratum prevalence whose genotyped counts sum to the overall row", () => {
    const g = computeGroupedPrevalence(crtCalls, {
      cohort,
      convention: "carrier",
      categories: ["drug_resistance"],
      groupBy: "attributes.site",
      sampleMeta,
    });
    expect(g.groups.map((x) => [x.value, x.n])).toEqual([
      ["North", 2],
      ["South", 2],
      ["Unassigned", 2],
    ]);
    const t = (rows: ReadonlyMap<string, { k: number; nGenotyped: number }>) => rows.get("crt:76:T")!;
    expect(g.groups.map((x) => [t(x.byKey).k, t(x.byKey).nGenotyped])).toEqual([
      [1, 2], // S1 WT, S3 MUT
      [0, 2], // S2 SYN, S6 MUT N
      [2, 2], // S4 MIXED, S5 POLY_MUT
    ]);
    expect(g.overall.find((r) => r.key === "crt:76:T")).toMatchObject({ k: 3, nGenotyped: 6 });
  });

  it("returns no groups without a Group by field", () => {
    const g = computeGroupedPrevalence(crtCalls, { cohort, convention: "carrier", categories: ["drug_resistance"], groupBy: null, sampleMeta });
    expect(g.groups).toEqual([]);
    expect(g.overall.length).toBe(3);
  });
});

describe("computeAlerts", () => {
  const k13 = (sample: string, status: CallStatus, freqs: Record<string, number>, extra: Partial<ResistanceCall> = {}) =>
    call(sample, "k13:580", status, freqs, { sensitive_aa: "C", group: "artemisinin", ...extra });
  const k13Cand = (sample: string, freqs: Record<string, number>) =>
    call(sample, "k13:469", "MUT", freqs, { sensitive_aa: "C", group: "artemisinin" });
  const cohort = new Set(["S1", "S2", "S3", "S4"]);

  it("returns nothing on a clean, fully genotyped cohort", () => {
    const calls = ["S1", "S2", "S3", "S4"].map((s) => k13(s, "WT", { C: 1 }));
    const prevalence = computeAllelePrevalence(calls, { cohort, convention: "carrier", categories: ["drug_resistance"] });
    expect(computeAlerts({ calls, prevalence, cohort, controlValidations: [], negativeLeaks: [] })).toEqual([]);
  });

  it("orders QC errors, then k13 findings, then QC warnings", () => {
    const calls = [
      k13("S1", "MUT", { Y: 1 }),
      k13("S2", "WT", { C: 1 }, { concordance: "discordant" }),
      k13("S3", "NO_CALL", {}),
      k13("S4", "NO_CALL", {}),
      k13Cand("S1", { F: 1 }),
      k13Cand("S2", { F: 1 }),
      k13Cand("S3", { F: 1 }),
    ];
    // S5 has no row at all: it counts as not genotyped (k13 580 genotyped in 2 / 5 < 50%).
    const cohort5 = new Set([...cohort, "S5"]);
    const prevalence = computeAllelePrevalence(calls, { cohort: cohort5, convention: "carrier", categories: ["drug_resistance"] });
    const alerts = computeAlerts({
      calls,
      prevalence,
      cohort: cohort5,
      controlValidations: [
        { sample: "POS1", strain: "3D7", kind: "marker", target_key: "crt:76", expected: "K", observed: "crt K76T", status: "MUT", verdict: "mismatch", total_reads: 80 },
        { sample: "POS1", strain: "3D7", kind: "marker", target_key: "k13:580", expected: "C", observed: "C", status: "WT", verdict: "match", total_reads: 80 },
      ],
      negativeLeaks: [{ sample: "NTC", gene: "crt", aa_position: 76, genotype: "K76", status: "WT", total_reads: 37 }],
    });
    expect(alerts.map((a) => [a.id, a.tone])).toEqual([
      ["pos-control-mismatch", "qc-err"],
      ["neg-control-leak", "qc-err"],
      ["k13-validated", "bio"],
      ["k13-candidate", "bio-outline"],
      ["discordant", "qc-warn"],
      ["low-call-rate", "qc-warn"],
    ]);
    expect(alerts[2]!.message).toContain("C580Y");
    expect(alerts[5]!.action).toEqual({ kind: "view-marker", key: "k13:580" });
  });

  it("flags an empty cohort with a widen action", () => {
    const alerts = computeAlerts({ calls: [], prevalence: [], cohort: new Set(), controlValidations: [], negativeLeaks: [] });
    expect(alerts.map((a) => [a.id, a.action.kind])).toEqual([["empty-cohort", "widen-cohort"]]);
  });
});

describe("classifyEmptyState", () => {
  const ready = {
    hasAaCalls: true,
    panelHasMarkers: true,
    status: "ready" as const,
    nCalls: 40,
    clinicalTotal: 10,
    nScoped: 8,
    brushSize: 0,
    nCohort: 8,
    nVisible: 12,
  };

  it("walks the 7-state cascade in order", () => {
    expect(classifyEmptyState(ready)).toBeNull();
    expect(classifyEmptyState({ ...ready, hasAaCalls: false, panelHasMarkers: false })).toEqual({ state: 1, kind: "no_markers" });
    expect(classifyEmptyState({ ...ready, hasAaCalls: false })).toEqual({ state: 2, kind: "no_aa_outputs" });
    expect(classifyEmptyState({ ...ready, status: "error", error: "boom" })).toEqual({ state: 7, kind: "error", message: "boom" });
    // Header-only aa_calls.tsv on a resistance-capable panel (e.g. only D1.1 amplified).
    expect(classifyEmptyState({ ...ready, nCalls: 0 })).toEqual({ state: 3, kind: "no_marker_rows" });
    expect(classifyEmptyState({ ...ready, nScoped: 0, nCohort: 0 })).toEqual({ state: 4, kind: "empty_cohort", clinicalTotal: 10 });
    expect(classifyEmptyState({ ...ready, brushSize: 12, nCohort: 0 })).toEqual({ state: 5, kind: "empty_brush", brushSize: 12 });
    expect(classifyEmptyState({ ...ready, nVisible: 0 })).toEqual({ state: 6, kind: "no_matches" });
  });

  it("treats header-only output on a marker-less panel as state 1", () => {
    expect(classifyEmptyState({ ...ready, panelHasMarkers: false, nCalls: 0 })).toEqual({ state: 1, kind: "no_markers" });
  });

  it("shows nothing while the bundle is still loading", () => {
    expect(classifyEmptyState({ ...ready, status: "loading", nCalls: 0 })).toBeNull();
  });
});

describe("panel and schema helpers", () => {
  it("knows which pools carry resistance markers", () => {
    expect(panelHasResistanceMarkers({ pools: ["D1.1"], isCustom: false })).toBe(false);
    expect(panelHasResistanceMarkers({ pools: ["D1.1", "R1.2"], isCustom: false })).toBe(true);
    expect(panelHasResistanceMarkers({ pools: ["custom"], isCustom: true })).toBe(true);
  });

  it("asks pre-v2 curated table runs (markers_schema_version < 2 or missing) to refresh", () => {
    expect(needsMarkerRefresh(null)).toBe(true);
    expect(needsMarkerRefresh(1)).toBe(true);
    expect(needsMarkerRefresh(2)).toBe(false);
  });
});

describe("computeProfilePrevalence", () => {
  const profiles = [
    profCall("S1", "sp_quintuple", "CONFIRMED"),
    profCall("S2", "sp_quintuple", "POSSIBLE"),
    profCall("S3", "sp_quintuple", "ABSENT"),
    profCall("S4", "sp_quintuple", "ABSENT", { is_complete: false }),
    profCall("S5", "sp_quintuple", "INCOMPLETE", { is_complete: false }),
    profCall("OUT", "sp_quintuple", "CONFIRMED"),
  ];
  const cohort = new Set(["S1", "S2", "S3", "S4", "S5"]);

  it("reports [Confirmed %, (Confirmed + Possible) %] over complete samples by default", () => {
    const [p] = computeProfilePrevalence(profiles, cohort, "complete_only");
    expect(p).toMatchObject({ confirmed: 1, possible: 1, absent: 2, incomplete: 1, n: 3, lower: 1 / 3, upper: 2 / 3 });
    expect(p!.lowerCi).toEqual(wilsonCi95(1, 3));
    expect(p!.upperCi).toEqual(wilsonCi95(2, 3));
  });

  it("counts partially genotyped ABSENT samples under all_resolved", () => {
    const [p] = computeProfilePrevalence(profiles, cohort, "all_resolved");
    expect(p).toMatchObject({ n: 4, lower: 0.25, upper: 0.5 });
  });
  describe("OR rollups match computeMultiLocusProfiles and Rust compute_haplotype_prevalence", () => {
    const any = { kind: "any" as const, drug_group: "artemisinin" };
    const orCalls = [
      profCall("A1", "k13_who_validated_any", "CONFIRMED", { ...any, is_complete: true, phasing_basis: "or_carrier" }),
      profCall("A2", "k13_who_validated_any", "CONFIRMED", { ...any, is_complete: false, phasing_basis: "or_carrier", missing_units: ["k13:675"] }),
      profCall("A3", "k13_who_validated_any", "ABSENT", { ...any, is_complete: true, phasing_basis: "or_non_carrier" }),
      profCall("A4", "k13_who_validated_any", "ABSENT", { ...any, is_complete: false, phasing_basis: "absent", missing_units: ["k13:675"] }),
      profCall("A5", "k13_who_validated_any", "INCOMPLETE", { ...any }),
    ];
    const orCohort = new Set(["A1", "A2", "A3", "A4", "A5"]);

    it("excludes partial CONFIRMED carriers from confirmed, n and carriers under complete_only", () => {
      const [p] = computeProfilePrevalence(orCalls, orCohort, "complete_only");
      expect(p).toMatchObject({ confirmed: 1, confirmedPartial: 1, n: 2, lower: 0.5, carriers: ["A1"] });
    });

    it("counts partial CONFIRMED (not partial ABSENT) under all_resolved", () => {
      const [p] = computeProfilePrevalence(orCalls, orCohort, "all_resolved");
      expect(p).toMatchObject({ confirmed: 2, confirmedPartial: 0, n: 3, carriers: ["A1", "A2"] });
    });

    it("agrees with the Haplotypes view for both denominators", () => {
      for (const d of ["complete_only", "all_resolved"] as const) {
        const [p] = computeProfilePrevalence(orCalls, orCohort, d);
        const row = computeMultiLocusProfiles(orCalls, { cohort: orCohort, denominator: d }).find((r) => r.profileId === "k13_who_validated_any")!;
        expect([p!.confirmed, p!.n, p!.lower]).toEqual([row.confirmed, row.n, row.lower]);
        const [andP] = computeProfilePrevalence(profiles, cohort, d);
        const andRow = computeMultiLocusProfiles(profiles, { cohort, denominator: d }).find((r) => r.profileId === "sp_quintuple")!;
        expect([andP!.confirmed, andP!.n, andP!.lower, andP!.upper]).toEqual([andRow.confirmed, andRow.n, andRow.lower, andRow.upper]);
      }
    });
  });
});

describe("suspected lab controls in the clinical cohort", () => {
  const qc = (sample: string, role: SampleQcRow["role"] = "sample") => ({ sample, role, status: "pass" }) as SampleQcRow;

  it("recognizes dilution-series, mixture and control-like names", () => {
    for (const name of ["DS2-DC1-10", "DS2-DC1-100", "DS2-DC1-1K", "DS2-DC1-10k", "DC3", "Plate1_NTC", "pos_ctrl", "S1-neg", "3D7 mixture", "Dd2-dilution-4", "STD-1"]) {
      expect(looksLikeControlName(name), name).toBe(true);
    }
    for (const name of ["AG-07-016", "S10", "positive_site", "MIXEDSITE", "DCX", "DS2_1", "control1"]) {
      expect(looksLikeControlName(name), name).toBe(false);
    }
  });

  it("returns only cohort clinical samples, in natural order", () => {
    const samples = [qc("DS2-DC1-100"), qc("DS2-DC1-10"), qc("S1"), qc("NTC", "neg"), qc("DS2-DC1-1K"), qc("DS2-DC1-10k"), qc("mix_out")];
    const cohort = new Set(["DS2-DC1-100", "DS2-DC1-10", "S1", "NTC", "DS2-DC1-1K", "DS2-DC1-10k"]);
    expect(detectSuspectedControls(samples, cohort)).toEqual(["DS2-DC1-1K", "DS2-DC1-10", "DS2-DC1-10k", "DS2-DC1-100"]);
  });

  it("raises a Mark-as-controls alert ahead of k13 findings", () => {
    const suspected = ["DS2-DC1-10", "DS2-DC1-100", "DS2-DC1-1K", "DS2-DC1-10k"];
    const cohort = new Set([...suspected, "S1"]);
    const calls = [call("S1", "k13:580", "MUT", { Y: 1 }, { sensitive_aa: "C", group: "artemisinin" })];
    const prevalence = computeAllelePrevalence(calls, { cohort, convention: "carrier", categories: ["drug_resistance"] });
    const alerts = computeAlerts({ calls, prevalence, cohort, controlValidations: [], negativeLeaks: [], suspectedControls: suspected });
    expect(alerts.map((a) => a.id).slice(0, 2)).toEqual(["suspected-controls", "k13-validated"]);
    expect(alerts[0]).toEqual({
      id: "suspected-controls",
      tone: "qc-warn",
      message: "4 cohort samples look like lab controls (DS2-DC1-10, DS2-DC1-100, …) and are included in clinical prevalence.",
      actionLabel: "Mark as controls",
      action: { kind: "assign-controls", samples: suspected },
    });
    expect(computeAlerts({ calls, prevalence, cohort, controlValidations: [], negativeLeaks: [], suspectedControls: [] }).map((a) => a.id)).not.toContain("suspected-controls");
    const one = computeAlerts({ calls: [], prevalence: [], cohort, controlValidations: [], negativeLeaks: [], suspectedControls: ["DS2-DC1-10", "OUTSIDE"] });
    expect(one[0]!.message).toBe("1 cohort sample looks like a lab control (DS2-DC1-10) and is included in clinical prevalence.");
  });
});

describe("buildDrugClassCards", () => {
  it("builds one card per drug class in catalog order with ≤3 headline lines, rollups first", () => {
    const cohort = new Set(["S1", "S2"]);
    const calls = [
      call("S1", "k13:580", "MUT", { Y: 1 }, { sensitive_aa: "C", group: "artemisinin" }),
      call("S2", "k13:580", "WT", { C: 1 }, { sensitive_aa: "C", group: "artemisinin" }),
      call("S1", "crt:76", "MUT", { T: 1 }),
      call("S2", "crt:76", "MIXED", { K: 0.5, T: 0.5 }),
    ];
    const prevalence = computeAllelePrevalence(calls, { cohort, convention: "carrier", categories: ["drug_resistance"] });
    const profiles = computeProfilePrevalence(
      [
        profCall("S1", "k13_who_validated_any", "CONFIRMED", { drug_group: "artemisinin", kind: "any", label: "k13 WHO-validated (any)" }),
        profCall("S2", "k13_who_validated_any", "ABSENT", { drug_group: "artemisinin", kind: "any", label: "k13 WHO-validated (any)" }),
      ],
      cohort,
      "complete_only"
    );
    const cards = buildDrugClassCards(prevalence, profiles);
    expect(cards.map((c) => c.group)).toEqual(["artemisinin", "cq_aq"]);
    expect(cards[0]!.lines[0]).toMatchObject({ kind: "profile", key: "k13_who_validated_any", label: "k13 WHO-validated (any)", value: 0.5 });
    expect(cards[0]!.lines[1]).toMatchObject({ kind: "allele", key: "k13:580:Y", label: "k13 C580Y", value: 0.5 });
    expect(cards[1]!.lines[0]).toMatchObject({ kind: "allele", key: "crt:76:T", value: 1 });
    for (const c of cards) expect(c.lines.length).toBeLessThanOrEqual(3);
  });

  it("uses curated headline priority order for SP, CQ/AQ, Artemisinin, Lumefantrine and Piperaquine", () => {
    const cohort = new Set(["S1", "S2"]);
    const calls = [
      // Artemisinin: two validated k13 mutations (469Y at 100%, 580Y at 50%)
      call("S1", "k13:469", "MUT", { Y: 1 }, { sensitive_aa: "C", group: "artemisinin" }),
      call("S2", "k13:469", "MUT", { Y: 1 }, { sensitive_aa: "C", group: "artemisinin" }),
      call("S1", "k13:580", "MUT", { Y: 1 }, { sensitive_aa: "C", group: "artemisinin" }),
      call("S2", "k13:580", "WT", { C: 1 }, { sensitive_aa: "C", group: "artemisinin" }),
      // CQ/AQ & Lumefantrine: crt K76T + mdr1 N86 / N86Y
      call("S1", "crt:76", "MUT", { T: 1 }, { sensitive_aa: "K", group: "cq_aq" }),
      call("S2", "crt:76", "WT", { K: 1 }, { sensitive_aa: "K", group: "cq_aq" }),
      call("S1", "mdr1:86", "MUT", { Y: 1 }, { sensitive_aa: "N", group: "lumefantrine" }),
      call("S2", "mdr1:86", "WT", { N: 1 }, { sensitive_aa: "N", group: "lumefantrine" }),
      // Piperaquine: exo E415G
      call("S1", "exo:415", "MUT", { G: 1 }, { sensitive_aa: "E", group: "piperaquine" }),
      call("S2", "exo:415", "WT", { E: 1 }, { sensitive_aa: "E", group: "piperaquine" }),
      // SP: dhps A581G
      call("S1", "dhps:581", "MUT", { G: 1 }, { sensitive_aa: "A", group: "sp" }),
      call("S2", "dhps:581", "WT", { A: 1 }, { sensitive_aa: "A", group: "sp" }),
    ];
    const prevalence = computeAllelePrevalence(calls, { cohort, convention: "carrier", categories: ["drug_resistance"] });
    const allProfiles = computeProfilePrevalence(
      [
        profCall("S1", "dhfr_triple", "CONFIRMED", { drug_group: "sp", label: "dhfr Triple (IRN)" }),
        profCall("S2", "dhfr_triple", "ABSENT", { drug_group: "sp", label: "dhfr Triple (IRN)" }),
        profCall("S1", "dhfr_quadruple", "CONFIRMED", { drug_group: "sp", label: "dhfr Quadruple (IRNL)" }),
        profCall("S2", "dhfr_quadruple", "ABSENT", { drug_group: "sp", label: "dhfr Quadruple (IRNL)" }),
        profCall("S1", "dhps_double", "CONFIRMED", { drug_group: "sp", label: "dhps Double (GE)" }),
        profCall("S2", "dhps_double", "ABSENT", { drug_group: "sp", label: "dhps Double (GE)" }),
        profCall("S1", "dhps_west_africa", "CONFIRMED", { drug_group: "sp", label: "dhps West Africa" }),
        profCall("S2", "dhps_west_africa", "ABSENT", { drug_group: "sp", label: "dhps West Africa" }),
        profCall("S1", "sp_quintuple", "CONFIRMED", { drug_group: "sp", label: "SP Quintuple (IRN + GE)" }),
        profCall("S2", "sp_quintuple", "ABSENT", { drug_group: "sp", label: "SP Quintuple (IRN + GE)" }),
        profCall("S1", "k13_who_validated_any", "CONFIRMED", { drug_group: "artemisinin", kind: "any", label: "Any WHO-Validated k13 Mutation" }),
        profCall("S2", "k13_who_validated_any", "CONFIRMED", { drug_group: "artemisinin", kind: "any", label: "Any WHO-Validated k13 Mutation" }),
        profCall("S1", "k13_who_candidate_any", "ABSENT", { drug_group: "artemisinin", kind: "any", label: "Any WHO-Candidate k13 Mutation" }),
        profCall("S2", "k13_who_candidate_any", "ABSENT", { drug_group: "artemisinin", kind: "any", label: "Any WHO-Candidate k13 Mutation" }),
        profCall("S1", "mdr1_nfd", "ABSENT", { drug_group: "lumefantrine", label: "mdr1 NFD" }),
        profCall("S2", "mdr1_nfd", "CONFIRMED", { drug_group: "lumefantrine", label: "mdr1 NFD" }),
        profCall("S1", "crt_ppq_any", "ABSENT", { drug_group: "piperaquine", kind: "any", label: "Any crt Piperaquine Mutation" }),
        profCall("S2", "crt_ppq_any", "ABSENT", { drug_group: "piperaquine", kind: "any", label: "Any crt Piperaquine Mutation" }),
      ],
      cohort,
      "complete_only"
    );
    const phasedWindows: PhasedWindowCall[] = [
      {
        sample: "S1",
        window_id: "crt_72_76",
        label: "crt 72–76",
        gene: "crt",
        gene_id: "0709000",
        positions: [72, 73, 74, 75, 76],
        sensitive_haplotype: "CVMNK",
        status: "MUT" as const,
        haplotypes: { CVIET: 1 },
        haplotype_reads: { CVIET: 80 },
        haplotype_labels: { CVIET: "CVIET" },
        top_haplotype: "CVIET",
        total_reads: 80,
        artefact_reads: 0,
        no_call_reads: 0,
        pre_filter_reads: 80,
        mutant_wsaf: 1,
        n_targets: 1,
        targets: ["T1"],
        concordance: "single_target" as const,
        concordant: true,
        max_delta_wsaf: null,
        wsaf_divergent: false,
        no_call_reason: ".",
        target_breakdown: "",
        flags: [],
      },
      {
        sample: "S2",
        window_id: "crt_72_76",
        label: "crt 72–76",
        gene: "crt",
        gene_id: "0709000",
        positions: [72, 73, 74, 75, 76],
        sensitive_haplotype: "CVMNK",
        status: "WT" as const,
        haplotypes: { CVMNK: 1 },
        haplotype_reads: { CVMNK: 80 },
        haplotype_labels: { CVMNK: "CVMNK" },
        top_haplotype: "CVMNK",
        total_reads: 80,
        artefact_reads: 0,
        no_call_reads: 0,
        pre_filter_reads: 80,
        mutant_wsaf: 0,
        n_targets: 1,
        targets: ["T1"],
        concordance: "single_target" as const,
        concordant: true,
        max_delta_wsaf: null,
        wsaf_divergent: false,
        no_call_reason: ".",
        target_breakdown: "",
        flags: [],
      },
    ];

    const cards = buildDrugClassCards(prevalence, allProfiles, { phasedWindows, cohort });
    const byGroup = Object.fromEntries(cards.map((c) => [c.group, c]));

    expect(byGroup.sp!.lines.map((l) => l.key)).toEqual(["sp_quintuple", "dhfr_triple", "dhps_double"]);
    expect(byGroup.cq_aq!.lines.map((l) => [l.kind, l.key, l.label])).toEqual([
      ["allele", "crt:76:T", "crt K76T"],
      ["window", "crt_72_76", "crt CVIET"],
      ["allele", "mdr1:86:Y", "mdr1 N86Y"],
    ]);
    expect(byGroup.cq_aq!.lines[1]!.value).toBe(0.5);
    expect(byGroup.artemisinin!.lines.map((l) => l.key)).toEqual([
      "k13_who_validated_any",
      "k13_who_candidate_any",
      "k13:469:Y",
    ]);
    expect(byGroup.lumefantrine!.lines.map((l) => l.key)).toEqual(["mdr1:86:N", "mdr1_nfd"]);
    expect(byGroup.piperaquine!.lines.map((l) => l.key)).toEqual(["crt_ppq_any", "exo:415:G"]);

    // When sp_quintuple is absent, SP falls through to dhps A581G as the 3rd headline.
    const noQuintuple = allProfiles.filter((p) => p.profileId !== "sp_quintuple");
    const cardsNoQuin = buildDrugClassCards(prevalence, noQuintuple, { phasedWindows, cohort });
    expect(cardsNoQuin.find((c) => c.group === "sp")!.lines.map((l) => l.key)).toEqual([
      "dhfr_triple",
      "dhps_double",
      "dhps:581:G",
    ]);
  });
});

describe("buildPrevalenceTable", () => {
  const cohort = new Set(["S1", "S2"]);
  const dr = (sample: string, marker: string, status: CallStatus, freqs: Record<string, number>, sens: string, group: string) =>
    call(sample, marker, status, freqs, { sensitive_aa: sens, group });
  const calls = [
    dr("S1", "crt:76", "MUT", { T: 1 }, "K", "cq_aq"),
    dr("S2", "crt:76", "WT", { K: 1 }, "K", "cq_aq"),
    dr("S1", "crt:97", "WT", { H: 1 }, "H", "cq_aq"),
    dr("S2", "crt:97", "WT", { H: 1 }, "H", "cq_aq"),
    dr("S1", "crt:220", "WT", { A: 1 }, "A", "cq_aq"),
    dr("S2", "crt:220", "SYN", { A: 1 }, "A", "cq_aq"),
    dr("S1", "mdr1:86", "WT", { N: 1 }, "N", "lumefantrine"),
    dr("S2", "mdr1:86", "MUT", { Y: 1 }, "N", "lumefantrine"),
  ];
  const rows = computeAllelePrevalence(calls, { cohort, convention: "carrier", categories: ["drug_resistance"] });
  const shape = (items: ReturnType<typeof buildPrevalenceTable>) =>
    items.map((i) => (i.type === "allele" ? i.row.key : i.type === "gene" ? `# ${i.gene}` : `~ ${i.gene} ${i.codons} wt`));

  it("collapses all-WT codons per gene, hides uncurated sensitive rows and zero-carrier alleles", () => {
    const items = buildPrevalenceTable(rows, { gene: "all", query: "", expandWt: false });
    // crt 97 / 220 are all-WT; crt K76 (uncurated sensitive) and mdr1 86F (0 carriers) are hidden;
    // mdr1 N86 is a curated sensitive allele, so it stays.
    expect(shape(items)).toEqual(["# crt", "crt:76:T", "~ crt 2 wt", "# mdr1", "mdr1:86:Y", "mdr1:86:N"]);
  });

  it("expands all-WT codons on request", () => {
    const keys = shape(buildPrevalenceTable(rows, { gene: "crt", query: "", expandWt: true }));
    expect(keys[0]).toBe("# crt");
    expect(keys).toContain("crt:97:H");
    expect(keys).toContain("crt:220:A");
    expect(keys.some((k) => k.startsWith("~"))).toBe(false);
    expect(keys.some((k) => k.startsWith("mdr1"))).toBe(false);
  });

  it("matches search text against gene, codon, allele label and carrier sample", () => {
    expect(shape(buildPrevalenceTable(rows, { gene: "all", query: "K76T", expandWt: false }))).toEqual(["# crt", "crt:76:T"]);
    expect(shape(buildPrevalenceTable(rows, { gene: "all", query: "mdr1 86y", expandWt: false }))).toEqual(["# mdr1", "mdr1:86:Y"]);
    // Sample search matches carriers of non-sensitive alleles.
    expect(shape(buildPrevalenceTable(rows, { gene: "all", query: "S2", expandWt: false }))).toEqual(["# mdr1", "mdr1:86:Y"]);
    expect(buildPrevalenceTable(rows, { gene: "all", query: "zzz", expandWt: false })).toEqual([]);
  });
  it("supports colon codon notation, drug group and tier search", () => {
    expect(shape(buildPrevalenceTable(rows, { gene: "all", query: "crt:76", expandWt: false }))).toEqual(["# crt", "crt:76:T"]);
    expect(shape(buildPrevalenceTable(rows, { gene: "all", query: "lumefantrine", expandWt: false }))).toEqual(["# mdr1", "mdr1:86:Y", "mdr1:86:N"]);
    expect(shape(buildPrevalenceTable(rows, { gene: "all", query: "chloroquine K76T", expandWt: false }))).toEqual(["# crt", "crt:76:T"]);
  });

  it("never hides a searched all-WT codon in a summary row", () => {
    // An allele named at an all-WT codon shows that allele's own row.
    expect(shape(buildPrevalenceTable(rows, { gene: "all", query: "H97Y", expandWt: false }))).toEqual(["# crt", "crt:97:Y"]);
    expect(shape(buildPrevalenceTable(rows, { gene: "all", query: "crt 220", expandWt: false }))).toEqual(["# crt", "crt:220:A"]);
    // A codon-level match shows one row per all-WT codon rather than every catalog allele.
    expect(shape(buildPrevalenceTable(rows, { gene: "all", query: "crt:97", expandWt: false }))).toEqual(["# crt", "crt:97:H"]);
    const items = buildPrevalenceTable(rows, { gene: "all", query: "crt", expandWt: false });
    expect(items.some((i) => i.type === "wt-summary")).toBe(false);
    // Input (`comparePrevalenceRows`) order: crt 97 ranks under piperaquine, after cq_aq crt 220.
    expect(shape(items)).toEqual(["# crt", "crt:76:T", "crt:220:A", "crt:97:H"]);
  });

  it("reports the genotyped range on collapsed wild-type summaries", () => {
    const uneven = computeAllelePrevalence([...calls, dr("S3", "crt:97", "WT", { H: 1 }, "H", "cq_aq")], {
      cohort: new Set(["S1", "S2", "S3"]),
      convention: "carrier",
      categories: ["drug_resistance"],
    });
    const summary = buildPrevalenceTable(uneven, { gene: "crt", query: "", expandWt: false }).find((i) => i.type === "wt-summary");
    expect(summary).toMatchObject({ codons: 2, n: 3, minGenotyped: 2, maxGenotyped: 3 });
  });
});

describe("summarizeMarkerTargets", () => {
  it("sums per-target allele reads from target_breakdown and counts concordance states", () => {
    const calls = [
      call("S1", "crt:76", "MIXED", { K: 0.5, T: 0.5 }, { target_breakdown: "R1=K:60,T:40;R2=K:50", concordance: "concordant", targets: ["R1", "R2"] }),
      call("S2", "crt:76", "MUT", { T: 1 }, { target_breakdown: "R1=T:30", concordance: "partial", targets: ["R1", "R2"] }),
      call("S3", "crt:76", "NO_CALL", {}, { target_breakdown: "", concordance: "na", targets: [] }),
    ];
    const s = summarizeMarkerTargets(calls);
    expect(s.targets).toEqual([
      { target: "R1", samples: 2, reads: { K: 60, T: 70 }, totalReads: 130 },
      { target: "R2", samples: 1, reads: { K: 50 }, totalReads: 50 },
    ]);
    expect(s.concordance).toEqual({ single_target: 0, concordant: 1, partial: 1, discordant: 0, na: 1 });
  });
});
