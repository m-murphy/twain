import { describe, expect, it } from "vitest";
import { getStratifiableFields, stratumValue } from "../src/lib/sampleAttributes";
import type { SampleMeta } from "../src/types";

const meta = (sample: string, extra: Partial<SampleMeta> = {}): SampleMeta => ({ sample, ...extra });

describe("stratifiable metadata fields", () => {
  it("offers plate, project and categorical attribute keys with 2–30 distinct values", () => {
    const metas = [
      meta("S1", { plate: "P1", project: "A", attributes: { site: "Kisumu", arm: "AL", id: "x1" } }),
      meta("S2", { plate: "P2", project: "A", attributes: { site: "Busia", arm: "DP", id: "x2" } }),
      meta("S3", { plate: "P2", project: "A", attributes: { site: "Siaya", id: "x3", day: "0" } }),
      meta("S4", { plate: "P1", attributes: { site: "Kisumu", day: "28" } }),
    ];
    // `project` has one value; `id` is unique per sample but still within 2–30 here.
    expect(getStratifiableFields(metas).map((f) => [f.id, f.values, f.coverage])).toEqual([
      ["plate", ["P1", "P2"], 4],
      ["attributes.site", ["Busia", "Kisumu", "Siaya"], 4],
      ["attributes.id", ["x1", "x2", "x3"], 3],
      ["attributes.arm", ["AL", "DP"], 2],
      ["attributes.day", ["0", "28"], 2],
    ]);
  });

  it("drops fields with more than 30 distinct values", () => {
    const metas = Array.from({ length: 31 }, (_, i) => meta(`S${i}`, { attributes: { barcode: `b${i}`, arm: i % 2 ? "AL" : "DP" } }));
    expect(getStratifiableFields(metas).map((f) => f.id)).toEqual(["attributes.arm"]);
  });

  it("returns nothing for a cohort without metadata", () => {
    expect(getStratifiableFields([meta("S1"), meta("S2")])).toEqual([]);
  });

  it("reads a sample's stratum value, undefined when missing", () => {
    const m = meta("S1", { plate: "P1", attributes: { site: "Kisumu" } });
    expect(stratumValue(m, "plate")).toBe("P1");
    expect(stratumValue(m, "attributes.site")).toBe("Kisumu");
    expect(stratumValue(m, "attributes.arm")).toBeUndefined();
    expect(stratumValue(m, "project")).toBeUndefined();
  });
});
