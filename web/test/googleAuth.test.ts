import { afterEach, describe, expect, it, vi } from "vitest";
import { getGoogleConfig } from "../src/lib/google/config";
import { IdentityGatewayError } from "../src/lib/google/errors";
import { pickerSpec, toPickedItems } from "../src/lib/google/picker";
import {
  GOOGLE_SESSION_KEY,
  createGoogleSession,
  type GoogleTokenResponse,
  type IdentityGateway,
  type TokenRequest,
} from "../src/lib/google/session";
import { createTokenRequestCoordinator, type TokenAttempt } from "../src/lib/google/tokenRequests";
import { CredentialError } from "../src/lib/remote/fetchPlan";
import { memoryStorage } from "./fixtures/memoryStorage";

const SCOPE = "openid email profile https://www.googleapis.com/auth/drive.file";
const token = (access_token: string, expires_in = 3599, scope = SCOPE): GoogleTokenResponse => ({
  access_token,
  expires_in,
  scope,
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Build-time config
// ---------------------------------------------------------------------------

describe("Google build-time config", () => {
  const full = {
    VITE_GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com",
    VITE_GOOGLE_API_KEY: "AIzaKey",
    VITE_GOOGLE_PROJECT_NUMBER: "123456789",
  };

  it("returns the client id, API key and Picker app id when all three are set", () => {
    expect(getGoogleConfig(full)).toEqual({
      clientId: "123-abc.apps.googleusercontent.com",
      apiKey: "AIzaKey",
      appId: "123456789",
    });
  });

  it("is unconfigured when any value is missing or blank", () => {
    expect(getGoogleConfig({})).toBeNull();
    expect(getGoogleConfig({ ...full, VITE_GOOGLE_API_KEY: undefined })).toBeNull();
    expect(getGoogleConfig({ ...full, VITE_GOOGLE_PROJECT_NUMBER: "  " })).toBeNull();
    expect(getGoogleConfig({ ...full, VITE_GOOGLE_CLIENT_ID: "" })).toBeNull();
  });

  it("trims surrounding whitespace", () => {
    expect(getGoogleConfig({ ...full, VITE_GOOGLE_CLIENT_ID: " id \n" })?.clientId).toBe("id");
  });
});

// ---------------------------------------------------------------------------
// Token request coordination
// ---------------------------------------------------------------------------

function coordinatorHarness() {
  const coordinator = createTokenRequestCoordinator();
  const issued: { prompt: string; attempt: TokenAttempt }[] = [];
  const request = (kind: "consent" | "reconnect" | "silent") => {
    const prompt = kind === "consent" ? "consent" : "";
    const p = coordinator.request({ prompt, interactive: kind !== "silent" }, (attempt) => issued.push({ prompt, attempt }));
    return p.then(
      (t) => t.access_token,
      (e: unknown) => e
    );
  };
  return { request, issued };
}

describe("token request coordination", () => {
  it("issues one GIS request and resolves it with its own callback", async () => {
    const h = coordinatorHarness();
    const res = h.request("consent");
    expect(h.issued).toHaveLength(1);
    h.issued[0]!.attempt.resolve(token("t1"));
    expect(await res).toBe("t1");
  });

  it("never lets a silent request cancel an interactive one; the silent caller shares its result", async () => {
    const h = coordinatorHarness();
    const interactive = h.request("consent");
    const silent = h.request("silent");
    expect(h.issued.map((i) => i.prompt)).toEqual(["consent"]);
    h.issued[0]!.attempt.resolve(token("t1"));
    expect(await interactive).toBe("t1");
    expect(await silent).toBe("t1");
  });

  it("treats a reconnect click without a consent prompt as interactive", async () => {
    const h = coordinatorHarness();
    const reconnect = h.request("reconnect");
    const silent = h.request("silent");
    expect(h.issued).toHaveLength(1);
    h.issued[0]!.attempt.resolve(token("t1"));
    expect(await reconnect).toBe("t1");
    expect(await silent).toBe("t1");
  });

  it("fails a silent request waiting on an interactive one when the user closes the popup", async () => {
    const h = coordinatorHarness();
    const interactive = h.request("consent");
    const silent = h.request("silent");
    h.issued[0]!.attempt.reject(new IdentityGatewayError("popup_closed", "closed"));
    expect(await interactive).toMatchObject({ type: "popup_closed" });
    expect(await silent).toMatchObject({ type: "popup_closed" });
  });

  it("lets an interactive request supersede an unanswered silent one", async () => {
    const h = coordinatorHarness();
    const silent = h.request("silent");
    const interactive = h.request("consent");
    expect(h.issued.map((i) => i.prompt)).toEqual(["", "consent"]);
    expect(await silent).toMatchObject({ type: "popup_closed" });
    h.issued[1]!.attempt.resolve(token("t2"));
    expect(await interactive).toBe("t2");
  });

  it("ignores a late callback from an abandoned request", async () => {
    const h = coordinatorHarness();
    void h.request("silent");
    const next = h.request("silent");
    const [stale, current] = h.issued;
    stale!.attempt.reject(new IdentityGatewayError("interaction_required", "late"));
    stale!.attempt.resolve(token("stale"));
    current!.attempt.resolve(token("fresh"));
    expect(await next).toBe("fresh");
  });

  it("issues a fresh request once the previous one has settled", async () => {
    const h = coordinatorHarness();
    const first = h.request("consent");
    h.issued[0]!.attempt.resolve(token("t1"));
    await first;
    const second = h.request("silent");
    expect(h.issued).toHaveLength(2);
    h.issued[1]!.attempt.resolve(token("t2"));
    expect(await second).toBe("t2");
  });
});

// ---------------------------------------------------------------------------
// Google session
// ---------------------------------------------------------------------------

type Reply = GoogleTokenResponse | IdentityGatewayError | "hang";

function fakeGateway(replies: Reply[]) {
  const requests: TokenRequest[] = [];
  const revoked: string[] = [];
  let prepared = 0;
  const gateway: IdentityGateway = {
    async prepare() {
      prepared++;
    },
    requestToken(req) {
      requests.push(req);
      const reply = replies.shift();
      if (reply === undefined) return Promise.reject(new Error("unexpected token request"));
      if (reply === "hang") return new Promise(() => {});
      if (reply instanceof IdentityGatewayError) return Promise.reject(reply);
      return Promise.resolve(reply);
    },
    async revoke(tok) {
      revoked.push(tok);
    },
  };
  return { gateway, requests, revoked, prepared: () => prepared };
}

function userinfoFetch() {
  const calls: { url: string; auth: string | null }[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), auth: new Headers(init?.headers).get("Authorization") });
    return new Response(
      JSON.stringify({ sub: "42", name: "Ada Lovelace", email: "ada@example.org", picture: "https://lh3.googleusercontent.com/a/x" }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

function setupSession(replies: Reply[], opts: { storage?: ReturnType<typeof memoryStorage>; silentTimeoutMs?: number } = {}) {
  let now = 1_000_000;
  const storage = opts.storage ?? memoryStorage();
  const gw = fakeGateway(replies);
  const uf = userinfoFetch();
  const session = createGoogleSession({
    gateway: gw.gateway,
    storage: () => storage,
    now: () => now,
    fetch: uf.fetch,
    silentTimeoutMs: opts.silentTimeoutMs ?? 50,
  });
  return { session, storage, ...gw, userinfo: uf, advance: (ms: number) => (now += ms) };
}

describe("Google session: connect", () => {
  it("asks for consent on first connect and loads the userinfo profile", async () => {
    const t = setupSession([token("tok-1")]);
    const profile = await t.session.connect();
    expect(profile).toEqual({
      sub: "42",
      name: "Ada Lovelace",
      email: "ada@example.org",
      picture: "https://lh3.googleusercontent.com/a/x",
    });
    expect(t.requests[0]?.prompt).toBe("consent");
    expect(t.userinfo.calls).toEqual([{ url: "https://www.googleapis.com/oauth2/v3/userinfo", auth: "Bearer tok-1" }]);
    expect(t.session.profile()).toEqual(profile);
  });

  it("restores a connected session from sessionStorage after a reload", async () => {
    const first = setupSession([token("tok-1")]);
    await first.session.connect();
    const reloaded = setupSession([], { storage: first.storage });
    expect(reloaded.session.profile()?.email).toBe("ada@example.org");
    await expect(reloaded.session.getAccessToken({ minValiditySeconds: 60 })).resolves.toBe("tok-1");
  });

  it("skips the consent screen when reconnecting with a prior grant", async () => {
    const t = setupSession([token("tok-1", 10), token("tok-2")]);
    await t.session.connect();
    t.advance(60_000);
    await t.session.connect();
    expect(t.requests.map((r) => [r.prompt, r.interactive])).toEqual([
      ["consent", true],
      ["", true],
    ]);
  });

  it("rejects with a popup-blocked reason when the browser blocks the popup", async () => {
    const t = setupSession([new IdentityGatewayError("popup_failed_to_open", "Failed to open popup window")]);
    await expect(t.session.connect()).rejects.toMatchObject({
      name: "GoogleConnectError",
      reason: "popup-blocked",
      message: expect.stringMatching(/allow popups/i),
    });
    expect(t.session.profile()).toBeNull();
  });

  it("rejects with a cancelled reason when the user closes the popup", async () => {
    const t = setupSession([new IdentityGatewayError("popup_closed", "Popup window closed")]);
    await expect(t.session.connect()).rejects.toMatchObject({ reason: "cancelled", message: expect.stringMatching(/cancelled/i) });
  });

  it("rejects as denied when the user unticks Drive access on the consent screen", async () => {
    const t = setupSession([token("tok-1", 3599, "openid email profile")]);
    await expect(t.session.connect()).rejects.toMatchObject({ reason: "denied" });
    expect(t.storage.length).toBe(0);
  });
});

describe("Google session: getAccessToken", () => {
  it("never hands out a token Google refused: invalidating it forces a new one", async () => {
    const t = setupSession([token("tok-1", 3600), token("tok-2", 3600)]);
    await t.session.connect();
    t.session.invalidateAccessToken("tok-1");
    await expect(t.session.getAccessToken({ minValiditySeconds: 600 })).resolves.toBe("tok-2");
    expect(t.requests[1]).toMatchObject({ interactive: false });
    // A stale invalidation (the token was already replaced) leaves the new one alone.
    t.session.invalidateAccessToken("tok-1");
    await expect(t.session.getAccessToken({ minValiditySeconds: 600 })).resolves.toBe("tok-2");
    expect(t.requests).toHaveLength(2);
  });

  it("returns the cached token while it is valid for at least minValiditySeconds", async () => {
    const t = setupSession([token("tok-1", 3600)]);
    await t.session.connect();
    t.advance(2_000_000); // 1600 s left
    await expect(t.session.getAccessToken({ minValiditySeconds: 600 })).resolves.toBe("tok-1");
    expect(t.requests).toHaveLength(1);
  });

  it("silently re-requests a token without a consent prompt when the cached one is too close to expiry", async () => {
    const t = setupSession([token("tok-1", 3600), token("tok-2", 3600)]);
    await t.session.connect();
    t.advance(3_100_000); // 500 s left
    await expect(t.session.getAccessToken({ minValiditySeconds: 600 })).resolves.toBe("tok-2");
    expect(t.requests[1]).toEqual({ prompt: "", hint: "ada@example.org", interactive: false });
    await expect(t.session.getAccessToken({ minValiditySeconds: 600 })).resolves.toBe("tok-2");
    expect(t.storage.getItem(GOOGLE_SESSION_KEY)).toContain("tok-2");
  });

  it("shares one silent request between concurrent callers", async () => {
    const t = setupSession([token("tok-1", 10), token("tok-2")]);
    await t.session.connect();
    const [a, b] = await Promise.all([
      t.session.getAccessToken({ minValiditySeconds: 600 }),
      t.session.getAccessToken({ minValiditySeconds: 600 }),
    ]);
    expect([a, b]).toEqual(["tok-2", "tok-2"]);
    expect(t.requests).toHaveLength(2);
  });

  it.each([
    ["popup_failed_to_open"],
    ["popup_closed"],
    ["interaction_required"],
  ] as const)("throws a needs-user-gesture CredentialError when the silent request fails with %s", async (type) => {
    const t = setupSession([token("tok-1", 10), new IdentityGatewayError(type, "nope")]);
    await t.session.connect();
    const err = await t.session.getAccessToken({ minValiditySeconds: 600 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CredentialError);
    expect(err).toMatchObject({ kind: "gdrive", reason: "needs-user-gesture" });
  });

  it("throws a needs-user-gesture CredentialError when the silent request times out", async () => {
    vi.useFakeTimers();
    const t = setupSession([token("tok-1", 10), "hang"], { silentTimeoutMs: 50 });
    await t.session.connect();
    const pending = t.session.getAccessToken({ minValiditySeconds: 600 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(50);
    expect(await pending).toMatchObject({
      name: "CredentialError",
      kind: "gdrive",
      reason: "needs-user-gesture",
    });
  });

  it("throws a needs-user-gesture CredentialError without touching Google when never connected", async () => {
    const t = setupSession([]);
    await expect(t.session.getAccessToken({ minValiditySeconds: 0 })).rejects.toMatchObject({ reason: "needs-user-gesture" });
    expect(t.requests).toHaveLength(0);
    expect(t.prepared()).toBe(0);
  });
});

describe("Google session: disconnect", () => {
  it("revokes the token, clears sessionStorage and notifies subscribers", async () => {
    const t = setupSession([token("tok-1"), token("tok-2")]);
    await t.session.connect();
    const seen: (string | null)[] = [];
    const unsubscribe = t.session.subscribe(() => seen.push(t.session.profile()?.email ?? null));
    await t.session.disconnect();
    unsubscribe();
    expect(t.revoked).toEqual(["tok-1"]);
    expect(t.storage.getItem(GOOGLE_SESSION_KEY)).toBeNull();
    expect(t.session.profile()).toBeNull();
    expect(seen).toEqual([null]);
    await expect(t.session.getAccessToken({ minValiditySeconds: 0 })).rejects.toMatchObject({ reason: "needs-user-gesture" });
    await t.session.connect();
    expect(t.requests.map((r) => r.prompt)).toEqual(["consent", "consent"]);
  });

  it("stores the session only under its own sessionStorage key", async () => {
    const t = setupSession([token("tok-1")]);
    await t.session.connect();
    expect(Object.keys(t.storage.dump())).toEqual([GOOGLE_SESSION_KEY]);
  });
});

// ---------------------------------------------------------------------------
// Google Picker
// ---------------------------------------------------------------------------

describe("Google Picker modes", () => {
  it("FASTQ mode multi-selects files across folders and shared drives", () => {
    const spec = pickerSpec("fastq");
    expect(spec).toMatchObject({ viewId: "DOCS", includeFolders: true, selectFolders: false, multiselect: true, sharedDrives: true });
    expect(spec.mimeTypes).toEqual(expect.arrayContaining(["application/gzip", "application/x-gzip", "application/octet-stream"]));
  });

  it("spreadsheet mode picks a single Google Sheet", () => {
    expect(pickerSpec("spreadsheet")).toMatchObject({
      viewId: "SPREADSHEETS",
      mimeTypes: ["application/vnd.google-apps.spreadsheet"],
      multiselect: false,
    });
  });

  it("folder modes pick a single folder", () => {
    for (const mode of ["folder", "exportFolder"] as const) {
      expect(pickerSpec(mode)).toMatchObject({
        viewId: "FOLDERS",
        mimeTypes: ["application/vnd.google-apps.folder"],
        includeFolders: true,
        selectFolders: true,
        multiselect: false,
        sharedDrives: true,
      });
    }
  });

  it("export-files mode multi-selects files and the evidence folder inside a shared export", () => {
    expect(pickerSpec("exportFiles")).toMatchObject({
      viewId: "DOCS",
      includeFolders: true,
      selectFolders: true,
      multiselect: true,
      sharedDrives: true,
    });
    expect(pickerSpec("exportFiles").mimeTypes).toBeUndefined();
  });

  it("maps picked documents to plain descriptors", () => {
    expect(
      toPickedItems([
        {
          id: "f1",
          name: "S1_R1.fastq.gz",
          mimeType: "application/gzip",
          sizeBytes: "1048576",
          resourceKey: "rk",
          parentId: "folder-1",
          url: "https://drive.google.com/file/d/f1/view?usp=drive_web",
        },
        { id: "f2", name: "Plate map", mimeType: "application/vnd.google-apps.spreadsheet", sizeBytes: 0 },
        { name: "no id" },
      ])
    ).toEqual([
      { id: "f1", name: "S1_R1.fastq.gz", mimeType: "application/gzip", sizeBytes: 1048576, resourceKey: "rk", parentId: "folder-1" },
      { id: "f2", name: "Plate map", mimeType: "application/vnd.google-apps.spreadsheet" },
    ]);
  });
});
