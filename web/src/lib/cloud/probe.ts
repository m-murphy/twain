/**
 * Small HTTP helpers shared by the link check, the sample-sheet fetch, presigned PUT and the S3
 * connection test: reading a provider error body, and the `no-cors` reachability follow-up that
 * tells a CORS block apart from a network failure. UI-free; `fetch` is injected.
 */
import { abortError, isAbortError } from "../abort";
import type { NoCorsOutcome } from "./fetchDiagnosis";

/** One request's target: the injected `fetch`, the URL (possibly signed; never logged) and the caller's signal. */
export interface ProbeTarget {
  fetch: typeof fetch;
  url: string;
  signal?: AbortSignal;
}

/** What a browser-to-bucket request needs injected: `fetch`, the CSP check, the clock and a signal. */
export interface CloudFetchDeps {
  fetch?: typeof fetch;
  /** Whether the deployed CSP allows the URL (normally `isOriginAllowed`). */
  isAllowed: (url: string) => boolean;
  /** Whether a `securitypolicyviolation` was seen for the URL. */
  cspViolationObserved?: (url: string) => boolean;
  now?: () => number;
  signal?: AbortSignal;
}

const MAX_ERROR_BODY_CHARS = 16 * 1024;

/** The response body as text (S3/GCS send an XML `<Error>`), capped; `undefined` when unreadable. */
export async function readErrorBody(res: Response): Promise<string | undefined> {
  try {
    return (await res.text()).slice(0, MAX_ERROR_BODY_CHARS);
  } catch {
    return undefined;
  }
}

export interface NoCorsProbe extends ProbeTarget {
  /** `GET` (default) asks for one byte with a `Range` header; `HEAD` sends no range. */
  method?: "GET" | "HEAD";
  /** Message of the abort error thrown when `signal` fires. */
  cancelMessage?: string;
}

/**
 * The `no-cors` follow-up to a CORS-mode request that threw: an opaque response means the host is
 * reachable (so CORS blocked the first request), a thrown error means it isn't. Any body the server
 * sends anyway is aborted once the response arrives.
 */
export async function probeNoCors(probe: NoCorsProbe): Promise<NoCorsOutcome> {
  const { signal, method = "GET" } = probe;
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await probe.fetch(probe.url, {
      method,
      mode: "no-cors",
      credentials: "omit",
      cache: "no-store",
      ...(method === "GET" ? { headers: { Range: "bytes=0-0" } } : {}),
      signal: ctl.signal,
    });
    return "opaque";
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw abortError(probe.cancelMessage);
    return "error";
  } finally {
    ctl.abort();
    signal?.removeEventListener("abort", onAbort);
  }
}
