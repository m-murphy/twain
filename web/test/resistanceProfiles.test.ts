import { beforeAll, describe, expect, it } from "vitest";
import { initSync, project_resistance_bundle_wasm, project_resistance_tsv } from "../../ts/wasm/twain_wasm.js";
import {
  BUILTIN_RESISTANCE_PROFILES,
  DEFAULT_RESISTANCE_SETTINGS,
  fingerprintResistanceSettings,
  normalizeResistanceSettings,
  resistanceCallingEqual,
  resistanceSettingsEqual,
  resistanceSettingsToFilterPolicyJson,
  summarizeResistanceSettings,
  type ResistanceFilterSettings,
} from "../src/lib/resistanceProfiles";

const AA_HEADER =
  "sample\tgene\tgene_id\taa_position\ttarget\thap_id\tref_codon\tcodon\tref_aa\tsensitive_aa\taa\teffect\tupstream_fs\treads\tshare\taln_status\tflags\tsensitive_effect\n";

/** crt 76 in S1: 97 K reads + 3 T reads (3%), so a 5-read floor turns MIXED into WT. */
const AA_CALLS =
  AA_HEADER +
  "S1\tcrt\tPF3D7_0709000\t76\tR1\th1\tAAA\tAAA\tK\tK\tK\tsynonymous\tfalse\t97\t0.97\tok\t\tref\n" +
  "S1\tcrt\tPF3D7_0709000\t76\tR1\th2\tAAA\tACA\tK\tK\tT\tmissense\tfalse\t3\t0.03\tok\t\tmissense\n";

beforeAll(async () => {
  const fs = (await import("node:fs" as string)) as { readFileSync(p: URL): Uint8Array };
  initSync({ module: fs.readFileSync(new URL("../../ts/wasm/twain_wasm_bg.wasm", import.meta.url)) });
});

describe("built-in resistance calling presets", () => {
  it("ships Standard, Strict (Clinical), Sensitive (Minor Clone) and Raw / Unfiltered in that order", () => {
    expect(BUILTIN_RESISTANCE_PROFILES.map((p) => [p.id, p.name])).toEqual([
      ["builtin:res-standard", "Standard"],
      ["builtin:res-strict", "Strict (Clinical)"],
      ["builtin:res-sensitive", "Sensitive (Minor Clone)"],
      ["builtin:res-raw", "Raw / Unfiltered"],
    ]);
    expect(BUILTIN_RESISTANCE_PROFILES.every((p) => p.builtIn)).toBe(true);
    expect(BUILTIN_RESISTANCE_PROFILES[0]!.settings).toEqual(DEFAULT_RESISTANCE_SETTINGS);
  });

  it("uses the spec thresholds for each preset", () => {
    const [std, strict, sens, raw] = BUILTIN_RESISTANCE_PROFILES.map((p) => p.settings) as ResistanceFilterSettings[];
    expect(std).toMatchObject({
      minReads: 5,
      minSharePct: 1,
      minLocusReads: 20,
      dropFlags: ["chimera", "cross_talk", "stutter"],
      keepJunction: false,
      overlapResolution: "sum_reads",
      upstreamFsHandling: "artefact",
      structuralVariantHandling: "artefact_status",
      discordanceAction: "flag",
      wsafDivergenceWarn: 0.2,
      pigeonholeMinCis: 0.5,
      profileDenominator: "complete_only",
      cohortScope: "passing_clinical",
      mixedConvention: "carrier",
      categories: ["drug_resistance"],
    });
    expect(strict).toMatchObject({
      minReads: 10,
      minSharePct: 5,
      minLocusReads: 50,
      dropFlags: [
        "chimera",
        "cross_talk",
        "damage",
        "low_confidence",
        "matches_plate_sample",
        "single_read_site",
        "stutter",
      ],
      overlapResolution: "equal_target_weight",
      cohortScope: "passing_clinical",
    });
    expect(sens).toMatchObject({
      minReads: 3,
      minSharePct: 0.5,
      minLocusReads: 10,
      dropFlags: ["chimera", "cross_talk"],
      keepJunction: true,
      cohortScope: "pass_warn_clinical",
    });
    expect(raw).toMatchObject({
      minReads: 0,
      minSharePct: 0,
      minLocusReads: 0,
      dropFlags: [],
      keepJunction: true,
      upstreamFsHandling: "flag",
      cohortScope: "all_clinical",
      categories: ["drug_resistance", "vaccine_antigen", "background"],
    });
  });
});

