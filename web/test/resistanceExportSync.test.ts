import { describe, expect, it } from "vitest";
import { BUILTIN_EXPORT_PROFILES, DEFAULT_EXPORT_SETTINGS, KNOWN_CALLER_FLAGS } from "../src/lib/exportProfiles";
import {
  BUILTIN_RESISTANCE_PROFILES,
  COHORT_SCOPES,
  DISCORDANCE_ACTIONS,
  MARKER_CATEGORIES,
  MIXED_CONVENTIONS,
  OVERLAP_RESOLUTIONS,
  PROFILE_DENOMINATORS,
  STRUCTURAL_VARIANT_HANDLINGS,
  UPSTREAM_FS_HANDLINGS,
  exportSettingsToResistanceSettings,
  normalizeResistanceSettings,
  resistanceSettingsToExportSettings,
  type ResistanceFilterSettings,
} from "../src/lib/resistanceProfiles";

/** Deterministic PRNG (mulberry32) so the property test is reproducible. */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomSettings(r: () => number): ResistanceFilterSettings {
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const maybe = (x: number) => (r() < 0.4 ? null : x);
  return {
    minReads: Math.floor(r() * 2_000_000) - 10,
    minSharePct: r() * 80 - 5,
    minLocusReads: Math.floor(r() * 500),
    dropFlags: KNOWN_CALLER_FLAGS.filter(() => r() < 0.5),
    keepJunction: r() < 0.5,
    overlapResolution: pick(OVERLAP_RESOLUTIONS),
    upstreamFsHandling: pick(UPSTREAM_FS_HANDLINGS),
    structuralVariantHandling: pick(STRUCTURAL_VARIANT_HANDLINGS),
    discordanceAction: pick(DISCORDANCE_ACTIONS),
    wsafDivergenceWarn: maybe(r() * 1.2),
    pigeonholeMinCis: maybe(r()),
    profileDenominator: pick(PROFILE_DENOMINATORS),
    minAlnIdentityPct: maybe(r() * 120),
    minAlnScore: maybe(r() * 500),
    maxLog10Tail: maybe(-r() * 30),
    maxChimeraScore: maybe(r() * 5),
    maxCrosstalkP: maybe(r()),
    maxPlateMatchPct: maybe(r() * 100),
    maxDamageDelta: maybe(r() * 3),
    maxSingleReadRatio: maybe(r() * 5),
    maxStutterRate: maybe(r()),
    cohortScope: pick(COHORT_SCOPES),
    mixedConvention: pick(MIXED_CONVENTIONS),
    categories: MARKER_CATEGORIES.filter(() => r() < 0.5),
  };
}

const RES_BASE = BUILTIN_EXPORT_PROFILES.find((p) => p.id === "builtin:resistance-summary")!.settings;

describe("Export Studio conversion", () => {
  it("round-trips any settings losslessly (property test)", () => {
    const r = rng(42);
    const bases = [RES_BASE, { ...RES_BASE, columns: [{ source: "sample" }, { source: "status", header: "call" }] }, DEFAULT_EXPORT_SETTINGS];
    for (let i = 0; i < 300; i++) {
      const rs = randomSettings(r);
      const base = bases[i % bases.length]!;
      expect(exportSettingsToResistanceSettings(resistanceSettingsToExportSettings(rs, base))).toEqual(
        normalizeResistanceSettings(rs)
      );
    }
    for (const p of BUILTIN_RESISTANCE_PROFILES) {
      expect(exportSettingsToResistanceSettings(resistanceSettingsToExportSettings(p.settings))).toEqual(p.settings);
    }
  });

  it("forces the resistance dataset, keeps resistance columns from the base and maps shared fields 1:1", () => {
    const strict = BUILTIN_RESISTANCE_PROFILES[1]!.settings;
    const cols = [{ source: "sample" }, { source: "status", header: "call" }];
    const es = resistanceSettingsToExportSettings({ ...strict, maxStutterRate: 0.3 }, { ...RES_BASE, columns: cols });
    expect(es).toMatchObject({
      dataset: "resistance",
      collapse: "core",
      columns: cols,
      minReads: 10,
      minSharePct: 5,
      minLocusReads: 50,
      dropFlags: strict.dropFlags,
      keepJunction: false,
      keepLowScore: false,
      maxStutterRate: 0.3,
      overlapResolution: "equal_target_weight",
      cohortScope: "passing_clinical",
      categories: ["drug_resistance"],
    });
    // An allele base gets the default resistance columns instead of allele columns.
    expect(resistanceSettingsToExportSettings(strict, DEFAULT_EXPORT_SETTINGS).columns).toEqual(RES_BASE.columns);
  });

  it("reads a plain v3 resistance export profile with Standard defaults for the new fields", () => {
    const rs = exportSettingsToResistanceSettings({ ...RES_BASE, minReads: 4, minSharePct: 70 });
    expect(rs).toMatchObject({ minReads: 4, minSharePct: 50, overlapResolution: "sum_reads", cohortScope: "passing_clinical" });
  });
});
