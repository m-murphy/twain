import { describe, expect, it } from "vitest";
import { GoogleApiError } from "../src/lib/google/errors";
import { createFolder, uploadMultipart } from "../src/lib/google/rest/drive";

interface Sent {
  url: string;
  method: string;
  headers: Headers;
  body: Uint8Array;
}

/** Records each request and answers from a script (a status, or a JSON body with 200). */
function fakeFetch(answers: Array<number | Record<string, unknown>>) {
  const sent: Sent[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body;
    const bytes =
      body instanceof Uint8Array
        ? body
        : body instanceof Blob
          ? new Uint8Array(await body.arrayBuffer())
          : new TextEncoder().encode(typeof body === "string" ? body : "");
    sent.push({ url: String(input), method: init?.method ?? "GET", headers: new Headers(init?.headers), body: bytes });
    const answer = answers.shift() ?? 500;
    return typeof answer === "number"
      ? new Response("{}", { status: answer })
      : new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { fetch: fetch as typeof globalThis.fetch, sent };
}

const deps = (fetch: typeof globalThis.fetch) => ({
  fetch,
  getToken: async () => "tok-secret",
  retry: { sleep: async () => {}, random: () => 0 },
});

describe("Drive createFolder", () => {
  it("creates a folder inside the parent with supportsAllDrives and returns its id", async () => {
    const f = fakeFetch([{ id: "fold-1", name: "Plate7_twain_20261203-0915", mimeType: "application/vnd.google-apps.folder" }]);
    const folder = await createFolder(deps(f.fetch), { name: "Plate7_twain_20261203-0915", parentId: "parent-9" });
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
    // The POST reached Drive (it made the folder) but answered 503.
    const f = fakeFetch([503, { files: [{ id: "fold-1", name: "Plate7", mimeType: "application/vnd.google-apps.folder" }] }]);
    const folder = await createFolder(deps(f.fetch), { name: "Plate7", parentId: "parent-9" });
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
    const folder = await createFolder(deps(f.fetch), { name: "Plate7", parentId: "parent-9" });
    expect(folder.id).toBe("fold-2");
    expect(f.sent.map((r) => r.method)).toEqual(["POST", "GET", "POST"]);
    const ids = [f.sent[0]!, f.sent[2]!].map(
      (r) => (JSON.parse(new TextDecoder().decode(r.body)) as { appProperties: { twainCreateId: string } }).appProperties.twainCreateId
    );
    expect(ids[0]).toBe(ids[1]);
  });

  it("gives up after a bounded number of failed creates", async () => {
    const f = fakeFetch([503, { files: [] }, 503, { files: [] }, 503]);
    await expect(createFolder(deps(f.fetch), { name: "x", parentId: "p" })).rejects.toMatchObject({ kind: "server" });
    expect(f.sent.filter((r) => r.method === "POST")).toHaveLength(3);
  });

  it("maps a 403 on a read-only parent to a forbidden GoogleApiError", async () => {
    const f = fakeFetch([403]);
    const err = await createFolder(deps(f.fetch), { name: "x", parentId: "ro" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).toMatchObject({ kind: "forbidden", status: 403 });
  });

  it("rejects a response without an id as a server error", async () => {
    const f = fakeFetch([{ name: "no id" }]);
    await expect(createFolder(deps(f.fetch), { name: "x", parentId: "p" })).rejects.toMatchObject({ kind: "server" });
  });
});

describe("Drive uploadMultipart", () => {
  it("sends one multipart/related body with JSON metadata then the file bytes", async () => {
    const f = fakeFetch([{ id: "file-1", name: "calls.tsv", size: "11" }]);
    const progress: number[] = [];
    const file = await uploadMultipart(deps(f.fetch), {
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

    const contentType = req.headers.get("Content-Type")!;
    const boundary = /^multipart\/related; boundary=(.+)$/.exec(contentType)?.[1];
    expect(boundary).toBeTruthy();
    const body = new TextDecoder().decode(req.body);
    const parts = body.split(`--${boundary}`);
    // ["", metadata part, media part, "--\r\n"]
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
    await uploadMultipart(deps(f.fetch), { name: "x.bin", parentId: "p", contentType: "application/octet-stream", bytes });
    const body = f.sent[0]!.body;
    const marker = new TextEncoder().encode("Content-Type: application/octet-stream\r\n\r\n");
    const at = indexOf(body, marker) + marker.length;
    expect([...body.subarray(at, at + bytes.length)]).toEqual([...bytes]);
  });

  it("retries a 503 and maps a 403 to forbidden", async () => {
    const ok = fakeFetch([503, { id: "f", name: "a" }]);
    await uploadMultipart(deps(ok.fetch), { name: "a", parentId: "p", contentType: "text/plain", bytes: new Uint8Array(1) });
    expect(ok.sent).toHaveLength(2);

    const ro = fakeFetch([403]);
    await expect(
      uploadMultipart(deps(ro.fetch), { name: "a", parentId: "p", contentType: "text/plain", bytes: new Uint8Array(1) })
    ).rejects.toMatchObject({ kind: "forbidden" });
  });
});

function indexOf(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}
