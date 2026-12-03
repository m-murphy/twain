import { describe, expect, it } from "vitest";
import { normalizeDemuxSummary, normalizeFunnelTotals, normalizeRunRecord } from "../src/storage/db";
import type { RunRecord } from "../src/types";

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

  it("migrates a full legacy RunRecord cleanly", () => {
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
    } as unknown as RunRecord;

    const norm = normalizeRunRecord(legacyRun);
    expect(norm.qc.funnel.kept).toBe(420);
    expect(norm.qc.funnel.noPrimer).toBe(30);
    expect(norm.demuxSummaries[0]!.pairs_merged).toBe(420);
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
      ],
    } as unknown as RunRecord;
    const stored = structuredClone(run);
    expect(normalizeRunRecord(stored).sampleMeta).toEqual(run.sampleMeta);
    expect(normalizeRunRecord(stored).sampleSheetSources).toEqual(run.sampleSheetSources);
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
