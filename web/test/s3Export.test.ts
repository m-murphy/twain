import { describe, expect, it } from "vitest";
import type { ExportTransferRequest } from "../src/lib/cloud/exportTransfer";
import type { TransferItemState } from "../src/lib/cloud/transferSession";
import { listExportDestinations, runExportDestination } from "../src/lib/export/destinationRegistry";
import type { QcProfile } from "../src/lib/qcThresholds";
import { connectionIdFor } from "../src/lib/s3/connectionProfiles";
import { createS3CredentialSession } from "../src/lib/s3/credentialSession";
import { createS3ExportDestination, defaultExportPrefix, normalizeExportPrefix, type S3ExportChoice } from "../src/lib/s3/export";
import type { S3Connection } from "../src/lib/s3/providers";
import type { InputSourceRecord, RunRecord } from "../src/types";
import { fixtureQc, fixtureRun, memoryReader } from "./fixtures/exportRun";
import { memoryStorage } from "./fixtures/memoryStorage";

const TARGET = { bucket: "seq-runs", endpointHost: "minio.lab.example:9000" };

function s3Source(sample: string, uri: string, attributes: Record<string, string> = {}): InputSourceRecord {
  return {
    sample,
    provider: "s3",
    mates: [{ mate: 1, name: uri.split("/").pop()!, bytes: 10, uri, bytesVerified: true, md5Verified: false }],
    attributes,
  } as InputSourceRecord;
}

describe("default export prefix", () => {
  it("puts results under <source prefix>/twain/<run name>/ when the run came from this bucket", () => {
    const run = fixtureRun({
      inputSources: [
        s3Source("S1", "s3://seq-runs/2026/plate7/S1_R1.fastq.gz", { endpoint_host: "minio.lab.example:9000", prefix: "2026/plate7/" }),
        s3Source("NTC1", "s3://seq-runs/2026/plate7/NTC1_R1.fastq.gz", { endpoint_host: "minio.lab.example:9000", prefix: "2026/plate7/" }),
      ],
    });
    expect(defaultExportPrefix(run, TARGET)).toBe("2026/plate7/twain/Plate7/");
  });

  it("uses the deepest folder shared by every matching sample, falling back to the key's folder", () => {
    const run = fixtureRun({
      inputSources: [
        s3Source("S1", "s3://seq-runs/2026/plate7/lane1/S1_R1.fastq.gz"),
        s3Source("NTC1", "s3://seq-runs/2026/plate7/lane2/NTC1_R1.fastq.gz"),
      ],
    });
    expect(defaultExportPrefix(run, TARGET)).toBe("2026/plate7/twain/Plate7/");
  });

  it("writes under twain/<run>/ at the bucket root when the source keys were at the root", () => {
    const run = fixtureRun({ inputSources: [s3Source("S1", "s3://seq-runs/S1_R1.fastq.gz", { prefix: "" })] });
    expect(defaultExportPrefix(run, TARGET)).toBe("twain/Plate7/");
  });

  it("offers no default when the run came from another bucket, another endpoint or another provider", () => {
    const other = (sources: InputSourceRecord[]) => defaultExportPrefix(fixtureRun({ inputSources: sources }), TARGET);
    expect(other([s3Source("S1", "s3://other-bucket/x/S1_R1.fastq.gz")])).toBeNull();
    expect(other([s3Source("S1", "s3://seq-runs/x/S1_R1.fastq.gz", { endpoint_host: "s3.us-east-1.amazonaws.com" })])).toBeNull();
    expect(other([{ sample: "S1", provider: "local", mates: [], attributes: {} } as unknown as InputSourceRecord])).toBeNull();
    expect(defaultExportPrefix(fixtureRun({ inputSources: undefined }), TARGET)).toBeNull();
  });

  it("keeps slashes in the run name from adding folders", () => {
    const run = fixtureRun({ name: " a/b\\c ", inputSources: [s3Source("S1", "s3://seq-runs/in/S1.fastq.gz")] });
    expect(defaultExportPrefix(run, TARGET)).toBe("in/twain/a_b_c/");
  });
});

