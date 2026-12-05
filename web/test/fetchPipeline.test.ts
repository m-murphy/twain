import { describe, expect, it } from "vitest";
import { md5Hex } from "../src/lib/remote/md5";
import { createEnaResolver } from "../src/lib/remote/resolvers/ena";
import type { EnaRemoteFastq } from "../src/types";
import { CredentialError, type FetchPlan } from "../src/lib/remote/fetchPlan";
import {
  PROBE_BYTES,
  RemoteFetchError,
  downloadRemoteFastq,
  probeRemoteFastq,
  withRemoteTempFastqs,
  type PipelineDeps,
  type TempFastqWriter,
} from "../src/lib/remote/fetchPipeline";

const enc = new TextEncoder();
const BODY = enc.encode("@r1\nACGT\n+\nIIII\n".repeat(200));
const SIGNED = "https://bucket.s3.amazonaws.com/S1_R1_001.fastq.gz?X-Amz-Signature=SECRET&X-Amz-Credential=KEY#frag";

function plan(over: Partial<FetchPlan> = {}): FetchPlan {
  return {
    url: SIGNED,
    displayName: "S1_R1_001.fastq.gz",
    expected: { bytes: BODY.byteLength },
    ...over,
  };
}

type Step = number | "network" | { status: number; body: Uint8Array<ArrayBuffer> } | ((init: RequestInit) => Response);

/** Fake fetch that serves one scripted response per call and records requests. */
function fakeFetch(steps: Step[]) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), headers: { ...(init.headers as Record<string, string>) } });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)]!;
    if (step === "network") throw new TypeError("Failed to fetch");
    if (typeof step === "function") return step(init);
    if (typeof step === "number") {
      return new Response(step >= 200 && step < 300 ? BODY : "nope", { status: step });
    }
    return new Response(step.body, { status: step.status });
  }) as typeof fetch;
  return { fn, calls };
}

/** Fake OPFS temp writer that records lifecycle events. */
function fakeWriter() {
  const events: string[] = [];
  let data: Uint8Array<ArrayBuffer>[] = [];
  let exists = false;
  const writer: TempFastqWriter = {
    async open() {
      events.push("open");
      exists = true;
      data = [];
      return {
        write(chunk) {
          data.push(chunk.slice());
        },
        async close() {
          events.push("close");
          return new Blob(data);
        },
        abort() {
          events.push("abort");
        },
      };
    },
    async delete() {
      events.push("delete");
      exists = false;
    },
  };
  return { writer, events, exists: () => exists };
}

function deps(
  f: ReturnType<typeof fakeFetch>,
  over: Partial<PipelineDeps> = {},
  base: FetchPlan = plan()
): PipelineDeps & { freshCount: () => number } {
  let fresh = 0;
  return {
    fetch: f.fn,
    sleep: async () => {},
    // A fresh plan comes from the same resolver: same expectations, newly signed URL.
    requestFreshPlan: async () => {
      fresh += 1;
      return { ...base, url: `https://bucket.s3.amazonaws.com/S1_R1_001.fastq.gz?X-Amz-Signature=FRESH${fresh}` };
    },
    freshCount: () => fresh,
    ...over,
  };
}

async function blobBytes(b: Blob): Promise<Uint8Array> {
  return new Uint8Array(await b.arrayBuffer());
}

describe("probeRemoteFastq", () => {
  it("sends a 256 KiB Range request with the plan's headers and returns the bytes", async () => {
    const f = fakeFetch([{ status: 206, body: BODY.slice(0, 100) }]);
    const out = await probeRemoteFastq(plan({ headers: { "x-extra": "1" } }), deps(f));
    expect(f.calls[0]!.headers).toMatchObject({ Range: "bytes=0-262143", "x-extra": "1" });
    expect(out).toEqual(BODY.slice(0, 100));
  });

  it("caps a full 200 response at the probe size", async () => {
    const big = new Uint8Array(PROBE_BYTES + 5000).fill(65);
    const f = fakeFetch([{ status: 200, body: big }]);
    const out = await probeRemoteFastq(plan(), deps(f));
    expect(out.byteLength).toBe(PROBE_BYTES);
  });
});

