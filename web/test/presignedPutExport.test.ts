import { describe, expect, it } from "vitest";
import { runExportDestination } from "../src/lib/export/destinationRegistry";
import { createPresignedPutDestination, type PresignedPutChoice } from "../src/lib/cloud/presignedPutExport";
import type { ExportTransferRequest } from "../src/lib/cloud/exportTransfer";
import { parsePutManifest, matchPutManifest } from "../src/lib/cloud/putManifest";
import type { QcProfile } from "../src/lib/qcThresholds";
import { createTransferSession, summariseTransfers, type TransferOutcome } from "../src/lib/cloud/transferSession";
import { fixtureQc, fixtureRun, memoryReader } from "./fixtures/exportRun";

/** Node's macrotask scheduler (the DOM lib this project types against doesn't declare it). */
declare function setImmediate(callback: () => void): unknown;

const profile = { id: "default", name: "Default", thresholds: {} } as unknown as QcProfile;
const NOW = Date.UTC(2026, 11, 3, 10, 30);
const SIG = "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=20261203T100000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=deadbeef";
const EXPIRED_SIG = SIG.replace("X-Amz-Expires=3600", "X-Amz-Expires=60");
const putUrl = (key: string, sig = SIG) => `https://bucket.s3.amazonaws.com/out/${key}?${sig}`;

interface Call {
  url: string;
  method: string;
  contentType: string | null;
  body: Uint8Array | null;
}

/**
 * Fake fetch: records requests in the order they were sent (before reading the body, so two
 * concurrent uploads can't swap places) and answers from `respond` (default 200).
 */
