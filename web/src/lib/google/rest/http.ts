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
  /** In the app, from `googleRestDeps` in `../restDeps.ts`. */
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

const RATE_LIMIT_403 = "HTTP 403 (rate limit)";
/** The 403 reasons that mean "slow down", not "no access" (Drive and Sheets). */
const RATE_LIMIT_REASONS = new Set(["userRateLimitExceeded", "rateLimitExceeded"]);

/** Whether a 403's JSON error body names a rate limit (`error.errors[].reason`). Never throws. */
async function isRateLimit403(res: Response): Promise<boolean> {
  try {
    const body: unknown = await res.clone().json();
    const error: unknown = body && typeof body === "object" ? Reflect.get(body, "error") : undefined;
    const errors: unknown = error && typeof error === "object" ? Reflect.get(error, "errors") : undefined;
    if (!Array.isArray(errors)) return false;
    return errors.some((e: unknown) => {
      const reason: unknown = e && typeof e === "object" ? Reflect.get(e, "reason") : undefined;
      return typeof reason === "string" && RATE_LIMIT_REASONS.has(reason);
    });
  } catch {
    return false;
  }
}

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
            // Google reports some rate limits as 403: read the reason before dropping the body.
            const rateLimited = res.status === 403 ? await isRateLimit403(res) : false;
            await res.body?.cancel().catch(() => {});
            const retryable = res.status === 429 || rateLimited || (res.status >= 500 && !noRetry);
            throw new RemoteFetchError({
              plan,
              failure: "http",
              status: res.status,
              detail: rateLimited ? RATE_LIMIT_403 : `HTTP ${res.status}`,
              retryable,
            });
          }
          return res;
        },
        { ...deps.retry, signal: signal ?? undefined }
      );
    } catch (err) {
      if (err instanceof RemoteFetchError) {
        if (err.status === null) throw googleNetworkError(what);
        throw mapGoogleHttpError(err.status, what, err.detail.startsWith(RATE_LIMIT_403) ? "rate_limited" : undefined);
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
