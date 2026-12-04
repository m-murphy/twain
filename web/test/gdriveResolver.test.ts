import { describe, expect, it } from "vitest";
import { needsGestureError } from "../src/lib/google/errors";
import { CredentialError } from "../src/lib/remote/fetchPlan";
import { RemoteFetchError } from "../src/lib/remote/fetchPipeline";
import { resolverRegistry } from "../src/lib/remote/resolverRegistry";
import { createGDriveResolver } from "../src/lib/remote/resolvers/gdrive";
import type { GDriveRemoteFastq, InputSourceRecord } from "../src/types";

const desc: GDriveRemoteFastq = {
  kind: "gdrive",
  fileId: "F1",
  name: "S1_S1_L001_R1_001.fastq.gz",
  size: 1234,
  parentId: "folder-1",
};

const noSleep = { sleep: async () => {}, random: () => 0 };

/** A session whose token can be swapped, recording the validity each caller asked for. */
function fakeSession(token: string | Error = "tok-1") {
  const asked: number[] = [];
  let current = token;
  return {
    asked,
    set(next: string | Error) {
      current = next;
    },
    session: {
      async getAccessToken({ minValiditySeconds }: { minValiditySeconds: number }) {
        asked.push(minValiditySeconds);
        if (current instanceof Error) throw current;
        return current;
      },
    },
  };
}

function metaFetch(status = 200, body: unknown = { id: "F1", name: desc.name, mimeType: "application/gzip", size: "1234", md5Checksum: "ABCDEF0123" }) {
  const calls: { url: string; headers: Headers }[] = [];
  const fn = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return new Response(JSON.stringify(body), { status });
  };
  return { fn: fn as typeof fetch, calls };
}

describe("gdrive resolver", () => {
  it("is discovered from the plug-in directory", () => {
    expect(resolverRegistry.kinds()).toContain("gdrive");
  });

  it("plans an alt=media download with a bearer token and Drive's size and MD5", async () => {
    const s = fakeSession("tok-1");
    const f = metaFetch();
    const r = createGDriveResolver({ session: s.session, fetch: f.fn, retry: noSleep });
    const plan = await r.resolve(desc, { purpose: "download" });
    expect(plan).toEqual({
      url: "https://www.googleapis.com/drive/v3/files/F1?alt=media&supportsAllDrives=true",
      headers: { Authorization: "Bearer tok-1" },
      expected: { bytes: 1234, md5: "abcdef0123" },
      displayName: "S1_S1_L001_R1_001.fastq.gz",
    });
    expect(new URL(f.calls[0]!.url).searchParams.get("supportsAllDrives")).toBe("true");
    expect(f.calls[0]!.headers.get("Authorization")).toBe("Bearer tok-1");
  });

  it("sends the resource key on metadata and media requests", async () => {
    const f = metaFetch();
    const r = createGDriveResolver({ session: fakeSession().session, fetch: f.fn, retry: noSleep });
    const plan = await r.resolve({ ...desc, resourceKey: "rk-1" }, { purpose: "download" });
    expect(plan.headers?.["X-Goog-Drive-Resource-Keys"]).toBe("F1/rk-1");
    expect(f.calls[0]!.headers.get("X-Goog-Drive-Resource-Keys")).toBe("F1/rk-1");
  });

  it("omits MD5 when Drive has none and falls back to the picked size", async () => {
    const f = metaFetch(200, { id: "F1", name: desc.name, mimeType: "application/gzip" });
    const r = createGDriveResolver({ session: fakeSession().session, fetch: f.fn, retry: noSleep });
    const plan = await r.resolve(desc, { purpose: "download" });
    expect(plan.expected).toEqual({ bytes: 1234 });
  });

  it("probes without a metadata call", async () => {
    const f = metaFetch();
    const r = createGDriveResolver({ session: fakeSession().session, fetch: f.fn, retry: noSleep });
    const plan = await r.resolve(desc, { purpose: "probe" });
    expect(plan.url).toBe("https://www.googleapis.com/drive/v3/files/F1?alt=media&supportsAllDrives=true");
    expect(f.calls).toHaveLength(0);
  });

  it("refreshes for at least 10 minutes and resolves with the replaced token", async () => {
    const s = fakeSession("old");
    const r = createGDriveResolver({ session: s.session, fetch: metaFetch().fn, retry: noSleep });
    s.set("new");
    await r.refreshBeforeDispatch!([desc], {});
    expect(s.asked).toContain(600);
    const plan = await r.resolve(desc, { purpose: "download" });
    expect(plan.headers?.Authorization).toBe("Bearer new");
  });

  it("surfaces a needed click as the foundation's needs-user-gesture CredentialError", async () => {
    const s = fakeSession(needsGestureError());
    const r = createGDriveResolver({ session: s.session, fetch: metaFetch().fn, retry: noSleep });
    const err = await r.refreshBeforeDispatch!([desc], {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CredentialError);
    expect(err).toMatchObject({ kind: "gdrive", reason: "needs-user-gesture" });
    await expect(r.resolve(desc, { purpose: "probe" })).rejects.toMatchObject({ reason: "needs-user-gesture" });
  });

  it.each([
    [401, "needs-user-gesture"],
    [403, "rejected"],
  ] as const)("maps metadata HTTP %i to a %s CredentialError", async (status, reason) => {
    const r = createGDriveResolver({ session: fakeSession().session, fetch: metaFetch(status, {}).fn, retry: noSleep });
    const err = await r.resolve(desc, { purpose: "download" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CredentialError);
    expect(err).toMatchObject({ kind: "gdrive", reason });
    expect(String((err as Error).message)).toContain(desc.name);
  });

  it("invalidates the refused token on a 401 (not on a 403), so a reconnect replaces it", async () => {
    for (const [status, expected] of [
      [401, ["tok-1"]],
      [403, []],
    ] as const) {
      const invalidated: string[] = [];
      const s = fakeSession("tok-1");
      const session = { ...s.session, invalidateAccessToken: (t: string) => void invalidated.push(t) };
      const r = createGDriveResolver({ session, fetch: metaFetch(status, {}).fn, retry: noSleep });
      await r.resolve(desc, { purpose: "download" }).catch(() => {});
      expect(invalidated).toEqual(expected);
    }
  });

  it("fails a removed file with a non-retryable error naming the file and status", async () => {
    const r = createGDriveResolver({ session: fakeSession().session, fetch: metaFetch(404, {}).fn, retry: noSleep });
    const err = await r.resolve(desc, { purpose: "download" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteFetchError);
    expect(err).toMatchObject({ status: 404, retryable: false, displayName: desc.name });
  });

  it("records a secret-free gdrive:// input source with the parent folder", () => {
    const r = createGDriveResolver({ session: fakeSession().session });
    expect(r.toInputSource(desc)).toEqual({ uri: "gdrive://files/F1", attributes: { parent_id: "folder-1" } });
    expect(r.toInputSource({ ...desc, parentId: undefined })).toEqual({ uri: "gdrive://files/F1", attributes: {} });
  });

  it("links the parent folder in Google Drive", () => {
    const r = createGDriveResolver({ session: fakeSession().session });
    const record: InputSourceRecord = { sample: "S1", provider: "gdrive", mates: [], attributes: { parent_id: "folder-1" } };
    expect(r.presentInputSource!(record)).toEqual([
      { label: "Open folder in Google Drive", href: "https://drive.google.com/drive/folders/folder-1" },
    ]);
    expect(r.presentInputSource!({ ...record, attributes: {} })).toEqual([]);
  });
});
