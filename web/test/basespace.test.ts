import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadBaseSpaceSession,
  removeBaseSpaceRunToken,
  resolveCustomBaseSpaceDomain,
  saveBaseSpaceSession,
  withoutRejectedBaseSpaceToken,
  type BaseSpaceSession,
} from "../src/lib/basespace";
import { matchRemoteFastqFiles } from "../src/lib/fastqMatch";
import { CredentialError } from "../src/lib/remote/fetchPlan";
import { RemoteFetchError } from "../src/lib/remote/fetchPipeline";
import { createBaseSpaceReconnect, createBaseSpaceResolver } from "../src/lib/remote/resolvers/basespace";
import { isRemoteFastq, type BaseSpaceRemoteFastq, type RemoteFastqFile } from "../src/types";

describe("BaseSpace domain resolution", () => {
  it("normalizes Enterprise and regional BaseSpace hostnames", () => {
    expect(resolveCustomBaseSpaceDomain("myorg.basespace.illumina.com")).toEqual({
      webBase: "https://myorg.basespace.illumina.com",
      apiBase: "https://api.myorg.basespace.illumina.com",
    });
    expect(resolveCustomBaseSpaceDomain("https://api.euc1.sh.basespace.illumina.com/")).toEqual({
      webBase: "https://euc1.sh.basespace.illumina.com",
      apiBase: "https://api.euc1.sh.basespace.illumina.com",
    });
  });

  it("rejects non-BaseSpace domains", () => {
    expect(resolveCustomBaseSpaceDomain("evil.example.com")).toBeNull();
    expect(resolveCustomBaseSpaceDomain("basespace.illumina.com.evil.com")).toBeNull();
    expect(resolveCustomBaseSpaceDomain("")).toBeNull();
  });
});

describe("Remote BaseSpace FASTQ pairing", () => {
  it("pairs remote R1/R2 files and detects controls", () => {
    const mk = (fileId: string, name: string, size: number): RemoteFastqFile => ({
      kind: "basespace",
      fileId,
      name,
      size,
      apiBase: "https://api.basespace.illumina.com",
      projectId: "p1",
    });

    const files = [
      mk("1", "SIMPLSEQ-10_S10_L001_R1_001.fastq.gz", 1000),
      mk("2", "SIMPLSEQ-10_S10_L001_R2_001.fastq.gz", 1100),
      mk("3", "SIMPLSEQ-NEG-CTRL_S4_L001_R1_001.fastq.gz", 500),
      mk("4", "SIMPLSEQ-NEG-CTRL_S4_L001_R2_001.fastq.gz", 500),
      mk("5", "Orphan_S9_L001_R1_001.fastq.gz", 200),
    ];

    const res = matchRemoteFastqFiles(files);
    expect(res.pairs).toHaveLength(2);
    expect(res.orphans).toEqual(["Orphan_S9_L001_R1_001.fastq.gz"]);
    expect(res.negCount).toBe(1);
    expect(res.totalBytes).toBe(3100);
    expect(isRemoteFastq(res.pairs[0]!.r1)).toBe(true);
    expect(isRemoteFastq(new File([], "x.fastq.gz"))).toBe(false);
  });
});

describe("BaseSpace session run tokens", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const signedIn: BaseSpaceSession = {
    regionId: "us",
    webBase: "https://basespace.illumina.com",
    apiBase: "https://api.basespace.illumina.com",
    browseToken: "browse-1",
    user: { id: "u1", name: "Analyst", email: "", isWorkgroup: false },
    projectTokens: {},
    runTokens: {},
  };

  it("keeps a run grant made elsewhere when a stale copy of the session is saved", () => {
    saveBaseSpaceSession(signedIn);
    const browserCopy = loadBaseSpaceSession()!;
    saveBaseSpaceSession({ ...loadBaseSpaceSession()!, runTokens: { "777": "tok-run" } });
    saveBaseSpaceSession({ ...browserCopy, projectTokens: { p1: "tok-p1" } });
    expect(loadBaseSpaceSession()).toMatchObject({ projectTokens: { p1: "tok-p1" }, runTokens: { "777": "tok-run" } });
  });

  it("drops a removed run token, even when a copy loaded before the removal is saved later", () => {
    saveBaseSpaceSession({ ...signedIn, runTokens: { "777": "tok-run", "888": "tok-other" } });
    const browserCopy = loadBaseSpaceSession()!;
    removeBaseSpaceRunToken("777");
    expect(loadBaseSpaceSession()!.runTokens).toEqual({ "888": "tok-other" });
    saveBaseSpaceSession({ ...browserCopy, projectTokens: { p1: "tok-p1" } });
    expect(loadBaseSpaceSession()!.runTokens).toEqual({ "888": "tok-other" });
  });

  it("stores a fresh grant for a run whose earlier token was removed", () => {
    saveBaseSpaceSession({ ...signedIn, runTokens: { "777": "tok-old" } });
    removeBaseSpaceRunToken("777");
    saveBaseSpaceSession({ ...loadBaseSpaceSession()!, runTokens: { "777": "tok-new" } });
    expect(loadBaseSpaceSession()!.runTokens).toEqual({ "777": "tok-new" });
  });
});

