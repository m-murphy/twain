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

  it("doesn't claim evidence when calibration.tsv is unticked in an all-files export", async () => {
    const { entries } = bundle(fixtureRun(), { files: "all", includeEvidence: true });
    const manifestEntry = entries.at(-1)!;
    const all = new Set(entries.slice(0, -1).map((e) => e.relativePath));
    const withoutCalibration = new Set([...all].filter((p) => p !== "calibration.tsv"));
    expect([...withoutCalibration].filter((p) => p.endsWith(".tpe1"))).toHaveLength(2); // every .tpe1 still ticked
    const unticked = await readManifest([manifestEntry.forSelection!(withoutCalibration)]);
    expect(unticked.manifest.includesEvidence).toBe(false);
    const ticked = await readManifest([manifestEntry.forSelection!(all)]);
    expect(ticked.manifest.includesEvidence).toBe(true);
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

  it("redacts tokens, presigned query strings and absolute local paths instead of failing", async () => {
    const inputSources = [
      {
        sample: "S1",
        provider: "local",
        mates: [
          { mate: 1, name: "/Users/me/data/S1_R1.fastq.gz", bytes: 1, bytesVerified: false, md5Verified: false },
          { mate: 2, name: "C:\\data\\S1_R2.fastq.gz", bytes: 1, uri: "file:///home/me/S1.fq", bytesVerified: false, md5Verified: false },
        ],
        attributes: {
          url: "https://b.s3.amazonaws.com/k?X-Amz-Signature=SIGSECRET&X-Amz-Credential=CREDSECRET",
          access_token: "TOKSECRET",
          h: "Authorization: Bearer BEARERSECRET",
          project_id: "P1",
        },
      },
      {
        sample: "S2",
        provider: "s3",
        mates: [
          { mate: 1, name: "S2_R1.fq", bytes: 1, uri: "s3://bucket/S2_R1.fq?versionId=QSECRET", bytesVerified: false, md5Verified: false },
        ],
        attributes: {},
      },
    ];
    const sampleSheetSources = [
      { kind: "gsheets", label: "Sheet", rowsMatched: 1, sourceRef: { link: "https://docs.example/d?access_token=REFSECRET", tab: "A" } },
    ];
    const failedSamples = [{ sample: "S3", error: "S3_R1.fq: HTTP 404 (https://x.example/f?sig=ERRSECRET)" }];
    const run = { ...fixtureRun(), inputSources, sampleSheetSources, failedSamples } as unknown as RunRecord;
    const { text, manifest } = await readManifest(bundle(run).entries);
    for (const secret of ["SECRET", "/Users/me", "C:\\", "file:", "?"]) expect(text, secret).not.toContain(secret);
    const m = manifest.run as unknown as {
      inputSources: Array<{ mates: Array<{ name: string; uri?: string }>; attributes: Record<string, string> }>;
      sampleSheetSources: Array<{ sourceRef: Record<string, string> }>;
      failedSamples: Array<{ error: string }>;
    };
    expect(m.inputSources[0]!.mates.map((x) => x.name)).toEqual(["S1_R1.fastq.gz", "S1_R2.fastq.gz"]);
    expect(m.inputSources[0]!.mates[1]).not.toHaveProperty("uri");
    expect(m.inputSources[0]!.attributes).toEqual({ url: "https://b.s3.amazonaws.com/k", project_id: "P1" });
    expect(m.inputSources[1]!.mates[0]!.uri).toBe("s3://bucket/S2_R1.fq");
    expect(m.sampleSheetSources[0]!.sourceRef).toEqual({ link: "https://docs.example/d", tab: "A" });
    expect(m.failedSamples[0]!.error).toMatch(/^S3_R1\.fq: HTTP 404 \(https:\/\/x\.example\/f/);
  });
});

describe("twain_run.json with benign names", () => {
  it("never fails, and keeps sample names and labels as written", async () => {
    const names = ["token=1", "Authorization", "/plate-7", "Bearer of news", "Token"];
    const run = fixtureRun({
      name: "Signature=run",
      sampleNames: names,
      sampleMeta: Object.fromEntries(names.map((n) => [n, { sample: n, project: "access_token study" }])),
      sampleSheetSources: [{ kind: "manual-upload", label: "/Authorization token=.csv", rowsMatched: 2 }],
    });
    const { manifest } = await readManifest(bundle(run).entries);
    expect(manifest.run.name).toBe("Signature=run");
    expect(manifest.run.sampleNames).toEqual(names);
    expect(Object.keys(manifest.run.sampleMeta)).toEqual(names);
    expect(manifest.run.sampleMeta["token=1"]!.project).toBe("access_token study");
    expect(manifest.run.sampleSheetSources![0]!.label).toBe("/Authorization token=.csv");
  });

  it("drops credential-named fields but keeps samples with any name", async () => {
    const tokenField = { ...fixtureRun(), inputSources: [{ sample: "S1", accessToken: "abc", mates: [], attributes: {} }] } as unknown as RunRecord;
    const { text } = await readManifest(bundle(tokenField).entries);
    expect(text).not.toContain("accessToken");
    const oddSample = fixtureRun({ sampleMeta: { Token: { sample: "Token" } } });
    const { manifest } = await readManifest(bundle(oddSample).entries);
    expect(manifest.run.sampleMeta.Token).toEqual({ sample: "Token" });
  });
});
