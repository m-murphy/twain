import { beforeAll, describe, expect, it } from "vitest";
import { initSync, project_resistance_bundle_wasm } from "../../ts/wasm/twain_wasm.js";
import { buildResistanceQueryInputs } from "../src/lib/resistance/bundleInputs";
import {
  buildProfileInspectorModel,
  buildWindowInspectorModel,
  computeGroupedMultiLocusProfiles,
  computeGroupedPhasedWindows,
  computeMultiLocusProfiles,
  computePhasedWindowGroups,
  diffHaplotypeResidues,
  formatPhasingReason,
  formatPrevalenceRange,
  formatProfileDefinition,
  isCuratedPhasedWindowId,
} from "../src/lib/resistance/haplotypes";
import { getProfileDef } from "../src/panels/resistanceCatalog";
import type { PhasedWindowCall, ProfileState, ResistanceBundle, SampleProfileCall } from "../src/lib/resistanceBundle";
import type { SampleMeta } from "../src/types";

function profCall(
  sample: string,
  profile_id: string,
  state: ProfileState,
  extra: Partial<SampleProfileCall> = {}
): SampleProfileCall {
  const def = getProfileDef(profile_id);
  return {
    sample,
    profile_id,
    label: extra.label ?? def?.label ?? profile_id,
    drug_group: extra.drug_group ?? def?.drug_group ?? "sp",
    kind: extra.kind ?? def?.kind ?? "and",
    state,
    phasing_basis:
      extra.phasing_basis ??
      (state === "CONFIRMED"
        ? "monoclonal"
        : state === "POSSIBLE"
          ? "ambiguous"
          : state === "ABSENT"
            ? "absent"
            : "incomplete"),
    is_complete: extra.is_complete ?? state !== "INCOMPLETE",
    w_min_cis: extra.w_min_cis ?? (state === "CONFIRMED" ? 1 : state === "ABSENT" ? 0 : null),
    w_max_cis: extra.w_max_cis ?? (state === "CONFIRMED" ? 1 : state === "ABSENT" ? 0 : null),
    n_units: extra.n_units ?? 4,
    n_mixed_units: extra.n_mixed_units ?? (state === "POSSIBLE" ? 2 : 0),
    missing_units: extra.missing_units ?? (state === "INCOMPLETE" ? ["dhps:540"] : []),
    component_wsafs: extra.component_wsafs ?? {},
    flags: extra.flags ?? [],
    ...extra,
  };
}

function winCall(
  sample: string,
  window_id: string,
  haplotypes: Record<string, number>,
  extra: Partial<PhasedWindowCall> = {}
): PhasedWindowCall {
  const entries = Object.entries(haplotypes).sort(([, a], [, b]) => b - a);
  const total = entries.length > 0 ? 100 : 0;
  return {
    sample,
    window_id,
    label: extra.label ?? window_id,
    gene: extra.gene ?? window_id.split("_")[0]!,
    gene_id: extra.gene_id ?? window_id.split("_")[0]!,
    positions: extra.positions ?? [72, 73, 74, 75, 76],
    sensitive_haplotype: extra.sensitive_haplotype ?? "CVMNK",
    status: extra.status ?? (entries.length === 0 ? "NO_CALL" : entries.length > 1 ? "MIXED" : "MUT"),
    haplotypes,
    haplotype_reads: Object.fromEntries(entries.map(([h, f]) => [h, Math.round(f * total)])),
    haplotype_labels: extra.haplotype_labels ?? {},
    top_haplotype: entries[0]?.[0] ?? "NA",
    total_reads: total,
    artefact_reads: 0,
    no_call_reads: 0,
    pre_filter_reads: total,
    mutant_wsaf: extra.mutant_wsaf ?? null,
    n_targets: extra.targets?.length ?? 1,
    targets: extra.targets ?? ["T1"],
    concordance: extra.concordance ?? "single_target",
    concordant: extra.concordant ?? true,
    max_delta_wsaf: extra.max_delta_wsaf ?? null,
    wsaf_divergent: extra.wsaf_divergent ?? false,
    no_call_reason: extra.no_call_reason ?? ".",
    target_breakdown: extra.target_breakdown ?? "",
    flags: extra.flags ?? [],
    ...extra,
  };
}

