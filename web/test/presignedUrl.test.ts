import { describe, expect, it } from "vitest";
import {
  expiryStatus,
  guessStorageProvider,
  inspectPresignedUrl,
} from "../src/lib/cloud/presignedUrl";
import { scrubUrls } from "../src/lib/remote/fetchPlan";
import { redactUrlForDisplay } from "../src/lib/remote/presignedLinkStore";

const AWS =
  "https://my-bucket.s3.us-west-2.amazonaws.com/run1/S1_L001_R1_001.fastq.gz" +
  "?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAEXAMPLE%2F20261203%2Fus-west-2%2Fs3%2Faws4_request" +
  "&X-Amz-Date=20261203T100000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=deadbeef";

const GCS =
  "https://storage.googleapis.com/lab-bucket/S2_R2.fastq.gz" +
  "?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=svc%40p.iam.gserviceaccount.com%2F20261203%2Fauto%2Fstorage%2Fgoog4_request" +
  "&X-Goog-Date=20261203T120000Z&X-Goog-Expires=600&X-Goog-SignedHeaders=host&X-Goog-Signature=cafe";

const CLOUDFRONT_CANNED =
  "https://d111111abcdef8.cloudfront.net/S3_R1.fastq.gz?Expires=1796292000&Signature=abc~def&Key-Pair-Id=K2JCJMDEHXQW5F";

