/** The transport planner: which samples download as one AWS ODP `.sra` through the SRA proxy. */
import { describe, expect, it } from "vitest";
import { odpSraFetchPlan, odpSraUrl, planTransport, type TransportContext } from "../src/lib/sraTransport";
import type { EnaRemoteFastq, FastqInput, MatchedFastqPair } from "../src/types";

const PROXY = "https://sra-proxy.example.workers.dev";

const ena = (acc: string, mate: 1 | 2): EnaRemoteFastq => ({
  kind: "ena",
  name: `${acc}_${mate}.fastq.gz`,
  url: `https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR332/016/${acc}/${acc}_${mate}.fastq.gz`,
  runAccession: acc,
  mate,
  size: 100,
});

const pair = (r1: FastqInput, r2: FastqInput): MatchedFastqPair => ({
  sample: "S1",
  r1,
  r2,
  totalBytes: 200,
  detectedRole: "sample",
});

const on: TransportContext = { proxyBaseUrl: PROXY, fastPath: true };

describe("planTransport", () => {
  it("sends a paired ENA run through AWS ODP when the proxy is configured and the fast path is on", () => {
    expect(planTransport(pair(ena("SRR33216516", 1), ena("SRR33216516", 2)), on)).toBe("aws-odp-sra");
    expect(planTransport(pair(ena("ERR1", 1), ena("ERR1", 2)), on)).toBe("aws-odp-sra");
    expect(planTransport(pair(ena("DRR012345", 1), ena("DRR012345", 2)), on)).toBe("aws-odp-sra");
  });

  it("has no transport when the proxy is unset: ENA runs behave as before the fast path", () => {
    expect(planTransport(pair(ena("SRR1", 1), ena("SRR1", 2)), { ...on, proxyBaseUrl: null })).toBeNull();
  });

  it("keeps ENA FASTQ when the run's fast path is switched off", () => {
    expect(planTransport(pair(ena("SRR1", 1), ena("SRR1", 2)), { ...on, fastPath: false })).toBe("ena-fastq");
  });

  it("keeps ENA FASTQ once the breaker is open or the sample has already fallen back", () => {
    const p = pair(ena("SRR1", 1), ena("SRR1", 2));
    expect(planTransport(p, { ...on, breakerOpen: true })).toBe("ena-fastq");
    expect(planTransport(p, { ...on, fellBack: true })).toBe("ena-fastq");
  });

  it("keeps ENA FASTQ when the mates name different runs", () => {
    expect(planTransport(pair(ena("SRR1", 1), ena("SRR2", 2)), on)).toBe("ena-fastq");
  });

  it("keeps ENA FASTQ for accessions that aren't runs or that the proxy would refuse", () => {
    for (const acc of ["SRX123", "SRP1", "srr1", "SRR", "SRR1234567890123", "SRR1/../x"]) {
      expect(planTransport(pair(ena(acc, 1), ena(acc, 2)), on), acc).toBe("ena-fastq");
    }
  });

  it("has no transport for pairs that aren't two ENA descriptors", () => {
    const local = new File([new Uint8Array(3)], "S1_R1.fastq.gz");
    const bs = { kind: "basespace", fileId: "1", apiBase: "https://api.basespace.illumina.com", name: "x", size: 1 } as const;
    expect(planTransport(pair(local, new File([], "S1_R2.fastq.gz")), on)).toBeNull();
    expect(planTransport(pair(bs, { ...bs, fileId: "2" }), on)).toBeNull();
    expect(planTransport(pair(ena("SRR1", 1), local), on)).toBeNull();
  });
});

describe("ODP fetch plan", () => {
  it("fetches the run through the proxy as {ACC}.sra with nothing expected up front", () => {
    expect(odpSraFetchPlan(PROXY, "SRR33216516")).toEqual({
      url: `${PROXY}/sra/SRR33216516`,
      displayName: "SRR33216516.sra",
    });
  });

  it("records the canonical bucket URL, never the proxy", () => {
    expect(odpSraUrl("SRR33216516")).toBe("https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR33216516/SRR33216516");
  });
});
