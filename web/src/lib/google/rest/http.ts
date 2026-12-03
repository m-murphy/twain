/**
 * The authenticated fetch every Google REST call goes through: stamps the bearer token, retries
 * 429/5xx/network failures with the shared bounded backoff, and maps failures to `GoogleApiError`.
 * Dependencies are injected so REST modules are testable in Node.
 */
import { abortError, isAbortError } from "../../abort";
import { RemoteFetchError, retryTransient, type RetryDeps } from "../../remote/fetchPipeline";
import { GoogleApiError, googleNetworkError, mapGoogleHttpError } from "../errors";

/** What every REST function takes: an injected `fetch` and token getter. */
export interface GoogleRestDeps {
  fetch: typeof fetch;
  /** Usually `() => googleSession.getAccessToken({ minValiditySeconds: 60 })`. */
  getToken(): Promise<string>;
  /** Backoff hooks; tests pass a no-op sleep. */
  retry?: Omit<RetryDeps, "signal">;
}

export interface GoogleRequestInit extends RequestInit {
  /** Short verb phrase for error messages, e.g. "read the spreadsheet". */
  what: string;
  /** Don't retry 5xx or network failures (429 still retries): for non-idempotent calls that recover themselves. */
  noRetry?: boolean;
}

export type GoogleFetch = (url: string, init: GoogleRequestInit) => Promise<Response>;

export const DRIVE_API = "https://www.googleapis.com/drive/v3";
export const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
export const SHEETS_API = "https://sheets.googleapis.com/v4";

export function createGoogleFetch(deps: GoogleRestDeps): GoogleFetch {
  return async (url, { what, headers, signal, noRetry = false, ...init }) => {
    const token = await deps.getToken();
    const plan = { url, displayName: what };
    try {
      return await retryTransient(
        async () => {
          let res: Response;
          try {
            const merged = new Headers(headers);
            merged.set("Authorization", `Bearer ${token}`);
            res = await deps.fetch(url, { ...init, headers: merged, signal });
          } catch (err) {
            if (signal?.aborted || isAbortError(err)) throw abortError();
            throw new RemoteFetchError({ plan, failure: "network", detail: "network error", retryable: !noRetry });
          }
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            const retryable = res.status === 429 || (res.status >= 500 && !noRetry);
            throw new RemoteFetchError({ plan, failure: "http", status: res.status, detail: `HTTP ${res.status}`, retryable });
          }
          return res;
        },
        { ...deps.retry, signal: signal ?? undefined }
      );
    } catch (err) {
      if (err instanceof RemoteFetchError) {
        throw err.status === null ? googleNetworkError(what) : mapGoogleHttpError(err.status, what);
      }
      throw err;
    }
  };
}

/** Parses a JSON body, mapping a malformed one to a `server` error. */
export async function readGoogleJson(res: Response, what: string): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    throw new GoogleApiError({ kind: "server", status: res.status, message: `Couldn't ${what}: Google returned an unreadable response.` });
  }
}
