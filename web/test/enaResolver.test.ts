import { describe, expect, it } from "vitest";
import { RemoteFetchError } from "../src/lib/remote/fetchPipeline";
import { resolverRegistry } from "../src/lib/remote/resolverRegistry";
import type { EnaRemoteFastq } from "../src/types";

const desc: EnaRemoteFastq = {
  kind: "ena",
  name: "SRR11867614_1.fastq.gz",
  url: "https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR118/014/SRR11867614/SRR11867614_1.fastq.gz",
  runAccession: "SRR11867614",
  mate: 1,
  size: 15812449,
  expectedMd5: "052bbcdb980600ff9d7a8d42c72cc942",
  sourceAttributes: { study_accession: "PRJNA428490", run_accession: "SRR11867614" },
};

describe("ENA resolver", () => {
  it("is discovered from the resolver plug-in directory", () => {
    expect(resolverRegistry.kinds()).toContain("ena");
  });

  it("plans a plain public GET with the catalog's byte count and MD5", async () => {
    for (const purpose of ["probe", "download"] as const) {
      expect(await resolverRegistry.resolve(desc, { purpose })).toEqual({
        url: desc.url,
        expected: { bytes: 15812449, md5: "052bbcdb980600ff9d7a8d42c72cc942" },
        displayName: "SRR11867614_1.fastq.gz",
      });
    }
    const unknownSize = await resolverRegistry.resolve({ ...desc, size: null }, { purpose: "download" });
    expect(unknownSize.expected).toEqual({ md5: "052bbcdb980600ff9d7a8d42c72cc942" });
    const noChecks = await resolverRegistry.resolve(
      { ...desc, size: null, expectedMd5: undefined },
      { purpose: "download" }
    );
    expect(noChecks.expected).toBeUndefined();
  });

  it("refuses a URL off the ENA FASTQ host without retrying", async () => {
    for (const url of ["https://evil.example.com/SRR1_1.fastq.gz", "ftp://ftp.sra.ebi.ac.uk/vol1/x_1.fastq.gz"]) {
      const err = await resolverRegistry.resolve({ ...desc, url }, { purpose: "download" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RemoteFetchError);
      expect(err).toMatchObject({ retryable: false });
    }
  });

  it("records the public URL and run accession as the input source", () => {
    expect(resolverRegistry.toInputSource(desc)).toEqual({
      uri: desc.url,
      attributes: { run_accession: "SRR11867614" },
    });
  });
});
