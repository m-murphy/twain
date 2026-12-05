/**
 * Provider-agnostic remote download pipeline (FASTQ mates, and ODP `.sra` files), run inside the
 * worker. It receives fetch plans only and imports no provider code. Responsibilities: a 256 KiB
 * `Range` probe, streamed download into an OPFS temp file, bounded retries with a fresh plan per retry, size and MD5 verification,
 * `AbortSignal` cancellation, sanitised errors, and temp-file deletion.
 */
import { abortableSleep, abortError, isAbortError } from "../abort";
import { Md5 } from "./md5";
import { isCredentialError, scrubUrls, stripQuery, type FetchPlan, type MateVerification } from "./fetchPlan";

export const PROBE_BYTES = 256 * 1024;
export const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 8000;

/** One open temp file. `close()` returns the finished file for demux. */
export interface TempFileSink {
  write(chunk: Uint8Array): void | Promise<void>;
  close(): Promise<Blob>;
  /** Releases the file without finishing it (before a retry, delete, or abort). */
  abort?(): void | Promise<void>;
}

/** One OPFS temp download slot (a FASTQ mate's, or an ODP `.sra`'s). `open()` (re)starts it at byte 0. */
export interface TempFileWriter {
  open(): Promise<TempFileSink>;
  delete(): Promise<void>;
}

export interface PipelineDeps {
  fetch: typeof fetch;
  signal?: AbortSignal;
  /** Asks the runner for a fresh plan before a retry (the previous one may have expired). */
  requestFreshPlan: () => Promise<FetchPlan>;
  /** Byte progress; negative when a failed attempt's bytes are discarded. */
  onBytes?: (delta: number) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

/** `no-length`: a response that had to declare its `Content-Length` (`verifyContentLength`) didn't. */
export type RemoteFetchFailure = "http" | "network" | "size" | "md5" | "no-length";

/** A sanitised download failure: display name, status and query-free URL only. Never headers. */
export class RemoteFetchError extends Error {
  readonly displayName: string;
  readonly status: number | null;
  readonly url: string;
  readonly failure: RemoteFetchFailure;
  readonly retryable: boolean;
  /** Sanitised reason without the display name or URL, e.g. `HTTP 503`. */
  readonly detail: string;
  attempts: number;

  constructor(args: {
    plan: FetchPlan;
    failure: RemoteFetchFailure;
    detail: string;
    status?: number | null;
    retryable: boolean;
    attempts?: number;
  }) {
    const url = stripQuery(args.plan.url);
    super(`${args.plan.displayName}: ${scrubUrls(args.detail)} (${url})`);
    this.name = "RemoteFetchError";
    this.displayName = args.plan.displayName;
    this.status = args.status ?? null;
    this.url = url;
    this.failure = args.failure;
    this.retryable = args.retryable;
    this.detail = scrubUrls(args.detail);
    this.attempts = args.attempts ?? 1;
  }
}

function isAbort(err: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || isAbortError(err);
}

export function backoffMs(attempt: number, random: () => number): number {
  const ceiling = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (attempt - 1));
  return Math.round(ceiling * (0.5 + random() * 0.5));
}

function httpError(plan: FetchPlan, status: number): RemoteFetchError {
  const retryable = status === 429 || status >= 500;
  return new RemoteFetchError({ plan, failure: "http", status, detail: `HTTP ${status}`, retryable });
}

async function openResponse(plan: FetchPlan, deps: PipelineDeps, extraHeaders?: Record<string, string>): Promise<Response> {
  if (deps.signal?.aborted) throw abortError();
  let res: Response;
  try {
    res = await deps.fetch(plan.url, {
      method: "GET",
      headers: { ...(plan.headers ?? {}), ...(extraHeaders ?? {}) },
      // FASTQs are read once and can be gigabytes: keep them out of the browser's HTTP disk cache.
      cache: "no-store",
      // Storage hosts never learn which twain page fetched a file. Set per request: a page-wide
      // no-referrer policy would break Google Picker API keys restricted by HTTP referrer.
      referrerPolicy: "no-referrer",
      signal: deps.signal,
    });
  } catch (err) {
    if (isAbort(err, deps.signal)) throw abortError();
    const detail = err instanceof Error ? `network error (${err.message})` : "network error";
    throw new RemoteFetchError({ plan, failure: "network", detail, retryable: true });
  }
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    throw httpError(plan, res.status);
  }
  return res;
}

