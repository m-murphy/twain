import { describe, expect, it } from "vitest";
import { canRunBeUsedAsPrior } from "../src/engine/runner";
import { buildRunExportBundle } from "../src/lib/export/bundle";
import type { QcProfile } from "../src/lib/qcThresholds";
import {
  findDuplicateImport,
  importProviderLabel,
  importRun,
  recallUnavailableReason,
  RunImportError,
  type DuplicateChoice,
  type RunImportSource,
  type RunImportStore,
} from "../src/lib/import/importRun";
import type { RunRecord } from "../src/types";
import { fixtureQc, fixtureRun, memoryReader } from "./fixtures/exportRun";

const profile = { id: "default", name: "Default", thresholds: {} } as unknown as QcProfile;
const EXPORTED_AT = "2026-11-30T12:00:00.000Z";
const SOURCE_RUN_ID = "run_1700000000000_abcde";
const dec = new TextDecoder();
const enc = new TextEncoder();

/** The fixture run's export as `path → bytes`, the way it would sit in a Drive folder. */
async function exportFiles(includeEvidence = true): Promise<Map<string, Uint8Array>> {
  const run = fixtureRun();
  const entries = buildRunExportBundle(
    { run, qc: fixtureQc(), profile },
    { files: "compact", includeEvidence, includeManifest: true },
    memoryReader(run).reader,
    { now: () => new Date(EXPORTED_AT), build: { appVersion: "0.9.0", engineVersion: "0.4.0", commit: "abc" } }
  );
  const files = new Map<string, Uint8Array>();
  for (const e of entries) files.set(e.relativePath, await e.read());
  return files;
}

function memorySource(files: Map<string, Uint8Array>) {
  const reads: string[] = [];
  const source: RunImportSource = {
    provider: "gdrive",
    locator: "folder123",
    paths: new Set(files.keys()),
    async read(path) {
      reads.push(path);
      const bytes = files.get(path);
      if (!bytes) throw new Error(`no ${path}`);
      return bytes;
    },
  };
  return { source, reads };
}

/** In-memory OPFS + IndexedDB: `files` is `runId → (key → bytes)`. */
function memoryStore(opts: { failSave?: boolean; failDelete?: boolean } = {}) {
  const files = new Map<string, Map<string, Uint8Array>>();
  const saved: RunRecord[] = [];
  const put = (runId: string, key: string, bytes: Uint8Array) => {
    if (!files.has(runId)) files.set(runId, new Map());
    files.get(runId)!.set(key, bytes);
  };
  const store: RunImportStore = {
    async writeOutput(runId, fileName, bytes) {
      put(runId, `outputs/${fileName}`, bytes);
      return { compressedBytes: 7 };
    },
    async writeEvidence(runId, sample, bytes) {
      put(runId, `evidence/${sample}`, bytes);
    },
    async deleteRunFiles(runId) {
      if (opts.failDelete) throw new Error("OPFS cleanup failed");
      files.delete(runId);
    },
    async saveRun(run) {
      if (opts.failSave) throw new Error("IndexedDB is full");
      saved.push(run);
    },
  };
  return { store, files, saved };
}

const never = async (): Promise<DuplicateChoice> => {
  throw new Error("unexpected duplicate prompt");
};

function options(store: RunImportStore, patch: Partial<Parameters<typeof importRun>[1]> = {}) {
  return { store, existingRuns: [], onDuplicate: never, newRunId: () => "run_new", now: () => 1800000000000, ...patch };
}

async function rejection(p: Promise<unknown>): Promise<RunImportError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(RunImportError);
  return err as RunImportError;
}

