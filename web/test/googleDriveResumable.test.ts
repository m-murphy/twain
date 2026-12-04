import { describe, expect, it } from "vitest";
import { uploadResumable } from "../src/lib/google/rest/drive";

const KIB = 1024;
const SESSION = "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=sess-1";

interface Sent {
  url: string;
  method: string;
  headers: Headers;
  body: Uint8Array;
}


/**
 * A fake Drive resumable endpoint that really tracks what it received. `script` can override the
 * answer to the n-th request (0-based) with a status or a network failure; everything else is
 * answered the way Drive does: 200 + Location for the session, 308 + Range for partial chunks,
 * 200 + file JSON once all bytes are in.
 */
function fakeResumable(script: Record<number, number | "network"> = {}) {
  const sent: Sent[] = [];
  let received = 0;
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = init?.body;
    const body = raw instanceof Uint8Array ? raw : new TextEncoder().encode(typeof raw === "string" ? raw : "");
    const req: Sent = { url: String(input), method: init?.method ?? "GET", headers: new Headers(init?.headers), body };
    const override = script[sent.push(req) - 1];
    // An overridden request never reaches Drive's state.
    if (override === "network") throw new TypeError("Failed to fetch");
    if (typeof override === "number") return new Response("{}", { status: override });
    return respond(req);
  };

  const respond = (req: Sent): Response => {
    if (req.method === "POST") {
      received = 0;
      return new Response("", { status: 200, headers: { Location: SESSION } });
    }
    const range = req.headers.get("Content-Range")!;
    const total = Number(range.split("/")[1]);
    const probe = /^bytes \*\//.test(range);
    if (!probe) {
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

const deps = (fetch: typeof globalThis.fetch) => ({
  fetch,
  getToken: async () => "tok",
  retry: { sleep: async () => {}, random: () => 0 },
});

function bytesOf(n: number): Uint8Array {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = i % 251;
  return b;
}

describe("Drive uploadResumable", () => {
  it("opens a session with the metadata, then PUTs 256 KiB-multiple chunks with Content-Range", async () => {
    const f = fakeResumable();
    const total = 600 * KIB;
    const progress: number[] = [];
    const file = await uploadResumable(deps(f.fetch), {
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
    await uploadResumable(deps(f.fetch), { name: "a", parentId: "p", contentType: "x/y", bytes: bytesOf(total) });
    expect(f.sent.slice(1).map((c) => c.headers.get("Content-Range"))).toEqual([
      `bytes 0-8388607/${total}`,
      `bytes 8388608-9437183/${total}`,
    ]);

    await expect(
      uploadResumable(deps(fakeResumable().fetch), {
        name: "a",
        parentId: "p",
        contentType: "x/y",
        bytes: bytesOf(10),
        chunkBytes: 1000,
      })
    ).rejects.toThrow(/256 KiB/);
  });

  const upload = (fetch: typeof globalThis.fetch, total: number, extra: { signal?: AbortSignal } = {}) =>
    uploadResumable(deps(fetch), {
      name: "S1.tpe1",
      parentId: "p",
      contentType: "application/octet-stream",
      bytes: bytesOf(total),
      chunkBytes: 256 * KIB,
      ...extra,
    });

  it("after a 503 on a chunk, probes with bytes */total and resumes from what Drive has", async () => {
    // Request 2 is the second chunk: Drive answers 503 without storing it.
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
    // One session only: resuming never restarts the upload.
    expect(f.sent.filter((r) => r.method === "POST")).toHaveLength(1);
  });

  it("resumes after a network drop, and finishes when the probe says every byte arrived", async () => {
    // The last chunk lands but its response is lost; the probe then returns the file.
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
    const total = 600 * KIB;
    await upload(f.fetch, total);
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
