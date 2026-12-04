/**
 * End-to-end input-source provenance through `executeNewRun` / `executeRecallRun`, with a fake
 * worker that answers every message and builds `provenance.json` with the real WASM builder.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { build_plate_provenance_json, initSync } from "../../ts/wasm/twain_wasm.js";
import type { MergedPanelPayload } from "../src/panels/catalog";
import { buildResolverRegistry } from "../src/lib/remote/resolverRegistry";
import { createBaseSpaceResolver } from "../src/lib/remote/resolvers/basespace";
import { DEFAULT_RUN_OPTIONS, type BaseSpaceRemoteFastq, type MatchedFastqPair, type RunRecord } from "../src/types";

const outputs = new Map<string, string>();

vi.mock("../src/storage/opfs", () => ({
  deleteRunEvidence: vi.fn(async () => {}),
  deleteRunTempFastqs: vi.fn(async () => {}),
  ensureRunOutputsDir: vi.fn(async () => {}),
  requestPersistentStorage: vi.fn(async () => {}),
  readRunOutputText: vi.fn(async (_runId: string, key: string) => outputs.get(key) ?? ""),
}));
vi.mock("../src/storage/db", async (orig) => ({ ...(await orig<object>()), saveRun: vi.fn(async () => {}) }));

const { executeNewRun, executeRecallRun, projectRunExport } = await import("../src/engine/runner");

const SUMMARY = {
  input_pairs: 10, dropped_no_fwd_primer: 0, dropped_no_rev_primer: 0, dropped_mismatched_primers: 0,
  dropped_ambiguous_primer: 0, dropped_primer_dimer: 0, demuxed_pairs: 10, trimmed_readthrough: 0,
  dropped_short: 0, dropped_phix: 0, filtered_pairs: 10, loci_with_reads: 1, haplotypes: 1, pairs_in: 10,
  pairs_merged: 10, pairs_joined: 0, pairs_dropped_short: 0, pairs_dropped_overlap: 0, pairs_dropped_n: 0,
  pairs_dropped_ee: 0, evidence_bytes: 100, nextseq_used: false, chemistry_source: "auto", instrument_id: null,
  platform: null, flowcell_id: null, sequencing_run: null, multiple_runs_in_file: false,
};

type Msg = Record<string, unknown> & { id: number; type: string };

/** The provenance messages the fake worker saw, in order. */
let provenanceMessages: Msg[] = [];

