/**
 * Runner seam: new runs and re-annotations persist `resistance_summary.tsv` under the Standard
 * calling profile, re-annotate / re-call invalidate the warm query cache, and Export Studio
 * projections go through the warm query worker.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MergedPanelPayload } from "../src/panels/catalog";
import { DEFAULT_RESISTANCE_SETTINGS, resistanceSettingsToFilterPolicyJson } from "../src/lib/resistanceProfiles";
import { DEFAULT_RUN_OPTIONS, type MatchedFastqPair, type RunRecord } from "../src/types";

const outputs = new Map<string, string>();

vi.mock("../src/storage/opfs", () => ({
  deleteRunEvidence: vi.fn(async () => {}),
  deleteRunTempDownloads: vi.fn(async () => {}),
  ensureRunOutputsDir: vi.fn(async () => {}),
  requestPersistentStorage: vi.fn(async () => {}),
  readRunOutputText: vi.fn(async (_runId: string, key: string) => outputs.get(key) ?? ""),
}));
vi.mock("../src/storage/db", async (orig) => ({ ...(await orig<object>()), saveRun: vi.fn(async () => {}) }));
const invalidated: Array<string | null | undefined> = [];
vi.mock("../src/engine/queryWorker", async (orig) => ({
  ...(await orig<object>()),
  invalidateQueryCache: vi.fn(async (runId?: string | null) => void invalidated.push(runId)),
}));

const { executeNewRun, executeRecallRun, executeReannotateRun, projectRunExport } = await import("../src/engine/runner");
const { disposeQueryWorker } = await import("../src/engine/queryWorker");

const SUMMARY = {
  input_pairs: 10, dropped_no_fwd_primer: 0, dropped_no_rev_primer: 0, dropped_mismatched_primers: 0,
  dropped_ambiguous_primer: 0, dropped_primer_dimer: 0, demuxed_pairs: 10, trimmed_readthrough: 0,
  dropped_short: 0, dropped_phix: 0, filtered_pairs: 10, loci_with_reads: 1, haplotypes: 1, pairs_in: 10,
  pairs_merged: 10, pairs_joined: 0, pairs_dropped_short: 0, pairs_dropped_overlap: 0, pairs_dropped_n: 0,
  pairs_dropped_ee: 0, evidence_bytes: 100, nextseq_used: false, chemistry_source: "auto", instrument_id: null,
  platform: null, flowcell_id: null, sequencing_run: null, multiple_runs_in_file: false,
};

type Msg = Record<string, unknown> & { id: number; type: string };
let messages: Msg[] = [];
let workersSpawned = 0;

function reply(msg: Msg): Record<string, unknown> {
  switch (msg.type) {
    case "demux":
      return { summaryJson: JSON.stringify(SUMMARY), mates: [] };
    case "calibrate":
      return { calibrationTsv: "# run: R\n" };
    case "build_bundle":
      return { bundleTsv: "bundle\n" };
    case "prepare_caller":
      return { headers: { clusters: "c\n", calls: "sample_id\tlocus\tasv\n", samples: "s\n" } };
    case "call_sample":
      return {
        clustersRows: "",
        callsRows: "",
        sampleRow: "",
        summaryJson: JSON.stringify({
          sample: msg.sample, pairs: 10, loci_called: 1, total_calls: 1, minor_calls: 0,
          prior_genomes: null, genomes: 1, damage: 0, detection_share: 1,
        }),
      };
    case "annotate_rich":
      return {
        haplotypesTsv: "hap\n", allelesTsv: "all\n", tractsTsv: "", aaCallsTsv: "aa_calls\n",
        aaHaplotypesTsv: "aa_haps\n", aaVariantsTsv: "aa_vars\n", summaryJson: "{}",
      };
    case "project_resistance":
      return { primaryTsv: `summary:${msg.policyJson}`, uncollapsedTsv: "", reportJson: "{}" };
    case "query_project_resistance":
    case "query_project_alleles":
      return { primaryTsv: `${msg.type}:${msg.policyJson}`, uncollapsedTsv: "", reportJson: '{"output_rows":0}' };
    case "provenance":
      return { provenanceJson: "{}\n" };
    case "save_output": {
      const key = `${msg.runId}/${msg.fileName}`;
      outputs.set(key, msg.text as string);
      return { opfsKey: key, rawBytes: (msg.text as string).length, compressedBytes: 1 };
    }
    default:
      throw new Error(`fake worker: unexpected ${msg.type}`);
  }
}

class FakeWorker {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { message: string }) => void) | null = null;
  constructor() {
    workersSpawned++;
  }
  postMessage(msg: Msg) {
    if (msg.type === "cancel" || msg.type === "plan_reply") return;
    messages.push(msg);
    queueMicrotask(() => {
      try {
        this.onmessage?.({ data: { id: msg.id, ok: true, ...reply(msg) } });
      } catch (e) {
        this.onmessage?.({ data: { id: msg.id, ok: false, error: (e as Error).message } });
      }
    });
  }
  terminate() {}
}

const panel: MergedPanelPayload = {
  ampliconInfo: "target_name\tfwd_primer\trev_primer\tpool\nLOC1\tACGT\tTGCA\t1A\n",
  referenceFasta: ">LOC1\nACGTACGTAAAA\n",
  targetCount: 1,
  duplicateCount: 0,
  locusToPool: { LOC1: "1A" },
  selection: { id: "p", label: "Panel", pools: ["1A"], targetCount: 1, isCustom: false },
};
const options = { ...DEFAULT_RUN_OPTIONS, workers: 1, contamination: false, annotate: true, keepEvidence: true };
const STANDARD_POLICY = resistanceSettingsToFilterPolicyJson(DEFAULT_RESISTANCE_SETTINGS);

function newRun(): Promise<RunRecord> {
  const f = (name: string) => new File([new Uint8Array(3)], name);
  const pair: MatchedFastqPair = {
    sample: "S1", r1: f("S1_R1.fastq.gz"), r2: f("S1_R2.fastq.gz"), totalBytes: 6, detectedRole: "sample",
  };
  return executeNewRun({ runId: "run_r", runName: "R", pairs: [pair], panel, prior: null, sampleMeta: {}, options, onProgress: () => {} })
    .then((outcome) => {
      if (outcome.status !== "completed") throw new Error(`run ended ${outcome.status}`);
      return outcome.record;
    });
}

const savedSummary = (record: RunRecord) =>
  outputs.get(record.outputs.find((o) => o.fileName === "resistance_summary.tsv")!.opfsKey);

beforeEach(() => {
  vi.stubGlobal("Worker", FakeWorker);
  outputs.clear();
  messages = [];
  invalidated.length = 0;
  workersSpawned = 0;
});
afterEach(() => {
  disposeQueryWorker();
  vi.unstubAllGlobals();
});

describe("persisted resistance_summary.tsv uses the Standard calling profile", () => {
  it("for new runs", async () => {
    const record = await newRun();
    const proj = messages.filter((m) => m.type === "project_resistance");
    expect(proj.map((m) => m.policyJson)).toEqual([STANDARD_POLICY]);
    expect(savedSummary(record)).toBe(`summary:${STANDARD_POLICY}`);
  });

  it("for re-annotations, which also invalidate the warm query cache", async () => {
    const record = await newRun();
    messages = [];
    const updated = await executeReannotateRun(record, panel);
    expect(messages.filter((m) => m.type === "project_resistance").map((m) => m.policyJson)).toEqual([STANDARD_POLICY]);
    expect(savedSummary(updated)).toBe(`summary:${STANDARD_POLICY}`);
    expect(invalidated).toEqual([record.id]);
  });

  it("re-calls invalidate the warm query cache", async () => {
    const record = await newRun();
    await executeRecallRun({ run: record, panel, prior: null, options, onProgress: () => {} });
    expect(invalidated).toEqual([record.id]);
  });
});

describe("projectRunExport routes through the warm query worker", () => {
  it("sends resistance and allele exports as query messages to one reused worker", async () => {
    const record = await newRun();
    messages = [];
    workersSpawned = 0;
    const res = await projectRunExport(record, panel, { dataset: "resistance", collapse: "core", minReads: 3 });
    const all = await projectRunExport(record, panel, { dataset: "alleles", collapse: "core" });
    expect(messages.map((m) => m.type)).toEqual(["query_project_resistance", "query_project_alleles"]);
    expect(messages[0]).toMatchObject({ format: "summary", runId: record.id });
    expect(JSON.parse(String(messages[0]!.policyJson))).toMatchObject({ min_reads: 3 });
    expect(res.primaryTsv).toMatch(/^query_project_resistance:/);
    expect(all.primaryTsv).toMatch(/^query_project_alleles:/);
    expect(workersSpawned).toBe(1);
  });
});
