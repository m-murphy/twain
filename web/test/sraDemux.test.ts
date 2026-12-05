/**
 * The worker's `demux-sra` pipeline: download the ODP `.sra` into `runs/<runId>/temp-sra/`, check
 * it against `Content-Length`, demux it from OPFS, check the spot count, write evidence, and always
 * delete the temp file. WASM is replaced by a fake demux that reads the file back.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { demuxSraDownload, OdpTransportError, odpFailureReason, type SraDemuxFn } from "../src/engine/sraDemux";
import { md5Hex } from "../src/lib/remote/md5";
import { RemoteFetchError } from "../src/lib/remote/fetchPipeline";
import type { FetchPlan } from "../src/lib/remote/fetchPlan";
import { tempSraWriter } from "../src/storage/opfs";
import { memoryOpfs } from "./fixtures/memoryOpfs";

afterEach(() => vi.unstubAllGlobals());

const SRA = new TextEncoder().encode("NCBI.sra" + "x".repeat(992));
const PLAN: FetchPlan = { url: "https://sra-proxy.example.workers.dev/sra/SRR1", displayName: "SRR1.sra" };
const SUMMARY = {
  input_pairs: 10, dropped_no_fwd_primer: 0, dropped_no_rev_primer: 0, dropped_mismatched_primers: 0,
  dropped_ambiguous_primer: 0, dropped_primer_dimer: 0, demuxed_pairs: 10, trimmed_readthrough: 0,
  dropped_short: 0, dropped_phix: 0, filtered_pairs: 10, loci_with_reads: 1, haplotypes: 1, pairs_in: 10,
  pairs_merged: 10, pairs_joined: 0, pairs_dropped_short: 0, pairs_dropped_overlap: 0, pairs_dropped_n: 0,
  pairs_dropped_ee: 0, evidence_bytes: 3, nextseq_used: false, chemistry_source: "auto", instrument_id: null,
  platform: null, flowcell_id: null, sequencing_run: null, multiple_runs_in_file: false,
};
const sraSummary = (over: Record<string, unknown> = {}) => ({
  spots: 6340, schema: "NCBI:SRA:Illumina:tbl:phred:v2", quality_column: "ORIGINAL_QUALITY",
  blob_checksum: "none", blobs_verified: 0, ...over,
});

const okFetch = (async () =>
  new Response(SRA, { status: 200, headers: { "Content-Length": String(SRA.byteLength) } })) as typeof fetch;

/** A fake `demux_sra_stream` that checks it got the downloaded bytes back from OPFS. */
function fakeDemux(sra = sraSummary()): SraDemuxFn & { seen: Uint8Array[] } {
  const seen: Uint8Array[] = [];
  const fn: SraDemuxFn = async (file, totalBytes) => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    seen.push(bytes);
    expect(totalBytes).toBe(bytes.byteLength);
    return { summaryJson: JSON.stringify({ ...SUMMARY, sra }), evidenceBytes: new Uint8Array([1, 2, 3]), free: () => {} };
  };
  return Object.assign(fn, { seen });
}

function setup(over: Partial<Parameters<typeof demuxSraDownload>[0]> = {}) {
  const fs = memoryOpfs();
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => fs.root } });
  const evidence: Uint8Array[] = [];
  const args: Parameters<typeof demuxSraDownload>[0] = {
    plan: PLAN,
    sample: "S1",
    accession: "SRR1",
    writer: tempSraWriter("run_1", "S1"),
    pipeline: { fetch: okFetch, requestFreshPlan: async () => PLAN, sleep: async () => {} },
    demux: fakeDemux(),
    writeEvidence: async (b) => {
      evidence.push(b);
      return b.byteLength;
    },
    ...over,
  };
  return { fs, args, evidence };
}

