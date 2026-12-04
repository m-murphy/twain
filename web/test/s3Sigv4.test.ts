import { describe, expect, it } from "vitest";
import { canonicalize, presignUrl } from "../src/lib/s3/sigv4";

/** The AWS docs' example credentials ("Authenticating Requests: Using Query Parameters"). */
const AWS_EXAMPLE = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};
const MAY_24_2013 = Date.UTC(2013, 4, 24);

describe("presignUrl", () => {
  it("matches the published AWS S3 presigned GET example", async () => {
    const url = await presignUrl({
      method: "GET",
      origin: "https://examplebucket.s3.amazonaws.com",
      path: "/test.txt",
      region: "us-east-1",
      credentials: AWS_EXAMPLE,
      now: MAY_24_2013,
      expiresSeconds: 86400,
    });
    expect(url).toBe(
      "https://examplebucket.s3.amazonaws.com/test.txt" +
        "?X-Amz-Algorithm=AWS4-HMAC-SHA256" +
        "&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request" +
        "&X-Amz-Date=20130524T000000Z" +
        "&X-Amz-Expires=86400" +
        "&X-Amz-SignedHeaders=host" +
        "&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });
});

/**
 * Independent signature check: raw WebCrypto HMAC/SHA-256 over a literal canonical request written
 * out from the SigV4 rules, not produced by the code under test.
 */
async function referenceSignature(secret: string, scope: string, amzDateStr: string, canonicalRequest: string): Promise<string> {
  const enc = new TextEncoder();
  const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
  const h = async (key: ArrayBuffer | Uint8Array<ArrayBuffer>, data: string) =>
    crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), enc.encode(data));
  const [date, region, service] = scope.split("/") as [string, string, string];
  const key = await h(await h(await h(await h(enc.encode(`AWS4${secret}`), date), region), service), "aws4_request");
  const hashed = hex(await crypto.subtle.digest("SHA-256", enc.encode(canonicalRequest)));
  return hex(await h(key, ["AWS4-HMAC-SHA256", amzDateStr, scope, hashed].join("\n")));
}

const AUG_30_2015 = Date.UTC(2015, 7, 30, 12, 36, 0);
const base = {
  method: "GET" as const,
  origin: "https://example.amazonaws.com",
  region: "us-east-1",
  credentials: AWS_EXAMPLE,
  now: AUG_30_2015,
  expiresSeconds: 900,
};
const AUTH_QUERY =
  "X-Amz-Algorithm=AWS4-HMAC-SHA256" +
  "&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20150830%2Fus-east-1%2Fs3%2Faws4_request" +
  "&X-Amz-Date=20150830T123600Z&X-Amz-Expires=900&X-Amz-SignedHeaders=host";

describe("canonicalize (SigV4 test-suite canonicalisation cases, S3 rules)", () => {
  it.each([
    ["get-space: spaces become %20", "/example space/", "/example%20space/"],
    ["get-utf8: unicode is UTF-8 percent-encoded", "/ሴ", "/%E1%88%B4"],
    ["unreserved characters, including ~, stay literal", "/-._~0123456789AZaz", "/-._~0123456789AZaz"],
    ["S3 keeps double slashes (no path normalisation)", "//example//key", "//example//key"],
    ["S3 keeps dot segments", "/a/./b/../c", "/a/./b/../c"],
    ["reserved key characters are encoded", "/a+b=c&d!e*(f)'g", "/a%2Bb%3Dc%26d%21e%2A%28f%29%27g"],
  ])("%s", async (_name, path, canonicalPath) => {
    const form = await canonicalize({ ...base, path });
    expect(form.canonicalRequest).toBe(
      `GET\n${canonicalPath}\n${AUTH_QUERY}\nhost:example.amazonaws.com\n\nhost\nUNSIGNED-PAYLOAD`,
    );
    const url = await presignUrl({ ...base, path });
    expect(url.startsWith(`https://example.amazonaws.com${canonicalPath}?`)).toBe(true);
  });

  it("sorts query parameters by encoded name and encodes UTF-8 names and values (get-vanilla-utf8-query, query-order-key-case)", async () => {
    const form = await canonicalize({
      ...base,
      path: "/",
      query: { Param2: "value2", Param1: "value1", ሴ: "bar", "list-type": "2", prefix: "run 1/ሴ~" },
    });
    expect(form.canonicalQuery).toBe(
      `%E1%88%B4=bar&Param1=value1&Param2=value2&${AUTH_QUERY}&list-type=2&prefix=run%201%2F%E1%88%B4~`,
    );
  });

  it("signs with the expected signature for an encoded key (independent HMAC check)", async () => {
    const path = "/example bucket//ሴ~.fastq.gz";
    const url = await presignUrl({ ...base, path });
    const canonicalRequest = `GET\n/example%20bucket//%E1%88%B4~.fastq.gz\n${AUTH_QUERY}\nhost:example.amazonaws.com\n\nhost\nUNSIGNED-PAYLOAD`;
    const sig = await referenceSignature(AWS_EXAMPLE.secretAccessKey, "20150830/us-east-1/s3/aws4_request", "20150830T123600Z", canonicalRequest);
    expect(url).toBe(`https://example.amazonaws.com/example%20bucket//%E1%88%B4~.fastq.gz?${AUTH_QUERY}&X-Amz-Signature=${sig}`);
  });

  it("signs the STS session token as X-Amz-Security-Token", async () => {
    const token = "FQoGZXIvYXdzE+/token==";
    const url = await presignUrl({ ...base, path: "/k", credentials: { ...AWS_EXAMPLE, sessionToken: token } });
    const query =
      AUTH_QUERY.replace("&X-Amz-SignedHeaders", "&X-Amz-Security-Token=FQoGZXIvYXdzE%2B%2Ftoken%3D%3D&X-Amz-SignedHeaders");
    const canonicalRequest = `GET\n/k\n${query}\nhost:example.amazonaws.com\n\nhost\nUNSIGNED-PAYLOAD`;
    const sig = await referenceSignature(AWS_EXAMPLE.secretAccessKey, "20150830/us-east-1/s3/aws4_request", "20150830T123600Z", canonicalRequest);
    expect(url).toBe(`https://example.amazonaws.com/k?${query}&X-Amz-Signature=${sig}`);
  });

  it("uses region auto in the credential scope (R2, GCS)", async () => {
    const url = await presignUrl({
      ...base,
      method: "PUT",
      origin: "https://0123abcd.r2.cloudflarestorage.com",
      path: "/bucket/out.tsv",
      region: "auto",
      expiresSeconds: 3600,
    });
    const query =
      "X-Amz-Algorithm=AWS4-HMAC-SHA256" +
      "&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20150830%2Fauto%2Fs3%2Faws4_request" +
      "&X-Amz-Date=20150830T123600Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host";
    const canonicalRequest = `PUT\n/bucket/out.tsv\n${query}\nhost:0123abcd.r2.cloudflarestorage.com\n\nhost\nUNSIGNED-PAYLOAD`;
    const sig = await referenceSignature(AWS_EXAMPLE.secretAccessKey, "20150830/auto/s3/aws4_request", "20150830T123600Z", canonicalRequest);
    expect(url).toBe(`https://0123abcd.r2.cloudflarestorage.com/bucket/out.tsv?${query}&X-Amz-Signature=${sig}`);
  });

  it("signs a non-default port into the host line", async () => {
    const form = await canonicalize({ ...base, origin: "https://minio.lab.example:9000", path: "/b" });
    expect(form.canonicalRequest).toContain("\nhost:minio.lab.example:9000\n");
  });

  it("rejects expiries outside 1 second to 7 days", async () => {
    await expect(presignUrl({ ...base, path: "/k", expiresSeconds: 604_801 })).rejects.toThrow(RangeError);
    await expect(presignUrl({ ...base, path: "/k", expiresSeconds: 0 })).rejects.toThrow(RangeError);
  });
});
