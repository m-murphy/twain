import { describe, expect, it } from "vitest";
import { summarizeExportProgress } from "../src/components/ExportProgressPanel";
import {
  buildQcSummaryTsv,
  buildRunExportBundle,
  selectExportEntries,
  type RunBundleReader,
  type RunExportOptions,
} from "../src/lib/export/bundle";
import { listExportDestinations } from "../src/lib/export/destinationRegistry";
import {
  latestReceiptsByProvider,
  runExportDestination,
  type ExportDestinationPlugin,
} from "../src/lib/export/runExportDestination";
import type { QcProfile } from "../src/lib/qcThresholds";
import { buildZipBlob } from "../src/lib/zip";
import type { ExportReceipt, RunRecord } from "../src/types";
import { fixtureQc, fixtureRun, memoryReader, readZipEntries, readZipTexts } from "./fixtures/exportRun";

const profile = { id: "default", name: "Default", thresholds: {} } as unknown as QcProfile;

describe("qc_summary.tsv synthesis", () => {
  it("emits the expected header, Pass-1 counters, formatted genomes and flags", () => {
    const run = fixtureRun();
    const expected =
      "sample\trole\tplate\twell\tstatus\tstatus_label\tinput_pairs\tdropped_primer_dimer\tpairs_merged\tpairs_joined\tpairs_dropped_ee\tpairs_dropped_n\tloci_called\tloci_total\tmedian_depth\test_genomes\tmoi\tflag_count\tflags\n" +
      "S1\tsample\tP1\tA1\tpass\tPass\t1000\t12\t900\t40\t30\t5\t160\t165\t250\t123.5\t2\t1\tcrosstalk;chimera\n" +
      "NTC1\tneg\t\t\tneg-ok\t\t12\t\t\t\t\t\t0\t165\t0\tNA\t0\t0\t\n";
    expect(buildQcSummaryTsv(fixtureQc(), run.demuxSummaries)).toBe(expected);
  });
});

