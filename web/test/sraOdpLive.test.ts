/**
 * Live AWS ODP fast-path smoke check, end to end below the browser: the worker's `demux-sra` pipeline
 * (`demuxSraDownload`) downloads real `.sra` files through an SRA proxy and demuxes them with the
 * real WASM, and the evidence must equal the ENA FASTQ path's byte for byte. Skipped unless
 * `SRA_ODP_LIVE=1`, so default test runs stay offline.
 *
 *   pnpm --dir web/sra-odp-proxy exec wrangler dev          # or a deployed proxy
 *   SRA_ODP_LIVE=1 SRA_PROXY_URL=http://localhost:8787 \
 *   TWAIN_SRA_FIXTURE_DIR=/path/to/fixtures pnpm --dir web exec vitest run test/sraOdpLive.test.ts
 *
 * The dead-host check needs no proxy (`SRA_DEAD_PROXY_URL`, default `http://127.0.0.1:9`).
 * `TWAIN_SRA_FIXTURE_DIR` holds `<ACC>_{1,2}.fastq.gz` from ENA (`scripts/fetch-sra-fixtures.sh`).
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { demux_and_merge_stream, demux_sra_stream, initSync } from "../../ts/wasm/twain_wasm.js";
import { demuxSraDownload } from "../src/engine/sraDemux";
import { odpSraFetchPlan } from "../src/lib/sraTransport";
import { tempSraWriter } from "../src/storage/opfs";
import { memoryOpfs } from "./fixtures/memoryOpfs";

const env = import.meta.env as Record<string, string | undefined>;
const LIVE = env.SRA_ODP_LIVE === "1";
const PROXY = (env.SRA_PROXY_URL ?? "http://localhost:8787").replace(/\/$/, "");
const FIXTURES = env.TWAIN_SRA_FIXTURE_DIR ?? "";
/** Loopback origin the proxy allows with `ALLOW_LOOPBACK` (Node's fetch sends no `Origin` itself). */
const ORIGIN = env.SRA_PROXY_ORIGIN ?? "http://localhost:5173";
/** Run accession → ENA `read_count` (filereport, 2026-12-04). */
const RUNS: Record<string, number> = { SRR33216516: 178_206, SRR11867614: 167_608 };

type Fs = { readFileSync(p: string, enc?: string): Uint8Array & string };
let fs: Fs;
let amp = "";
let ref = "";

/** A synchronous `read_at` over bytes in memory (the worker reads OPFS with `FileReaderSync`). */
const readerOf = (bytes: Uint8Array) => (offset: number, len: number) => bytes.slice(offset, Math.min(bytes.byteLength, offset + len));

beforeAll(async () => {
  if (!LIVE) return;
  fs = (await import("node:fs" as string)) as Fs;
  initSync({ module: fs.readFileSync(new URL("../../ts/wasm/twain_wasm_bg.wasm", import.meta.url).pathname) });
  const pools = ["D1.1", "R1.2", "R2.1"];
  const panelFile = (pool: string, suffix: string) =>
    String(fs.readFileSync(new URL(`../../panel/${pool}/${pool}_${suffix}`, import.meta.url).pathname, "utf8"));
  amp = pools.map((p, i) => panelFile(p, "amplicon_info.tsv").trimEnd().split("\n").slice(i > 0 ? 1 : 0).join("\n") + "\n").join("");
  ref = pools.map((p) => panelFile(p, "reference.fasta")).join("");
});

