import { describe, expect, it } from "vitest";
import { buildRunExportBundle } from "../src/lib/export/bundle";
import {
  reconstructRunFromManifest,
  validateRunManifest,
  type RunManifest,
} from "../src/lib/export/manifest";
import type { QcProfile } from "../src/lib/qcThresholds";
import { reapplyRunsQc } from "../src/lib/qc";
import { fixtureQc, fixtureRun, memoryReader } from "./fixtures/exportRun";

const profile = { id: "default", name: "Default", thresholds: {} } as unknown as QcProfile;

/** Exports the fixture run and returns the parsed manifest plus every file's bytes. */
async function exported(includeEvidence = true) {
  const run = fixtureRun();
  const entries = buildRunExportBundle(
    { run, qc: fixtureQc(), profile },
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

describe("malformed manifest.run (H-new)", () => {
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
