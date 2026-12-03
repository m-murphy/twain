import { describe, expect, it } from "vitest";
import { runExportDestination, type ExportProgress } from "../src/lib/export/destinationRegistry";
import {
  createGDriveDestination,
  driveExportFolderName,
  type DriveExportChoice,
} from "../src/lib/export/destinations/gdrive";
import type { QcProfile } from "../src/lib/qcThresholds";
import { fixtureQc, fixtureRun, memoryReader } from "./fixtures/exportRun";

const profile = { id: "default", name: "Default", thresholds: {} } as unknown as QcProfile;
const TOKEN = "ya29.secret-token";

interface Upload {
  name: string;
  parents: string[];
  body: string;
  startedAt: number;
  finishedAt: number;
}

/**
 * A fake Drive: folder creates answer immediately; uploads finish a few ticks later so that
 * concurrency shows. `fail` maps a file name (or "folder") to an HTTP status.
 */
function fakeDrive(fail: Record<string, number> = {}) {
  let clock = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const folders: Array<{ name: string; parents: string[]; url: string }> = [];
  const uploads: Upload[] = [];
  const authHeaders = new Set<string>();

  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    authHeaders.add(new Headers(init?.headers).get("Authorization") ?? "");
    if (url.startsWith("https://www.googleapis.com/drive/v3/files")) {
      const meta = JSON.parse(String(init?.body)) as { name: string; parents: string[] };
      folders.push({ ...meta, url });
      if (fail.folder) return new Response("{}", { status: fail.folder });
      return Response.json({ id: `folder-${folders.length}`, name: meta.name, mimeType: "application/vnd.google-apps.folder" });
    }
    const raw = new TextDecoder().decode(init?.body as Uint8Array);
    const meta = JSON.parse(raw.split("\r\n\r\n")[1]!.split("\r\n")[0]!) as { name: string; parents: string[] };
    const body = raw.split("\r\n\r\n")[2]!.split("\r\n--")[0]!;
    const startedAt = ++clock;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight--;
    uploads.push({ ...meta, body, startedAt, finishedAt: ++clock });
    const status = fail[meta.name];
    if (status) return new Response("{}", { status });
    return Response.json({ id: `file-${meta.name}`, name: meta.name });
  };
  return {
    fetch: fetch as typeof globalThis.fetch,
    folders,
    uploads,
    authHeaders,
    maxInFlight: () => maxInFlight,
  };
}

function setup(fail: Record<string, number> = {}) {
  const drive = fakeDrive(fail);
  const plugin = createGDriveDestination({
    rest: () => ({ fetch: drive.fetch, getToken: async () => TOKEN, retry: { sleep: async () => {}, random: () => 0 } }),
    pickFolder: async () => null,
    now: () => new Date(2026, 11, 3, 9, 5),
  });
  return { drive, plugin };
}

const choice = (patch: Partial<DriveExportChoice> = {}): DriveExportChoice => ({
  folderId: "team-folder",
  folderName: "Team results",
  files: "compact",
  includeEvidence: false,
  ...patch,
});

async function exportRun(plugin: ReturnType<typeof setup>["plugin"], destination: DriveExportChoice) {
  const run = fixtureRun();
  const notes: string[] = [];
  const progress: ExportProgress[] = [];
  const receipt = await runExportDestination(plugin, {
    source: { run, qc: fixtureQc(), profile },
    reader: memoryReader(run).reader,
    notify: (m) => notes.push(m),
    download: () => {
      throw new Error("Drive export must not download");
    },
    onProgress: (p) => progress.push(structuredClone(p)),
    destination,
  });
  return { receipt, notes, progress };
}

describe("Drive export folder name", () => {
  it("is <runName>_twain_<YYYYMMDD-HHmm> in local time", () => {
    expect(driveExportFolderName("Plate7", new Date(2026, 0, 2, 3, 4))).toBe("Plate7_twain_20260102-0304");
  });
});