describe.skipIf(!LIVE)("AWS ODP fast path through the SRA proxy (live)", () => {
  for (const [acc, readCount] of Object.entries(RUNS)) {
    it(`${acc}: downloads through the proxy, checks spots, and yields the FASTQ path's evidence`, async () => {
      const opfs = memoryOpfs();
      vi.stubGlobal("navigator", { storage: { getDirectory: async () => opfs.root } });
      const evidence: Uint8Array[] = [];
      const fetchWithOrigin = ((input: RequestInfo | URL, init: RequestInit = {}) =>
        fetch(input, { ...init, headers: { ...(init.headers as Record<string, string>), Origin: ORIGIN } })) as typeof fetch;
      const plan = odpSraFetchPlan(PROXY, acc);
      const t0 = performance.now();
      let downloadMs = 0;
      const out = await demuxSraDownload({
        plan,
        sample: acc,
        accession: acc,
        expectedSpots: readCount,
        writer: tempSraWriter("run_live", acc),
        pipeline: { fetch: fetchWithOrigin, requestFreshPlan: async () => plan },
        demux: async (file, totalBytes) => {
          downloadMs = performance.now() - t0;
          const bytes = new Uint8Array(await file.arrayBuffer());
          const o = demux_sra_stream(readerOf(bytes), totalBytes, acc, acc, amp, ref, '{"chemistry":"auto"}');
          return { summaryJson: o.summary_json, evidenceBytes: o.evidence_bytes, free: () => o.free() };
        },
        writeEvidence: async (b) => {
          evidence.push(b);
          return b.byteLength;
        },
      });
      const mbps = out.container.bytes / 1e6 / (downloadMs / 1000);
      console.log(
        `${acc}: ${(out.container.bytes / 1e6).toFixed(1)} MB in ${(downloadMs / 1000).toFixed(1)} s (${mbps.toFixed(1)} MB/s), ` +
          `md5 ${out.container.md5}, blob checksum ${out.container.blobChecksum}, crcVerified ${out.container.crcVerified}`
      );
      expect(out.container).toMatchObject({ bytesVerified: true, md5Verified: false, spots: readCount });
      expect(opfs.list("twain-pwa/runs/run_live/temp-sra")).toEqual([]);

      const fq = (m: 1 | 2) => readerOf(fs.readFileSync(`${FIXTURES}/${acc}_${m}.fastq.gz`));
      const fqOut = demux_and_merge_stream(fq(1), fq(2), acc, amp, ref, '{"chemistry":"auto"}');
      try {
        expect(evidence[0]!.byteLength).toBe(fqOut.evidence_bytes.byteLength);
        expect(Buffer.compare(evidence[0]!, fqOut.evidence_bytes)).toBe(0);
      } finally {
        fqOut.free();
      }
    }, 300_000);
  }

  it("a run that isn't in ODP fails as not-in-odp", async () => {
    const opfs = memoryOpfs();
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => opfs.root } });
    const plan = odpSraFetchPlan(PROXY, "SRR999999999999");
    const err = await demuxSraDownload({
      plan,
      sample: "X",
      accession: "SRR999999999999",
      writer: tempSraWriter("run_live", "X"),
      pipeline: {
        fetch: ((i: RequestInfo | URL, init: RequestInit = {}) =>
          fetch(i, { ...init, headers: { ...(init.headers as Record<string, string>), Origin: ORIGIN } })) as typeof fetch,
        requestFreshPlan: async () => plan,
      },
      demux: () => {
        throw new Error("unreachable");
      },
      writeEvidence: async () => 0,
    }).catch((e) => e);
    expect(err.reason).toBe("not-in-odp");
  });
});

describe.skipIf(!LIVE)("AWS ODP fast path with the proxy on a dead host (live network, no proxy needed)", () => {
  /** Nothing listens on the discard port, so every connection is refused, like a proxy that is down. */
  const DEAD = env.SRA_DEAD_PROXY_URL ?? "http://127.0.0.1:9";

  it("every download attempt fails, is retried, and ends as proxy-unavailable (the runner's ENA fallback reason)", async () => {
    const opfs = memoryOpfs();
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => opfs.root } });
    const plan = odpSraFetchPlan(DEAD, "SRR33216516");
    let fetches = 0;
    const t0 = performance.now();
    const err = await demuxSraDownload({
      plan,
      sample: "SRR33216516",
      accession: "SRR33216516",
      writer: tempSraWriter("run_live", "SRR33216516"),
      pipeline: {
        fetch: ((i: RequestInfo | URL, init?: RequestInit) => (fetches++, fetch(i, init))) as typeof fetch,
        requestFreshPlan: async () => plan,
      },
      demux: () => {
        throw new Error("unreachable");
      },
      writeEvidence: async () => 0,
    }).catch((e) => e);
    console.log(`dead proxy ${DEAD}: ${err.reason} after ${fetches} fetches in ${((performance.now() - t0) / 1000).toFixed(1)} s: ${err.message}`);
    expect(err.reason).toBe("proxy-unavailable");
    expect(fetches).toBeGreaterThan(1);
    expect(opfs.list("twain-pwa/runs/run_live/temp-sra")).toEqual([]);
  }, 120_000);
});

declare const Buffer: { compare(a: Uint8Array, b: Uint8Array): number };