describe("diffHaplotypeResidues", () => {
  it("anchors dhps 431/436/437 to sensitive ISA so ISA has 0 alt residues and ISG has 1", () => {
    const isa = diffHaplotypeResidues("ISA", "ISA", [431, 436, 437]);
    expect(isa.isSensitive).toBe(true);
    expect(isa.nonSensitiveCount).toBe(0);
    expect(isa.residues).toEqual([
      { index: 0, position: 431, aa: "I", sensitiveAa: "I", isAlt: false },
      { index: 1, position: 436, aa: "S", sensitiveAa: "S", isAlt: false },
      { index: 2, position: 437, aa: "A", sensitiveAa: "A", isAlt: false },
    ]);

    const isg = diffHaplotypeResidues("ISG", "ISA", [431, 436, 437]);
    expect(isg.isSensitive).toBe(false);
    expect(isg.nonSensitiveCount).toBe(1);
    expect(isg.residues.map((r) => [r.position, r.aa, r.isAlt])).toEqual([
      [431, "I", false],
      [436, "S", false],
      [437, "G", true],
    ]);
  });

  it("highlights 3 non-sensitive residues in crt CVIET and 2 in SVMNT against CVMNK", () => {
    const cvmnk = diffHaplotypeResidues("CVMNK", "CVMNK", [72, 73, 74, 75, 76]);
    expect(cvmnk.isSensitive).toBe(true);
    expect(cvmnk.nonSensitiveCount).toBe(0);

    const cviet = diffHaplotypeResidues("CVIET", "CVMNK", [72, 73, 74, 75, 76]);
    expect(cviet.isSensitive).toBe(false);
    expect(cviet.nonSensitiveCount).toBe(3);
    expect(cviet.residues.map((r) => [r.position, r.aa, r.isAlt])).toEqual([
      [72, "C", false],
      [73, "V", false],
      [74, "I", true],
      [75, "E", true],
      [76, "T", true],
    ]);

    const svmnt = diffHaplotypeResidues("SVMNT", "CVMNK", [72, 73, 74, 75, 76]);
    expect(svmnt.isSensitive).toBe(false);
    expect(svmnt.nonSensitiveCount).toBe(2);
    expect(svmnt.residues.filter((r) => r.isAlt).map((r) => r.position)).toEqual([72, 76]);
  });

  it("normalizes slash-separated haplotype strings", () => {
    const vag = diffHaplotypeResidues("V/A/G", "I/S/A", [431, 436, 437]);
    expect(vag.haplotype).toBe("VAG");
    expect(vag.sensitiveHaplotype).toBe("ISA");
    expect(vag.nonSensitiveCount).toBe(3);
    expect(vag.residues.every((r) => r.isAlt)).toBe(true);
  });
});