describe("run export bundle builder", () => {
  const build = (run: RunRecord, options: Partial<RunExportOptions>, reader: RunBundleReader) =>
    buildRunExportBundle({ run, qc: fixtureQc(), profile }, { files: "compact", includeEvidence: false, includeManifest: false, ...options }, reader);

  it("selects the compact set without reading anything up front", () => {
    const run = fixtureRun();
    const mem = memoryReader(run);
    const entries = build(run, { files: "compact" }, mem.reader);
    expect(entries.map((e) => [e.relativePath, e.category])).toEqual([
      ["calls.tsv", "compact"],
      ["allele_data.txt", "compact"],
      ["allele_data_collapsed.txt", "compact"],
      ["qc_summary.tsv", "compact"],
      ["provenance.json", "compact"],
      ["db_bundle.tsv", "compact"],
    ]);
    expect(mem.reads).toEqual([]);
    expect(entries[0]!.size).toBe(9);
    expect(entries[0]!.contentType).toBe("text/tab-separated-values");
    expect(entries[4]!.contentType).toBe("application/json");
  });

  it("selects every saved output plus qc_summary.tsv in bundle order", () => {
    const run = fixtureRun();
    const entries = build(run, { files: "all" }, memoryReader(run).reader);
    expect(entries.map((e) => [e.relativePath, e.category])).toEqual([
      ["calibration.tsv", "output"],
      ["samples.tsv", "output"],
      ["calls.tsv", "compact"],
      ["allele_data.txt", "compact"],
      ["allele_data_collapsed.txt", "compact"],
      ["provenance.json", "compact"],
      ["db_bundle.tsv", "compact"],
      ["qc_summary.tsv", "compact"],
    ]);
  });

  it("reads entries lazily, one at a time, from the injected reader", async () => {
    const run = fixtureRun();
    const mem = memoryReader(run);
    const entries = build(run, { files: "compact" }, mem.reader);
    const calls = await entries[0]!.read();
    expect(new TextDecoder().decode(calls)).toBe("calls.tsv");
    expect(mem.reads).toEqual(["output:calls.tsv.gz"]);
    const qcEntry = entries.find((e) => e.relativePath === "qc_summary.tsv")!;
    expect(new TextDecoder().decode(await qcEntry.read())).toBe(buildQcSummaryTsv(fixtureQc(), run.demuxSummaries));
    expect(mem.reads).toEqual(["output:calls.tsv.gz"]);
  });

  it("adds calibration.tsv and per-sample evidence only when requested and cached", () => {
    const run = fixtureRun();
    const paths = (r: RunRecord, o: Partial<RunExportOptions>) =>
      build(r, o, memoryReader(r).reader).filter((e) => e.category === "evidence").map((e) => e.relativePath);
    expect(paths(run, { includeEvidence: false })).toEqual([]);
    expect(paths(run, { includeEvidence: true })).toEqual([
      "calibration.tsv",
      "evidence/S1.tpe1",
      "evidence/NTC1.tpe1",
    ]);
    expect(paths(fixtureRun({ hasEvidenceCache: false }), { includeEvidence: true })).toEqual([]);
    const all = build(run, { files: "all", includeEvidence: true }, memoryReader(run).reader).map((e) => e.relativePath);
    expect(all.filter((p) => p === "calibration.tsv")).toHaveLength(1);
    expect(all.slice(-2)).toEqual(["evidence/S1.tpe1", "evidence/NTC1.tpe1"]);
  });

  it("streams evidence one file at a time: each read loads only its sample, and the manifest re-reads nothing", async () => {
    const run = fixtureRun();
    const mem = memoryReader(run);
    const entries = buildRunExportBundle(
      { run, qc: fixtureQc(), profile },
      { files: "compact", includeEvidence: true, includeManifest: true },
      mem.reader
    );
    expect(mem.reads).toEqual([]);

    const evidence = entries.filter((e) => e.relativePath.startsWith("evidence/"));
    expect(evidence[0]!.size).toBeNull();
    expect(new TextDecoder().decode(await evidence[0]!.read())).toBe("tpe1:S1");
    expect(mem.reads).toEqual(["evidence:S1"]);
    await evidence[1]!.read();
    expect(mem.reads).toEqual(["evidence:S1", "evidence:NTC1"]);

    for (const e of entries.slice(0, -1)) if (!e.relativePath.startsWith("evidence/")) await e.read();
    const readsBeforeManifest = mem.reads.length;
    const manifest = JSON.parse(new TextDecoder().decode(await entries.at(-1)!.read())) as {
      includesEvidence: boolean;
      files: Array<{ path: string; bytes: number }>;
    };
    expect(mem.reads).toHaveLength(readsBeforeManifest);
    expect(manifest.includesEvidence).toBe(true);
    expect(manifest.files.filter((f) => f.path.startsWith("evidence/"))).toEqual([
      expect.objectContaining({ path: "evidence/S1.tpe1", bytes: "tpe1:S1".length }),
      expect.objectContaining({ path: "evidence/NTC1.tpe1", bytes: "tpe1:NTC1".length }),
    ]);
  });
});

describe("exporting only the ticked files", () => {
  it("neither reads nor lists unticked files in twain_run.json, and claims evidence only when all of it is ticked", async () => {
    const run = fixtureRun();
    const mem = memoryReader(run);
    const bundle = buildRunExportBundle(
      { run, qc: fixtureQc(), profile },
      { files: "all", includeEvidence: true, includeManifest: true },
      mem.reader
    );
    const ticked = bundle.map((e) => e.relativePath).filter((p) => !p.startsWith("evidence/") && p !== "samples.tsv");
    const chosen = selectExportEntries(bundle, ticked);
    expect(chosen.map((e) => e.relativePath)).toEqual(ticked);
    for (const e of chosen) await e.read();
    expect(mem.reads.some((r) => r.startsWith("evidence:"))).toBe(false);
    expect(mem.reads).not.toContain("output:samples.tsv.gz");
    const manifest = JSON.parse(new TextDecoder().decode(await chosen.at(-1)!.read())) as {
      includesEvidence: boolean;
      files: Array<{ path: string }>;
    };
    expect(manifest.files.map((f) => f.path)).toEqual(ticked.filter((p) => p !== "twain_run.json"));
    expect(manifest.includesEvidence).toBe(false);

    const all = selectExportEntries(bundle, bundle.map((e) => e.relativePath));
    const full = JSON.parse(new TextDecoder().decode(await all.at(-1)!.read())) as { includesEvidence: boolean; files: unknown[] };
    expect(full.includesEvidence).toBe(true);
    expect(full.files).toHaveLength(bundle.length - 1);
  });

  it("leaves non-manifest entries untouched and drops a manifest that isn't ticked", () => {
    const run = fixtureRun();
    const bundle = buildRunExportBundle(
      { run, qc: fixtureQc(), profile },
      { files: "compact", includeEvidence: false, includeManifest: true },
      memoryReader(run).reader
    );
    const chosen = selectExportEntries(bundle, ["calls.tsv"]);
    expect(chosen).toEqual([bundle[0]]);
  });
});

