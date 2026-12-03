/**
 * Fetches a small text file (a sample sheet) from a possibly presigned HTTPS link through the
 * same diagnostics path as the link check: CSP-blocked and expired links fail without a request,
 * and every failure comes back as a redacted `FetchDiagnosis`. UI-free; `fetch`, the CSP check and
 * the clock are injected.
 */
import { abortError, isAbortError } from "../abort";
import { diagnoseFailure, type CorsOutcome, type FetchDiagnosis, type NoCorsOutcome } from "./fetchDiagnosis";
import { probeNoCors, readErrorBody, type CloudFetchDeps } from "./probe";
import { expiryStatus, inspectPresignedUrl } from "./presignedUrl";

/** Sample sheets are small; anything bigger is almost certainly the wrong link. */
export const DEFAULT_MAX_TEXT_BYTES = 5 * 1024 * 1024;

export interface RemoteTextTarget {
  /** The signed URL. Never returned or logged. */
  url: string;
  /** File name used in diagnosis text. */
  name: string;
}

export type RemoteTextResult =
  | { kind: "ok"; text: string }
  | { kind: "failed"; diagnosis: FetchDiagnosis }
  /** Bigger than `maxBytes`, so not a sample sheet. */
  | { kind: "too-large" };

export interface RemoteTextDeps extends CloudFetchDeps {
  /** Defaults to `DEFAULT_MAX_TEXT_BYTES`. */
  maxBytes?: number;
}

export async function fetchRemoteText(target: RemoteTextTarget, deps: RemoteTextDeps): Promise<RemoteTextResult> {
  const doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const now = (deps.now ?? Date.now)();
  const maxBytes = deps.maxBytes ?? DEFAULT_MAX_TEXT_BYTES;
  const fail = (outcome?: CorsOutcome, noCorsOutcome?: NoCorsOutcome): RemoteTextResult => ({
    kind: "failed",
    diagnosis: diagnoseFailure({
      url: target.url,
      subject: target.name,
      cspAllowed: deps.isAllowed(target.url),
      cspViolationObserved: deps.cspViolationObserved?.(target.url),
      now,
      outcome,
      noCorsOutcome,
    }),
  });

  const { expiry } = inspectPresignedUrl(target.url);
  if (!deps.isAllowed(target.url) || expiryStatus(expiry, now) === "expired") return fail();
  if (deps.signal?.aborted) throw abortError();

  let res: Response;
  try {
    res = await doFetch(target.url, { method: "GET", mode: "cors", credentials: "omit", cache: "no-store", signal: deps.signal });
  } catch (err) {
    if (deps.signal?.aborted || isAbortError(err)) throw abortError();
    return fail({ kind: "error", error: err }, await probeNoCors({ fetch: doFetch, url: target.url, signal: deps.signal }));
  }
  if (!res.ok) return fail({ kind: "response", status: res.status, body: await readErrorBody(res) });

  const declared = Number(res.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return { kind: "too-large" };
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > maxBytes) return { kind: "too-large" };
  return { kind: "ok", text: new TextDecoder().decode(bytes) };
}
