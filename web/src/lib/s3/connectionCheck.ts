/**
 * "Test connection" and S3 failure diagnosis for the Connect card and the bucket browser.
 *
 * Turns an `S3Error` (or any thrown error) into the shared `FetchDiagnosis` the Cloud storage UI
 * renders with `DiagnosisSummary`. The client already refuses endpoints outside the deployed CSP
 * before sending anything; a failed fetch with no response is split into CORS (host reachable via
 * an unsigned `no-cors` probe of the endpoint origin) or network. Every string is secret-free.
 */
import { isAbortError } from "../abort";
import {
  buildDiagnosis,
  corsBlockedMessage,
  diagnoseFailure,
  httpErrorTitle,
  type FetchDiagnosis,
  type FetchDiagnosisCode,
} from "../cloud/fetchDiagnosis";
import type { StorageProvider } from "../cloud/presignedUrl";
import { probeNoCors } from "../cloud/probe";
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

/** Titles that differ from the shared `DIAGNOSIS_TITLES` when the request was signed with the user's keys. */
const KEY_TITLES: Partial<Record<FetchDiagnosisCode, string>> = { expired: "Credentials expired" };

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
  const make = (code: FetchDiagnosisCode, message: string, extra: Partial<FetchDiagnosis> = {}): FetchDiagnosis => {
    const title = KEY_TITLES[code];
    return buildDiagnosis({ ...(title ? { title } : {}), ...extra, code, message, host, provider });
  };

  if (!(err instanceof S3Error)) {
    return make("network", `Couldn't reach ${host}. Check your connection, VPN or firewall, then retry.`, { retryable: true });
  }
  const d = err.diagnosis;
  if (d.kind === "csp-blocked") {
    return { ...diagnoseFailure({ url: `${origin}/`, cspAllowed: false }), provider };
  }
  if (d.kind === "network" && d.status === null) {
    const reachable = await probeNoCors({ fetch: ctx.fetch, url: `${origin}/`, signal: ctx.signal, cancelMessage: "Connection test cancelled" });
    if (reachable === "opaque") {
      return make("cors-blocked", corsBlockedMessage(host, "Add the CORS configuration below to the bucket, then test the connection again."));
    }
    return make("network", `Couldn't reach ${host}. Check the endpoint, your connection, VPN or firewall, then retry.`, { retryable: true });
  }
  const extra: Partial<FetchDiagnosis> = { retryable: err.retryable };
  if (d.status !== null) extra.status = d.status;
  if (d.code) extra.providerCode = d.code;
  if (d.region) extra.region = d.region;
  const code: FetchDiagnosisCode = d.kind === "network" ? "http-error" : d.kind;
  if (code === "http-error" && d.status !== null) {
    return make(code, `${host} answered with HTTP ${d.status}${d.code ? ` (${d.code})` : ""}.`, { ...extra, title: httpErrorTitle(d.status) });
  }
  return make(code, d.message, extra);
}