describe("computePhasedWindowGroups", () => {
  it("admits curated catalog windows plus dynamic k13_cis_double and rejects uncurated concatenations", () => {
    expect(isCuratedPhasedWindowId("crt_72_76")).toBe(true);
    expect(isCuratedPhasedWindowId("dhps_431_436_437")).toBe(true);
    expect(isCuratedPhasedWindowId("coronin_100_107")).toBe(true);
    expect(isCuratedPhasedWindowId("ubp1_1525_1528")).toBe(true);
    expect(isCuratedPhasedWindowId("k13_cis_double")).toBe(true);
    expect(isCuratedPhasedWindowId("mdr2_53_codons")).toBe(false);
    expect(isCuratedPhasedWindowId("k13_14_codons")).toBe(false);
  });

  it("computes carrier prevalence with Wilson CIs, sole carriers, max WSAF, and deduplicated targets", () => {
    const windows: PhasedWindowCall[] = [
      winCall("S1", "crt_72_76", { CVIET: 1.0 }, {
        label: "crt 72–76",
        targets: ["crt-R1.2", "crt-R2.1"],
        concordance: "concordant",
      }),
      winCall("S2", "crt_72_76", { CVIET: 0.4, CVMNK: 0.6 }, {
        label: "crt 72–76",
        targets: ["crt-R2.1", "crt-R1.2"],
        concordance: "concordant",
      }),
      winCall("S3", "crt_72_76", { CVMNK: 1.0 }, {
        label: "crt 72–76",
        status: "WT",
        targets: ["crt-R1.2"],
      }),
      winCall("S4", "crt_72_76", {}, {
        label: "crt 72–76",
        status: "NO_CALL",
        no_call_reason: "low_depth",
      }),
      // Positive control outside cohort — must not affect cohort counts
      winCall("POS_3D7", "crt_72_76", { CVMNK: 1.0 }, {
        label: "crt 72–76",
        status: "WT",
      }),
      // Uncurated 53-codon mdr2 concatenation — must be excluded
      winCall("S1", "mdr2_53_codons", { AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA: 1.0 }, {
        gene: "mdr2",
        positions: Array.from({ length: 53 }, (_, i) => i + 1),
        sensitive_haplotype: "A".repeat(53),
      }),
    ];

    const cohort = new Set(["S1", "S2", "S3", "S4"]);
    const carrierGroups = computePhasedWindowGroups(windows, { cohort, convention: "carrier" });
    expect(carrierGroups).toHaveLength(1);
    const crt = carrierGroups[0]!;
    expect(crt.windowId).toBe("crt_72_76");
    expect(crt.nEligible).toBe(4);
    expect(crt.nGenotyped).toBe(3);
    expect(crt.nNoCall).toBe(1);
    expect(crt.targets).toEqual(["crt-R1.2", "crt-R2.1"]);

    const cviet = crt.rows.find((r) => r.haplotype === "CVIET")!;
    expect(cviet.alias).toBe("Old World CQR (CVIET)");
    expect(cviet.diff.nonSensitiveCount).toBe(3);
    expect(cviet.carriersCount).toBe(2);
    expect(cviet.soleCount).toBe(1);
    expect(cviet.mixedCount).toBe(1);
    expect(cviet.k).toBe(2);
    expect(cviet.n).toBe(3);
    expect(cviet.prevalence).toBeCloseTo(2 / 3, 6);
    expect(cviet.ci![0]).toBeCloseTo(0.20766, 4);
    expect(cviet.ci![1]).toBeCloseTo(0.93851, 4);
    expect(cviet.maxWsaf).toBe(1.0);
    expect(cviet.carriers).toEqual(["S1", "S2"]);
    expect(cviet.soleCarriers).toEqual(["S1"]);

    // pure_only: sole / nGenotyped = 1 / 3
    const pureOnly = computePhasedWindowGroups(windows, { cohort, convention: "pure_only" })[0]!;
    const cvietPure = pureOnly.rows.find((r) => r.haplotype === "CVIET")!;
    expect(cvietPure.k).toBe(1);
    expect(cvietPure.n).toBe(3);
    expect(cvietPure.prevalence).toBeCloseTo(1 / 3, 6);

    // exclude_mixed: sole / nSingle = 1 / 2 (S1 and S3 are single-haplotype; S2 is mixed)
    const exclMixed = computePhasedWindowGroups(windows, { cohort, convention: "exclude_mixed" })[0]!;
    const cvietExcl = exclMixed.rows.find((r) => r.haplotype === "CVIET")!;
    expect(cvietExcl.k).toBe(1);
    expect(cvietExcl.n).toBe(2);
    expect(cvietExcl.prevalence).toBeCloseTo(0.5, 6);
  });

  it("includes dynamic k13_cis_double and supports gene, search, and discordantOnly filters", () => {
    const windows: PhasedWindowCall[] = [
      winCall("S1", "k13_cis_double", { YV: 0.7, CA: 0.3 }, {
        label: "k13 469/675 (cis double)",
        gene: "k13",
        positions: [469, 675],
        sensitive_haplotype: "CA",
        targets: ["k13-R1.2"],
      }),
      winCall("S1", "dhps_431_436_437", { ISG: 1.0 }, {
        label: "dhps 431/436/437",
        gene: "dhps",
        positions: [431, 436, 437],
        sensitive_haplotype: "ISA",
        concordance: "discordant",
        targets: ["dhps-R1.2", "dhps-R2.1"],
      }),
    ];
    const cohort = new Set(["S1"]);

    const all = computePhasedWindowGroups(windows, { cohort, convention: "carrier" });
    expect(all.map((g) => g.windowId)).toEqual(["k13_cis_double", "dhps_431_436_437"]);
    expect(all[0]!.isDynamic).toBe(true);
    expect(all[0]!.rows.find((r) => r.haplotype === "YV")!.diff.nonSensitiveCount).toBe(2);

    const k13Only = computePhasedWindowGroups(windows, { cohort, convention: "carrier", gene: "k13" });
    expect(k13Only.map((g) => g.windowId)).toEqual(["k13_cis_double"]);

    const queryMatch = computePhasedWindowGroups(windows, { cohort, convention: "carrier", query: "437g" });
    expect(queryMatch.map((g) => g.windowId)).toEqual(["dhps_431_436_437"]);

    const discOnly = computePhasedWindowGroups(windows, { cohort, convention: "carrier", discordantOnly: true });
    expect(discOnly.map((g) => g.windowId)).toEqual(["dhps_431_436_437"]);
  });
});

