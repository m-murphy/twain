import { describe, expect, it } from "vitest";
import { buildRunExportBundle } from "../src/lib/export/bundle";
import type { ExportProgress } from "../src/lib/export/destinationRegistry";
import { sha256Hex } from "../src/lib/export/manifest";
import {
  driveEvidenceOption,
  driveExportFolderName,
  uploadBundleToDrive,
  type DriveExportChoice,
  type DriveExportDeps,
} from "../src/lib/google/driveExport";
import type { QcProfile } from "../src/lib/qcThresholds";
import type { ExportReceipt } from "../src/types";
import { fixtureQc, fixtureRun, memoryReader } from "./fixtures/exportRun";

const profile = { id: "default", name: "Default", thresholds: {} } as unknown as QcProfile;
const TOKEN = "ya29.secret-token";
const KIB = 1024;
const enc = new TextEncoder();
const dec = new TextDecoder();

interface Upload {
  name: string;
  parents: string[];
  body?: string;
  bytes: Uint8Array;
  via: "multipart" | "resumable";
  startedAt: number;
  finishedAt: number;
}

interface Session {
  name: string;
  parents: string[];
  total: number;
  parts: Uint8Array[];
  received: number;
  startedAt: number;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/**
 * Fake Drive backend. `fail` maps a file name (or `"folder"`) to an HTTP status, and
 * `"chunk:<name>"` to a status for that file's first resumable chunk only. When `gateMultipart` is
 * true, multipart uploads pause on deferred promises until released by the test.
 */
function fakeDrive(fail: Record<string, number> = {}, opts: { gateMultipart?: boolean } = {}) {
  let clock = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let gating = opts.gateMultipart ?? false;
  const pending: Array<() => void> = [];
  let pendingWaiter: { count: number; resolve: () => void } | null = null;
  const folders: Array<{ id: string; name: string; parents: string[]; url: string }> = [];
  const uploads: Upload[] = [];
  const sessions = new Map<string, Session>();
  const chunkRanges: string[] = [];
  const authHeaders = new Set<string>();
  const failedChunks = new Set<string>();

  const notifyPending = () => {
    if (pendingWaiter && pending.length >= pendingWaiter.count) {
      const resolve = pendingWaiter.resolve;
      pendingWaiter = null;
      resolve();
    }
  };

  const putChunk = (session: Session, headers: Headers, chunk: Uint8Array): Response => {
    const range = headers.get("Content-Range")!;
    chunkRanges.push(`${session.name} ${range}`);
    const failStatus = fail[`chunk:${session.name}`];
    if (failStatus && !failedChunks.has(session.name)) {
      failedChunks.add(session.name);
      return new Response("{}", { status: failStatus });
    }
    if (!range.startsWith("bytes */")) {
      session.parts.push(chunk.slice());
      session.received += chunk.byteLength;
    }
    if (session.received < session.total) {
      const ranged: Record<string, string> = session.received > 0 ? { Range: `bytes=0-${session.received - 1}` } : {};
      return new Response(null, { status: 308, headers: ranged });
    }
    const bytes = concat(session.parts);
    uploads.push({
      name: session.name,
      parents: session.parents,
      bytes,
      via: "resumable",
      startedAt: session.startedAt,
      finishedAt: ++clock,
    });
    return Response.json({ id: `file-${session.name}`, name: session.name });
  };

  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    authHeaders.add(headers.get("Authorization") ?? "");
    if (url.startsWith("https://www.googleapis.com/drive/v3/files")) {
      const meta = JSON.parse(String(init?.body)) as { name: string; parents: string[] };
      const id = `folder-${folders.length + 1}`;
      folders.push({ id, ...meta, url });
      if (fail.folder) return new Response("{}", { status: fail.folder });
      return Response.json({ id, name: meta.name, mimeType: "application/vnd.google-apps.folder" });
    }
    const session = sessions.get(url);
    if (session) return putChunk(session, headers, init?.body as Uint8Array);
    if (new URL(url).searchParams.get("uploadType") === "resumable") {
      const meta = JSON.parse(String(init?.body)) as { name: string; parents: string[] };
      const location = `https://upload.example/session-${sessions.size + 1}`;
      const total = Number(headers.get("X-Upload-Content-Length"));
      sessions.set(location, { ...meta, total, parts: [], received: 0, startedAt: ++clock });
      return new Response(null, { status: 200, headers: { Location: location } });
    }
    const raw = dec.decode(init?.body as Uint8Array);
    const meta = JSON.parse(raw.split("\r\n\r\n")[1]!.split("\r\n")[0]!) as { name: string; parents: string[] };
    const body = raw.split("\r\n\r\n")[2]!.split("\r\n--")[0]!;
    const startedAt = ++clock;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    if (gating) {
      await new Promise<void>((resolve) => {
        pending.push(resolve);
        notifyPending();
      });
    }
    inFlight--;
    uploads.push({ ...meta, body, bytes: enc.encode(body), via: "multipart", startedAt, finishedAt: ++clock });
    const status = fail[meta.name];
    if (status) return new Response("{}", { status });
    return Response.json({ id: `file-${meta.name}`, name: meta.name });
  };