/** Backoff hooks for `retryTransient`; tests inject them to avoid real delays. */
export interface RetryDeps {
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

/**
 * The one bounded-retry policy for remote fetches (downloads and presign requests alike): runs
 * `attempt` up to `MAX_ATTEMPTS` times while it throws a retryable `RemoteFetchError`, with jittered
 * exponential backoff between tries. Anything else, including an abort, is rethrown at once.
 */
export async function retryTransient<T>(attempt: (n: number) => Promise<T>, deps: RetryDeps = {}): Promise<T> {
  const sleep = deps.sleep ?? abortableSleep;
  const random = deps.random ?? Math.random;
  for (let n = 1; ; n++) {
    try {
      return await attempt(n);
    } catch (err) {
      if (isAbort(err, deps.signal)) throw abortError();
      if (!(err instanceof RemoteFetchError)) throw err;
      err.attempts = n;
      if (!err.retryable) throw err;
      if (n >= MAX_ATTEMPTS) {
        throw new RemoteFetchError({
          plan: { url: err.url, displayName: err.displayName },
          failure: err.failure,
          status: err.status,
          detail: `${err.detail}; gave up after ${n} attempts`,
          retryable: false,
          attempts: n,
        });
      }
      await sleep(backoffMs(n, random), deps.signal);
    }
  }
}

/**
 * Asks for a fresh plan before a retry. A failure that isn't a credential problem or an abort
 * (the main thread has already retried transient presign errors) ends this mate's download as a
 * sanitised, non-retryable `RemoteFetchError`, so it fails only its sample.
 */
async function freshPlanFor(previous: FetchPlan, deps: PipelineDeps): Promise<FetchPlan> {
  try {
    return await deps.requestFreshPlan();
  } catch (err) {
    if (isAbort(err, deps.signal)) throw abortError();
    if (isCredentialError(err) || err instanceof RemoteFetchError) throw err;
    const reason = err instanceof Error ? err.message : String(err);
    throw new RemoteFetchError({
      plan: previous,
      failure: "http",
      detail: `could not refresh the download link (${reason})`,
      retryable: false,
    });
  }
}

/**
 * Runs `attempt` under `retryTransient`, fetching a fresh plan before each retry. `afterFailedAttempt`
 * runs after every attempt that throws, before any backoff or retry.
 */
async function withRetries<T>(
  first: FetchPlan,
  deps: PipelineDeps,
  attempt: (plan: FetchPlan) => Promise<T>,
  afterFailedAttempt?: () => Promise<void>
): Promise<T> {
  let plan = first;
  return retryTransient(async (n) => {
    if (n > 1) {
      const fresh = await freshPlanFor(plan, deps);
      plan = { ...fresh, expected: fresh.expected ?? first.expected };
    }
    try {
      return await attempt(plan);
    } catch (err) {
      await afterFailedAttempt?.();
      throw err;
    }
  }, deps);
}

/** Reads the first 256 KiB of a remote FASTQ with a `Range` request. */
export async function probeRemoteFastq(plan: FetchPlan, deps: PipelineDeps): Promise<Uint8Array> {
  return withRetries(plan, deps, async (p) => {
    const res = await openResponse(p, deps, { Range: `bytes=0-${PROBE_BYTES - 1}` });
    const out = new Uint8Array(PROBE_BYTES);
    let len = 0;
    if (!res.body) {
      const buf = new Uint8Array(await res.arrayBuffer());
      return buf.slice(0, PROBE_BYTES);
    }
    const reader = res.body.getReader();
    try {
      while (len < PROBE_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        const take = Math.min(value.byteLength, PROBE_BYTES - len);
        out.set(value.subarray(0, take), len);
        len += take;
      }
    } catch (err) {
      if (isAbort(err, deps.signal)) throw abortError();
      throw new RemoteFetchError({ plan: p, failure: "network", detail: "connection lost", retryable: true });
    } finally {
      // A server that ignored `Range` would otherwise keep streaming the whole file.
      void reader.cancel().catch(() => {});
    }
    return out.slice(0, len);
  });
}

/**
 * Streams a remote file into its temp file, verifying size (and MD5 when `expected.md5` is set;
 * see `DownloadOptions` for container files, which have neither up front).
 * On failure or abort the temp file is deleted before the error propagates; on success the caller
 * owns the file and must delete it (see `withRemoteTempFastqs`).
 */
export interface DownloadOptions {
  /** Hash every download while it streams, not only when the plan expects an MD5 (a container file). */
  alwaysMd5?: boolean;
  /**
   * Check the bytes received against the response's `Content-Length` (when the plan expects no size).
   * A response without one fails at once (`no-length`); a mismatch is a `size` failure that isn't
   * retried here (the caller decides: the `.sra` path downloads a corrupt file once more); a match
   * makes `bytesVerified` true.
   */
  verifyContentLength?: boolean;
  /** Called on each attempt once the response arrives, with its declared body length (`null` when none). */
  onContentLength?: (bytes: number | null) => void;
}

/** The response's declared body length, when it states one for the raw (unencoded) bytes. */
function declaredLength(res: Response): number | null {
  if (res.headers.get("Content-Encoding")) return null;
  const raw = res.headers.get("Content-Length");
  if (raw === null || !/^\d+$/.test(raw.trim())) return null;
  return Number(raw);
}

export async function downloadRemoteFile(
  plan: FetchPlan,
  writer: TempFileWriter,
  deps: PipelineDeps,
  opts: DownloadOptions = {}
): Promise<{ file: Blob; verification: MateVerification }> {
  // A failed attempt's file is deleted before any retry, so a corrupt or partial download never
  // sits in OPFS through the backoff.
  const deleteFailedAttempt = () => writer.delete().catch(() => {});
  try {
    return await withRetries(plan, deps, async (p) => {
      const expectedMd5 = p.expected?.md5?.toLowerCase();
      const md5 = expectedMd5 || opts.alwaysMd5 ? new Md5() : null;
      let bytes = 0;
      let contentLength: number | null = null;
      const sink = await writer.open();
      let file: Blob;
      try {
        const res = await openResponse(p, deps);
        opts.onContentLength?.(declaredLength(res));
        if (opts.verifyContentLength) {
          contentLength = declaredLength(res);
          if (contentLength === null) {
            void res.body?.cancel().catch(() => {});
            throw new RemoteFetchError({ plan: p, failure: "no-length", detail: "the response has no Content-Length", retryable: false });
          }
        }
        const write = async (chunk: Uint8Array) => {
          if (chunk.byteLength === 0) return;
          await sink.write(chunk);
          md5?.update(chunk);
          bytes += chunk.byteLength;
          deps.onBytes?.(chunk.byteLength);
        };
        if (res.body) {
          const reader = res.body.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              await write(value);
            }
          } catch (err) {
            void reader.cancel().catch(() => {});
            if (isAbort(err, deps.signal)) throw abortError();
            throw new RemoteFetchError({ plan: p, failure: "network", detail: "connection lost mid-download", retryable: true });
          }
        } else {
          await write(new Uint8Array(await res.arrayBuffer()));
        }
        file = await sink.close();
      } catch (err) {
        deps.onBytes?.(-bytes);
        await Promise.resolve(sink.abort?.()).catch(() => {});
        throw err;
      }

      const expectedBytes = p.expected?.bytes;
      if (typeof expectedBytes === "number" && expectedBytes > 0 && bytes !== expectedBytes) {
        deps.onBytes?.(-bytes);
        throw new RemoteFetchError({
          plan: p,
          failure: "size",
          detail: `downloaded ${bytes} bytes, expected ${expectedBytes} bytes`,
          retryable: true,
        });
      }
      if (contentLength !== null && bytes !== contentLength) {
        deps.onBytes?.(-bytes);
        throw new RemoteFetchError({
          plan: p,
          failure: "size",
          detail: `downloaded ${bytes} bytes, Content-Length ${contentLength} bytes`,
          retryable: false,
        });
      }
      const digest = md5?.digestHex();
      if (expectedMd5 && digest !== expectedMd5) {
        deps.onBytes?.(-bytes);
        throw new RemoteFetchError({
          plan: p,
          failure: "md5",
          detail: `MD5 mismatch (got ${digest}, expected ${expectedMd5})`,
          retryable: true,
        });
      }
      const verification: MateVerification = {
        bytes,
        bytesVerified: (typeof expectedBytes === "number" && expectedBytes > 0) || contentLength !== null,
        md5Verified: Boolean(expectedMd5),
      };
      if (digest) verification.md5 = digest;
      return { file, verification };
    }, deleteFailedAttempt);
  } catch (err) {
    await writer.delete().catch(() => {});
    throw err;
  }
}

