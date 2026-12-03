import { describe, expect, it } from "vitest";
import { GoogleApiError } from "../src/lib/google/errors";
import { downloadDriveFile, listFolderChildren } from "../src/lib/google/rest/drive";

const noSleep = { sleep: async () => {}, random: () => 0 };

type Route = (url: URL) => Response | undefined;

/** A fake `fetch` answering from `route`; unknown URLs are 404s. */
function fakeDrive(route: Route) {
  const calls: { url: URL; headers: Headers }[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, headers: new Headers(init?.headers) });
    return route(url) ?? new Response("{}", { status: 404 });
  };
  return { deps: { fetch: fetch as typeof globalThis.fetch, getToken: async () => "tok", retry: noSleep }, calls };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe("Drive folder listing", () => {
  it("lists every child across pages, in shared drives too", async () => {
    const drive = fakeDrive((url) => {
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
    const drive = fakeDrive(() => undefined);
    const err = await listFolderChildren(drive.deps, { folderId: "x" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).toMatchObject({ kind: "not_found" });
  });
});

describe("Drive file download", () => {
  it("downloads a file's bytes with alt=media", async () => {
    const drive = fakeDrive((url) =>
      url.pathname === "/drive/v3/files/f1" && url.searchParams.get("alt") === "media"
        ? new Response(new Uint8Array([1, 2, 3]), { status: 200 })
        : undefined
    );
    expect(await downloadDriveFile(drive.deps, { fileId: "f1", resourceKey: "rk" })).toEqual(new Uint8Array([1, 2, 3]));
    expect(drive.calls[0]!.headers.get("X-Goog-Drive-Resource-Keys")).toBe("f1/rk");
  });
});
