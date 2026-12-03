/**
 * Presigned URL inspector. Pure and UI-free: extracts the expiry encoded in AWS SigV4/SigV2, GCS
 * V4/V2 and CloudFront signed URLs, derives a file name, guesses the storage provider from the
 * host, and redacts signature-bearing query strings for display and error text.
 *
 * A presigned URL is a bearer credential while it is valid. Anything shown to the user, logged or
 * recorded goes through `redactPresignedUrl` / `redactUrlsInText` first.
 */
import { scrubUrls } from "../remote/fetchPlan";
import { redactUrlForDisplay } from "../remote/presignedLinkStore";

export type PresignedScheme = "aws-sigv4" | "aws-sigv2" | "gcs-v4" | "gcs-v2" | "cloudfront" | "unsigned";

/** Storage families twain has CORS guidance for. `custom` covers MinIO and other S3-compatibles. */
export type StorageProvider = "aws" | "r2" | "gcs" | "cloudfront" | "custom";

export interface PresignedUrlInfo {
  scheme: PresignedScheme;
  /** Epoch ms after which the link stops working, when the URL encodes it. */
  expiry?: number;
  /** Last path segment, percent-decoded, without query string. */
  fileName: string;
  /** Lower-cased host (with port), or "" when the URL doesn't parse. */
  host: string;
  /** The URL without query string or fragment. */
  displayUrl: string;
}

/** `20261203T100000Z` → epoch ms. */
function parseAmzDate(value: string | undefined): number | undefined {
  const m = value ? /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value) : null;
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s] = m.map(Number) as [number, number, number, number, number, number, number];
  return Date.UTC(y, mo - 1, d, h, mi, s);
}

function parseSeconds(value: string | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  return Number(value);
}

function datePlusSeconds(date: string | undefined, seconds: string | undefined): number | undefined {
  const start = parseAmzDate(date);
  const secs = parseSeconds(seconds);
  return start === undefined || secs === undefined ? undefined : start + secs * 1000;
}

function epochSeconds(value: string | undefined): number | undefined {
  const secs = parseSeconds(value);
  return secs === undefined ? undefined : secs * 1000;
}

/** CloudFront custom policies are URL-safe base64 (`-` `_` `~` for `+` `=` `/`). */
function cloudFrontPolicyExpiry(policy: string): number | undefined {
  try {
    const json = atob(policy.replace(/-/g, "+").replace(/_/g, "=").replace(/~/g, "/"));
    const parsed = JSON.parse(json) as {
      Statement?: Array<{ Condition?: { DateLessThan?: { "AWS:EpochTime"?: unknown } } }>;
    };
    const epochs = (parsed.Statement ?? [])
      .map((s) => s.Condition?.DateLessThan?.["AWS:EpochTime"])
      .filter((e): e is number => typeof e === "number" && Number.isFinite(e));
    return epochs.length > 0 ? Math.min(...epochs) * 1000 : undefined;
  } catch {
    return undefined;
  }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Query parameters keyed by lower-cased name (first occurrence wins). */
function lowerParams(url: URL): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of url.searchParams) {
    const key = k.toLowerCase();
    if (!out.has(key)) out.set(key, v);
  }
  return out;
}

function detectScheme(p: Map<string, string>): { scheme: PresignedScheme; expiry?: number } {
  if (p.has("x-amz-signature") || p.has("x-amz-date")) {
    return { scheme: "aws-sigv4", expiry: datePlusSeconds(p.get("x-amz-date"), p.get("x-amz-expires")) };
  }
  if (p.has("x-goog-signature") || p.has("x-goog-date")) {
    return { scheme: "gcs-v4", expiry: datePlusSeconds(p.get("x-goog-date"), p.get("x-goog-expires")) };
  }
  if (p.has("key-pair-id")) {
    const policy = p.get("policy");
    return { scheme: "cloudfront", expiry: policy ? cloudFrontPolicyExpiry(policy) : epochSeconds(p.get("expires")) };
  }
  if (p.has("googleaccessid")) return { scheme: "gcs-v2", expiry: epochSeconds(p.get("expires")) };
  if (p.has("awsaccesskeyid") || (p.has("signature") && p.has("expires"))) {
    return { scheme: "aws-sigv2", expiry: epochSeconds(p.get("expires")) };
  }
  return { scheme: "unsigned" };
}

export function inspectPresignedUrl(url: string): PresignedUrlInfo {
  const displayUrl = redactPresignedUrl(url);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { scheme: "unsigned", fileName: decodeSegment(displayUrl.split("/").pop() ?? ""), host: "", displayUrl };
  }
  const { scheme, expiry } = detectScheme(lowerParams(parsed));
  const info: PresignedUrlInfo = {
    scheme,
    fileName: decodeSegment(parsed.pathname.split("/").pop() ?? ""),
    host: parsed.host.toLowerCase(),
    displayUrl,
  };
  if (expiry !== undefined) info.expiry = expiry;
  return info;
}

/** The URL without its query string or fragment (where every signature scheme puts its secrets). */
export function redactPresignedUrl(url: string): string {
  return redactUrlForDisplay(url);
}

/** Strips query strings from every URL embedded in free text (error messages, logs). */
export function redactUrlsInText(text: string): string {
  return scrubUrls(text);
}

export function guessStorageProvider(url: string): StorageProvider {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "custom";
  }
  const under = (domain: string) => host === domain || host.endsWith(`.${domain}`);
  if (under("r2.cloudflarestorage.com")) return "r2";
  if (under("amazonaws.com")) return "aws";
  if (under("storage.googleapis.com")) return "gcs";
  if (under("cloudfront.net")) return "cloudfront";
  return "custom";
}

export type ExpiryStatus = "expired" | "soon" | "ok" | "unknown";

/** Default "expires soon" horizon when the caller has no better estimate (such as a run ETA). */
export const DEFAULT_SOON_WITHIN_MS = 2 * 60 * 60 * 1000;

export function expiryStatus(
  expiry: number | undefined,
  now: number,
  opts: { soonWithinMs?: number } = {}
): ExpiryStatus {
  if (expiry === undefined) return "unknown";
  if (expiry <= now) return "expired";
  return expiry - now <= (opts.soonWithinMs ?? DEFAULT_SOON_WITHIN_MS) ? "soon" : "ok";
}
