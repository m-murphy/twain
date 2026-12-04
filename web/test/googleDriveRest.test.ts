import { describe, expect, it } from "vitest";
import { driveFolderImportSource, drivePickedImportSource } from "../src/lib/google/driveImport";
import { GoogleApiError } from "../src/lib/google/errors";
import {
  createFolder,
  downloadDriveFile,
  driveMediaRequest,
  getDriveFile,
  listFolderChildren,
  uploadMultipart,
  uploadResumable,
} from "../src/lib/google/rest/drive";
import { createGoogleFetch } from "../src/lib/google/rest/http";

const noSleep = { sleep: async () => {}, random: () => 0 };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

interface Sent {
  url: string;
  method: string;
  headers: Headers;
  body: Uint8Array;
}

const restDeps = (fetch: typeof globalThis.fetch, tok = "tok") => ({
  fetch,
  getToken: async () => tok,
  retry: noSleep,
});

async function readBody(body: BodyInit | null | undefined): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  return new TextEncoder().encode(typeof body === "string" ? body : "");
}

/** Records each request and answers from a script (status, JSON body, or `"network"` throw). */
function fakeFetch(answers: Array<number | "network" | Record<string, unknown>>, tok = "tok") {
  const sent: Sent[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: await readBody(init?.body),
    });
    const answer = answers.shift();
    if (answer === undefined || answer === "network") throw new TypeError("Failed to fetch");
    if (typeof answer === "number") return new Response(answer === 200 ? '{"ok":true}' : "{}", { status: answer });
    return new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const fn = fetch as typeof globalThis.fetch;
  return { fetch: fn, deps: restDeps(fn, tok), sent };
}

// ---------------------------------------------------------------------------
// Authenticated fetch & retries
// ---------------------------------------------------------------------------

