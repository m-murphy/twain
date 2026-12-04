import { describe, expect, it } from "vitest";
import {
  assertInputSourceSecretFree,
  buildInputSources,
  inputSourceLinks,
  inputSourcesProvenanceJson,
  normalizeInputSources,
  summarizeInputSources,
} from "../src/lib/inputSources";
import { buildResolverRegistry } from "../src/lib/remote/resolverRegistry";
import { createBaseSpaceResolver } from "../src/lib/remote/resolvers/basespace";
import { createEnaResolver } from "../src/lib/remote/resolvers/ena";
import { defineResolver } from "../src/lib/remote/resolver";
import type { DemuxMateResult } from "../src/engine/worker";
import type { BaseSpaceRemoteFastq, EnaRemoteFastq, InputSourceRecord, MatchedFastqPair } from "../src/types";

const bs = (fileId: string, name: string, size: number): BaseSpaceRemoteFastq => ({
  kind: "basespace",
  fileId,
  name,
  size,
  apiBase: "https://api.basespace.illumina.com",
  projectId: "P1",
  datasetId: "D1",
});

const localFile = (name: string, bytes: number) => new File([new Uint8Array(bytes)], name);

const pair = (sample: string, r1: MatchedFastqPair["r1"], r2: MatchedFastqPair["r2"]): MatchedFastqPair => ({
  sample,
  r1,
  r2,
  totalBytes: (r1.size ?? 0) + (r2.size ?? 0),
  detectedRole: "sample",
});

const registry = buildResolverRegistry([createBaseSpaceResolver({ getSession: () => null })]);