function cloudFrontPolicy(epoch: number): string {
  const json = JSON.stringify({
    Statement: [{ Resource: "https://d1.cloudfront.net/*", Condition: { DateLessThan: { "AWS:EpochTime": epoch } } }],
  });
  return btoa(json).replace(/\+/g, "-").replace(/=/g, "_").replace(/\//g, "~");
}

describe("inspectPresignedUrl expiry", () => {
  it("reads AWS SigV4 X-Amz-Date + X-Amz-Expires", () => {
    const info = inspectPresignedUrl(AWS);
    expect(info.scheme).toBe("aws-sigv4");
    expect(info.expiry).toBe(Date.UTC(2026, 11, 3, 11, 0, 0));
  });

  it("reads GCS V4 X-Goog-Date + X-Goog-Expires", () => {
    const info = inspectPresignedUrl(GCS);
    expect(info.scheme).toBe("gcs-v4");
    expect(info.expiry).toBe(Date.UTC(2026, 11, 3, 12, 10, 0));
  });

  it("reads CloudFront canned-policy Expires (epoch seconds)", () => {
    const info = inspectPresignedUrl(CLOUDFRONT_CANNED);
    expect(info.scheme).toBe("cloudfront");
    expect(info.expiry).toBe(1796292000 * 1000);
  });

  it("reads CloudFront custom-policy DateLessThan", () => {
    const url = `https://d1.cloudfront.net/a_R1.fq.gz?Policy=${cloudFrontPolicy(1796295600)}&Signature=x&Key-Pair-Id=K`;
    const info = inspectPresignedUrl(url);
    expect(info.scheme).toBe("cloudfront");
    expect(info.expiry).toBe(1796295600 * 1000);
  });

  it("reads legacy SigV2 / GCS V2 Expires", () => {
    expect(inspectPresignedUrl("https://b.s3.amazonaws.com/k_R1.fq.gz?AWSAccessKeyId=AK&Expires=1796292000&Signature=s").expiry).toBe(
      1796292000 * 1000
    );
    expect(
      inspectPresignedUrl("https://storage.googleapis.com/b/k?GoogleAccessId=a&Expires=1796292000&Signature=s").expiry
    ).toBe(1796292000 * 1000);
  });

  it("matches parameter names case-insensitively", () => {
    const info = inspectPresignedUrl("https://h.example/k?x-amz-date=20261203T100000Z&x-amz-expires=60&x-amz-signature=s");
    expect(info.expiry).toBe(Date.UTC(2026, 11, 3, 10, 1, 0));
  });

  it("leaves expiry undefined for unsigned or malformed URLs", () => {
    expect(inspectPresignedUrl("https://example.org/a_R1.fastq.gz").expiry).toBeUndefined();
    expect(inspectPresignedUrl("https://example.org/a_R1.fastq.gz").scheme).toBe("unsigned");
    expect(inspectPresignedUrl("https://h/k?X-Amz-Date=garbage&X-Amz-Expires=60&X-Amz-Signature=s").expiry).toBeUndefined();
    expect(inspectPresignedUrl("https://h/k?Policy=%%%&Signature=s&Key-Pair-Id=K").expiry).toBeUndefined();
    expect(inspectPresignedUrl("not a url").expiry).toBeUndefined();
  });
});

describe("inspectPresignedUrl naming", () => {
  it("derives the percent-decoded file name from the last path segment and drops the query", () => {
    const info = inspectPresignedUrl("https://h.example/dir/My%20Sample_R1.fastq.gz?X-Amz-Signature=s#frag");
    expect(info.fileName).toBe("My Sample_R1.fastq.gz");
    expect(info.host).toBe("h.example");
    expect(info.displayUrl).toBe("https://h.example/dir/My%20Sample_R1.fastq.gz");
  });

  it("keeps a malformed percent escape as-is", () => {
    expect(inspectPresignedUrl("https://h.example/bad%E0_R1.fq.gz").fileName).toBe("bad%E0_R1.fq.gz");
  });
});

describe("redaction (foundation sanitisers on presigned URLs)", () => {
  it("removes every signature-bearing query string from a URL", () => {
    for (const url of [AWS, GCS, CLOUDFRONT_CANNED]) {
      const red = redactUrlForDisplay(url);
      expect(red).not.toMatch(/Signature|Credential|Key-Pair-Id|\?/);
    }
    expect(redactUrlForDisplay(AWS)).toBe("https://my-bucket.s3.us-west-2.amazonaws.com/run1/S1_L001_R1_001.fastq.gz");
  });

  it("scrubs signed URLs embedded in free text", () => {
    const text = `TypeError: Failed to fetch ${AWS} and also <${GCS}>`;
    const red = scrubUrls(text);
    expect(red).not.toMatch(/Signature|Credential|deadbeef|cafe/);
    expect(red).toContain("https://storage.googleapis.com/lab-bucket/S2_R2.fastq.gz");
  });
});

describe("guessStorageProvider", () => {
  it.each([
    ["https://b.s3.us-east-1.amazonaws.com/k", "aws"],
    ["https://s3.amazonaws.com/b/k", "aws"],
    ["https://acct.r2.cloudflarestorage.com/b/k", "r2"],
    ["https://storage.googleapis.com/b/k", "gcs"],
    ["https://b.storage.googleapis.com/k", "gcs"],
    ["https://d1.cloudfront.net/k", "cloudfront"],
    ["https://minio.lab.example.org:9000/b/k", "custom"],
  ])("%s → %s", (url, provider) => {
    expect(guessStorageProvider(url)).toBe(provider);
  });
});

describe("expiryStatus", () => {
  const now = Date.UTC(2026, 11, 3, 10, 0, 0);
  it("flags expired, soon and ok links, and unknown when there is no expiry", () => {
    expect(expiryStatus(now - 1, now)).toBe("expired");
    expect(expiryStatus(now, now)).toBe("expired");
    expect(expiryStatus(now + 30 * 60_000, now)).toBe("soon");
    expect(expiryStatus(now + 3 * 3600_000, now)).toBe("ok");
    expect(expiryStatus(undefined, now)).toBe("unknown");
  });

  it("uses the caller's horizon (for example the run's ETA) for 'soon'", () => {
    expect(expiryStatus(now + 3 * 3600_000, now, { soonWithinMs: 4 * 3600_000 })).toBe("soon");
  });
});