  return {
    fetch: fetch as typeof globalThis.fetch,
    folders,
    uploads,
    chunkRanges,
    authHeaders,
    pending,
    maxInFlight: () => maxInFlight,
    waitForPending: (count: number) =>
      pending.length >= count ? Promise.resolve() : new Promise<void>((resolve) => (pendingWaiter = { count, resolve })),
    releaseOne: () => pending.shift()?.(),
    releaseAll: () => {
      gating = false;
      while (pending.length > 0) pending.shift()!();
    },
  };
}

const choice = (patch: Partial<DriveExportChoice> = {}): DriveExportChoice => ({
  folderId: "team-folder",
  folderName: "Team results",
  files: "compact",
  includeEvidence: false,
  ...patch,
});

async function exportRun(
  drive: ReturnType<typeof fakeDrive>,
  destination: DriveExportChoice,
  opts: {
    mem?: ReturnType<typeof memoryReader>;
    signal?: AbortSignal;
    onProgress?: (p: ExportProgress) => void;
    deps?: Partial<DriveExportDeps>;
  } = {}
) {
  const run = fixtureRun();
  const mem = opts.mem ?? memoryReader(run);
  const notes: string[] = [];
  const progress: ExportProgress[] = [];
  const bundle = buildRunExportBundle(
    { run, qc: fixtureQc(), profile },
    { files: destination.files, includeEvidence: destination.includeEvidence, includeManifest: true },
    mem.reader
  );
  let receipt: ExportReceipt | null = null;
  try {
    receipt = await uploadBundleToDrive(
      bundle,
      destination,
      {
        run,
        notify: (m) => notes.push(m),
        download: () => {
          throw new Error("Drive export must not download");
        },
        onProgress: (p) => {
          progress.push(p);
          opts.onProgress?.(p);
        },
        signal: opts.signal ?? new AbortController().signal,
      },
      {
        rest: { fetch: drive.fetch, getToken: async () => TOKEN, retry: { sleep: async () => {}, random: () => 0 } },
        now: new Date(2026, 11, 3, 9, 5),
        ...opts.deps,
      }
    );
  } catch (err) {
    notes.push(err instanceof Error ? err.message : "Google Drive export failed");
  }
  return { receipt, notes, progress };
}

describe("Drive export folder name", () => {
  it("is <runName>_twain_<YYYYMMDD-HHmm> in local time", () => {
    expect(driveExportFolderName("Plate7", new Date(2026, 0, 2, 3, 4))).toBe("Plate7_twain_20260102-0304");
  });
});

