import { describe, expect, it } from "vitest";
import { CredentialError } from "../src/lib/remote/fetchPlan";
import {
  GOOGLE_SESSION_KEY,
  IdentityGatewayError,
  createGoogleSession,
  type GoogleTokenResponse,
  type IdentityGateway,
  type TokenRequest,
} from "../src/lib/google/session";

const SCOPE = "openid email profile https://www.googleapis.com/auth/drive.file";

class MemoryStorage {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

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
    async revoke(token) {
      revoked.push(token);
    },
  };
  return { gateway, requests, revoked, prepared: () => prepared };
}

const token = (access_token: string, expires_in = 3599): GoogleTokenResponse => ({ access_token, expires_in, scope: SCOPE });

function userinfoFetch() {
  const calls: { url: string; auth: string | null }[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), auth: new Headers(init?.headers).get("Authorization") });
    return new Response(JSON.stringify({ sub: "42", name: "Ada Lovelace", email: "ada@example.org", picture: "https://lh3.googleusercontent.com/a/x" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

function setup(replies: Reply[], opts: { storage?: MemoryStorage; silentTimeoutMs?: number } = {}) {
  let now = 1_000_000;
  const storage = opts.storage ?? new MemoryStorage();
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
    const t = setup([token("tok-1")]);
    const profile = await t.session.connect();
    expect(profile).toEqual({ sub: "42", name: "Ada Lovelace", email: "ada@example.org", picture: "https://lh3.googleusercontent.com/a/x" });
    expect(t.requests[0]?.prompt).toBe("consent");
    expect(t.userinfo.calls).toEqual([{ url: "https://www.googleapis.com/oauth2/v3/userinfo", auth: "Bearer tok-1" }]);
    expect(t.session.profile()).toEqual(profile);
  });

  it("restores a connected session from sessionStorage after a reload", async () => {
    const first = setup([token("tok-1")]);
    await first.session.connect();
    const reloaded = setup([], { storage: first.storage });
    expect(reloaded.session.profile()?.email).toBe("ada@example.org");
    await expect(reloaded.session.getAccessToken({ minValiditySeconds: 60 })).resolves.toBe("tok-1");
  });

  it("skips the consent screen when reconnecting with a prior grant", async () => {
    const t = setup([token("tok-1", 10), token("tok-2")]);
    await t.session.connect();
    t.advance(60_000);
    await t.session.connect();
    expect(t.requests.map((r) => [r.prompt, r.interactive])).toEqual([["consent", true], ["", true]]);
  });

  it("rejects with a popup-blocked reason when the browser blocks the popup", async () => {
    const t = setup([new IdentityGatewayError("popup_failed_to_open", "Failed to open popup window")]);
    await expect(t.session.connect()).rejects.toMatchObject({
      name: "GoogleConnectError",
      reason: "popup-blocked",
      message: expect.stringMatching(/allow popups/i),
    });
    expect(t.session.profile()).toBeNull();
  });

  it("rejects with a cancelled reason when the user closes the popup", async () => {
    const t = setup([new IdentityGatewayError("popup_closed", "Popup window closed")]);
    await expect(t.session.connect()).rejects.toMatchObject({ reason: "cancelled", message: expect.stringMatching(/cancelled/i) });
  });

  it("rejects as denied when the user unticks Drive access on the consent screen", async () => {
    const t = setup([{ access_token: "tok-1", expires_in: 3599, scope: "openid email profile" }]);
    await expect(t.session.connect()).rejects.toMatchObject({ reason: "denied" });
    expect(t.storage.data.size).toBe(0);
  });
});

describe("Google session: getAccessToken", () => {
  it("never hands out a token Google refused: invalidating it forces a new one", async () => {
    const t = setup([token("tok-1", 3600), token("tok-2", 3600)]);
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
    const t = setup([token("tok-1", 3600)]);
    await t.session.connect();
    t.advance(2_000_000); // 1600 s left
    await expect(t.session.getAccessToken({ minValiditySeconds: 600 })).resolves.toBe("tok-1");
    expect(t.requests).toHaveLength(1);
  });

  it("silently re-requests a token without a consent prompt when the cached one is too close to expiry", async () => {
    const t = setup([token("tok-1", 3600), token("tok-2", 3600)]);
    await t.session.connect();
    t.advance(3_100_000); // 500 s left
    await expect(t.session.getAccessToken({ minValiditySeconds: 600 })).resolves.toBe("tok-2");
    expect(t.requests[1]).toEqual({ prompt: "", hint: "ada@example.org", interactive: false });
    // The refreshed token is cached and persisted.
    await expect(t.session.getAccessToken({ minValiditySeconds: 600 })).resolves.toBe("tok-2");
    expect(t.storage.getItem(GOOGLE_SESSION_KEY)).toContain("tok-2");
  });

  it("shares one silent request between concurrent callers", async () => {
    const t = setup([token("tok-1", 10), token("tok-2")]);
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
    const t = setup([token("tok-1", 10), new IdentityGatewayError(type, "nope")]);
    await t.session.connect();
    const err = await t.session.getAccessToken({ minValiditySeconds: 600 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CredentialError);
    expect(err).toMatchObject({ kind: "gdrive", reason: "needs-user-gesture" });
  });

  it("throws a needs-user-gesture CredentialError when the silent request times out", async () => {
    const t = setup([token("tok-1", 10), "hang"], { silentTimeoutMs: 5 });
    await t.session.connect();
    await expect(t.session.getAccessToken({ minValiditySeconds: 600 })).rejects.toMatchObject({
      name: "CredentialError",
      kind: "gdrive",
      reason: "needs-user-gesture",
    });
  });

  it("throws a needs-user-gesture CredentialError without touching Google when never connected", async () => {
    const t = setup([]);
    await expect(t.session.getAccessToken({ minValiditySeconds: 0 })).rejects.toMatchObject({ reason: "needs-user-gesture" });
    expect(t.requests).toHaveLength(0);
    expect(t.prepared()).toBe(0);
  });
});

describe("Google session: disconnect", () => {
  it("revokes the token, clears sessionStorage and notifies subscribers", async () => {
    const t = setup([token("tok-1"), token("tok-2")]);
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
    // A later connect asks for consent again.
    await t.session.connect();
    expect(t.requests.map((r) => r.prompt)).toEqual(["consent", "consent"]);
  });

  it("stores the session only under its own sessionStorage key", async () => {
    const t = setup([token("tok-1")]);
    await t.session.connect();
    expect([...t.storage.data.keys()]).toEqual([GOOGLE_SESSION_KEY]);
  });
});
