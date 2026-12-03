/**
 * S3 error documents and HTTP statuses mapped onto the fetch-diagnosis vocabulary shared by every
 * cloud-storage path. Diagnoses never carry S3's own `Message`, `StringToSign`, `AWSAccessKeyId`
 * or request URLs, so they are safe to show and to log.
 */
import type { FetchDiagnosisCode } from "../cloud/fetchDiagnosis";
import type { S3ErrorDocument } from "./xml";

/** The shared fetch-diagnosis vocabulary (see `lib/cloud/fetchDiagnosis`). */
export type FetchDiagnosisKind = FetchDiagnosisCode;

export interface S3Diagnosis {
  kind: FetchDiagnosisKind;
  /** HTTP status, or null when the request never got a response. */
  status: number | null;
  /** S3 error code (e.g. `NoSuchBucket`) when the server sent an error document. */
  code?: string;
  /** For `wrong-region`: the bucket's region when the server named it. */
  region?: string;
  /** For `clock-skew`: server time minus the request's signing time, in milliseconds. */
  serverOffsetMs?: number;
  /** User-facing, secret-free explanation. */
  message: string;
}

export class S3Error extends Error {
  readonly diagnosis: S3Diagnosis;
  readonly retryable: boolean;

  constructor(diagnosis: S3Diagnosis, retryable = false) {
    super(diagnosis.message);
    this.name = "S3Error";
    this.diagnosis = diagnosis;
    this.retryable = retryable;
  }
}

const CODE_MESSAGES: Record<string, { kind: FetchDiagnosisKind; message: string }> = {
  AccessDenied: { kind: "forbidden", message: "Access denied: these credentials are not allowed to do this." },
  AllAccessDisabled: { kind: "forbidden", message: "Access denied: all access to this bucket has been disabled." },
  InvalidAccessKeyId: { kind: "forbidden", message: "The access key ID was not recognised by the storage provider." },
  SignatureDoesNotMatch: {
    kind: "forbidden",
    message: "The request signature was rejected. Check the secret access key (and region).",
  },
  ExpiredToken: { kind: "expired", message: "The temporary credentials (session token) have expired. Reconnect with fresh keys." },
  TokenRefreshRequired: { kind: "expired", message: "The temporary credentials need refreshing. Reconnect with fresh keys." },
  RequestTimeTooSkewed: {
    kind: "clock-skew",
    message: "This computer's clock differs too much from the storage provider's clock.",
  },
  NoSuchBucket: { kind: "not-found", message: "The bucket does not exist." },
  NoSuchKey: { kind: "not-found", message: "The object does not exist." },
  PermanentRedirect: { kind: "wrong-region", message: "The bucket is in a different region." },
  AuthorizationHeaderMalformed: { kind: "wrong-region", message: "The bucket is in a different region." },
  AuthorizationQueryParametersError: { kind: "wrong-region", message: "The bucket is in a different region." },
  IllegalLocationConstraintException: { kind: "wrong-region", message: "The bucket is in a different region." },
};

const EXPIRED_REQUEST = /request has expired|not (?:yet )?valid yet/i;

/**
 * Diagnoses an S3 failure from the HTTP status and, when present, the parsed `<Error>` document.
 * `signedAt` is the signing time (epoch ms) of the failed request, used to derive a clock offset.
 */
export function diagnoseS3Error(status: number, doc: S3ErrorDocument | undefined, signedAt: number): S3Diagnosis {
  const code = doc?.code;
  const known = code !== undefined ? CODE_MESSAGES[code] : undefined;

  const serverTime = doc?.serverTime !== undefined ? Date.parse(doc.serverTime) : NaN;
  // A just-signed query-auth request reported as expired or not-yet-valid also means skew.
  const skewed = code === "RequestTimeTooSkewed" || (code === "AccessDenied" && EXPIRED_REQUEST.test(doc?.message ?? ""));
  if (skewed && Number.isFinite(serverTime)) {
    return {
      kind: "clock-skew",
      status,
      code,
      serverOffsetMs: serverTime - signedAt,
      message: CODE_MESSAGES.RequestTimeTooSkewed!.message,
    };
  }

  if (known?.kind === "wrong-region" || (!known && (status === 301 || status === 307))) {
    const region = doc ? regionFromErrorDocument(doc) : undefined;
    // AuthorizationQueryParametersError also covers malformed auth; only call it a region problem
    // when the server names a region.
    if (code !== "AuthorizationQueryParametersError" || region) {
      return {
        kind: "wrong-region",
        status,
        code,
        region,
        message: region ? `The bucket is in region ${region}. Change the region and reconnect.` : "The bucket is in a different region.",
      };
    }
  }

  if (known && known.kind !== "wrong-region") return { kind: known.kind, status, code, message: known.message };
  if (status === 401 || status === 403) return { kind: "forbidden", status, code, message: CODE_MESSAGES.AccessDenied!.message };
  if (status === 404) return { kind: "not-found", status, code, message: "The bucket or object does not exist." };
  return {
    kind: "network",
    status,
    code,
    message: code ? `The storage provider returned an error (${code}, HTTP ${status}).` : `The storage provider returned HTTP ${status}.`,
  };
}

/** Whether a diagnosis is worth retrying unchanged (server-side or throttling failures). */
export function isRetryableStatus(status: number | null): boolean {
  return status === null || status === 429 || status >= 500;
}

const REGION = /^[a-z0-9-]{2,32}$/;

function regionFromErrorDocument(doc: S3ErrorDocument): string | undefined {
  if (doc.region && REGION.test(doc.region)) return doc.region;
  const endpoint = doc.endpoint && /(?:^|\.)s3[.-]([a-z0-9-]+)\.amazonaws\.com$/.exec(doc.endpoint)?.[1];
  if (endpoint && REGION.test(endpoint) && endpoint !== "external-1") return endpoint;
  // "the region 'us-east-1' is wrong; expecting 'eu-west-1'"
  const expecting = doc.message && /expecting '([a-z0-9-]+)'/.exec(doc.message)?.[1];
  return expecting && REGION.test(expecting) ? expecting : undefined;
}

/** S3 error codes meaning the keys themselves are bad, not just one bucket, prefix or object. */
const REJECTED_KEY_CODES: ReadonlySet<string> = new Set(["InvalidAccessKeyId", "SignatureDoesNotMatch"]);

/** Whether a failure means the session must reconnect: expired temporary keys, or keys the provider rejects. */
export function credentialFailureReason(err: unknown): "expired" | "rejected" | undefined {
  if (!(err instanceof S3Error)) return undefined;
  if (err.diagnosis.kind === "expired") return "expired";
  const code = err.diagnosis.code;
  return code !== undefined && REJECTED_KEY_CODES.has(code) ? "rejected" : undefined;
}
