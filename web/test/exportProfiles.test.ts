import { beforeEach, describe, expect, it } from "vitest";
import {
  BUILTIN_EXPORT_PROFILES,
  DEFAULT_EXPORT_SETTINGS,
  DEFAULT_RESISTANCE_COLUMNS,
  EXPORT_PROFILES_STORAGE_KEY,
  MAD4HATTER_MASKED_UNCOLLAPSED_COLUMNS,
  RESISTANCE_COLUMN_CATALOG,
  buildExportProfileFilename,
  createCustomExportProfile,
  exportSettingsEqual,
  exportSettingsToProjectOptions,
  getAllExportProfiles,
  loadExportProfileStore,
  normalizeExportSettings,
  resolveInitialExportDraft,
  resolveLinkedExportSettings,
  sampleMetaColumnCatalog,
  saveExportProfileStore,
  spliceSampleMetaColumns,
  summarizeExportSettings,
} from "../src/lib/exportProfiles";
import {
  BUILTIN_RESISTANCE_PROFILES,
  DEFAULT_RESISTANCE_SETTINGS,
  exportSettingsToResistanceSettings,
  fingerprintResistanceSettings,
  resistanceSettingsToExportSettings,
} from "../src/lib/resistanceProfiles";

describe("exportProfiles", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
      configurable: true,
    });
  });

  it("exposes honest built-in named exports including MAD4HatTeR resmarker profiles", () => {
    expect(BUILTIN_EXPORT_PROFILES.length).toBe(7);
    expect(BUILTIN_EXPORT_PROFILES.map((p) => p.id)).toEqual([
      "builtin:mad4hatter-core",
      "builtin:mad4hatter-strict",
      "builtin:rich-alleles",
      "builtin:mad4hatter-legacy-trf",
      "builtin:resistance-summary",
      "builtin:mad4hatter-resmarker",
      "builtin:mad4hatter-resmarker-mhap",
    ]);
    for (const p of BUILTIN_EXPORT_PROFILES) {
      expect(p.builtIn).toBe(true);
      expect(p.name).not.toMatch(/moire|dcifer/i);
      expect(exportSettingsEqual(p.settings, normalizeExportSettings(p.settings))).toBe(true);
      const hasMaskedHeader = p.settings.columns.some(
        (c) => (c.header ?? c.source).includes("masked")
      );
      if (p.settings.collapse === "masked") {
        expect(hasMaskedHeader).toBe(true);
      } else {
        expect(hasMaskedHeader).toBe(false);
      }
    }
    const resmarker = BUILTIN_EXPORT_PROFILES.find((p) => p.id === "builtin:mad4hatter-resmarker")!;
    const resmarkerMhap = BUILTIN_EXPORT_PROFILES.find((p) => p.id === "builtin:mad4hatter-resmarker-mhap")!;
    expect(resmarker.settings.dataset).toBe("resistance");
    expect(resmarker.settings.resistanceFormat).toBe("resmarker");
    expect(resmarkerMhap.settings.dataset).toBe("resistance");
    expect(resmarkerMhap.settings.resistanceFormat).toBe("resmarker_mhap");
    expect(buildExportProfileFilename("Run01", resmarker.name, resmarker.settings, false)).toBe(
      "Run01_resmarker_table.txt"
    );
    expect(buildExportProfileFilename("Run01", resmarkerMhap.name, resmarkerMhap.settings, false)).toBe(
      "Run01_resmarker_microhaplotype_table.txt"
    );
  });

  it("includes v2 resistance columns (no_call_reason, concordance, target_breakdown, artefact_reads) in catalog", () => {
    const sources = new Set(RESISTANCE_COLUMN_CATALOG.map((c) => c.source));
    for (const col of [
      "no_call_reason",
      "concordance",
      "target_breakdown",
      "artefact_reads",
      "max_delta_wsaf",
      "category",
      "group",
      "tier",
      "pre_filter_reads",
      "plasmodb_id",
      "concordant",
    ]) {
      expect(sources.has(col)).toBe(true);
    }
    const defaultSources = DEFAULT_RESISTANCE_COLUMNS.map((c) => c.source);
    expect(defaultSources).toContain("no_call_reason");
    expect(defaultSources).toContain("concordance");
    expect(defaultSources).toContain("target_breakdown");
  });

  it("migrates twain-export-profiles-v3 stores cleanly to v4 with defaults for new resistance fields", () => {
    expect(EXPORT_PROFILES_STORAGE_KEY).toBe("twain-export-profiles-v4");
    const v3Payload = {
      activeProfileId: "custom:old-res",
      customProfiles: [
        {
          id: "custom:old-res",
          name: "Legacy Resistance Export",
          description: "Saved under v3",
          settings: {
            dataset: "resistance",
            collapse: "core",
            granularity: "collapsed",
            maskTandemRepeats: true,
            homopolymerThreshold: 5,
            columns: [{ source: "sample" }, { source: "gene" }, { source: "genotype" }, { source: "concordant" }],
            dropFlags: ["chimera", "cross_talk", "stutter"],
            minReads: 8,
            minSharePct: 75, // v3 allowed > 50; v4 clamps resistance to 50
            minLocusReads: 30,
            keepJunction: true,
            keepLowScore: false,
            dropUncollapsedStutter: false,
          },
        },
      ],
    };
    localStorage.setItem("twain-export-profiles-v3", JSON.stringify(v3Payload));

    const loaded = loadExportProfileStore();
    expect(loaded.activeProfileId).toBe("custom:old-res");
    expect(loaded.customProfiles).toHaveLength(1);
    const migrated = loaded.customProfiles[0]!.settings;
    expect(migrated).toMatchObject({
      dataset: "resistance",
      resistanceFormat: "summary",
      minReads: 8,
      minSharePct: 50,
      minLocusReads: 30,
      keepJunction: true,
      dropFlags: ["chimera", "cross_talk", "stutter"],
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
      resistanceLink: null,
    });
    expect(migrated.columns.map((c) => c.source)).toEqual(["sample", "gene", "genotype", "concordant"]);

    saveExportProfileStore(loaded);
    expect(localStorage.getItem("twain-export-profiles-v4")).toBeTruthy();
  });

  it("preserves quantitative metric thresholds and resistance calling options on resistance exports", () => {
    const norm = normalizeExportSettings({
      dataset: "resistance",
      resistanceFormat: "allele_prev",
      minReads: 5,
      minSharePct: 2,
      minLocusReads: 25,
      dropFlags: ["chimera", "stutter"],
      overlapResolution: "equal_target_weight",
      upstreamFsHandling: "no_call",
      structuralVariantHandling: "no_call",
      discordanceAction: "no_call",
      wsafDivergenceWarn: null,
      pigeonholeMinCis: 0.25,
      profileDenominator: "all_resolved",
      cohortScope: "pass_warn_clinical",
      mixedConvention: "pure_only",
      categories: ["drug_resistance", "vaccine_antigen"],
      minAlnIdentityPct: 92,
      minAlnScore: 80,
      maxLog10Tail: -15,
      maxChimeraScore: 0.5,
      maxCrosstalkP: 0.002,
      maxPlateMatchPct: 75,
      maxDamageDelta: 0.4,
      maxSingleReadRatio: 1.5,
      maxStutterRate: 0.01,
      resistanceLink: { profileId: "builtin:res-strict", profileName: "Strict (Clinical)" },
    });

    expect(norm.minAlnIdentityPct).toBe(92);
    expect(norm.minAlnScore).toBe(80);
    expect(norm.maxLog10Tail).toBe(-15);
    expect(norm.maxChimeraScore).toBe(0.5);
    expect(norm.maxCrosstalkP).toBe(0.002);
    expect(norm.maxPlateMatchPct).toBe(75);
    expect(norm.maxDamageDelta).toBe(0.4);
    expect(norm.maxSingleReadRatio).toBe(1.5);
    expect(norm.maxStutterRate).toBe(0.01);
    expect(norm.overlapResolution).toBe("equal_target_weight");
    expect(norm.upstreamFsHandling).toBe("no_call");
    expect(norm.structuralVariantHandling).toBe("no_call");
    expect(norm.discordanceAction).toBe("no_call");
    expect(norm.wsafDivergenceWarn).toBeNull();
    expect(norm.pigeonholeMinCis).toBe(0.25);
    expect(norm.profileDenominator).toBe("all_resolved");
    expect(norm.cohortScope).toBe("pass_warn_clinical");
    expect(norm.mixedConvention).toBe("pure_only");
    expect(norm.categories).toEqual(["drug_resistance", "vaccine_antigen"]);
    expect(norm.resistanceLink).toEqual({ profileId: "builtin:res-strict", profileName: "Strict (Clinical)" });

    const opts = exportSettingsToProjectOptions(norm);
    expect(opts).toMatchObject({
      dataset: "resistance",
      resistanceFormat: "allele_prev",
      overlapResolution: "equal_target_weight",
      upstreamFsHandling: "no_call",
      structuralVariantHandling: "no_call",
      discordanceAction: "no_call",
      wsafDivergenceWarn: null,
      pigeonholeMinCis: 0.25,
      profileDenominator: "all_resolved",
      categories: ["drug_resistance", "vaccine_antigen"],
      minAlnIdentity: 0.92,
      minAlnScore: 80,
      maxLog10Tail: -15,
      maxChimeraScore: 0.5,
      maxCrosstalkP: 0.002,
      maxPlateMatchFrac: 0.75,
      maxDamageDelta: 0.4,
      maxSingleReadRatio: 1.5,
      maxStutterRate: 0.01,
    });
  });

  it("includes filename fingerprint and format-specific names for resistance exports", () => {
    const fp = fingerprintResistanceSettings(DEFAULT_RESISTANCE_SETTINGS);
    const base = normalizeExportSettings(resistanceSettingsToExportSettings(DEFAULT_RESISTANCE_SETTINGS));

    expect(buildExportProfileFilename("Run01", "Standard", base, false)).toBe("Run01_resistance_summary.tsv");
    expect(buildExportProfileFilename("Run01", "Standard", base, true, fp)).toBe(
      `Run01_resistance_summary_standard_${fp}.tsv`
    );
    expect(
      buildExportProfileFilename("Run01", "Strict", { ...base, resistanceFormat: "allele_prev" }, true, fp)
    ).toBe(`Run01_resistance_allele_prevalence_strict_${fp}.tsv`);
    expect(
      buildExportProfileFilename("Run01", "Standard", { ...base, resistanceFormat: "haplotype_prev" }, false)
    ).toBe("Run01_resistance_haplotype_prevalence.tsv");
    expect(buildExportProfileFilename("Run01", "Standard", { ...base, resistanceFormat: "matrix" }, false)).toBe(
      "Run01_resistance_genotype_matrix.tsv"
    );
    expect(buildExportProfileFilename("Run01", "Custom", { ...base, resistanceFormat: "resmarker" }, true, fp)).toBe(
      `Run01_resmarker_table_custom_${fp}.txt`
    );
    expect(
      buildExportProfileFilename("Run01", "Custom", { ...base, resistanceFormat: "resmarker_mhap" }, true, fp)
    ).toBe(`Run01_resmarker_microhaplotype_table_custom_${fp}.txt`);
  });

  it("resolves linked resistance profiles to live settings and falls back to snapshot when deleted", () => {
    const strict = BUILTIN_RESISTANCE_PROFILES[1]!;
    const linked = normalizeExportSettings({
      ...resistanceSettingsToExportSettings(DEFAULT_RESISTANCE_SETTINGS),
      columns: [{ source: "sample" }, { source: "genotype" }],
      resistanceFormat: "summary",
      resistanceLink: { profileId: strict.id, profileName: strict.name },
    });

    const live = resolveLinkedExportSettings(linked, BUILTIN_RESISTANCE_PROFILES);
    expect(live.orphaned).toBe(false);
    expect(live.linkedProfile?.id).toBe(strict.id);
    expect(live.settings.minReads).toBe(strict.settings.minReads);
    expect(live.settings.overlapResolution).toBe("equal_target_weight");
    // Export Studio keeps its own column selection and output format
    expect(live.settings.columns).toEqual([{ source: "sample" }, { source: "genotype" }]);

    const deleted = resolveLinkedExportSettings(
      normalizeExportSettings({
        ...resistanceSettingsToExportSettings({ ...DEFAULT_RESISTANCE_SETTINGS, minReads: 17 }),
        resistanceLink: { profileId: "res_deleted", profileName: "Old Lab" },
      }),
      BUILTIN_RESISTANCE_PROFILES
    );
    expect(deleted.orphaned).toBe(true);
    expect(deleted.linkedProfile).toBeNull();
    expect(deleted.settings.minReads).toBe(17);
  });

  it("supports optional meta:<key> sample-attribute columns and splices them onto per-sample TSVs", () => {
    const sampleMeta = {
      S1: { sample: "S1", attributes: { site: "Kisumu", arm: "AL" } },
      S2: { sample: "S2", attributes: { site: "Mombasa" } },
    };
    const metaCols = sampleMetaColumnCatalog(sampleMeta);
    expect(metaCols.map((c) => c.source)).toEqual(["meta:arm", "meta:site"]);
    expect(metaCols.every((c) => c.group === "Sample Metadata")).toBe(true);

    const norm = normalizeExportSettings({
      dataset: "resistance",
      columns: [
        { source: "sample" },
        { source: "meta:site", header: "study_site" },
        { source: "genotype" },
        { source: "meta:arm" },
      ],
    });
    expect(norm.columns).toEqual([
      { source: "sample" },
      { source: "meta:site", header: "study_site" },
      { source: "genotype" },
      { source: "meta:arm" },
    ]);

    const rustTsv = "sample\tgenotype\nS1\tK76T\nS2\tK76\n";
    const spliced = spliceSampleMetaColumns(rustTsv, norm.columns, sampleMeta);
    expect(spliced).toBe("sample\tstudy_site\tgenotype\tmeta:arm\nS1\tKisumu\tK76T\tAL\nS2\tMombasa\tK76\t\n");

    // Works even when `sample` is omitted from final columns (injected temporarily for join).
    const noSampleCols = [
      { source: "meta:site", header: "site" },
      { source: "genotype" },
    ];
    const splicedNoSample = spliceSampleMetaColumns(rustTsv, noSampleCols, sampleMeta, 0);
    expect(splicedNoSample).toBe("site\tgenotype\nKisumu\tK76T\nMombasa\tK76\n");
  });

  it("round-trips resistance settings losslessly through normalizeExportSettings", () => {
    const custom = {
      ...DEFAULT_RESISTANCE_SETTINGS,
      minReads: 7,
      minSharePct: 3.5,
      minLocusReads: 40,
      overlapResolution: "max_depth_target" as const,
      upstreamFsHandling: "no_call" as const,
      structuralVariantHandling: "no_call" as const,
      discordanceAction: "no_call" as const,
      wsafDivergenceWarn: 0.15,
      pigeonholeMinCis: null,
      profileDenominator: "all_resolved" as const,
      maxLog10Tail: -12,
      cohortScope: "pass_warn_clinical" as const,
      mixedConvention: "exclude_mixed" as const,
      categories: ["drug_resistance" as const, "background" as const],
    };
    const asExport = normalizeExportSettings(resistanceSettingsToExportSettings(custom));
    expect(exportSettingsToResistanceSettings(asExport)).toEqual(custom);
  });

  it("opens Export Studio cleanly on aa_calls-only runs and in Linked mode when seeded from Resistance tab", () => {
    // aa_calls-only run (`!hasRichOutputs && hasAaCalls`) switches away from allele initialProfileId
    const aaOnly = resolveInitialExportDraft({
      profiles: BUILTIN_EXPORT_PROFILES,
      initialProfileId: "builtin:mad4hatter-core",
      hasRichOutputs: false,
      hasAaCalls: true,
      resistanceProfiles: BUILTIN_RESISTANCE_PROFILES,
    });
    expect(aaOnly.profile.id).toBe("builtin:resistance-summary");
    expect(aaOnly.settings.dataset).toBe("resistance");

    // Seeded from Resistance tab with unsaved modified edits -> opens in Linked mode with edits preserved
    const modifiedSettings = { ...DEFAULT_RESISTANCE_SETTINGS, minReads: 12, overlapResolution: "max_depth_target" as const };
    const seeded = resolveInitialExportDraft({
      profiles: BUILTIN_EXPORT_PROFILES,
      initialProfileId: "builtin:mad4hatter-core",
      hasRichOutputs: true,
      hasAaCalls: true,
      resistanceProfiles: BUILTIN_RESISTANCE_PROFILES,
      seed: {
        source: "resistance-tab",
        settings: modifiedSettings,
        profileId: "builtin:res-standard",
        profileName: "Standard",
        modified: true,
        scope: "run",
      },
    });
    expect(seeded.profile.id).toBe("builtin:resistance-summary");
    expect(seeded.settings.dataset).toBe("resistance");
    expect(seeded.settings.minReads).toBe(12);
    expect(seeded.settings.overlapResolution).toBe("max_depth_target");
    expect(seeded.settings.resistanceLink).toEqual({
      profileId: "builtin:res-standard",
      profileName: "Standard",
    });
  });

  it("normalizes columns, unknown flags, quantitative bounds, and migrates legacy compat/dcifer profiles", () => {
    const norm = normalizeExportSettings({
      format: "dcifer",
      collapse: "compat",
      dropFlags: ["stutter", "not_a_real_flag", "chimera", "chimera"],
      minReads: -5,
      minSharePct: 140,
      minLocusReads: 50.9,
      minAlnIdentityPct: 120,
      maxLog10Tail: 5,
      maxCrosstalkP: 0.05,
      maxPlateMatchPct: 75,
      keepJunction: true,
    });
    expect(norm.dataset).toBe("alleles");
    expect(norm.collapse).toBe("masked");
    expect(norm.columns.map((c) => c.header ?? c.source)).toEqual(["sampleID", "locus", "allele", "reads"]);
    expect(norm.dropFlags).toEqual(["chimera", "stutter"]);
    expect(norm.minReads).toBe(0);
    expect(norm.minSharePct).toBe(100);
    expect(norm.minLocusReads).toBe(50);
    expect(norm.minAlnIdentityPct).toBe(100);
    expect(norm.maxLog10Tail).toBe(0);
    expect(norm.maxCrosstalkP).toBe(0.05);
    expect(norm.maxPlateMatchPct).toBe(75);
    expect(norm.keepJunction).toBe(true);
  });

  it("persists and reloads custom named exports with composable masking & metric thresholds", () => {
    const custom = createCustomExportProfile(
      "Lab Strict Masked",
      {
        ...DEFAULT_EXPORT_SETTINGS,
        dataset: "alleles",
        collapse: "masked",
        granularity: "uncollapsed",
        maskTandemRepeats: true,
        homopolymerThreshold: 6,
        columns: MAD4HATTER_MASKED_UNCOLLAPSED_COLUMNS.map((c) => ({ ...c })),
        dropFlags: ["chimera", "stutter"],
        minReads: 15,
        minSharePct: 2,
        minLocusReads: 100,
        minAlnIdentityPct: 90,
        maxLog10Tail: -12,
        maxCrosstalkP: 0.005,
        maxPlateMatchPct: 70,
      },
      "High-stringency masked table"
    );

    saveExportProfileStore({ activeProfileId: custom.id, customProfiles: [custom] });
    const loaded = loadExportProfileStore();
    expect(loaded.activeProfileId).toBe(custom.id);
    expect(loaded.customProfiles).toHaveLength(1);
    expect(loaded.customProfiles[0]?.name).toBe("Lab Strict Masked");
    expect(loaded.customProfiles[0]?.settings.granularity).toBe("uncollapsed");
    expect(loaded.customProfiles[0]?.settings.homopolymerThreshold).toBe(6);
    expect(getAllExportProfiles(loaded)[0]?.id).toBe(custom.id);

    const projOpts = exportSettingsToProjectOptions(loaded.customProfiles[0]!.settings);
    expect(projOpts.collapse).toBe("masked");
    expect(projOpts.maskTandemRepeats).toBe(true);
    expect(projOpts.homopolymerThreshold).toBe(6);
    expect(projOpts.minReads).toBe(15);
    expect(projOpts.minShare).toBeCloseTo(0.02);
    expect(projOpts.minLocusReads).toBe(100);
    expect(projOpts.minAlnIdentity).toBeCloseTo(0.9);
    expect(projOpts.maxLog10Tail).toBe(-12);
    expect(projOpts.maxCrosstalkP).toBe(0.005);
    expect(projOpts.maxPlateMatchFrac).toBeCloseTo(0.7);
    expect(projOpts.columns?.map((c) => c.header ?? c.source)).toEqual([
      "sample_name",
      "target_name",
      "asv",
      "pseudocigar_unmasked",
      "asv_masked",
      "pseudocigar_masked",
      "reads",
      "pool",
    ]);

    expect(
      buildExportProfileFilename("Run01", custom.name, custom.settings, true)
    ).toBe("Run01_allele_data_lab_strict_masked.txt");
    expect(summarizeExportSettings(custom.settings)).toContain("Masked (TRF+HP>6)");
    expect(summarizeExportSettings(custom.settings)).toContain("4 metric cutoffs");

    expect(
      normalizeExportSettings({ dataset: "alleles", collapse: "exact", granularity: "uncollapsed" }).granularity
    ).toBe("collapsed");

    // Switching away from Masked replaces masked-only columns and migrates legacy raw_asv -> asv.
    const downgraded = normalizeExportSettings({
      dataset: "alleles",
      collapse: "core",
      homopolymerThreshold: 0, // <= 0 must disable HP masking (null), never clamp to 1!
      keepLowScore: true,
      columns: [
        { source: "sample" },
        { source: "raw_asv" },
        { source: "asv_masked" },
        { source: "pseudocigar_masked" },
      ],
    });
    expect(downgraded.columns.map((c) => c.source)).toEqual(["sample", "asv", "core_asv", "core_pseudocigar"]);
    expect(downgraded.homopolymerThreshold).toBeNull();
    const downgradedOpts = exportSettingsToProjectOptions(downgraded);
    expect(downgradedOpts.allowedAlnStatus).toContain("low_score");
    expect(downgradedOpts.preset).toBeUndefined();
  });
});
