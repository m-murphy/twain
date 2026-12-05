import { describe, expect, it } from "vitest";
import { BUILTIN_EXPORT_PROFILES, DEFAULT_EXPORT_SETTINGS, KNOWN_CALLER_FLAGS } from "../src/lib/exportProfiles";
import {
  BUILTIN_RESISTANCE_PROFILES,
  COHORT_SCOPES,
  DEFAULT_RESISTANCE_SETTINGS,
  DISCORDANCE_ACTIONS,
  MARKER_CATEGORIES,
  MIXED_CONVENTIONS,
  OVERLAP_RESOLUTIONS,
  PROFILE_DENOMINATORS,
  RESISTANCE_PROFILES_STORAGE_KEY,
  STRUCTURAL_VARIANT_HANDLINGS,
  UPSTREAM_FS_HANDLINGS,
  clearRunOverride,
  deleteResistanceProfile,
  duplicateResistanceProfile,
  emptyResistanceProfileStore,
  exportSettingsToResistanceSettings,
  fingerprintResistanceSettings,
  getAllResistanceProfiles,
  loadResistanceProfileStore,
  normalizeResistanceSettings,
  pruneRunOverrides,
  renameResistanceProfile,
  resetResistanceProfile,
  resistanceCallingEqual,
  resistanceSettingsEqual,
  resistanceSettingsToBundlePolicyJson,
  resistanceSettingsToExportSettings,
  resistanceSettingsToFilterPolicyJson,
  resolveRunResistance,
  runsPinnedToProfile,
  saveResistanceProfile,
  saveResistanceProfileAsNew,
  saveResistanceProfileStore,
  selectResistanceProfile,
  setDefaultResistanceProfile,
  summarizeResistanceSettings,
  updateResistanceSettings,
  type ResistanceFilterSettings,
  type ResistanceProfileStore,
} from "../src/lib/resistanceProfiles";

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

const STRICT = BUILTIN_RESISTANCE_PROFILES[1]!;
const DEFAULT = { scope: "default" } as const;
const run = (runId: string) => ({ scope: "run", runId }) as const;

function memoryStorage(init: Record<string, string> = {}) {
  const data = new Map(Object.entries(init));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    data,
  };
}

function withLab(): ResistanceProfileStore {
  return saveResistanceProfileAsNew(
    updateResistanceSettings(emptyResistanceProfileStore(), DEFAULT, { minReads: 8 }),
    DEFAULT,
    "Lab",
    { id: "res_lab", now: 1000 }
  );
}

describe("resistance profile store persistence", () => {
  it("starts on Standard with no custom profiles, working copy or overrides", () => {
    const store = loadResistanceProfileStore(memoryStorage());
    expect(store).toEqual(emptyResistanceProfileStore());
    expect(store.version).toBe(1);
    const r = resolveRunResistance(store, "run1");
    expect(r).toMatchObject({ scope: "default", modified: false, orphaned: false });
    expect(r.profile.id).toBe("builtin:res-standard");
    expect(r.settings).toEqual(DEFAULT_RESISTANCE_SETTINGS);
  });

  it("round-trips through storage under twain-resistance-profiles-v1", () => {
    const storage = memoryStorage();
    const store = selectResistanceProfile(withLab(), run("r1"), STRICT.id);
    saveResistanceProfileStore(store, storage);
    expect([...storage.data.keys()]).toEqual([RESISTANCE_PROFILES_STORAGE_KEY]);
    expect(RESISTANCE_PROFILES_STORAGE_KEY).toBe("twain-resistance-profiles-v1");
    expect(loadResistanceProfileStore(storage)).toEqual(store);
  });

  it("recovers from corrupt storage", () => {
    expect(loadResistanceProfileStore(memoryStorage({ [RESISTANCE_PROFILES_STORAGE_KEY]: "{not json" }))).toEqual(
      emptyResistanceProfileStore()
    );
    const messy = {
      version: 1,
      defaultProfileId: "res_gone",
      customProfiles: [
        { id: "res_a", name: "  A  ", settings: { minSharePct: 99, dropFlags: ["bogus"] } },
        { id: "builtin:res-strict", name: "spoof", settings: {} },
        { id: "res_b", name: "   ", settings: {} },
        null,
        { id: "res_a", name: "dup", settings: {} },
      ],
      workingSettings: { minReads: -5 },
      runOverrides: {
        good: { profileId: "res_a", profileName: "A", settings: { minReads: 2 } },
        bad1: { profileId: 4 },
        bad2: "x",
      },
    };
    const store = loadResistanceProfileStore(
      memoryStorage({ [RESISTANCE_PROFILES_STORAGE_KEY]: JSON.stringify(messy) })
    );
    expect(store.defaultProfileId).toBe("builtin:res-standard");
    expect(store.customProfiles.map((p) => [p.id, p.name])).toEqual([["res_a", "A"]]);
    expect(store.customProfiles[0]!.settings).toMatchObject({ minSharePct: 50, dropFlags: [] });
    expect(store.workingSettings).toMatchObject({ minReads: 0 });
    expect(Object.keys(store.runOverrides)).toEqual(["good"]);
    expect(store.runOverrides.good!.settings.minReads).toBe(2);
  });
});