describe("resistanceSettingsToFilterPolicyJson", () => {
  it("serializes Standard to the Rust FilterPolicy contract", () => {
    expect(JSON.parse(resistanceSettingsToFilterPolicyJson(DEFAULT_RESISTANCE_SETTINGS))).toEqual({
      preset: "default",
      collapse: "core",
      allowed_aln_status: ["ok"],
      drop_flags: ["chimera", "cross_talk", "stutter"],
      min_reads: 5,
      min_share: 0.01,
      min_locus_reads: 20,
      overlap_strategy: "sum_reads",
      upstream_fs_handling: "artefact",
      structural_variant_handling: "artefact_status",
      discordance_action: "flag",
      wsaf_divergence_warn: 0.2,
      pigeonhole_min_cis: 0.5,
      profile_denominator: "complete_only",
      categories: ["drug_resistance"],
    });
  });

  it("is accepted by the strict WASM deserializer for every preset and for every metric cutoff", () => {
    const allMetrics: ResistanceFilterSettings = {
      ...DEFAULT_RESISTANCE_SETTINGS,
      keepJunction: true,
      wsafDivergenceWarn: null,
      pigeonholeMinCis: null,
      minAlnIdentityPct: 95,
      minAlnScore: 100,
      maxLog10Tail: -10,
      maxChimeraScore: 1,
      maxCrosstalkP: 0.001,
      maxPlateMatchPct: 80,
      maxDamageDelta: 0.5,
      maxSingleReadRatio: 2,
      maxStutterRate: 0.2,
    };
    for (const s of [...BUILTIN_RESISTANCE_PROFILES.map((p) => p.settings), allMetrics]) {
      const policy = resistanceSettingsToFilterPolicyJson(s);
      expect(() => project_resistance_tsv(AA_CALLS, policy)).not.toThrow();
      expect(() => project_resistance_bundle_wasm(AA_CALLS, null, null, null, policy, null, null)).not.toThrow();
    }
    const json = JSON.parse(resistanceSettingsToFilterPolicyJson(allMetrics));
    expect(json).toMatchObject({
      allowed_aln_status: ["ok", "junction"],
      wsaf_divergence_warn: null,
      pigeonhole_min_cis: null,
      min_aln_identity: 0.95,
      max_plate_match_frac: 0.8,
      max_stutter_rate: 0.2,
    });
  });

  it("Standard drops the 3-read minority clone that Raw keeps", () => {
    const status = (s: ResistanceFilterSettings) => {
      const out = project_resistance_tsv(AA_CALLS, resistanceSettingsToFilterPolicyJson(s));
      const [header, row] = out.primary_tsv.trim().split("\n");
      return row!.split("\t")[header!.split("\t").indexOf("status")];
    };
    expect(status(DEFAULT_RESISTANCE_SETTINGS)).toBe("WT");
    expect(status(BUILTIN_RESISTANCE_PROFILES[3]!.settings)).toBe("MIXED");
  });

  it("Standard policy filters non-drug_resistance categories natively in WASM", () => {
    const multiCat =
      AA_CALLS +
      "S1\tcsp\tPF3D7_0304600\t318\tR1\th3\tAAA\tGAA\tK\tK\tE\tnonsyn\tfalse\t80\t1.0\tok\t\tnonsyn\n" +
      "S1\tmdr2\tPF3D7_1447900\t492\tR1\th4\tATC\tGTC\tI\tI\tV\tnonsyn\tfalse\t80\t1.0\tok\t\tnonsyn\n";
    const stdTsv = project_resistance_tsv(multiCat, resistanceSettingsToFilterPolicyJson(DEFAULT_RESISTANCE_SETTINGS)).primary_tsv;
    expect(stdTsv).toContain("\tcrt\t");
    expect(stdTsv).not.toContain("\tcsp\t");
    expect(stdTsv).not.toContain("\tmdr2\t");
    const rawTsv = project_resistance_tsv(multiCat, resistanceSettingsToFilterPolicyJson(BUILTIN_RESISTANCE_PROFILES[3]!.settings)).primary_tsv;
    expect(rawTsv).toContain("\tcsp\t");
    expect(rawTsv).toContain("\tmdr2\t");
  });
});

