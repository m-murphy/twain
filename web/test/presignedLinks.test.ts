/** Presigned link lists: URL-list parsing, the link check, reach-before-expiry estimates, and small remote text reads. */
import { describe, expect, it } from "vitest";
import { checkLink, checkLinks, parseContentRangeTotal } from "../src/lib/cloud/linkCheck";
import { linksExpiringBeforeReach } from "../src/lib/cloud/linkReach";
import { fetchRemoteText } from "../src/lib/cloud/remoteText";
import { parseUrlList } from "../src/lib/cloud/urlList";

/** Node's macrotask scheduler (the DOM lib this project types against doesn't declare it). */
declare function setImmediate(callback: () => void): unknown;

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
      await new Promise<void>((r) => setImmediate(r));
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

const target = { url: signed("sheet.tsv"), name: "sheet.tsv" };

describe("fetchRemoteText", () => {
  it("returns the body of a readable link", async () => {
    const f = fakeFetch(() => new Response("sample\twell\nS1\tA1\n"));
    const r = await fetchRemoteText(target, deps(f.fn));
    expect(r).toEqual({ kind: "ok", text: "sample\twell\nS1\tA1\n" });
    expect(f.calls).toMatchObject([{ url: target.url, mode: "cors" }]);
  });

  it("diagnoses a CSP-blocked host without sending a request", async () => {
    const f = fakeFetch(() => new Response("x"));
    const r = await fetchRemoteText(target, deps(f.fn, { isAllowed: () => false }));
    expect(f.calls).toEqual([]);
    expect(r).toMatchObject({ kind: "failed", diagnosis: { code: "csp-blocked" } });
  });

  it("diagnoses an expired link without sending a request", async () => {
    const f = fakeFetch(() => new Response("x"));
    const r = await fetchRemoteText({ ...target, url: signed("sheet.tsv", 60) }, deps(f.fn));
    expect(f.calls).toEqual([]);
    expect(r).toMatchObject({ kind: "failed", diagnosis: { code: "expired" } });
  });

  it("tells CORS from network failure with a no-cors follow-up", async () => {
    const f = fakeFetch((c) => {
      if (c.mode === "cors") throw new TypeError("Failed to fetch");
      return new Response(null, { status: 200 });
    });
    const r = await fetchRemoteText(target, deps(f.fn));
    expect(f.calls.map((c) => c.mode)).toEqual(["cors", "no-cors"]);
    expect(r).toMatchObject({ kind: "failed", diagnosis: { code: "cors-blocked" } });
    expect(JSON.stringify(r)).not.toContain("sekrit");
  });

  it("refuses a body larger than the limit", async () => {
    const f = fakeFetch(() => new Response("x".repeat(100)));
    const r = await fetchRemoteText(target, deps(f.fn, { maxBytes: 10 }));
    expect(r).toMatchObject({ kind: "too-large" });
  });
});

const sig = "?X-Amz-Date=20261203T100000Z&X-Amz-Expires=3600&X-Amz-Signature=abc";