describe("downloadRemoteFastq", () => {
  it("streams the plan URL into the temp file and verifies size", async () => {
    const f = fakeFetch([200]);
    const w = fakeWriter();
    let progressed = 0;
    const res = await downloadRemoteFastq(plan(), w.writer, deps(f, { onBytes: (d) => (progressed += d) }));
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe(SIGNED);
    expect(f.calls[0]!.headers.Range).toBeUndefined();
    expect(await blobBytes(res.file)).toEqual(BODY);
    expect(progressed).toBe(BODY.byteLength);
    expect(res.verification).toEqual({ bytes: BODY.byteLength, bytesVerified: true, md5Verified: false });
    expect(w.events).toEqual(["open", "close"]);
  });

  it("asks the browser not to cache the FASTQ, and sends no Referer on downloads or probes", async () => {
    const inits: RequestInit[] = [];
    const record = (init: RequestInit) => {
      inits.push(init);
      return new Response(BODY, { status: 200 });
    };
    await downloadRemoteFastq(plan(), fakeWriter().writer, deps(fakeFetch([record])));
    await probeRemoteFastq(plan(), deps(fakeFetch([record])));
    expect(inits[0]!.cache).toBe("no-store");
    expect(inits.map((i) => i.referrerPolicy)).toEqual(["no-referrer", "no-referrer"]);
  });

  it("reports bytesVerified false when no expected size is known", async () => {
    const f = fakeFetch([200]);
    const res = await downloadRemoteFastq(plan({ expected: undefined }), fakeWriter().writer, deps(f));
    expect(res.verification.bytesVerified).toBe(false);
    expect(res.verification.bytes).toBe(BODY.byteLength);
  });

  for (const first of [429, 503, "network"] as const) {
    it(`retries after ${first} with a fresh plan, then succeeds`, async () => {
      const f = fakeFetch([first, 200]);
      const d = deps(f);
      const w = fakeWriter();
      const res = await downloadRemoteFastq(plan(), w.writer, d);
      expect(res.verification.bytesVerified).toBe(true);
      expect(f.calls).toHaveLength(2);
      expect(d.freshCount()).toBe(1);
      expect(f.calls[1]!.url).toContain("FRESH1");
    });
  }

  it("fails with a sanitised, non-retryable fetch error when a retry can't get a fresh plan", async () => {
    const f = fakeFetch([503, 200]);
    const w = fakeWriter();
    const d = deps(f, {
      requestFreshPlan: async () => {
        throw new Error("BaseSpace API error resolving S1 (HTTP 404) https://api.example/x?token=SECRET");
      },
    });
    const err = await downloadRemoteFastq(plan(), w.writer, d).catch((e) => e);
    expect(err).toBeInstanceOf(RemoteFetchError);
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/S1_R1_001\.fastq\.gz/);
    expect(err.message).toMatch(/HTTP 404/);
    expect(err.message).not.toContain("SECRET");
    expect(f.calls).toHaveLength(1);
    expect(w.exists()).toBe(false);
  });

  it("passes a credential error from a re-plan through unchanged", async () => {
    const f = fakeFetch([503, 200]);
    const d = deps(f, {
      requestFreshPlan: async () => {
        throw new CredentialError("basespace", "expired", "BaseSpace session expired");
      },
    });
    const err = await downloadRemoteFastq(plan(), fakeWriter().writer, d).catch((e) => e);
    expect(err).toBeInstanceOf(CredentialError);
    expect(err.reason).toBe("expired");
  });

  it("gives up after 3 attempts and deletes the temp file", async () => {
    const f = fakeFetch([503, 502, 500, 200]);
    const w = fakeWriter();
    const err = await downloadRemoteFastq(plan(), w.writer, deps(f)).catch((e) => e);
    expect(err).toBeInstanceOf(RemoteFetchError);
    expect(err.status).toBe(500);
    expect(err.attempts).toBe(3);
    expect(err.message).toMatch(/S1_R1_001\.fastq\.gz/);
    expect(err.message).toMatch(/3 attempts/);
    expect(f.calls).toHaveLength(3);
    expect(w.exists()).toBe(false);
    // each failed attempt's file is released and deleted before the retry
    expect(w.events).toEqual(["open", "abort", "delete", "open", "abort", "delete", "open", "abort", "delete", "delete"]);
  });

  for (const status of [401, 403, 404]) {
    it(`fails at once on HTTP ${status}`, async () => {
      const f = fakeFetch([status, 200]);
      const w = fakeWriter();
      const d = deps(f);
      const err = await downloadRemoteFastq(plan(), w.writer, d).catch((e) => e);
      expect(err).toBeInstanceOf(RemoteFetchError);
      expect(err.status).toBe(status);
      expect(err.message).toContain(`HTTP ${status}`);
      expect(f.calls).toHaveLength(1);
      expect(d.freshCount()).toBe(0);
      expect(w.exists()).toBe(false);
    });
  }

  it("treats a size mismatch as retryable and fails clearly when it persists", async () => {
    const f = fakeFetch([200]);
    const w = fakeWriter();
    const p = plan({ expected: { bytes: BODY.byteLength + 10 } });
    const err = await downloadRemoteFastq(p, w.writer, deps(f, {}, p)).catch((e) => e);
    expect(err).toBeInstanceOf(RemoteFetchError);
    expect(f.calls).toHaveLength(3);
    expect(err.message).toMatch(/expected \d+ bytes/);
    expect(w.exists()).toBe(false);
  });

  it("verifies MD5, retrying after a mismatch", async () => {
    const corrupt = BODY.slice();
    corrupt[3] = 0;
    const f = fakeFetch([{ status: 200, body: corrupt }, 200]);
    const w = fakeWriter();
    const md5 = md5Hex(BODY);
    let net = 0;
    const p = plan({ expected: { bytes: BODY.byteLength, md5: md5.toUpperCase() } });
    const res = await downloadRemoteFastq(p, w.writer, deps(f, { onBytes: (d) => (net += d) }, p));
    expect(f.calls).toHaveLength(2);
    expect(res.verification).toEqual({ bytes: BODY.byteLength, md5, bytesVerified: true, md5Verified: true });
    expect(await blobBytes(res.file)).toEqual(BODY);
    // progress from the discarded attempt is rolled back
    expect(net).toBe(BODY.byteLength);
  });

  it("keeps the first plan's expectations when a fresh plan omits them", async () => {
    const f = fakeFetch([503, 200]);
    const p = plan({ expected: { bytes: BODY.byteLength + 1 } });
    const err = await downloadRemoteFastq(p, fakeWriter().writer, deps(f, {}, plan({ expected: undefined }))).catch(
      (e) => e
    );
    expect(err).toBeInstanceOf(RemoteFetchError);
    expect(err.failure).toBe("size");
  });

  it("fails after repeated MD5 mismatches with an md5 message", async () => {
    const f = fakeFetch([200]);
    const p = plan({ expected: { md5: "00000000000000000000000000000000" } });
    const err = await downloadRemoteFastq(p, fakeWriter().writer, deps(f, {}, p)).catch((e) => e);
    expect(err).toBeInstanceOf(RemoteFetchError);
    expect(err.message).toMatch(/MD5/);
    expect(f.calls).toHaveLength(3);
  });

  it("aborts mid-stream, rethrows AbortError, and deletes the temp file", async () => {
    const ac = new AbortController();
    const f = fakeFetch([
      (init) => {
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (init.signal?.aborted) {
              controller.error(new DOMException("aborted", "AbortError"));
              return;
            }
            sent += 1;
            controller.enqueue(new Uint8Array(1024));
            if (sent === 2) ac.abort();
          },
        });
        return new Response(stream, { status: 200 });
      },
    ]);
    const w = fakeWriter();
    const err = await downloadRemoteFastq(plan({ expected: undefined }), w.writer, deps(f, { signal: ac.signal })).catch(
      (e) => e
    );
    expect(err).toBeInstanceOf(DOMException);
    expect(err.name).toBe("AbortError");
    expect(f.calls).toHaveLength(1);
    expect(w.exists()).toBe(false);
  });

  it("never puts the query string, fragment or headers in errors", async () => {
    const f = fakeFetch([404]);
    const err: RemoteFetchError = await downloadRemoteFastq(
      plan({ headers: { Authorization: "Bearer HEADERSECRET" } }),
      fakeWriter().writer,
      deps(f)
    ).catch((e) => e);
    const text = `${err.message} ${err.url} ${JSON.stringify(err)} ${String(err.stack)}`;
    expect(err.url).toBe("https://bucket.s3.amazonaws.com/S1_R1_001.fastq.gz");
    expect(text).not.toMatch(/SECRET|X-Amz|frag|HEADERSECRET/);
  });

  it("scrubs URLs with query strings out of network error text", async () => {
    const f = fakeFetch([
      () => {
        throw new TypeError(`connect ECONNRESET ${SIGNED}`);
      },
    ]);
    const err = await downloadRemoteFastq(plan(), fakeWriter().writer, deps(f)).catch((e) => e);
    expect(err).toBeInstanceOf(RemoteFetchError);
    expect(err.message).not.toMatch(/SECRET|X-Amz/);
  });
});