describe("importing a run export", () => {
  it("saves a re-callable run with outputs and evidence in local storage", async () => {
    const mem = memoryStore();
    const res = await importRun(memorySource(await exportFiles(true)).source, options(mem.store));

    expect(res.kind).toBe("imported");
    const run = mem.saved[0]!;
    expect(res).toEqual({ kind: "imported", run });
    expect(run.id).toBe("run_new");
    expect(run.name).toBe("Plate7");
    expect(run.importedFrom).toEqual({
      provider: "gdrive",
      locator: "folder123",
      exportedAt: EXPORTED_AT,
      sourceAppVersion: "0.9.0",
      sourceRunId: SOURCE_RUN_ID,
    });
    expect(run.hasEvidenceCache).toBe(true);
    // The imported record is normalised like a stored one (funnel totals, empty loci list).
    expect(run.qc).toMatchObject(JSON.parse(JSON.stringify(fixtureQc())));
    expect(run.qc.loci).toEqual([]);
    expect(run.outputs.map((o) => o.fileName).sort()).toEqual(
      ["allele_data.txt", "allele_data_collapsed.txt", "calibration.tsv", "calls.tsv", "db_bundle.tsv", "provenance.json"].sort()
    );
    expect(run.outputs.every((o) => o.compressedBytes === 7)).toBe(true);

    const stored = mem.files.get("run_new")!;
    expect(dec.decode(stored.get("outputs/calls.tsv"))).toBe("calls.tsv");
    expect(dec.decode(stored.get("outputs/calibration.tsv"))).toBe("calibration.tsv");
    expect(dec.decode(stored.get("evidence/S1"))).toBe("tpe1:S1");
    expect(dec.decode(stored.get("evidence/NTC1"))).toBe("tpe1:NTC1");
    expect(stored.has("outputs/qc_summary.tsv")).toBe(false);
    expect(canRunBeUsedAsPrior(run)).toBe(true);
  });

  it("imports an export without evidence as a run that can't re-call", async () => {
    const mem = memoryStore();
    await importRun(memorySource(await exportFiles(false)).source, options(mem.store));
    const run = mem.saved[0]!;
    expect(run.hasEvidenceCache).toBe(false);
    expect([...mem.files.get("run_new")!.keys()].some((k) => k.startsWith("evidence/"))).toBe(false);
    expect(canRunBeUsedAsPrior(run)).toBe(true);
  });

  it("reports progress per file", async () => {
    const mem = memoryStore();
    const seen: string[] = [];
    await importRun(
      memorySource(await exportFiles(false)).source,
      options(mem.store, { onProgress: (p) => seen.push(`${p.done}/${p.total}`) })
    );
    // Six compact files; the manifest itself isn't counted.
    expect(seen).toEqual(["0/6", "1/6", "2/6", "3/6", "4/6", "5/6", "6/6"]);
  });
});

describe("rejected imports leave nothing behind", () => {
  it("rejects a folder without twain_run.json", async () => {
    const files = await exportFiles(false);
    files.delete("twain_run.json");
    const mem = memoryStore();
    const err = await rejection(importRun(memorySource(files).source, options(mem.store)));
    expect(err.message).toMatch(/no twain_run\.json/);
    expect(mem.files.size + mem.saved.length).toBe(0);
  });

  it("rejects an unknown schema version before downloading anything else", async () => {
    const files = await exportFiles(false);
    const manifest = JSON.parse(dec.decode(files.get("twain_run.json"))) as Record<string, unknown>;
    files.set("twain_run.json", enc.encode(JSON.stringify({ ...manifest, schemaVersion: 2 })));
    const mem = memoryStore();
    const src = memorySource(files);
    const err = await rejection(importRun(src.source, options(mem.store)));
    expect(err.errors).toEqual(["Unsupported twain_run.json schema version 2 (this version of twain reads version 1)."]);
    expect(src.reads).toEqual(["twain_run.json"]);
    expect(mem.files.size + mem.saved.length).toBe(0);
  });

  it("rejects a missing required file before downloading anything else", async () => {
    const files = await exportFiles(true);
    files.delete("evidence/S1.tpe1");
    const mem = memoryStore();
    const src = memorySource(files);
    const err = await rejection(importRun(src.source, options(mem.store)));
    expect(err.errors).toEqual(["Missing file listed in twain_run.json: evidence/S1.tpe1"]);
    expect(src.reads).toEqual(["twain_run.json"]);
    expect(mem.files.size + mem.saved.length).toBe(0);
  });

  it("rejects a hash mismatch and deletes what it already wrote", async () => {
    const files = await exportFiles(true);
    files.set("calls.tsv", enc.encode("CALLS.TSV"));
    const mem = memoryStore();
    const err = await rejection(importRun(memorySource(files).source, options(mem.store)));
    expect(err.errors).toEqual(["calls.tsv: SHA-256 does not match twain_run.json (file changed or corrupted)."]);
    expect(err.message).toMatch(/calls\.tsv: SHA-256 does not match/);
    expect(mem.files.size + mem.saved.length).toBe(0);
  });

  it("deletes written files when a download fails midway", async () => {
    const files = await exportFiles(true);
    const src = memorySource(files);
    const failing: RunImportSource = {
      ...src.source,
      read: (path) => (path === "db_bundle.tsv" ? Promise.reject(new Error("network down")) : src.source.read(path)),
    };
    const mem = memoryStore();
    await expect(importRun(failing, options(mem.store))).rejects.toThrow(/network down/);
    expect(mem.files.size + mem.saved.length).toBe(0);
  });

  it("deletes written files when saving the record fails", async () => {
    const mem = memoryStore({ failSave: true });
    await expect(importRun(memorySource(await exportFiles(true)).source, options(mem.store))).rejects.toThrow(/IndexedDB/);
    expect(mem.files.size).toBe(0);
  });

  it("surfaces the original failure when cleaning up also fails", async () => {
    const mem = memoryStore({ failSave: true, failDelete: true });
    await expect(importRun(memorySource(await exportFiles(true)).source, options(mem.store))).rejects.toThrow(/IndexedDB/);
  });
});