describe("Google Drive export destination", () => {
  it("creates a dated subfolder in the chosen folder and uploads the compact files, manifest last", async () => {
    const { drive, plugin } = setup();
    const { receipt } = await exportRun(plugin, choice());

    expect(drive.folders).toHaveLength(1);
    expect(drive.folders[0]).toMatchObject({ name: "Plate7_twain_20261203-0905", parents: ["team-folder"] });
    expect(new URL(drive.folders[0]!.url).searchParams.get("supportsAllDrives")).toBe("true");

    const names = drive.uploads.map((u) => u.name);
    expect(names.slice().sort()).toEqual(
      [
        "calls.tsv",
        "allele_data.txt",
        "allele_data_collapsed.txt",
        "qc_summary.tsv",
        "provenance.json",
        "db_bundle.tsv",
        "twain_run.json",
      ].sort()
    );
    expect(drive.uploads.every((u) => u.parents[0] === "folder-1")).toBe(true);

    const manifest = drive.uploads.find((u) => u.name === "twain_run.json")!;
    const others = drive.uploads.filter((u) => u !== manifest);
    expect(manifest.startedAt).toBeGreaterThan(Math.max(...others.map((u) => u.finishedAt)));
    expect((JSON.parse(manifest.body) as { files: Array<{ path: string }> }).files.map((f) => f.path)).toHaveLength(6);

    expect(receipt).toMatchObject({
      provider: "gdrive",
      destinationId: "folder-1",
      webUrl: "https://drive.google.com/drive/folders/folder-1",
      exportedAt: new Date(2026, 11, 3, 9, 5).toISOString(),
      includedEvidence: false,
      partial: false,
    });
    expect(receipt!.destinationLabel).toContain("Plate7_twain_20261203-0905");
    expect(receipt!.files.map((f) => f.path).at(-1)).toBe("twain_run.json");
    expect(receipt!.files.every((f) => f.ok)).toBe(true);
    expect(receipt!.files.find((f) => f.path === "calls.tsv")!.bytes).toBe("calls.tsv".length);
  });

  it("never reuses a folder: each export creates its own", async () => {
    const { drive, plugin } = setup();
    await exportRun(plugin, choice());
    await exportRun(plugin, choice());
    expect(drive.folders).toHaveLength(2);
    expect(new Set(drive.uploads.map((u) => u.parents[0]))).toEqual(new Set(["folder-1", "folder-2"]));
  });

  it("uploads at most 3 files at once", async () => {
    const { drive, plugin } = setup();
    await exportRun(plugin, choice({ files: "all" }));
    expect(drive.uploads).toHaveLength(9);
    expect(drive.maxInFlight()).toBe(3);
  });

  it("uploads qc_summary.tsv with the bytes the bundle builder produces", async () => {
    const { drive, plugin } = setup();
    await exportRun(plugin, choice());
    const uploaded = drive.uploads.find((u) => u.name === "qc_summary.tsv")!.body;
    expect(uploaded.startsWith("sample\trole\tplate\twell\tstatus")).toBe(true);
    expect(uploaded).toContain("S1\tsample\tP1\tA1\tpass\tPass\t1000");
  });

  it("reports per-file and overall byte progress ending at 100%", async () => {
    const { plugin } = setup();
    const { progress } = await exportRun(plugin, choice());
    const last = progress.at(-1)!;
    expect(last.done).toBe(7);
    expect(last.total).toBe(7);
    expect(last.files!.map((f) => f.state)).toEqual(Array(7).fill("done"));
    expect(last.bytesTotal).toBeGreaterThan(0);
    expect(last.bytesDone).toBe(last.bytesTotal);
    expect(progress.some((p) => p.files!.some((f) => f.state === "active"))).toBe(true);
  });

  it("stores no token anywhere in the receipt", async () => {
    const { drive, plugin } = setup();
    const { receipt } = await exportRun(plugin, choice());
    expect(drive.authHeaders).toEqual(new Set([`Bearer ${TOKEN}`]));
    expect(JSON.stringify(receipt)).not.toContain(TOKEN);
    expect(JSON.stringify(receipt)).not.toContain("ya29");
  });

  it("gives a clear read-only error and no receipt when the folder can't be created", async () => {
    const { drive, plugin } = setup({ folder: 403 });
    const { receipt, notes } = await exportRun(plugin, choice());
    expect(receipt).toBeNull();
    expect(drive.uploads).toHaveLength(0);
    expect(notes.at(-1)).toMatch(/“Team results”/);
    expect(notes.at(-1)).toMatch(/read-only|can't add files/i);
  });

  it("reports a partial failure as partial and leaves the manifest out", async () => {
    const { drive, plugin } = setup({ "allele_data.txt": 404 });
    const { receipt, notes } = await exportRun(plugin, choice());
    expect(drive.uploads.map((u) => u.name)).not.toContain("twain_run.json");
    expect(receipt!.partial).toBe(true);
    expect(receipt!.files.find((f) => f.path === "allele_data.txt")!.ok).toBe(false);
    expect(receipt!.files.find((f) => f.path === "twain_run.json")!.ok).toBe(false);
    expect(receipt!.files.find((f) => f.path === "calls.tsv")!.ok).toBe(true);
    expect(notes.at(-1)).toMatch(/^Partially saved .*5 of 7 files/);
  });

  it("fails with no receipt when every upload fails", async () => {
    const { plugin } = setup(
      Object.fromEntries(
        ["calls.tsv", "allele_data.txt", "allele_data_collapsed.txt", "qc_summary.tsv", "provenance.json", "db_bundle.tsv"].map(
          (n) => [n, 403]
        )
      )
    );
    const { receipt, notes } = await exportRun(plugin, choice());
    expect(receipt).toBeNull();
    expect(notes.at(-1)).toMatch(/^Couldn't upload/);
  });

  it("stops without a receipt when cancelled", async () => {
    const { plugin } = setup();
    const run = fixtureRun();
    const ac = new AbortController();
    const notes: string[] = [];
    const receipt = await runExportDestination(plugin, {
      source: { run, qc: fixtureQc(), profile },
      reader: memoryReader(run).reader,
      notify: (m) => notes.push(m),
      download: () => {},
      onProgress: (p) => {
        if (p.files?.some((f) => f.state === "done")) ac.abort();
      },
      signal: ac.signal,
      destination: choice(),
    });
    expect(receipt).toBeNull();
  });
});
