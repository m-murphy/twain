import { describe, expect, it } from "vitest";
import {
  buildQcSummaryTsv,
  buildRunExportBundle,
  selectExportEntries,
  type RunBundleReader,
  type RunExportOptions,
} from "../src/lib/export/bundle";
import type { QcProfile } from "../src/lib/qcThresholds";
import type { RunRecord } from "../src/types";
import { fixtureQc, fixtureRun, memoryReader } from "./fixtures/exportRun";

describe("qc_summary.tsv synthesis", () => {
  it("is byte-identical to the pre-refactor Run Detail output", () => {
    const run = fixtureRun();
    const expected =
      "sample\trole\tplate\twell\tstatus\tstatus_label\tinput_pairs\tdropped_primer_dimer\tpairs_merged\tpairs_joined\tpairs_dropped_ee\tpairs_dropped_n\tloci_called\tloci_total\tmedian_depth\test_genomes\tmoi\tflag_count\tflags\n" +
      "S1\tsample\tP1\tA1\tpass\tPass\t1000\t12\t900\t40\t30\t5\t160\t165\t250\t123.5\t2\t1\tcrosstalk;chimera\n" +
      "NTC1\tneg\t\t\tneg-ok\t\t12\t\t\t\t\t\t0\t165\t0\tNA\t0\t0\t\n";
    expect(buildQcSummaryTsv(fixtureQc(), run.demuxSummaries)).toBe(expected);
  });
});

describe("run export bundle builder", () => {
  const profile = { id: "default", name: "Default", thresholds: {} } as unknown as QcProfile;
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

  it("selects every saved output plus qc_summary.tsv in the order the ZIP always used", () => {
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

  it("writes the same qc_summary.tsv bytes for the Drive (compact) and ZIP (all) selections", async () => {
    const run = fixtureRun();
    const qcBytes = async (files: RunExportOptions["files"]) => {
      const entry = build(run, { files, includeManifest: true }, memoryReader(run).reader).find(
        (e) => e.relativePath === "qc_summary.tsv"
      )!;
      return [...(await entry.read())];
    };
    const drive = await qcBytes("compact");
    expect(drive).toEqual([...new TextEncoder().encode(buildQcSummaryTsv(fixtureQc(), run.demuxSummaries))]);
    expect(drive).toEqual(await qcBytes("all"));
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
    // With all outputs, calibration.tsv is already present as an output and isn't duplicated.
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
    await evidence[0]!.read();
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

  it("reads evidence from the evidence cache", async () => {
    const run = fixtureRun();
    const mem = memoryReader(run);
    const ev = build(run, { includeEvidence: true }, mem.reader).find((e) => e.relativePath === "evidence/S1.tpe1")!;
    expect(ev.size).toBeNull();
    expect(new TextDecoder().decode(await ev.read())).toBe("tpe1:S1");
    expect(mem.reads).toEqual(["evidence:S1"]);
  });
});

describe("exporting only the ticked files", () => {
  const profile = { id: "default", name: "Default", thresholds: {} } as unknown as QcProfile;

  it("neither reads nor lists unticked files in twain_run.json, and claims evidence only when all of it is ticked", async () => {
    const run = fixtureRun();
    const mem = memoryReader(run);
    const bundle = buildRunExportBundle(
      { run, qc: fixtureQc(), profile },
      { files: "all", includeEvidence: true, includeManifest: true },
      mem.reader
    );
    // The user unticks the per-sample evidence and the non-compact outputs.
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

    // With every evidence file ticked the manifest says so.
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