describe("demuxSraDownload", () => {
  it("demuxes the downloaded .sra, writes evidence, reports the container, and deletes the temp file", async () => {
    const demux = fakeDemux();
    const { fs, args, evidence } = setup({ demux, expectedSpots: 6340 });
    const out = await demuxSraDownload(args);
    expect(demux.seen[0]).toEqual(SRA);
    expect(evidence).toEqual([new Uint8Array([1, 2, 3])]);
    expect(out.evidenceByteLength).toBe(3);
    expect(JSON.parse(out.summaryJson).sra).toEqual(sraSummary());
    expect(out.container).toEqual({
      bytes: SRA.byteLength,
      md5: md5Hex(SRA),
      bytesVerified: true,
      md5Verified: false,
      crcVerified: false,
      blobChecksum: "none",
      spots: 6340,
      schema: "NCBI:SRA:Illumina:tbl:phred:v2",
      qualityColumn: "ORIGINAL_QUALITY",
    });
    expect(fs.list("twain-pwa/runs/run_1/temp-sra")).toEqual([]);
  });

  it("claims CRC verification only when every blob carried a checksum", async () => {
    for (const [mode, verified] of [["crc32", true], ["md5", true], ["mixed", false], ["none", false]] as const) {
      const { args } = setup({ demux: fakeDemux(sraSummary({ blob_checksum: mode, blobs_verified: mode === "none" ? 0 : 4 })) });
      const out = await demuxSraDownload(args);
      expect(out.container.crcVerified, mode).toBe(verified);
      expect(out.container.blobChecksum).toBe(mode);
    }
  });

  it("rejects a spot count that disagrees with ENA's read_count before writing evidence", async () => {
    const { fs, args, evidence } = setup({ expectedSpots: 6341 });
    const err = await demuxSraDownload(args).catch((e) => e);
    expect(err).toBeInstanceOf(OdpTransportError);
    expect(err.reason).toBe("spot-count-mismatch");
    expect(err.message).toMatch(/6340.*6341/);
    expect(evidence).toEqual([]);
    expect(fs.list("twain-pwa/runs/run_1/temp-sra")).toEqual([]);
  });

  it("deletes the temp file when the demux throws, and names the reader's error code", async () => {
    const unsupported = Object.assign(new Error("aligned: SRR1 is reference-aligned (cSRA)"), { name: "SraUnsupportedError" });
    const { fs, args } = setup({
      demux: async () => {
        throw unsupported;
      },
    });
    const err = await demuxSraDownload(args).catch((e) => e);
    expect(err).toBeInstanceOf(OdpTransportError);
    expect(err.reason).toBe("aligned");
    expect(fs.list("twain-pwa/runs/run_1/temp-sra")).toEqual([]);
  });

  describe("a corrupt .sra", () => {
    const corrupt = () => Object.assign(new Error("corrupt: blob 3 checksum mismatch"), { name: "SraUnsupportedError" });
    const countingFetch = () => {
      const calls = { n: 0 };
      const fetch = (async () => {
        calls.n += 1;
        return new Response(SRA, { status: 200, headers: { "Content-Length": String(SRA.byteLength) } });
      }) as typeof globalThis.fetch;
      return { calls, fetch };
    };

    it("downloads the file once more and succeeds when the second copy reads cleanly", async () => {
      const { calls, fetch } = countingFetch();
      const good = fakeDemux();
      let demuxCalls = 0;
      let total = 0;
      const { fs, args, evidence } = setup({
        pipeline: { fetch, requestFreshPlan: async () => PLAN, sleep: async () => {} },
        onBytes: (d) => (total += d),
        demux: async (file, size, onChunk) => {
          demuxCalls += 1;
          onChunk(size / 2); // read half the file before hitting the bad blob
          if (demuxCalls === 1) throw corrupt();
          return good(file, size, onChunk);
        },
      });
      const result = await demuxSraDownload(args);
      expect(calls.n).toBe(2);
      expect(demuxCalls).toBe(2);
      expect(result.container.bytes).toBe(SRA.byteLength);
      expect(evidence).toHaveLength(1);
      // The failed attempt's progress is taken back, so the bar ends where one clean pass would.
      expect(total).toBe(SRA.byteLength * 0.5 + (SRA.byteLength / 2) * 0.5);
      expect(fs.list("twain-pwa/runs/run_1/temp-sra")).toEqual([]);
    });

    it("falls back as corrupt when the retried download is corrupt too, with no evidence written", async () => {
      const { calls, fetch } = countingFetch();
      const { fs, args, evidence } = setup({
        pipeline: { fetch, requestFreshPlan: async () => PLAN, sleep: async () => {} },
        demux: async () => {
          throw corrupt();
        },
      });
      const err = await demuxSraDownload(args).catch((e) => e);
      expect(err).toBeInstanceOf(OdpTransportError);
      expect(err.reason).toBe("corrupt");
      expect(calls.n).toBe(2);
      expect(evidence).toEqual([]);
      expect(fs.list("twain-pwa/runs/run_1/temp-sra")).toEqual([]);
    });

    it("doesn't retry other reader errors", async () => {
      const { calls, fetch } = countingFetch();
      const { args } = setup({
        pipeline: { fetch, requestFreshPlan: async () => PLAN, sleep: async () => {} },
        demux: async () => {
          throw Object.assign(new Error("unsupported-codec: izip"), { name: "SraUnsupportedError" });
        },
      });
      const err = await demuxSraDownload(args).catch((e) => e);
      expect(err.reason).toBe("unsupported-codec");
      expect(calls.n).toBe(1);
    });
  });

  describe("a download whose byte count disagrees with Content-Length", () => {
    const shortFetch = (shortTimes: number) => {
      const calls = { n: 0 };
      const fetch = (async () => {
        calls.n += 1;
        const body = calls.n <= shortTimes ? SRA.slice(0, 900) : SRA;
        return new Response(body, { status: 200, headers: { "Content-Length": String(SRA.byteLength) } });
      }) as typeof globalThis.fetch;
      return { calls, fetch };
    };

    it("is downloaded once more, and succeeds when the second copy is whole", async () => {
      const { calls, fetch } = shortFetch(1);
      const { fs, args, evidence } = setup({ pipeline: { fetch, requestFreshPlan: async () => PLAN, sleep: async () => {} } });
      const out = await demuxSraDownload(args);
      expect(calls.n).toBe(2);
      expect(out.container.bytes).toBe(SRA.byteLength);
      expect(evidence).toHaveLength(1);
      expect(fs.list("twain-pwa/runs/run_1/temp-sra")).toEqual([]);
    });

    it("falls back as corrupt (never proxy-unavailable) when the second copy is short too", async () => {
      const { calls, fetch } = shortFetch(Infinity);
      const { fs, args, evidence } = setup({ pipeline: { fetch, requestFreshPlan: async () => PLAN, sleep: async () => {} } });
      const err = await demuxSraDownload(args).catch((e) => e);
      expect(err).toBeInstanceOf(OdpTransportError);
      expect(err.reason).toBe("corrupt");
      expect(err.message).toMatch(/900 bytes, Content-Length 1000/);
      expect(calls.n).toBe(2);
      expect(evidence).toEqual([]);
      expect(fs.list("twain-pwa/runs/run_1/temp-sra")).toEqual([]);
    });
  });

  it("falls back as proxy-unavailable when the response has no Content-Length, without retrying", async () => {
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      // A stream body, so the Response doesn't invent a Content-Length.
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(SRA);
          c.close();
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof globalThis.fetch;
    const demux = fakeDemux();
    const { fs, args, evidence } = setup({ demux, pipeline: { fetch, requestFreshPlan: async () => PLAN, sleep: async () => {} } });
    const err = await demuxSraDownload(args).catch((e) => e);
    expect(err).toBeInstanceOf(OdpTransportError);
    expect(err.reason).toBe("proxy-unavailable");
    expect(err.message).toMatch(/Content-Length/);
    expect(calls).toBe(1);
    expect(demux.seen).toEqual([]);
    expect(evidence).toEqual([]);
    expect(fs.list("twain-pwa/runs/run_1/temp-sra")).toEqual([]);
  });

  it("a run that isn't in ODP fails as not-in-odp without a temp file left", async () => {
    const { fs, args } = setup({
      pipeline: { fetch: (async () => new Response("no", { status: 404 })) as typeof fetch, requestFreshPlan: async () => PLAN, sleep: async () => {} },
    });
    const err = await demuxSraDownload(args).catch((e) => e);
    expect(err.reason).toBe("not-in-odp");
    expect(err.message).toContain("SRR1.sra");
    expect(fs.list("twain-pwa/runs/run_1/temp-sra")).toEqual([]);
  });

  it("cancel mid-download rethrows AbortError and leaves no temp file", async () => {
    const controller = new AbortController();
    const { fs, args } = setup({
      pipeline: {
        fetch: (async () => {
          const body = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(SRA.slice(0, 10));
              controller.abort();
              c.error(new DOMException("aborted", "AbortError"));
            },
          });
          return new Response(body, { status: 200, headers: { "Content-Length": String(SRA.byteLength) } });
        }) as typeof fetch,
        requestFreshPlan: async () => PLAN,
        sleep: async () => {},
        signal: controller.signal,
      },
    });
    const err = await demuxSraDownload(args).catch((e) => e);
    expect(err).toBeInstanceOf(DOMException);
    expect(err.name).toBe("AbortError");
    expect(fs.list("twain-pwa/runs/run_1/temp-sra")).toEqual([]);
  });

  it("reports the attempt's raw download bytes and the file's Content-Length, then the switch to reading it back", async () => {
    const seen: Array<{ downloadBytes: number; containerBytes: number | null; downloading: boolean }> = [];
    const { args } = setup({
      onDownloadProgress: (p) => seen.push({ ...p }),
      demux: async (file, size, onChunk) => {
        onChunk(size);
        return fakeDemux()(file, size, () => {});
      },
    });
    await demuxSraDownload(args);
    expect(seen[0]).toEqual({ downloadBytes: 0, containerBytes: SRA.byteLength, downloading: true });
    expect(seen.filter((p) => p.downloading).at(-1)).toEqual({ downloadBytes: SRA.byteLength, containerBytes: SRA.byteLength, downloading: true });
    expect(seen.at(-1)).toEqual({ downloadBytes: SRA.byteLength, containerBytes: SRA.byteLength, downloading: false });
  });

  it("drops the download bytes back to zero when a corrupt read sends the file round again", async () => {
    const seen: number[] = [];
    let demuxCalls = 0;
    const { args } = setup({
      onDownloadProgress: (p) => seen.push(p.downloadBytes),
      demux: async (file, size, onChunk) => {
        demuxCalls += 1;
        if (demuxCalls === 1) throw Object.assign(new Error("corrupt: bad blob"), { name: "SraUnsupportedError" });
        return fakeDemux()(file, size, onChunk);
      },
    });
    await demuxSraDownload(args);
    const drop = seen.indexOf(0, seen.indexOf(SRA.byteLength));
    expect(drop).toBeGreaterThan(0);
    expect(seen.at(-1)).toBe(SRA.byteLength);
  });

  it("reports half-weight byte progress for the download and the demux read", async () => {
    let total = 0;
    const { args } = setup({ onBytes: (d) => (total += d) });
    await demuxSraDownload(args);
    expect(total).toBe(SRA.byteLength * 0.5);
  });
});