describe("googleFetch", () => {
  it("sends the session token as a bearer header and returns the response", async () => {
    const f = fakeFetch([200], "tok-1");
    const res = await createGoogleFetch(f.deps)("https://www.googleapis.com/drive/v3/files/abc", { what: "read the file" });
    await expect(res.json()).resolves.toEqual({ ok: true });
    expect(f.sent.map((s) => ({ url: s.url, auth: s.headers.get("Authorization"), method: s.method }))).toEqual([
      { url: "https://www.googleapis.com/drive/v3/files/abc", auth: "Bearer tok-1", method: "GET" },
    ]);
  });

  it("retries 429 and 5xx, then succeeds", async () => {
    const f = fakeFetch([429, 503, 200]);
    const res = await createGoogleFetch(f.deps)("https://sheets.googleapis.com/v4/spreadsheets/s", { what: "read the spreadsheet" });
    expect(res.status).toBe(200);
    expect(f.sent).toHaveLength(3);
  });

  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "not_found"],
  ] as const)("maps HTTP %i to a %s GoogleApiError without retrying", async (status, kind) => {
    const f = fakeFetch([status]);
    const err = await createGoogleFetch(f.deps)("https://www.googleapis.com/drive/v3/files/abc?key=secret", {
      what: "read the file",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).toMatchObject({ kind, status });
    expect(String((err as Error).message)).toMatch(/^Couldn't read the file \(HTTP \d+\)/);
    expect(f.sent).toHaveLength(1);
  });

  it("retries a 403 whose body says userRateLimitExceeded or rateLimitExceeded, as a rate limit", async () => {
    for (const reason of ["userRateLimitExceeded", "rateLimitExceeded"]) {
      const body = JSON.stringify({ error: { code: 403, errors: [{ domain: "usageLimits", reason }] } });
      let n = 0;
      const fetch = (async () =>
        ++n < 3 ? new Response(body, { status: 403 }) : new Response('{"ok":true}', { status: 200 })) as typeof globalThis.fetch;
      const res = await createGoogleFetch(restDeps(fetch))("https://www.googleapis.com/drive/v3/files/abc", { what: "read the file" });
      expect(res.status).toBe(200);
      expect(n).toBe(3);
    }
    const limited = JSON.stringify({ error: { errors: [{ reason: "userRateLimitExceeded" }] } });
    const always = (async () => new Response(limited, { status: 403 })) as typeof globalThis.fetch;
    await expect(createGoogleFetch(restDeps(always))("https://www.googleapis.com/x", { what: "list files" })).rejects.toMatchObject({
      kind: "rate_limited",
      status: 403,
    });
  });

  it("keeps a 403 without a rate-limit reason as forbidden, without retrying", async () => {
    let n = 0;
    const body = JSON.stringify({ error: { errors: [{ reason: "insufficientFilePermissions" }] } });
    const fetch = (async () => (n++, new Response(body, { status: 403 }))) as typeof globalThis.fetch;
    await expect(createGoogleFetch(restDeps(fetch))("https://www.googleapis.com/x", { what: "list files" })).rejects.toMatchObject({
      kind: "forbidden",
    });
    expect(n).toBe(1);
  });

  it("gives up on persistent rate limiting with a rate_limited error", async () => {
    const f = fakeFetch([429, 429, 429]);
    await expect(createGoogleFetch(f.deps)("https://www.googleapis.com/x", { what: "list files" })).rejects.toMatchObject({
      kind: "rate_limited",
      status: 429,
    });
    expect(f.sent).toHaveLength(3);
  });

  it("maps a persistent network failure to a network GoogleApiError", async () => {
    const f = fakeFetch(["network", "network", "network"]);
    await expect(createGoogleFetch(f.deps)("https://www.googleapis.com/x", { what: "list files" })).rejects.toMatchObject({
      kind: "network",
      status: null,
    });
  });

  it("propagates the session's error when no token is available", async () => {
    const f = fakeFetch([200]);
    const boom = new Error("needs gesture");
    const googleFetch = createGoogleFetch({ fetch: f.fetch, getToken: async () => Promise.reject(boom), retry: noSleep });
    await expect(googleFetch("https://www.googleapis.com/x", { what: "list files" })).rejects.toBe(boom);
    expect(f.sent).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Drive metadata & media request
// ---------------------------------------------------------------------------

describe("Drive media request", () => {
  it("downloads by id across shared drives with a bearer token", () => {
    expect(driveMediaRequest({ fileId: "f 1", token: "tok" })).toEqual({
      url: "https://www.googleapis.com/drive/v3/files/f%201?alt=media&supportsAllDrives=true",
      headers: { Authorization: "Bearer tok" },
    });
  });

  it("adds the resource-key header for link-shared files", () => {
    expect(driveMediaRequest({ fileId: "f1", resourceKey: "rk-9", token: "tok" }).headers).toEqual({
      Authorization: "Bearer tok",
      "X-Goog-Drive-Resource-Keys": "f1/rk-9",
    });
  });
});

describe("Drive file metadata", () => {
  it("reads size, MD5 and parents across shared drives", async () => {
    const f = fakeFetch([
      { id: "f1", name: "S1_R1_001.fastq.gz", mimeType: "application/gzip", size: "2048", md5Checksum: "abc123", parents: ["folder-1"] },
    ]);
    const file = await getDriveFile(f.deps, { fileId: "f1", resourceKey: "rk" });
    expect(file).toEqual({
      id: "f1",
      name: "S1_R1_001.fastq.gz",
      mimeType: "application/gzip",
      size: "2048",
      md5Checksum: "abc123",
      parents: ["folder-1"],
    });
    const url = new URL(f.sent[0]!.url);
    expect(url.origin + url.pathname).toBe("https://www.googleapis.com/drive/v3/files/f1");
    expect(url.searchParams.get("supportsAllDrives")).toBe("true");
    expect(url.searchParams.get("fields")).toContain("md5Checksum");
    expect(f.sent[0]!.headers.get("Authorization")).toBe("Bearer tok");
    expect(f.sent[0]!.headers.get("X-Goog-Drive-Resource-Keys")).toBe("f1/rk");
  });

  it("maps a 404 to a typed not_found error", async () => {
    const err = await getDriveFile(fakeFetch([404]).deps, { fileId: "gone" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).toMatchObject({ kind: "not_found", status: 404 });
  });

  it("rejects a response without an id as unreadable", async () => {
    await expect(getDriveFile(fakeFetch([{ name: "x" }]).deps, { fileId: "f1" })).rejects.toMatchObject({ kind: "server" });
  });
});

// ---------------------------------------------------------------------------
// Folder creation & multipart upload
// ---------------------------------------------------------------------------

function indexOf(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

describe("Drive createFolder", () => {
  it("creates a folder inside the parent with supportsAllDrives and returns its id", async () => {
    const f = fakeFetch([{ id: "fold-1", name: "Plate7_twain_20261203-0915", mimeType: "application/vnd.google-apps.folder" }], "tok-secret");
    const folder = await createFolder(f.deps, { name: "Plate7_twain_20261203-0915", parentId: "parent-9" });
    expect(folder).toMatchObject({ id: "fold-1", name: "Plate7_twain_20261203-0915" });
    expect(f.sent).toHaveLength(1);
    const req = f.sent[0]!;
    expect(req.method).toBe("POST");
    const url = new URL(req.url);
    expect(url.origin + url.pathname).toBe("https://www.googleapis.com/drive/v3/files");
    expect(url.searchParams.get("supportsAllDrives")).toBe("true");
    expect(req.headers.get("Authorization")).toBe("Bearer tok-secret");
    expect(req.headers.get("Content-Type")).toMatch(/^application\/json/);
    expect(JSON.parse(new TextDecoder().decode(req.body))).toEqual({
      name: "Plate7_twain_20261203-0915",
      mimeType: "application/vnd.google-apps.folder",
      parents: ["parent-9"],
      appProperties: { twainCreateId: expect.any(String) },
    });
  });

  it("after a 5xx, finds the folder its own failed POST created instead of creating a duplicate", async () => {
    const f = fakeFetch([503, { files: [{ id: "fold-1", name: "Plate7", mimeType: "application/vnd.google-apps.folder" }] }]);
    const folder = await createFolder(f.deps, { name: "Plate7", parentId: "parent-9" });
    expect(folder.id).toBe("fold-1");
    expect(f.sent.map((r) => r.method)).toEqual(["POST", "GET"]);

    const createId = (JSON.parse(new TextDecoder().decode(f.sent[0]!.body)) as { appProperties: { twainCreateId: string } })
      .appProperties.twainCreateId;
    expect(createId).toMatch(/^[0-9a-f]{16,}$/);
    const q = new URL(f.sent[1]!.url).searchParams.get("q")!;
    expect(q).toContain(`appProperties has { key='twainCreateId' and value='${createId}' }`);
    expect(q).toContain("'parent-9' in parents");
    expect(q).toContain("trashed = false");
  });

  it("retries the POST with the same create id when the lookup finds nothing", async () => {
    const f = fakeFetch([503, { files: [] }, { id: "fold-2", name: "Plate7" }]);
    const folder = await createFolder(f.deps, { name: "Plate7", parentId: "parent-9" });
    expect(folder.id).toBe("fold-2");
    expect(f.sent.map((r) => r.method)).toEqual(["POST", "GET", "POST"]);
    const ids = [f.sent[0]!, f.sent[2]!].map(
      (r) => (JSON.parse(new TextDecoder().decode(r.body)) as { appProperties: { twainCreateId: string } }).appProperties.twainCreateId
    );
    expect(ids[0]).toBe(ids[1]);
  });

  it("gives up after a bounded number of failed creates", async () => {
    const f = fakeFetch([503, { files: [] }, 503, { files: [] }, 503]);
    await expect(createFolder(f.deps, { name: "x", parentId: "p" })).rejects.toMatchObject({ kind: "server" });
    expect(f.sent.filter((r) => r.method === "POST")).toHaveLength(3);
  });

  it("maps a 403 on a read-only parent to a forbidden GoogleApiError", async () => {
    const err = await createFolder(fakeFetch([403]).deps, { name: "x", parentId: "ro" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).toMatchObject({ kind: "forbidden", status: 403 });
  });

  it("rejects a response without an id as a server error", async () => {
    await expect(createFolder(fakeFetch([{ name: "no id" }]).deps, { name: "x", parentId: "p" })).rejects.toMatchObject({
      kind: "server",
    });
  });
});

describe("Drive uploadMultipart", () => {
  it("sends one multipart/related body with JSON metadata then the file bytes", async () => {
    const f = fakeFetch([{ id: "file-1", name: "calls.tsv", size: "11" }]);
    const progress: number[] = [];
    const file = await uploadMultipart(f.deps, {
      name: "calls.tsv",
      parentId: "fold-1",
      contentType: "text/tab-separated-values",
      bytes: new TextEncoder().encode("a\tb\nc\td\n12"),
      onProgress: (n) => progress.push(n),
    });
    expect(file).toMatchObject({ id: "file-1", name: "calls.tsv" });

    const req = f.sent[0]!;
    expect(req.method).toBe("POST");
    const url = new URL(req.url);
    expect(url.origin + url.pathname).toBe("https://www.googleapis.com/upload/drive/v3/files");
    expect(url.searchParams.get("uploadType")).toBe("multipart");
    expect(url.searchParams.get("supportsAllDrives")).toBe("true");

    const boundary = /^multipart\/related; boundary=(.+)$/.exec(req.headers.get("Content-Type")!)?.[1];
    expect(boundary).toBeTruthy();
    const parts = new TextDecoder().decode(req.body).split(`--${boundary}`);
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe("");
    expect(parts[3]).toBe("--\r\n");
    const [metaHead, metaBody] = parts[1]!.split("\r\n\r\n");
    expect(metaHead).toBe("\r\nContent-Type: application/json; charset=UTF-8");
    expect(JSON.parse(metaBody!)).toEqual({ name: "calls.tsv", parents: ["fold-1"], mimeType: "text/tab-separated-values" });
    expect(parts[2]).toBe("\r\nContent-Type: text/tab-separated-values\r\n\r\na\tb\nc\td\n12\r\n");
    expect(progress.at(-1)).toBe(10);
  });

  it("keeps binary bytes intact in the media part", async () => {
    const f = fakeFetch([{ id: "file-2", name: "x.bin" }]);
    const bytes = new Uint8Array([0, 255, 13, 10, 45, 45, 128]);
    await uploadMultipart(f.deps, { name: "x.bin", parentId: "p", contentType: "application/octet-stream", bytes });
    const body = f.sent[0]!.body;
    const marker = new TextEncoder().encode("Content-Type: application/octet-stream\r\n\r\n");
    const at = indexOf(body, marker) + marker.length;
    expect([...body.subarray(at, at + bytes.length)]).toEqual([...bytes]);
  });

  it("retries a 503 and maps a 403 to forbidden", async () => {
    const ok = fakeFetch([503, { id: "f", name: "a" }]);
    await uploadMultipart(ok.deps, { name: "a", parentId: "p", contentType: "text/plain", bytes: new Uint8Array(1) });
    expect(ok.sent).toHaveLength(2);

    const ro = fakeFetch([403]);
    await expect(
      uploadMultipart(ro.deps, { name: "a", parentId: "p", contentType: "text/plain", bytes: new Uint8Array(1) })
    ).rejects.toMatchObject({ kind: "forbidden" });
  });
});

// ---------------------------------------------------------------------------
// Resumable upload
// ---------------------------------------------------------------------------

const KIB = 1024;
const SESSION = "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=sess-1";

function fakeResumable(script: Record<number, number | "network"> = {}) {
  const sent: Sent[] = [];
  let received = 0;
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = init?.body;
    const body = raw instanceof Uint8Array ? raw : new TextEncoder().encode(typeof raw === "string" ? raw : "");
    const req: Sent = { url: String(input), method: init?.method ?? "GET", headers: new Headers(init?.headers), body };
    const override = script[sent.push(req) - 1];
    if (override === "network") throw new TypeError("Failed to fetch");
    if (typeof override === "number") return new Response("{}", { status: override });
    if (req.method === "POST") {
      received = 0;
      return new Response("", { status: 200, headers: { Location: SESSION } });
    }
    const range = req.headers.get("Content-Range")!;
    const total = Number(range.split("/")[1]);
    if (!/^bytes \*\//.test(range)) {
      const [start, end] = range.slice("bytes ".length).split("/")[0]!.split("-").map(Number) as [number, number];
      if (start !== received) return new Response("{}", { status: 400 });
      expect(req.body.byteLength).toBe(end - start + 1);
      received = end + 1;
    }
    if (received >= total) return Response.json({ id: "file-big", name: "S1.tpe1", size: String(total) });
    return new Response("", { status: 308, headers: received > 0 ? { Range: `bytes=0-${received - 1}` } : {} });
  };
  return { fetch: fetch as typeof globalThis.fetch, sent, received: () => received };
}

function bytesOf(n: number): Uint8Array {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = i % 251;
  return b;
}

describe("Drive uploadResumable", () => {
  const upload = (fetch: typeof globalThis.fetch, total: number, extra: { signal?: AbortSignal } = {}) =>
    uploadResumable(restDeps(fetch), {
      name: "S1.tpe1",
      parentId: "p",
      contentType: "application/octet-stream",
      bytes: bytesOf(total),
      chunkBytes: 256 * KIB,
      ...extra,
    });

  it("opens a session with the metadata, then PUTs 256 KiB-multiple chunks with Content-Range", async () => {
    const f = fakeResumable();
    const total = 600 * KIB;
    const progress: number[] = [];
    const file = await uploadResumable(restDeps(f.fetch), {
      name: "S1.tpe1",
      parentId: "evidence-folder",
      contentType: "application/octet-stream",
      bytes: bytesOf(total),
      chunkBytes: 256 * KIB,
      onProgress: (n) => progress.push(n),
    });
    expect(file).toMatchObject({ id: "file-big" });

    const [init, ...chunks] = f.sent;
    expect(init!.method).toBe("POST");
    const url = new URL(init!.url);
    expect(url.origin + url.pathname).toBe("https://www.googleapis.com/upload/drive/v3/files");
    expect(url.searchParams.get("uploadType")).toBe("resumable");
    expect(url.searchParams.get("supportsAllDrives")).toBe("true");
    expect(init!.headers.get("X-Upload-Content-Type")).toBe("application/octet-stream");
    expect(init!.headers.get("X-Upload-Content-Length")).toBe(String(total));
    expect(JSON.parse(new TextDecoder().decode(init!.body))).toEqual({
      name: "S1.tpe1",
      parents: ["evidence-folder"],
      mimeType: "application/octet-stream",
    });

    expect(chunks.map((c) => [c.method, c.url, c.headers.get("Content-Range")])).toEqual([
      ["PUT", SESSION, `bytes 0-262143/${total}`],
      ["PUT", SESSION, `bytes 262144-524287/${total}`],
      ["PUT", SESSION, `bytes 524288-614399/${total}`],
    ]);
    expect([...chunks[1]!.body.subarray(0, 4)]).toEqual([...bytesOf(total).subarray(262144, 262148)]);
    expect(f.received()).toBe(total);
    expect(progress).toEqual([0, 262144, 524288, total]);
  });

  it("uses 8 MiB chunks by default and rejects chunk sizes that aren't 256 KiB multiples", async () => {
    const f = fakeResumable();
    const total = 9 * 1024 * KIB;
    await uploadResumable(restDeps(f.fetch), { name: "a", parentId: "p", contentType: "x/y", bytes: new Uint8Array(total) });
    expect(f.sent.slice(1).map((c) => c.headers.get("Content-Range"))).toEqual([
      `bytes 0-8388607/${total}`,
      `bytes 8388608-9437183/${total}`,
    ]);

    await expect(
      uploadResumable(restDeps(fakeResumable().fetch), {
        name: "a",
        parentId: "p",
        contentType: "x/y",
        bytes: new Uint8Array(10),
        chunkBytes: 1000,
      })
    ).rejects.toThrow(/256 KiB/);
  });

  it("after a 503 on a chunk, probes with bytes */total and resumes from what Drive has", async () => {
    const f = fakeResumable({ 2: 503 });
    const total = 600 * KIB;
    const file = await upload(f.fetch, total);
    expect(file.id).toBe("file-big");
    expect(f.sent.map((r) => [r.method, r.headers.get("Content-Range"), r.body.byteLength])).toEqual([
      ["POST", null, expect.any(Number)],
      ["PUT", `bytes 0-262143/${total}`, 262144],
      ["PUT", `bytes 262144-524287/${total}`, 262144],
      ["PUT", `bytes */${total}`, 0],
      ["PUT", `bytes 262144-524287/${total}`, 262144],
      ["PUT", `bytes 524288-614399/${total}`, 88 * KIB],
    ]);
    expect(f.sent.filter((r) => r.method === "POST")).toHaveLength(1);
  });

  it("resumes after a network drop, and finishes when the probe says every byte arrived", async () => {
    const total = 300 * KIB;
    const inner = fakeResumable();
    let calls = 0;
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await inner.fetch(input, init);
      if (++calls === 3) throw new TypeError("Failed to fetch");
      return res;
    }) as typeof globalThis.fetch;
    const file = await upload(fetch, total);
    expect(file.id).toBe("file-big");
    expect(inner.sent.map((r) => r.headers.get("Content-Range"))).toEqual([
      null,
      `bytes 0-262143/${total}`,
      `bytes 262144-307199/${total}`,
      `bytes */${total}`,
    ]);
  });

  it("starts a new session when the old one has expired (404)", async () => {
    const f = fakeResumable({ 2: 404 });
    await upload(f.fetch, 600 * KIB);
    expect(f.sent.filter((r) => r.method === "POST")).toHaveLength(2);
  });

  it("gives up with a typed error after repeated failures, and stops at once when cancelled", async () => {
    const failing = fakeResumable(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [i + 1, 503])));
    await expect(upload(failing.fetch, 600 * KIB)).rejects.toMatchObject({ name: "GoogleApiError", kind: "server" });

    const ac = new AbortController();
    const f = fakeResumable();
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (f.sent.length === 2) ac.abort();
      return f.fetch(input, init);
    }) as typeof globalThis.fetch;
    await expect(upload(fetch, 600 * KIB, { signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("maps a 403 on a chunk to forbidden without retrying", async () => {
    const f = fakeResumable({ 1: 403 });
    await expect(upload(f.fetch, 600 * KIB)).rejects.toMatchObject({ kind: "forbidden", status: 403 });
    expect(f.sent).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Folder listing, file download & Drive import source
// ---------------------------------------------------------------------------

function routedDrive(route: (url: URL) => Response | undefined) {
  const calls: { url: URL; headers: Headers }[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, headers: new Headers(init?.headers) });
    return route(url) ?? new Response("{}", { status: 404 });
  };
  return { deps: restDeps(fetch as typeof globalThis.fetch), calls };
}

describe("Drive folder listing", () => {
  it("lists every child across pages, in shared drives too", async () => {
    const drive = routedDrive((url) => {
      if (url.pathname !== "/drive/v3/files") return undefined;
      return url.searchParams.get("pageToken") === "p2"
        ? json({ files: [{ id: "c", name: "evidence", mimeType: "application/vnd.google-apps.folder" }] })
        : json({
            files: [
              { id: "a", name: "calls.tsv", mimeType: "text/tab-separated-values", size: "12" },
              { id: "b", name: "twain_run.json", mimeType: "application/json", size: "900" },
            ],
            nextPageToken: "p2",
          });
    });
    const files = await listFolderChildren(drive.deps, { folderId: "root'1" });
    expect(files.map((f) => f.name)).toEqual(["calls.tsv", "twain_run.json", "evidence"]);
    expect(files[0]).toMatchObject({ id: "a", size: "12" });
    const first = drive.calls[0]!.url;
    expect(first.searchParams.get("q")).toBe("'root\\'1' in parents and trashed = false");
    expect(first.searchParams.get("supportsAllDrives")).toBe("true");
    expect(first.searchParams.get("includeItemsFromAllDrives")).toBe("true");
    expect(drive.calls[0]!.headers.get("Authorization")).toBe("Bearer tok");
  });

  it("maps a folder twain can't see to not_found", async () => {
    const err = await listFolderChildren(routedDrive(() => undefined).deps, { folderId: "x" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).toMatchObject({ kind: "not_found" });
  });
});

describe("Drive file download", () => {
  it("downloads a file's bytes with alt=media", async () => {
    const drive = routedDrive((url) =>
      url.pathname === "/drive/v3/files/f1" && url.searchParams.get("alt") === "media"
        ? new Response(new Uint8Array([1, 2, 3]), { status: 200 })
        : undefined
    );
    expect(await downloadDriveFile(drive.deps, { fileId: "f1", resourceKey: "rk" })).toEqual(new Uint8Array([1, 2, 3]));
    expect(drive.calls[0]!.headers.get("X-Goog-Drive-Resource-Keys")).toBe("f1/rk");
  });
});

describe("Drive export folder as an import source", () => {
  const FOLDER = "application/vnd.google-apps.folder";
  const tree: Record<string, { id: string; name: string; mimeType: string; size?: string }[]> = {
    exp: [
      { id: "m", name: "twain_run.json", mimeType: "application/json", size: "3" },
      { id: "c", name: "calls.tsv", mimeType: "text/tab-separated-values", size: "2" },
      { id: "ev", name: "evidence", mimeType: FOLDER },
      { id: "junk", name: "notes", mimeType: FOLDER },
    ],
    ev: [{ id: "s1", name: "S1.tpe1", mimeType: "application/octet-stream", size: "4" }],
    junk: [{ id: "n", name: "readme.txt", mimeType: "text/plain" }],
  };
  const bodies: Record<string, Uint8Array<ArrayBuffer>> = { m: new Uint8Array([1, 2, 3]), s1: new Uint8Array([9, 9, 9, 9]) };
  const drive = () =>
    routedDrive((url) => {
      if (url.pathname === "/drive/v3/files") {
        const parent = /^'(.+)' in parents/.exec(url.searchParams.get("q") ?? "")?.[1] ?? "";
        return json({ files: tree[parent] ?? [] });
      }
      const body = bodies[url.pathname.split("/").pop()!];
      return body ? new Response(body, { status: 200 }) : undefined;
    });

  it("maps a picked export folder to relative paths, descending into evidence/", async () => {
    const d = drive();
    const source = await driveFolderImportSource(d.deps, { folderId: "exp" });
    expect(source.provider).toBe("gdrive");
    expect(source.locator).toBe("exp");
    expect([...source.paths].sort()).toEqual(["calls.tsv", "evidence/S1.tpe1", "twain_run.json"]);
    expect(await source.read("evidence/S1.tpe1")).toEqual(new Uint8Array([9, 9, 9, 9]));
    expect(d.calls.some((c) => c.url.searchParams.get("q")?.startsWith("'junk'"))).toBe(false);
  });

  it("builds a source from files picked inside a shared folder, listing a picked evidence folder", async () => {
    const d = drive();
    const source = await drivePickedImportSource(d.deps, [
      { id: "m", name: "twain_run.json", mimeType: "application/json", parentId: "exp" },
      { id: "c", name: "calls.tsv", mimeType: "text/tab-separated-values", parentId: "exp" },
      { id: "ev", name: "evidence", mimeType: FOLDER, parentId: "exp" },
    ]);
    expect(source.locator).toBe("exp");
    expect([...source.paths].sort()).toEqual(["calls.tsv", "evidence/S1.tpe1", "twain_run.json"]);
    expect(await source.read("twain_run.json")).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("rejects reading a path the folder doesn't have", async () => {
    const source = await driveFolderImportSource(drive().deps, { folderId: "exp" });
    await expect(source.read("allele_data.txt")).rejects.toThrow(/allele_data\.txt/);
  });
});
