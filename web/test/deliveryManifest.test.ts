import { describe, expect, it } from "vitest";
import { DELIVERY_MANIFEST_TEMPLATE_NAME, buildDeliveryManifestTemplate, parseDeliveryManifest, pastedLinkUrls } from "../src/lib/cloud/deliveryManifest";
import { createCloudStagingHandoff } from "../src/lib/cloud/stagingHandoff";
import { manifestMetadataLayer, sampleSheetUrlLayer } from "../src/lib/cloud/manifestLayers";
import { createDeliveryManifestProducer } from "../src/sampleSheet/producers/deliveryManifest";
import { mergeLayers, type SampleSheetLayer } from "../src/lib/sampleSheetMerge";
import type { SampleSheetStagingContext } from "../src/sampleSheet/types";

const sig = "?X-Amz-Date=20261203T100000Z&X-Amz-Expires=3600&X-Amz-Signature=abc";
const u = (name: string) => `https://b.s3.amazonaws.com/run/${name}${sig}`;

const pairsOf = (text: string) =>
  parseDeliveryManifest(text).pairs.map((p) => [p.sample, p.r1.fileName, p.r2.fileName]);

describe("parseDeliveryManifest formats", () => {
  const a1 = u("a_R1.fastq.gz");
  const a2 = u("a_R2.fastq.gz");
  const b1 = u("b_L001_R1_001.fastq.gz");
  const b2 = u("b_L001_R2_001.fastq.gz");

  it.each([
    ["tsv", "tsv", `sample\tr1_url\tr2_url\nS1\t${a1}\t${a2}\nS2\t${b1}\t${b2}`, true],
    ["csv", "csv", `sample,r1_url,r2_url\nS1,${a1},${a2}\nS2,${b1},${b2}`, true],
    ["csv with quotes and CRLF", "csv", `"sample","r1_url","r2_url"\r\n"S1","${a1}","${a2}"\r\n"S2","${b1}","${b2}"\r\n`, true],
    ["json array", "json", JSON.stringify([{ sample: "S1", r1: a1, r2: a2 }, { sample: "S2", r1: b1, r2: b2 }]), true],
    [
      "json object with samples",
      "json",
      JSON.stringify({ samples: [{ sample: "S1", fastq_1: a1, fastq_2: a2 }, { sample: "S2", fastq_1: b1, fastq_2: b2 }] }),
      true,
    ],
    ["one-column url list", "url-list", [a1, a2, b1, b2].join("\n"), false],
  ] as const)("%s", (_label, format, text, explicit) => {
    const m = parseDeliveryManifest(text);
    expect(m.format).toBe(format);
    expect(m.explicitSamples).toBe(explicit);
    expect(m.problems).toEqual([]);
    expect(m.pairs.map((p) => [p.r1.fileName, p.r2.fileName])).toEqual([
      ["a_R1.fastq.gz", "a_R2.fastq.gz"],
      ["b_L001_R1_001.fastq.gz", "b_L001_R2_001.fastq.gz"],
    ]);
    expect(m.pairs.map((p) => p.sample)).toEqual(explicit ? ["S1", "S2"] : ["a", "b_L001"]);
  });

  it("strips a UTF-8 BOM before the header", () => {
    expect(pairsOf(`﻿sample\tR1\tR2\nS1\t${a1}\t${a2}`)).toEqual([["S1", "a_R1.fastq.gz", "a_R2.fastq.gz"]]);
  });
});

describe("parseDeliveryManifest header aliases", () => {
  const r1 = u("x_R1.fq.gz");
  const r2 = u("x_R2.fq.gz");
  it.each([
    ["sample", "r1_url", "r2_url"],
    ["sample", "fastq_1", "fastq_2"],
    ["sample", "read1", "read2"],
    ["sample", "R1", "R2"],
    ["sample", "forward", "reverse"],
    ["Sample ID", "Read 1", "Read 2"],
    ["sample_name", "FASTQ-1", "FASTQ-2"],
  ])("%s / %s / %s", (s, h1, h2) => {
    expect(pairsOf(`${s}\t${h1}\t${h2}\nMy Sample\t${r1}\t${r2}`)).toEqual([["My Sample", "x_R1.fq.gz", "x_R2.fq.gz"]]);
  });

  it("uses explicit sample names as-is, overriding file-name pairing", () => {
    const m = parseDeliveryManifest(`sample,r1,r2\nNTC-plate2,${u("S9_R1.fastq.gz")},${u("S3_R2.fastq.gz")}`);
    expect(m.pairs.map((p) => p.sample)).toEqual(["NTC-plate2"]);
  });

  it("falls back to the R1 file name when there is no sample column", () => {
    const m = parseDeliveryManifest(`r1\tr2\n${u("S7_R1.fastq.gz")}\t${u("S7_R2.fastq.gz")}`);
    expect(m.explicitSamples).toBe(false);
    expect(m.pairs.map((p) => p.sample)).toEqual(["S7"]);
  });
});