describe("parseUrlList", () => {
  it("keeps HTTPS FASTQ links with file names from the URL path", () => {
    const r = parseUrlList(
      [`https://b.s3.amazonaws.com/run/S1_R1.fastq.gz${sig}`, `https://b.s3.amazonaws.com/run/S1_R2.fastq.gz${sig}`].join("\n")
    );
    expect(r.links.map((l) => l.fileName)).toEqual(["S1_R1.fastq.gz", "S1_R2.fastq.gz"]);
    expect(r.links[0]).toMatchObject({ line: 1, url: `https://b.s3.amazonaws.com/run/S1_R1.fastq.gz${sig}` });
    expect(r.skipped).toEqual([]);
    expect(r.skippedCount).toBe(0);
  });

  it("skips and counts blank lines, comments and non-FASTQ URLs, naming the non-FASTQ files", () => {
    const text = [
      "# delivery batch 7",
      "",
      "   ",
      "// another comment",
      `https://h.example/S1_R1.fq.gz${sig}`,
      `https://h.example/S1_R1.fq.gz.md5${sig}`,
      "https://h.example/report.html",
    ].join("\r\n");
    const r = parseUrlList(text);
    expect(r.links).toHaveLength(1);
    expect(r.skippedCount).toBe(6);
    expect(r.skipped).toEqual([
      { line: 1, reason: "comment" },
      { line: 4, reason: "comment" },
      { line: 6, reason: "not-fastq", label: "S1_R1.fq.gz.md5" },
      { line: 7, reason: "not-fastq", label: "report.html" },
    ]);
  });

  it("pulls links out of a pasted email body and ignores prose lines", () => {
    const text = [
      "Hi, your data is ready:",
      `  R1: <https://h.example/A_R1.fastq.gz${sig}>`,
      `  R2: https://h.example/A_R2.fastq.gz${sig}.`,
      "Thanks!",
    ].join("\n");
    const r = parseUrlList(text);
    expect(r.links.map((l) => l.fileName)).toEqual(["A_R1.fastq.gz", "A_R2.fastq.gz"]);
    expect(r.links[1]!.url.endsWith("abc")).toBe(true);
    expect(r.skipped.map((s) => s.reason)).toEqual(["no-url", "no-url"]);
  });

  it("accepts several URLs on one line (CSV/TSV pastes)", () => {
    const r = parseUrlList(`S1\thttps://h.example/S1_R1.fq.gz\thttps://h.example/S1_R2.fq.gz`);
    expect(r.links.map((l) => l.fileName)).toEqual(["S1_R1.fq.gz", "S1_R2.fq.gz"]);
  });

  it("rejects plain http:// links by name and never keeps them", () => {
    const r = parseUrlList(`http://h.example/S1_R1.fastq.gz${sig}`);
    expect(r.links).toEqual([]);
    expect(r.rejected).toEqual([
      { line: 1, reason: "insecure", label: "S1_R1.fastq.gz", displayUrl: "http://h.example/S1_R1.fastq.gz" },
    ]);
  });

  it("reports duplicate links once and keeps the first", () => {
    const u = `https://h.example/S1_R1.fq.gz${sig}`;
    const r = parseUrlList(`${u}\n${u}`);
    expect(r.links).toHaveLength(1);
    expect(r.rejected).toEqual([{ line: 2, reason: "duplicate", label: "S1_R1.fq.gz", displayUrl: "https://h.example/S1_R1.fq.gz" }]);
  });
});

const REACH_START = Date.UTC(2026, 11, 3, 10, 0, 0);
const MIN = 60_000;
const GiB = 1024 ** 3;
const mate = (name: string, bytes: number | null, expiresInMin?: number) => ({
  name,
  bytes,
  ...(expiresInMin === undefined ? {} : { expiry: REACH_START + expiresInMin * MIN }),
});

// Defaults under test: a 30-minute floor plus queued bytes at 2 MiB/s.
describe("linksExpiringBeforeReach", () => {
  it("warns about a first-pair link only when it expires within the floor", () => {
    const warnings = linksExpiringBeforeReach([[mate("S1_R1", 100, 20), mate("S1_R2", 100, 40)]], REACH_START);
    expect(warnings).toEqual([{ pair: 0, mate: 0, name: "S1_R1", expiry: REACH_START + 20 * MIN, reachMs: 30 * MIN }]);
  });

  it("pushes a later pair's horizon out by the bytes queued ahead of it", () => {
    // 6 GiB ahead at 2 MiB/s is 3072 s (51.2 min), so the second pair is reached after ~81 min.
    const warnings = linksExpiringBeforeReach(
      [
        [mate("S1_R1", 3 * GiB, 60), mate("S1_R2", 3 * GiB, 60)],
        [mate("S2_R1", 1 * GiB, 60), mate("S2_R2", 1 * GiB, 90)],
      ],
      REACH_START
    );
    expect(warnings).toEqual([{ pair: 1, mate: 0, name: "S2_R1", expiry: REACH_START + 60 * MIN, reachMs: 30 * MIN + 3072_000 }]);
  });

  it("counts a mate of unknown size as the largest known mate", () => {
    const warnings = linksExpiringBeforeReach(
      [
        [mate("S1_R1", 3 * GiB), mate("S1_R2", null)],
        [mate("S2_R1", 100, 70), mate("S2_R2", 100)],
      ],
      REACH_START
    );
    expect(warnings.map((w) => [w.name, w.reachMs])).toEqual([["S2_R1", 30 * MIN + 3072_000]]);
  });

  it("ignores links without an encoded expiry and links that have already expired", () => {
    expect(linksExpiringBeforeReach([[mate("S1_R1", 100), mate("S1_R2", 100, -5)]], REACH_START)).toEqual([]);
  });

  it("accepts a different throughput and floor", () => {
    const warnings = linksExpiringBeforeReach(
      [[mate("S1_R1", 600, 5), mate("S1_R2", 600, 5)], [mate("S2_R1", 1, 5), mate("S2_R2", 1, 30)]],
      REACH_START,
      { throughputBytesPerSec: 1, floorMs: 0 }
    );
    expect(warnings.map((w) => w.name)).toEqual(["S2_R1"]);
  });
});