describe("re-call availability", () => {
  const origin = { provider: "gdrive" as const, locator: "f", exportedAt: EXPORTED_AT, sourceAppVersion: "0.9.0", sourceRunId: SOURCE_RUN_ID };

  it("explains that an import without evidence is read-only", () => {
    expect(recallUnavailableReason(fixtureRun({ hasEvidenceCache: false, importedFrom: origin }))).toBe(
      "Imported without Pass-1 evidence; re-call needs an export that includes evidence."
    );
  });

  it("keeps the pruned-cache reason for local runs, and nothing when evidence is there", () => {
    expect(recallUnavailableReason(fixtureRun({ hasEvidenceCache: false }))).toBe("Pass-1 cache was pruned for this run");
    expect(recallUnavailableReason(fixtureRun({ importedFrom: origin }))).toBeNull();
  });

  it("names the provider an import came from", () => {
    expect(importProviderLabel("gdrive")).toBe("Google Drive");
    expect(importProviderLabel("s3")).toBe("S3");
  });
});

describe("duplicate imports", () => {
  const imported = (patch: Partial<RunRecord> = {}) =>
    fixtureRun({
      id: "run_local",
      importedFrom: { provider: "gdrive", locator: "other", exportedAt: EXPORTED_AT, sourceAppVersion: "0.9.0", sourceRunId: SOURCE_RUN_ID },
      ...patch,
    });

  it("matches on source run ID and export time, not on the folder", () => {
    const manifest = { sourceRunId: SOURCE_RUN_ID, exportedAt: EXPORTED_AT };
    const dup = imported();
    expect(findDuplicateImport([fixtureRun({ id: "run_unrelated" }), dup], manifest)).toBe(dup);
    expect(findDuplicateImport([dup], { ...manifest, exportedAt: "2026-12-01T00:00:00.000Z" })).toBeUndefined();
    expect(findDuplicateImport([dup], { ...manifest, sourceRunId: "run_other" })).toBeUndefined();
  });

  it("treats the original run on the exporting device as a duplicate", async () => {
    const original = fixtureRun({ id: SOURCE_RUN_ID });
    expect(findDuplicateImport([original], { sourceRunId: SOURCE_RUN_ID, exportedAt: EXPORTED_AT })).toBe(original);
    const asked: RunRecord[] = [];
    const res = await importRun(
      memorySource(await exportFiles(true)).source,
      options(memoryStore().store, { existingRuns: [original], onDuplicate: async (r) => (asked.push(r), "open") })
    );
    expect(asked).toEqual([original]);
    expect(res).toEqual({ kind: "opened", run: original });
  });

  it("opens the existing run without downloading the export", async () => {
    const existing = imported();
    const mem = memoryStore();
    const src = memorySource(await exportFiles(true));
    const asked: RunRecord[] = [];
    const res = await importRun(
      src.source,
      options(mem.store, { existingRuns: [existing], onDuplicate: async (r) => (asked.push(r), "open") })
    );
    expect(asked).toEqual([existing]);
    expect(res).toEqual({ kind: "opened", run: existing });
    expect(src.reads).toEqual(["twain_run.json"]);
    expect(mem.files.size + mem.saved.length).toBe(0);
  });

  it("imports as a distinct copy when asked", async () => {
    const mem = memoryStore();
    const res = await importRun(
      memorySource(await exportFiles(true)).source,
      options(mem.store, { existingRuns: [imported()], onDuplicate: async () => "copy" })
    );
    expect(res.kind).toBe("imported");
    expect(mem.saved[0]!.id).toBe("run_new");
    expect(mem.saved[0]!.name).toBe("Plate7 (copy)");
  });

  it("does nothing when the prompt is dismissed", async () => {
    const mem = memoryStore();
    const res = await importRun(
      memorySource(await exportFiles(true)).source,
      options(mem.store, { existingRuns: [imported()], onDuplicate: async () => "cancel" })
    );
    expect(res).toEqual({ kind: "cancelled" });
    expect(mem.files.size + mem.saved.length).toBe(0);
  });
});