describe("parseDeliveryManifest row problems", () => {
  const ok = (s: string) => `${s}\t${u(`${s}_R1.fastq.gz`)}\t${u(`${s}_R2.fastq.gz`)}`;
  const head = "sample\tr1\tr2";

  it.each([
    ["non-HTTPS link", `BAD\thttp://h.example/BAD_R1.fastq.gz\t${u("BAD_R2.fastq.gz")}`, "insecure"],
    ["unparseable link", `BAD\tnot a url\t${u("BAD_R2.fastq.gz")}`, "invalid-url"],
    ["missing R2", `BAD\t${u("BAD_R1.fastq.gz")}\t`, "missing-mate"],
    ["missing R1", `BAD\t\t${u("BAD_R2.fastq.gz")}`, "missing-mate"],
    ["no links at all", "BAD\t\t", "bad-row"],
    ["same link twice", `BAD\t${u("BAD_R1.fastq.gz")}\t${u("BAD_R1.fastq.gz")}`, "bad-row"],
    ["too many columns", `BAD\t${u("BAD_R1.fastq.gz")}\t${u("BAD_R2.fastq.gz")}\textra`, "bad-row"],
    ["duplicate sample", `S1\t${u("other_R1.fastq.gz")}\t${u("other_R2.fastq.gz")}`, "duplicate-sample"],
    ["link reused by another sample", `S9\t${u("S1_R1.fastq.gz")}\t${u("S9_R2.fastq.gz")}`, "duplicate-link"],
    ["no sample and no R1/R2 in name", `\t${u("reads_a.fastq.gz")}\t${u("reads_b.fastq.gz")}`, "missing-sample"],
  ])("%s is reported by row and does not block valid rows", (_label, badRow, code) => {
    const m = parseDeliveryManifest([head, ok("S1"), badRow, ok("S2")].join("\n"));
    expect(m.pairs.map((p) => p.sample)).toEqual(["S1", "S2"]);
    expect(m.problems).toHaveLength(1);
    expect(m.problems[0]).toMatchObject({ row: 3, code });
    expect(m.problems[0]!.message).not.toMatch(/X-Amz|Signature/);
  });

  it("counts comment and blank lines in row numbers", () => {
    const m = parseDeliveryManifest(["# delivery 7", head, "", ok("S1"), "BAD\t\t"].join("\n"));
    expect(m.problems.map((p) => p.row)).toEqual([5]);
  });

  it("numbers JSON problems by array entry", () => {
    const m = parseDeliveryManifest(
      JSON.stringify([
        { sample: "S1", r1: u("S1_R1.fastq.gz"), r2: u("S1_R2.fastq.gz") },
        "nope",
        { sample: "S2", r1: u("S2_R1.fastq.gz") },
        { sample: "S3", r1: ["x"], r2: u("S3_R2.fastq.gz") },
      ])
    );
    expect(m.pairs.map((p) => p.sample)).toEqual(["S1"]);
    expect(m.problems.map((p) => [p.row, p.code])).toEqual([
      [2, "bad-row"],
      [3, "missing-mate"],
      [4, "bad-row"],
    ]);
  });

  it.each([
    ["invalid JSON", "[{"],
    ["JSON without an array", '{"hello": 1}'],
  ])("%s is a whole-file problem", (_label, text) => {
    const m = parseDeliveryManifest(text);
    expect(m.pairs).toEqual([]);
    expect(m.problems).toMatchObject([{ row: 0, code: "bad-row" }]);
  });

  it("reports URL-list rejects and orphans by line", () => {
    const m = parseDeliveryManifest(
      [u("A_R1.fastq.gz"), u("A_R2.fastq.gz"), "http://h.example/B_R1.fastq.gz", u("C_R1.fastq.gz"), u("A_R1.fastq.gz")].join(
        "\n"
      )
    );
    expect(m.pairs.map((p) => p.sample)).toEqual(["A"]);
    expect(m.orphans).toEqual(["C_R1.fastq.gz"]);
    expect(m.problems.map((p) => [p.row, p.code])).toEqual([
      [3, "insecure"],
      [4, "missing-mate"],
      [5, "duplicate-link"],
    ]);
  });
});