const desc: BaseSpaceRemoteFastq = {
  kind: "basespace",
  fileId: "F1",
  name: "S1_L001_R1_001.fastq.gz",
  size: 1234,
  apiBase: "https://api.basespace.illumina.com",
  projectId: "P1",
};

function resolverSession(tokens: Record<string, string>): BaseSpaceSession {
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

describe("BaseSpace resolver", () => {
  it("resolves a presigned plan with the session's per-project token", async () => {
    const f = metaFetch();
    const r = createBaseSpaceResolver({ getSession: () => resolverSession({ P1: "proj-tok" }), fetch: f.fn });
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
    const noTok = createBaseSpaceResolver({ getSession: () => resolverSession({}), fetch: metaFetch().fn });
    await expect(noTok.refreshBeforeDispatch!([desc], {})).rejects.toMatchObject({ reason: "needs-user-gesture" });
    const ok = createBaseSpaceResolver({ getSession: () => resolverSession({ P1: "t" }), fetch: metaFetch().fn });
    await expect(ok.refreshBeforeDispatch!([desc], {})).resolves.toBeUndefined();
  });

  it("pauses on a refused token (401, or 403 on a project grant) after forgetting it", async () => {
    for (const status of [401, 403] as const) {
      const forgotten: unknown[] = [];
      const r = createBaseSpaceResolver({
        getSession: () => resolverSession({ P1: "t" }),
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
      getSession: () => resolverSession({}),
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
    const r = createBaseSpaceResolver({ getSession: () => resolverSession({ P1: "t" }), fetch: f.fn });
    await expect(r.resolve({ ...desc, apiBase: "https://evil.example.com" }, { purpose: "download" })).rejects.toThrow(
      /BaseSpace/
    );
    expect(f.calls).toHaveLength(0);
  });

  it("reports 429, 5xx and network failures as retryable, sanitised fetch errors", async () => {
    for (const status of [429, 500, 503]) {
      const r = createBaseSpaceResolver({ getSession: () => resolverSession({ P1: "secret-tok" }), fetch: metaFetch(status).fn });
      const err = await r.resolve(desc, { purpose: "download" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RemoteFetchError);
      expect(err).toMatchObject({ retryable: true, status });
      expect((err as Error).message).toContain(desc.name);
      expect((err as Error).message).not.toContain("secret-tok");
    }
    const offline = (async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;
    const r = createBaseSpaceResolver({ getSession: () => resolverSession({ P1: "t" }), fetch: offline });
    await expect(r.resolve(desc, { purpose: "download" })).rejects.toMatchObject({
      name: "RemoteFetchError",
      failure: "network",
      retryable: true,
    });
  });

  it("reports 404 and a missing download URL as non-retryable fetch errors", async () => {
    const notFound = createBaseSpaceResolver({ getSession: () => resolverSession({ P1: "t" }), fetch: metaFetch(404).fn });
    await expect(notFound.resolve(desc, { purpose: "download" })).rejects.toMatchObject({
      name: "RemoteFetchError",
      status: 404,
      retryable: false,
    });
    const noHref = (async () => new Response("{}", { status: 200 })) as typeof fetch;
    const r = createBaseSpaceResolver({ getSession: () => resolverSession({ P1: "t" }), fetch: noHref });
    const err = await r.resolve(desc, { purpose: "download" }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "RemoteFetchError", retryable: false });
    expect((err as Error).message).toMatch(/download URL/);
  });
});

describe("withoutRejectedBaseSpaceToken", () => {
  const base = { ...resolverSession({ P1: "proj", P2: "proj", P3: "other" }), runTokens: { R1: "proj", R2: "browse" } };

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

const US_API = "https://api.basespace.illumina.com";
const bsFile = (fileId: string, projectId?: string): BaseSpaceRemoteFastq => ({
  kind: "basespace",
  name: `${fileId}.fastq.gz`,
  size: 10,
  fileId,
  apiBase: US_API,
  ...(projectId ? { projectId } : {}),
});

function bsSession(projectTokens: Record<string, string> = {}): BaseSpaceSession {
  return {
    regionId: "us",
    webBase: "https://basespace.illumina.com",
    apiBase: US_API,
    browseToken: "browse-tok",
    user: { id: "u1", name: "U", email: "u@example.org", isWorkgroup: false },
    projectTokens,
    runTokens: {},
  };
}

function fakeBaseSpace(initial: BaseSpaceSession | null) {
  let session = initial;
  const popups: Array<{ scope: string; webBase: string; apiBase: string }> = [];
  let decline = false;
  const provider = createBaseSpaceReconnect({
    loadSession: () => session,
    saveSession: (s) => (session = s),
    authorize: async (p) => {
      popups.push(p);
      if (decline) throw new Error("BaseSpace sign-in window was closed before authorization completed.");
      return { accessToken: `tok:${p.scope}`, expiresIn: null, scope: p.scope, apiBase: p.apiBase };
    },
    fetchUser: async () => ({ id: "u1", name: "U", email: "u@example.org", isWorkgroup: false }),
  });
  return {
    provider,
    popups,
    session: () => session,
    declineNext: () => (decline = true),
  };
}

describe("BaseSpace reconnect", () => {
  it("re-authorises the project the descriptors need and stores its token", async () => {
    const bs = fakeBaseSpace(bsSession());
    await bs.provider.reconnect({ descriptors: [bsFile("f1", "7"), bsFile("f2", "7")] });
    expect(bs.popups.map((p) => p.scope)).toEqual(["read project 7"]);
    expect(bs.session()!.projectTokens["7"]).toBe("tok:read project 7");
  });

  it("does nothing when the session still holds every project token", async () => {
    const bs = fakeBaseSpace(bsSession({ "7": "t7" }));
    await bs.provider.reconnect({ descriptors: [bsFile("f1", "7")] });
    expect(bs.popups).toEqual([]);
  });

  it("signs in to the descriptors' region and approves their projects in one popup when the tab has no session", async () => {
    const bs = fakeBaseSpace(null);
    await bs.provider.reconnect({ descriptors: [bsFile("f1", "7"), bsFile("f2", "8"), bsFile("f3", "7")] });
    const scope = "browse global,read project 7,read project 8";
    expect(bs.popups).toEqual([{ scope, webBase: "https://basespace.illumina.com", apiBase: US_API }]);
    expect(bs.session()).toMatchObject({ browseToken: `tok:${scope}`, projectTokens: { "7": `tok:${scope}`, "8": `tok:${scope}` } });
    // Nothing left to approve: the next click opens no popup.
    await bs.provider.reconnect({ descriptors: [bsFile("f1", "7"), bsFile("f2", "8")] });
    expect(bs.popups).toHaveLength(1);
  });

  it("approves every project still missing a token in one popup", async () => {
    const bs = fakeBaseSpace(bsSession({ "7": "t7" }));
    await bs.provider.reconnect({ descriptors: [bsFile("f1", "7"), bsFile("f2", "8"), bsFile("f3", "9")] });
    expect(bs.popups.map((p) => p.scope)).toEqual(["read project 8,read project 9"]);
    expect(bs.session()!.projectTokens).toEqual({ "7": "t7", "8": "tok:read project 8,read project 9", "9": "tok:read project 8,read project 9" });
  });

  it("splits 30 projects into consents of at most 25 scopes: each click approves the next batch", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => String(100 + i));
    const descriptors = ids.map((id) => bsFile(`f${id}`, id));
    const bs = fakeBaseSpace(null);
    // Not signed in: browse global + 24 projects, then a clear "click again" error.
    await expect(bs.provider.reconnect({ descriptors })).rejects.toMatchObject({
      name: "BaseSpaceMoreProjectsError",
      remaining: 6,
      message: expect.stringMatching(/approved 24 projects; 6 more need approval.*again/),
    });
    expect(bs.popups).toHaveLength(1);
    expect(bs.popups[0]!.scope.split(",")).toHaveLength(25);
    expect(bs.popups[0]!.scope.startsWith("browse global,")).toBe(true);
    expect(Object.keys(bs.session()!.projectTokens)).toHaveLength(24);

    // The next click (now signed in) asks only for the 6 left, and finishes.
    await bs.provider.reconnect({ descriptors });
    expect(bs.popups).toHaveLength(2);
    expect(bs.popups[1]!.scope.split(",")).toEqual(ids.slice(24).map((id) => `read project ${id}`));
    expect(Object.keys(bs.session()!.projectTokens).sort()).toEqual(ids);
    for (const p of bs.popups) expect(p.scope.split(",").length).toBeLessThanOrEqual(25);
  });

  it("when signed in, asks for at most 25 projects per popup", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => String(200 + i));
    const bs = fakeBaseSpace(bsSession());
    await expect(bs.provider.reconnect({ descriptors: ids.map((id) => bsFile(`f${id}`, id)) })).rejects.toMatchObject({ remaining: 5 });
    expect(bs.popups[0]!.scope.split(",")).toHaveLength(25);
    await bs.provider.reconnect({ descriptors: ids.map((id) => bsFile(`f${id}`, id)) });
    expect(bs.popups[1]!.scope.split(",")).toHaveLength(5);
  });

  it("leaves the session alone when the user closes the consent popup", async () => {
    const bs = fakeBaseSpace(bsSession());
    bs.declineNext();
    await expect(bs.provider.reconnect({ descriptors: [bsFile("f1", "7")] })).rejects.toThrow(/closed/);
    expect(bs.session()!.projectTokens).toEqual({});
  });
});