function reply(msg: Msg): Record<string, unknown> {
  switch (msg.type) {
    case "demux": {
      const inputs = [msg.r1, msg.r2] as Array<{ size?: number; url?: string }>;
      // Local files report their size unverified; remote plans report a verified byte count.
      const mates = inputs.map((x, i) =>
        x.url
          ? { mate: i + 1, remote: true, bytes: 1000 + i, bytesVerified: true, md5Verified: false }
          : { mate: i + 1, remote: false, bytes: x.size ?? 0, bytesVerified: false, md5Verified: false }
      );
      return { summaryJson: JSON.stringify(SUMMARY), mates };
    }
    case "calibrate":
      return { calibrationTsv: "# run: R\n# samples: 1\n# min_parent: 25\n" };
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
    case "provenance":
      provenanceMessages.push(msg);
      return {
        provenanceJson: build_plate_provenance_json(
          msg.runName as string, msg.ampliconInfo as string, msg.referenceFasta as string,
          (msg.trfMaskFasta as string | null | undefined) ?? null,
          msg.densitiesCanonical as string | null, msg.calibrationTsv as string, msg.calibrationPinned as boolean,
          null, msg.demuxOptionsJson as string, msg.callOptionsJson as string, msg.contamEnabled as boolean,
          msg.contamOptionsJson as string | null, msg.annotateEnabled as boolean,
          msg.annotateOptionsJson as string | null, msg.inputSourcesJson as string | null | undefined,
          (msg.richAnnotateJson as string | null | undefined) ?? null
        ),
      };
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
  postMessage(msg: Msg) {
    if (msg.type === "cancel" || msg.type === "plan_reply") return;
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
const options = { ...DEFAULT_RUN_OPTIONS, workers: 1, contamination: false, annotate: false, keepEvidence: true };

const bs = (fileId: string, name: string): BaseSpaceRemoteFastq => ({
  kind: "basespace",
  fileId,
  name,
  size: 999,
  apiBase: "https://api.basespace.illumina.com",
  projectId: "P1",
});

const bsRegistry = buildResolverRegistry([
  createBaseSpaceResolver({
    getSession: () => ({
      regionId: "us",
      webBase: "https://basespace.illumina.com",
      apiBase: "https://api.basespace.illumina.com",
      browseToken: "browse",
      user: { id: "u", name: "U", email: "", isWorkgroup: false },
      projectTokens: { P1: "secret-project-token" },
      runTokens: {},
    }),
    fetch: (async () =>
      new Response(JSON.stringify({ HrefContent: "https://s3.example/k?X-Amz-Signature=SIG" }))) as typeof fetch,
  }),
]);

const pair = (sample: string, r1: MatchedFastqPair["r1"], r2: MatchedFastqPair["r2"]): MatchedFastqPair => ({
  sample,
  r1,
  r2,
  totalBytes: (r1.size ?? 0) + (r2.size ?? 0),
  detectedRole: "sample",
});

async function run(pairs: MatchedFastqPair[]): Promise<{ record: RunRecord; provenance: Record<string, unknown> }> {
  const record = await executeNewRun({
    runName: "R",
    pairs,
    panel,
    prior: null,
    sampleMeta: {},
    options,
    onProgress: () => {},
    resolvers: bsRegistry,
  });
  const entry = record.outputs.find((o) => o.fileName === "provenance.json")!;
  return { record, provenance: JSON.parse(outputs.get(entry.opfsKey)!) };
}

beforeAll(async () => {
  // The web package has no Node typings, so `node:fs` is typed here by hand.
  const fs = (await import("node:fs" as string)) as { readFileSync(p: URL): Uint8Array };
  initSync({ module: fs.readFileSync(new URL("../../ts/wasm/twain_wasm_bg.wasm", import.meta.url)) });
});
beforeEach(() => {
  vi.stubGlobal("Worker", FakeWorker);
  provenanceMessages = [];
  outputs.clear();
});
afterEach(() => vi.unstubAllGlobals());

describe("input-source provenance through the runner", () => {
  it("a local run lists one input source per sample in provenance.json and on the run", async () => {
    const f = (name: string, n: number) => new File([new Uint8Array(n)], name);
    const { record, provenance } = await run([
      pair("S1", f("S1_R1.fastq.gz", 3), f("S1_R2.fastq.gz", 4)),
      pair("S2", f("S2_R1.fastq.gz", 5), f("S2_R2.fastq.gz", 6)),
    ]);
    expect(provenance.input_sources).toEqual([
      {
        sample: "S1",
        provider: "local",
        mates: [
          { mate: 1, name: "S1_R1.fastq.gz", bytes: 3, bytes_verified: false, md5_verified: false },
          { mate: 2, name: "S1_R2.fastq.gz", bytes: 4, bytes_verified: false, md5_verified: false },
        ],
        attributes: {},
      },
      {
        sample: "S2",
        provider: "local",
        mates: [
          { mate: 1, name: "S2_R1.fastq.gz", bytes: 5, bytes_verified: false, md5_verified: false },
          { mate: 2, name: "S2_R2.fastq.gz", bytes: 6, bytes_verified: false, md5_verified: false },
        ],
        attributes: {},
      },
    ]);
    expect(record.inputSources?.map((s) => s.sample)).toEqual(["S1", "S2"]);
  });

  it("a BaseSpace run records basespace:// URIs and verified byte counts, never the token or signature", async () => {
    const { record, provenance } = await run([pair("S1", bs("11", "S1_R1.fastq.gz"), bs("12", "S1_R2.fastq.gz"))]);
    expect(provenance.input_sources).toEqual([
      {
        sample: "S1",
        provider: "basespace",
        mates: [
          { mate: 1, name: "S1_R1.fastq.gz", bytes: 1000, uri: "basespace://files/11", bytes_verified: true, md5_verified: false },
          { mate: 2, name: "S1_R2.fastq.gz", bytes: 1001, uri: "basespace://files/12", bytes_verified: true, md5_verified: false },
        ],
        attributes: { project_id: "P1" },
      },
    ]);
    const text = JSON.stringify({ provenance, record });
    expect(text).not.toMatch(/secret-project-token|X-Amz-Signature/);
  });

  it("a re-call keeps the parent's input sources on the run and in provenance.json", async () => {
    const { record } = await run([pair("S1", bs("11", "S1_R1.fastq.gz"), bs("12", "S1_R2.fastq.gz"))]);
    provenanceMessages = [];
    const recalled = await executeRecallRun({ run: record, panel, prior: null, options, onProgress: () => {} });
    expect(recalled.recallCount).toBe(1);
    expect(recalled.inputSources).toEqual(record.inputSources);
    const entry = recalled.outputs.find((o) => o.fileName === "provenance.json")!;
    const prov = JSON.parse(outputs.get(entry.opfsKey)!) as { input_sources: Array<{ sample: string }> };
    expect(prov.input_sources.map((s) => s.sample)).toEqual(["S1"]);
  });

  it("projectRunExport requires panel reference FASTA for masked allele export", async () => {
    const f = (name: string, n: number) => new File([new Uint8Array(n)], name);
    const { record } = await run([pair("S1", f("S1_R1.fastq.gz", 3), f("S1_R2.fastq.gz", 4))]);
    await expect(
      projectRunExport(record, null, { dataset: "alleles", preset: "default", collapse: "masked", keepJunction: false })
    ).rejects.toThrow(/reference FASTA is required/i);
  });
});