describe("downloadRemoteFastq for a container file (MD5 always, size from Content-Length)", () => {
  const sized = (body: Uint8Array<ArrayBuffer>, length: number) => () =>
    new Response(body, { status: 200, headers: { "Content-Length": String(length) } });
  const odp = plan({ url: "https://proxy.example/sra/SRR1", displayName: "SRR1.sra", expected: undefined });
  const container = { alwaysMd5: true, verifyContentLength: true };

  it("computes the MD5 while streaming even with none expected, and verifies bytes against Content-Length", async () => {
    const f = fakeFetch([sized(BODY, BODY.byteLength)]);
    const res = await downloadRemoteFastq(odp, fakeWriter().writer, deps(f, {}, odp), container);
    expect(res.verification).toEqual({ bytes: BODY.byteLength, md5: md5Hex(BODY), bytesVerified: true, md5Verified: false });
  });

  it("doesn't retry a body shorter than Content-Length (the .sra path decides), and takes its bytes back", async () => {
    const f = fakeFetch([sized(BODY.slice(0, 100), BODY.byteLength), sized(BODY, BODY.byteLength)]);
    const w = fakeWriter();
    let net = 0;
    const err = await downloadRemoteFastq(odp, w.writer, deps(f, { onBytes: (d) => (net += d) }, odp), container).catch((e) => e);
    expect(err).toBeInstanceOf(RemoteFetchError);
    expect(err.retryable).toBe(false);
    expect(f.calls).toHaveLength(1);
    expect(net).toBe(0);
    expect(w.exists()).toBe(false);
  });

  it("fails with a size error naming Content-Length when it keeps disagreeing", async () => {
    const f = fakeFetch([sized(BODY.slice(0, 100), BODY.byteLength)]);
    const err = await downloadRemoteFastq(odp, fakeWriter().writer, deps(f, {}, odp), container).catch((e) => e);
    expect(err).toBeInstanceOf(RemoteFetchError);
    expect(err.failure).toBe("size");
    expect(err.message).toMatch(/Content-Length/);
  });

  it("fails at once, as no-length, when the response has no Content-Length", async () => {
    const f = fakeFetch([() => new Response(new Blob([BODY]).stream(), { status: 200 })]);
    const w = fakeWriter();
    const err = await downloadRemoteFastq(odp, w.writer, deps(f, {}, odp), container).catch((e) => e);
    expect(err).toBeInstanceOf(RemoteFetchError);
    expect(err.failure).toBe("no-length");
    expect(err.message).toMatch(/Content-Length/);
    expect(f.calls).toHaveLength(1);
    expect(w.exists()).toBe(false);
  });

  it("FASTQ downloads (no options) ignore Content-Length and hash only when an MD5 is expected", async () => {
    const f = fakeFetch([sized(BODY, BODY.byteLength + 5)]);
    const res = await downloadRemoteFastq(plan(), fakeWriter().writer, deps(f));
    expect(res.verification).toEqual({ bytes: BODY.byteLength, bytesVerified: true, md5Verified: false });
  });
});