describe("explicit working copy", () => {
  it("edits to a built-in land in the working copy and Reset drops them", () => {
    const edited = updateResistanceSettings(emptyResistanceProfileStore(), DEFAULT, { minReads: 9 });
    const r = resolveRunResistance(edited, null);
    expect(r).toMatchObject({ modified: true, scope: "default" });
    expect(r.settings.minReads).toBe(9);
    expect(BUILTIN_RESISTANCE_PROFILES[0]!.settings.minReads).toBe(5);
    expect(saveResistanceProfile(edited, DEFAULT)).toBe(edited);
    const reset = resetResistanceProfile(edited, DEFAULT);
    expect(reset.workingSettings).toBeNull();
    expect(resolveRunResistance(reset, null).modified).toBe(false);
  });

  it("editing back to the saved values clears the modified state", () => {
    const edited = updateResistanceSettings(emptyResistanceProfileStore(), DEFAULT, { minReads: 9 });
    const back = updateResistanceSettings(edited, DEFAULT, { minReads: 5 });
    expect(back.workingSettings).toBeNull();
  });

  it("edits never mutate a saved custom profile until Save", () => {
    const lab = withLab();
    expect(lab.defaultProfileId).toBe("res_lab");
    expect(lab.workingSettings).toBeNull();
    const edited = updateResistanceSettings(lab, DEFAULT, { minSharePct: 3 });
    expect(edited.customProfiles[0]!.settings.minSharePct).toBe(1);
    expect(lab.customProfiles[0]!.settings.minSharePct).toBe(1);
    expect(resolveRunResistance(edited, "r").modified).toBe(true);

    const saved = saveResistanceProfile(edited, DEFAULT, { now: 2000 });
    expect(saved.customProfiles[0]).toMatchObject({ updatedAt: 2000, settings: { minReads: 8, minSharePct: 3 } });
    expect(saved.workingSettings).toBeNull();
    expect(resolveRunResistance(saved, "r").modified).toBe(false);
  });

  it("switching profiles discards the working copy", () => {
    const edited = updateResistanceSettings(emptyResistanceProfileStore(), DEFAULT, { minReads: 9 });
    const switched = selectResistanceProfile(edited, DEFAULT, STRICT.id);
    expect(switched.workingSettings).toBeNull();
    expect(resolveRunResistance(switched, null).settings).toEqual(STRICT.settings);
  });
});

