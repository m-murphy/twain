import { describe, expect, it } from "vitest";
import { buildRunExportBundle } from "../src/lib/export/bundle";
import {
  latestReceiptsByProvider,
  listExportDestinations,
  runExportDestination,
  type ExportDestinationPlugin,
} from "../src/lib/export/destinationRegistry";
import type { QcProfile } from "../src/lib/qcThresholds";
import type { ExportReceipt } from "../src/types";
import { fixtureQc, fixtureRun, memoryReader } from "./fixtures/exportRun";

const profile = { id: "default", name: "Default", thresholds: {} } as unknown as QcProfile;

/** Lists the stored entries of a STORE-method ZIP by walking its local file headers. */
async function unzip(blob: Blob): Promise<Map<string, string>> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(buf.buffer);
  const out = new Map<string, string>();
  let p = 0;
  while (view.getUint32(p, true) === 0x04034b50) {
    const size = view.getUint32(p + 18, true);
    const nameLen = view.getUint16(p + 26, true);
    const extraLen = view.getUint16(p + 28, true);
    const name = new TextDecoder().decode(buf.subarray(p + 30, p + 30 + nameLen));
    const start = p + 30 + nameLen + extraLen;
    out.set(name, new TextDecoder().decode(buf.subarray(start, start + size)));
    p = start + size;
  }
  return out;
}

describe("export destination registry", () => {
  it("discovers destination plug-ins with ZIP download first", () => {
    const destinations = listExportDestinations();
    expect(destinations[0]!.id).toBe("zip");
    expect(destinations[0]!.label).toBe("Full Run Bundle (.zip)");
    const orders = destinations.map((d) => d.order);
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
  });
});

describe("ZIP download destination", () => {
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

  it("downloads <run>_twain_results.zip with every output, qc_summary.tsv and twain_run.json last", async () => {
    const run = fixtureRun();
    const { downloads, notes, receipt } = await exportZip(run);
    expect(downloads).toHaveLength(1);
    expect(downloads[0]!.fileName).toBe("Plate7_twain_results.zip");
    const entries = await unzip(downloads[0]!.blob);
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

  it("produces the same entries as the bundle builder", async () => {
    const run = fixtureRun();
    const { downloads } = await exportZip(run);
    const entries = await unzip(downloads[0]!.blob);
    const bundle = buildRunExportBundle(
      { run, qc: fixtureQc(), profile },
      { files: "all", includeEvidence: false, includeManifest: true },
      memoryReader(run).reader
    );
    for (const e of bundle.slice(0, -1)) {
      expect(entries.get(`Plate7/${e.relativePath}`)).toBe(new TextDecoder().decode(await e.read()));
    }
  });
});

describe("destinations with their own dialog", () => {
  it("exports to the destination the dialog chose without calling choose()", async () => {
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
        return { ...receiptFor("gdrive"), destinationLabel: d.folder };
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
});

function receiptFor(provider: ExportReceipt["provider"]): ExportReceipt {
  return {
    provider,
    destinationId: provider,
    destinationLabel: provider,
    exportedAt: "2026-01-01T00:00:00.000Z",
    includedEvidence: false,
    files: [],
    partial: false,
  };
}

describe("latest receipt per provider", () => {
  const receipt = (provider: ExportReceipt["provider"], exportedAt: string): ExportReceipt => ({
    provider,
    destinationId: provider,
    destinationLabel: provider,
    exportedAt,
    includedEvidence: false,
    files: [],
    partial: false,
  });

  it("keeps the newest non-ZIP receipt for each provider", () => {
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