describe("withRemoteTempFastqs", () => {
  const mates = (w1: TempFastqWriter, w2: TempFastqWriter) => [
    { plan: plan(), writer: w1, requestFreshPlan: async () => plan() },
    { plan: plan({ displayName: "S1_R2_001.fastq.gz" }), writer: w2, requestFreshPlan: async () => plan() },
  ];

  it("deletes both temp files after the consumer succeeds", async () => {
    const f = fakeFetch([200]);
    const a = fakeWriter();
    const b = fakeWriter();
    const out = await withRemoteTempFastqs(mates(a.writer, b.writer), deps(f), async (files, verifications) => {
      expect(a.exists() && b.exists()).toBe(true);
      expect(files).toHaveLength(2);
      return verifications.map((v) => v.bytesVerified);
    });
    expect(out).toEqual([true, true]);
    expect(a.exists() || b.exists()).toBe(false);
  });

  it("deletes both temp files when the consumer throws", async () => {
    const f = fakeFetch([200]);
    const a = fakeWriter();
    const b = fakeWriter();
    await expect(
      withRemoteTempFastqs(mates(a.writer, b.writer), deps(f), async () => {
        throw new Error("demux failed");
      })
    ).rejects.toThrow("demux failed");
    expect(a.exists() || b.exists()).toBe(false);
  });

  it("deletes both temp files when one mate's download fails", async () => {
    let n = 0;
    const f = fakeFetch([
      () => {
        n += 1;
        return new Response(n === 1 ? BODY : "x", { status: n === 1 ? 200 : 404 });
      },
    ]);
    const a = fakeWriter();
    const b = fakeWriter();
    await expect(withRemoteTempFastqs(mates(a.writer, b.writer), deps(f), async () => 1)).rejects.toBeInstanceOf(
      RemoteFetchError
    );
    expect(a.exists() || b.exists()).toBe(false);
  });
});

