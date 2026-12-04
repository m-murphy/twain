import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeRunCheckpoint } from "../src/storage/checkpointFormat";
import {
  normalizeDemuxSummary,
  normalizeFunnelTotals,
  normalizeRunRecord,
  closeDb,
  DB_BLOCKED_MESSAGE,
  onDbBlocked,
  openDb,
  txDone,
} from "../src/storage/db";
import {
  DEFAULT_RUN_OPTIONS,
  type ExportReceipt,
  type InputSourceRecord,
  type RunImportOrigin,
  type RunRecord,
} from "../src/types";

describe("legacy IndexedDB RunRecord normalization", () => {
  it("migrates pre-pass1=5 FunnelTotals onto the 7-stage schema", () => {
    const legacyFunnel = {
      input: 1000,
      merged: 800,
      dimers: 40,
      primerOrTrim: 70,
      filterDrops: 50,
      unmerged: 40,
    };
    expect(normalizeFunnelTotals(legacyFunnel)).toEqual({
      input: 1000,
      kept: 800,
      noPrimer: 70,
      primerDimers: 40,
      primerMismatch: 0,
      shortOrPhix: 0,
      lowQuality: 50,
      unmerged: 40,
    });
  });

  it("migrates pre-§C9 DemuxSummary records without undefined fields", () => {
    const legacyDemux = {
      sample: "S1",
      input_pairs: 1000,
      no_dimers: 960,
      amplicon_pairs: 900,
      filtered_pairs: 850,
      loci_with_reads: 180,
      merged_pairs: 800,
      dropped_pairs: 50,
      evidence_bytes: 4096,
      dropped_dimer: 40,
      dropped_no_fwd_primer: 30,
      dropped_no_rev_primer: 20,
      dropped_short_after_trim: 10,
      filter_dropped_short: 15,
      filter_dropped_n: 5,
      filter_dropped_ee: 20,
      filter_dropped_phix: 10,
    };
    const norm = normalizeDemuxSummary(legacyDemux);
    expect(norm.sample).toBe("S1");
    expect(norm.pairs_merged).toBe(800);
    expect(norm.pairs_joined).toBe(0);
    expect(norm.dropped_mismatched_primers).toBe(0);
    expect(norm.dropped_primer_dimer).toBe(40);
    expect(norm.dropped_short).toBe(25);
    expect(norm.dropped_phix).toBe(10);
    expect(norm.pairs_dropped_overlap).toBe(50);
    expect(norm.pairs_dropped_ee).toBe(20);
    expect(norm.pairs_dropped_n).toBe(5);
    expect(norm.chemistry_source).toBe("legacy");
  });

  it("migrates 6-stage pass1=5 FunnelTotals and DemuxSummary without NaN or undefined", () => {
    const sixStageFunnel = {
      input: 1000,
      kept: 850,
      noPrimer: 40,
      primerMismatch: 25,
      shortOrPhix: 20,
      lowQuality: 35,
      unmerged: 30,
    };
    expect(normalizeFunnelTotals(sixStageFunnel)).toEqual({
      input: 1000,
      kept: 850,
      noPrimer: 40,
      primerDimers: 0,
      primerMismatch: 25,
      shortOrPhix: 20,
      lowQuality: 35,
      unmerged: 30,
    });
    const sixStageDemux = {
      sample: "S2",
      input_pairs: 1000,
      dropped_no_fwd_primer: 20,
      dropped_no_rev_primer: 20,
      dropped_mismatched_primers: 15,
      dropped_ambiguous_primer: 10,
      demuxed_pairs: 935,
      trimmed_readthrough: 5,
      dropped_short: 15,
      dropped_phix: 5,
      filtered_pairs: 915,
      pairs_in: 915,
      pairs_merged: 850,
      pairs_joined: 0,
    };
    const norm = normalizeDemuxSummary(sixStageDemux);
    expect(norm.dropped_primer_dimer).toBe(0);
    expect(norm.dropped_mismatched_primers).toBe(15);
    expect(norm.dropped_ambiguous_primer).toBe(10);
  });

  it("migrates a full legacy RunRecord cleanly, including persisted telemetry.funnel", () => {
    const legacyRun = {
      id: "run_1796170272805_pflwa",
      name: "Legacy Run",
      createdAt: 1796170272805,
      updatedAt: 1796170272805,
      status: "completed",
      demuxSummaries: [{ sample: "S1", input_pairs: 500, merged_pairs: 420 }],
      qc: {
        funnel: { input: 500, merged: 420, dimers: 10, primerOrTrim: 30, filterDrops: 20, unmerged: 20 },
      },
      telemetry: {
        startedAt: 1796170272805,
        funnel: { input: 500, merged: 420, dimers: 10, primerOrTrim: 30, filterDrops: 20, unmerged: 20 },
      },
    } as unknown as RunRecord;

    const norm = normalizeRunRecord(legacyRun);
    expect(norm.qc.funnel.kept).toBe(420);
    expect(norm.qc.funnel.noPrimer).toBe(30);
    expect(norm.qc.funnel.primerDimers).toBe(10);
    expect(norm.telemetry?.funnel.kept).toBe(420);
    expect(norm.telemetry?.funnel.primerDimers).toBe(10);
    expect(norm.demuxSummaries[0]!.pairs_merged).toBe(420);
    expect(norm.demuxSummaries[0]!.dropped_primer_dimer).toBe(0);
  });

  it("normalises runs saved before layered sample sheets and index fields", () => {
    const legacyRun = {
      id: "run_old",
      name: "Old",
      sampleMeta: { S1: { sample: "S1", well: "A1", plate: "P1", density: 12 } },
      demuxSummaries: [],
      qc: { funnel: {} },
    } as unknown as RunRecord;
    const norm = normalizeRunRecord(legacyRun);
    expect(norm.sampleSheetSources).toBeUndefined();
    expect(norm.sampleMeta).toEqual({ S1: { sample: "S1", well: "A1", plate: "P1", density: 12 } });

    const noMeta = normalizeRunRecord({ ...legacyRun, sampleMeta: undefined } as unknown as RunRecord);
    expect(noMeta.sampleMeta).toEqual({});
  });

  it("round-trips sampleSheetSources and the new SampleMeta fields", () => {
    const run = {
      id: "run_new",
      name: "New",
      demuxSummaries: [],
      qc: { funnel: normalizeFunnelTotals({}) },
      sampleMeta: {
        ZNZ_101_S1_L001: {
          sample: "ZNZ_101_S1_L001",
          sheetSampleId: "ZNZ 101",
          well: "A1",
          i7: "ACGTACGT",
          i5: "TTGGCCAA",
          i7Id: "D701",
          i5Id: "D501",
          project: "ZNZ",
        },
      },
      sampleSheetSources: [
        { kind: "manual-upload", label: "plate.csv", rowsMatched: 96 },
        {
          kind: "gsheets",
          label: "qPCR",
          rowsMatched: 90,
          externalIds: ["sheet-1"],
          fetchedAt: 1796170272805,
          sheetVersion: "v3",
          sourceRef: { spreadsheetId: "abc", tabs: ["Plate 1"], headerRow: 2 },
        },
        {
          kind: "basespace",
          label: "From BaseSpace: MiSeq_Run_42 / SampleSheet.csv (fetched automatically)",
          rowsMatched: 1,
          externalIds: ["run:777", "appsession:as1", "file:f-sheet"],
          fetchedAt: 1796170272805,
          sheetVersion: "v2",
          sourceRef: {
            projectId: "p1",
            appSessionId: "as1",
            runId: "777",
            runName: "MiSeq_Run_42",
            fileId: "f-sheet",
            fileName: "SampleSheet.csv",
            viaScope: "project",
          },
        },
      ],
    } as unknown as RunRecord;
    const stored = structuredClone(run);
    expect(normalizeRunRecord(stored).sampleMeta).toEqual(run.sampleMeta);
    expect(normalizeRunRecord(stored).sampleSheetSources).toEqual(run.sampleSheetSources);
  });

  it("round-trips SampleMeta attributes and sanitizes malformed ones on load", () => {
    const base = { id: "r", demuxSummaries: [], qc: { funnel: {} } };
    const good = {
      ...base,
      sampleMeta: { S1: { sample: "S1", well: "A1", attributes: { site: "Kisumu", arm: "AL", day: "0" } } },
    } as unknown as RunRecord;
    expect(normalizeRunRecord(structuredClone(good)).sampleMeta).toEqual(good.sampleMeta);

    const attrs = JSON.parse('{"site":"Kisumu","__proto__":"x","constructor":"y","api_key":"k","n":5,"empty":""}');
    const bad = {
      ...base,
      sampleMeta: {
        S1: { sample: "S1", attributes: attrs },
        S2: { sample: "S2", attributes: { n: 1 } },
        S3: { sample: "S3", attributes: ["site"] },
      },
    } as unknown as RunRecord;
    const norm = normalizeRunRecord(bad).sampleMeta;
    expect(norm.S1).toEqual({ sample: "S1", attributes: { site: "Kisumu" } });
    expect(Object.getPrototypeOf(norm.S1!.attributes)).toBe(Object.prototype);
    expect(norm.S2).toEqual({ sample: "S2" });
    expect(norm.S3).toEqual({ sample: "S3" });
  });

  it("drops malformed sampleSheetSources entries", () => {
    const run = {
      id: "r",
      demuxSummaries: [],
      qc: { funnel: {} },
      sampleMeta: {},
      sampleSheetSources: [{ kind: "manual-upload", label: "ok", rowsMatched: 3 }, null, { label: "no kind" }],
    } as unknown as RunRecord;
    expect(normalizeRunRecord(run).sampleSheetSources).toEqual([{ kind: "manual-upload", label: "ok", rowsMatched: 3 }]);
    expect(normalizeRunRecord({ ...run, sampleSheetSources: "bad" } as unknown as RunRecord).sampleSheetSources).toBeUndefined();
  });
});