describe("buildInputSources", () => {
  it("records the staging source's hints as attributes, under the descriptor's own attributes", () => {
    const r1 = { ...bs("F1", "S1_R1.fastq.gz", 5), sourceAttributes: { run: "from-descriptor" } };
    const p = { ...pair("S1", r1, bs("F2", "S1_R2.fastq.gz", 5)), inputSourceHints: { run: "hint", study: "X" } };
    const [record] = buildInputSources([p], {}, registry);
    expect(record!.attributes).toMatchObject({ run: "from-descriptor", study: "X", project_id: "P1" });
    const local = { ...pair("L", localFile("L_R1.fq", 1), localFile("L_R2.fq", 1)), inputSourceHints: { folder: "plate7" } };
    expect(buildInputSources([local], {}, registry)[0]!.attributes).toEqual({ folder: "plate7" });
  });

  it("redacts a secret-looking hint instead of failing the run, and never records the secret", () => {
    const p = {
      ...pair("L", localFile("L_R1.fq", 1), localFile("L_R2.fq", 1)),
      inputSourceHints: { h: "Bearer abc", "access_token": "xyz", folder: "plate7" },
    };
    const [record] = buildInputSources([p], {}, registry);
    expect(record!.attributes).toEqual({ h: "[redacted]", folder: "plate7" });
    expect(JSON.stringify(record)).not.toMatch(/Bearer abc|xyz|access_token/);
  });

  it("redacts a file or folder name that merely looks like a token (e.g. 'token=…') instead of crashing finalisation", () => {
    const p = {
      ...pair("S1", localFile("S1_token=7_R1.fq", 1), localFile("S1_R2.fq", 1)),
      inputSourceHints: { folder: "run_token=abc" },
    };
    const [record] = buildInputSources([p], {}, registry);
    expect(record!.mates.map((m) => m.name)).toEqual(["[redacted]", "S1_R2.fq"]);
    expect(record!.attributes).toEqual({ folder: "[redacted]" });
    expect(JSON.stringify(record)).not.toMatch(/token=/);
  });

  it("records local files by name and size", () => {
    const pairs = [pair("S1", localFile("S1_R1.fastq.gz", 5), localFile("S1_R2.fastq.gz", 7))];
    const verification: Record<string, DemuxMateResult[]> = {
      S1: [
        { mate: 1, remote: false, bytes: 5, bytesVerified: false, md5Verified: false },
        { mate: 2, remote: false, bytes: 7, bytesVerified: false, md5Verified: false },
      ],
    };
    expect(buildInputSources(pairs, verification, registry)).toEqual([
      {
        sample: "S1",
        provider: "local",
        mates: [
          { mate: 1, name: "S1_R1.fastq.gz", bytes: 5, bytesVerified: false, md5Verified: false },
          { mate: 2, name: "S1_R2.fastq.gz", bytes: 7, bytesVerified: false, md5Verified: false },
        ],
        attributes: {},
      },
    ]);
  });

  it("records BaseSpace files as basespace://files/<id> with verification from the worker", () => {
    const pairs = [
      pair("S1", { ...bs("11", "S1_R1.fastq.gz", 100), sourceAttributes: { run: "R" } }, bs("12", "S1_R2.fastq.gz", 200)),
    ];
    const verification: Record<string, DemuxMateResult[]> = {
      S1: [
        { mate: 1, remote: true, bytes: 100, md5: "aa", bytesVerified: true, md5Verified: true },
        { mate: 2, remote: true, bytes: 200, bytesVerified: true, md5Verified: false },
      ],
    };
    const [rec] = buildInputSources(pairs, verification, registry);
    expect(rec).toEqual({
      sample: "S1",
      provider: "basespace",
      mates: [
        { mate: 1, name: "S1_R1.fastq.gz", bytes: 100, uri: "basespace://files/11", md5: "aa", bytesVerified: true, md5Verified: true },
        { mate: 2, name: "S1_R2.fastq.gz", bytes: 200, uri: "basespace://files/12", bytesVerified: true, md5Verified: false },
      ],
      attributes: { project_id: "P1", dataset_id: "D1", run: "R" },
    });
  });

  it("keeps descriptor sizes when the worker reported nothing (e.g. a failed sample)", () => {
    const [rec] = buildInputSources([pair("S1", bs("1", "a", 3), bs("2", "b", 4))], {}, registry);
    expect(rec!.mates.map((m) => [m.bytes, m.bytesVerified])).toEqual([
      [3, false],
      [4, false],
    ]);
  });

  it("strips a leaked signed URL's query from the uri, so it's never recorded", () => {
    const leaky = defineResolver({
      kind: "gdrive",
      resolve: async () => ({ url: "x", displayName: "x" }),
      toInputSource: (d) => ({ uri: `https://drive.example/${d.fileId}?access_token=abc`, attributes: {} }),
    });
    const reg = buildResolverRegistry([leaky]);
    const g = { kind: "gdrive" as const, fileId: "F", name: "S1_R1.fastq.gz", size: 1 };
    const [record] = buildInputSources([pair("S1", g, { ...g, fileId: "G" })], {}, reg);
    expect(record!.mates.map((m) => m.uri)).toEqual(["https://drive.example/F", "https://drive.example/G"]);
    expect(JSON.stringify(record)).not.toMatch(/access_token|abc/);
    // A uri still secret-looking without its query is dropped altogether.
    const worse = buildResolverRegistry([
      defineResolver({ kind: "gdrive", resolve: async () => ({ url: "x", displayName: "x" }), toInputSource: () => ({ uri: "gdrive://Bearer xyz", attributes: {} }) }),
    ]);
    expect(buildInputSources([pair("S1", g, g)], {}, worse)[0]!.mates.every((m) => m.uri === undefined)).toBe(true);
  });
});

describe("assertInputSourceSecretFree", () => {
  const base: InputSourceRecord = {
    sample: "S1",
    provider: "presigned",
    mates: [{ mate: 1, name: "S1_R1.fastq.gz", bytes: 1, uri: "https://b.example/k", bytesVerified: false, md5Verified: false }],
    attributes: { endpoint_host: "b.example" },
  };

  it("accepts secret-free records", () => {
    expect(() => assertInputSourceSecretFree(base)).not.toThrow();
  });

  it.each(["X-Amz-Signature", "access_token", "Authorization"])(
    "rejects %s in a uri or an attribute",
    (needle) => {
      const inUri = structuredClone(base);
      inUri.mates[0]!.uri = `https://b.example/k?${needle}abc`;
      expect(() => assertInputSourceSecretFree(inUri)).toThrow(/credential/);
      const inAttr = structuredClone(base);
      inAttr.attributes.note = `x ${needle.toLowerCase()} y`;
      expect(() => assertInputSourceSecretFree(inAttr)).toThrow(/credential/);
    }
  );
});