describe("computeMultiLocusProfiles", () => {
  it("formats catalog definitions and bounded prevalence ranges cleanly", () => {
    expect(formatProfileDefinition(getProfileDef("sp_quintuple")!)).toBe("dhfr 51I 59R 108N + dhps 437G 540E");
    expect(formatProfileDefinition(getProfileDef("mdr1_nfd")!)).toBe("mdr1 86N 184F 1246D");
    expect(formatPrevalenceRange(0.25, 0.5)).toBe("25%–50%");
    expect(formatPrevalenceRange(0.34, 0.34)).toBe("34%");
    expect(formatPrevalenceRange(null, null)).toBe("—");
  });

  it("computes [Confirmed, Confirmed+Possible] range with Wilson CIs and complete_only vs all_resolved denominators", () => {
    const calls: SampleProfileCall[] = [
      profCall("S1", "sp_quintuple", "CONFIRMED"),
      profCall("S2", "sp_quintuple", "POSSIBLE", { w_min_cis: 0.12, w_max_cis: 0.45, n_mixed_units: 2 }),
      profCall("S3", "sp_quintuple", "ABSENT", { is_complete: true }),
      profCall("S4", "sp_quintuple", "ABSENT", { is_complete: false, missing_units: ["dhps:540"] }),
      profCall("S5", "sp_quintuple", "INCOMPLETE", { is_complete: false, missing_units: ["dhps:540"] }),
      profCall("S6", "sp_quintuple", "ABSENT", { is_complete: true }),
      // Control outside cohort
      profCall("POS_Dd2", "sp_quintuple", "CONFIRMED"),
    ];
    const cohort = new Set(["S1", "S2", "S3", "S4", "S5", "S6"]);

    const completeOnly = computeMultiLocusProfiles(calls, {
      cohort,
      denominator: "complete_only",
    });
    expect(completeOnly).toHaveLength(1);
    const sp = completeOnly[0]!;
    expect(sp.profileId).toBe("sp_quintuple");
    expect(sp.definition).toBe("dhfr 51I 59R 108N + dhps 437G 540E");
    expect(sp.confirmed).toBe(1);
    expect(sp.possible).toBe(1);
    expect(sp.absent).toBe(2);
    expect(sp.absentPartial).toBe(1);
    expect(sp.incomplete).toBe(1);
    expect(sp.n).toBe(4);
    expect(sp.lower).toBeCloseTo(0.25, 6);
    expect(sp.upper).toBeCloseTo(0.5, 6);
    expect(sp.rangeText).toBe("25%–50%");
    expect(sp.lowerCi![0]).toBeCloseTo(0.04559, 4);
    expect(sp.lowerCi![1]).toBeCloseTo(0.69936, 4);
    expect(sp.upperCi![0]).toBeCloseTo(0.15004, 4);
    expect(sp.upperCi![1]).toBeCloseTo(0.84996, 4);
    expect(sp.carriers).toEqual(["S1", "S2"]);

    const allResolved = computeMultiLocusProfiles(calls, {
      cohort,
      denominator: "all_resolved",
    })[0]!;
    expect(allResolved.n).toBe(5);
    expect(allResolved.lower).toBeCloseTo(0.2, 6);
    expect(allResolved.upper).toBeCloseTo(0.4, 6);
  });

  it("handles OR rollups (complete_only excludes partial carriers) and filters by gene and query", () => {
    const calls: SampleProfileCall[] = [
      profCall("S1", "k13_who_validated_any", "CONFIRMED", { is_complete: true, phasing_basis: "or_carrier" }),
      profCall("S2", "k13_who_validated_any", "CONFIRMED", {
        is_complete: false,
        phasing_basis: "or_carrier",
        missing_units: ["k13:675"],
      }),
      profCall("S3", "k13_who_validated_any", "ABSENT", { is_complete: true, phasing_basis: "or_non_carrier" }),
      profCall("S1", "mdr1_nfd", "CONFIRMED"),
      profCall("S2", "mdr1_nfd", "ABSENT"),
      profCall("S3", "mdr1_nfd", "ABSENT"),
      profCall("S1", "sp_quintuple", "CONFIRMED"),
      profCall("S2", "sp_quintuple", "ABSENT"),
      profCall("S3", "sp_quintuple", "ABSENT"),
    ];
    const cohort = new Set(["S1", "S2", "S3"]);

    const rows = computeMultiLocusProfiles(calls, { cohort, denominator: "complete_only" });
    const k13 = rows.find((r) => r.profileId === "k13_who_validated_any")!;
    expect(k13.confirmed).toBe(1);
    expect(k13.confirmedPartial).toBe(1);
    expect(k13.n).toBe(2);
    expect(k13.lower).toBeCloseTo(0.5, 6);

    const k13All = computeMultiLocusProfiles(calls, { cohort, denominator: "all_resolved" }).find(
      (r) => r.profileId === "k13_who_validated_any"
    )!;
    expect(k13All.confirmed).toBe(2);
    expect(k13All.n).toBe(3);

    expect(
      computeMultiLocusProfiles(calls, { cohort, denominator: "complete_only", gene: "dhfr" }).map((r) => r.profileId)
    ).toEqual(["sp_quintuple"]);
    expect(
      computeMultiLocusProfiles(calls, { cohort, denominator: "complete_only", query: "nfd" }).map((r) => r.profileId)
    ).toEqual(["mdr1_nfd"]);
  });
});

