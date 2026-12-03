/**
 * Fetch diagnosis: one pure function that turns what happened to a browser-to-bucket request into
 * a user-facing cause. It tells twain's security policy (CSP) apart from bucket CORS, an expired
 * link, denied credentials, a missing object, a wrong region, clock skew and a plain network
 * failure. UI-free; every string it returns is redacted.
 *
 * CORS vs network: a CORS-mode fetch that throws a TypeError is ambiguous. When a `no-cors`
 * follow-up to the same URL resolves (opaque response), the endpoint is reachable, so CORS is the
 * cause. Callers run that follow-up and pass its outcome here.
 */
import { scrubUrls } from "../remote/fetchPlan";
import { expiryStatus, guessStorageProvider, inspectPresignedUrl, type StorageProvider } from "./presignedUrl";

export type FetchDiagnosisCode =
  | "csp-blocked"
  | "cors-blocked"
  | "expired"
  | "forbidden"
  | "not-found"
  | "wrong-region"
  | "clock-skew"
  | "network"
  | "http-error";

/** What the CORS-mode request produced: an HTTP response, or a thrown error. */
export type CorsOutcome =
  | {
      kind: "response";
      status: number;
      /** Response body text, when readable (S3/GCS send an XML `<Error>` document). */
      body?: string;
      /** A provider error code already parsed by the caller (e.g. an S3 XML client). */
      errorCode?: string;
    }
  | { kind: "error"; error: unknown };

/** What the `no-cors` follow-up produced: an opaque response, or a thrown error. */
export type NoCorsOutcome = "opaque" | "error";

export interface FetchDiagnosisInput {
  url: string;
  /** Whether the deployed CSP `connect-src` allows `url` (see `isOriginAllowed`). */
  cspAllowed: boolean;
  /** A `securitypolicyviolation` event was observed for this request. */
  cspViolationObserved?: boolean;
  /** Absent when no request was made. */
  outcome?: CorsOutcome;
  noCorsOutcome?: NoCorsOutcome;
  /** Clock for URL-encoded expiry (defaults to `Date.now()`). */
  now?: number;
  /** Known expiry (epoch ms); defaults to what the URL encodes. */
  expiry?: number;
  /** File or object name used in messages. */
  subject?: string;
  /** Extra provider error codes (merged over `PROVIDER_ERROR_CODES`). */
  providerCodes?: Readonly<Record<string, FetchDiagnosisCode>>;
}

export interface FetchDiagnosis {
  code: FetchDiagnosisCode;
  title: string;
  /** User-facing explanation and next step. Redacted. */
  message: string;
  retryable: boolean;
  /** `host[:port]` of the target. */
  host: string;
  /** Likely storage provider, for CORS guidance. */
  provider: StorageProvider;
  /** True when the UI should offer the generated CORS configuration. */
  showCorsConfig: boolean;
  status?: number;
  /** Provider error code, e.g. `SignatureDoesNotMatch`. */
  providerCode?: string;
  /** Provider error message, redacted. */
  detail?: string;
  /** Correct region, when a wrong-region error names it. */
  region?: string;
}

/** S3 (and S3-compatible / GCS XML) error codes twain recognises. */
export const PROVIDER_ERROR_CODES: Readonly<Record<string, FetchDiagnosisCode>> = {
  AccessDenied: "forbidden",
  AllAccessDisabled: "forbidden",
  InvalidAccessKeyId: "forbidden",
  SignatureDoesNotMatch: "forbidden",
  AccountProblem: "forbidden",
  ExpiredToken: "expired",
  TokenRefreshRequired: "expired",
  RequestTimeTooSkewed: "clock-skew",
  NoSuchBucket: "not-found",
  NoSuchKey: "not-found",
  PermanentRedirect: "wrong-region",
  AuthorizationHeaderMalformed: "wrong-region",
  IllegalLocationConstraintException: "wrong-region",
};

/** Messages that mean an expired presigned request even though the code is generic. */
const EXPIRED_MESSAGE = /request has expired|expired token|token has expired/i;

export interface ProviderErrorFields {
  code?: string;
  message?: string;
  region?: string;
}

function xmlField(body: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(body);
  return m?.[1]?.trim() || undefined;
}

