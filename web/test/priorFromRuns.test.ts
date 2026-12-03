import { describe, expect, it } from "vitest";
import { canRunBeUsedAsPrior } from "../src/engine/runner";
import { DEFAULT_RUN_OPTIONS, type RunRecord } from "../src/types";

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run_1",
    name: "RUN_1",
    createdAt: 1,
    updatedAt: 1,
    status: "completed",
    panel: { id: "mad4hatter:D1.1+R1.2", label: "MADHatTeR D1.1 + R1.2", pools: ["D1.1", "R1.2"], targetCount: 214, isCustom: false },
    prior: null,
    options: { ...DEFAULT_RUN_OPTIONS },
    sampleNames: ["S1", "S2"],
    sampleMeta: {},
    hasEvidenceCache: false,
    evidenceBytes: 0,
    demuxSummaries: [],
    callSummaries: [],
    contamSummary: null,
    qc: {
      passRate: 100,
      passedSamples: 2,
      nonNegSamples: 2,
      medianDepth: 500,
      medianLociCovered: 200,
      crosstalkRate: 0,
      negTotal: 0,
      negClean: 0,
      posTotal: 0,
      posOk: 0,
      flaggedCalls: 0,
      flagBreakdown: {},
      verdict: "pass",
      funnel: { input: 1000, kept: 900, noPrimer: 30, primerDimers: 0, primerMismatch: 10, shortOrPhix: 10, lowQuality: 25, unmerged: 25 },
      samples: [],
      loci: [],
    },
    outputs: [],
    timingsMs: { demux: 10, calibrate: 5, call: 5, contam: 0, annotate: 5, total: 25 },
    peakWasmMemoryBytes: 0,
    recallCount: 0,
    ...overrides,
  };
}

describe("canRunBeUsedAsPrior", () => {
  it("allows completed runs with a saved db_bundle.tsv even when Pass-1 cache was pruned", () => {
    const run = makeRun({
      hasEvidenceCache: false,
      outputs: [{ fileName: "db_bundle.tsv", opfsKey: "db_bundle.tsv.gz", rawBytes: 4096, compressedBytes: 900 }],
    });
    expect(canRunBeUsedAsPrior(run)).toBe(true);
  });

  it("allows older completed runs that still have cached Pass-1 evidence", () => {
    const run = makeRun({ hasEvidenceCache: true, outputs: [] });
    expect(canRunBeUsedAsPrior(run)).toBe(true);
  });

  it("excludes runs with neither db_bundle.tsv nor Pass-1 evidence, or failed/empty runs", () => {
    expect(canRunBeUsedAsPrior(makeRun({ hasEvidenceCache: false, outputs: [] }))).toBe(false);
    expect(canRunBeUsedAsPrior(makeRun({ hasEvidenceCache: true, status: "failed" }))).toBe(false);
    expect(canRunBeUsedAsPrior(makeRun({ hasEvidenceCache: true, sampleNames: [] }))).toBe(false);
  });
});
