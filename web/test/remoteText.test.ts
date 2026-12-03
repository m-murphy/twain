import { describe, expect, it } from "vitest";
import { fetchRemoteText } from "../src/lib/cloud/remoteText";

const NOW = Date.UTC(2026, 11, 3, 10, 30, 0);
const signed = (path: string, expires = 3600) =>
  `https://b.s3.amazonaws.com/${path}?X-Amz-Date=20261203T100000Z&X-Amz-Expires=${expires}&X-Amz-Signature=sekrit`;

function fakeFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; mode?: RequestMode }> = [];
  const fn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), mode: init.mode });
    return handler(String(input), init);
  }) as typeof fetch;
  return { fn, calls };
}

const deps = (fetch: typeof globalThis.fetch, extra = {}) => ({ fetch, isAllowed: () => true, now: () => NOW, ...extra });
const target = { url: signed("sheet.tsv"), name: "sheet.tsv" };

describe("fetchRemoteText", () => {
  it("returns the body of a readable link", async () => {
    const f = fakeFetch(() => new Response("sample\twell\nS1\tA1\n"));
    const r = await fetchRemoteText(target, deps(f.fn));
    expect(r).toEqual({ ok: true, text: "sample\twell\nS1\tA1\n" });
    expect(f.calls).toEqual([{ url: target.url, mode: "cors" }]);
  });

  it("diagnoses a CSP-blocked host without sending a request", async () => {
    const f = fakeFetch(() => new Response("x"));
    const r = await fetchRemoteText(target, deps(f.fn, { isAllowed: () => false }));
    expect(f.calls).toEqual([]);
    expect(r).toMatchObject({ ok: false, diagnosis: { code: "csp-blocked" } });
  });

  it("diagnoses an expired link without sending a request", async () => {
    const f = fakeFetch(() => new Response("x"));
    const r = await fetchRemoteText({ ...target, url: signed("sheet.tsv", 60) }, deps(f.fn));
    expect(f.calls).toEqual([]);
    expect(r).toMatchObject({ ok: false, diagnosis: { code: "expired" } });
  });

  it("diagnoses an HTTP error from its body", async () => {
    const f = fakeFetch(() => new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 }));
    const r = await fetchRemoteText(target, deps(f.fn));
    expect(r).toMatchObject({ ok: false, diagnosis: { code: "not-found", status: 404 } });
  });

  it("tells CORS from network failure with a no-cors follow-up", async () => {
    const f = fakeFetch((_url, init) => {
      if (init.mode === "cors") throw new TypeError("Failed to fetch");
      return new Response(null, { status: 200 });
    });
    const r = await fetchRemoteText(target, deps(f.fn));
    expect(f.calls.map((c) => c.mode)).toEqual(["cors", "no-cors"]);
    expect(r).toMatchObject({ ok: false, diagnosis: { code: "cors-blocked" } });
    if (!r.ok) expect(JSON.stringify(r.diagnosis)).not.toContain("sekrit");
  });

  it("refuses a body larger than the limit", async () => {
    const f = fakeFetch(() => new Response("x".repeat(100)));
    const r = await fetchRemoteText(target, deps(f.fn, { maxBytes: 10 }));
    expect(r).toMatchObject({ ok: false, tooLarge: true });
  });
});