describe("RunRecord export receipts and import origin", () => {
  const base = {
    id: "run_1",
    name: "Run",
    createdAt: 1,
    updatedAt: 1,
    status: "completed",
    demuxSummaries: [],
    qc: { funnel: {} },
  };

  it("normalises records saved before exports/importedFrom existed", () => {
    const norm = normalizeRunRecord(base as unknown as RunRecord);
    expect(norm.exports).toBeUndefined();
    expect(norm.importedFrom).toBeUndefined();
    expect("exports" in norm).toBe(false);
  });

  it("round-trips receipts and import origin", () => {
    const exports: ExportReceipt[] = [
      {
        provider: "gdrive",
        destinationId: "gdrive",
        destinationLabel: "Google Drive",
        webUrl: "https://drive.google.com/drive/folders/abc",
        exportedAt: "2026-11-30T12:00:00.000Z",
        includedEvidence: false,
        files: [{ path: "calls.tsv", bytes: 9, ok: true }],
        partial: false,
      },
    ];
    const importedFrom: RunImportOrigin = {
      provider: "gdrive",
      locator: "folder123",
      exportedAt: "2026-11-29T12:00:00.000Z",
      sourceAppVersion: "0.9.0",
      sourceRunId: "run_0",
    };
    const stored = structuredClone({ ...base, exports, importedFrom }) as unknown as RunRecord;
    const norm = normalizeRunRecord(stored);
    expect(norm.exports).toEqual(exports);
    expect(norm.importedFrom).toEqual(importedFrom);
  });

  it("keeps only receipt fields, so a stray token never survives", () => {
    const stored = {
      ...base,
      exports: [
        {
          provider: "s3",
          destinationId: "s3",
          destinationLabel: "bucket",
          webUrl: "https://bucket.s3.amazonaws.com/run/?X-Amz-Signature=abc",
          exportedAt: "2026-11-30T12:00:00.000Z",
          includedEvidence: true,
          files: [{ path: "calls.tsv", bytes: 9, ok: true, accessToken: "x" }],
          partial: true,
          accessToken: "secret",
        },
        "garbage",
      ],
    } as unknown as RunRecord;
    const norm = normalizeRunRecord(stored);
    expect(norm.exports).toEqual([
      {
        provider: "s3",
        destinationId: "s3",
        destinationLabel: "bucket",
        exportedAt: "2026-11-30T12:00:00.000Z",
        includedEvidence: true,
        files: [{ path: "calls.tsv", bytes: 9, ok: true }],
        partial: true,
      },
    ]);
    expect(JSON.stringify(norm.exports)).not.toMatch(/token|Signature/i);
  });
});