describe("Group by stratification across haplotypes and multi-locus profiles", () => {
  const sampleMeta: Record<string, SampleMeta> = {
    S1: { sample: "S1", attributes: { site: "Kisumu" } },
    S2: { sample: "S2", attributes: { site: "Kisumu" } },
    S3: { sample: "S3", attributes: { site: "Busia" } },
    S4: { sample: "S4" }, // missing site -> Unassigned
  };
  const cohort = new Set(["S1", "S2", "S3", "S4"]);

  it("stratifies within-amplicon windows by metadata field with Unassigned last", () => {
    const windows: PhasedWindowCall[] = [
      winCall("S1", "crt_72_76", { CVIET: 1.0 }, { label: "crt 72–76" }),
      winCall("S2", "crt_72_76", { CVMNK: 1.0 }, { label: "crt 72–76", status: "WT" }),
      winCall("S3", "crt_72_76", { CVIET: 1.0 }, { label: "crt 72–76" }),
      winCall("S4", "crt_72_76", { CVMNK: 1.0 }, { label: "crt 72–76", status: "WT" }),
    ];

    const grouped = computeGroupedPhasedWindows(windows, {
      cohort,
      convention: "carrier",
      groupBy: "attributes.site",
      sampleMeta,
    });
    expect(grouped.groups.map((g) => [g.value, g.n])).toEqual([
      ["Busia", 1],
      ["Kisumu", 2],
      ["Unassigned", 1],
    ]);
    const busiaCviet = grouped.groups[0]!.byKey.get("crt_72_76:CVIET")!;
    const kisumuCviet = grouped.groups[1]!.byKey.get("crt_72_76:CVIET")!;
    const unassignedCviet = grouped.groups[2]!.byKey.get("crt_72_76:CVIET");
    expect(busiaCviet.prevalence).toBe(1);
    expect(kisumuCviet.prevalence).toBe(0.5);
    expect(unassignedCviet).toBeUndefined();
    expect(grouped.groups[2]!.byKey.get("crt_72_76:CVMNK")!.prevalence).toBe(1);
  });

  it("stratifies multi-locus profiles by metadata field with per-stratum bounds and Unassigned last", () => {
    const calls: SampleProfileCall[] = [
      profCall("S1", "sp_quintuple", "CONFIRMED"),
      profCall("S2", "sp_quintuple", "POSSIBLE"),
      profCall("S3", "sp_quintuple", "ABSENT"),
      profCall("S4", "sp_quintuple", "CONFIRMED"),
    ];

    const grouped = computeGroupedMultiLocusProfiles(calls, {
      cohort,
      denominator: "complete_only",
      groupBy: "attributes.site",
      sampleMeta,
    });
    expect(grouped.groups.map((g) => [g.value, g.n])).toEqual([
      ["Busia", 1],
      ["Kisumu", 2],
      ["Unassigned", 1],
    ]);
    const busia = grouped.groups[0]!.byId.get("sp_quintuple")!;
    const kisumu = grouped.groups[1]!.byId.get("sp_quintuple")!;
    const unassigned = grouped.groups[2]!.byId.get("sp_quintuple")!;
    expect([busia.lower, busia.upper]).toEqual([0, 0]);
    expect([kisumu.lower, kisumu.upper]).toEqual([0.5, 1]);
    expect(kisumu.rangeText).toBe("50%–100%");
    expect([unassigned.lower, unassigned.upper]).toEqual([1, 1]);
  });
});

