/**
 * One PUT to a presigned URL, with a pre-flight check (CSP allowlist, encoded expiry) that sends no
 * request, and every failure turned into a fetch diagnosis. UI-free; `fetch`, the CSP check and the
 * clock are injected. Never returns or throws text that contains the URL's query string.
 */
import { abortError, isAbortError } from "../abort";
import { diagnoseFailure, type CorsOutcome, type FetchDiagnosis, type NoCorsOutcome } from "./fetchDiagnosis";
import { probeNoCors, readErrorBody } from "./probe";
import type { TransferOutcome } from "./transferSession";

export interface PresignedPutDeps {
  fetch?: typeof fetch;
  /** Whether the deployed CSP allows the URL (normally `isOriginAllowed`). */
  isAllowed: (url: string) => boolean;
  now?: () => number;
  signal?: AbortSignal;
}

/** A diagnosis when the upload can't be attempted (CSP-blocked or already expired), else `null`. */
export function preflightPutUrl(url: string, subject: string, deps: Pick<PresignedPutDeps, "isAllowed" | "now">): FetchDiagnosis | null {
  const diagnosis = diagnoseFailure({ url, subject, cspAllowed: deps.isAllowed(url), now: (deps.now ?? Date.now)() });
  return diagnosis.code === "csp-blocked" || diagnosis.code === "expired" ? diagnosis : null;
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
    const diagnosis = diagnoseFailure({ url, subject: opts.subject, cspAllowed: true, now: now(), outcome, noCorsOutcome });
    return { ok: false, error: diagnosis.message, diagnosis };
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
      // A `no-cors` HEAD to the same URL: an opaque answer means the host is reachable, so CORS blocked the PUT.
      const noCors = await probeNoCors({ fetch: doFetch, url, signal: deps.signal, method: "HEAD", cancelMessage: "Export cancelled" });
      return diagnose({ kind: "error", error: err }, noCors);
    }
    if (res.ok) {
      try {
        await res.body?.cancel();
      } catch {
        // Nothing to discard.
      }
      return { ok: true, bytes: body.size };
    }
    const text = await readErrorBody(res);
    if (contentType && res.status === 403 && text?.includes("SignatureDoesNotMatch")) {
      contentType = undefined;
      continue;
    }
    return diagnose({ kind: "response", status: res.status, body: text });
  }
}
