import { beforeEach, describe, expect, it } from "vitest";
import {
  BUILTIN_EXPORT_PROFILES,
  buildExportProfileFilename,
  createCustomExportProfile,
  DEFAULT_EXPORT_SETTINGS,
  exportSettingsEqual,
  exportSettingsToProjectOptions,
  getAllExportProfiles,
  loadExportProfileStore,
  MAD4HATTER_MASKED_UNCOLLAPSED_COLUMNS,
  normalizeExportSettings,
  saveExportProfileStore,
  summarizeExportSettings,
} from "../src/lib/exportProfiles";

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

  it("exposes honest built-in named exports where _masked columns only appear when masking is active", () => {
    expect(BUILTIN_EXPORT_PROFILES.length).toBe(5);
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