describe("RunRecord input sources", () => {
  const base = {
    id: "run_1",
    name: "Run",
    createdAt: 1,
    updatedAt: 1,
    status: "completed",
    demuxSummaries: [],
    qc: { funnel: normalizeFunnelTotals({}) },
    sampleMeta: {},
  };

  it("loads a legacy record without inputSources unchanged", () => {
    const legacy = structuredClone(base) as unknown as RunRecord;
    const norm = normalizeRunRecord(legacy);
    expect("inputSources" in norm).toBe(false);
    expect(norm).toEqual(legacy);
  });

  it("round-trips inputSources", () => {
    const inputSources: InputSourceRecord[] = [
      {
        sample: "S1",
        provider: "basespace",
        mates: [
          { mate: 1, name: "S1_R1.fastq.gz", bytes: 10, uri: "basespace://files/1", md5: "aa", bytesVerified: true, md5Verified: true },
          { mate: 2, name: "S1_R2.fastq.gz", bytes: null, uri: "basespace://files/2", bytesVerified: false, md5Verified: false },
        ],
        attributes: { project_id: "P1" },
      },
      {
        sample: "S2",
        provider: "local",
        mates: [
          { mate: 1, name: "S2_R1.fastq.gz", bytes: 5, bytesVerified: false, md5Verified: false },
          { mate: 2, name: "S2_R2.fastq.gz", bytes: 6, bytesVerified: false, md5Verified: false },
        ],
        attributes: {},
      },
    ];
    const run = { ...base, inputSources } as unknown as RunRecord;
    expect(normalizeRunRecord(structuredClone(run)).inputSources).toEqual(inputSources);
  });
});

