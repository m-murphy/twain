/**
 * "Test connection" and S3 failure diagnosis for the Connect card and the bucket browser.
 *
 * Turns an `S3Error` (or any thrown error) into the shared `FetchDiagnosis` the Cloud storage UI
 * renders with `DiagnosisSummary`. The client already refuses endpoints outside the deployed CSP
 * before sending anything; a failed fetch with no response is split into CORS (host reachable via
 * an unsigned `no-cors` probe of the endpoint origin) or network. Every string is secret-free.
 */
import { abortError, isAbortError } from "../abort";
import { diagnoseFetch, type FetchDiagnosis, type FetchDiagnosisCode } from "../cloud/fetchDiagnosis";
import type { StorageProvider } from "../cloud/presignedUrl";
import { S3Error, type S3Client } from "./client";
import { requestTarget, resolveConnection, type S3Connection, type S3ProviderId } from "./providers";

export interface S3DiagnosisContext {
  connection: S3Connection;
  /** For the `no-cors` reachability probe. */
  fetch: typeof fetch;
  signal?: AbortSignal;
}

export type ConnectionTestResult = { ok: true } | { ok: false; diagnosis: FetchDiagnosis };

const STORAGE_PROVIDER: Record<S3ProviderId, StorageProvider> = {
  aws: "aws",
  r2: "r2",
  gcs: "gcs",
  minio: "custom",
  custom: "custom",
};

const TITLES: Record<FetchDiagnosisCode, string> = {
  "csp-blocked": "Blocked by twain's security policy",
  "cors-blocked": "Blocked by the bucket's CORS rules",
  expired: "Credentials expired",
  forbidden: "Access denied",
  "not-found": "Not found",
  "wrong-region": "Wrong region",
  "clock-skew": "Clock out of sync",
  network: "Network error",
  "http-error": "Storage error",
};

/**
 * `HeadBucket` through the client; on failure, a diagnosis. Keys scoped to a prefix often may not
 * HEAD the bucket, so with a start `prefix` a denied HEAD falls back to a one-key list under it.
 */
export async function testS3Connection(ctx: S3DiagnosisContext & { client: S3Client; prefix?: string }): Promise<ConnectionTestResult> {
  try {
    try {
      await ctx.client.headBucket({ signal: ctx.signal });
    } catch (err) {
      if (!ctx.prefix || !(err instanceof S3Error) || err.diagnosis.kind !== "forbidden") throw err;
      await ctx.client.listObjects({ prefix: ctx.prefix, maxKeys: 1, signal: ctx.signal });
    }
    return { ok: true };
  } catch (err) {
    if (isAbortError(err) || ctx.signal?.aborted) throw err;
    return { ok: false, diagnosis: await diagnoseS3Failure(err, ctx) };
  }
}

/** The request origin (`https://host[:port]`) for the bucket, or undefined when the connection is invalid. */
export function bucketOrigin(connection: S3Connection): string | undefined {
  try {
    return requestTarget(resolveConnection(connection), connection.bucket).origin;
  } catch {
    return undefined;
  }
}

export async function diagnoseS3Failure(err: unknown, ctx: S3DiagnosisContext): Promise<FetchDiagnosis> {
  const origin = bucketOrigin(ctx.connection) ?? "https://invalid.invalid";
  const host = new URL(origin).host;
  const provider = STORAGE_PROVIDER[ctx.connection.provider];
  const make = (code: FetchDiagnosisCode, message: string, extra: Partial<FetchDiagnosis> = {}): FetchDiagnosis => ({
    code,
    title: TITLES[code],
    message,
    retryable: false,
    host,
    provider,
    showCorsConfig: code === "cors-blocked",
    ...extra,
  });

  if (!(err instanceof S3Error)) {
    return make("network", `Couldn't reach ${host}. Check your connection, VPN or firewall, then retry.`, { retryable: true });
  }
  const d = err.diagnosis;
  if (d.kind === "csp-blocked") {
    return { ...diagnoseFetch({ url: `${origin}/`, cspAllowed: false })!, provider };
  }
  if (d.kind === "network" && d.status === null) {
    const reachable = await probeNoCors(ctx.fetch, `${origin}/`, ctx.signal);
    if (reachable) {
      return make(
        "cors-blocked",
        `${host} is reachable, but the bucket's CORS rules don't let twain's web page read the response. ` +
          "Add the CORS configuration below to the bucket, then test the connection again."
      );
    }
    return make("network", `Couldn't reach ${host}. Check the endpoint, your connection, VPN or firewall, then retry.`, { retryable: true });
  }
  const extra: Partial<FetchDiagnosis> = { retryable: err.retryable };
  if (d.status !== null) extra.status = d.status;
  if (d.code) extra.providerCode = d.code;
  if (d.region) extra.region = d.region;
  const code: FetchDiagnosisCode = d.kind === "network" ? "http-error" : d.kind;
  const message = code === "http-error" && d.status !== null ? `${host} answered with HTTP ${d.status}${d.code ? ` (${d.code})` : ""}.` : d.message;
  return { ...make(code, message, extra), title: code === "http-error" && d.status !== null ? `HTTP ${d.status}` : TITLES[code] };
}

/** True when an unsigned `no-cors` GET to the origin resolves (an opaque response means reachable). */
async function probeNoCors(doFetch: typeof fetch, url: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await doFetch(url, { method: "GET", mode: "no-cors", credentials: "omit", cache: "no-store", signal });
    return true;
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw abortError("Connection test cancelled");
    return false;
  }
}
