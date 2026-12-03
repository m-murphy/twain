/**
 * Fetches a small text file (a sample sheet) from a possibly presigned HTTPS link through the
 * same diagnostics path as the link check: CSP-blocked and expired links fail without a request,
 * and every failure comes back as a redacted `FetchDiagnosis`. UI-free; `fetch`, the CSP check and
 * the clock are injected.
 */
import { abortError, isAbortError } from "../abort";
import { diagnoseFetch, type CorsOutcome, type FetchDiagnosis, type NoCorsOutcome } from "./fetchDiagnosis";
import { probeNoCors, readErrorBody, type LinkCheckDeps } from "./linkCheck";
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
  | { ok: true; text: string }
  | { ok: false; diagnosis: FetchDiagnosis; tooLarge?: undefined }
  | { ok: false; tooLarge: true; diagnosis?: undefined };

export async function fetchRemoteText(
  target: RemoteTextTarget,
  deps: Omit<LinkCheckDeps, "soonWithinMs"> & { maxBytes?: number }
): Promise<RemoteTextResult> {
  const doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const now = (deps.now ?? Date.now)();
  const maxBytes = deps.maxBytes ?? DEFAULT_MAX_TEXT_BYTES;
  const fail = (outcome?: CorsOutcome, noCorsOutcome?: NoCorsOutcome): RemoteTextResult => ({
    ok: false,
    diagnosis: diagnoseFetch({
      url: target.url,
      subject: target.name,
      cspAllowed: deps.isAllowed(target.url),
      cspViolationObserved: deps.cspViolationObserved?.(target.url),
      now,
      outcome,
      noCorsOutcome,
    })!,
  });

  const { expiry } = inspectPresignedUrl(target.url);
  if (!deps.isAllowed(target.url) || expiryStatus(expiry, now) === "expired") return fail();
  if (deps.signal?.aborted) throw abortError();

  let res: Response;
  try {
    res = await doFetch(target.url, { method: "GET", mode: "cors", credentials: "omit", cache: "no-store", signal: deps.signal });
  } catch (err) {
    if (deps.signal?.aborted || isAbortError(err)) throw abortError();
    return fail({ kind: "error", error: err }, await probeNoCors(doFetch, target.url, deps.signal));
  }
  if (!res.ok) return fail({ kind: "response", status: res.status, body: await readErrorBody(res) });

  const declared = Number(res.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, tooLarge: true };
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > maxBytes) return { ok: false, tooLarge: true };
  return { ok: true, text: new TextDecoder().decode(bytes) };
}
