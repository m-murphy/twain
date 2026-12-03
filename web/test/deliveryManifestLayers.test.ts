import { describe, expect, it } from "vitest";
import { createCloudStagingHandoff } from "../src/lib/cloud/stagingHandoff";
import { manifestMetadataLayer, sampleSheetUrlLayer } from "../src/lib/cloud/manifestLayers";
import { listSampleSheetProducers } from "../src/sampleSheet/registry";
import { createDeliveryManifestProducer } from "../src/sampleSheet/producers/deliveryManifest";
import { mergeLayers, type SampleSheetLayer } from "../src/lib/sampleSheetMerge";
import type { SampleSheetStagingContext } from "../src/sampleSheet/types";

const sheet = {
  url: "https://b.s3.amazonaws.com/run/plate.tsv?X-Amz-Signature=sekrit",
  displayUrl: "https://b.s3.amazonaws.com/run/plate.tsv",
  fileName: "plate.tsv",
  row: 1,
};

describe("manifest layers", () => {
  it("builds a delivery-manifest layer from metadata rows, limited to staged samples", () => {
    const layer = manifestMetadataLayer(
      [
        { sample: "S1", well: "A1", plate: "P7" },
        { sample: "S2", role: "neg" },
      ],
      "delivery.tsv",
      ["S1"]
    );
    expect(layer).toMatchObject({
      kind: "delivery-manifest",
      label: "delivery.tsv",
      tiedToStaging: true,
      rowOrder: false,
      rows: [{ sample: "S1", well: "A1", plate: "P7" }],
    });
    expect(mergeLayers([layer!], ["S1"]).metaBySample.S1).toMatchObject({ well: "A1", plate: "P7" });
  });

  it("returns null when no staged sample has metadata", () => {
    expect(manifestMetadataLayer([{ sample: "S2", well: "A1" }], "m.tsv", ["S1"])).toBeNull();
  });

  it("turns fetched sheet text into an s3-companion layer with a secret-free source reference", () => {
    const layer = sampleSheetUrlLayer("sample\twell\tdensity\nS1\tB2\t40\n", sheet, []);
    expect(layer).toMatchObject({
      kind: "s3-companion",
      label: "plate.tsv",
      tiedToStaging: true,
      sourceRef: { url: "https://b.s3.amazonaws.com/run/plate.tsv" },
      rows: [{ sample: "S1", well: "B2", density: 40 }],
    });
    expect(JSON.stringify(layer)).not.toContain("sekrit");
  });

  it("returns null for a sheet with no sample rows", () => {
    expect(sampleSheetUrlLayer("", sheet, [])).toBeNull();
  });
});

describe("cloud staging handoff", () => {
  const layer = (id: string): SampleSheetLayer => ({ id, kind: "delivery-manifest", label: id, rows: [], rowOrder: false });

  it("hands layers to the consumer once, for the staging they were set for", () => {
    const h = createCloudStagingHandoff();
    h.set("delivery-manifest", ["S2", "S1"], [layer("a")]);
    expect(h.take("delivery-manifest", ["S1", "S2"]).map((l) => l.id)).toEqual(["a"]);
    expect(h.take("delivery-manifest", ["S1", "S2"])).toEqual([]);
  });

  it("drops layers set for a different staging", () => {
    const h = createCloudStagingHandoff();
    h.set("delivery-manifest", ["S1"], [layer("a")]);
    expect(h.take("delivery-manifest", ["S1", "S9"])).toEqual([]);
    expect(h.take("delivery-manifest", ["S1"])).toEqual([]);
  });

  it("keeps consumers apart and clears", () => {
    const h = createCloudStagingHandoff();
    h.set("delivery-manifest", ["S1"], [layer("a")]);
    h.set("s3-companion", ["S1"], [layer("b")]);
    h.clear("delivery-manifest");
    expect(h.take("delivery-manifest", ["S1"])).toEqual([]);
    expect(h.take("s3-companion", ["S1"]).map((l) => l.id)).toEqual(["b"]);
  });
});

describe("delivery-manifest producer", () => {
  const ctx = (matchSource: string, stagedSampleIds: string[]) => {
    const proposed: SampleSheetLayer[] = [];
    const c: SampleSheetStagingContext = {
      stagedSampleIds,
      pairs: [],
      matchSource,
      proposeLayer: (l) => proposed.push(l),
      signal: new AbortController().signal,
    };
    return { c, proposed };
  };
  const layer: SampleSheetLayer = { id: "m", kind: "delivery-manifest", label: "m.tsv", rows: [{ sample: "S1" }], rowOrder: false };

  it("is discovered from the producers directory", () => {
    expect(listSampleSheetProducers().some((p) => p.kind === "delivery-manifest" && p.onStaged)).toBe(true);
  });

  it("proposes the layers the Cloud storage tab handed off", async () => {
    const h = createCloudStagingHandoff();
    h.set("delivery-manifest", ["S1"], [layer]);
    const { c, proposed } = ctx("cloud", ["S1"]);
    await createDeliveryManifestProducer(h).onStaged!(c);
    expect(proposed).toEqual([layer]);
  });

  it("ignores stagings from other sources and discards the stale handoff", async () => {
    const h = createCloudStagingHandoff();
    h.set("delivery-manifest", ["S1"], [layer]);
    const p = createDeliveryManifestProducer(h);
    const local = ctx("local", ["S1"]);
    await p.onStaged!(local.c);
    expect(local.proposed).toEqual([]);
    const cloud = ctx("cloud", ["S1"]);
    await p.onStaged!(cloud.c);
    expect(cloud.proposed).toEqual([]);
  });
});