describe("importing a shared export whose evidence files aren't reachable", () => {
  it("without evidenceOptional, a missing evidence file still fails the import", async () => {
    const files = await exportFiles(true);
    files.delete("evidence/S1.tpe1");
    const mem = memoryStore();
    const err = await rejection(importRun(memorySource(files).source, options(mem.store)));
    expect(err.errors.join("\n")).toMatch(/evidence\/S1\.tpe1/);
    expect(mem.saved).toEqual([]);
  });

  it("imports the compact run read-only when the only missing files are evidence, and says which", async () => {
    const files = await exportFiles(true);
    files.delete("evidence/S1.tpe1");
    files.delete("evidence/NTC1.tpe1");
    const mem = memoryStore();
    const src = memorySource(files);
    const res = await importRun(src.source, options(mem.store, { evidenceOptional: true }));
    expect(res).toMatchObject({ kind: "imported", missingEvidence: ["evidence/S1.tpe1", "evidence/NTC1.tpe1"] });
    const run = mem.saved[0]!;
    expect(run.hasEvidenceCache).toBe(false);
    expect(run.evidenceBytes).toBe(0);
    expect(recallUnavailableReason(run)).toMatch(/without Pass-1 evidence/);
    expect(src.reads.some((p) => p.startsWith("evidence/"))).toBe(false);
  });

  it("keeps the compact run, without any evidence, when an evidence file is listed but can't be downloaded", async () => {
    const files = await exportFiles(true);
    const mem = memoryStore();
    const deletedEvidence: string[] = [];
    mem.store.deleteRunEvidence = async (runId) => {
      deletedEvidence.push(runId);
      for (const key of [...(mem.files.get(runId)?.keys() ?? [])]) if (key.startsWith("evidence/")) mem.files.get(runId)!.delete(key);
    };
    const src = memorySource(files);
    const read = src.source.read;
    src.source.read = async (path, signal) => {
      if (path === "evidence/NTC1.tpe1") throw new Error("HTTP 404: File not found");
      return read(path, signal);
    };
    const res = await importRun(src.source, options(mem.store, { evidenceOptional: true }));
    expect(res).toMatchObject({ kind: "imported", missingEvidence: ["evidence/NTC1.tpe1"] });
    expect(mem.saved[0]!.hasEvidenceCache).toBe(false);
    expect(deletedEvidence).toEqual(["run_new"]);
    expect([...mem.files.get("run_new")!.keys()].some((k) => k.startsWith("evidence/"))).toBe(false);
  });

  it("still fails when a non-evidence file is missing, even with evidenceOptional", async () => {
    const files = await exportFiles(true);
    files.delete("calls.tsv");
    files.delete("evidence/S1.tpe1");
    const mem = memoryStore();
    const err = await rejection(importRun(memorySource(files).source, options(mem.store, { evidenceOptional: true })));
    expect(err.errors.join("\n")).toMatch(/calls\.tsv/);
    expect(mem.saved).toEqual([]);
  });

  it("the dialog's notice says how to get re-call back", async () => {
    const { missingEvidenceNote } = await import("../src/components/google/DriveImportDialog");
    expect(missingEvidenceNote(2)).toMatch(/2 Pass-1 evidence files weren't readable.*read-only.*\.tpe1.*evidence folder/);
  });
});

describe("importing a crafted twain_run.json (H-new)", () => {
  async function withRun(patch: (run: Record<string, unknown>) => Record<string, unknown>) {
    const files = await exportFiles();
    const manifest = JSON.parse(dec.decode(files.get("twain_run.json")!)) as { run: Record<string, unknown> };
    files.set("twain_run.json", enc.encode(JSON.stringify({ ...manifest, run: patch(manifest.run) })));
    return files;
  }

  it.each([
    ["an empty run", () => ({})],
    ["a run without options.negativePatterns", (run: Record<string, unknown>) => ({ ...run, options: { chemistry: "auto" } })],
    ["a run without sampleNames", ({ sampleNames: _s, ...run }: Record<string, unknown>) => run],
  ])("refuses %s and writes nothing", async (_label, patch) => {
    const { source, reads } = memorySource(await withRun(patch));
    const mem = memoryStore();
    const err = await rejection(importRun(source, options(mem.store)));
    expect(err.errors.every((e) => /^twain_run\.json: run\..+ is missing or malformed\.$/.test(e))).toBe(true);
    expect(reads).toEqual(["twain_run.json"]);
    expect(mem.saved).toEqual([]);
    expect(mem.files.size).toBe(0);
  });

  it("drops a smuggled id, export receipts and telemetry from the saved record", async () => {
    const files = await withRun((run) => ({
      ...run,
      id: "run_victim",
      exports: [{ provider: "gdrive", destinationId: "d", exportedAt: EXPORTED_AT, webUrl: "javascript:alert(1)", files: [] }],
      telemetry: { injected: true },
    }));
    const mem = memoryStore();
    const res = await importRun(memorySource(files).source, options(mem.store));
    expect(res.kind).toBe("imported");
    const saved = mem.saved[0]!;
    expect(saved.id).toBe("run_new");
    expect(saved.exports).toBeUndefined();
    expect(saved.telemetry).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain("javascript:");
  });
});