function fakeFetch(respond: (call: Call, n: number) => Response | Promise<Response> = () => new Response(null, { status: 200 })) {
  const calls: Call[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const call: Call = { url: String(input), method: init?.method ?? "GET", contentType: headers.get("Content-Type"), body: null };
    calls.push(call);
    const n = calls.length;
    call.body = init?.body instanceof Blob ? new Uint8Array(await init.body.arrayBuffer()) : (init?.body as Uint8Array | null) ?? null;
    return respond(call, n);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

/** Headless stand-in for the export dialog: keeps the default selection, runs, optionally retries. */
function headlessUi(choice: PresignedPutChoice | null, opts: { retry?: boolean; select?: (path: string) => boolean } = {}) {
  const requests: ExportTransferRequest[] = [];
  return {
    requests,
    ui: {
      choose: async () => choice,
      async transfer(req: ExportTransferRequest) {
        requests.push(req);
        const selected = req.files.filter((f) => f.selected && !f.disabledReason && (opts.select?.(f.path) ?? true));
        const session = req.createSession(selected.map((f) => f.path));
        await session.start();
        if (opts.retry) await session.retryFailed();
        return session;
      },
    },
  };
}

async function exportWith(
  choice: PresignedPutChoice | null,
  fetch: typeof globalThis.fetch,
  opts: { retry?: boolean; isAllowed?: (url: string) => boolean; select?: (path: string) => boolean } = {}
) {
  const run = fixtureRun();
  const { ui, requests } = headlessUi(choice, opts);
  const dest = createPresignedPutDestination({ ui, fetch, now: () => NOW, isAllowed: opts.isAllowed ?? (() => true) });
  const notes: string[] = [];
  const receipt = await runExportDestination(dest, {
    source: { run, qc: fixtureQc(), profile },
    reader: memoryReader(run).reader,
    notify: (m) => notes.push(m),
    download: () => {},
  });
  return { receipt, notes, requests };
}

function zipNames(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const names: string[] = [];
  let p = 0;
  while (view.getUint32(p, true) === 0x04034b50) {
    const size = view.getUint32(p + 18, true);
    const nameLen = view.getUint16(p + 26, true);
    const extraLen = view.getUint16(p + 28, true);
    names.push(new TextDecoder().decode(bytes.subarray(p + 30, p + 30 + nameLen)));
    p += 30 + nameLen + extraLen + size;
  }
  return names;
}

describe("presigned PUT export destination", () => {
  describe("single URL", () => {
    it("uploads the full-run ZIP once with application/zip and confirms", async () => {
      const { fetch, calls } = fakeFetch();
      const url = putUrl("Plate7.zip");
      const { receipt, notes } = await exportWith({ mode: "single", url, includeEvidence: false }, fetch);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ url, method: "PUT", contentType: "application/zip" });
      expect(zipNames(calls[0]!.body!)).toEqual([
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
      expect(receipt).toMatchObject({
        provider: "presigned",
        destinationId: "presigned",
        destinationLabel: "bucket.s3.amazonaws.com/out/Plate7.zip",
        partial: false,
        includedEvidence: false,
      });
      expect(receipt!.files.every((f) => f.ok)).toBe(true);
      expect(notes.at(-1)).toMatch(/^Uploaded Plate7_twain_results\.zip \(.+\) to bucket\.s3\.amazonaws\.com$/);
      expect(JSON.stringify({ receipt, notes })).not.toMatch(/Signature|X-Amz/);
    });

    it("leaves deselected files out of the ZIP", async () => {
      const { fetch, calls } = fakeFetch();
      await exportWith({ mode: "single", url: putUrl("x.zip"), includeEvidence: false }, fetch, {
        select: (p) => p !== "samples.tsv",
      });
      expect(zipNames(calls[0]!.body!)).not.toContain("Plate7/samples.tsv");
    });

    it("rejects an expired URL before uploading anything", async () => {
      const { fetch, calls } = fakeFetch();
      const { receipt, notes, requests } = await exportWith(
        { mode: "single", url: putUrl("x.zip", EXPIRED_SIG), includeEvidence: false },
        fetch
      );
      expect(calls).toHaveLength(0);
      expect(requests).toHaveLength(0);
      expect(receipt).toBeNull();
      expect(notes.at(-1)).toMatch(/expired/i);
      expect(notes.at(-1)).not.toMatch(/Signature/);
    });

    it("reports a CORS failure with read-write guidance and the URL redacted, then retries", async () => {
      let n = 0;
      const { fetch, calls } = fakeFetch((call) => {
        if (call.method === "PUT" && n++ === 0) throw new TypeError("Failed to fetch");
        return new Response(null, { status: 200 });
      });
      const { receipt, requests } = await exportWith({ mode: "single", url: putUrl("x.zip"), includeEvidence: false }, fetch, {
        retry: true,
      });
      expect(requests[0]!.corsAccess).toBe("read-write");
      // PUT (fails), no-cors probe, PUT again.
      expect(calls.map((c) => c.method)).toEqual(["PUT", "HEAD", "PUT"]);
      expect(receipt!.partial).toBe(false);
    });

    it("drops a Content-Type the URL wasn't signed for and tries again once", async () => {
      const { fetch, calls } = fakeFetch((call) =>
        call.contentType
          ? new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", { status: 403 })
          : new Response(null, { status: 200 })
      );
      const { receipt } = await exportWith({ mode: "single", url: putUrl("x.zip"), includeEvidence: false }, fetch);
      expect(calls.map((c) => c.contentType)).toEqual(["application/zip", null]);
      expect(receipt!.partial).toBe(false);
    });
  });

  describe("manifest", () => {
    const manifest = (lines: string[]) => parsePutManifest(lines.join("\n")).entries;

    it("uploads each matched file with its content type and lists unmatched files and URLs", async () => {
      const { fetch, calls } = fakeFetch();
      const entries = manifest([
        `calls.tsv\t${putUrl("calls.tsv")}`,
        `provenance.json\t${putUrl("provenance.json")}`,
        `allele_data.txt\t${putUrl("allele_data.txt")}`,
        `report.html\t${putUrl("report.html")}`,
      ]);
      const { receipt, requests, notes } = await exportWith(
        { mode: "manifest", entries, manifestName: "urls.tsv", includeEvidence: false },
        fetch
      );
      expect(calls.map((c) => [c.url, c.contentType]).sort()).toEqual(
        [
          [putUrl("allele_data.txt"), "text/plain"],
          [putUrl("calls.tsv"), "text/tab-separated-values"],
          [putUrl("provenance.json"), "application/json"],
        ].sort()
      );
      expect(new TextDecoder().decode(calls.find((c) => c.url === putUrl("calls.tsv"))!.body!)).toBe("calls.tsv");
      const req = requests[0]!;
      expect(req.files.map((f) => f.path)).toEqual(["calls.tsv", "allele_data.txt", "provenance.json"]);
      expect(req.notices.find((n) => n.id === "unmatched-files")!.items).toEqual([
        "calibration.tsv",
        "samples.tsv",
        "allele_data_collapsed.txt",
        "db_bundle.tsv",
        "qc_summary.tsv",
        "twain_run.json",
      ]);
      expect(req.notices.find((n) => n.id === "unmatched-urls")!.items).toEqual([
        "report.html → https://bucket.s3.amazonaws.com/out/report.html",
      ]);
      expect(receipt).toMatchObject({ provider: "presigned", destinationLabel: "3 presigned URLs (urls.tsv)", partial: false });
      expect(receipt!.files).toEqual([
        { path: "calls.tsv", bytes: 9, ok: true },
        { path: "allele_data.txt", bytes: 15, ok: true },
        { path: "provenance.json", bytes: 15, ok: true },
      ]);
      expect(notes.at(-1)).toBe("Uploaded 3 files to bucket.s3.amazonaws.com");
      expect(JSON.stringify({ receipt, notes, req: { ...req, createSession: null } })).not.toMatch(/Signature|X-Amz/);
    });

    it("records a partial export when a file fails, and retry re-uploads only that file", async () => {
      const failing = putUrl("calls.tsv");
      let failures = 0;
      const { fetch, calls } = fakeFetch((call) =>
        call.url === failing && failures++ === 0
          ? new Response("<Error><Code>InternalError</Code></Error>", { status: 503 })
          : new Response(null, { status: 200 })
      );
      const entries = manifest([`calls.tsv\t${failing}`, `db_bundle.tsv\t${putUrl("db_bundle.tsv")}`]);
      const choice: PresignedPutChoice = { mode: "manifest", entries, manifestName: "m.csv", includeEvidence: false };

      const first = await exportWith(choice, fetch);
      expect(first.receipt).toMatchObject({ partial: true });
      expect(first.receipt!.files).toEqual([
        { path: "calls.tsv", bytes: 0, ok: false },
        { path: "db_bundle.tsv", bytes: 13, ok: true },
      ]);
      expect(first.notes.at(-1)).toBe("Uploaded 1 of 2 files to bucket.s3.amazonaws.com; 1 failed");

      calls.length = 0;
      failures = 0;
      const retried = await exportWith(choice, fetch, { retry: true });
      const paths = calls.map((c) => new URL(c.url).pathname);
      // The first pass uploads both files concurrently, so their order is unspecified; the retry
      // pass that follows re-uploads only the file that failed.
      expect(paths.slice(0, 2).sort()).toEqual(["/out/calls.tsv", "/out/db_bundle.tsv"]);
      expect(paths.slice(2)).toEqual(["/out/calls.tsv"]);
      expect(retried.receipt).toMatchObject({ partial: false });
    });

    it("disables files whose URL has expired and never requests them", async () => {
      const { fetch, calls } = fakeFetch();
      const entries = manifest([`calls.tsv\t${putUrl("calls.tsv", EXPIRED_SIG)}`, `db_bundle.tsv\t${putUrl("db_bundle.tsv")}`]);
      const { requests, receipt } = await exportWith(
        { mode: "manifest", entries, manifestName: "m.tsv", includeEvidence: false },
        fetch
      );
      expect(requests[0]!.files.find((f) => f.path === "calls.tsv")!.disabledReason).toMatch(/expired/i);
      expect(calls.map((c) => c.url)).toEqual([putUrl("db_bundle.tsv")]);
      expect(receipt!.files.map((f) => f.path)).toEqual(["db_bundle.tsv"]);
    });

    it("includes evidence when the manifest names .tpe1 files", async () => {
      const { fetch, calls } = fakeFetch();
      const entries = manifest([`S1.tpe1\t${putUrl("S1.tpe1")}`]);
      const { receipt } = await exportWith({ mode: "manifest", entries, manifestName: "m.tsv", includeEvidence: false }, fetch);
      expect(calls).toHaveLength(1);
      expect(receipt).toMatchObject({ includedEvidence: true, files: [{ path: "evidence/S1.tpe1", ok: true }] });
    });

    it("fails without a request when twain's CSP blocks the host", async () => {
      const { fetch, calls } = fakeFetch();
      const entries = manifest([`calls.tsv\t${putUrl("calls.tsv")}`]);
      const { receipt, notes } = await exportWith(
        { mode: "manifest", entries, manifestName: "m.tsv", includeEvidence: false },
        fetch,
        { isAllowed: () => false }
      );
      expect(calls).toHaveLength(0);
      expect(receipt).toBeNull();
      expect(notes.at(-1)).toMatch(/security policy|allowlist/i);
    });
  });

  it("returns no receipt when the user cancels the choice", async () => {
    const { fetch, calls } = fakeFetch();
    const { receipt } = await exportWith(null, fetch);
    expect(receipt).toBeNull();
    expect(calls).toHaveLength(0);
  });
});


describe("parsePutManifest", () => {
  it("reads a TSV with a header, using header aliases", () => {
    const text = `filename\tupload_url\ncalls.tsv\t${putUrl("calls.tsv")}\nprovenance.json\t${putUrl("provenance.json")}\n`;
    const result = parsePutManifest(text);
    expect(result.errors).toEqual([]);
    expect(result.entries).toEqual([
      { line: 2, file: "calls.tsv", url: putUrl("calls.tsv"), displayUrl: "https://bucket.s3.amazonaws.com/out/calls.tsv" },
      { line: 3, file: "provenance.json", url: putUrl("provenance.json"), displayUrl: "https://bucket.s3.amazonaws.com/out/provenance.json" },
    ]);
  });

  it("reads a CSV with quoted cells and an optional content type column", () => {
    const text = `file,url,content_type\n"calls.tsv","${putUrl("calls.tsv")}",text/plain\n`;
    const result = parsePutManifest(text);
    expect(result.entries).toMatchObject([{ file: "calls.tsv", url: putUrl("calls.tsv"), contentType: "text/plain" }]);
  });

  it("reads a headerless two-column list and a one-column URL list (name from the URL path)", () => {
    expect(parsePutManifest(`calls.tsv,${putUrl("calls.tsv")}`).entries.map((e) => e.file)).toEqual(["calls.tsv"]);
    expect(parsePutManifest(`${putUrl("calls.tsv")}\n${putUrl("db_bundle.tsv")}`).entries.map((e) => e.file)).toEqual([
      "calls.tsv",
      "db_bundle.tsv",
    ]);
  });

  it("reads JSON as an object map, an array of records, or a wrapped array", () => {
    const map = JSON.stringify({ "calls.tsv": putUrl("calls.tsv") });
    const arr = JSON.stringify([{ name: "calls.tsv", put_url: putUrl("calls.tsv") }]);
    const wrapped = JSON.stringify({ files: [{ path: "calls.tsv", url: putUrl("calls.tsv") }] });
    for (const text of [map, arr, wrapped]) {
      const result = parsePutManifest(text);
      expect(result.errors).toEqual([]);
      expect(result.entries.map((e) => [e.file, e.url])).toEqual([["calls.tsv", putUrl("calls.tsv")]]);
    }
  });

  it("reports row errors without the signature: http links, missing URLs, duplicates", () => {
    const text = [
      "file\turl",
      `calls.tsv\t${putUrl("calls.tsv").replace("https:", "http:")}`,
      "samples.tsv\t",
      `db_bundle.tsv\t${putUrl("db_bundle.tsv")}`,
      `db_bundle.tsv\t${putUrl("db_bundle.tsv")}`,
    ].join("\n");
    const result = parsePutManifest(text);
    expect(result.entries.map((e) => e.file)).toEqual(["db_bundle.tsv"]);
    expect(result.errors.map((e) => e.line)).toEqual([2, 3, 5]);
    expect(result.errors[0]!.message).toMatch(/https/);
    expect(result.errors[2]!.message).toMatch(/more than once/);
    expect(JSON.stringify(result.errors)).not.toMatch(/Signature|X-Amz/);
  });

  it("reports invalid JSON as one error", () => {
    expect(parsePutManifest("{ nope").errors).toEqual([{ line: 1, message: expect.stringMatching(/JSON/) }]);
  });
});

describe("matchPutManifest", () => {
  const bundle = ["calls.tsv", "allele_data.txt", "evidence/S1.tpe1", "qc_summary.tsv", "twain_run.json"];

  it("matches exact paths, run-name-prefixed paths and unique base names; lists the leftovers", () => {
    const { entries } = parsePutManifest(
      [
        `calls.tsv\t${putUrl("calls.tsv")}`,
        `Plate7/qc_summary.tsv\t${putUrl("qc_summary.tsv")}`,
        `S1.tpe1\t${putUrl("S1.tpe1")}`,
        `report.html\t${putUrl("report.html")}`,
      ].join("\n")
    );
    const match = matchPutManifest(bundle, entries, { runName: "Plate7" });
    expect(match.matched.map((m) => [m.path, m.entry.file])).toEqual([
      ["calls.tsv", "calls.tsv"],
      ["evidence/S1.tpe1", "S1.tpe1"],
      ["qc_summary.tsv", "Plate7/qc_summary.tsv"],
    ]);
    expect(match.unmatchedFiles).toEqual(["allele_data.txt", "twain_run.json"]);
    expect(match.unmatchedEntries.map((e) => e.file)).toEqual(["report.html"]);
  });
});

const items = ["a", "b", "c", "d"].map((id) => ({ id, label: `${id}.tsv`, bytes: 10 }));

describe("transfer session", () => {
  it("runs every item with bounded concurrency and records outcomes", async () => {
    let active = 0;
    let peak = 0;
    const session = createTransferSession(items, async (item): Promise<TransferOutcome> => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>((r) => setImmediate(r));
      active--;
      return item.id === "c" ? { ok: false, error: "HTTP 503" } : { ok: true, bytes: 10 };
    }, { concurrency: 2 });
    const seen: string[] = [];
    session.subscribe(() => seen.push(session.items().map((i) => i.status[0]).join("")));
    await session.start();
    expect(peak).toBe(2);
    expect(session.items().map((i) => i.status)).toEqual(["done", "done", "failed", "done"]);
    expect(session.items()[2]!.error).toBe("HTTP 503");
    expect(seen.at(-1)).toBe("ddfd");
    expect(summariseTransfers(session.items())).toEqual({ done: 3, failed: 1, pending: 0, active: 0, total: 4, bytesDone: 30 });
  });

  it("retries only the failed items", async () => {
    const calls: string[] = [];
    let fail = true;
    const session = createTransferSession(items, async (item): Promise<TransferOutcome> => {
      calls.push(item.id);
      return item.id === "b" && fail ? { ok: false, error: "network" } : { ok: true, bytes: 10 };
    });
    await session.start();
    fail = false;
    await session.retryFailed();
    expect(calls.sort()).toEqual(["a", "b", "b", "c", "d"]);
    expect(session.items().every((i) => i.status === "done")).toBe(true);
    expect(session.items()[1]!.attempts).toBe(2);
  });

  it("turns a thrown error into a failure with the URL query redacted", async () => {
    const session = createTransferSession(items.slice(0, 1), async () => {
      throw new Error("boom at https://h.example/x?X-Amz-Signature=secret");
    });
    await session.start();
    expect(session.items()[0]).toMatchObject({ status: "failed", error: "boom at https://h.example/x" });
  });

  it("cancel aborts the running item and marks the rest failed as cancelled", async () => {
    const session = createTransferSession(items, (_item, { signal }) =>
      new Promise<TransferOutcome>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("x", "AbortError")));
      }), { concurrency: 1 });
    const done = session.start();
    session.cancel();
    await done;
    expect(session.items().map((i) => [i.status, i.error])).toEqual(items.map(() => ["failed", "Cancelled"]));
  });
});