describe("ENA-shaped download (resolver plan → pipeline)", () => {
  const R1 = enc.encode("@SRR11867614.1 1/1\nACGT\n+\nIIII\n".repeat(300));
  const R2 = enc.encode("@SRR11867614.1 2/1\nTGCA\n+\nIIII\n".repeat(300));
  const base = "https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR118/014/SRR11867614/SRR11867614";
  const ena = (mate: 1 | 2, body: Uint8Array): EnaRemoteFastq => ({
    kind: "ena",
    name: `SRR11867614_${mate}.fastq.gz`,
    url: `${base}_${mate}.fastq.gz`,
    runAccession: "SRR11867614",
    mate,
    size: body.byteLength,
    expectedMd5: md5Hex(body),
  });
  const resolver = createEnaResolver();

  /** Serves each mate by URL; the first `corrupt[url]` responses for a URL have one flipped byte. */
  function enaFetch(corrupt: Record<string, number>) {
    const calls: string[] = [];
    const fn = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      const body = (url.endsWith("_1.fastq.gz") ? R1 : R2).slice();
      const left = corrupt[url] ?? 0;
      if (left > 0) {
        corrupt[url] = left - 1;
        body[5] = body[5]! ^ 0xff;
      }
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    return { fn, calls };
  }

  async function enaMates(a: TempFastqWriter, b: TempFastqWriter) {
    const d1 = ena(1, R1);
    const d2 = ena(2, R2);
    const ctx = { purpose: "download" as const };
    return [
      { plan: await resolver.resolve(d1, ctx), writer: a, requestFreshPlan: () => resolver.resolve(d1, ctx) },
      { plan: await resolver.resolve(d2, ctx), writer: b, requestFreshPlan: () => resolver.resolve(d2, ctx) },
    ];
  }

  it("retries an R1 MD5 mismatch, then verifies both mates and deletes the temp files", async () => {
    const f = enaFetch({ [`${base}_1.fastq.gz`]: 1 });
    const a = fakeWriter();
    const b = fakeWriter();
    const verifications = await withRemoteTempFastqs(
      await enaMates(a.writer, b.writer),
      { fetch: f.fn, sleep: async () => {} },
      async (files, v) => {
        expect(await blobBytes(files[0]!)).toEqual(R1);
        return v;
      }
    );
    expect(f.calls.filter((u) => u.endsWith("_1.fastq.gz"))).toHaveLength(2);
    expect(verifications).toEqual([
      { bytes: R1.byteLength, md5: md5Hex(R1), bytesVerified: true, md5Verified: true },
      { bytes: R2.byteLength, md5: md5Hex(R2), bytesVerified: true, md5Verified: true },
    ]);
    // The corrupt attempt's temp file is deleted before the retry, and both are gone afterwards.
    expect(a.events.filter((e) => e === "delete").length).toBeGreaterThanOrEqual(2);
    expect(a.exists() || b.exists()).toBe(false);
  });
});