describe("normalizeExportPrefix", () => {
  it.each([
    ["results/plate7", "results/plate7/"],
    ["/results//plate7/", "results/plate7/"],
    ["  s3://seq-runs/results/plate7  ", "results/plate7/"],
  ])("%j → %j", (input, prefix) => {
    expect(normalizeExportPrefix(input, "seq-runs")).toEqual({ ok: true, prefix });
  });

  it.each([
    ["", /Enter/],
    ["s3://other/results", /other.*seq-runs/],
    ["results/../x", /\.\./],
    ["results?X-Amz-Signature=abc", /query|secret/i],
  ])("rejects %j", (input, error) => {
    const result = normalizeExportPrefix(input, "seq-runs");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(error);
  });
});

// ---- destination ----

const MINIO: S3Connection = { provider: "minio", bucket: "seq-runs", endpoint: "https://minio.lab.example:9000" };
const CREDS = { accessKeyId: "AKIDEXAMPLE0001", secretAccessKey: "s3cr3t/SECRET+value" };
const NOW = Date.UTC(2026, 11, 3, 10, 30);
const PREFIX = "results/plate7/";
const SECRETS = /AKIDEXAMPLE|s3cr3t|X-Amz-Signature|X-Amz-Credential/;

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  contentType: string | null;
  body: string | null;
}