describe("RunRecord failed samples", () => {
  const base = {
    id: "run_1",
    name: "Run",
    createdAt: 1,
    updatedAt: 1,
    status: "completed",
    demuxSummaries: [],
    qc: { funnel: normalizeFunnelTotals({}) },
    sampleMeta: {},
  };

  it("leaves failedSamples absent on legacy records", () => {
    const legacy = structuredClone(base) as unknown as RunRecord;
    expect("failedSamples" in normalizeRunRecord(legacy)).toBe(false);
  });

  it("round-trips failedSamples and drops malformed entries", () => {
    const failedSamples = [
      { sample: "S1", error: "S1_R1.fq: HTTP 404" },
      { sample: "S2" },
      null,
      { sample: 3, error: "x" },
      { sample: "S4", error: "gave up after 3 attempts", extra: "dropped" },
    ];
    const run = { ...structuredClone(base), failedSamples } as unknown as RunRecord;
    expect(normalizeRunRecord(run).failedSamples).toEqual([
      { sample: "S1", error: "S1_R1.fq: HTTP 404" },
      { sample: "S4", error: "gave up after 3 attempts" },
    ]);
  });

  it("drops a failedSamples value that isn't a list", () => {
    const run = { ...structuredClone(base), failedSamples: "oops" } as unknown as RunRecord;
    expect("failedSamples" in normalizeRunRecord(run)).toBe(false);
  });
});