describe("custom profile CRUD", () => {
  it("rename, duplicate, set default and delete", () => {
    let s = withLab();
    s = renameResistanceProfile(s, "res_lab", "  Lab v2 ");
    expect(s.customProfiles[0]!.name).toBe("Lab v2");
    expect(renameResistanceProfile(s, STRICT.id, "nope")).toBe(s);
    expect(renameResistanceProfile(s, "res_lab", "   ")).toBe(s);

    s = duplicateResistanceProfile(s, DEFAULT, STRICT.id, { id: "res_copy", now: 5 });
    expect(s.customProfiles.map((p) => p.name)).toEqual(["Lab v2", "Strict (Clinical) copy"]);
    expect(s.defaultProfileId).toBe("res_copy");
    expect(s.customProfiles[1]!.settings).toEqual(STRICT.settings);
    expect(getAllResistanceProfiles(s).map((p) => p.id)).toEqual([
      ...BUILTIN_RESISTANCE_PROFILES.map((p) => p.id),
      "res_lab",
      "res_copy",
    ]);

    s = setDefaultResistanceProfile(s, "res_lab");
    expect(s.defaultProfileId).toBe("res_lab");
    expect(deleteResistanceProfile(s, STRICT.id)).toBe(s);
    s = deleteResistanceProfile(s, "res_lab");
    expect(s.defaultProfileId).toBe("builtin:res-standard");
    expect(s.customProfiles.map((p) => p.id)).toEqual(["res_copy"]);
  });

  it("generates res_* ids for new profiles", () => {
    const s = saveResistanceProfileAsNew(emptyResistanceProfileStore(), DEFAULT, "X");
    expect(s.customProfiles[0]!.id).toMatch(/^res_[0-9a-z]+_[0-9a-z]{4}$/);
  });

  it("allows saving explicit settings from Export Studio as a new resistance profile", () => {
    const customSettings = { ...DEFAULT_RESISTANCE_SETTINGS, minReads: 14, overlapResolution: "max_depth_target" as const };
    const s = saveResistanceProfileAsNew(emptyResistanceProfileStore(), DEFAULT, "From Export Studio", {
      id: "res_from_export",
      settings: customSettings,
    });
    expect(s.defaultProfileId).toBe("res_from_export");
    expect(s.customProfiles[0]!.name).toBe("From Export Studio");
    expect(s.customProfiles[0]!.settings).toEqual(customSettings);
  });
});

