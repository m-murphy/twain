import { describe, expect, it } from "vitest";
import { GoogleApiError } from "../src/lib/google/errors";
import { driveMediaRequest, getDriveFile } from "../src/lib/google/rest/drive";

const noSleep = { sleep: async () => {}, random: () => 0 };

function recording(status: number, body: unknown) {
  const calls: { url: string; headers: Headers }[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return new Response(JSON.stringify(body), { status });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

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
    const f = recording(200, {
      id: "f1",
      name: "S1_R1_001.fastq.gz",
      mimeType: "application/gzip",
      size: "2048",
      md5Checksum: "abc123",
      parents: ["folder-1"],
    });
    const file = await getDriveFile(
      { fetch: f.fetch, getToken: async () => "tok", retry: noSleep },
      { fileId: "f1", resourceKey: "rk" }
    );
    expect(file).toEqual({
      id: "f1",
      name: "S1_R1_001.fastq.gz",
      mimeType: "application/gzip",
      size: "2048",
      md5Checksum: "abc123",
      parents: ["folder-1"],
    });
    const url = new URL(f.calls[0]!.url);
    expect(url.origin + url.pathname).toBe("https://www.googleapis.com/drive/v3/files/f1");
    expect(url.searchParams.get("supportsAllDrives")).toBe("true");
    expect(url.searchParams.get("fields")).toContain("md5Checksum");
    expect(f.calls[0]!.headers.get("Authorization")).toBe("Bearer tok");
    expect(f.calls[0]!.headers.get("X-Goog-Drive-Resource-Keys")).toBe("f1/rk");
  });

  it("maps a 404 to a typed not_found error", async () => {
    const f = recording(404, {});
    const err = await getDriveFile({ fetch: f.fetch, getToken: async () => "tok", retry: noSleep }, { fileId: "gone" }).catch(
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).toMatchObject({ kind: "not_found", status: 404 });
  });

  it("rejects a response without an id as unreadable", async () => {
    const f = recording(200, { name: "x" });
    await expect(
      getDriveFile({ fetch: f.fetch, getToken: async () => "tok", retry: noSleep }, { fileId: "f1" })
    ).rejects.toMatchObject({ kind: "server" });
  });
});