describe("run checkpoint normaliser", () => {
  const panelSel = { id: "p", label: "Panel", pools: ["1A"], targetCount: 1, isCustom: false };
  const local = { kind: "local", name: "S1_R1.fastq.gz", size: 10, lastModified: 5, relativePath: "plate/S1_R1.fastq.gz" };
  const base = (pairs: unknown[], extra: Record<string, unknown> = {}) => ({
    version: 1,
    runId: "run_1",
    runName: "Plate 1",
    status: "active",
    queueOrder: 1,
    createdAt: 1,
    updatedAt: 2,
    job: "new-run",
    stage: "demux",
    panel: panelSel,
    prior: null,
    options: { ...DEFAULT_RUN_OPTIONS, keepEvidence: false },
    sampleMeta: { S1: { sample: "S1", role: "sample" } },
    pairs,
    completed: {},
    failedSamples: [],
    demuxElapsedMs: 0,
    ...extra,
  });
  const pairOf = (r1: unknown, r2: unknown = r1) => ({ sample: "S1", r1, r2, totalBytes: 20, detectedRole: "sample" });

  it("round-trips a local-file checkpoint with its fingerprints", () => {
    const cp = normalizeRunCheckpoint(base([pairOf(local)]));
    expect(cp).toEqual(base([pairOf(local)]));
  });

  it("drops secret fields from remote descriptors", () => {
    const bs = {
      kind: "basespace", name: "S1_R1.fastq.gz", size: 9, fileId: "11", apiBase: "https://api.basespace.illumina.com",
      projectId: "P1", accessToken: "tok", signedUrl: "https://s3/x?X-Amz-Signature=1",
    };
    const s3 = {
      kind: "s3", name: "S1_R2.fastq.gz", size: 9, connectionId: "c1", endpointHost: "s3.amazonaws.com", bucket: "b",
      key: "k/S1_R2.fastq.gz", region: "us-east-1", addressing: "virtual", secretAccessKey: "SECRET",
    };
    const cp = normalizeRunCheckpoint(base([pairOf(bs, s3)]));
    const text = JSON.stringify(cp);
    expect(text).not.toMatch(/tok|Signature|SECRET/);
    expect(cp.job === "new-run" && cp.pairs[0]!.r1).toEqual({
      kind: "basespace", name: "S1_R1.fastq.gz", size: 9, fileId: "11", apiBase: "https://api.basespace.illumina.com", projectId: "P1",
    });
  });

  it("re-redacts a presigned displayUrl", () => {
    const presigned = {
      kind: "presigned", name: "S1_R1.fastq.gz", size: null, linkId: "link_1",
      displayUrl: "https://bucket.example/S1_R1.fastq.gz?X-Amz-Signature=abc#frag",
    };
    const cp = normalizeRunCheckpoint(base([pairOf(presigned)]));
    expect(cp.job === "new-run" && cp.pairs[0]!.r1).toMatchObject({ displayUrl: "https://bucket.example/S1_R1.fastq.gz" });
  });

  it("never accepts a File", () => {
    const file = new File([new Uint8Array(4)], "S1_R1.fastq.gz");
    expect(() => normalizeRunCheckpoint(base([pairOf(file)]))).toThrow(/File/);
  });

  it("rejects unknown shapes", () => {
    expect(() => normalizeRunCheckpoint(null)).toThrow();
    expect(() => normalizeRunCheckpoint({ ...base([]), version: 2 })).toThrow(/version/);
    expect(() => normalizeRunCheckpoint({ ...base([]), job: "mystery" })).toThrow();
    expect(() => normalizeRunCheckpoint({ ...base([]), status: "running" })).toThrow();
    expect(() => normalizeRunCheckpoint(base([pairOf({ kind: "ftp", name: "x", size: 1 })]))).toThrow();
    expect(() => normalizeRunCheckpoint(base([pairOf({ kind: "ena", name: "x", size: 1, url: "https://h/x?token=1", runAccession: "SRR1", mate: 1 })]))).toThrow();
  });

  it("keeps completed samples and failures with demux summaries normalised", () => {
    const completed = {
      S1: { demux: { sample: "S1", evidence_bytes: 100 }, evidenceByteLength: 100, mates: [{ mate: 1, remote: false, bytes: 10, bytesVerified: false, md5Verified: false }] },
      GHOST: { demux: { sample: "GHOST" }, evidenceByteLength: 1 },
    };
    const cp = normalizeRunCheckpoint(
      base([pairOf(local)], { stage: "pass2", completed, failedSamples: [{ sample: "S2", error: "boom" }, { bad: 1 }] })
    );
    if (cp.job !== "new-run") throw new Error("expected new-run");
    expect(cp.stage).toBe("pass2");
    expect(Object.keys(cp.completed)).toEqual(["S1"]);
    expect(cp.completed.S1!.demux.evidence_bytes).toBe(100);
    expect(cp.completed.S1!.demux.input_pairs).toBe(0);
    expect(cp.completed.S1!.mates).toHaveLength(1);
    expect(cp.failedSamples).toEqual([{ sample: "S2", error: "boom" }]);
  });

  describe("completed ODP samples", () => {
    const container = {
      bytes: 26_608_227, md5: "0123456789abcdef0123456789abcdef", bytesVerified: true, md5Verified: false,
      crcVerified: false, blobChecksum: "none", spots: 6340, schema: "NCBI:SRA:Illumina:tbl:phred:v2",
      qualityColumn: "ORIGINAL_QUALITY",
    };
    const sra = { spots: 6340, schema: "NCBI:SRA:Illumina:tbl:phred:v2", quality_column: "ORIGINAL_QUALITY", blob_checksum: "none", blobs_verified: 0 };
    const completedWith = (extra: Record<string, unknown>) =>
      normalizeRunCheckpoint(
        base([pairOf(local)], { completed: { S1: { demux: { sample: "S1", evidence_bytes: 100, sra }, evidenceByteLength: 100, ...extra } } })
      );
    const s1 = (cp: ReturnType<typeof normalizeRunCheckpoint>) => (cp.job === "new-run" ? cp.completed.S1 : undefined);

    it("keeps the transport, the container verification and the demux sra object", () => {
      const entry = s1(completedWith({ transport: "aws-odp-sra", container }));
      expect(entry).toMatchObject({ transport: "aws-odp-sra", container, demux: { sra } });
      expect(entry).not.toHaveProperty("mates");
      expect(s1(completedWith({ transport: "ena-fastq" }))).toMatchObject({ transport: "ena-fastq" });
    });

    it("reads an entry saved before transports (none of the new fields) as before", () => {
      const entry = s1(completedWith({}));
      expect(entry).toBeDefined();
      expect(entry).not.toHaveProperty("transport");
      expect(entry).not.toHaveProperty("container");
    });

    it("drops an entry whose transport or container is malformed, so the sample runs again", () => {
      expect(s1(completedWith({ transport: "ftp" }))).toBeUndefined();
      expect(s1(completedWith({ transport: "aws-odp-sra", container: { ...container, bytes: "26" } }))).toBeUndefined();
      expect(s1(completedWith({ transport: "aws-odp-sra", container: { ...container, blobChecksum: "sha1" } }))).toBeUndefined();
      expect(s1(completedWith({ transport: "aws-odp-sra", container: "x" }))).toBeUndefined();
      expect(s1(completedWith({ transport: "aws-odp-sra" }))).toBeUndefined();
      expect(s1(completedWith({ transport: "ena-fastq", container }))).toBeUndefined();
    });

    it("keeps an ENA FASTQ sample's fallback reason, and drops an entry with a bad or misplaced one", () => {
      expect(s1(completedWith({ transport: "ena-fastq", fallbackReason: "not-in-odp" }))).toMatchObject({
        transport: "ena-fastq",
        fallbackReason: "not-in-odp",
      });
      expect(s1(completedWith({ transport: "ena-fastq", fallbackReason: "unsupported-codec" }))?.fallbackReason).toBe("unsupported-codec");
      expect(s1(completedWith({ transport: "ena-fastq", fallbackReason: "flaky" }))).toBeUndefined();
      expect(s1(completedWith({ transport: "ena-fastq", fallbackReason: 404 }))).toBeUndefined();
      expect(s1(completedWith({ transport: "aws-odp-sra", container, fallbackReason: "not-in-odp" }))).toBeUndefined();
      expect(s1(completedWith({ fallbackReason: "not-in-odp" }))).toBeUndefined();
    });

    it("never keeps a field the container doesn't declare", () => {
      const entry = s1(completedWith({ transport: "aws-odp-sra", container: { ...container, url: "https://proxy/x?token=1" } }));
      expect(entry?.container).toEqual(container);
    });
  });

  it("keeps a credential failure's retryable flag, and reads older failures (no flag) as final", () => {
    const cp = normalizeRunCheckpoint(
      base([pairOf(local)], {
        failedSamples: [
          { sample: "S2", error: "BaseSpace session expired", retryable: true },
          { sample: "S3", error: "boom" },
          { sample: "S4", error: "odd", retryable: "yes" },
        ],
      })
    );
    if (cp.job !== "new-run") throw new Error("expected new-run");
    expect(cp.failedSamples).toEqual([
      { sample: "S2", error: "BaseSpace session expired", retryable: true },
      { sample: "S3", error: "boom" },
      { sample: "S4", error: "odd" },
    ]);
  });

  it("keeps only the declared sample metadata fields", () => {
    const sampleMeta = {
      S1: { sample: "S1", well: "A1", role: "neg", density: 3, token: "tok", nested: { x: 1 } },
      S2: { sample: "S2", role: "boss", density: "high", plate: 4 },
      S3: { well: "A3" },
    };
    const cp = normalizeRunCheckpoint(base([pairOf(local)], { sampleMeta }));
    if (cp.job !== "new-run") throw new Error("expected new-run");
    expect(cp.sampleMeta).toEqual({ S1: { sample: "S1", well: "A1", role: "neg", density: 3 }, S2: { sample: "S2" } });
  });

  it("keeps a run's last error, and falls back to the defaults for mistyped options", () => {
    const cp = normalizeRunCheckpoint(
      base([pairOf(local)], { status: "paused", lastError: "Every sample failed to download", options: { minReads: "3", chemistry: "8colour", keepEvidence: true, extra: 1 } })
    );
    if (cp.job !== "new-run") throw new Error("expected new-run");
    expect(cp.lastError).toBe("Every sample failed to download");
    expect(cp.options).toEqual({ ...DEFAULT_RUN_OPTIONS, keepEvidence: true });
    expect(normalizeRunCheckpoint(base([pairOf(local)], { lastError: 5 }))).not.toHaveProperty("lastError");
  });

  it("keeps the fast-path switch recorded at submit, and drops a mistyped one (the default, on, applies)", () => {
    expect(normalizeRunCheckpoint(base([pairOf(local)], { sraFastPath: false }))).toMatchObject({ sraFastPath: false });
    expect(normalizeRunCheckpoint(base([pairOf(local)], { sraFastPath: true }))).toMatchObject({ sraFastPath: true });
    expect(normalizeRunCheckpoint(base([pairOf(local)], { sraFastPath: "no" }))).not.toHaveProperty("sraFastPath");
  });

  it("round-trips a queued re-call", () => {
    const recall = {
      version: 1, runId: "run_2", runName: "Re-call", status: "queued", queueOrder: 3, createdAt: 1, updatedAt: 1,
      job: "recall", targetRunId: "run_0", priorId: null, options: DEFAULT_RUN_OPTIONS,
    };
    expect(normalizeRunCheckpoint(recall)).toEqual(recall);
  });
});