describe("inputSourcesProvenanceJson", () => {
  it("emits the snake_case shape the WASM provenance builder accepts", () => {
    const json = inputSourcesProvenanceJson([
      {
        sample: "S1",
        provider: "basespace",
        mates: [{ mate: 1, name: "a", bytes: 1, uri: "basespace://files/1", bytesVerified: true, md5Verified: false }],
        attributes: { b: "2", a: "1" },
      },
    ]);
    expect(JSON.parse(json!)).toEqual([
      {
        sample: "S1",
        provider: "basespace",
        mates: [{ mate: 1, name: "a", bytes: 1, uri: "basespace://files/1", bytes_verified: true, md5_verified: false }],
        attributes: { a: "1", b: "2" },
      },
    ]);
  });

  it("is null when there are no records", () => {
    expect(inputSourcesProvenanceJson(undefined)).toBeNull();
    expect(inputSourcesProvenanceJson([])).toBeNull();
  });
});

describe("summarizeInputSources", () => {
  it("counts samples, bytes and verified mates per provider", () => {
    const rec = (sample: string, provider: InputSourceRecord["provider"], bytes: number | null, v: boolean): InputSourceRecord => ({
      sample,
      provider,
      mates: [
        { mate: 1, name: `${sample}_1`, bytes, bytesVerified: v, md5Verified: v },
        { mate: 2, name: `${sample}_2`, bytes, bytesVerified: v, md5Verified: false },
      ],
      attributes: {},
    });
    expect(summarizeInputSources([rec("A", "basespace", 10, true), rec("B", "basespace", null, false), rec("C", "local", 5, false)])).toEqual([
      { provider: "basespace", samples: 2, mates: 4, bytes: 20, unknownBytes: 2, bytesVerified: 2, md5Verified: 1 },
      { provider: "local", samples: 1, mates: 2, bytes: 10, unknownBytes: 0, bytesVerified: 0, md5Verified: 0 },
    ]);
  });
});

describe("normalizeInputSources", () => {
  it("treats a missing or malformed field as absent", () => {
    expect(normalizeInputSources(undefined)).toBeUndefined();
    expect(normalizeInputSources("nope")).toBeUndefined();
  });

  it("drops malformed entries and unsafe values", () => {
    const good: InputSourceRecord = {
      sample: "S1",
      provider: "local",
      mates: [{ mate: 1, name: "a", bytes: 1, bytesVerified: false, md5Verified: false }],
      attributes: {},
    };
    const leaky = { ...good, sample: "S2", attributes: { u: "https://x/?X-Amz-Signature=1" } };
    expect(normalizeInputSources([good, null, { sample: "S3" }, { ...good, provider: "ftp" }, leaky])).toEqual([good]);
  });
});

describe("presentInputSource", () => {
  const rec = (sample: string, provider: InputSourceRecord["provider"]): InputSourceRecord => ({
    sample,
    provider,
    mates: [{ mate: 1, name: `${sample}_R1.fastq.gz`, bytes: 1, uri: `gdrive://files/${sample}`, bytesVerified: false, md5Verified: false }],
    attributes: { folder: "F1" },
  });
  const withLinks = buildResolverRegistry([
    defineResolver({
      kind: "gdrive",
      resolve: async () => ({ url: "x", displayName: "x" }),
      toInputSource: () => ({ attributes: {} }),
      presentInputSource: (r) => [
        { label: "Folder", href: `https://drive.example/folders/${r.attributes.folder}` },
        { label: r.sample, href: `https://drive.example/file/${r.sample}` },
      ],
    }),
  ]);

  it("uses the plug-in's links and returns none for local or link-less providers", () => {
    expect(withLinks.presentInputSource(rec("A", "gdrive"))).toEqual([
      { label: "Folder", href: "https://drive.example/folders/F1" },
      { label: "A", href: "https://drive.example/file/A" },
    ]);
    expect(withLinks.presentInputSource(rec("A", "local"))).toEqual([]);
    expect(registry.presentInputSource(rec("A", "basespace"))).toEqual([]);
  });

  it("collects unique links across a run's records", () => {
    expect(inputSourceLinks([rec("A", "gdrive"), rec("B", "gdrive"), rec("C", "local")], withLinks)).toEqual([
      { label: "Folder", href: "https://drive.example/folders/F1" },
      { label: "A", href: "https://drive.example/file/A" },
      { label: "B", href: "https://drive.example/file/B" },
    ]);
  });
});

