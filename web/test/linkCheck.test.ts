import { describe, expect, it } from "vitest";
import { checkLink, checkLinks, parseContentRangeTotal } from "../src/lib/cloud/linkCheck";

const NOW = Date.UTC(2026, 11, 3, 10, 30, 0);
const signed = (path: string, expires = 3600) =>
  `https://b.s3.amazonaws.com/${path}?X-Amz-Date=20261203T100000Z&X-Amz-Expires=${expires}&X-Amz-Signature=sekrit`;

interface Call {
  url: string;
  mode?: RequestMode;
  headers: Record<string, string>;
}

type Handler = (call: Call) => Response | Promise<Response>;

function fakeFetch(handler: Handler) {
  const calls: Call[] = [];
  const fn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call: Call = { url: String(input), mode: init.mode, headers: { ...(init.headers as Record<string, string>) } };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fn, calls };
}

const deps = (fetch: typeof globalThis.fetch, extra = {}) => ({ fetch, isAllowed: () => true, now: () => NOW, ...extra });

describe("parseContentRangeTotal", () => {
  it.each([
    ["bytes 0-0/12345", 12345],
    ["bytes */0", 0],
    ["bytes 0-0/*", null],
    [null, null],
    ["garbage", null],
  ])("%s → %s", (header, total) => {
    expect(parseContentRangeTotal(header)).toBe(total);
  });
});

describe("checkLink", () => {
  it("sends a one-byte ranged CORS GET and reads the size from Content-Range", async () => {
    const f = fakeFetch(() => new Response("x", { status: 206, headers: { "Content-Range": "bytes 0-0/9876543" } }));
    const r = await checkLink({ id: "a", url: signed("S1_R1.fq.gz"), name: "S1_R1.fq.gz" }, deps(f.fn));
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ mode: "cors", headers: { Range: "bytes=0-0" } });
    expect(r).toMatchObject({ id: "a", size: 9876543, diagnosis: null, expiry: Date.UTC(2026, 11, 3, 11, 0, 0), expiryStatus: "soon" });
  });

  it("leaves the size unknown when Content-Range isn't exposed", async () => {
    const f = fakeFetch(() => new Response("x", { status: 206 }));
    const r = await checkLink({ id: "a", url: signed("S1_R1.fq.gz"), name: "n" }, deps(f.fn));
    expect(r.size).toBeNull();
    expect(r.diagnosis).toBeNull();
  });

  it("takes Content-Length when the server ignored the range", async () => {
    const f = fakeFetch(() => new Response("hello", { status: 200, headers: { "Content-Length": "5" } }));
    expect((await checkLink({ id: "a", url: signed("x_R1.fq.gz"), name: "n" }, deps(f.fn))).size).toBe(5);
  });

  it("treats 416 on an empty object as reachable with size 0", async () => {
    const f = fakeFetch(() => new Response("", { status: 416, headers: { "Content-Range": "bytes */0" } }));
    const r = await checkLink({ id: "a", url: signed("x_R1.fq.gz"), name: "n" }, deps(f.fn));
    expect(r).toMatchObject({ size: 0, diagnosis: null });
  });

  it("flags CSP-blocked hosts without making any request", async () => {
    const f = fakeFetch(() => new Response("x", { status: 206 }));
    const r = await checkLink({ id: "a", url: signed("x_R1.fq.gz"), name: "n" }, deps(f.fn, { isAllowed: () => false }));
    expect(f.calls).toHaveLength(0);
    expect(r.diagnosis?.code).toBe("csp-blocked");
  });

  it("flags already-expired links without making any request", async () => {
    const f = fakeFetch(() => new Response("x", { status: 206 }));
    const r = await checkLink({ id: "a", url: signed("x_R1.fq.gz", 60), name: "x_R1.fq.gz" }, deps(f.fn));
    expect(f.calls).toHaveLength(0);
    expect(r).toMatchObject({ expiryStatus: "expired", diagnosis: { code: "expired" } });
  });

  it("diagnoses HTTP errors from the readable error body", async () => {
    const body = "<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>";
    const f = fakeFetch(() => new Response(body, { status: 404 }));
    const r = await checkLink({ id: "a", url: signed("x_R1.fq.gz"), name: "n" }, deps(f.fn));
    expect(r.diagnosis).toMatchObject({ code: "not-found", providerCode: "NoSuchKey" });
  });

  it("follows a CORS TypeError with a no-cors request: opaque → cors-blocked", async () => {
    const f = fakeFetch((c) => {
      if (c.mode === "cors") throw new TypeError("Failed to fetch");
      return new Response(null, { status: 200 });
    });
    const r = await checkLink({ id: "a", url: signed("x_R1.fq.gz"), name: "n" }, deps(f.fn));
    expect(f.calls.map((c) => c.mode)).toEqual(["cors", "no-cors"]);
    expect(r.diagnosis?.code).toBe("cors-blocked");
  });

  it("follows a CORS TypeError with a no-cors request: failure → network", async () => {
    const f = fakeFetch(() => {
      throw new TypeError("Failed to fetch");
    });
    const r = await checkLink({ id: "a", url: signed("x_R1.fq.gz"), name: "n" }, deps(f.fn));
    expect(r.diagnosis?.code).toBe("network");
  });

  it("reports a CSP violation observed during the request as csp-blocked", async () => {
    const f = fakeFetch(() => {
      throw new TypeError("Failed to fetch");
    });
    const r = await checkLink({ id: "a", url: signed("x_R1.fq.gz"), name: "n" }, deps(f.fn, { cspViolationObserved: () => true }));
    expect(r.diagnosis?.code).toBe("csp-blocked");
  });

  it("rethrows aborts", async () => {
    const ctl = new AbortController();
    ctl.abort();
    const f = fakeFetch(() => {
      throw new DOMException("aborted", "AbortError");
    });
    await expect(checkLink({ id: "a", url: signed("x_R1.fq.gz"), name: "n" }, deps(f.fn, { signal: ctl.signal }))).rejects.toMatchObject({
      name: "AbortError",
    });
  });
});

describe("checkLinks", () => {
  it("checks every link with bounded concurrency, returning results in input order", async () => {
    let active = 0;
    let peak = 0;
    const f = fakeFetch(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return new Response("x", { status: 206, headers: { "Content-Range": "bytes 0-0/10" } });
    });
    const targets = Array.from({ length: 9 }, (_, i) => ({ id: `t${i}`, url: signed(`s${i}_R1.fq.gz`), name: `s${i}` }));
    const seen: string[] = [];
    const results = await checkLinks(targets, { ...deps(f.fn), concurrency: 3, onResult: (r) => seen.push(r.id) });
    expect(peak).toBe(3);
    expect(results.map((r) => r.id)).toEqual(targets.map((t) => t.id));
    expect(seen.sort()).toEqual(targets.map((t) => t.id).sort());
  });
});
