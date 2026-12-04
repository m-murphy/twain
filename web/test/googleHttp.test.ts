import { describe, expect, it } from "vitest";
import { GoogleApiError } from "../src/lib/google/errors";
import { createGoogleFetch } from "../src/lib/google/rest/http";

function scripted(steps: (number | "network")[]) {
  const calls: { url: string; auth: string | null; method: string }[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), auth: new Headers(init?.headers).get("Authorization"), method: init?.method ?? "GET" });
    const step = steps.shift();
    if (step === undefined || step === "network") throw new TypeError("Failed to fetch");
    return new Response(step === 200 ? '{"ok":true}' : "{}", { status: step });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

const noSleep = { sleep: async () => {}, random: () => 0 };

describe("googleFetch", () => {
  it("sends the session token as a bearer header and returns the response", async () => {
    const f = scripted([200]);
    const googleFetch = createGoogleFetch({ fetch: f.fetch, getToken: async () => "tok-1", retry: noSleep });
    const res = await googleFetch("https://www.googleapis.com/drive/v3/files/abc", { what: "read the file" });
    await expect(res.json()).resolves.toEqual({ ok: true });
    expect(f.calls).toEqual([{ url: "https://www.googleapis.com/drive/v3/files/abc", auth: "Bearer tok-1", method: "GET" }]);
  });

  it("retries 429 and 5xx, then succeeds", async () => {
    const f = scripted([429, 503, 200]);
    const googleFetch = createGoogleFetch({ fetch: f.fetch, getToken: async () => "tok", retry: noSleep });
    const res = await googleFetch("https://sheets.googleapis.com/v4/spreadsheets/s", { what: "read the spreadsheet" });
    expect(res.status).toBe(200);
    expect(f.calls).toHaveLength(3);
  });

  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "not_found"],
  ] as const)("maps HTTP %i to a %s GoogleApiError without retrying", async (status, kind) => {
    const f = scripted([status]);
    const googleFetch = createGoogleFetch({ fetch: f.fetch, getToken: async () => "tok", retry: noSleep });
    const err = await googleFetch("https://www.googleapis.com/drive/v3/files/abc?key=secret", { what: "read the file" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).toMatchObject({ kind, status });
    expect(String((err as Error).message)).toMatch(/^Couldn't read the file \(HTTP \d+\)/);
    expect(f.calls).toHaveLength(1);
  });

  it("retries a 403 whose body says userRateLimitExceeded or rateLimitExceeded, as a rate limit", async () => {
    for (const reason of ["userRateLimitExceeded", "rateLimitExceeded"]) {
      const body = JSON.stringify({ error: { code: 403, errors: [{ domain: "usageLimits", reason }] } });
      let n = 0;
      const fetch = (async () => (++n < 3 ? new Response(body, { status: 403 }) : new Response('{"ok":true}', { status: 200 }))) as typeof globalThis.fetch;
      const googleFetch = createGoogleFetch({ fetch, getToken: async () => "tok", retry: noSleep });
      const res = await googleFetch("https://www.googleapis.com/drive/v3/files/abc", { what: "read the file" });
      expect(res.status).toBe(200);
      expect(n).toBe(3);
    }
    // Still rate-limited after the retries: rate_limited, not forbidden (so it's never a credential failure).
    const limited = JSON.stringify({ error: { errors: [{ reason: "userRateLimitExceeded" }] } });
    const always = (async () => new Response(limited, { status: 403 })) as typeof globalThis.fetch;
    const googleFetch = createGoogleFetch({ fetch: always, getToken: async () => "tok", retry: noSleep });
    await expect(googleFetch("https://www.googleapis.com/x", { what: "list files" })).rejects.toMatchObject({ kind: "rate_limited", status: 403 });
  });

  it("keeps a 403 without a rate-limit reason as forbidden, without retrying", async () => {
    let n = 0;
    const body = JSON.stringify({ error: { errors: [{ reason: "insufficientFilePermissions" }] } });
    const fetch = (async () => (n++, new Response(body, { status: 403 }))) as typeof globalThis.fetch;
    const googleFetch = createGoogleFetch({ fetch, getToken: async () => "tok", retry: noSleep });
    await expect(googleFetch("https://www.googleapis.com/x", { what: "list files" })).rejects.toMatchObject({ kind: "forbidden" });
    expect(n).toBe(1);
  });

  it("gives up on persistent rate limiting with a rate_limited error", async () => {
    const f = scripted([429, 429, 429]);
    const googleFetch = createGoogleFetch({ fetch: f.fetch, getToken: async () => "tok", retry: noSleep });
    await expect(googleFetch("https://www.googleapis.com/x", { what: "list files" })).rejects.toMatchObject({ kind: "rate_limited", status: 429 });
    expect(f.calls).toHaveLength(3);
  });

  it("maps a persistent network failure to a network GoogleApiError", async () => {
    const f = scripted(["network", "network", "network"]);
    const googleFetch = createGoogleFetch({ fetch: f.fetch, getToken: async () => "tok", retry: noSleep });
    await expect(googleFetch("https://www.googleapis.com/x", { what: "list files" })).rejects.toMatchObject({ kind: "network", status: null });
  });

  it("propagates the session's error when no token is available", async () => {
    const f = scripted([200]);
    const boom = new Error("needs gesture");
    const googleFetch = createGoogleFetch({ fetch: f.fetch, getToken: async () => Promise.reject(boom), retry: noSleep });
    await expect(googleFetch("https://www.googleapis.com/x", { what: "list files" })).rejects.toBe(boom);
    expect(f.calls).toHaveLength(0);
  });
});