/** Reads `<Code>`, `<Message>` and `<Region>` from an S3/GCS XML error body. Regex-only (no DOMParser). */
export function parseProviderErrorBody(body: string | undefined): ProviderErrorFields {
  if (!body || !/<Error[\s>]/.test(body)) return {};
  const out: ProviderErrorFields = {};
  const code = xmlField(body, "Code");
  const message = xmlField(body, "Message");
  const region = xmlField(body, "Region");
  if (code) out.code = code;
  if (message) out.message = message;
  if (region) out.region = region;
  return out;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

function statusCode(status: number): FetchDiagnosisCode {
  if (status === 401 || status === 403) return "forbidden";
  if (status === 404 || status === 410) return "not-found";
  if (status === 301 || status === 307 || status === 308) return "wrong-region";
  return "http-error";
}

export function diagnoseFetch(input: FetchDiagnosisInput): FetchDiagnosis | null {
  const { url, outcome } = input;
  const host = hostOf(url);
  const provider = guessStorageProvider(url);
  const what = input.subject ?? "this link";
  const make = (code: FetchDiagnosisCode, title: string, message: string, extra: Partial<FetchDiagnosis> = {}): FetchDiagnosis => ({
    code,
    title,
    message: scrubUrls(message),
    retryable: false,
    host,
    provider,
    showCorsConfig: code === "cors-blocked",
    ...extra,
  });

  if (!input.cspAllowed || input.cspViolationObserved) {
    return make(
      "csp-blocked",
      "Blocked by twain's security policy",
      `twain only connects to storage hosts on its allowlist, and ${host || "this host"} isn't on it, so the browser won't send the request. ` +
        `Ask the twain maintainers to add the host, or self-host twain built with VITE_EXTRA_CONNECT_ORIGINS=${originOf(url)}.`
    );
  }

  if (outcome?.kind === "response" && outcome.status >= 200 && outcome.status < 300) return null;

  const now = input.now ?? Date.now();
  const expiry = input.expiry ?? inspectPresignedUrl(url).expiry;
  const expiredMessage = `${input.subject ?? "This link"} has expired. Ask your provider for a fresh link.`;
  if (expiryStatus(expiry, now) === "expired") {
    return make("expired", "Link expired", expiredMessage, outcome?.kind === "response" ? { status: outcome.status } : {});
  }

  if (outcome?.kind === "response") {
    const parsed = parseProviderErrorBody(outcome.body);
    const providerCode = outcome.errorCode ?? parsed.code;
    const codes = { ...PROVIDER_ERROR_CODES, ...input.providerCodes };
    const extra: Partial<FetchDiagnosis> = { status: outcome.status };
    if (providerCode) extra.providerCode = providerCode;
    if (parsed.message) extra.detail = scrubUrls(parsed.message);
    if (parsed.region) extra.region = parsed.region;

    let code = (providerCode && codes[providerCode]) || statusCode(outcome.status);
    if (parsed.message && EXPIRED_MESSAGE.test(parsed.message)) code = "expired";

    switch (code) {
      case "expired":
        return make(code, "Link expired", expiredMessage, extra);
      case "forbidden":
        return make(
          code,
          "Access denied",
          `${host} refused ${what}${providerCode ? ` (${providerCode})` : ` (HTTP ${outcome.status})`}. ` +
            "The link may have been revoked, copied incompletely, or signed for a different object. Ask your provider for a new link.",
          extra
        );
      case "not-found":
        return make(
          code,
          "Not found",
          `${host} has no object at this path${providerCode ? ` (${providerCode})` : ""}. Check that the link is complete, or ask your provider whether the file was moved or deleted.`,
          extra
        );
      case "wrong-region":
        return make(
          code,
          "Wrong region",
          `The bucket lives in a different region${parsed.region ? ` (${parsed.region})` : ""} than the link was signed for. Ask your provider to re-sign it for the bucket's region.`,
          extra
        );
      case "clock-skew":
        return make(code, "Clock out of sync", "The storage service rejected the request because this computer's clock is off. Set the system clock to update automatically, then retry.", extra);
      case "csp-blocked":
      case "cors-blocked":
      case "network":
        return make(code, "Request failed", `${host} answered with HTTP ${outcome.status}.`, extra);
      case "http-error": {
        const retryable = outcome.status === 429 || outcome.status >= 500;
        return make(
          code,
          `HTTP ${outcome.status}`,
          `${host} answered with HTTP ${outcome.status}${providerCode ? ` (${providerCode})` : ""}.${retryable ? " This is usually temporary; retry in a moment." : ""}`,
          { ...extra, retryable }
        );
      }
    }
  }

  if (input.noCorsOutcome === "opaque") {
    return make(
      "cors-blocked",
      "Blocked by the bucket's CORS rules",
      `${host} is reachable, but its CORS rules don't let twain's web page read the response. ` +
        "Ask the bucket owner to add the CORS configuration below, then check the links again."
    );
  }

  return make(
    "network",
    "Network error",
    `Couldn't reach ${host || "the storage host"}. Check your connection, VPN or firewall, then retry. ` +
      "If other sites load, the host may be down or blocking this network.",
    { retryable: true }
  );
}