type FakeRequest = {
  result?: unknown;
  error?: unknown;
  onupgradeneeded?: () => void;
  onsuccess?: () => void;
  onerror?: () => void;
  onblocked?: () => void;
};

function fakeIndexedDb() {
  const requests: FakeRequest[] = [];
  const factory = {
    open: vi.fn(() => {
      const req: FakeRequest = {};
      requests.push(req);
      return req;
    }),
  };
  const db = () => ({ close: vi.fn(), onversionchange: null as null | (() => void) });
  return { factory, requests, db };
}

describe("openDb", () => {
  let fake: ReturnType<typeof fakeIndexedDb>;
  beforeEach(() => {
    closeDb();
    fake = fakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.factory);
  });
  afterEach(() => {
    closeDb();
    vi.unstubAllGlobals();
  });

  it("doesn't cache a failed open, so the next call tries again", async () => {
    const first = openDb();
    fake.requests[0]!.error = new Error("disk full");
    fake.requests[0]!.onerror!();
    await expect(first).rejects.toThrow(/disk full/);

    const second = openDb();
    expect(fake.factory.open).toHaveBeenCalledTimes(2);
    const db = fake.db();
    fake.requests[1]!.result = db;
    fake.requests[1]!.onsuccess!();
    await expect(second).resolves.toBe(db);
  });

  it("closes its connection when another tab upgrades, and reopens on the next call", async () => {
    const opening = openDb();
    const db = fake.db();
    fake.requests[0]!.result = db;
    fake.requests[0]!.onsuccess!();
    await opening;
    expect(openDb()).toBe(opening);

    db.onversionchange!();
    expect(db.close).toHaveBeenCalledTimes(1);
    void openDb();
    expect(fake.factory.open).toHaveBeenCalledTimes(2);
  });

  it("tells listeners to close other tabs when an older tab blocks the upgrade, then finishes once it's gone", async () => {
    const messages: string[] = [];
    const off = onDbBlocked((m) => messages.push(m));
    const opening = openDb();
    fake.requests[0]!.onblocked!();
    expect(messages).toEqual([DB_BLOCKED_MESSAGE]);
    const db = fake.db();
    fake.requests[0]!.result = db;
    fake.requests[0]!.onsuccess!();
    await expect(opening).resolves.toBe(db);
    off();
  });
});

