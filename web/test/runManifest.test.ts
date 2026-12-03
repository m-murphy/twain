import { describe, expect, it } from "vitest";
import { buildRunExportBundle, type RunExportEntry, type RunExportOptions } from "../src/lib/export/bundle";
import { RUN_MANIFEST_FILE, RUN_MANIFEST_SCHEMA_VERSION, type RunManifest } from "../src/lib/export/manifest";
import type { QcProfile } from "../src/lib/qcThresholds";
import type { RunRecord } from "../src/types";
import { fixtureQc, fixtureRun, memoryReader } from "./fixtures/exportRun";

const profile = { id: "default", name: "Default", thresholds: { minLoci: 50 } } as unknown as QcProfile;
const sha256 = async (b: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(b))), (x) =>
    x.toString(16).padStart(2, "0")
  ).join("");

function bundle(run: RunRecord, options: Partial<RunExportOptions> = {}) {
  const mem = memoryReader(run);
  const entries = buildRunExportBundle(
    { run, qc: fixtureQc(), profile },
    { files: "compact", includeEvidence: false, includeManifest: true, ...options },
    mem.reader
  );
  return { entries, mem };
}

async function readManifest(entries: RunExportEntry[]): Promise<{ text: string; manifest: RunManifest }> {
  const text = new TextDecoder().decode(await entries.at(-1)!.read());
  return { text, manifest: JSON.parse(text) as RunManifest };
}

describe("twain_run.json manifest", () => {
  it("is always the last entry", () => {
    const { entries } = bundle(fixtureRun(), { files: "all", includeEvidence: true });
    expect(entries.at(-1)!.relativePath).toBe(RUN_MANIFEST_FILE);
    expect(RUN_MANIFEST_FILE).toBe("twain_run.json");
    expect(entries.at(-1)!.category).toBe("manifest");
    expect(entries.at(-1)!.contentType).toBe("application/json");
    expect(entries.filter((e) => e.category === "manifest")).toHaveLength(1);
  });

  it("lists every other exported file with its byte size and SHA-256", async () => {
    const { entries } = bundle(fixtureRun(), { files: "all", includeEvidence: true });
    const others = entries.slice(0, -1);
    const expected = await Promise.all(
      others.map(async (e) => {
        const b = await e.read();
        return { path: e.relativePath, bytes: b.byteLength, sha256: await sha256(b) };
      })
    );
    const { manifest } = await readManifest(entries);
    expect(manifest.schemaVersion).toBe(RUN_MANIFEST_SCHEMA_VERSION);
    expect(RUN_MANIFEST_SCHEMA_VERSION).toBe(1);
    expect(manifest.files).toEqual(expected);
    // Known-good digest of the fixture bytes for calls.tsv ("calls.tsv").
    expect(manifest.files.find((f) => f.path === "calls.tsv")).toEqual({
      path: "calls.tsv",
      bytes: 9,
      sha256: "b3b7040674d5738913160627e6a1db52476fa022570d0b60f45046474a7f3ff1",
    });
    expect(manifest.includesEvidence).toBe(true);
  });

  it("hashes each file once when a destination reads entries in order", async () => {
    const { entries, mem } = bundle(fixtureRun(), { includeEvidence: true });
    for (const e of entries.slice(0, -1)) await e.read();
    const before = mem.reads.length;
    await entries.at(-1)!.read();
    expect(mem.reads.length).toBe(before);
  });

  it("records app/engine versions, export time, profile and the run without volatile or local-only fields", async () => {
    const { entries } = bundle(fixtureRun({ exports: [] }));
    const { manifest, text } = await readManifest(entries);
    expect(typeof manifest.app.appVersion).toBe("string");
    expect(typeof manifest.app.engineVersion).toBe("string");
    expect(Number.isNaN(Date.parse(manifest.exportedAt))).toBe(false);
    expect(manifest.includesEvidence).toBe(false);
    expect(manifest.sourceRunId).toBe("run_1700000000000_abcde");
    expect(manifest.qcProfile).toEqual({ id: "default", name: "Default", thresholds: { minLoci: 50 } });
    expect(manifest.run.name).toBe("Plate7");
    expect(manifest.run.sampleNames).toEqual(["S1", "NTC1"]);
    expect(manifest.run).not.toHaveProperty("telemetry");
    expect(manifest.run).not.toHaveProperty("outputs");
    expect(manifest.run).not.toHaveProperty("exports");
    expect(manifest.run).not.toHaveProperty("id");
    expect(text).not.toContain("secretTelemetryMarker");
    expect(text).not.toContain("opfsKey");
    expect(text).not.toContain(".gz");
  });

  it("carries inputSources and sampleSheetSources when present", async () => {
    const inputSources = [
      {
        sample: "S1",
        provider: "basespace",
        mates: [{ mate: 1, name: "S1_R1.fastq.gz", bytes: 10, uri: "basespace://files/1", bytesVerified: true, md5Verified: false }],
        attributes: {},
      },
    ];
    const sampleSheetSources = [{ kind: "manual-upload", label: "plate.tsv", rowsMatched: 2 }];
    const run = { ...fixtureRun(), inputSources, sampleSheetSources } as unknown as RunRecord;
    const { manifest } = await readManifest(bundle(run).entries);
    const m = manifest.run as unknown as Record<string, unknown>;
    expect(m.inputSources).toEqual(inputSources);
    expect(m.sampleSheetSources).toEqual(sampleSheetSources);
  });

  it("refuses to write tokens, presigned query strings or absolute local paths", async () => {
    const leaks: Array<[string, unknown]> = [
      ["presigned", [{ sample: "S1", provider: "presigned", mates: [], attributes: { url: "https://b.s3.amazonaws.com/k?X-Amz-Signature=abc" } }]],
      ["token", [{ sample: "S1", provider: "basespace", mates: [], attributes: { access_token: "x" } }]],
      ["bearer", [{ sample: "S1", provider: "s3", mates: [], attributes: { h: "Authorization: Bearer abc" } }]],
      ["posix path", [{ sample: "S1", provider: "local", mates: [{ mate: 1, name: "/Users/me/data/S1_R1.fastq.gz" }], attributes: {} }]],
      ["windows path", [{ sample: "S1", provider: "local", mates: [{ mate: 1, name: "C:\\data\\S1_R1.fastq.gz" }], attributes: {} }]],
      ["file uri", [{ sample: "S1", provider: "local", mates: [{ mate: 1, name: "S1", uri: "file:///home/me/S1.fq" }], attributes: {} }]],
    ];
    for (const [label, inputSources] of leaks) {
      const run = { ...fixtureRun(), inputSources } as unknown as RunRecord;
      await expect(readManifest(bundle(run).entries), label).rejects.toThrow(/twain_run\.json/);
    }
  });
});

describe("twain_run.json secret guard", () => {
  it("rejects credential-named fields but allows samples with any name", async () => {
    const tokenField = { ...fixtureRun(), inputSources: [{ sample: "S1", accessToken: "abc" }] } as unknown as RunRecord;
    await expect(readManifest(bundle(tokenField).entries)).rejects.toThrow(/credential field/);
    const oddSample = fixtureRun({ sampleMeta: { Token: { sample: "Token" } } });
    await expect(readManifest(bundle(oddSample).entries)).resolves.toBeTruthy();
  });
});
