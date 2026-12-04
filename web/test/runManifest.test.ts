import { describe, expect, it } from "vitest";
import { buildRunExportBundle, type RunExportEntry, type RunExportOptions } from "../src/lib/export/bundle";
import {
  RUN_MANIFEST_FILE,
  RUN_MANIFEST_SCHEMA_VERSION,
  type RunManifest,
  reconstructRunFromManifest,
  validateRunManifest,
} from "../src/lib/export/manifest";
import { reapplyRunsQc } from "../src/lib/qc";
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

const emptyProfile = { id: "default", name: "Default", thresholds: {} } as unknown as QcProfile;

/** Exports the fixture run and returns the parsed manifest plus every file's bytes. */
async function exported(includeEvidence = true) {
  const run = fixtureRun();
  const entries = buildRunExportBundle(
    { run, qc: fixtureQc(), profile: emptyProfile },
    { files: "all", includeEvidence, includeManifest: true },
    memoryReader(run).reader,
    { now: () => new Date("2026-11-30T12:00:00.000Z"), build: { appVersion: "0.9.0", engineVersion: "0.4.0", commit: "abc" } }
  );
  const files = new Map<string, Uint8Array>();
  for (const e of entries) files.set(e.relativePath, await e.read());
  const manifest = JSON.parse(new TextDecoder().decode(files.get("twain_run.json")!)) as RunManifest;
  files.delete("twain_run.json");
  return { manifest, files };
}

describe("run manifest validator", () => {
  it("accepts an untouched export", async () => {
    const { manifest, files } = await exported();
    expect(await validateRunManifest(manifest, files)).toEqual({ ok: true, manifest, errors: [] });
  });

  it("accepts precomputed sizes and hashes instead of bytes", async () => {
    const { manifest } = await exported();
    const hashes = new Map(manifest.files.map((f) => [f.path, { bytes: f.bytes, sha256: f.sha256 }]));
    expect((await validateRunManifest(manifest, hashes)).ok).toBe(true);
  });

  it("rejects an unknown schema version", async () => {
    const { manifest, files } = await exported();
    const res = await validateRunManifest({ ...manifest, schemaVersion: 2 }, files);
    expect(res.ok).toBe(false);
    expect(res.errors).toEqual(["Unsupported twain_run.json schema version 2 (this version of twain reads version 1)."]);
  });

  it("rejects something that isn't a run manifest", async () => {
    const res = await validateRunManifest({ hello: "world" }, new Map());
    expect(res.ok).toBe(false);
    expect(res.errors[0]).toMatch(/not a twain run manifest/);
  });

  it("rejects a missing required file", async () => {
    const { manifest, files } = await exported();
    files.delete("calls.tsv");
    files.delete("evidence/S1.tpe1");
    const res = await validateRunManifest(manifest, files);
    expect(res.ok).toBe(false);
    expect(res.errors).toEqual([
      "Missing file listed in twain_run.json: calls.tsv",
      "Missing file listed in twain_run.json: evidence/S1.tpe1",
    ]);
  });

  it("rejects a size mismatch", async () => {
    const { manifest, files } = await exported();
    files.set("calls.tsv", new TextEncoder().encode("calls.tsv\nextra"));
    const res = await validateRunManifest(manifest, files);
    expect(res.ok).toBe(false);
    expect(res.errors).toEqual(["calls.tsv: expected 9 bytes, found 15."]);
  });

  it("rejects a hash mismatch", async () => {
    const { manifest, files } = await exported();
    files.set("calls.tsv", new TextEncoder().encode("CALLS.TSV"));
    const res = await validateRunManifest(manifest, files);
    expect(res.ok).toBe(false);
    expect(res.errors).toEqual(["calls.tsv: SHA-256 does not match twain_run.json (file changed or corrupted)."]);
  });
});