describe("HaplotypeInspector view models & phasing rationale", () => {
  it("explains every multi-locus phasing basis explicitly and never fabricates phased strings for POSSIBLE samples", () => {
    const possible = profCall("S_POSS", "sp_quintuple", "POSSIBLE", {
      phasing_basis: "ambiguous",
      n_units: 4,
      n_mixed_units: 2,
      w_min_cis: 0.12,
      w_max_cis: 0.48,
      component_wsafs: {
        "dhfr:51:I": 1.0,
        "dhfr:59:R": 1.0,
        "dhfr:108:N": 0.64,
        "dhps:437:G": 1.0,
        "dhps:540:E": 0.48,
      },
    });
    expect(formatPhasingReason(possible, 0.5)).toBe("2 mixed units, w_min_cis 0.12 < 0.5");
    expect(formatPhasingReason(possible, null)).toContain("pigeonhole disabled");

    const pigeonhole = profCall("S_PIG", "sp_quintuple", "CONFIRMED", {
      phasing_basis: "pigeonhole",
      n_units: 4,
      n_mixed_units: 2,
      w_min_cis: 0.62,
      w_max_cis: 0.8,
    });
    expect(formatPhasingReason(pigeonhole, 0.5)).toBe("2 mixed units, w_min_cis 0.62 ≥ 0.5 (pigeonhole)");

    const mono = profCall("S_MONO", "sp_quintuple", "CONFIRMED", {
      phasing_basis: "monoclonal",
      n_units: 4,
      n_mixed_units: 0,
    });
    expect(formatPhasingReason(mono, 0.5)).toBe("All 4 units fixed (0 mixed)");

    const oneMix = profCall("S_ONE", "sp_quintuple", "CONFIRMED", {
      phasing_basis: "single_mixed_unit",
      n_units: 4,
      n_mixed_units: 1,
    });
    expect(formatPhasingReason(oneMix, 0.5)).toBe("1 mixed unit (3 fixed) — cis phase proven");

    const absent = profCall("S_ABS", "sp_quintuple", "ABSENT", {
      phasing_basis: "absent",
      is_complete: true,
      component_wsafs: { "dhfr:51:I": 1.0, "dhps:540:E": 0.0 },
    });
    expect(formatPhasingReason(absent, 0.5)).toBe("Required allele absent (dhps 540E)");

    const incomplete = profCall("S_INC", "sp_quintuple", "INCOMPLETE", {
      phasing_basis: "incomplete",
      is_complete: false,
      n_units: 4,
      missing_units: ["dhps:540"],
    });
    expect(formatPhasingReason(incomplete, 0.5)).toBe("Missing 1 of 4 units (dhps:540)");

    const model = buildProfileInspectorModel("sp_quintuple", [absent, incomplete, possible, mono], {
      cohort: new Set(["S_MONO", "S_POSS", "S_ABS", "S_INC"]),
      denominator: "complete_only",
      pigeonholeMinCis: 0.5,
    });
    expect(model).not.toBeNull();
    expect(model!.samples.map((s) => [s.sample, s.state])).toEqual([
      ["S_MONO", "CONFIRMED"],
      ["S_POSS", "POSSIBLE"],
      ["S_INC", "INCOMPLETE"],
      ["S_ABS", "ABSENT"],
    ]);
    const possEntry = model!.samples.find((s) => s.sample === "S_POSS")!;
    // Zero fabricated phased strings for POSSIBLE samples: only per-locus component WSAFs!
    expect(possEntry.phasedHaplotype).toBeNull();
    expect(possEntry.reason).toBe("2 mixed units, w_min_cis 0.12 < 0.5");
    expect(possEntry.componentWsafs.map((c) => [c.label, c.wsaf])).toEqual([
      ["dhfr 51I", 1.0],
      ["dhfr 59R", 1.0],
      ["dhfr 108N", 0.64],
      ["dhps 437G", 1.0],
      ["dhps 540E", 0.48],
    ]);
  });

  it("builds a window inspector model with target breakdowns and per-sample phased haplotypes", () => {
    const windows: PhasedWindowCall[] = [
      winCall("S1", "crt_72_76", { CVIET: 1.0 }, {
        label: "crt 72–76",
        mutant_wsaf: 1.0,
        targets: ["crt-R1.2", "crt-R2.1"],
        concordance: "concordant",
        target_breakdown: "crt-R1.2=CVIET:60;crt-R2.1=CVIET:40",
      }),
      winCall("S2", "crt_72_76", { CVMNK: 0.7, CVIET: 0.3 }, {
        label: "crt 72–76",
        mutant_wsaf: 0.3,
        targets: ["crt-R1.2"],
        concordance: "single_target",
        target_breakdown: "crt-R1.2=CVMNK:70,CVIET:30",
      }),
    ];
    const model = buildWindowInspectorModel("crt_72_76", windows, {
      cohort: new Set(["S1", "S2"]),
      convention: "carrier",
    });
    expect(model).not.toBeNull();
    expect(model!.window.windowId).toBe("crt_72_76");
    expect(model!.targets.map((t) => [t.target, t.samples, t.reads])).toEqual([
      ["crt-R1.2", 2, { CVIET: 90, CVMNK: 70 }],
      ["crt-R2.1", 1, { CVIET: 40 }],
    ]);
    expect(model!.samples.map((s) => s.sample)).toEqual(["S1", "S2"]);
    expect(model!.samples[1]!.haplotypes.map((h) => [h.haplotype, h.diff.nonSensitiveCount, h.wsaf])).toEqual([
      ["CVMNK", 0, 0.7],
      ["CVIET", 3, 0.3],
    ]);
  });
});

