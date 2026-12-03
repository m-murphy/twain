import { describe, expect, it } from "vitest";
import { diagnoseFetch, parseProviderErrorBody } from "../src/lib/cloud/fetchDiagnosis";

const NOW = Date.UTC(2026, 11, 3, 10, 30, 0);
const URL_OK = "https://b.s3.us-west-2.amazonaws.com/S1_R1.fq.gz?X-Amz-Date=20261203T100000Z&X-Amz-Expires=3600&X-Amz-Signature=sekrit";
const URL_EXPIRED = "https://b.s3.us-west-2.amazonaws.com/S1_R1.fq.gz?X-Amz-Date=20261203T100000Z&X-Amz-Expires=60&X-Amz-Signature=sekrit";
const MINIO = "https://minio.lab.example.org:9000/b/S1_R1.fq.gz?X-Amz-Signature=sekrit";
const typeError = { kind: "error", error: new TypeError("Failed to fetch") } as const;

function s3Error(code: string, message = "", extra = ""): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>${message}</Message>${extra}<RequestId>R</RequestId></Error>`;
}

describe("diagnoseFetch", () => {
  it("returns null for a successful (or partial-content) response", () => {
    expect(diagnoseFetch({ url: URL_OK, cspAllowed: true, now: NOW, outcome: { kind: "response", status: 206 } })).toBeNull();
    expect(diagnoseFetch({ url: URL_OK, cspAllowed: true, now: NOW, outcome: { kind: "response", status: 200 } })).toBeNull();
  });

  it("csp-blocked: host not in the deployed policy, before any request, with self-host guidance", () => {
    const d = diagnoseFetch({ url: MINIO, cspAllowed: false, now: NOW })!;
    expect(d.code).toBe("csp-blocked");
    expect(d.retryable).toBe(false);
    expect(d.message).toContain("minio.lab.example.org:9000");
    expect(d.message).toContain("VITE_EXTRA_CONNECT_ORIGINS=https://minio.lab.example.org:9000");
  });

  it("csp-blocked: a securitypolicyviolation was observed even though the registry allowed it", () => {
    const d = diagnoseFetch({ url: URL_OK, cspAllowed: true, cspViolationObserved: true, now: NOW, outcome: typeError })!;
    expect(d.code).toBe("csp-blocked");
  });

  it("cors-blocked: CORS fetch threw but the no-cors follow-up got an opaque response", () => {
    const d = diagnoseFetch({ url: URL_OK, cspAllowed: true, now: NOW, outcome: typeError, noCorsOutcome: "opaque" })!;
    expect(d.code).toBe("cors-blocked");
    expect(d.showCorsConfig).toBe(true);
    expect(d.provider).toBe("aws");
  });

  it("network: CORS fetch threw and the no-cors follow-up failed too (or wasn't tried)", () => {
    expect(diagnoseFetch({ url: URL_OK, cspAllowed: true, now: NOW, outcome: typeError, noCorsOutcome: "error" })).toMatchObject({
      code: "network",
      retryable: true,
      showCorsConfig: false,
    });
    expect(diagnoseFetch({ url: URL_OK, cspAllowed: true, now: NOW, outcome: typeError })!.code).toBe("network");
  });

  it("expired: the URL's own expiry has passed, whatever the transport said", () => {
    for (const outcome of [typeError, { kind: "response", status: 403 } as const]) {
      const d = diagnoseFetch({ url: URL_EXPIRED, cspAllowed: true, now: NOW, outcome, noCorsOutcome: "opaque" })!;
      expect(d.code).toBe("expired");
      expect(d.retryable).toBe(false);
    }
  });

  it("expired: S3 'Request has expired' and ExpiredToken bodies", () => {
    const body = s3Error("AccessDenied", "Request has expired");
    expect(diagnoseFetch({ url: MINIO, cspAllowed: true, outcome: { kind: "response", status: 403, body } })!.code).toBe("expired");
    const tok = s3Error("ExpiredToken", "The provided token has expired.");
    expect(diagnoseFetch({ url: MINIO, cspAllowed: true, outcome: { kind: "response", status: 400, body: tok } })!.code).toBe("expired");
  });

  it("forbidden: 401/403 and denial codes", () => {
    expect(diagnoseFetch({ url: URL_OK, cspAllowed: true, now: NOW, outcome: { kind: "response", status: 403 } })!.code).toBe("forbidden");
    expect(diagnoseFetch({ url: URL_OK, cspAllowed: true, now: NOW, outcome: { kind: "response", status: 401 } })!.code).toBe("forbidden");
    const d = diagnoseFetch({
      url: URL_OK,
      cspAllowed: true,
      now: NOW,
      outcome: { kind: "response", status: 403, body: s3Error("SignatureDoesNotMatch", "The request signature we calculated does not match") },
    })!;
    expect(d).toMatchObject({ code: "forbidden", providerCode: "SignatureDoesNotMatch" });
  });

  it("not-found: 404 and NoSuchKey/NoSuchBucket", () => {
    expect(diagnoseFetch({ url: URL_OK, cspAllowed: true, now: NOW, outcome: { kind: "response", status: 404 } })!.code).toBe("not-found");
    const body = s3Error("NoSuchBucket", "The specified bucket does not exist");
    expect(diagnoseFetch({ url: URL_OK, cspAllowed: true, now: NOW, outcome: { kind: "response", status: 404, body } })).toMatchObject({
      code: "not-found",
      providerCode: "NoSuchBucket",
    });
  });

  it("wrong-region: PermanentRedirect / AuthorizationHeaderMalformed, with the region when present", () => {
    const body = s3Error("AuthorizationHeaderMalformed", "the region 'us-east-1' is wrong; expecting 'eu-west-1'", "<Region>eu-west-1</Region>");
    const d = diagnoseFetch({ url: URL_OK, cspAllowed: true, now: NOW, outcome: { kind: "response", status: 400, body } })!;
    expect(d).toMatchObject({ code: "wrong-region", region: "eu-west-1" });
    expect(d.message).toContain("eu-west-1");
    expect(diagnoseFetch({ url: URL_OK, cspAllowed: true, now: NOW, outcome: { kind: "response", status: 301 } })!.code).toBe(
      "wrong-region"
    );
  });

  it("clock-skew: RequestTimeTooSkewed", () => {
    const body = s3Error("RequestTimeTooSkewed", "The difference between the request time and the current time is too large.");
    expect(diagnoseFetch({ url: URL_OK, cspAllowed: true, now: NOW, outcome: { kind: "response", status: 403, body } })!.code).toBe(
      "clock-skew"
    );
  });

  it("accepts a provider error code parsed elsewhere (e.g. by an S3 XML client) and extra code mappings", () => {
    expect(
      diagnoseFetch({ url: URL_OK, cspAllowed: true, now: NOW, outcome: { kind: "response", status: 403, errorCode: "InvalidAccessKeyId" } })!
        .code
    ).toBe("forbidden");
    expect(
      diagnoseFetch({
        url: URL_OK,
        cspAllowed: true,
        now: NOW,
        outcome: { kind: "response", status: 409, errorCode: "BucketGone" },
        providerCodes: { BucketGone: "not-found" },
      })!.code
    ).toBe("not-found");
  });

  it("http-error: other statuses, retryable for 429 and 5xx", () => {
    expect(diagnoseFetch({ url: URL_OK, cspAllowed: true, now: NOW, outcome: { kind: "response", status: 503 } })).toMatchObject({
      code: "http-error",
      retryable: true,
      status: 503,
    });
    expect(diagnoseFetch({ url: URL_OK, cspAllowed: true, now: NOW, outcome: { kind: "response", status: 400 } })).toMatchObject({
      code: "http-error",
      retryable: false,
    });
  });

  it("never echoes a signature, even when the body or error message contains the signed URL", () => {
    const outcomes = [
      { kind: "error", error: new TypeError(`Failed to fetch ${URL_OK}`) } as const,
      { kind: "response", status: 403, body: s3Error("AccessDenied", `Denied for ${URL_OK}`) } as const,
      { kind: "response", status: 500, body: `oops ${URL_OK}` } as const,
    ];
    for (const outcome of outcomes) {
      const d = diagnoseFetch({ url: URL_OK, cspAllowed: true, now: NOW, outcome, subject: "S1_R1.fq.gz" })!;
      expect(JSON.stringify(d)).not.toMatch(/sekrit|X-Amz/);
    }
  });
});

describe("parseProviderErrorBody", () => {
  it("extracts code, message and region from S3/GCS XML errors without DOMParser", () => {
    expect(parseProviderErrorBody(s3Error("NoSuchKey", "The specified key does not exist.", "<Region>us-east-2</Region>"))).toEqual({
      code: "NoSuchKey",
      message: "The specified key does not exist.",
      region: "us-east-2",
    });
    expect(parseProviderErrorBody("<html>nope</html>")).toEqual({});
    expect(parseProviderErrorBody(undefined)).toEqual({});
  });
});