describe("manifest → run record reconstruction", () => {
  it("rebuilds a run with a fresh local ID, importedFrom and an output index", async () => {
    const { manifest } = await exported(true);
    const run = reconstructRunFromManifest(
      manifest,
      { provider: "gdrive", locator: "folder123" },
      { newRunId: () => "run_new", now: () => 1800000000000 }
    );
    expect(run.id).toBe("run_new");
    expect(run.name).toBe("Plate7");
    expect(run.createdAt).toBe(1700000000000);
    expect(run.updatedAt).toBe(1800000000000);
    expect(run.sampleNames).toEqual(["S1", "NTC1"]);
    expect(run.importedFrom).toEqual({
      provider: "gdrive",
      locator: "folder123",
      exportedAt: "2026-11-30T12:00:00.000Z",
      sourceAppVersion: "0.9.0",
      sourceRunId: "run_1700000000000_abcde",
    });
    expect(run.outputs.map((o) => o.fileName)).toEqual([
      "calibration.tsv",
      "samples.tsv",
      "calls.tsv",
      "allele_data.txt",
      "allele_data_collapsed.txt",
      "provenance.json",
      "db_bundle.tsv",
    ]);
    expect(run.outputs[2]).toEqual({ fileName: "calls.tsv", opfsKey: "calls.tsv.gz", rawBytes: 9, compressedBytes: 0 });
    expect(run.hasEvidenceCache).toBe(true);
    expect(run.evidenceBytes).toBe("tpe1:S1".length + "tpe1:NTC1".length);
    expect(run.exports).toBeUndefined();
    expect(run.telemetry).toBeUndefined();
  });

  it("normalizes older pre-7-stage manifests so demuxSummaries and funnel have finite dimer counts", async () => {
    const { manifest } = await exported(false);
    // Simulate a manifest exported before `dropped_primer_dimer` / `primerDimers` existed.
    const legacyManifest = structuredClone(manifest) as unknown as Record<string, unknown>;
    const legacyRun = legacyManifest.run as Record<string, unknown>;
    legacyRun.demuxSummaries = [
      { sample: "S1", input_pairs: 1000, pairs_merged: 900, pairs_joined: 40 },
    ];
    legacyRun.qc = {
      ...(legacyRun.qc as Record<string, unknown>),
      funnel: { input: 1000, kept: 940, noPrimer: 30, primerMismatch: 10, shortOrPhix: 10, lowQuality: 5, unmerged: 5 },
    };
    const run = reconstructRunFromManifest(
      legacyManifest as unknown as typeof manifest,
      { provider: "gdrive", locator: "folder123" },
      { newRunId: () => "run_legacy", now: () => 1800000000000 }
    );
    expect(run.demuxSummaries[0]!.dropped_primer_dimer).toBe(0);
    expect(run.qc.funnel.primerDimers).toBe(0);
    expect(run.qc.funnel.primerMismatch).toBe(10);
  });

  it("generates distinct IDs by default and marks evidence-free imports as such", async () => {
    const { manifest } = await exported(false);
    const a = reconstructRunFromManifest(manifest, { provider: "s3", locator: "s3://b/p/" });
    const b = reconstructRunFromManifest(manifest, { provider: "s3", locator: "s3://b/p/" });
    expect(a.id).not.toBe(b.id);
    expect(a.id).not.toBe("run_1700000000000_abcde");
    expect(a.hasEvidenceCache).toBe(false);
    expect(a.evidenceBytes).toBe(0);
  });
});

describe("malformed manifest.run", () => {
  it("rejects an empty run object", async () => {
    const { manifest, files } = await exported();
    const res = await validateRunManifest({ ...manifest, run: {} }, files);
    expect(res.ok).toBe(false);
    expect(res.errors).toEqual(
      expect.arrayContaining([
        "twain_run.json: run.name is missing or malformed.",
        "twain_run.json: run.options is missing or malformed.",
        "twain_run.json: run.sampleNames is missing or malformed.",
        "twain_run.json: run.qc is missing or malformed.",
        "twain_run.json: run.panel is missing or malformed.",
        "twain_run.json: run.timingsMs is missing or malformed.",
      ])
    );
  });

  it("rejects a run without options.negativePatterns", async () => {
    const { manifest, files } = await exported();
    const { negativePatterns: _n, ...options } = manifest.run.options;
    const res = await validateRunManifest({ ...manifest, run: { ...manifest.run, options } }, files);
    expect(res.ok).toBe(false);
    expect(res.errors).toEqual(["twain_run.json: run.options.negativePatterns is missing or malformed."]);
  });

  it("rejects a run whose qc.samples isn't a list of sample rows", async () => {
    const { manifest, files } = await exported();
    const res = await validateRunManifest({ ...manifest, run: { ...manifest.run, qc: { samples: [null] } } }, files);
    expect(res.ok).toBe(false);
    expect(res.errors).toEqual(["twain_run.json: run.qc.samples is missing or malformed."]);
  });

  it("refuses to reconstruct a malformed run", async () => {
    const { manifest } = await exported();
    expect(() =>
      reconstructRunFromManifest({ ...manifest, run: {} as RunManifest["run"] }, { provider: "zip", locator: "x.zip" })
    ).toThrow(/run\.name/);
  });

  it("drops smuggled id, exports, telemetry and unknown fields", async () => {
    const { manifest } = await exported();
    const crafted = {
      ...manifest,
      run: {
        ...manifest.run,
        id: "run_victim",
        exports: [
          { provider: "gdrive", destinationId: "d", exportedAt: "2026", webUrl: "javascript:alert(1)", files: [] },
        ],
        telemetry: { evil: true },
        outputs: [{ fileName: "../../etc", opfsKey: "x", rawBytes: 1, compressedBytes: 1 }],
        hasEvidenceCache: true,
        evidenceBytes: 999,
        extra: "junk",
      } as unknown as RunManifest["run"],
    };
    const run = reconstructRunFromManifest(crafted, { provider: "zip", locator: "x.zip" }, { newRunId: () => "run_new" });
    expect(run.id).toBe("run_new");
    expect(run.exports).toBeUndefined();
    expect(run.telemetry).toBeUndefined();
    expect("extra" in run).toBe(false);
    expect(run.outputs.some((o) => o.fileName === "../../etc")).toBe(false);
    expect(run.evidenceBytes).not.toBe(999);
  });

  it("produces a record the app can re-evaluate even without qc.loci", async () => {
    const { manifest } = await exported();
    const run = reconstructRunFromManifest(manifest, { provider: "zip", locator: "x.zip" });
    expect(run.qc.loci).toEqual([]);
    expect(() => reapplyRunsQc([run], null)).not.toThrow();
  });
});

describe("reapplyRunsQc", () => {
  it("falls back to the stored record for a corrupt run instead of throwing", () => {
    const good = fixtureRun({ qc: { ...fixtureQc(), loci: [] } });
    const corrupt = { ...fixtureRun({ id: "bad" }), options: {} } as unknown as typeof good;
    const out = reapplyRunsQc([corrupt, good], null);
    expect(out[0]).toBe(corrupt);
    expect(out[1]!.qc.verdict).toBeDefined();
  });
});
