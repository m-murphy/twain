/**
 * One PUT to a presigned URL, with a pre-flight check (CSP allowlist, encoded expiry) that sends no
 * request, and every failure turned into a fetch diagnosis. UI-free; `fetch`, the CSP check and the
 * clock are injected. Never returns or throws text that contains the URL's query string.
 */
import { abortError, isAbortError } from "../abort";
import { diagnoseFetch, type CorsOutcome, type FetchDiagnosis, type NoCorsOutcome } from "./fetchDiagnosis";
import type { TransferOutcome } from "./transferSession";

export interface PresignedPutDeps {
  fetch?: typeof fetch;
  /** Whether the deployed CSP allows the URL (normally `isOriginAllowed`). */
  isAllowed: (url: string) => boolean;
  now?: () => number;
  signal?: AbortSignal;
}

const MAX_ERROR_BODY_CHARS = 16 * 1024;

/** A diagnosis when the upload can't be attempted (CSP-blocked or already expired), else `null`. */
export function preflightPutUrl(url: string, subject: string, deps: Pick<PresignedPutDeps, "isAllowed" | "now">): FetchDiagnosis | null {
  const diagnosis = diagnoseFetch({ url, subject, cspAllowed: deps.isAllowed(url), now: (deps.now ?? Date.now)() });
  return diagnosis && (diagnosis.code === "csp-blocked" || diagnosis.code === "expired") ? diagnosis : null;
}

async function readBody(res: Response): Promise<string | undefined> {
  try {
    return (await res.text()).slice(0, MAX_ERROR_BODY_CHARS);
  } catch {
    return undefined;
  }
}

/** `no-cors` HEAD to the same URL: an opaque answer means the host is reachable, so CORS blocked the PUT. */
async function probeNoCors(doFetch: typeof fetch, url: string, signal?: AbortSignal): Promise<NoCorsOutcome> {
  try {
    await doFetch(url, { method: "HEAD", mode: "no-cors", credentials: "omit", cache: "no-store", signal });
    return "opaque";
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw abortError("Export cancelled");
    return "error";
  }
}

export interface PutOptions {
  /** File name used in diagnosis text. */
  subject: string;
  /** Content-Type to send; "" or undefined sends none. */
  contentType?: string;
}

/**
 * PUTs `body` to `url`. When a Content-Type was sent and the store answers `SignatureDoesNotMatch`,
 * the URL was signed without one (SigV2/GCS V2 sign it), so the PUT is retried once without it.
 */
export async function putToPresignedUrl(url: string, body: Blob, opts: PutOptions, deps: PresignedPutDeps): Promise<TransferOutcome> {
  const doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const now = deps.now ?? Date.now;
  const blocked = preflightPutUrl(url, opts.subject, deps);
  if (blocked) return { ok: false, error: blocked.message, diagnosis: blocked };

  const diagnose = (outcome: CorsOutcome, noCorsOutcome?: NoCorsOutcome): TransferOutcome => {
    const diagnosis = diagnoseFetch({ url, subject: opts.subject, cspAllowed: true, now: now(), outcome, noCorsOutcome });
    return diagnosis
      ? { ok: false, error: diagnosis.message, diagnosis }
      : { ok: false, error: `${opts.subject}: upload failed` };
  };

  let contentType = opts.contentType || undefined;
  for (;;) {
    if (deps.signal?.aborted) throw abortError("Export cancelled");
    let res: Response;
    try {
      res = await doFetch(url, {
        method: "PUT",
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        body,
        headers: contentType ? { "Content-Type": contentType } : {},
        signal: deps.signal,
      });
    } catch (err) {
      if (deps.signal?.aborted || isAbortError(err)) throw abortError("Export cancelled");
      return diagnose({ kind: "error", error: err }, await probeNoCors(doFetch, url, deps.signal));
    }
    if (res.ok) {
      try {
        await res.body?.cancel();
      } catch {
        // Nothing to discard.
      }
      return { ok: true, bytes: body.size };
    }
    const text = await readBody(res);
    if (contentType && res.status === 403 && text?.includes("SignatureDoesNotMatch")) {
      contentType = undefined;
      continue;
    }
    return diagnose({ kind: "response", status: res.status, body: text });
  }
}
