import { describe, expect, it } from "vitest";
import { RemoteFetchError } from "../src/lib/remote/fetchPipeline";
import { resolverRegistry } from "../src/lib/remote/resolverRegistry";
import { enaAccessionList, enaAccessionListFromInputSources, enaAccessionListFromRuns } from "../src/lib/ena/accessionList";
import { resolveEnaAccessions } from "../src/lib/ena/catalog";
import { buildInputSources } from "../src/lib/inputSources";
import type { EnaRemoteFastq, InputSourceRecord, MatchedFastqPair } from "../src/types";
import srr11867614 from "./fixtures/ena/filereport-SRR11867614.tsv?raw";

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

  it("records the public URL and the ENA accessions as the input source", () => {
    const full: EnaRemoteFastq = {
      ...desc,
      sourceAttributes: {
        study_accession: "PRJNA428490",
        secondary_study_accession: "SRP128900",
        run_accession: "SRR11867614",
        sample_accession: "SAMN15037156",
        secondary_sample_accession: "SRS6729676",
        experiment_accession: "SRX8418045",
        instrument_model: "Illumina MiSeq",
        ena_query_time: "2026-12-03T10:00:00.000Z",
        unrelated: "dropped",
      },
    };
    expect(resolverRegistry.toInputSource(full)).toEqual({
      uri: desc.url,
      attributes: {
        study_accession: "PRJNA428490",
        secondary_study_accession: "SRP128900",
        run_accession: "SRR11867614",
        sample_accession: "SAMN15037156",
        experiment_accession: "SRX8418045",
        instrument_model: "Illumina MiSeq",
        ena_query_time: "2026-12-03T10:00:00.000Z",
      },
    });
    expect(resolverRegistry.toInputSource({ ...desc, sourceAttributes: undefined })).toEqual({
      uri: desc.url,
      attributes: { run_accession: "SRR11867614" },
    });
  });

  it("builds an input source record that links to the ENA browser", () => {
    const r2: EnaRemoteFastq = {
      ...desc,
      name: "SRR11867614_2.fastq.gz",
      url: desc.url.replace("_1.fastq.gz", "_2.fastq.gz"),
      mate: 2,
      sourceAttributes: {
        study_accession: "PRJNA428490",
        run_accession: "SRR11867614",
        sample_accession: "SAMN15037156",
      },
    };
    const pair: MatchedFastqPair = { sample: "S1", r1: desc, r2, totalBytes: 1, detectedRole: "sample" };
    const [record] = buildInputSources([pair], {}, resolverRegistry);
    expect(record!.provider).toBe("ena");
    expect(record!.mates.map((m) => m.uri)).toEqual([desc.url, r2.url]);
    expect(resolverRegistry.presentInputSource(record!)).toEqual([
      { label: "ENA study PRJNA428490", href: "https://www.ebi.ac.uk/ena/browser/view/PRJNA428490" },
      { label: "ENA sample SAMN15037156", href: "https://www.ebi.ac.uk/ena/browser/view/SAMN15037156" },
      { label: "ENA run SRR11867614", href: "https://www.ebi.ac.uk/ena/browser/view/SRR11867614" },
    ]);
  });

  it("links only the accessions a record carries, and never a malformed one", () => {
    const record: InputSourceRecord = {
      sample: "S1",
      provider: "ena",
      mates: [],
      attributes: { run_accession: "SRR11867614", study_accession: "../evil?x=1" },
    };
    expect(resolverRegistry.presentInputSource(record)).toEqual([
      { label: "ENA run SRR11867614", href: "https://www.ebi.ac.uk/ena/browser/view/SRR11867614" },
    ]);
  });

  it("offers the run's ENA accession list as a citation, ignoring other providers' records", () => {
    const rec = (sample: string, provider: InputSourceRecord["provider"], attributes: Record<string, string>) => ({
      sample,
      provider,
      mates: [],
      attributes,
    });
    const records: InputSourceRecord[] = [
      rec("S2", "ena", { run_accession: "SRR18550801", study_accession: "PRJNA428490", secondary_study_accession: "SRP128900" }),
      rec("S1", "ena", { run_accession: "SRR11867614", study_accession: "PRJNA428490", secondary_study_accession: "SRP128900" }),
      rec("L1", "local", {}),
    ];
    expect(resolverRegistry.citeInputSources(records)).toEqual([
      { provider: "ena", label: "Copy accession list", text: "PRJNA428490 (SRP128900): SRR11867614, SRR18550801" },
    ]);
    expect(resolverRegistry.citeInputSources([rec("L1", "local", {})])).toEqual([]);
  });
});

function record(sample: string, attributes: Record<string, string>, provider: InputSourceRecord["provider"] = "ena") {
  const r: InputSourceRecord = { sample, provider, mates: [], attributes };
  return r;
}

describe("enaAccessionList", () => {
  it("lists runs under their study, with the secondary study accession, runs sorted", () => {
    expect(
      enaAccessionList([
        { study: "PRJNA428490", secondaryStudy: "SRP128900", run: "SRR11867614" },
        { study: "PRJEB6285", secondaryStudy: "ERP005801", run: "ERR499391" },
        { study: "PRJNA428490", secondaryStudy: "SRP128900", run: "SRR11867613" },
        { study: "PRJNA428490", secondaryStudy: "SRP128900", run: "SRR11867614" },
      ])
    ).toBe(
      [
        "PRJNA428490 (SRP128900): SRR11867613, SRR11867614",
        "PRJEB6285 (ERP005801): ERR499391",
      ].join("\n")
    );
  });

  it("lists runs with no recorded study on their own line", () => {
    expect(
      enaAccessionList([
        { run: "SRR2" },
        { study: "PRJNA1", run: "SRR1" },
        { run: "SRR10" },
      ])
    ).toBe(["PRJNA1: SRR1", "Runs: SRR2, SRR10"].join("\n"));
  });

  it("is empty for no runs", () => {
    expect(enaAccessionList([])).toBe("");
  });

  it("reads a finished run's ENA input sources and skips other providers", () => {
    expect(
      enaAccessionListFromInputSources([
        record("S1", { study_accession: "PRJNA428490", secondary_study_accession: "SRP128900", run_accession: "SRR11867614" }),
        record("local1", { run_accession: "not-ena" }, "local"),
        record("S2", { study_accession: "PRJNA428490", run_accession: "SRR11867613" }),
        record("S3", { study_accession: "PRJNA428490" }),
      ])
    ).toBe("PRJNA428490 (SRP128900): SRR11867613, SRR11867614");
  });

  it("reads catalog runs", async () => {
    const fn: typeof fetch = async () => new Response(srr11867614);
    const { runs } = await resolveEnaAccessions("SRR11867614", { fetch: fn });
    expect(enaAccessionListFromRuns(runs)).toBe("PRJNA428490 (SRP128900): SRR11867614");
  });
});
