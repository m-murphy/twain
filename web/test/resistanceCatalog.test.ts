import { describe, expect, it } from "vitest";
import { EMBEDDED_MARKERS_TSV } from "../src/panels/embeddedData";
import {
  getAlleleMeta,
  getControlStrain,
  getMarkerMeta,
  getProfileDef,
  getWindowDef,
  RESISTANCE_CATALOG,
  validateResistanceCatalog,
} from "../src/panels/resistanceCatalog";

describe("embedded clinical resistance catalog", () => {
  it("validates cleanly against EMBEDDED_MARKERS_TSV", () => {
    expect(RESISTANCE_CATALOG.catalog_version).toBe(2);
    expect(RESISTANCE_CATALOG.markers_schema_version).toBe(2);
    expect(() => validateResistanceCatalog(RESISTANCE_CATALOG, EMBEDDED_MARKERS_TSV)).not.toThrow();
  });

  it("separates csp vaccine epitopes and mdr2/GWAS background codons from drug resistance", () => {
    const csp = RESISTANCE_CATALOG.markers.filter((m) => m.gene === "csp");
    expect(csp).toHaveLength(17);
    expect(csp.every((m) => m.category === "vaccine_antigen" && m.drug_group === "vaccine_csp")).toBe(true);

    const mdr2 = RESISTANCE_CATALOG.markers.filter((m) => m.gene === "mdr2");
    expect(mdr2).toHaveLength(53);
    expect(mdr2.every((m) => m.category === "background")).toBe(true);

    for (const bg of ["fd", "arps10", "pib7", "pph", "PF3D7_1322700"]) {
      const ms = RESISTANCE_CATALOG.markers.filter((m) => m.gene === bg);
      expect(ms.length).toBeGreaterThan(0);
      expect(ms.every((m) => m.category === "background")).toBe(true);
    }
  });

  it("curates dhps:437 baseline, allele-specific k13 WHO tiers, and mdr1 lumefantrine selection", () => {
    const dhps437 = getMarkerMeta("dhps", 437);
    expect(dhps437?.sensitive_aa).toBe("A");
    expect(dhps437?.sensitive_codon).toBe("GCT");
    expect(dhps437?.plasmodb_id).toBe("PF3D7_0810800.1");

    expect(getAlleleMeta("k13", 469, "Y")?.tier).toBe("who_validated");
    expect(getAlleleMeta("k13", 469, "F")?.tier).toBe("who_candidate");
    expect(getAlleleMeta("k13", 578, "S")?.tier).toBe("benign");
    expect(getAlleleMeta("k13", 578, "S")?.direction).toBe("neutral");

    const mdr1N86 = getAlleleMeta("mdr1", 86, "N");
    expect(mdr1N86?.tier).toBe("associated");
    expect(mdr1N86?.drugs).toContain("lumefantrine");
  });

  it("includes curated windows, multi-locus profiles, OR rollups, and 10 canonical control strains", () => {
    for (const wid of [
      "crt_72_76",
      "dhfr_16_51_59",
      "dhfr_51_59",
      "dhfr_108_164",
      "dhps_431_436_437",
      "dhps_436_437",
      "dhps_540_581",
      "dhps_581_613",
      "mdr1_1034_1042",
      "coronin_100_107",
      "ubp1_1525_1528",
    ]) {
      expect(getWindowDef(wid)).toBeDefined();
    }
    expect(getWindowDef("dhps_431_436_437")?.sensitive_haplotype).toBe("ISA");

    for (const pid of [
      "dhfr_triple",
      "dhfr_quadruple",
      "dhps_double",
      "dhps_triple",
      "dhps_west_africa",
      "sp_quintuple",
      "sp_sextuple_581g",
      "sp_sextuple_164l",
      "mdr1_nfd",
      "mdr1_nyd",
      "mdr1_yyy",
      "k13_who_validated_any",
      "k13_who_candidate_any",
      "crt_ppq_any",
    ]) {
      expect(getProfileDef(pid)).toBeDefined();
    }

    for (const strain of ["3D7", "NF54", "Dd2", "W2", "HB3", "7G8", "K1", "V1/S", "GB4", "FCR3"]) {
      expect(getControlStrain(strain)).toBeDefined();
    }
    expect(getControlStrain("v1s")?.strain).toBe("V1/S");
    expect(getControlStrain("3D7")?.expected_markers["dhps:437"]).toBe("G");
    expect(getControlStrain("HB3")?.expected_markers["dhps:437"]).toBe("A");
    expect(getControlStrain("7G8")?.expected_windows["crt_72_76"]).toBe("SVMNT");
  });

  it("rejects broken allele or window references during validation", () => {
    const broken = structuredClone(RESISTANCE_CATALOG);
    broken.alleles.push({
      gene: "k13",
      aa_position: 9999,
      aa: "X",
      tier: "exploratory",
      direction: "neutral",
      drugs: ["artemisinin"],
      source: "test",
    });
    expect(() => validateResistanceCatalog(broken)).toThrow(/unknown marker/i);
  });
});
