/**
 * S3-compatible provider profiles: how a non-secret connection (provider, bucket, region, endpoint)
 * turns into the origin, path and signing region of a request.
 */

export type S3ProviderId = "aws" | "r2" | "gcs" | "minio" | "custom";

/** Non-secret connection settings. Safe to persist as a connection profile. */
export interface S3Connection {
  provider: S3ProviderId;
  bucket: string;
  /** AWS, MinIO and Custom; defaults to `us-east-1`. Ignored for R2 and GCS (`auto`). */
  region?: string;
  /** MinIO and Custom: the user's HTTPS endpoint, e.g. `https://minio.lab.example:9000`. */
  endpoint?: string;
  /** R2: the Cloudflare account id (`<account>.r2.cloudflarestorage.com`). */
  accountId?: string;
}

export interface S3RequestTarget {
  /** `https://host[:port]` */
  origin: string;
  /** Unencoded request path. */
  path: string;
  region: string;
}

export const DEFAULT_REGION = "us-east-1";

const BUCKET = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/i;
const REGION = /^[a-z0-9-]{1,64}$/i;
const ACCOUNT_ID = /^[a-z0-9]{1,64}$/i;

export class S3ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "S3ConfigError";
  }
}

interface Resolved {
  origin: string;
  /** Path prefix from a custom endpoint (no trailing slash), usually "". */
  basePath: string;
  region: string;
  virtualHosted: boolean;
}

/** Validates a connection and resolves its addressing. Throws `S3ConfigError` (secret-free). */
export function resolveConnection(conn: S3Connection): Resolved {
  if (!BUCKET.test(conn.bucket)) throw new S3ConfigError(`Invalid bucket name "${conn.bucket}"`);
  const region = conn.region?.trim() || DEFAULT_REGION;
  if (!REGION.test(region)) throw new S3ConfigError(`Invalid region "${region}"`);
  switch (conn.provider) {
    case "aws":
      // Dotted buckets break the `*.s3.<region>.amazonaws.com` TLS wildcard, so use path-style.
      return {
        origin: `https://s3.${region}.amazonaws.com`,
        basePath: "",
        region,
        virtualHosted: !conn.bucket.includes("."),
      };
    case "r2":
      if (!conn.accountId || !ACCOUNT_ID.test(conn.accountId)) throw new S3ConfigError("Invalid R2 account id");
      return { origin: `https://${conn.accountId}.r2.cloudflarestorage.com`, basePath: "", region: "auto", virtualHosted: false };
    case "gcs":
      return { origin: "https://storage.googleapis.com", basePath: "", region: "auto", virtualHosted: false };
    case "minio":
    case "custom": {
      const endpoint = parseEndpoint(conn.endpoint);
      return { ...endpoint, region, virtualHosted: false };
    }
  }
}

function parseEndpoint(endpoint: string | undefined): { origin: string; basePath: string } {
  if (!endpoint) throw new S3ConfigError("An HTTPS endpoint is required for this provider");
  let url: URL;
  try {
    url = new URL(endpoint.trim());
  } catch {
    throw new S3ConfigError("The endpoint is not a valid URL");
  }
  if (url.protocol !== "https:") throw new S3ConfigError("The endpoint must use https://");
  if (url.username || url.password) throw new S3ConfigError("The endpoint must not contain credentials");
  if (url.search || url.hash) throw new S3ConfigError("The endpoint must not have a query string or fragment");
  return { origin: url.origin, basePath: decodeURIComponent(url.pathname).replace(/\/+$/, "") };
}

/** Origin, unencoded path and signing region for the bucket (`key` omitted) or one object. */
export function requestTarget(resolved: Resolved, bucket: string, key?: string): S3RequestTarget {
  if (resolved.virtualHosted) {
    const origin = resolved.origin.replace("https://", `https://${bucket}.`);
    return { origin, path: `/${key ?? ""}`, region: resolved.region };
  }
  const bucketPath = `${resolved.basePath}/${bucket}`;
  return { origin: resolved.origin, path: key === undefined ? bucketPath : `${bucketPath}/${key}`, region: resolved.region };
}