describe("WASM end-to-end phased window & multi-locus parity", () => {
  beforeAll(async () => {
    const fs = (await import("node:fs" as string)) as { readFileSync(p: URL): Uint8Array };
    initSync({ module: fs.readFileSync(new URL("../../ts/wasm/twain_wasm_bg.wasm", import.meta.url)) });
  });

  it("deduplicates crt 72–76 across pools, excludes chimera haplotypes, anchors dhps ISA, and matches Rust haplotype_prevalence", () => {
    const HDR =
      "sample\tgene\tgene_id\taa_position\ttarget\thap_id\tref_codon\tcodon\tref_aa\tsensitive_aa\taa\teffect\tupstream_fs\treads\tshare\taln_status\tflags\tsensitive_effect\n";
    const mk = (
      sample: string,
      gene: string,
      gid: string,
      pos: number,
      target: string,
      hapId: string,
      refAa: string,
      sensAa: string,
      aa: string,
      reads: number,
      flags = ""
    ) =>
      `${sample}\t${gene}\t${gid}\t${pos}\t${target}\t${hapId}\tAAA\tAAA\t${refAa}\t${sensAa}\t${aa}\t${
        aa === refAa ? "wt" : "nonsyn"
      }\tfalse\t${reads}\t0.5\tok\t${flags}\t${aa === sensAa ? "wt" : "nonsyn"}\n`;

    const crtHap = (sample: string, target: string, hapId: string, seq: string, reads: number, flags = "") =>
      [72, 73, 74, 75, 76]
        .map((pos, i) => mk(sample, "crt", "0709000", pos, target, hapId, "CVMNK"[i]!, "CVMNK"[i]!, seq[i]!, reads, flags))
        .join("");

    const dhpsHap = (sample: string, target: string, hapId: string, seq: string, reads: number) =>
      [431, 436, 437]
        .map((pos, i) => mk(sample, "dhps", "0810800", pos, target, hapId, "ISG"[i]!, "ISA"[i]!, seq[i]!, reads))
        .join("");

    const tsv =
      HDR +
      // S1: crt 72-76 on both R1.2 & R2.1 (CVIET), plus chimera SVMNT on R1.2 which must be dropped
      crtHap("S1", "crt-R1.2", "h1", "CVIET", 60) +
      crtHap("S1", "crt-R1.2", "h_chim", "SVMNT", 25, "chimera") +
      crtHap("S1", "crt-R2.1", "h2", "CVIET", 40) +
      // S2: mixed CVMNK + CVIET
      crtHap("S2", "crt-R1.2", "h1", "CVMNK", 50) +
      crtHap("S2", "crt-R1.2", "h2", "CVIET", 50) +
      // dhps 431/436/437: S1 = ISG (resistant 3D7-like), S2 = ISA (sensitive)
      dhpsHap("S1", "dhps-R1.2", "h1", "ISG", 80) +
      dhpsHap("S2", "dhps-R1.2", "h1", "ISA", 80) +
      // mdr1 NFD components for S1 (CONFIRMED) and S2 (POSSIBLE: 2 mixed units 86 & 184, w_min_cis = 0.2 < 0.5)
      mk("S1", "mdr1", "0523000", 86, "mdr1-1", "h1", "N", "N", "N", 100) +
      mk("S1", "mdr1", "0523000", 184, "mdr1-2", "h1", "Y", "Y", "F", 100) +
      mk("S1", "mdr1", "0523000", 1246, "mdr1-3", "h1", "D", "D", "D", 100) +
      mk("S2", "mdr1", "0523000", 86, "mdr1-1", "h1", "N", "N", "N", 60) +
      mk("S2", "mdr1", "0523000", 86, "mdr1-1", "h2", "N", "N", "Y", 40) +
      mk("S2", "mdr1", "0523000", 184, "mdr1-2", "h1", "Y", "Y", "F", 60) +
      mk("S2", "mdr1", "0523000", 184, "mdr1-2", "h2", "Y", "Y", "Y", 40) +
      mk("S2", "mdr1", "0523000", 1246, "mdr1-3", "h1", "D", "D", "D", 100);

    const samples = [
      { sample: "S1", role: "sample" as const },
      { sample: "S2", role: "sample" as const },
    ];
    const { universe, cohort } = buildResistanceQueryInputs(samples, {});
    const policy = JSON.stringify({
      min_reads: 5,
      min_share: 0.01,
      min_locus_reads: 20,
      drop_flags: ["chimera", "cross_talk", "stutter"],
      pigeonhole_min_cis: 0.5,
      profile_denominator: "complete_only",
    });
    const bundle = JSON.parse(
      project_resistance_bundle_wasm(tsv, null, null, null, policy, JSON.stringify(universe), JSON.stringify(cohort))
    ) as ResistanceBundle;

    const cohortSet = new Set(["S1", "S2"]);
    const groups = computePhasedWindowGroups(bundle.phased_windows, { cohort: cohortSet, convention: "carrier" });

    // crt 72-76 deduplicated to 1 window, chimera SVMNT excluded
    const crt = groups.find((g) => g.windowId === "crt_72_76")!;
    expect(crt.targets).toEqual(["crt-R1.2", "crt-R2.1"]);
    expect(crt.rows.map((r) => r.haplotype).sort()).toEqual(["CVIET", "CVMNK"]);

    // dhps 431/436/437 anchored to ISA
    const dhps = groups.find((g) => g.windowId === "dhps_431_436_437")!;
    expect(dhps.rows.find((r) => r.haplotype === "ISA")!.diff.isSensitive).toBe(true);
    expect(dhps.rows.find((r) => r.haplotype === "ISG")!.diff.nonSensitiveCount).toBe(1);

    // Parity with Rust haplotype_prevalence for phased windows and multi-locus profiles
    const rustWin = bundle.haplotype_prevalence.filter((r) => r.stratum_key === "all" && r.haplotype_kind === "phased_window");
    for (const r of rustWin) {
      const grp = groups.find((g) => g.windowId === r.group_id)!;
      const row = grp.rows.find((h) => h.haplotype === r.haplotype)!;
      expect(row.n).toBe(r.n_complete);
      expect(row.k).toBe(r.n_confirmed);
      expect(row.ci?.[0] ?? null).toBeCloseTo(r.lower_lo ?? NaN, 9);
      expect(row.ci?.[1] ?? null).toBeCloseTo(r.lower_hi ?? NaN, 9);
    }

    const profiles = computeMultiLocusProfiles(bundle.sample_profiles, {
      cohort: cohortSet,
      denominator: "complete_only",
    });
    const nfd = profiles.find((p) => p.profileId === "mdr1_nfd")!;
    expect(nfd.confirmed).toBe(1);
    expect(nfd.possible).toBe(1);
    expect(nfd.rangeText).toBe("50%–100%");

    const rustNfd = bundle.haplotype_prevalence.find((r) => r.stratum_key === "all" && r.group_id === "mdr1_nfd")!;
    expect(nfd.n).toBe(rustNfd.n_complete);
    expect(nfd.lower).toBeCloseTo(rustNfd.prev_lower!, 9);
    expect(nfd.upper).toBeCloseTo(rustNfd.prev_upper!, 9);
    expect(nfd.lowerCi![0]).toBeCloseTo(rustNfd.lower_lo!, 9);
    expect(nfd.upperCi![1]).toBeCloseTo(rustNfd.upper_hi!, 9);

    // Inspector for mdr1_nfd: S2 is POSSIBLE with reason "2 mixed units, w_min_cis 0.20 < 0.5" and NO fabricated phased string
    const insp = buildProfileInspectorModel("mdr1_nfd", bundle.sample_profiles, {
      cohort: cohortSet,
      denominator: "complete_only",
      pigeonholeMinCis: 0.5,
    })!;
    const s2 = insp.samples.find((s) => s.sample === "S2")!;
    expect(s2.state).toBe("POSSIBLE");
    expect(s2.phasedHaplotype).toBeNull();
    expect(s2.reason).toBe("2 mixed units, w_min_cis 0.20 < 0.5");
  });
});
