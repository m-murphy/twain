import { describe, expect, it } from "vitest";
import { EMBEDDED_MARKERS_TSV } from "../src/panels/embeddedData";
import { getControlStrain, RESISTANCE_CATALOG, validateResistanceCatalog } from "../src/panels/resistanceCatalog";

describe("embedded clinical resistance catalog", () => {
  it("validates cleanly against EMBEDDED_MARKERS_TSV and resolves control strain aliases", () => {
    expect(RESISTANCE_CATALOG.catalog_version).toBe(2);
    expect(RESISTANCE_CATALOG.markers_schema_version).toBe(2);
    expect(() => validateResistanceCatalog(RESISTANCE_CATALOG, EMBEDDED_MARKERS_TSV)).not.toThrow();
    expect(getControlStrain("v1s")?.strain).toBe("V1/S");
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
