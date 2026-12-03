import { describe, expect, it } from "vitest";
import type { FastqSourceTab } from "../src/sources/sourceTab";
import type { SampleSheetProducer } from "../src/sampleSheet/types";
import type { ExportDestinationPlugin } from "../src/lib/export/destinationRegistry";

/**
 * Every integration ships auto-discovered plug-ins. Equal `order` values make the menus depend on
 * glob order or label tiebreaks, so each directory's plug-ins must have distinct orders and labels.
 */
function defaults<T>(modules: Record<string, { default?: T }>): T[] {
  return Object.values(modules).flatMap((m) => (m.default ? [m.default] : []));
}

function expectDistinct(values: unknown[]): void {
  expect(new Set(values).size).toBe(values.length);
}

describe("auto-discovered plug-ins across integrations", () => {
  it("FASTQ source tabs have unique ids, labels and orders", () => {
    const tabs = defaults<FastqSourceTab>(import.meta.glob("../src/sources/tabs/*.tsx", { eager: true }));
    expect(tabs.map((t) => t.id).sort()).toEqual(["basespace", "cloud", "ena", "gdrive", "local"]);
    expectDistinct(tabs.map((t) => t.label));
    expectDistinct(tabs.map((t) => t.order));
  });

  it("sample-sheet producers have unique kinds, labels and orders", () => {
    const producers = defaults<SampleSheetProducer>(
      import.meta.glob("../src/sampleSheet/producers/*.{ts,tsx}", { eager: true })
    );
    expect(producers.map((p) => p.kind).sort()).toEqual([
      "basespace",
      "delivery-manifest",
      "gsheets",
      "manual-upload",
      "s3-companion",
    ]);
    expectDistinct(producers.map((p) => p.label));
    expectDistinct(producers.map((p) => p.order));
  });

  it("export destinations have unique ids, labels and orders", () => {
    const dests = defaults<ExportDestinationPlugin>(
      import.meta.glob("../src/lib/export/destinations/*.ts", { eager: true })
    );
    expect(dests.map((d) => d.id).sort()).toEqual(["gdrive", "presigned", "s3", "zip"]);
    expectDistinct(dests.map((d) => d.label));
    expectDistinct(dests.map((d) => d.order));
  });

  it("only the destinations with their own transfer dialog opt out of Run Detail's progress panel", () => {
    const dests = defaults<ExportDestinationPlugin>(
      import.meta.glob("../src/lib/export/destinations/*.ts", { eager: true })
    );
    const owning = dests.filter((d) => d.ownsProgressUi).map((d) => d.id);
    expect(owning.sort()).toEqual(["presigned", "s3"]);
  });
});