describe("parseDeliveryManifest metadata", () => {
  it("maps extra columns through the sample-sheet rows core", () => {
    const text = [
      "sample\tr1_url\tr2_url\twell\tplate\trole\tdensity\tnotes",
      `S1\t${u("S1_R1.fastq.gz")}\t${u("S1_R2.fastq.gz")}\ta1\tP7\t\t1500`,
      `NTC\t${u("N_R1.fastq.gz")}\t${u("N_R2.fastq.gz")}\tH12\tP7\tneg\t`,
      `S3\t${u("S3_R1.fastq.gz")}\t${u("S3_R2.fastq.gz")}\t\t\t\t`,
      `BAD\t${u("B_R1.fastq.gz")}\t\tB1\tP7\t\t`,
    ].join("\n");
    const m = parseDeliveryManifest(text);
    expect(m.metadata).toEqual([
      { sample: "S1", well: "A1", plate: "P7", density: 1500 },
      { sample: "NTC", well: "H12", plate: "P7", role: "neg" },
    ]);
  });

  it("reads metadata keys from JSON entries", () => {
    const m = parseDeliveryManifest(
      JSON.stringify([{ sample: "S1", r1: u("S1_R1.fastq.gz"), r2: u("S1_R2.fastq.gz"), well: "C3", density: 20 }])
    );
    expect(m.metadata).toEqual([{ sample: "S1", well: "C3", density: 20 }]);
  });

  it("has no metadata when there are no extra columns", () => {
    expect(parseDeliveryManifest(`sample,r1,r2\nS1,${u("S1_R1.fastq.gz")},${u("S1_R2.fastq.gz")}`).metadata).toEqual([]);
  });
});

describe("parseDeliveryManifest sample-sheet URL", () => {
  const sheet = `https://b.s3.amazonaws.com/run/plate%20map.tsv${sig}`;
  const rows = `sample\tr1\tr2\nS1\t${u("S1_R1.fastq.gz")}\t${u("S1_R2.fastq.gz")}`;

  it.each([
    ["TSV directive", `# sample_sheet: ${sheet}\n${rows}`, 1],
    ["directive after the rows", `${rows}\n# samplesheet = ${sheet}`, 3],
    ["URL-list directive", `# sample sheet: ${sheet}\n${u("S1_R1.fastq.gz")}\n${u("S1_R2.fastq.gz")}`, 1],
    ["JSON key", JSON.stringify({ sample_sheet: sheet, samples: [] }), 0],
  ])("%s", (_label, text, row) => {
    const m = parseDeliveryManifest(text);
    expect(m.sampleSheet).toEqual({
      url: sheet,
      displayUrl: "https://b.s3.amazonaws.com/run/plate%20map.tsv",
      fileName: "plate map.tsv",
      row,
    });
  });

  it("rejects a plain-http sample sheet by row", () => {
    const m = parseDeliveryManifest(`# sample_sheet: http://h.example/s.tsv\n${rows}`);
    expect(m.sampleSheet).toBeUndefined();
    expect(m.problems).toMatchObject([{ row: 1, code: "insecure" }]);
  });

  it("ignores ordinary comments", () => {
    expect(parseDeliveryManifest(`# from the core: see https://h.example/readme\n${rows}`).sampleSheet).toBeUndefined();
  });
});

describe("buildDeliveryManifestTemplate", () => {
  it("is a TSV the parser reads back, with every column and the sample-sheet hint", () => {
    const tpl = buildDeliveryManifestTemplate();
    expect(DELIVERY_MANIFEST_TEMPLATE_NAME).toMatch(/\.tsv$/);
    expect(tpl.split("\n").find((l) => !l.startsWith("#"))).toBe("sample\tr1_url\tr2_url\twell\tplate\trole\tdensity");
    expect(tpl).toMatch(/sample_sheet/);
    const m = parseDeliveryManifest(tpl);
    expect(m.format).toBe("tsv");
    expect(m.sampleSheet).toBeUndefined();
    expect(m.problems).toEqual([]);
    expect(m.pairs.length).toBeGreaterThan(0);
    expect(m.metadata.some((r) => r.role === "neg")).toBe(true);
  });
});

describe("pastedLinkUrls", () => {
  it("takes every FASTQ link from a pasted list or email, mates or not", () => {
    const text = `Your data:\n${u("A_R1.fastq.gz")}\n${u("B_R2.fastq.gz")}\n${u("report.html")}`;
    expect(pastedLinkUrls(text)).toEqual([u("A_R1.fastq.gz"), u("B_R2.fastq.gz")]);
  });

  it("takes the R1 and R2 links of a manifest", () => {
    const text = ["sample\tr1_url\tr2_url", `P1-A\t${u("x_R1.fastq.gz")}\t${u("x_R2.fastq.gz")}`].join("\n");
    expect(pastedLinkUrls(text)).toEqual([u("x_R1.fastq.gz"), u("x_R2.fastq.gz")]);
  });
});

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
