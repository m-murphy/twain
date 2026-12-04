import { describe, expect, it } from "vitest";
import { normalizeDemuxSummary, normalizeFunnelTotals, normalizeRunRecord } from "../src/storage/db";
import type { ExportReceipt, InputSourceRecord, RunImportOrigin, RunRecord } from "../src/types";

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
