import { describe, expect, it } from "vitest";
import { containsSecret, isShareableUrl } from "../src/lib/secrets";
import { assertInputSourceSecretFree } from "../src/lib/inputSources";

const SECRETS = [
  "https://b.s3.amazonaws.com/k?X-Amz-Signature=abc",
  "X-Amz-Credential=AKIA/2026/us-east-1",
  "X-Goog-Signature=abc",
  "X-Goog-Credential=svc@proj",
  "Signature=abc",
  "access_token=abc",
  "refresh_token=abc",
  "token=abc",
  "Authorization: Basic abc",
  "Bearer abc",
];

describe("shared secret detector", () => {
  it("flags every credential and signed-URL fragment either guard used to know", () => {
    for (const s of SECRETS) expect(containsSecret(s), s).toBe(true);
    expect(containsSecret("Plate7_S1_R1.fastq.gz")).toBe(false);
  });

  it("is the detector input-source provenance uses", () => {
    for (const s of SECRETS) {
      expect(
        () => assertInputSourceSecretFree({ sample: "S1", provider: "s3", mates: [], attributes: { h: s } }),
        s
      ).toThrow(/credential or signed URL/);
    }
  });

  it("keeps only links without secrets, query strings or local paths", () => {
    expect(isShareableUrl("https://drive.google.com/drive/folders/abc")).toBe(true);
    expect(isShareableUrl("https://x.example/f?sig=1")).toBe(false);
    expect(isShareableUrl("file:///Users/me/run")).toBe(false);
    expect(isShareableUrl("https://x.example/Bearer abc")).toBe(false);
  });
});