describe("ODP .sra input sources", () => {
  const ena = (acc: string, mate: 1 | 2): EnaRemoteFastq => ({
    kind: "ena",
    name: `${acc}_${mate}.fastq.gz`,
    url: `https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR332/016/${acc}/${acc}_${mate}.fastq.gz`,
    runAccession: acc,
    mate,
    size: 14_000_000,
    sourceAttributes: { run_accession: acc, study_accession: "PRJNA1" },
  });
  const enaRegistry = buildResolverRegistry([createEnaResolver()]);
  const odpPair = { ...pair("S1", ena("SRR33216516", 1), ena("SRR33216516", 2)), inputSourceHints: { read_count: "6340" } };
  const container = {
    bytes: 26_608_227,
    md5: "0123456789abcdef0123456789abcdef",
    bytesVerified: true,
    md5Verified: false,
    crcVerified: false,
    blobChecksum: "none" as const,
    spots: 6340,
    schema: "NCBI:SRA:Illumina:tbl:phred:v2",
    qualityColumn: "ORIGINAL_QUALITY",
  };

  it("records the .sra as the container with no mates, and the transport attributes", () => {
    const [record] = buildInputSources([odpPair], {}, enaRegistry, { S1: { transport: "aws-odp-sra", container } });
    expect(record).toEqual({
      sample: "S1",
      provider: "ena",
      mates: [],
      container: {
        name: "SRR33216516.sra",
        bytes: 26_608_227,
        uri: "https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR33216516/SRR33216516",
        md5: "0123456789abcdef0123456789abcdef",
        bytesVerified: true,
        md5Verified: false,
        crcVerified: false,
        format: "sra",
      },
      attributes: {
        read_count: "6340",
        run_accession: "SRR33216516",
        study_accession: "PRJNA1",
        transport: "aws-odp-sra",
        sra_url: "https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR33216516/SRR33216516",
        sra_spots: "6340",
        sra_schema: "NCBI:SRA:Illumina:tbl:phred:v2",
        sra_quality_column: "ORIGINAL_QUALITY",
        sra_blob_checksum: "none",
      },
    });
  });

  it("records transport=ena-fastq on an ENA pair that took the FASTQ path, with its mates unchanged", () => {
    const [record] = buildInputSources([odpPair], {}, enaRegistry, { S1: { transport: "ena-fastq" } });
    expect(record!.attributes.transport).toBe("ena-fastq");
    expect(record!.mates.map((m) => m.name)).toEqual(["SRR33216516_1.fastq.gz", "SRR33216516_2.fastq.gz"]);
    expect(record).not.toHaveProperty("container");
    expect(buildInputSources([odpPair], {}, enaRegistry)[0]!.attributes).not.toHaveProperty("transport");
  });

  it("writes the container in snake_case for provenance.json and reads it back from storage", () => {
    const records = buildInputSources([odpPair], {}, enaRegistry, { S1: { transport: "aws-odp-sra", container } });
    const [json] = JSON.parse(inputSourcesProvenanceJson(records)!) as Array<Record<string, unknown>>;
    expect(json!.mates).toEqual([]);
    expect(json!.container).toEqual({
      name: "SRR33216516.sra",
      bytes: 26_608_227,
      uri: "https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR33216516/SRR33216516",
      md5: "0123456789abcdef0123456789abcdef",
      bytes_verified: true,
      md5_verified: false,
      crc_verified: false,
      format: "sra",
    });
    expect(normalizeInputSources(JSON.parse(JSON.stringify(records)))).toEqual(records);
  });

  it("drops a stored record whose container is malformed", () => {
    const records = buildInputSources([odpPair], {}, enaRegistry, { S1: { transport: "aws-odp-sra", container } });
    const bad = JSON.parse(JSON.stringify(records)) as Array<Record<string, Record<string, unknown>>>;
    bad[0]!.container!.format = "bam";
    expect(normalizeInputSources(bad)).toEqual([]);
  });

  it("counts the container's bytes and verification in the provider summary", () => {
    const records = buildInputSources([odpPair], {}, enaRegistry, { S1: { transport: "aws-odp-sra", container } });
    expect(summarizeInputSources(records)).toEqual([
      { provider: "ena", samples: 1, mates: 1, bytes: 26_608_227, unknownBytes: 0, bytesVerified: 1, md5Verified: 0 },
    ]);
  });

  it("links the AWS Open Data file next to the ENA pages", () => {
    const records = buildInputSources([odpPair], {}, enaRegistry, { S1: { transport: "aws-odp-sra", container } });
    expect(inputSourceLinks(records, enaRegistry)).toContainEqual({
      label: "AWS Open Data SRR33216516",
      href: "https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR33216516/SRR33216516",
    });
  });
});