describe("per-run pinned overrides", () => {
  it("pins a run to a profile without changing the default", () => {
    const s = selectResistanceProfile(emptyResistanceProfileStore(), run("trial"), STRICT.id);
    expect(s.defaultProfileId).toBe("builtin:res-standard");
    expect(resolveRunResistance(s, "trial")).toMatchObject({ scope: "run", modified: false, profile: { id: STRICT.id } });
    expect(resolveRunResistance(s, "other").scope).toBe("default");
  });

  it("run-scope edits go into the run's snapshot; Reset re-snapshots the live profile", () => {
    let s = updateResistanceSettings(withLab(), run("r1"), { minLocusReads: 99 });
    expect(s.workingSettings).toBeNull();
    expect(s.runOverrides.r1).toMatchObject({ profileId: "res_lab", profileName: "Lab" });
    const r = resolveRunResistance(s, "r1");
    expect(r).toMatchObject({ scope: "run", modified: true, settings: { minReads: 8, minLocusReads: 99 } });
    expect(resolveRunResistance(s, "r2").settings.minLocusReads).toBe(20);

    s = resetResistanceProfile(s, run("r1"));
    expect(resolveRunResistance(s, "r1")).toMatchObject({ scope: "run", modified: false, settings: { minLocusReads: 20 } });
  });

  it("keeps the snapshot when the pinned profile changes or is deleted", () => {
    let s = selectResistanceProfile(withLab(), run("r1"), "res_lab");
    s = saveResistanceProfile(updateResistanceSettings(s, DEFAULT, { minReads: 30 }), DEFAULT);
    expect(resolveRunResistance(s, "r1")).toMatchObject({ settings: { minReads: 8 }, modified: true });

    expect(runsPinnedToProfile(s, "res_lab")).toEqual(["r1"]);
    s = deleteResistanceProfile(s, "res_lab");
    const r = resolveRunResistance(s, "r1");
    expect(r).toMatchObject({ scope: "run", orphaned: true, settings: { minReads: 8 } });
    expect(r.profile).toMatchObject({ id: "res_lab", name: "Lab" });
  });

  it("Save as new in run scope pins the run to the new profile; set default promotes and clears the pin", () => {
    let s = updateResistanceSettings(emptyResistanceProfileStore(), run("r1"), { minReads: 12 });
    s = saveResistanceProfileAsNew(s, run("r1"), "Trial", { id: "res_trial" });
    expect(s.defaultProfileId).toBe("builtin:res-standard");
    expect(resolveRunResistance(s, "r1")).toMatchObject({ modified: false, profile: { id: "res_trial" } });
    s = setDefaultResistanceProfile(s, "res_trial", "r1");
    expect(s.defaultProfileId).toBe("res_trial");
    expect(s.runOverrides.r1).toBeUndefined();
  });

  it("clears and prunes overrides for deleted runs", () => {
    let s = selectResistanceProfile(emptyResistanceProfileStore(), run("a"), STRICT.id);
    s = selectResistanceProfile(s, run("b"), STRICT.id);
    s = selectResistanceProfile(s, run("c"), STRICT.id);
    s = clearRunOverride(s, "a");
    expect(Object.keys(s.runOverrides)).toEqual(["b", "c"]);
    const pruned = pruneRunOverrides(s, ["c", "z"]);
    expect(Object.keys(pruned.runOverrides)).toEqual(["c"]);
    expect(pruneRunOverrides(pruned, ["c"])).toBe(pruned);
  });
});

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
    const cols = [{ source: "sample" }, { source: "status", header: "call" }];
    const es = resistanceSettingsToExportSettings({ ...STRICT.settings, maxStutterRate: 0.3 }, { ...RES_BASE, columns: cols });
    expect(es).toMatchObject({
      dataset: "resistance",
      collapse: "core",
      columns: cols,
      minReads: 10,
      minSharePct: 5,
      minLocusReads: 50,
      dropFlags: STRICT.settings.dropFlags,
      keepJunction: false,
      keepLowScore: false,
      maxStutterRate: 0.3,
      overlapResolution: "equal_target_weight",
      cohortScope: "passing_clinical",
      categories: ["drug_resistance"],
    });
    expect(resistanceSettingsToExportSettings(STRICT.settings, DEFAULT_EXPORT_SETTINGS).columns).toEqual(RES_BASE.columns);
  });
});

describe("resistanceSettingsToBundlePolicyJson (interactive warm bundle)", () => {
  it("ignores profileDenominator and categories so those toggles never re-project", () => {
    const base = resistanceSettingsToBundlePolicyJson(DEFAULT_RESISTANCE_SETTINGS);
    expect(resistanceSettingsToBundlePolicyJson({ ...DEFAULT_RESISTANCE_SETTINGS, profileDenominator: "all_resolved" })).toBe(base);
    expect(resistanceSettingsToBundlePolicyJson({ ...DEFAULT_RESISTANCE_SETTINGS, categories: ["background"] })).toBe(base);
    expect(resistanceSettingsToBundlePolicyJson({ ...DEFAULT_RESISTANCE_SETTINGS, cohortScope: "all_clinical", mixedConvention: "pure_only" })).toBe(base);
    expect(resistanceSettingsToBundlePolicyJson({ ...DEFAULT_RESISTANCE_SETTINGS, minReads: 9 })).not.toBe(base);
  });

  it("stays a complete Rust FilterPolicy payload (default denominator, every category)", () => {
    const p = JSON.parse(resistanceSettingsToBundlePolicyJson({ ...DEFAULT_RESISTANCE_SETTINGS, profileDenominator: "all_resolved" }));
    expect(p.profile_denominator).toBe("complete_only");
    expect(p.categories).toEqual([...MARKER_CATEGORIES]);
    expect(Object.keys(p)).toEqual(Object.keys(JSON.parse(resistanceSettingsToFilterPolicyJson(DEFAULT_RESISTANCE_SETTINGS))));
    // Exports keep the real denominator.
    expect(JSON.parse(resistanceSettingsToFilterPolicyJson({ ...DEFAULT_RESISTANCE_SETTINGS, profileDenominator: "all_resolved" })).profile_denominator).toBe("all_resolved");
  });
});
