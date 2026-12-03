import { describe, expect, it } from "vitest";
import { createS3Client, S3Error, type S3Connection } from "../src/lib/s3/client";
import { diagnoseS3Failure, testS3Connection } from "../src/lib/s3/connectionCheck";

const CREDS = { accessKeyId: "AKIDEXAMPLE0001", secretAccessKey: "s3cr3t/SECRET+value", sessionToken: "SESSIONtoken==" };
const MINIO: S3Connection = { provider: "minio", bucket: "seq-runs", endpoint: "https://minio.lab.example:9000" };
const AWS: S3Connection = { provider: "aws", bucket: "lab-deliveries", region: "us-east-1" };

type Reply = { status: number; body?: string } | "throw";

function fakeFetch(cors: Reply[], noCors: "opaque" | "throw" = "throw") {
  const requests: { url: string; mode?: RequestMode; method?: string }[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), mode: init?.mode, method: init?.method });
    if (init?.mode === "no-cors") {
      if (noCors === "throw") throw new TypeError("Failed to fetch");
      return new Response(null, { status: 200 });
    }
    const reply = cors.shift() ?? { status: 500 };
    if (reply === "throw") throw new TypeError("Failed to fetch");
    return new Response(reply.body ?? null, { status: reply.status });
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

function check(connection: S3Connection, cors: Reply[], opts: { noCors?: "opaque" | "throw"; allowed?: boolean; prefix?: string } = {}) {
  const f = fakeFetch(cors, opts.noCors);
  const isOriginAllowed = () => opts.allowed ?? true;
  const client = createS3Client({ connection, credentials: CREDS, fetch: f.fetch, isOriginAllowed });
  return { result: testS3Connection({ client, connection, fetch: f.fetch, prefix: opts.prefix }), requests: f.requests };
}

const noSecrets = (value: unknown) => expect(JSON.stringify(value)).not.toMatch(/AKIDEXAMPLE|s3cr3t|SESSIONtoken|X-Amz-Signature/);