function listXml(keys: string[]) {
  const contents = keys.map((k) => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`).join("");
  return `<ListBucketResult><Name>seq-runs</Name><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`;
}

/** Fake MinIO: answers ListObjectsV2 with `existing`, PUTs with `put` (default 200). */
function fakeStore(opts: { existing?: string[]; put?: (call: Call, n: number) => Response | Promise<Response>; list?: () => Response } = {}) {
  const calls: Call[] = [];
  let puts = 0;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const body = init?.body instanceof Blob ? await init.body.text() : null;
    const call: Call = {
      method: init?.method ?? "GET",
      path: decodeURIComponent(url.pathname),
      query: url.searchParams,
      contentType: headers.get("Content-Type"),
      body,
    };
    calls.push(call);
    if (call.method === "GET" && url.searchParams.get("list-type") === "2") {
      return opts.list?.() ?? new Response(listXml(opts.existing ?? []), { status: 200 });
    }
    if (call.method === "PUT") return (opts.put ?? (() => new Response(null, { status: 200 })))(call, ++puts);
    return new Response(null, { status: 200 });
  }) as typeof globalThis.fetch;
  return { fetch, calls, puts: () => calls.filter((c) => c.method === "PUT") };
}

function headlessUi(choice: S3ExportChoice | null, opts: { retry?: boolean; select?: (path: string) => boolean } = {}) {
  const requests: ExportTransferRequest[] = [];
  return {
    requests,
    ui: {
      choose: async () => choice,
      async transfer(req: ExportTransferRequest) {
        requests.push(req);
        const selected = req.files.filter((f) => (opts.select ? opts.select(f.path) : f.selected) && !f.disabledReason);
        const session = req.createSession(selected.map((f) => f.path));
        await session.start();
        if (opts.retry) await session.retryFailed();
        return session;
      },
    },
  };
}

async function exportTo(
  store: ReturnType<typeof fakeStore>,
  opts: { choice?: Partial<S3ExportChoice> | null; retry?: boolean; select?: (path: string) => boolean; connect?: boolean; run?: RunRecord } = {}
) {
  const session = createS3CredentialSession({
    sessionStorage: () => memoryStorage(),
    fetch: () => store.fetch,
    now: () => NOW,
    isOriginAllowed: () => true,
  });
  const connectionId = connectionIdFor(MINIO);
  if (opts.connect !== false) session.connect({ connection: MINIO, credentials: CREDS });
  const choice = opts.choice === null ? null : { connectionId, prefix: PREFIX, includeEvidence: false, ...opts.choice };
  const run = opts.run ?? fixtureRun();
  const { ui, requests } = headlessUi(choice, opts);
  const dest = createS3ExportDestination({ ui, session, fetch: store.fetch, isAllowed: () => true, now: () => NOW });
  const notes: string[] = [];
  const receipt = await runExportDestination(dest, {
    source: { run, qc: fixtureQc(), profile },
    reader: memoryReader(run).reader,
    notify: (m) => notes.push(m),
    download: () => {},
  });
  return { receipt, notes, requests, session, connectionId, dest };
}

const profile = { id: "default", name: "Default", thresholds: {} } as unknown as QcProfile;
const COMPACT = ["calls.tsv", "allele_data.txt", "allele_data_collapsed.txt", "qc_summary.tsv", "provenance.json", "db_bundle.tsv"];

describe("S3 export destination", () => {
  it("is offered for every run, after the ZIP download", () => {
    const dest = createS3ExportDestination({ ui: headlessUi(null).ui });
    expect(dest.id).toBe("s3");
    expect(dest.order).toBeGreaterThan(0);
    expect(dest.available(fixtureRun({ inputSources: undefined }))).toBe(true);
    expect(listExportDestinations().map((d) => d.id)).toContain("s3");
  });

  it("pre-selects the compact outputs and the manifest, and PUTs each to <prefix><path> with its content type", async () => {
    const store = fakeStore();
    const { receipt, requests } = await exportTo(store);
    const req = requests[0]!;
    expect(req.corsAccess).toBe("read-write");
    expect(req.destinationLabel).toBe(`s3://seq-runs/${PREFIX}`);
    expect(req.files.filter((f) => f.selected).map((f) => f.path).sort()).toEqual([...COMPACT, "twain_run.json"].sort());
    expect(req.files.some((f) => f.category === "evidence")).toBe(false);

    const puts = store.puts();
    expect(puts.map((p) => p.path).sort()).toEqual([...COMPACT, "twain_run.json"].map((p) => `/seq-runs/${PREFIX}${p}`).sort());
    const byPath = new Map(puts.map((p) => [p.path.slice(`/seq-runs/${PREFIX}`.length), p]));
    expect(byPath.get("calls.tsv")!.contentType).toBe("text/tab-separated-values");
    expect(byPath.get("allele_data.txt")!.contentType).toBe("text/plain");
    expect(byPath.get("provenance.json")!.contentType).toBe("application/json");
    expect(byPath.get("calls.tsv")!.body).toBe("calls.tsv");
    for (const p of puts) {
      expect(p.query.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
      expect(p.query.get("X-Amz-SignedHeaders")).toBe("host");
    }

    expect(receipt).toMatchObject({ provider: "s3", destinationId: "s3", destinationLabel: `s3://seq-runs/${PREFIX}`, partial: false, includedEvidence: false });
    expect(receipt!.files.map((f) => f.path).sort()).toEqual([...COMPACT, "twain_run.json"].sort());
    expect(receipt!.files.every((f) => f.ok)).toBe(true);
    expect(JSON.stringify({ receipt, requests: requests.map(({ createSession: _, ...r }) => r) })).not.toMatch(SECRETS);
  });

  it("uploads a twain_run.json naming only the ticked files, so the upload imports", async () => {
    const { importRun } = await import("../src/lib/import/importRun");
    const store = fakeStore();
    // Evidence offered but left unticked, and the non-compact outputs unticked (the default).
    await exportTo(store, { choice: { includeEvidence: true }, select: (p) => !p.startsWith("evidence/") && p !== "calibration.tsv" && p !== "samples.tsv" });
    const uploaded = new Map(store.puts().map((p) => [p.path.slice(`/seq-runs/${PREFIX}`.length), p.body ?? ""]));
    expect([...uploaded.keys()].some((p) => p.startsWith("evidence/"))).toBe(false);
    const manifest = JSON.parse(uploaded.get("twain_run.json")!) as { includesEvidence: boolean; files: Array<{ path: string }> };
    expect(manifest.files.map((f) => f.path).sort()).toEqual([...uploaded.keys()].filter((p) => p !== "twain_run.json").sort());
    expect(manifest.includesEvidence).toBe(false);

    const enc = new TextEncoder();
    const result = await importRun(
      {
        provider: "s3",
        locator: `s3://seq-runs/${PREFIX}`,
        paths: new Set(uploaded.keys()),
        read: async (path) => enc.encode(uploaded.get(path)!),
      },
      {
        store: { writeOutput: async () => ({ compressedBytes: 1 }), writeEvidence: async () => {}, deleteRunFiles: async () => {}, saveRun: async () => {} },
        existingRuns: [],
        onDuplicate: async () => "cancel",
      }
    );
    expect(result.kind).toBe("imported");
  });

  it("lists the destination before any upload and warns which keys would be overwritten", async () => {
    const store = fakeStore({ existing: [`${PREFIX}calls.tsv`, `${PREFIX}notes.txt`, `${PREFIX}twain_run.json`] });
    const { requests } = await exportTo(store);
    const firstPut = store.calls.findIndex((c) => c.method === "PUT");
    const list = store.calls.findIndex((c) => c.query.get("list-type") === "2");
    expect(list).toBeGreaterThanOrEqual(0);
    expect(list).toBeLessThan(firstPut);
    expect(store.calls[list]!.query.get("prefix")).toBe(PREFIX);
    const notice = requests[0]!.notices.find((n) => n.id === "overwrite");
    expect(notice?.tone).toBe("warn");
    expect(notice?.items).toEqual([`${PREFIX}calls.tsv`, `${PREFIX}twain_run.json`]);
  });

  it("offers evidence only when asked for and cached, and labels each upload with its key", async () => {
    const store = fakeStore();
    const { requests, receipt } = await exportTo(store, { choice: { includeEvidence: true } });
    const evidence = requests[0]!.files.filter((f) => f.category === "evidence");
    expect(evidence.map((f) => f.path)).toEqual(["evidence/S1.tpe1", "evidence/NTC1.tpe1"]);
    expect(evidence.every((f) => f.selected)).toBe(true);
    expect(store.puts().some((p) => p.path === `/seq-runs/${PREFIX}evidence/S1.tpe1`)).toBe(true);
    expect(receipt!.includedEvidence).toBe(true);

    const noCache = await exportTo(fakeStore(), { choice: { includeEvidence: true }, run: fixtureRun({ hasEvidenceCache: false }) });
    expect(noCache.requests[0]!.files.some((f) => f.category === "evidence")).toBe(false);
  });

  it("retries only the failed files", async () => {
    const store = fakeStore({
      put: (call) =>
        call.path.endsWith("/calls.tsv") && store.puts().filter((p) => p.path === call.path).length === 1
          ? new Response("<Error><Code>InternalError</Code></Error>", { status: 500 })
          : new Response(null, { status: 200 }),
    });
    const { receipt } = await exportTo(store, { retry: true });
    const puts = store.puts();
    const calls = puts.filter((p) => p.path.endsWith("/calls.tsv"));
    expect(calls).toHaveLength(2);
    expect(puts).toHaveLength(COMPACT.length + 2);
    expect(receipt!.partial).toBe(false);
  });

  it("records a partial export and notifies how many failed when retries don't help", async () => {
    const store = fakeStore({
      put: (call) => (call.path.endsWith("/calls.tsv") ? new Response(null, { status: 500 }) : new Response(null, { status: 200 })),
    });
    const { receipt, notes } = await exportTo(store);
    expect(receipt!.partial).toBe(true);
    expect(receipt!.files.find((f) => f.path === "calls.tsv")).toMatchObject({ ok: false, bytes: 0 });
    expect(notes.at(-1)).toMatch(/6 of 7.*1 failed/);
  });

  it("diagnoses a PUT blocked by CORS so the dialog can show the read-write CORS config", async () => {
    const store = fakeStore({
      put: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    const ui = headlessUi({ connectionId: connectionIdFor(MINIO), prefix: PREFIX, includeEvidence: false });
    let items: readonly TransferItemState[] = [];
    const session = createS3CredentialSession({ sessionStorage: () => memoryStorage(), fetch: () => store.fetch, now: () => NOW, isOriginAllowed: () => true });
    session.connect({ connection: MINIO, credentials: CREDS });
    const dest = createS3ExportDestination({
      ui: {
        choose: ui.ui.choose,
        async transfer(req) {
          const s = await ui.ui.transfer(req);
          items = s.items();
          return s;
        },
      },
      session,
      fetch: store.fetch,
      isAllowed: () => true,
      now: () => NOW,
    });
    const notes: string[] = [];
    const run = fixtureRun();
    await runExportDestination(dest, { source: { run, qc: fixtureQc(), profile }, reader: memoryReader(run).reader, notify: (m) => notes.push(m), download: () => {} });
    expect(ui.requests[0]!.corsAccess).toBe("read-write");
    expect(items[0]!.diagnosis?.code).toBe("cors-blocked");
    expect(JSON.stringify(items)).not.toMatch(SECRETS);
  });

  it("asks the user to reconnect when the bucket isn't connected", async () => {
    const store = fakeStore();
    const { receipt, notes } = await exportTo(store, { connect: false });
    expect(receipt).toBeNull();
    expect(notes[0]).toMatch(/reconnect|connect/i);
    expect(store.calls).toHaveLength(0);
  });

  it("marks the connection for reconnect when the provider says the keys expired", async () => {
    const expired = `<Error><Code>ExpiredToken</Code><Message>The provided token has expired.</Message></Error>`;
    const store = fakeStore({ list: () => new Response(expired, { status: 400 }) });
    const { receipt, notes, session, connectionId } = await exportTo(store);
    expect(receipt).toBeNull();
    expect(notes[0]).toMatch(/expired/i);
    expect(session.status(connectionId)).toEqual({ state: "needs-reconnect", reason: "expired" });
    expect(store.puts()).toHaveLength(0);
  });

  it("still uploads when the keys may not list the prefix, warning that existing files can't be checked", async () => {
    const denied = `<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>`;
    const store = fakeStore({ list: () => new Response(denied, { status: 403 }) });
    const { requests, receipt } = await exportTo(store);
    const notice = requests[0]!.notices.find((n) => n.id === "overwrite-unchecked");
    expect(notice?.tone).toBe("warn");
    expect(notice?.title).toMatch(/couldn't check/i);
    expect(receipt!.partial).toBe(false);
  });

  it("treats closing the dialog before starting as a cancel", async () => {
    const store = fakeStore();
    const session = createS3CredentialSession({ sessionStorage: () => memoryStorage(), fetch: () => store.fetch, now: () => NOW, isOriginAllowed: () => true });
    session.connect({ connection: MINIO, credentials: CREDS });
    const dest = createS3ExportDestination({
      ui: { choose: async () => ({ connectionId: connectionIdFor(MINIO), prefix: PREFIX, includeEvidence: false }), transfer: async () => null },
      session,
      fetch: store.fetch,
      isAllowed: () => true,
    });
    const notes: string[] = [];
    const run = fixtureRun();
    const receipt = await runExportDestination(dest, { source: { run, qc: fixtureQc(), profile }, reader: memoryReader(run).reader, notify: (m) => notes.push(m), download: () => {} });
    expect(receipt).toBeNull();
    expect(store.puts()).toHaveLength(0);
  });
});
