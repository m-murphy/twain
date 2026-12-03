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

/** The default title for each diagnosis; callers override only where their context differs. */
export const DIAGNOSIS_TITLES: Readonly<Record<FetchDiagnosisCode, string>> = {
  "csp-blocked": "Blocked by twain's security policy",
  "cors-blocked": "Blocked by the bucket's CORS rules",
  expired: "Link expired",
  forbidden: "Access denied",
  "not-found": "Not found",
  "wrong-region": "Wrong region",
  "clock-skew": "Clock out of sync",
  network: "Network error",
  "http-error": "Storage error",
};

/** Title for an HTTP error answer, e.g. "HTTP 503". */
export const httpErrorTitle = (status: number) => `HTTP ${status}`;

export interface DiagnosisFields extends Partial<Omit<FetchDiagnosis, "code" | "message" | "host" | "provider">> {
  code: FetchDiagnosisCode;
  message: string;
  host: string;
  provider: StorageProvider;
}

/**
 * Assembles a diagnosis: the title defaults from `DIAGNOSIS_TITLES`, the message is scrubbed of
 * signed query strings, and CORS guidance is offered for a CORS block.
 */
export function buildDiagnosis(fields: DiagnosisFields): FetchDiagnosis {
  return {
    title: DIAGNOSIS_TITLES[fields.code],
    retryable: false,
    showCorsConfig: fields.code === "cors-blocked",
    ...fields,
    message: scrubUrls(fields.message),
  };
}

/** Message for a host that answered a `no-cors` probe but blocked the CORS request. */
export function corsBlockedMessage(host: string, nextStep: string): string {
  return `${host} is reachable, but its CORS rules don't let twain's web page read the response. ${nextStep}`;
}

function statusCode(status: number): FetchDiagnosisCode {
  if (status === 401 || status === 403) return "forbidden";
  if (status === 404 || status === 410) return "not-found";
  if (status === 301 || status === 307 || status === 308) return "wrong-region";
  return "http-error";
}

/** True for a 2xx answer, the one outcome that needs no diagnosis. */
function isSuccess(outcome: CorsOutcome | undefined): boolean {
  return outcome?.kind === "response" && outcome.status >= 200 && outcome.status < 300;
}

/** The diagnosis for a request, or `null` when it succeeded (a 2xx answer that CSP didn't block). */
export function diagnoseFetch(input: FetchDiagnosisInput): FetchDiagnosis | null {
  if (input.cspAllowed && !input.cspViolationObserved && isSuccess(input.outcome)) return null;
  return diagnoseFailure(input);
}

/**
 * The diagnosis for a request the caller already knows failed: CSP or expiry stopped it before it
 * was sent (no `outcome`), it threw, or it got a non-2xx answer. A 2xx `outcome` here reads as an
 * HTTP error, so callers that may hold a success use `diagnoseFetch`.
 */
export function diagnoseFailure(input: FetchDiagnosisInput): FetchDiagnosis {
  const { url, outcome } = input;
  const host = hostOf(url);
  const provider = guessStorageProvider(url);
  const what = input.subject ?? "this link";
  const make = (code: FetchDiagnosisCode, message: string, extra: Partial<FetchDiagnosis> = {}): FetchDiagnosis =>
    buildDiagnosis({ ...extra, code, message, host, provider });

  if (!input.cspAllowed || input.cspViolationObserved) {
    return make(
      "csp-blocked",
      `twain only connects to storage hosts on its allowlist, and ${host || "this host"} isn't on it, so the browser won't send the request. ` +
        `Ask the twain maintainers to add the host, or self-host twain built with VITE_EXTRA_CONNECT_ORIGINS=${originOf(url)}.`
    );
  }

  const now = input.now ?? Date.now();
  const expiry = input.expiry ?? inspectPresignedUrl(url).expiry;
  const expiredMessage = `${input.subject ?? "This link"} has expired. Ask your provider for a fresh link.`;
  if (expiryStatus(expiry, now) === "expired") {
    return make("expired", expiredMessage, outcome?.kind === "response" ? { status: outcome.status } : {});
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
        return make(code, expiredMessage, extra);
      case "forbidden":
        return make(
          code,
          `${host} refused ${what}${providerCode ? ` (${providerCode})` : ` (HTTP ${outcome.status})`}. ` +
            "The link may have been revoked, copied incompletely, or signed for a different object. Ask your provider for a new link.",
          extra
        );
      case "not-found":
        return make(
          code,
          `${host} has no object at this path${providerCode ? ` (${providerCode})` : ""}. Check that the link is complete, or ask your provider whether the file was moved or deleted.`,
          extra
        );
      case "wrong-region":
        return make(
          code,
          `The bucket lives in a different region${parsed.region ? ` (${parsed.region})` : ""} than the link was signed for. Ask your provider to re-sign it for the bucket's region.`,
          extra
        );
      case "clock-skew":
        return make(code, "The storage service rejected the request because this computer's clock is off. Set the system clock to update automatically, then retry.", extra);
      case "csp-blocked":
      case "cors-blocked":
      case "network":
        return make(code, `${host} answered with HTTP ${outcome.status}.`, extra);
      case "http-error": {
        const retryable = outcome.status === 429 || outcome.status >= 500;
        return make(
          code,
          `${host} answered with HTTP ${outcome.status}${providerCode ? ` (${providerCode})` : ""}.${retryable ? " This is usually temporary; retry in a moment." : ""}`,
          { ...extra, title: httpErrorTitle(outcome.status), retryable }
        );
      }
    }
  }

  if (input.noCorsOutcome === "opaque") {
    return make(
      "cors-blocked",
      corsBlockedMessage(host, "Ask the bucket owner to add the CORS configuration below, then check the links again.")
    );
  }

  return make(
    "network",
    `Couldn't reach ${host || "the storage host"}. Check your connection, VPN or firewall, then retry. ` +
      "If other sites load, the host may be down or blocking this network.",
    { retryable: true }
  );
}