describe("odpFailureReason", () => {
  const plan = { url: "https://p/sra/SRR1", displayName: "SRR1.sra" };
  const http = (status: number) => new RemoteFetchError({ plan, failure: "http", status, detail: `HTTP ${status}`, retryable: false });
  it("classifies download and reader failures as fallback reasons", () => {
    expect(odpFailureReason(http(404))).toBe("not-in-odp");
    expect(odpFailureReason(http(502))).toBe("proxy-unavailable");
    expect(odpFailureReason(http(504))).toBe("proxy-unavailable");
    expect(odpFailureReason(new RemoteFetchError({ plan, failure: "network", detail: "network error", retryable: false }))).toBe("proxy-unavailable");
    // A truncated download is the file's problem, not the proxy's (spec story 7): `corrupt`.
    expect(odpFailureReason(new RemoteFetchError({ plan, failure: "size", detail: "short", retryable: false }))).toBe("corrupt");
    // A response without `Content-Length` means a broken proxy (it always forwards the bucket's).
    expect(odpFailureReason(new RemoteFetchError({ plan, failure: "no-length", detail: "x", retryable: false }))).toBe("proxy-unavailable");
    expect(odpFailureReason(http(400))).toBe("sra-error");
    expect(odpFailureReason(http(429))).toBe("sra-error");
    const sraErr = (code: string) => Object.assign(new Error(`${code}: x`), { name: "SraUnsupportedError" });
    for (const code of ["not-sra", "no-quality", "single-end", "unsupported-layout", "unsupported-codec", "corrupt", "io"]) {
      expect(odpFailureReason(sraErr(code))).toBe(code);
    }
    expect(odpFailureReason(sraErr("weird"))).toBe("sra-error");
    expect(odpFailureReason(new Error("boom"))).toBe("sra-error");
  });
});