describe("Google Drive export destination", () => {
  it("creates a dated subfolder in the chosen folder and uploads the compact files, manifest last", async () => {
    const drive = fakeDrive();
    const { receipt } = await exportRun(drive, choice());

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
    expect((JSON.parse(manifest.body!) as { files: Array<{ path: string }> }).files.map((f) => f.path)).toHaveLength(6);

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
    const drive = fakeDrive();
    await exportRun(drive, choice());
    await exportRun(drive, choice());
    expect(drive.folders).toHaveLength(2);
    expect(new Set(drive.uploads.map((u) => u.parents[0]))).toEqual(new Set(["folder-1", "folder-2"]));
  });

  it("uploads at most 3 files at once", async () => {
    const drive = fakeDrive({}, { gateMultipart: true });
    const done = exportRun(drive, choice({ files: "all" }));
    await drive.waitForPending(3);
    expect(drive.pending).toHaveLength(3);
    drive.releaseOne();
    await drive.waitForPending(3);
    expect(drive.pending).toHaveLength(3);
    drive.releaseAll();
    await done;
    expect(drive.uploads).toHaveLength(9);
    expect(drive.maxInFlight()).toBe(3);
  });

  it("uploads qc_summary.tsv with the bytes the bundle builder produces", async () => {
    const drive = fakeDrive();
    await exportRun(drive, choice());
    const uploaded = drive.uploads.find((u) => u.name === "qc_summary.tsv")!.body!;
    expect(uploaded.startsWith("sample\trole\tplate\twell\tstatus")).toBe(true);
    expect(uploaded).toContain("S1\tsample\tP1\tA1\tpass\tPass\t1000");
  });

  it("reports per-file and overall byte progress ending at 100%", async () => {
    const { progress } = await exportRun(fakeDrive(), choice());
    const last = progress.at(-1)!;
    expect(last.done).toBe(7);
    expect(last.total).toBe(7);
    expect(last.files!.map((f) => f.state)).toEqual(Array(7).fill("done"));
    expect(last.bytesTotal).toBeGreaterThan(0);
    expect(last.bytesDone).toBe(last.bytesTotal);
    expect(progress.some((p) => p.files!.some((f) => f.state === "active"))).toBe(true);
  });

  it("names the file each progress event is about, even with uploads running in parallel", async () => {
    const { progress } = await exportRun(fakeDrive(), choice());
    let checked = 0;
    for (let i = 1; i < progress.length; i++) {
      const before = progress[i - 1]!.files!;
      const changed = progress[i]!.files!.filter((f, j) => f.state !== before[j]!.state || f.bytesDone !== before[j]!.bytesDone);
      if (changed.length !== 1) continue;
      expect(progress[i]!.path).toBe(changed[0]!.path);
      checked++;
    }
    expect(checked).toBeGreaterThan(7);
  });

  it("stores no token anywhere in the receipt", async () => {
    const drive = fakeDrive();
    const { receipt } = await exportRun(drive, choice());
    expect(drive.authHeaders).toEqual(new Set([`Bearer ${TOKEN}`]));
    expect(JSON.stringify(receipt)).not.toContain(TOKEN);
    expect(JSON.stringify(receipt)).not.toContain("ya29");
  });

  it("gives a clear read-only error and no receipt when the folder can't be created", async () => {
    const drive = fakeDrive({ folder: 403 });
    const { receipt, notes } = await exportRun(drive, choice());
    expect(receipt).toBeNull();
    expect(drive.uploads).toHaveLength(0);
    expect(notes.at(-1)).toMatch(/“Team results”/);
    expect(notes.at(-1)).toMatch(/read-only|can't add files/i);
  });

  it("reports a partial failure as partial and leaves the manifest out", async () => {
    const drive = fakeDrive({ "allele_data.txt": 404 });
    const { receipt, notes } = await exportRun(drive, choice());
    expect(drive.uploads.map((u) => u.name)).not.toContain("twain_run.json");
    expect(receipt!.partial).toBe(true);
    expect(receipt!.files.find((f) => f.path === "allele_data.txt")!.ok).toBe(false);
    expect(receipt!.files.find((f) => f.path === "twain_run.json")!.ok).toBe(false);
    expect(receipt!.files.find((f) => f.path === "calls.tsv")!.ok).toBe(true);
    expect(notes.at(-1)).toMatch(/^Partially saved .*5 of 7 files/);
  });

  it("fails with no receipt when every upload fails", async () => {
    const drive = fakeDrive(
      Object.fromEntries(
        ["calls.tsv", "allele_data.txt", "allele_data_collapsed.txt", "qc_summary.tsv", "provenance.json", "db_bundle.tsv"].map(
          (n) => [n, 403]
        )
      )
    );
    const { receipt, notes } = await exportRun(drive, choice());
    expect(receipt).toBeNull();
    expect(notes.at(-1)).toMatch(/^Couldn't upload/);
  });

  it("with evidence, puts each .tpe1 in an evidence/ subfolder and a manifest whose hashes match the uploads", async () => {
    const drive = fakeDrive();
    const { receipt } = await exportRun(drive, choice({ includeEvidence: true }));

    expect(drive.folders.map((f) => [f.name, f.parents[0]])).toEqual([
      ["Plate7_twain_20261203-0905", "team-folder"],
      ["evidence", "folder-1"],
    ]);
    const where = Object.fromEntries(drive.uploads.map((u) => [`${u.parents[0]}/${u.name}`, u]));
    expect(Object.keys(where).sort()).toEqual(
      [
        "folder-1/calls.tsv",
        "folder-1/allele_data.txt",
        "folder-1/allele_data_collapsed.txt",
        "folder-1/qc_summary.tsv",
        "folder-1/provenance.json",
        "folder-1/db_bundle.tsv",
        "folder-1/calibration.tsv",
        "folder-2/S1.tpe1",
        "folder-2/NTC1.tpe1",
        "folder-1/twain_run.json",
      ].sort()
    );
    expect(where["folder-2/S1.tpe1"]!.body).toBe("tpe1:S1");

    const manifest = JSON.parse(where["folder-1/twain_run.json"]!.body!) as {
      includesEvidence: boolean;
      files: Array<{ path: string; bytes: number; sha256: string }>;
    };
    expect(manifest.includesEvidence).toBe(true);
    const uploadFor = (path: string) =>
      path.startsWith("evidence/") ? where[`folder-2/${path.slice("evidence/".length)}`]! : where[`folder-1/${path}`]!;
    for (const f of manifest.files) {
      expect(f.bytes).toBe(uploadFor(f.path).bytes.byteLength);
      expect(f.sha256).toBe(await sha256Hex(uploadFor(f.path).bytes));
    }
    expect(manifest.files.map((f) => f.path)).toEqual(
      expect.arrayContaining(["evidence/S1.tpe1", "evidence/NTC1.tpe1", "calibration.tsv"])
    );

    expect(receipt).toMatchObject({ includedEvidence: true, partial: false });
    expect(receipt!.files.map((f) => f.path)).toContain("evidence/S1.tpe1");
  });

  it("uploads large files through a resumable session that survives a 503", async () => {
    const drive = fakeDrive({ "chunk:S1.tpe1": 503 });
    const mem = memoryReader(fixtureRun());
    const big = new Uint8Array(300 * KIB + 17).fill(0xab);
    mem.evidence.set("S1", big);
    const { receipt } = await exportRun(drive, choice({ includeEvidence: true }), {
      mem,
      deps: { multipartMaxBytes: 128 * KIB, chunkBytes: 256 * KIB },
    });

    const s1 = drive.uploads.find((u) => u.name === "S1.tpe1")!;
    expect(s1.via).toBe("resumable");
    expect(s1.bytes.byteLength).toBe(big.byteLength);
    expect(await sha256Hex(s1.bytes)).toBe(await sha256Hex(big));
    expect(drive.uploads.filter((u) => u.name !== "S1.tpe1").every((u) => u.via === "multipart")).toBe(true);
    const total = big.byteLength;
    expect(drive.chunkRanges).toEqual([
      `S1.tpe1 bytes 0-262143/${total}`,
      `S1.tpe1 bytes */${total}`,
      `S1.tpe1 bytes 0-262143/${total}`,
      `S1.tpe1 bytes 262144-${total - 1}/${total}`,
    ]);
    expect(receipt!.files.find((f) => f.path === "evidence/S1.tpe1")).toEqual({ path: "evidence/S1.tpe1", bytes: total, ok: true });
  });

  it("stops without a receipt when cancelled", async () => {
    const ac = new AbortController();
    const { receipt } = await exportRun(fakeDrive(), choice(), {
      signal: ac.signal,
      onProgress: (p) => {
        if (p.files?.some((f) => f.state === "done")) ac.abort();
      },
    });
    expect(receipt).toBeNull();
  });
});

describe("Drive export evidence option", () => {
  it("is offered with the evidence size when the run has cached evidence", () => {
    const option = driveEvidenceOption(fixtureRun({ evidenceBytes: 734 * 1024 * 1024 }));
    expect(option).toEqual({ available: true, bytes: 734 * 1024 * 1024, sizeLabel: "734 MB" });
  });

  it("is disabled with a reason when the run kept no evidence or it was cleared", () => {
    const run = fixtureRun();
    const neverKept = driveEvidenceOption(
      fixtureRun({ hasEvidenceCache: false, evidenceBytes: 0, options: { ...run.options, keepEvidence: false } })
    );
    expect(neverKept.available).toBe(false);
    expect(neverKept.available === false && neverKept.reason).toMatch(/didn't keep Pass-1 evidence/);

    const cleared = driveEvidenceOption(fixtureRun({ hasEvidenceCache: false, evidenceBytes: 0 }));
    expect(cleared.available === false && cleared.reason).toMatch(/cleared from this device/);
  });
});