describe("testS3Connection", () => {
  it("succeeds with one HEAD on the bucket", async () => {
    const { result, requests } = check(MINIO, [{ status: 200 }]);
    expect(await result).toEqual({ ok: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("HEAD");
  });

  it("rejects an endpoint outside the deployed CSP before any request, naming the self-host variable", async () => {
    const { result, requests } = check(MINIO, [], { allowed: false });
    const r = await result;
    expect(requests).toHaveLength(0);
    expect(r).toMatchObject({ ok: false, diagnosis: { code: "csp-blocked", host: "minio.lab.example:9000" } });
    expect(!r.ok && r.diagnosis.message).toMatch(/VITE_EXTRA_CONNECT_ORIGINS=https:\/\/minio\.lab\.example:9000/);
  });

  it("calls a reachable host that refuses CORS a CORS problem and offers the config", async () => {
    const { result, requests } = check(MINIO, ["throw"], { noCors: "opaque" });
    const r = await result;
    expect(r).toMatchObject({ ok: false, diagnosis: { code: "cors-blocked", showCorsConfig: true, provider: "custom" } });
    // The follow-up probe is unsigned and goes to the endpoint origin.
    expect(requests[1]).toMatchObject({ url: "https://minio.lab.example:9000/", mode: "no-cors" });
    noSecrets(r);
  });

  it("calls an unreachable host a network problem", async () => {
    const r = await check(AWS, ["throw"], { noCors: "throw" }).result;
    expect(r).toMatchObject({ ok: false, diagnosis: { code: "network", showCorsConfig: false, provider: "aws", retryable: true } });
  });

  it("maps S3 error documents onto the shared diagnosis vocabulary", async () => {
    // A HEAD 403 has no body, so the client asks again with a one-key list for the error document.
    const forbidden = await check(MINIO, [{ status: 403 }, { status: 403, body: "<Error><Code>AccessDenied</Code></Error>" }]).result;
    expect(forbidden).toMatchObject({ ok: false, diagnosis: { code: "forbidden", status: 403, title: "Access denied", providerCode: "AccessDenied" } });
    noSecrets(forbidden);

    expect(await check(AWS, [{ status: 301 }]).result).toMatchObject({ ok: false, diagnosis: { code: "wrong-region" } });

    const head404 = await check(MINIO, [{ status: 404 }]).result;
    expect(head404).toMatchObject({ ok: false, diagnosis: { code: "not-found", title: "Not found" } });
  });
});

describe("testS3Connection with a start prefix", () => {
  const LIST = `<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>`;

  it("falls back to a one-key list under the prefix when prefix-scoped keys can't HEAD the bucket", async () => {
    const { result, requests } = check(MINIO, [{ status: 403 }, { status: 200, body: LIST }], { prefix: "runs/plate-7/" });
    expect(await result).toEqual({ ok: true });
    const list = new URL(requests[1]!.url);
    expect(list.searchParams.get("prefix")).toBe("runs/plate-7/");
    expect(list.searchParams.get("max-keys")).toBe("1");
  });

  it("reports the list failure when the fallback is denied too", async () => {
    const denied = `<Error><Code>AccessDenied</Code></Error>`;
    const r = await check(MINIO, [{ status: 403 }, { status: 403, body: denied }], { prefix: "runs/" }).result;
    expect(r).toMatchObject({ ok: false, diagnosis: { code: "forbidden", providerCode: "AccessDenied" } });
  });

  it("falls back to a one-key list at the bucket root without a prefix", async () => {
    const { result, requests } = check(MINIO, [{ status: 403 }, { status: 200, body: LIST }]);
    expect(await result).toEqual({ ok: true });
    expect(requests.map((r) => r.method)).toEqual(["HEAD", "GET"]);
    expect(new URL(requests[1]!.url).searchParams.get("prefix")).toBeNull();
  });

  it("corrects a skewed clock that a bodiless HEAD 403 hid", async () => {
    const skew = "<Error><Code>RequestTimeTooSkewed</Code><ServerTime>2030-01-01T00:00:00Z</ServerTime></Error>";
    const { result, requests } = check(MINIO, [{ status: 403 }, { status: 403, body: skew }, { status: 200, body: LIST }]);
    expect(await result).toEqual({ ok: true });
    // Signed on the server's clock (to within the test's own run time).
    expect(new URL(requests[2]!.url).searchParams.get("X-Amz-Date")).toMatch(/^20300101T0000\d\dZ$/);
  });
});

describe("diagnoseS3Failure", () => {
  const ctx = (fetch: typeof globalThis.fetch) => ({ connection: AWS, fetch });
  const unused = (async () => {
    throw new Error("no request expected");
  }) as typeof globalThis.fetch;

  it("keeps the provider code, region and S3's explanation from a listing error", async () => {
    const err = new S3Error({ kind: "wrong-region", status: 301, code: "PermanentRedirect", region: "eu-west-1", message: "The bucket is in region eu-west-1. Change the region and reconnect." });
    const d = await diagnoseS3Failure(err, ctx(unused));
    expect(d).toMatchObject({ code: "wrong-region", title: "Wrong region", status: 301, providerCode: "PermanentRedirect", region: "eu-west-1", host: "lab-deliveries.s3.us-east-1.amazonaws.com" });
    expect(d.message).toMatch(/eu-west-1/);
  });

  it("names the secret key on a signature mismatch without echoing it", async () => {
    const err = new S3Error({ kind: "forbidden", status: 403, code: "SignatureDoesNotMatch", message: "The request signature was rejected. Check the secret access key (and region)." });
    const d = await diagnoseS3Failure(err, ctx(unused));
    expect(d).toMatchObject({ code: "forbidden", providerCode: "SignatureDoesNotMatch" });
    expect(d.message).toMatch(/secret access key/);
    noSecrets(d);
  });

  it("treats an unknown error as a network failure", async () => {
    const d = await diagnoseS3Failure(new Error("boom AKIDEXAMPLE0001"), ctx(unused));
    expect(d.code).toBe("network");
    noSecrets(d);
  });
});
