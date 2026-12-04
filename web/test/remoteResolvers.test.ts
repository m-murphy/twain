import { describe, expect, it } from "vitest";
import { CredentialError } from "../src/lib/remote/fetchPlan";
import { RemoteFetchError } from "../src/lib/remote/fetchPipeline";
import { buildResolverRegistry, resolverRegistry } from "../src/lib/remote/resolverRegistry";
import { createBaseSpaceResolver } from "../src/lib/remote/resolvers/basespace";
import { withoutRejectedBaseSpaceToken, type BaseSpaceSession } from "../src/lib/basespace";
import type { BaseSpaceRemoteFastq } from "../src/types";

const desc: BaseSpaceRemoteFastq = {
  kind: "basespace",
  fileId: "F1",
  name: "S1_L001_R1_001.fastq.gz",
  size: 1234,
  apiBase: "https://api.basespace.illumina.com",
  projectId: "P1",
};

function session(tokens: Record<string, string>): BaseSpaceSession {
  return {
    regionId: "us",
    webBase: "https://basespace.illumina.com",
    apiBase: "https://api.basespace.illumina.com",
    browseToken: "browse",
    user: { id: "u", name: "U", email: "", isWorkgroup: false },
    projectTokens: tokens,
    runTokens: {},
  };
}

function metaFetch(status = 200) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fn = (async (url: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(url), headers: { ...(init.headers as Record<string, string>) } });
    return new Response(
      status === 200 ? JSON.stringify({ HrefContent: "https://s3.amazonaws.com/b/k?X-Amz-Signature=S" }) : "{}",
      { status }
    );
  }) as typeof fetch;
  return { fn, calls };
}

describe("resolver registry", () => {
  it("discovers the BaseSpace resolver from the plug-in directory", () => {
    expect(resolverRegistry.kinds()).toContain("basespace");
  });

  it("names the missing resolver for an unregistered kind", () => {
    const reg = buildResolverRegistry([]);
    expect(() => reg.get("ena")).toThrow(/No resolver for `ena`/);
    expect(() => reg.get("ena")).toThrow(/resolvers\/ena\.ts/);
  });

  it("rejects duplicate registrations", () => {
    const r = createBaseSpaceResolver({ getSession: () => null });
    expect(() => buildResolverRegistry([r, r])).toThrow(/basespace/);
  });
});