describe("txDone", () => {
  function fakeTx() {
    const tx = new EventTarget() as EventTarget & { error: unknown };
    tx.error = null;
    const req = new EventTarget() as EventTarget & { result: unknown; error: unknown; transaction: unknown };
    req.result = "value";
    req.error = null;
    req.transaction = tx;
    return { tx, req: req as unknown as IDBRequest<string> & EventTarget, txTarget: tx };
  }

  it("resolves only once the transaction has committed, not when the request succeeds", async () => {
    const { req, txTarget } = fakeTx();
    let settled = false;
    const done = txDone(req).then((v) => {
      settled = true;
      return v;
    });
    req.dispatchEvent(new Event("success"));
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    txTarget.dispatchEvent(new Event("complete"));
    await expect(done).resolves.toBe("value");
  });

  it("lets several requests of one transaction each be awaited, and rejects on abort", async () => {
    const { req, txTarget } = fakeTx();
    const a = txDone(req);
    const b = txDone(req);
    txTarget.dispatchEvent(new Event("complete"));
    await expect(Promise.all([a, b])).resolves.toEqual(["value", "value"]);

    const second = fakeTx();
    const aborted = txDone(second.req);
    second.txTarget.dispatchEvent(new Event("abort"));
    await expect(aborted).rejects.toThrow(/aborted/);
  });
});
