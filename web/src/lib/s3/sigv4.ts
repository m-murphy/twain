/**
 * In-house AWS Signature Version 4 query-string presigner on WebCrypto (SHA-256, HMAC-SHA256).
 *
 * Every S3 request twain makes is presigned this way, including list and PUT: the signature travels
 * in the query string with `X-Amz-SignedHeaders=host` and `UNSIGNED-PAYLOAD`, so GET and list stay
 * CORS "simple" requests with no custom headers. The clock is injected so tests are deterministic
 * and so a server-reported clock skew can be corrected by the caller.
 */

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** STS session token; signed as `X-Amz-Security-Token`. */
  sessionToken?: string;
}

export type SignableMethod = "GET" | "HEAD" | "PUT";

export interface PresignInput {
  method: SignableMethod;
  /** `https://host[:port]`, with no path. */
  origin: string;
  /** Unencoded path starting with `/` (e.g. `/bucket/my key.fastq.gz`). Encoded here, S3-style. */
  path: string;
  /** Unencoded request query parameters (e.g. `list-type`, `prefix`). */
  query?: Readonly<Record<string, string>>;
  /** Signing region; `auto` for R2 and GCS. */
  region: string;
  credentials: S3Credentials;
  /** Signing time in epoch milliseconds (caller applies any clock-skew offset). */
  now: number;
  expiresSeconds: number;
  service?: string;
}

/** Longest expiry SigV4 query auth accepts (7 days). */
export const MAX_EXPIRES_SECONDS = 604_800;
export const ALGORITHM = "AWS4-HMAC-SHA256";
export const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";

const encoder = new TextEncoder();

/** RFC 3986 percent-encoding as SigV4 defines it: only `A-Z a-z 0-9 - _ . ~` stay literal. */
export function uriEncode(value: string, encodeSlash = true): string {
  const encoded = encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return encodeSlash ? encoded : encoded.replace(/%2F/g, "/");
}

/** `20130524T000000Z` */
export function amzDate(epochMs: number): string {
  return new Date(epochMs).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

export interface CanonicalForm {
  /** Encoded `?`-less query string, sorted, exactly as sent in the URL (without the signature). */
  canonicalQuery: string;
  canonicalRequest: string;
  stringToSign: string;
  /** `<date>/<region>/<service>/aws4_request` */
  scope: string;
}

/**
 * The SigV4 canonical request and string to sign for a presigned request. S3 rules: the path is
 * encoded once and never normalised (double slashes and dot segments are kept).
 */
export async function canonicalize(input: PresignInput): Promise<CanonicalForm> {
  if (!Number.isInteger(input.expiresSeconds) || input.expiresSeconds < 1 || input.expiresSeconds > MAX_EXPIRES_SECONDS) {
    throw new RangeError(`Presigned URL expiry must be 1–${MAX_EXPIRES_SECONDS} seconds`);
  }
  if (!input.path.startsWith("/")) throw new RangeError("Presign path must start with '/'");
  const origin = new URL(input.origin);
  const service = input.service ?? "s3";
  const date = amzDate(input.now);
  const scope = `${date.slice(0, 8)}/${input.region}/${service}/aws4_request`;

  const params: Record<string, string> = {
    ...input.query,
    "X-Amz-Algorithm": ALGORITHM,
    "X-Amz-Credential": `${input.credentials.accessKeyId}/${scope}`,
    "X-Amz-Date": date,
    "X-Amz-Expires": String(input.expiresSeconds),
    "X-Amz-SignedHeaders": "host",
  };
  if (input.credentials.sessionToken) params["X-Amz-Security-Token"] = input.credentials.sessionToken;

  const canonicalQuery = Object.entries(params)
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const canonicalRequest = [
    input.method,
    uriEncode(input.path, false),
    canonicalQuery,
    `host:${origin.host}\n`,
    "host",
    UNSIGNED_PAYLOAD,
  ].join("\n");
  const stringToSign = [ALGORITHM, date, scope, await sha256Hex(canonicalRequest)].join("\n");
  return { canonicalQuery, canonicalRequest, stringToSign, scope };
}

/** Returns the presigned URL. The URL is a bearer credential: never log, persist or display it. */
export async function presignUrl(input: PresignInput): Promise<string> {
  const form = await canonicalize(input);
  const [date, region, service] = form.scope.split("/") as [string, string, string];
  const key = await signingKey(input.credentials.secretAccessKey, date, region, service);
  const signature = toHex(await hmac(key, form.stringToSign));
  const origin = new URL(input.origin).origin;
  return `${origin}${uriEncode(input.path, false)}?${form.canonicalQuery}&X-Amz-Signature=${signature}`;
}

async function signingKey(secret: string, date: string, region: string, service: string): Promise<ArrayBuffer> {
  let key = await hmac(encoder.encode(`AWS4${secret}`), date);
  key = await hmac(key, region);
  key = await hmac(key, service);
  return hmac(key, "aws4_request");
}

async function hmac(key: ArrayBuffer | Uint8Array<ArrayBuffer>, data: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data));
}

async function sha256Hex(data: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", encoder.encode(data)));
}

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}
