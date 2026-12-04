import { describe, expect, it } from "vitest";
import { redactUrlForDisplay } from "../src/lib/remote/presignedLinkStore";
import { containsSecret } from "../src/lib/secrets";
import { createS3Client, S3Error, type S3ClientOptions, type S3Connection } from "../src/lib/s3/client";
import { diagnoseS3Failure, testS3Connection } from "../src/lib/s3/connectionCheck";
import { errorXml, fakeS3Fetch, listXml, type S3Reply } from "./fixtures/fakeS3";

const CREDS = {
  accessKeyId: "AKIDEXAMPLEKEYID0001",
  secretAccessKey: "secretSECRETsecret/PLUS+key0123456789abcd",
  sessionToken: "SESSIONtoken/with+chars==",
};
const T0 = Date.UTC(2026, 11, 3, 10, 0, 0);

function client(connection: S3Connection, replies: S3Reply[], over: Partial<S3ClientOptions> = {}) {
  const f = fakeS3Fetch(replies);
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

const page1 = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>my-bucket</Name><Prefix>run 1/</Prefix><KeyCount>3</KeyCount><MaxKeys>2</MaxKeys><Delimiter>/</Delimiter>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>1ueGcxLPRx1Tr/XYExHnhbYLgveDs2J/wm36Hy4vbOwM=</NextContinuationToken>
  <Contents><Key>run 1/S1 &amp; ctrl_R1_001.fastq.gz</Key><LastModified>2026-11-30T09:00:00.000Z</LastModified><ETag>&quot;9b2cf535f27731c974343645a3985328&quot;</ETag><Size>1048576</Size><StorageClass>STANDARD</StorageClass></Contents>
  <Contents><Key>run 1/ሴ&lt;odd&gt;_R2_001.fastq.gz</Key><Size>2048</Size></Contents>
  <CommonPrefixes><Prefix>run 1/plate A/</Prefix></CommonPrefixes>
</ListBucketResult>`;
const page2 = `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>my-bucket</Name><Prefix>run 1/</Prefix><IsTruncated>false</IsTruncated>
  <Contents><Key>run 1/SampleSheet.csv</Key><Size>512</Size></Contents>
  <CommonPrefixes><Prefix>run 1/plate B/</Prefix></CommonPrefixes>
</ListBucketResult>`;
const empty = `<ListBucketResult><Name>my-bucket</Name><Prefix>x</Prefix><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>`;

describe("ListObjectsV2", () => {
  it("lists one level with delimiter /, decoding keys, sizes and common prefixes", async () => {
    const { client: c, requests } = client(AWS, [{ status: 200, body: page1 }]);
    const page = await c.listObjects({ prefix: "run 1/" });
    expect(page).toEqual({
      objects: [
        {
          key: "run 1/S1 & ctrl_R1_001.fastq.gz",
          size: 1048576,
          lastModified: "2026-11-30T09:00:00.000Z",
          etag: '"9b2cf535f27731c974343645a3985328"',
        },
        { key: "run 1/ሴ<odd>_R2_001.fastq.gz", size: 2048 },
      ],
      commonPrefixes: ["run 1/plate A/"],
      isTruncated: true,
      nextContinuationToken: "1ueGcxLPRx1Tr/XYExHnhbYLgveDs2J/wm36Hy4vbOwM=",
    });
    const url = requests[0]!.url;
    expect(requests[0]!.method).toBe("GET");
    expect(url.pathname).toBe("/");
    expect(url.search).toContain("delimiter=%2F");
    expect(url.search).toContain("list-type=2");
    expect(url.search).toContain("prefix=run%201%2F");
  });

  it("follows continuation tokens across pages", async () => {
    const { client: c, requests } = client({ provider: "minio", bucket: "seq", endpoint: "https://minio.lab.example" }, [
      { status: 200, body: page1 },
      { status: 200, body: page2 },
    ]);
    const pages = [];
    for await (const page of c.listAllPages({ prefix: "run 1/" })) pages.push(page);
    expect(pages.flatMap((p) => p.objects.map((o) => o.key))).toEqual([
      "run 1/S1 & ctrl_R1_001.fastq.gz",
      "run 1/ሴ<odd>_R2_001.fastq.gz",
      "run 1/SampleSheet.csv",
    ]);
    expect(pages.flatMap((p) => p.commonPrefixes)).toEqual(["run 1/plate A/", "run 1/plate B/"]);
    expect(requests.map((r) => r.url.pathname)).toEqual(["/seq", "/seq"]);
    expect(requests[0]!.url.searchParams.has("continuation-token")).toBe(false);
    expect(requests[1]!.url.searchParams.get("continuation-token")).toBe("1ueGcxLPRx1Tr/XYExHnhbYLgveDs2J/wm36Hy4vbOwM=");
    expect(requests[1]!.url.search).toContain("continuation-token=1ueGcxLPRx1Tr%2FXYExHnhbYLgveDs2J%2Fwm36Hy4vbOwM%3D");
  });

  it.each([
    ["the exact key exists", `<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>out/calls.tsv</Key><Size>1</Size></Contents></ListBucketResult>`, true],
    ["only a longer key shares the prefix", `<ListBucketResult><Contents><Key>out/calls.tsv.bak</Key><Size>1</Size></Contents></ListBucketResult>`, false],
    ["nothing matches", empty, false],
  ])("objectExists: %s", async (_name, body, exists) => {
    const { client: c, requests } = client(AWS, [{ status: 200, body }]);
    await expect(c.objectExists("out/calls.tsv")).resolves.toBe(exists);
    const q = requests[0]!.url.searchParams;
    expect(q.get("prefix")).toBe("out/calls.tsv");
    expect(q.get("max-keys")).toBe("1");
    expect(q.has("delimiter")).toBe(false);
  });
});

/** An error document that also echoes the fields S3 includes on signature failures (all secret-bearing). */
const errorDoc = (code: string, extra = "") =>
  errorXml(
    code,
    `${extra}<AWSAccessKeyId>${CREDS.accessKeyId}</AWSAccessKeyId><StringToSign>AWS4-HMAC-SHA256 secretSECRET</StringToSign>` +
      `<SignatureProvided>abcdef0123</SignatureProvided><RequestId>4442587FB7D0A2F9</RequestId>`
  );

describe("S3 error mapping", () => {
  it.each([
    ["AccessDenied", 403, "forbidden"],
    ["InvalidAccessKeyId", 403, "forbidden"],
    ["SignatureDoesNotMatch", 403, "forbidden"],
    ["ExpiredToken", 400, "expired"],
    ["NoSuchBucket", 404, "not-found"],
    ["NoSuchKey", 404, "not-found"],
    ["PermanentRedirect", 301, "wrong-region"],
    ["AuthorizationHeaderMalformed", 400, "wrong-region"],
  ] as const)("%s (HTTP %i) → %s", async (code, status, kind) => {
    const { client: c } = client(AWS, [{ status, body: errorDoc(code) }]);
    const err = (await c.listObjects().catch((e: unknown) => e)) as S3Error;
    expect(err).toBeInstanceOf(S3Error);
    expect(err.diagnosis).toMatchObject({ kind, code, status });
    expect(err.retryable).toBe(false);
  });

  it.each([
    ["AuthorizationHeaderMalformed with <Region>", errorDoc("AuthorizationHeaderMalformed", "<Region>eu-central-1</Region>")],
    ["PermanentRedirect with <Endpoint>", errorDoc("PermanentRedirect", "<Endpoint>my-bucket.s3.eu-central-1.amazonaws.com</Endpoint><Bucket>my-bucket</Bucket>")],
    [
      "AuthorizationQueryParametersError naming the expected region",
      `<Error><Code>AuthorizationQueryParametersError</Code><Message>Error parsing the X-Amz-Credential parameter; the region 'eu-west-1' is wrong; expecting 'eu-central-1'</Message><Region>eu-central-1</Region></Error>`,
    ],
  ])("wrong region extracts the suggested region: %s", async (_name, body) => {
    const { client: c } = client(AWS, [{ status: 400, body }]);
    const err = (await c.listObjects().catch((e: unknown) => e)) as S3Error;
    expect(err.diagnosis.kind).toBe("wrong-region");
    expect(err.diagnosis.region).toBe("eu-central-1");
    expect(err.message).toContain("eu-central-1");
  });

  it("RequestTimeTooSkewed retries once with the server's clock offset and keeps it", async () => {
    const skew = errorDoc(
      "RequestTimeTooSkewed",
      "<RequestTime>20261203T100000Z</RequestTime><ServerTime>2026-12-03T10:20:00Z</ServerTime><MaxAllowedSkewMilliseconds>900000</MaxAllowedSkewMilliseconds>",
    );
    const { client: c, requests } = client(AWS, [{ status: 403, body: skew }, { status: 200, body: empty }, { status: 200 }]);
    await expect(c.listObjects()).resolves.toMatchObject({ objects: [] });
    expect(requests.map((r) => r.url.searchParams.get("X-Amz-Date"))).toEqual(["20261203T100000Z", "20261203T102000Z"]);
    expect(c.clockOffsetMs).toBe(20 * 60 * 1000);
    await c.headBucket();
    expect(requests[2]!.url.searchParams.get("X-Amz-Date")).toBe("20261203T102000Z");
    expect(new URL(await c.presignPutObject("k")).searchParams.get("X-Amz-Date")).toBe("20261203T102000Z");
  });

  it("follows a bodiless HEAD 403 with a one-key list, so a skewed clock is read from its error body and corrected", async () => {
    const skew = errorDoc("RequestTimeTooSkewed", "<ServerTime>2026-12-03T10:20:00Z</ServerTime>");
    const { client: c, requests } = client(AWS, [{ status: 403 }, { status: 403, body: skew }, { status: 200, body: empty }]);
    await expect(c.headBucket()).resolves.toBeUndefined();
    expect(requests.map((r) => r.method)).toEqual(["HEAD", "GET", "GET"]);
    expect(requests[1]!.url.searchParams.get("list-type")).toBe("2");
    expect(requests[1]!.url.searchParams.get("max-keys")).toBe("1");
    expect(requests[2]!.url.searchParams.get("X-Amz-Date")).toBe("20261203T102000Z");
    expect(c.clockOffsetMs).toBe(20 * 60 * 1000);
  });

  it("reports the list's diagnosis when a HEAD 403 is followed by a denied list", async () => {
    const { client: c, requests } = client(AWS, [{ status: 403 }, { status: 403, body: errorDoc("AccessDenied") }]);
    const err = (await c.headBucket().catch((e: unknown) => e)) as S3Error;
    expect(err).toBeInstanceOf(S3Error);
    expect(err.diagnosis).toMatchObject({ kind: "forbidden", status: 403, code: "AccessDenied" });
    expect(requests.map((r) => r.method)).toEqual(["HEAD", "GET"]);
  });

  it("gives up with a clock-skew diagnosis when the retry is still skewed", async () => {
    const skew = errorDoc("RequestTimeTooSkewed", "<ServerTime>2026-12-03T10:20:00Z</ServerTime>");
    const { client: c, requests } = client(AWS, [{ status: 403, body: skew }, { status: 403, body: skew }]);
    const err = (await c.listObjects().catch((e: unknown) => e)) as S3Error;
    expect(err.diagnosis).toMatchObject({ kind: "clock-skew", code: "RequestTimeTooSkewed" });
    expect(requests).toHaveLength(2);
  });

  it("treats a network/CORS TypeError as a retryable network diagnosis", async () => {
    const { client: c } = client(AWS, ["network"]);
    const err = (await c.headBucket().catch((e: unknown) => e)) as S3Error;
    expect(err.diagnosis).toEqual(expect.objectContaining({ kind: "network", status: null }));
    expect(err.retryable).toBe(true);
  });

  it("marks 5xx responses retryable", async () => {
    const { client: c } = client(AWS, [{ status: 503, body: errorDoc("SlowDown") }]);
    const err = (await c.listObjects().catch((e: unknown) => e)) as S3Error;
    expect(err.diagnosis).toMatchObject({ kind: "network", status: 503, code: "SlowDown" });
    expect(err.retryable).toBe(true);
  });
});

describe("secrets", () => {
  const secrets = [CREDS.secretAccessKey, CREDS.accessKeyId, CREDS.sessionToken, "X-Amz-Signature", "secretSECRET", "abcdef0123"];

  it("never puts credentials or signatures in thrown errors", async () => {
    const bodies = ["AccessDenied", "SignatureDoesNotMatch", "InvalidAccessKeyId", "ExpiredToken", "SlowDown"].map((code) => ({
      status: 403,
      body: errorDoc(code),
    }));
    for (const reply of [...bodies, "network" as const]) {
      const { client: c } = client(AWS, [reply]);
      const err = (await c.listObjects().catch((e: unknown) => e)) as S3Error;
      const text = `${err.message}\n${err.stack}\n${JSON.stringify(err)}\n${JSON.stringify(err.diagnosis)}`;
      for (const s of secrets) expect(text).not.toContain(s);
      expect(err.message).not.toContain("Details for");
    }
  });

  it("only the presigned URL itself carries credentials, and the display sanitiser redacts it", async () => {
    const { client: c } = client(AWS, [{ status: 200, body: page2 }]);
    const page = JSON.stringify(await c.listObjects());
    for (const s of secrets) expect(page).not.toContain(s);
    const url = await c.presignGetObject("run 1/S1_R1_001.fastq.gz");
    expect(url).not.toContain(CREDS.secretAccessKey);
    expect(containsSecret(url)).toBe(true);
    expect(redactUrlForDisplay(url)).toBe("https://my-bucket.s3.eu-west-1.amazonaws.com/run%201/S1_R1_001.fastq.gz");
  });
});

const MINIO: S3Connection = { provider: "minio", bucket: "seq-runs", endpoint: "https://minio.lab.example:9000" };
const LAB_AWS: S3Connection = { provider: "aws", bucket: "lab-deliveries", region: "us-east-1" };

/** A connection check over scripted CORS replies; the unsigned `no-cors` follow-up probe is opaque or fails. */
function check(connection: S3Connection, cors: S3Reply[], opts: { noCors?: "opaque" | "network"; allowed?: boolean; prefix?: string } = {}) {
  const f = fakeS3Fetch((req) => (req.mode === "no-cors" ? (opts.noCors === "opaque" ? { status: 200 } : "network") : (cors.shift() ?? { status: 500 })));
  const isOriginAllowed = () => opts.allowed ?? true;
  const client = createS3Client({ connection, credentials: CREDS, fetch: f.fetch, isOriginAllowed });
  return { result: testS3Connection({ client, connection, fetch: f.fetch, prefix: opts.prefix }), requests: f.requests };
}

const noSecrets = (value: unknown) => expect(JSON.stringify(value)).not.toMatch(/AKIDEXAMPLE|secretSECRET|SESSIONtoken|X-Amz-Signature/);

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
    const { result, requests } = check(MINIO, ["network"], { noCors: "opaque" });
    const r = await result;
    expect(r).toMatchObject({ ok: false, diagnosis: { code: "cors-blocked", showCorsConfig: true, provider: "custom" } });
    // The follow-up probe is unsigned and goes to the endpoint origin.
    expect(requests[1]).toMatchObject({ url: new URL("https://minio.lab.example:9000/"), mode: "no-cors" });
    noSecrets(r);
  });

  it("calls an unreachable host a network problem", async () => {
    const r = await check(LAB_AWS, ["network"], { noCors: "network" }).result;
    expect(r).toMatchObject({ ok: false, diagnosis: { code: "network", showCorsConfig: false, provider: "aws", retryable: true } });
  });

  it("maps S3 error documents onto the shared diagnosis vocabulary", async () => {
    // A HEAD 403 has no body, so the client asks again with a one-key list for the error document.
    const forbidden = await check(MINIO, [{ status: 403 }, { status: 403, body: "<Error><Code>AccessDenied</Code></Error>" }]).result;
    expect(forbidden).toMatchObject({ ok: false, diagnosis: { code: "forbidden", status: 403, title: "Access denied", providerCode: "AccessDenied" } });
    noSecrets(forbidden);

    expect(await check(LAB_AWS, [{ status: 301 }]).result).toMatchObject({ ok: false, diagnosis: { code: "wrong-region" } });

    const head404 = await check(MINIO, [{ status: 404 }]).result;
    expect(head404).toMatchObject({ ok: false, diagnosis: { code: "not-found", title: "Not found" } });
  });
});

describe("testS3Connection with a start prefix", () => {
  it("falls back to a one-key list under the prefix when prefix-scoped keys can't HEAD the bucket", async () => {
    const { result, requests } = check(MINIO, [{ status: 403 }, { status: 200, body: listXml() }], { prefix: "runs/plate-7/" });
    expect(await result).toEqual({ ok: true });
    const list = requests[1]!.url;
    expect(list.searchParams.get("prefix")).toBe("runs/plate-7/");
    expect(list.searchParams.get("max-keys")).toBe("1");
  });

});

describe("diagnoseS3Failure", () => {
  const ctx = (fetch: typeof globalThis.fetch) => ({ connection: LAB_AWS, fetch });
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
