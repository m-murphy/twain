import { describe, expect, it } from "vitest";
import { createS3Client, S3Error, type S3ClientOptions, type S3Connection } from "../src/lib/s3/client";

const CREDS = {
  accessKeyId: "AKIDEXAMPLEKEYID0001",
  secretAccessKey: "secretSECRETsecret/PLUS+key0123456789abcd",
  sessionToken: "SESSIONtoken/with+chars==",
};
const T0 = Date.UTC(2026, 11, 3, 10, 0, 0);

type Reply = { status: number; body?: string } | "network";

/** Fake fetch serving scripted replies in order and recording each request. */
function fakeFetch(replies: Reply[]) {
  const requests: { method: string; url: URL; headers: Headers }[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    requests.push({ method: init?.method ?? "GET", url, headers: new Headers(init?.headers) });
    const reply = replies.shift() ?? { status: 500 };
    if (reply === "network") throw new TypeError("Failed to fetch");
    return new Response(reply.body ?? null, { status: reply.status });
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

function client(connection: S3Connection, replies: Reply[], over: Partial<S3ClientOptions> = {}) {
  const f = fakeFetch(replies);
  const c = createS3Client({
    connection,
    credentials: CREDS,
    fetch: f.fetch,
    now: () => T0,
    isOriginAllowed: () => true,
    ...over,
  });
  return { client: c, requests: f.requests };
}

const AWS: S3Connection = { provider: "aws", bucket: "my-bucket", region: "eu-west-1" };

describe("HeadBucket", () => {
  it("sends a presigned HEAD with no custom headers and resolves on 200", async () => {
    const { client: c, requests } = client(AWS, [{ status: 200 }]);
    await expect(c.headBucket()).resolves.toBeUndefined();
    expect(requests).toHaveLength(1);
    const [req] = requests;
    expect(req!.method).toBe("HEAD");
    expect(req!.url.origin).toBe("https://my-bucket.s3.eu-west-1.amazonaws.com");
    expect(req!.url.pathname).toBe("/");
    expect(req!.url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(req!.url.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(req!.url.searchParams.get("X-Amz-Date")).toBe("20261203T100000Z");
    expect(req!.url.searchParams.get("X-Amz-Security-Token")).toBe(CREDS.sessionToken);
    expect([...req!.headers.keys()]).toEqual([]);
  });

  it.each([
    [403, "forbidden"],
    [404, "not-found"],
    [301, "wrong-region"],
  ] as const)("maps a bodiless %i to %s", async (status, kind) => {
    const { client: c } = client(AWS, [{ status }]);
    const err = await c.headBucket().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(S3Error);
    expect((err as S3Error).diagnosis.kind).toBe(kind);
  });
});

describe("provider addressing", () => {
  const key = "run 1/S1_R1_001.fastq.gz";
  it.each([
    ["AWS virtual-hosted", AWS, "https://my-bucket.s3.eu-west-1.amazonaws.com", "/run%201/S1_R1_001.fastq.gz", "eu-west-1"],
    [
      "AWS with a dotted bucket forces path-style",
      { provider: "aws", bucket: "my.dotted.bucket", region: "us-west-2" },
      "https://s3.us-west-2.amazonaws.com",
      "/my.dotted.bucket/run%201/S1_R1_001.fastq.gz",
      "us-west-2",
    ],
    [
      "AWS defaults to us-east-1",
      { provider: "aws", bucket: "b-1" },
      "https://b-1.s3.us-east-1.amazonaws.com",
      "/run%201/S1_R1_001.fastq.gz",
      "us-east-1",
    ],
    [
      "R2 path-style on the account host, region auto",
      { provider: "r2", bucket: "deliveries", accountId: "0123456789abcdef0123456789abcdef" },
      "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
      "/deliveries/run%201/S1_R1_001.fastq.gz",
      "auto",
    ],
    [
      "GCS path-style on storage.googleapis.com, region auto",
      { provider: "gcs", bucket: "lab_data" },
      "https://storage.googleapis.com",
      "/lab_data/run%201/S1_R1_001.fastq.gz",
      "auto",
    ],
    [
      "MinIO path-style on the user endpoint, default us-east-1",
      { provider: "minio", bucket: "seq", endpoint: "https://minio.lab.example:9000" },
      "https://minio.lab.example:9000",
      "/seq/run%201/S1_R1_001.fastq.gz",
      "us-east-1",
    ],
    [
      "Custom path-style with a user region",
      { provider: "custom", bucket: "seq", endpoint: "https://s3.core.example/", region: "ca-central-1" },
      "https://s3.core.example",
      "/seq/run%201/S1_R1_001.fastq.gz",
      "ca-central-1",
    ],
  ] as [string, S3Connection, string, string, string][])("%s", async (_name, conn, origin, path, region) => {
    const { client: c } = client(conn, []);
    const url = new URL(await c.presignGetObject(key));
    expect(url.origin).toBe(origin);
    expect(url.pathname).toBe(path);
    expect(url.searchParams.get("X-Amz-Credential")).toBe(`${CREDS.accessKeyId}/20261203/${region}/s3/aws4_request`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
  });

  it("presigns PUT with a one-hour default expiry", async () => {
    const { client: c } = client(AWS, []);
    const url = new URL(await c.presignPutObject("twain/run/calls.tsv"));
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
  });

  it.each([
    ["an http:// endpoint", { provider: "custom", bucket: "seq", endpoint: "http://minio.local:9000" }],
    ["an endpoint with credentials", { provider: "minio", bucket: "seq", endpoint: "https://u:p@minio.local" }],
    ["a MinIO profile without an endpoint", { provider: "minio", bucket: "seq" }],
    ["an R2 account id that is not a hostname label", { provider: "r2", bucket: "b", accountId: "evil.com/x" }],
    ["a bucket with a slash", { provider: "aws", bucket: "a/b" }],
  ] as [string, S3Connection][])("rejects %s", (_name, conn) => {
    expect(() => client(conn, [])).toThrow(/endpoint|bucket|account/i);
  });

  it("refuses endpoints the deployed CSP does not allow, before any request", async () => {
    const { client: c, requests } = client(
      { provider: "custom", bucket: "seq", endpoint: "https://minio.not-allowlisted.example" },
      [{ status: 200 }],
      { isOriginAllowed: undefined },
    );
    const err = await c.headBucket().catch((e: unknown) => e);
    expect((err as S3Error).diagnosis.kind).toBe("csp-blocked");
    await expect(c.presignGetObject("k")).rejects.toThrow(S3Error);
    expect(requests).toHaveLength(0);
  });
});