describe("normalizeResistanceSettings", () => {
  it("clamps numbers, floors integer fields and caps minSharePct at 50", () => {
    const n = normalizeResistanceSettings({
      minReads: 4.9,
      minSharePct: 75,
      minLocusReads: -3,
      wsafDivergenceWarn: 4,
      pigeonholeMinCis: -1,
      minAlnIdentityPct: 140,
      maxLog10Tail: 5,
    });
    expect(n).toMatchObject({
      minReads: 4,
      minSharePct: 50,
      minLocusReads: 0,
      wsafDivergenceWarn: 1,
      pigeonholeMinCis: 0,
      minAlnIdentityPct: 100,
      maxLog10Tail: 0,
    });
  });

  it("falls back to Standard for junk and repairs flags, enums and categories", () => {
    const junk = {
      minReads: "lots",
      dropFlags: ["stutter", "bogus", "chimera", "stutter"],
      overlapResolution: "median",
      cohortScope: 7,
      categories: ["background", "nope", "drug_resistance", "background"],
      pigeonholeMinCis: null,
    } as unknown as Partial<ResistanceFilterSettings>;
    expect(normalizeResistanceSettings(junk)).toEqual({
      ...DEFAULT_RESISTANCE_SETTINGS,
      dropFlags: ["chimera", "stutter"],
      categories: ["drug_resistance", "background"],
      pigeonholeMinCis: null,
    });
    expect(normalizeResistanceSettings(null)).toEqual(DEFAULT_RESISTANCE_SETTINGS);
    expect(normalizeResistanceSettings({ dropFlags: [], categories: [] })).toMatchObject({
      dropFlags: [],
      categories: ["drug_resistance"],
    });
  });
});

describe("settings equality, fingerprint and summary", () => {
  it("resistanceCallingEqual ignores aggregation-only edits", () => {
    const agg = { ...DEFAULT_RESISTANCE_SETTINGS, cohortScope: "all_clinical" as const, mixedConvention: "pure_only" as const };
    expect(resistanceCallingEqual(DEFAULT_RESISTANCE_SETTINGS, agg)).toBe(true);
    expect(resistanceSettingsEqual(DEFAULT_RESISTANCE_SETTINGS, agg)).toBe(false);
    expect(resistanceCallingEqual(DEFAULT_RESISTANCE_SETTINGS, { ...DEFAULT_RESISTANCE_SETTINGS, minReads: 6 })).toBe(false);
    expect(
      resistanceCallingEqual(DEFAULT_RESISTANCE_SETTINGS, { ...DEFAULT_RESISTANCE_SETTINGS, maxStutterRate: 0.1 })
    ).toBe(false);
  });

  it("fingerprints settings as 8 hex chars, stable across key order and normalization", () => {
    const fp = fingerprintResistanceSettings(DEFAULT_RESISTANCE_SETTINGS);
    expect(fp).toMatch(/^[0-9a-f]{8}$/);
    const reordered = Object.fromEntries(Object.entries(DEFAULT_RESISTANCE_SETTINGS).reverse()) as unknown as ResistanceFilterSettings;
    expect(fingerprintResistanceSettings(reordered)).toBe(fp);
    expect(
      fingerprintResistanceSettings({ ...DEFAULT_RESISTANCE_SETTINGS, dropFlags: ["stutter", "chimera", "cross_talk"] })
    ).toBe(fp);
    const fps = new Set(BUILTIN_RESISTANCE_PROFILES.map((p) => fingerprintResistanceSettings(p.settings)));
    expect(fps.size).toBe(4);
    expect(fingerprintResistanceSettings({ ...DEFAULT_RESISTANCE_SETTINGS, mixedConvention: "pure_only" })).not.toBe(fp);
  });

  it("summarizes settings in one line", () => {
    expect(summarizeResistanceSettings(DEFAULT_RESISTANCE_SETTINGS)).toBe(
      "≥5 reads · ≥1% · codon ≥20 · −3 flags · sum · passing · carrier"
    );
    expect(summarizeResistanceSettings(BUILTIN_RESISTANCE_PROFILES[3]!.settings)).toBe(
      "no thresholds · +junction · sum · all clinical · carrier · 3 categories"
    );
    expect(
      summarizeResistanceSettings({ ...BUILTIN_RESISTANCE_PROFILES[1]!.settings, maxStutterRate: 0.2, minAlnScore: 50 })
    ).toBe("≥10 reads · ≥5% · codon ≥50 · −7 flags · 2 metric cutoffs · equal weight · passing · carrier");
  });
});
