/**
 * Link check: a one-byte ranged GET per link, run with bounded concurrency. Reports total size
 * (from `Content-Range` when exposed), the expiry the URL encodes, and a fetch diagnosis for every
 * failure. CSP-blocked and already-expired links are flagged without sending a request. UI-free;
 * `fetch`, the CSP check and the clock are injected.
 */
import { abortError, isAbortError } from "../abort";
import { diagnoseFetch, type CorsOutcome, type FetchDiagnosis, type NoCorsOutcome } from "./fetchDiagnosis";
import { expiryStatus, inspectPresignedUrl, type ExpiryStatus } from "./presignedUrl";

export interface LinkCheckTarget {
  id: string;
  /** The signed URL. Never returned or logged. */
  url: string;
  /** File name used in diagnosis text. */
  name: string;
}

export interface LinkCheckResult {
  id: string;
  /** Total object size, or `null` when the server doesn't expose it. */
  size: number | null;
  expiry?: number;
  expiryStatus: ExpiryStatus;
  /** `null` when the link is readable. */
  diagnosis: FetchDiagnosis | null;
}

export interface LinkCheckDeps {
  fetch?: typeof fetch;
  /** Whether the deployed CSP allows the URL (normally `isOriginAllowed`). */
  isAllowed: (url: string) => boolean;
  /** Whether a `securitypolicyviolation` was seen for the URL. */
  cspViolationObserved?: (url: string) => boolean;
  now?: () => number;
  /** "Expires soon" horizon; see `expiryStatus`. */
  soonWithinMs?: number;
  signal?: AbortSignal;
}

export const DEFAULT_LINK_CHECK_CONCURRENCY = 6;
const MAX_ERROR_BODY_CHARS = 16 * 1024;

/** Total length from a `Content-Range` such as `bytes 0-0/12345`; `null` when absent or unknown. */
export function parseContentRangeTotal(header: string | null): number | null {
  const m = header ? /^bytes\s+(?:\d+-\d+|\*)\/(\d+)\s*$/i.exec(header) : null;
  return m ? Number(m[1]) : null;
}

function sizeOf(res: Response): number | null {
  const total = parseContentRangeTotal(res.headers.get("Content-Range"));
  if (total !== null) return total;
  if (res.status === 200) {
    const len = res.headers.get("Content-Length");
    if (len && /^\d+$/.test(len)) return Number(len);
  }
  return null;
}

export async function readErrorBody(res: Response): Promise<string | undefined> {
  try {
    return (await res.text()).slice(0, MAX_ERROR_BODY_CHARS);
  } catch {
    return undefined;
  }
}

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Already consumed or closed.
  }
}

/** The `no-cors` follow-up: an opaque response means the host is reachable. */
export async function probeNoCors(doFetch: typeof fetch, url: string, signal?: AbortSignal): Promise<NoCorsOutcome> {
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await doFetch(url, { method: "GET", mode: "no-cors", credentials: "omit", cache: "no-store", headers: { Range: "bytes=0-0" }, signal: ctl.signal });
    return "opaque";
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw abortError();
    return "error";
  } finally {
    // Stop any body the server sends despite the range.
    ctl.abort();
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function checkLink(target: LinkCheckTarget, deps: LinkCheckDeps): Promise<LinkCheckResult> {
  const doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const now = (deps.now ?? Date.now)();
  const { expiry } = inspectPresignedUrl(target.url);
  const status = expiryStatus(expiry, now, { soonWithinMs: deps.soonWithinMs });
  const base = { id: target.id, size: null, expiryStatus: status, ...(expiry !== undefined ? { expiry } : {}) };
  const diagnose = (outcome?: CorsOutcome, noCorsOutcome?: NoCorsOutcome) =>
    diagnoseFetch({
      url: target.url,
      subject: target.name,
      cspAllowed: deps.isAllowed(target.url),
      cspViolationObserved: deps.cspViolationObserved?.(target.url),
      now,
      outcome,
      noCorsOutcome,
    });

  // Fail fast, with no request: CSP would block it, or the link has already expired.
  if (!deps.isAllowed(target.url) || status === "expired") return { ...base, diagnosis: diagnose() };
  if (deps.signal?.aborted) throw abortError();

  let res: Response;
  try {
    res = await doFetch(target.url, {
      method: "GET",
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
      headers: { Range: "bytes=0-0" },
      signal: deps.signal,
    });
  } catch (err) {
    if (deps.signal?.aborted || isAbortError(err)) throw abortError();
    const noCors = await probeNoCors(doFetch, target.url, deps.signal);
    return { ...base, diagnosis: diagnose({ kind: "error", error: err }, noCors) };
  }

  if (res.ok || res.status === 416) {
    const size = sizeOf(res);
    await discard(res);
    // 416 only means "reachable" for an empty object; otherwise diagnose it like any other status.
    if (res.status !== 416 || size === 0) return { ...base, size, diagnosis: null };
    return { ...base, size, diagnosis: diagnose({ kind: "response", status: res.status }) };
  }
  const body = await readErrorBody(res);
  return { ...base, diagnosis: diagnose({ kind: "response", status: res.status, body }) };
}

/** Checks every link, at most `concurrency` at a time. Results come back in input order. */
export async function checkLinks(
  targets: readonly LinkCheckTarget[],
  deps: LinkCheckDeps & { concurrency?: number; onResult?: (result: LinkCheckResult) => void }
): Promise<LinkCheckResult[]> {
  const results: LinkCheckResult[] = new Array(targets.length);
  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const i = next++;
      const result = await checkLink(targets[i]!, deps);
      results[i] = result;
      deps.onResult?.(result);
    }
  };
  const width = Math.max(1, Math.min(deps.concurrency ?? DEFAULT_LINK_CHECK_CONCURRENCY, targets.length));
  await Promise.all(Array.from({ length: width }, worker));
  return results;
}
