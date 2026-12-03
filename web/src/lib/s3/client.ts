/**
 * S3-compatible client over an injected `fetch`. Every request is a SigV4 presigned URL (no custom
 * request headers), checked against the deployed CSP before it is sent. Failures throw `S3Error`
 * with a secret-free diagnosis; a `RequestTimeTooSkewed` reply is retried once with the server's
 * clock offset, which the client then keeps for later requests.
 */
import { isOriginAllowed as deployedIsOriginAllowed } from "../csp/allowed";
import { diagnoseS3Error, isRetryableStatus, S3Error } from "./errors";
import { requestTarget, resolveConnection, type S3Connection } from "./providers";
import { presignUrl, type S3Credentials, type SignableMethod } from "./sigv4";
import { parseErrorDocument, parseListBucketResult, type ListObjectsPage } from "./xml";

export { S3Error } from "./errors";
export type { FetchDiagnosisKind, S3Diagnosis } from "./errors";
export type { S3Connection, S3ProviderId } from "./providers";
export type { S3Credentials } from "./sigv4";
export type { ListObjectsPage, S3Object } from "./xml";

/** Default presigned URL lifetimes (seconds). */
export const READ_EXPIRES_SECONDS = 15 * 60;
export const PUT_EXPIRES_SECONDS = 60 * 60;

export interface S3ClientOptions {
  connection: S3Connection;
  credentials: S3Credentials;
  fetch: typeof fetch;
  /** Epoch-ms clock; defaults to `Date.now`. */
  now?: () => number;
  /** Starting clock offset (ms), e.g. one learned by an earlier client. */
  clockOffsetMs?: number;
  /** CSP check; defaults to the deployed policy. */
  isOriginAllowed?: (url: string) => boolean;
}

export interface ListObjectsOptions {
  prefix?: string;
  /** Without a delimiter the listing is recursive and `commonPrefixes` is empty. Default `false`. */
  recursive?: boolean;
  continuationToken?: string;
  maxKeys?: number;
  signal?: AbortSignal;
}

export interface PresignOptions {
  expiresSeconds?: number;
}

export interface S3Client {
  /**
   * "Test connection": a status-only HEAD on the bucket. A 403 is followed by a one-key list under
   * `prefix` (keys scoped to a prefix often may not HEAD the bucket), whose XML error body tells
   * clock skew apart from denied keys and lets the skew retry apply.
   */
  headBucket(opts?: { signal?: AbortSignal; prefix?: string }): Promise<void>;
  /** One `ListObjectsV2` page. */
  listObjects(opts?: ListObjectsOptions): Promise<ListObjectsPage>;
  /** Every page of a listing, following continuation tokens. */
  listAllPages(opts?: Omit<ListObjectsOptions, "continuationToken">): AsyncGenerator<ListObjectsPage>;
  /** Exact-key existence via a one-key list (needs no exposed response headers). */
  objectExists(key: string, opts?: { signal?: AbortSignal }): Promise<boolean>;
  /** Presigned GET URL (bearer credential: never persist, log or display it unredacted). */
  presignGetObject(key: string, opts?: PresignOptions): Promise<string>;
  /** Presigned PUT URL (bearer credential: never persist, log or display it unredacted). */
  presignPutObject(key: string, opts?: PresignOptions): Promise<string>;
  /** Clock offset currently applied to signing times (ms). */
  readonly clockOffsetMs: number;
}

export function createS3Client(options: S3ClientOptions): S3Client {
  const { connection, credentials } = options;
  const resolved = resolveConnection(connection);
  const now = options.now ?? Date.now;
  const originAllowed = options.isOriginAllowed ?? deployedIsOriginAllowed;
  let clockOffsetMs = options.clockOffsetMs ?? 0;

  async function sign(method: SignableMethod, key: string | undefined, query: Record<string, string>, expiresSeconds: number) {
    const target = requestTarget(resolved, connection.bucket, key);
    if (!originAllowed(`${target.origin}/`)) {
      const host = new URL(target.origin).host;
      throw new S3Error({
        kind: "csp-blocked",
        status: null,
        message: `${host} is not in this twain deployment's allowed connection list. Ask the maintainers to add it, or self-host twain with it in VITE_EXTRA_CONNECT_ORIGINS.`,
      });
    }
    const signedAt = now() + clockOffsetMs;
    const url = await presignUrl({ method, ...target, query, credentials, now: signedAt, expiresSeconds });
    return { url, signedAt };
  }

  async function send(
    method: "GET" | "HEAD",
    key: string | undefined,
    query: Record<string, string>,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const { url, signedAt } = await sign(method, key, query, READ_EXPIRES_SECONDS);
      let response: Response;
      try {
        response = await options.fetch(url, { method, signal, credentials: "omit", cache: "no-store" });
      } catch (err) {
        if (signal?.aborted) throw err;
        // CORS and network failures look the same here; the fetch diagnosis tells them apart.
        throw new S3Error({ kind: "network", status: null, message: "The storage endpoint could not be reached (network or CORS)." }, true);
      }
      if (response.ok) return response;
      const body = method === "HEAD" ? "" : await response.text().catch(() => "");
      const diagnosis = diagnoseS3Error(response.status, parseErrorDocument(body), signedAt);
      if (diagnosis.kind === "clock-skew" && diagnosis.serverOffsetMs !== undefined && attempt === 0) {
        clockOffsetMs += diagnosis.serverOffsetMs;
        continue;
      }
      throw new S3Error(diagnosis, diagnosis.kind === "network" && isRetryableStatus(response.status));
    }
  }

  async function listObjects(opts: ListObjectsOptions = {}): Promise<ListObjectsPage> {
    const query: Record<string, string> = { "list-type": "2" };
    if (opts.prefix) query.prefix = opts.prefix;
    if (!opts.recursive) query.delimiter = "/";
    if (opts.continuationToken) query["continuation-token"] = opts.continuationToken;
    if (opts.maxKeys !== undefined) query["max-keys"] = String(opts.maxKeys);
    const response = await send("GET", undefined, query, opts.signal);
    try {
      return parseListBucketResult(await response.text());
    } catch {
      throw new S3Error({ kind: "network", status: response.status, message: "The storage provider sent an unreadable listing." });
    }
  }

  return {
    async headBucket(opts = {}) {
      try {
        await send("HEAD", undefined, {}, opts.signal);
      } catch (err) {
        // A HEAD answer has no body, so a 403 can't say whether the clock is skewed. A one-key list
        // gets an XML error body, which lets `send` read the server time and retry with the offset.
        if (!(err instanceof S3Error) || err.diagnosis.status !== 403) throw err;
        await listObjects({ prefix: opts.prefix, recursive: true, maxKeys: 1, signal: opts.signal });
      }
    },
    listObjects,
    async *listAllPages(opts = {}) {
      let continuationToken: string | undefined;
      do {
        const page = await listObjects({ ...opts, continuationToken });
        yield page;
        continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
      } while (continuationToken);
    },
    async objectExists(key, opts = {}) {
      // The exact key sorts first among keys with that prefix, so one key answers the question.
      const page = await listObjects({ prefix: key, recursive: true, maxKeys: 1, signal: opts.signal });
      return page.objects[0]?.key === key;
    },
    async presignGetObject(key, opts = {}) {
      return (await sign("GET", key, {}, opts.expiresSeconds ?? READ_EXPIRES_SECONDS)).url;
    },
    async presignPutObject(key, opts = {}) {
      return (await sign("PUT", key, {}, opts.expiresSeconds ?? PUT_EXPIRES_SECONDS)).url;
    },
    get clockOffsetMs() {
      return clockOffsetMs;
    },
  };
}