describe("ZIP bundle builder", () => {
  it("writes Unix 0755 permissions for .sh entries and explicit executable entries", async () => {
    const enc = new TextEncoder();
    const blob = buildZipBlob([
      { name: "bundle/run.sh", data: enc.encode("#!/usr/bin/env bash\n") },
      { name: "bundle/tool", data: enc.encode("bin"), executable: true },
      { name: "bundle/plain.sh", data: enc.encode("# not exec"), executable: false },
      { name: "bundle/data.tsv", data: enc.encode("a\tb\n") },
    ]);
    const entries = readZipEntries(new Uint8Array(await blob.arrayBuffer()));
    expect(entries.size).toBe(4);

    const expectedExec = (0o100755 << 16) >>> 0;
    expect(entries.get("bundle/run.sh")).toMatchObject({ versionMadeBy: 0x0314, externalAttrs: expectedExec });
    expect(entries.get("bundle/tool")).toMatchObject({ versionMadeBy: 0x0314, externalAttrs: expectedExec });
    expect(entries.get("bundle/plain.sh")).toMatchObject({ versionMadeBy: 20, externalAttrs: 0 });
    expect(entries.get("bundle/data.tsv")).toMatchObject({ versionMadeBy: 20, externalAttrs: 0 });
  });
});

describe("export destination registry & runner", () => {
  const zip = () => listExportDestinations().find((d) => d.id === "zip")!;

  async function exportZip(run = fixtureRun()) {
    const notes: string[] = [];
    const downloads: Array<{ blob: Blob; fileName: string }> = [];
    const receipt = await runExportDestination(zip(), {
      source: { run, qc: fixtureQc(), profile },
      reader: memoryReader(run).reader,
      notify: (m) => notes.push(m),
      download: (blob, fileName) => downloads.push({ blob, fileName }),
    });
    return { notes, downloads, receipt };
  }

  it("discovers destination plug-ins with ZIP download first", () => {
    const destinations = listExportDestinations();
    expect(destinations[0]!.id).toBe("zip");
    expect(destinations[0]!.label).toBe("Full Run Bundle (.zip)");
    const orders = destinations.map((d) => d.order);
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
  });

  it("downloads <run>_twain_results.zip with every output, qc_summary.tsv and twain_run.json last", async () => {
    const run = fixtureRun();
    const { downloads, notes, receipt } = await exportZip(run);
    expect(downloads).toHaveLength(1);
    expect(downloads[0]!.fileName).toBe("Plate7_twain_results.zip");
    const entries = await readZipTexts(downloads[0]!.blob);
    expect([...entries.keys()]).toEqual([
      "Plate7/calibration.tsv",
      "Plate7/samples.tsv",
      "Plate7/calls.tsv",
      "Plate7/allele_data.txt",
      "Plate7/allele_data_collapsed.txt",
      "Plate7/provenance.json",
      "Plate7/db_bundle.tsv",
      "Plate7/qc_summary.tsv",
      "Plate7/twain_run.json",
    ]);
    expect(entries.get("Plate7/calls.tsv")).toBe("calls.tsv");
    const manifest = JSON.parse(entries.get("Plate7/twain_run.json")!) as { files: Array<{ path: string }> };
    expect(manifest.files.map((f) => f.path)).toEqual([...entries.keys()].slice(0, -1).map((k) => k.slice("Plate7/".length)));
    expect(notes[0]).toBe("Assembling ZIP bundle from OPFS…");
    expect(notes.at(-1)).toMatch(/^Exported Plate7_twain_results\.zip \(.+\)$/);
    expect(receipt).toMatchObject({
      provider: "zip",
      destinationId: "zip",
      destinationLabel: "Plate7_twain_results.zip",
      includedEvidence: false,
      partial: false,
    });
    expect(receipt!.files).toHaveLength(9);
    expect(receipt!.files.every((f) => f.ok)).toBe(true);
  });

  it("reports read failures with the error message and no receipt", async () => {
    const run = fixtureRun();
    const notes: string[] = [];
    const reader = memoryReader(run).reader;
    const receipt = await runExportDestination(zip(), {
      source: { run, qc: fixtureQc(), profile },
      reader: { ...reader, readOutput: async () => { throw new Error("OPFS read failed"); } },
      notify: (m) => notes.push(m),
      download: () => { throw new Error("should not download"); },
    });
    expect(receipt).toBeNull();
    expect(notes.at(-1)).toBe("OPFS read failed");
  });

  it("falls back to 'ZIP export failed' for non-Error failures", async () => {
    const run = fixtureRun();
    const notes: string[] = [];
    await runExportDestination(zip(), {
      source: { run, qc: fixtureQc(), profile },
      reader: { ...memoryReader(run).reader, readOutput: () => Promise.reject("nope") },
      notify: (m) => notes.push(m),
      download: () => {},
    });
    expect(notes.at(-1)).toBe("ZIP export failed");
  });

  it("exports to a dialog-chosen destination without calling choose()", async () => {
    const run = fixtureRun();
    const seen: Array<{ folder: string; paths: string[] }> = [];
    const plugin: ExportDestinationPlugin<{ folder: string }> = {
      id: "fake",
      label: "Fake",
      order: 99,
      description: "",
      available: () => true,
      choose: () => {
        throw new Error("choose() must not run when the dialog already chose");
      },
      bundleOptions: () => ({ files: "compact", includeEvidence: false, includeManifest: true }),
      async export(bundle, d) {
        seen.push({ folder: d.folder, paths: bundle.map((e) => e.relativePath) });
        return {
          provider: "gdrive",
          destinationId: "gdrive",
          destinationLabel: d.folder,
          exportedAt: "2026-01-01T00:00:00.000Z",
          includedEvidence: false,
          files: [],
          partial: false,
        };
      },
    };
    const receipt = await runExportDestination(plugin, {
      source: { run, qc: fixtureQc(), profile },
      reader: memoryReader(run).reader,
      notify: () => {},
      download: () => {},
      destination: { folder: "Team/Plate7" },
    });
    expect(receipt?.destinationLabel).toBe("Team/Plate7");
    expect(seen[0]!.folder).toBe("Team/Plate7");
    expect(seen[0]!.paths.at(-1)).toBe("twain_run.json");
  });

  it("keeps the newest non-ZIP receipt for each provider", () => {
    const receipt = (provider: ExportReceipt["provider"], exportedAt: string): ExportReceipt => ({
      provider,
      destinationId: provider,
      destinationLabel: provider,
      exportedAt,
      includedEvidence: false,
      files: [],
      partial: false,
    });
    const latest = latestReceiptsByProvider([
      receipt("gdrive", "2026-01-01T00:00:00.000Z"),
      receipt("zip", "2026-03-01T00:00:00.000Z"),
      receipt("gdrive", "2026-02-01T00:00:00.000Z"),
      receipt("s3", "2026-01-15T00:00:00.000Z"),
    ]);
    expect(latest.map((r) => [r.provider, r.exportedAt])).toEqual([
      ["gdrive", "2026-02-01T00:00:00.000Z"],
      ["s3", "2026-01-15T00:00:00.000Z"],
    ]);
    expect(latestReceiptsByProvider(undefined)).toEqual([]);
  });
});

describe("export progress summary", () => {
  it("uses bytes when reported, falls back to file counts, and reports 0% initially", () => {
    expect(
      summarizeExportProgress({ done: 1, total: 4, path: "calls.tsv", bytesDone: 2048, bytesTotal: 8192 })
    ).toEqual({ percent: 25, detail: "1 of 4 files · 2.0 KB of 8.0 KB" });
    expect(summarizeExportProgress({ done: 3, total: 4, path: "x" })).toEqual({ percent: 75, detail: "3 of 4 files" });
    expect(summarizeExportProgress(null)).toEqual({ percent: 0, detail: "Starting…" });
    expect(summarizeExportProgress({ done: 0, total: 0, path: "", bytesDone: 0, bytesTotal: 0 }).percent).toBe(0);
  });
});