export interface RemoteMate {
  plan: FetchPlan;
  writer: TempFileWriter;
  requestFreshPlan: () => Promise<FetchPlan>;
}

/**
 * Downloads every mate in parallel, hands the files to `use`, and deletes all temp files in
 * `finally`, whatever the outcome. One mate failing aborts the others.
 */
export async function withRemoteTempFastqs<T>(
  mates: readonly RemoteMate[],
  deps: Omit<PipelineDeps, "requestFreshPlan">,
  use: (files: Blob[], verifications: MateVerification[]) => Promise<T>
): Promise<T> {
  const local = new AbortController();
  const onOuterAbort = () => local.abort();
  if (deps.signal?.aborted) local.abort();
  deps.signal?.addEventListener("abort", onOuterAbort, { once: true });
  try {
    const results = await Promise.all(
      mates.map((m) =>
        downloadRemoteFile(m.plan, m.writer, { ...deps, signal: local.signal, requestFreshPlan: m.requestFreshPlan }).catch(
          (err) => {
            local.abort();
            throw err;
          }
        )
      )
    ).catch(async (err) => {
      // Promise.all rejects on the first failure; report the root cause, not a sibling's abort.
      if (deps.signal?.aborted) throw abortError();
      throw err;
    });
    return await use(
      results.map((r) => r.file),
      results.map((r) => r.verification)
    );
  } finally {
    deps.signal?.removeEventListener("abort", onOuterAbort);
    await Promise.all(mates.map((m) => m.writer.delete().catch(() => {})));
  }
}
