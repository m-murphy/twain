import { describe, expect, it } from "vitest";
import {
  REMOTE_FASTQ_KINDS,
  isRemoteFastq,
  normalizeRemoteFastq,
  type RemoteFastqFile,
} from "../src/types";
import { createPresignedLinkStore, redactUrlForDisplay } from "../src/lib/remote/presignedLinkStore";

const SECRET_KEYS = /token|secret|password|signature|credential|authorization|accesskey|signedurl/i;

const samples: RemoteFastqFile[] = [
  {
    kind: "basespace",
    name: "S1_R1_001.fastq.gz",
    size: 100,
    fileId: "f1",
    apiBase: "https://api.basespace.illumina.com",
    projectId: "p1",
    datasetId: "d1",
    appSessionId: "a1",
    expectedMd5: "0cc175b9c0f1b6a831c399e269772661",
    chemistryHint: "2colour",
    sourceAttributes: { project: "P" },
  },
  {
    kind: "presigned",
    name: "S1_R2_001.fastq.gz",
    size: null,
    linkId: "link-1",
    displayUrl: "https://bucket.s3.amazonaws.com/S1_R2_001.fastq.gz",
  },
  {
    kind: "s3",
    name: "S2_R1.fastq.gz",
    size: 5,
    connectionId: "c1",
    endpointHost: "s3.us-west-2.amazonaws.com",
    bucket: "b",
    key: "runs/S2_R1.fastq.gz",
    region: "us-west-2",
    addressing: "virtual",
  },
  { kind: "gdrive", name: "S3_R1.fastq.gz", size: 9, fileId: "g1", resourceKey: "rk", parentId: "pa" },
  {
    kind: "ena",
    name: "SRR1_1.fastq.gz",
    size: 10,
    url: "https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR1/SRR1_1.fastq.gz",
    runAccession: "SRR1",
    mate: 1,
  },
];

function allKeys(v: unknown, out: string[] = []): string[] {
  if (v && typeof v === "object") {
    for (const [k, child] of Object.entries(v)) {
      out.push(k);
      allKeys(child, out);
    }
  }
  return out;
}

describe("remote FASTQ descriptors", () => {
  it("declares all five provider kinds", () => {
    expect([...REMOTE_FASTQ_KINDS].sort()).toEqual(["basespace", "ena", "gdrive", "presigned", "s3"]);
  });

  it("recognises every known kind and rejects files and unknown kinds", () => {
    for (const d of samples) expect(isRemoteFastq(d)).toBe(true);
    expect(isRemoteFastq(new File([], "x.fastq.gz"))).toBe(false);
    expect(isRemoteFastq({ kind: "dropbox", name: "x", size: 1 } as unknown as RemoteFastqFile)).toBe(false);
  });

  it("survives structuredClone and carries no secret-bearing fields", () => {
    for (const d of samples) {
      expect(structuredClone(d)).toEqual(d);
      for (const k of allKeys(d)) expect(k).not.toMatch(SECRET_KEYS);
      expect(JSON.stringify(d)).not.toMatch(/X-Amz-Signature|access_token|\?/);
    }
  });

  it("drops a legacy BaseSpace accessToken on normalisation", () => {
    const legacy = {
      kind: "basespace" as const,
      fileId: "f9",
      name: "L_R1.fastq.gz",
      size: 3,
      apiBase: "https://api.basespace.illumina.com",
      accessToken: "secret-tok",
    };
    const norm = normalizeRemoteFastq(legacy);
    expect(norm).toEqual({
      kind: "basespace",
      fileId: "f9",
      name: "L_R1.fastq.gz",
      size: 3,
      apiBase: "https://api.basespace.illumina.com",
    });
    expect(JSON.stringify(norm)).not.toContain("secret-tok");
  });
});

describe("presigned link store", () => {
  it("keeps signed URLs in memory only and hands out a redacted display URL", () => {
    const store = createPresignedLinkStore();
    const signed = "https://bucket.s3.amazonaws.com/a/b.fastq.gz?X-Amz-Signature=abc&X-Amz-Credential=k#frag";
    const { linkId, displayUrl } = store.put(signed);
    expect(displayUrl).toBe("https://bucket.s3.amazonaws.com/a/b.fastq.gz");
    expect(store.get(linkId)).toBe(signed);
    store.delete(linkId);
    expect(store.get(linkId)).toBeUndefined();
  });

  it("redacts query strings and fragments", () => {
    expect(redactUrlForDisplay("https://h.example/x?y=1#z")).toBe("https://h.example/x");
    expect(redactUrlForDisplay("not a url?token=1")).toBe("not a url");
  });
});
