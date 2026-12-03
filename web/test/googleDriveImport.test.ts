import { describe, expect, it } from "vitest";
import { GoogleApiError } from "../src/lib/google/errors";
import { driveFolderImportSource, drivePickedImportSource } from "../src/lib/google/driveImport";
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
    fakeDrive((url) => {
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
    // Only the evidence subfolder is listed, not unrelated folders.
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