describe("BaseSpace resolver", () => {
  it("resolves a presigned plan with the session's per-project token", async () => {
    const f = metaFetch();
    const r = createBaseSpaceResolver({ getSession: () => session({ P1: "proj-tok" }), fetch: f.fn });
    const p = await r.resolve(desc, { purpose: "download" });
    expect(f.calls[0]!.url).toBe("https://api.basespace.illumina.com/v2/files/F1/content?redirect=meta");
    expect(f.calls[0]!.headers["x-access-token"]).toBe("proj-tok");
    expect(p).toEqual({
      url: "https://s3.amazonaws.com/b/k?X-Amz-Signature=S",
      expected: { bytes: 1234 },
      displayName: "S1_L001_R1_001.fastq.gz",
    });
    expect(JSON.stringify(p)).not.toContain("proj-tok");
  });

  it("needs a user gesture when there is no session or project token", async () => {
    const none = createBaseSpaceResolver({ getSession: () => null, fetch: metaFetch().fn });
    const err = await none.resolve(desc, { purpose: "probe" }).catch((e) => e);
    expect(err).toBeInstanceOf(CredentialError);
    expect(err.reason).toBe("needs-user-gesture");
    const noTok = createBaseSpaceResolver({ getSession: () => session({}), fetch: metaFetch().fn });
    await expect(noTok.refreshBeforeDispatch!([desc], {})).rejects.toMatchObject({ reason: "needs-user-gesture" });
    const ok = createBaseSpaceResolver({ getSession: () => session({ P1: "t" }), fetch: metaFetch().fn });
    await expect(ok.refreshBeforeDispatch!([desc], {})).resolves.toBeUndefined();
  });

  it("pauses on a refused token (401, or 403 on a project grant) after forgetting it", async () => {
    for (const status of [401, 403] as const) {
      const forgotten: unknown[] = [];
      const r = createBaseSpaceResolver({
        getSession: () => session({ P1: "t" }),
        forgetToken: (token, rejection) => forgotten.push([token, rejection]),
        fetch: metaFetch(status).fn,
      });
      await expect(r.resolve(desc, { purpose: "download" })).rejects.toMatchObject({ kind: "basespace", reason: "needs-user-gesture" });
      expect(forgotten).toEqual([["t", { status, projectId: "P1" }]]);
    }
  });

  it("fails only the sample on a 403 for a file read with the browse token", async () => {
    const forgotten: unknown[] = [];
    const r = createBaseSpaceResolver({
      getSession: () => session({}),
      forgetToken: (token) => forgotten.push(token),
      fetch: metaFetch(403).fn,
    });
    await expect(r.resolve({ ...desc, projectId: undefined }, { purpose: "download" })).rejects.toMatchObject({
      kind: "basespace",
      reason: "rejected",
    });
    expect(forgotten).toEqual([]);
  });

  it("refuses to send a token to a non-BaseSpace API host", async () => {
    const f = metaFetch();
    const r = createBaseSpaceResolver({ getSession: () => session({ P1: "t" }), fetch: f.fn });
    await expect(r.resolve({ ...desc, apiBase: "https://evil.example.com" }, { purpose: "download" })).rejects.toThrow(
      /BaseSpace/
    );
    expect(f.calls).toHaveLength(0);
  });

  it("reports 429, 5xx and network failures as retryable, sanitised fetch errors", async () => {
    for (const status of [429, 500, 503]) {
      const r = createBaseSpaceResolver({ getSession: () => session({ P1: "secret-tok" }), fetch: metaFetch(status).fn });
      const err = await r.resolve(desc, { purpose: "download" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RemoteFetchError);
      expect(err).toMatchObject({ retryable: true, status });
      expect((err as Error).message).toContain(desc.name);
      expect((err as Error).message).not.toContain("secret-tok");
    }
    const offline = (async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;
    const r = createBaseSpaceResolver({ getSession: () => session({ P1: "t" }), fetch: offline });
    await expect(r.resolve(desc, { purpose: "download" })).rejects.toMatchObject({
      name: "RemoteFetchError",
      failure: "network",
      retryable: true,
    });
  });

  it("reports 404 and a missing download URL as non-retryable fetch errors", async () => {
    const notFound = createBaseSpaceResolver({ getSession: () => session({ P1: "t" }), fetch: metaFetch(404).fn });
    await expect(notFound.resolve(desc, { purpose: "download" })).rejects.toMatchObject({
      name: "RemoteFetchError",
      status: 404,
      retryable: false,
    });
    const noHref = (async () => new Response("{}", { status: 200 })) as typeof fetch;
    const r = createBaseSpaceResolver({ getSession: () => session({ P1: "t" }), fetch: noHref });
    const err = await r.resolve(desc, { purpose: "download" }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "RemoteFetchError", retryable: false });
    expect((err as Error).message).toMatch(/download URL/);
  });
});

describe("withoutRejectedBaseSpaceToken", () => {
  const base = { ...session({ P1: "proj", P2: "proj", P3: "other" }), runTokens: { R1: "proj", R2: "browse" } };

  it("a 401 on the browse token ends the whole sign-in", () => {
    expect(withoutRejectedBaseSpaceToken(base, "browse", { status: 401 })).toBeNull();
  });

  it("a 401 on a project token drops every grant held under it", () => {
    expect(withoutRejectedBaseSpaceToken(base, "proj", { status: 401, projectId: "P1" })).toEqual({
      ...base,
      projectTokens: { P3: "other" },
      runTokens: { R2: "browse" },
    });
  });

  it("a 403 drops only that project's grant", () => {
    expect(withoutRejectedBaseSpaceToken(base, "proj", { status: 403, projectId: "P1" })).toEqual({
      ...base,
      projectTokens: { P2: "proj", P3: "other" },
    });
  });

  it("leaves a token a reconnect already replaced", () => {
    const replaced = { ...base, projectTokens: { P1: "new" } };
    expect(withoutRejectedBaseSpaceToken(replaced, "proj", { status: 403, projectId: "P1" })).toBe(replaced);
  });
});
