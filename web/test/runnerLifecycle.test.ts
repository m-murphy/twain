/**
 * The runner's full job lifecycle through `executeNewRun` / `executeRecallRun` and the run
 * controller: input-source provenance, ENA downloads, evidence retention, checkpoints, resuming
 * in Pass 1 and Pass 2, pause, hard cancel, and credentials that expire mid-run. A fake worker
 * answers every message and builds `provenance.json` with the real WASM builder.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { build_plate_provenance_json, initSync } from "../../ts/wasm/twain_wasm.js";
import { executeNewRun, executeRecallRun, projectRunExport } from "../src/engine/runner";
import { withoutRejectedBaseSpaceToken } from "../src/lib/basespace";
import { presignedDescriptor } from "../src/lib/cloud/presignedDescriptors";
import { createGoogleSession } from "../src/lib/google/session";
import { createPresignedLinkStore } from "../src/lib/remote/presignedLinkStore";
import { reconnectAndResume } from "../src/lib/remote/reconnect";
import { buildResolverRegistry } from "../src/lib/remote/resolverRegistry";
import { createBaseSpaceReconnect, createBaseSpaceResolver } from "../src/lib/remote/resolvers/basespace";
import { createEnaResolver } from "../src/lib/remote/resolvers/ena";
import { demuxSraDownload, OdpTransportError } from "../src/engine/sraDemux";
import { createGDriveReconnect, createGDriveResolver } from "../src/lib/remote/resolvers/gdrive";
import { createPresignedResolver } from "../src/lib/remote/resolvers/presigned";
import { createS3Resolver } from "../src/lib/remote/resolvers/s3";
import { createRunController } from "../src/lib/runController";
import {
  checkpointProgress,
  newRunCheckpoint,
  resumeOf,
  type CheckpointEntry,
  type CheckpointPair,
  type NewRunCheckpoint,
  type ResumablePair,
} from "../src/lib/runCheckpoint";
import { createRunLeases } from "../src/lib/runLease";
import { planResume, rebindLocal, rebindPresigned } from "../src/lib/runRecovery";
import { createS3CredentialSession } from "../src/lib/s3/credentialSession";
import { s3Descriptor } from "../src/lib/s3/selection";
import type { MergedPanelPayload } from "../src/panels/catalog";
import { checkpointSink, createMemoryCheckpointStore, type CheckpointStore } from "../src/storage/checkpointStore";
import * as db from "../src/storage/db";
import * as opfs from "../src/storage/opfs";
import {
  DEFAULT_RUN_OPTIONS,
  type ActiveRunProgress,
  type BaseSpaceRemoteFastq,
  type EnaRemoteFastq,
  type MatchedFastqPair,
  type RunRecord,
} from "../src/types";
import { memoryLockRegistry } from "./fixtures/memoryLocks";
import { memoryStorage } from "./fixtures/memoryStorage";

const outputs = vi.hoisted(() => new Map<string, string>());

vi.mock("../src/storage/opfs", () => ({
  deleteRunEvidence: vi.fn(async () => {}),
  deleteRunTempDownloads: vi.fn(async () => {}),
  ensureRunOutputsDir: vi.fn(async () => {}),
  requestPersistentStorage: vi.fn(async () => {}),
  readRunOutputText: vi.fn(async (_runId: string, key: string) => outputs.get(key) ?? ""),
}));
vi.mock("../src/storage/db", async (orig) => ({ ...(await orig<object>()), saveRun: vi.fn(async () => {}) }));

/** Polls `check` every millisecond until it stops throwing (the runner's async steps have landed). */
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { interval: 1, timeout: 2_000 });

const SUMMARY = {
  input_pairs: 10, dropped_no_fwd_primer: 0, dropped_no_rev_primer: 0, dropped_mismatched_primers: 0,
  dropped_ambiguous_primer: 0, dropped_primer_dimer: 0, demuxed_pairs: 10, trimmed_readthrough: 0,
  dropped_short: 0, dropped_phix: 0, filtered_pairs: 10, loci_with_reads: 1, haplotypes: 1, pairs_in: 10,
  pairs_merged: 10, pairs_joined: 0, pairs_dropped_short: 0, pairs_dropped_overlap: 0, pairs_dropped_n: 0,
  pairs_dropped_ee: 0, evidence_bytes: 100, nextseq_used: false, chemistry_source: "auto", instrument_id: null,
  platform: null, flowcell_id: null, sequencing_run: null, multiple_runs_in_file: false,
};

const SRA_SUMMARY = {
  spots: 6340, schema: "NCBI:SRA:Illumina:tbl:phred:v2", quality_column: "ORIGINAL_QUALITY", blob_checksum: "none", blobs_verified: 0,
};
/** What the `demux-sra` worker reports for a 2025-era run (no blob checksums, so CRC unverified). */
const SRA_CONTAINER = {
  bytes: 26_608_227, md5: "0123456789abcdef0123456789abcdef", bytesVerified: true, md5Verified: false, crcVerified: false,
  blobChecksum: "none", spots: 6340, schema: "NCBI:SRA:Illumina:tbl:phred:v2", qualityColumn: "ORIGINAL_QUALITY",
};

type Msg = Record<string, unknown> & { id: number; type: string };

/** The provenance messages the fake worker saw, in order. */
let provenanceMessages: Msg[] = [];
/** Every message the fake worker saw, in order. */
let workerMessages: Msg[] = [];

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
      return { summaryJson: JSON.stringify(SUMMARY), evidenceByteLength: SUMMARY.evidence_bytes, mates };
    }
    case "demux-sra":
      return {
        summaryJson: JSON.stringify({ ...SUMMARY, sra: SRA_SUMMARY }),
        evidenceByteLength: SUMMARY.evidence_bytes,
        container: SRA_CONTAINER,
      };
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

/** Worker message types and checkpoint/storage calls, interleaved in the order they happened. */
let eventLog: string[] = [];

/** Optional async stand-in for demux replies (a reply, or a worker error payload); `post` sends a message first (progress). */
let demuxOverride: ((msg: Msg, post: (data: Record<string, unknown>) => void) => Promise<Record<string, unknown>>) | null = null;

/** Every fake worker created, so a test can see that all of them were stopped. */
let fakeWorkers: FakeWorker[] = [];

class FakeWorker {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { message: string }) => void) | null = null;
  /** Like a real Web Worker, a terminated one never posts another message. */
  terminated = false;
  constructor() {
    fakeWorkers.push(this);
  }
  /** Delivers a reply unless the worker was terminated first. */
  deliver(data: Record<string, unknown>) {
    if (!this.terminated) this.onmessage?.({ data });
  }
  postMessage(msg: Msg) {
    if (this.terminated) return;
    if (msg.type === "cancel" || msg.type === "plan_reply") return;
    workerMessages.push(msg);
    eventLog.push(`worker:${msg.type}`);
    if ((msg.type === "demux" || msg.type === "demux-sra") && demuxOverride) {
      void demuxOverride(msg, (data) => this.deliver({ id: msg.id, ...data })).then((data) => this.deliver({ id: msg.id, ...data }));
      return;
    }
    queueMicrotask(() => {
      try {
        this.deliver({ id: msg.id, ok: true, ...reply(msg) });
      } catch (e) {
        this.deliver({ id: msg.id, ok: false, error: (e as Error).message });
      }
    });
  }
  terminate() {
    this.terminated = true;
  }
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

/** Runs `executeNewRun` to a saved record (fails the test if it pauses). */
async function runToRecord(args: Parameters<typeof executeNewRun>[0]): Promise<RunRecord> {
  const outcome = await executeNewRun(args);
  if (outcome.status !== "completed") throw new Error(`run ended ${outcome.status}`);
  return outcome.record;
}

const pair = (sample: string, r1: MatchedFastqPair["r1"], r2: MatchedFastqPair["r2"]): MatchedFastqPair => ({
  sample,
  r1,
  r2,
  totalBytes: (r1.size ?? 0) + (r2.size ?? 0),
  detectedRole: "sample",
});

async function run(pairs: MatchedFastqPair[]): Promise<{ record: RunRecord; provenance: Record<string, unknown> }> {
  const record = await runToRecord({
    runId: "run_test",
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
  demuxOverride = null;
  fakeWorkers = [];
  provenanceMessages = [];
  workerMessages = [];
  eventLog = [];
  outputs.clear();
  vi.clearAllMocks();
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

describe("ENA downloads through the runner", () => {
  const ENA = "https://ftp.sra.ebi.ac.uk";
  const enaMate = (acc: string, mate: 1 | 2): EnaRemoteFastq => ({
    kind: "ena",
    name: `${acc}_${mate}.fastq.gz`,
    url: `${ENA}/vol1/fastq/${acc.slice(0, 6)}/${acc}/${acc}_${mate}.fastq.gz`,
    runAccession: acc,
    mate,
    size: 500,
    expectedMd5: "052bbcdb980600ff9d7a8d42c72cc942",
  });
  const accs = Array.from({ length: 8 }, (_, i) => `SRR10000${i}`);
  const enaPairs = accs.map((acc) => pair(acc, enaMate(acc, 1), enaMate(acc, 2)));
  const verifiedMates = [1, 2].map((mate) => ({
    mate,
    remote: true,
    bytes: 500,
    md5: "052bbcdb980600ff9d7a8d42c72cc942",
    bytesVerified: true,
    md5Verified: true,
  }));

  function enaRun(pairs: MatchedFastqPair[], workers: number, onProgress: (p: ActiveRunProgress) => void = () => {}) {
    return runToRecord({
      runId: "run_ena",
      runName: "R",
      pairs,
      panel,
      prior: null,
      sampleMeta: {},
      options: { ...options, workers },
      onProgress,
      resolvers: buildResolverRegistry([createEnaResolver()]),
    });
  }

  it("keeps at most 1 sample downloading from ftp.sra.ebi.ac.uk, and reports 1 active worker", async () => {
    let inFlight = 0;
    let peak = 0;
    demuxOverride = async (msg) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight -= 1;
      expect(msg.r1).toHaveProperty("expected", { bytes: 500, md5: "052bbcdb980600ff9d7a8d42c72cc942" });
      return { ok: true, summaryJson: JSON.stringify(SUMMARY), mates: verifiedMates };
    };
    const active = { demux: new Set<number>(), later: new Set<number>() };
    const record = await enaRun(enaPairs, 8, (p) => active[p.phase === "demux" ? "demux" : "later"].add(p.activeWorkers));
    expect(peak).toBe(1);
    expect([...active.demux]).toEqual([1]);
    // Calling isn't network-bound, so it still uses the whole pool.
    expect([...active.later]).toEqual([8]);
    expect(record.sampleNames).toEqual(accs);
    expect(record.inputSources?.[0]?.mates.every((m) => m.md5Verified)).toBe(true);
  });

  const hinted = (acc: string): MatchedFastqPair => {
    const mate = (m: 1 | 2): EnaRemoteFastq => ({
      ...enaMate(acc, m),
      chemistryHint: "2colour",
      sourceAttributes: { run_accession: acc, instrument_model: "Illumina NextSeq 500" },
    });
    return { ...pair(acc, mate(1), mate(2)), chemistryHint: "2colour" };
  };
  const passMates = async () => ({ ok: true, summaryJson: JSON.stringify(SUMMARY), mates: verifiedMates });

  it("records each archive sample's chemistry hint in input_sources next to the run-level demux options", async () => {
    demuxOverride = passMates;
    const record = await enaRun([hinted("SRR100000")], 1);
    expect(provenanceMessages[0]?.demuxOptionsJson).toBe('{"chemistry":"auto"}');
    const entry = record.outputs.find((o) => o.fileName === "provenance.json")!;
    const prov = JSON.parse(outputs.get(entry.opfsKey)!) as { input_sources: Array<{ attributes: object }> };
    expect(prov.input_sources[0]?.attributes).toMatchObject({
      chemistry_hint: "2colour",
      instrument_model: "Illumina NextSeq 500",
    });
  });

  it("a re-call labels and records chemistry from the parent's demux, since it doesn't demux again", async () => {
    demuxOverride = passMates;
    const parent = await enaRun([hinted("SRR100000")], 1);
    provenanceMessages = [];
    const sources = new Set<string | undefined>();
    const recalled = await executeRecallRun({
      run: parent,
      panel,
      prior: null,
      options: { ...options, chemistry: "4colour" },
      onProgress: (p) => p.telemetry?.samples.forEach((s) => sources.add(s.chemistrySource)),
    });
    expect([...sources]).toEqual(["ENA instrument_model: Illumina NextSeq 500"]);
    expect(provenanceMessages[0]?.demuxOptionsJson).toBe('{"chemistry":"auto"}');
    // The record keeps the demux chemistry too, so a later re-call labels it the same way.
    expect(recalled.options.chemistry).toBe("auto");
  });

  it("fails only the sample whose download failed, naming accession, URL and reason", async () => {
    const badUrl = `${ENA}/vol1/fastq/SRR100/SRR100002/SRR100002_2.fastq.gz`;
    demuxOverride = async (msg) => {
      if (msg.sample !== "SRR100002") return { ok: true, summaryJson: JSON.stringify(SUMMARY), mates: verifiedMates };
      const message = `SRR100002_2.fastq.gz: MD5 mismatch (got 00, expected 05); gave up after 3 attempts (${badUrl})`;
      return { ok: false, error: message, errorInfo: { message, errorName: "RemoteFetchError" } };
    };
    const record = await enaRun(enaPairs.slice(0, 4), 4);
    expect(record.sampleNames).toEqual(["SRR100000", "SRR100001", "SRR100003"]);
    expect(record.failedSamples).toHaveLength(1);
    const failed = record.failedSamples![0]!;
    expect(failed.sample).toBe("SRR100002");
    expect(failed.error).toContain("SRR100002_2.fastq.gz");
    expect(failed.error).toContain(badUrl);
    expect(failed.error).toMatch(/MD5 mismatch/);
  });
});

describe("ENA runs via AWS Open Data (.sra)", () => {
  const ENA = "https://ftp.sra.ebi.ac.uk";
  const PROXY = "https://sra-proxy.example.workers.dev";
  const ODP = "https://sra-pub-run-odp.s3.amazonaws.com";
  const enaMate = (acc: string, mate: 1 | 2): EnaRemoteFastq => ({
    kind: "ena",
    name: `${acc}_${mate}.fastq.gz`,
    url: `${ENA}/vol1/fastq/${acc.slice(0, 6)}/${acc}/${acc}_${mate}.fastq.gz`,
    runAccession: acc,
    mate,
    size: 14_000_000,
    sourceAttributes: { run_accession: acc, study_accession: "PRJNA1" },
  });
  const enaPair = (acc: string): MatchedFastqPair => ({
    ...pair(acc, enaMate(acc, 1), enaMate(acc, 2)),
    inputSourceHints: { read_count: "6340" },
  });
  const accs = ["SRR33216516", "SRR33216517", "SRR33216518", "SRR33216519"];
  const enaRegistry = buildResolverRegistry([createEnaResolver()]);
  const fastqMates = [1, 2].map((mate) => ({ mate, remote: true, bytes: 500, bytesVerified: true, md5Verified: false }));

  function odpRun(extra: Partial<Parameters<typeof executeNewRun>[0]> = {}) {
    return runToRecord({
      runId: "run_odp", runName: "R", pairs: accs.map(enaPair), panel, prior: null, sampleMeta: {},
      options: { ...options, workers: 4 }, onProgress: () => {}, resolvers: enaRegistry,
      sraProxyBaseUrl: PROXY,
      ...extra,
    });
  }
  const provenanceOf = (record: RunRecord) =>
    JSON.parse(outputs.get(record.outputs.find((o) => o.fileName === "provenance.json")!.opfsKey)!) as {
      input_sources: Array<Record<string, unknown>>;
    };

  it("downloads each sample as one .sra through the proxy, in parallel, and records the container, not mates", async () => {
    let inFlight = 0;
    let peak = 0;
    demuxOverride = async (msg) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 1));
      inFlight -= 1;
      return { ok: true, ...reply(msg) };
    };
    const active = new Set<number>();
    const record = await odpRun({ onProgress: (p) => p.phase === "demux" && active.add(p.activeWorkers) });

    const requests = workerMessages.filter((m) => m.type === "demux-sra");
    expect(workerMessages.filter((m) => m.type === "demux")).toEqual([]);
    expect(requests.map((m) => m.plan)).toEqual(accs.map((a) => ({ url: `${PROXY}/sra/${a}`, displayName: `${a}.sra` })));
    expect(requests[0]).toMatchObject({ runId: "run_odp", sample: accs[0], accession: accs[0], expectedSpots: 6340 });
    // Proxy-origin slots, not the one-sample ENA slot.
    expect(peak).toBe(4);
    expect([...active]).toEqual([4]);

    expect(record.sampleNames).toEqual(accs);
    const src = record.inputSources![0]!;
    expect(src.mates).toEqual([]);
    expect(src.container).toEqual({
      name: "SRR33216516.sra", bytes: 26_608_227, uri: `${ODP}/sra/SRR33216516/SRR33216516`,
      md5: "0123456789abcdef0123456789abcdef", bytesVerified: true, md5Verified: false, crcVerified: false, format: "sra",
    });
    const prov = provenanceOf(record).input_sources[0]!;
    expect(prov).toMatchObject({
      sample: "SRR33216516",
      provider: "ena",
      mates: [],
      container: {
        name: "SRR33216516.sra", bytes: 26_608_227, uri: `${ODP}/sra/SRR33216516/SRR33216516`,
        md5: "0123456789abcdef0123456789abcdef", bytes_verified: true, md5_verified: false, crc_verified: false, format: "sra",
      },
    });
    expect(prov.attributes).toMatchObject({
      transport: "aws-odp-sra",
      sra_url: `${ODP}/sra/SRR33216516/SRR33216516`,
      sra_spots: "6340",
      sra_schema: "NCBI:SRA:Illumina:tbl:phred:v2",
      sra_quality_column: "ORIGINAL_QUALITY",
      read_count: "6340",
      run_accession: "SRR33216516",
    });
    expect(JSON.stringify({ prov: provenanceOf(record), record: record.inputSources })).not.toContain(PROXY);
    expect(vi.mocked(opfs.deleteRunTempDownloads)).toHaveBeenCalledWith("run_odp");
  });

  it("keeps ENA FASTQ (one sample at a time) when the run's fast path is off, and records that transport", async () => {
    workerMessages = [];
    demuxOverride = async () => ({ ok: true, summaryJson: JSON.stringify(SUMMARY), mates: fastqMates });
    const active = new Set<number>();
    const record = await odpRun({ sraFastPath: false, onProgress: (p) => p.phase === "demux" && active.add(p.activeWorkers) });
    expect(workerMessages.filter((m) => m.type === "demux-sra")).toEqual([]);
    expect(workerMessages.filter((m) => m.type === "demux")).toHaveLength(4);
    expect([...active]).toEqual([1]);
    expect(record.inputSources![0]!.attributes.transport).toBe("ena-fastq");
    expect(record.inputSources![0]!.mates).toHaveLength(2);
  });

  it("with no proxy configured, behaves as before the fast path: no transport anywhere", async () => {
    const store = createMemoryCheckpointStore();
    const pairs = accs.map(enaPair);
    await store.put(
      newRunCheckpoint({
        runId: "run_odp", runName: "R", status: "active", queueOrder: 1, now: 1, pairs,
        panel: panel.selection, prior: null, options, sampleMeta: {},
      })
    );
    // Snapshot the checkpoint as Pass 2 starts, before it's deleted.
    let atPass2: Awaited<ReturnType<typeof store.get>>;
    const setStage = store.setStage.bind(store);
    store.setStage = async (id, stage) => {
      await setStage(id, stage);
      atPass2 = await store.get(id);
    };
    workerMessages = [];
    demuxOverride = async () => ({ ok: true, summaryJson: JSON.stringify(SUMMARY), mates: fastqMates });
    const active = new Set<number>();
    const seen: ActiveRunProgress[] = [];
    const record = await odpRun({
      sraProxyBaseUrl: null,
      checkpoint: checkpointSink(store, "run_odp"),
      onProgress: (p) => {
        seen.push(p);
        if (p.phase === "demux") active.add(p.activeWorkers);
      },
    });
    const demuxes = workerMessages.filter((m) => m.type === "demux");
    expect(workerMessages.filter((m) => m.type === "demux-sra")).toEqual([]);
    expect(demuxes).toHaveLength(4);
    expect(demuxes.every((m) => !("transport" in m))).toBe(true);
    expect([...active]).toEqual([1]);
    expect(record.inputSources![0]!.attributes).not.toHaveProperty("transport");
    expect(provenanceOf(record).input_sources[0]!.attributes).not.toHaveProperty("transport");
    expect(seen.flatMap((p) => p.telemetry?.samples ?? []).every((s) => s.transport === undefined)).toBe(true);
    const e = atPass2;
    if (!e?.ok || e.checkpoint.job !== "new-run") throw new Error("no checkpoint");
    expect(Object.keys(e.checkpoint.completed)).toHaveLength(4);
    expect(Object.values(e.checkpoint.completed).every((c) => !("transport" in c))).toBe(true);
  });

  describe("live progress", () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const demuxingSnapshots = (seen: ActiveRunProgress[], sample: string) =>
      seen.flatMap((p) => p.telemetry?.samples.filter((s) => s.sample === sample && s.stage === "demuxing") ?? []);

    it("shows an ODP sample's transport, raw download bytes and rate, with its bar scaled from the .sra's size", async () => {
      const sraSize = 21_000_000; // the pair's two ENA FASTQs total 28 MB
      demuxOverride = async (msg, post) => {
        // Past the runner's 150 ms progress throttle, two messages a second apart: half the .sra downloaded.
        await sleep(160);
        const progress = { progress: true, wasmMemoryBytes: 0, transport: "aws-odp-sra", containerBytes: sraSize, downloading: true };
        post({ ...progress, bytesRead: sraSize * 0.125, downloadBytes: sraSize / 4 });
        await sleep(160);
        post({ ...progress, bytesRead: sraSize * 0.25, downloadBytes: sraSize / 2 });
        return { ok: true, ...reply(msg) };
      };
      const seen: ActiveRunProgress[] = [];
      await odpRun({ pairs: [enaPair(accs[0]!)], options: { ...options, workers: 1 }, onProgress: (p) => seen.push(p) });
      const last = demuxingSnapshots(seen, accs[0]!).at(-1)!;
      expect(last).toMatchObject({ transport: "aws-odp-sra", downloadBytes: sraSize / 2, totalBytes: 28_000_000 });
      // A quarter of the way (half downloaded, nothing demuxed), as a FASTQ sample would read.
      expect(last.bytesRead).toBe(7_000_000);
      expect(last.downloadRate).toBeGreaterThan(0);
      expect(seen.some((p) => (p.telemetry?.downloadRate ?? 0) > 0)).toBe(true);
    });

    it("shows a fallback sample as ENA FASTQ with its reason, and notes when the breaker turns the fast path off", async () => {
      demuxOverride = async (msg, post) => {
        if (msg.type === "demux-sra") return odpFailure(String(msg.sample), "proxy-unavailable");
        await sleep(160);
        post({ progress: true, wasmMemoryBytes: 0, transport: "ena-fastq", bytesRead: 1000, downloadBytes: 2000, downloading: true });
        return { ok: true, ...reply(msg) };
      };
      const seen: ActiveRunProgress[] = [];
      await odpRun({ options: { ...options, workers: 1 }, onProgress: (p) => seen.push(p) });
      expect(demuxingSnapshots(seen, accs[0]!).at(-1)).toMatchObject({ transport: "ena-fastq", fallbackReason: "proxy-unavailable" });
      // The fourth sample never tried ODP: plain ENA FASTQ, no reason.
      const fourth = demuxingSnapshots(seen, accs[3]!).at(-1)!;
      expect(fourth.transport).toBe("ena-fastq");
      expect(fourth.fallbackReason).toBeUndefined();
      const firstOff = seen.findIndex((p) => p.telemetry?.fastPathOff);
      expect(firstOff).toBeGreaterThan(0);
      expect(seen.slice(0, firstOff).every((p) => !p.telemetry?.fastPathOff)).toBe(true);
      expect(seen.at(-1)!.telemetry?.fastPathOff).toBe(true);
    });
  });

  /** The worker's reply when a `demux-sra` attempt fails with `reason`. */
  const odpFailure = (acc: string, reason: string, detail = "failed") => {
    const message = `${acc}.sra: ${detail}`;
    return { ok: false, error: message, errorInfo: { message, errorName: "OdpTransportError", fallbackReason: reason } };
  };

  it.each([
    ["not-in-odp", "HTTP 404"],
    ["aligned", "aligned: the run is aligned"],
    ["no-quality", "no-quality: no QUALITY column"],
    ["single-end", "single-end: one read per spot"],
    ["unsupported-layout", "unsupported-layout: 3 reads per spot"],
    ["unsupported-codec", "unsupported-codec: izip"],
    ["corrupt", "corrupt: blob checksum mismatch"],
    ["spot-count-mismatch", "6339 spots, but ENA reports 6340 reads"],
    ["proxy-unavailable", "network error"],
    ["sra-error", "the demux summary has no sra section"],
  ])("a %s ODP failure requeues the sample to ENA FASTQ, which completes and records the reason", async (reason, detail) => {
    demuxOverride = async (msg) => {
      if (msg.type === "demux-sra" && msg.sample === accs[1]) return odpFailure(accs[1]!, reason, detail);
      return { ok: true, ...reply(msg) };
    };
    const record = await odpRun();
    expect(record.sampleNames).toEqual(accs);
    expect(record.failedSamples ?? []).toEqual([]);
    const forSample = workerMessages.filter((m) => m.sample === accs[1] && m.type.startsWith("demux"));
    expect(forSample.map((m) => m.type)).toEqual(["demux-sra", "demux"]);
    expect([forSample[1]!.r1, forSample[1]!.r2].map((p) => (p as { url: string }).url)).toEqual([
      enaMate(accs[1]!, 1).url,
      enaMate(accs[1]!, 2).url,
    ]);

    const src = record.inputSources![1]!;
    expect(src.container).toBeUndefined();
    expect(src.mates).toHaveLength(2);
    expect(src.attributes).toMatchObject({ transport: "ena-fastq", fallback_reason: reason, run_accession: accs[1] });
    expect(provenanceOf(record).input_sources[1]!.attributes).toMatchObject({ transport: "ena-fastq", fallback_reason: reason });
    // The other samples came through ODP with no fallback reason.
    expect(record.inputSources![0]!.attributes.transport).toBe("aws-odp-sra");
    expect(record.inputSources![0]!.attributes).not.toHaveProperty("fallback_reason");
  });

  it("any other failure of an ODP worker request (not an OdpTransportError) falls back as sra-error", async () => {
    demuxOverride = async (msg) =>
      msg.type === "demux-sra" && msg.sample === accs[2] ? { ok: false, error: "RuntimeError: unreachable executed" } : { ok: true, ...reply(msg) };
    const record = await odpRun();
    expect(record.failedSamples ?? []).toEqual([]);
    expect(record.inputSources![2]!.attributes).toMatchObject({ transport: "ena-fastq", fallback_reason: "sra-error" });
  });

  it("a fallback sample takes the one-sample ENA slot only after its ODP attempt fails", async () => {
    const events: string[] = [];
    const gates = new Map<string, () => void>();
    const gate = (key: string) => new Promise<void>((r) => gates.set(key, r));
    demuxOverride = async (msg) => {
      const key = `${msg.type}:${msg.sample}`;
      events.push(`start ${key}`);
      if (msg.type === "demux-sra" && msg.sample === accs[0]) return odpFailure(accs[0]!, "not-in-odp");
      if (msg.type === "demux-sra" && msg.sample === accs[1]) {
        await gate(key);
        return odpFailure(accs[1]!, "unsupported-codec");
      }
      if (msg.type === "demux" && msg.sample === accs[0]) await gate(key);
      events.push(`end ${key}`);
      return { ok: true, ...reply(msg) };
    };
    const done = odpRun();
    // accs[0] fell back and holds the ENA slot while accs[1] is still on ODP (no ENA slot needed).
    await until(() => expect(gates.has(`demux:${accs[0]}`) && gates.has(`demux-sra:${accs[1]}`)).toBe(true));
    gates.get(`demux-sra:${accs[1]}`)!();
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
    // accs[1] fell back, but waits for the ENA slot accs[0] still holds.
    expect(events).not.toContain(`start demux:${accs[1]}`);
    gates.get(`demux:${accs[0]}`)!();
    const record = await done;
    expect(events.indexOf(`start demux:${accs[1]}`)).toBeGreaterThan(events.indexOf(`end demux:${accs[0]}`));
    expect(record.sampleNames).toEqual(accs);
    expect(record.inputSources!.map((s) => s.attributes.fallback_reason)).toEqual([
      "not-in-odp",
      "unsupported-codec",
      undefined,
      undefined,
    ]);
  });

  it("an ENA failure after a fallback fails only that sample, with the ENA error", async () => {
    demuxOverride = async (msg) => {
      if (msg.sample !== accs[1]) return { ok: true, ...reply(msg) };
      if (msg.type === "demux-sra") return odpFailure(accs[1]!, "not-in-odp", "HTTP 404");
      const message = `${accs[1]}_1.fastq.gz: HTTP 500 after retries`;
      return { ok: false, error: message, errorInfo: { message, errorName: "RemoteFetchError" } };
    };
    const record = await odpRun();
    expect(record.sampleNames).toEqual([accs[0], accs[2], accs[3]]);
    expect(record.failedSamples).toEqual([{ sample: accs[1], error: expect.stringContaining("fastq.gz: HTTP 500") }]);
    expect(workerMessages.filter((m) => m.sample === accs[1]).map((m) => m.type)).toEqual(["demux-sra", "demux"]);
  });

  describe("fast-path breaker", () => {
    const many = Array.from({ length: 8 }, (_, i) => `SRR3321652${i}`);
    const typesBySample = () => {
      const out = new Map<string, string[]>();
      for (const m of workerMessages.filter((x) => x.type.startsWith("demux"))) {
        out.set(String(m.sample), [...(out.get(String(m.sample)) ?? []), m.type]);
      }
      return out;
    };

    it("opens after three consecutive proxy-unavailable fallbacks: later samples never attempt ODP", async () => {
      demuxOverride = async (msg) =>
        msg.type === "demux-sra" ? odpFailure(String(msg.sample), "proxy-unavailable", "HTTP 502 after retries") : { ok: true, ...reply(msg) };
      const record = await odpRun({ pairs: many.map(enaPair), options: { ...options, workers: 1 } });
      expect(record.sampleNames).toEqual(many);
      const types = typesBySample();
      expect(many.slice(0, 3).map((s) => types.get(s))).toEqual(Array(3).fill(["demux-sra", "demux"]));
      expect(many.slice(3).map((s) => types.get(s))).toEqual(Array(5).fill(["demux"]));
      const attrs = record.inputSources!.map((s) => s.attributes);
      expect(attrs.map((a) => a.transport)).toEqual(Array(8).fill("ena-fastq"));
      // Only samples that tried ODP have a fallback reason.
      expect(attrs.map((a) => a.fallback_reason)).toEqual([...Array(3).fill("proxy-unavailable"), ...Array(5).fill(undefined)]);
    });

    it("a not-in-odp streak doesn't open it, and an ODP success resets the proxy-failure count", async () => {
      const reasons: Record<string, string> = {
        [many[0]!]: "proxy-unavailable",
        [many[1]!]: "proxy-unavailable",
        [many[3]!]: "proxy-unavailable",
        [many[4]!]: "not-in-odp",
        [many[5]!]: "not-in-odp",
        [many[6]!]: "not-in-odp",
      };
      demuxOverride = async (msg) => {
        const reason = msg.type === "demux-sra" ? reasons[String(msg.sample)] : undefined;
        return reason ? odpFailure(String(msg.sample), reason) : { ok: true, ...reply(msg) };
      };
      const record = await odpRun({ pairs: many.map(enaPair), options: { ...options, workers: 1 } });
      const types = typesBySample();
      // Every sample tried ODP: many[2] succeeded between the proxy failures, and not-in-odp never counts.
      expect(many.map((s) => types.get(s)![0])).toEqual(Array(8).fill("demux-sra"));
      expect(record.inputSources!.map((s) => s.attributes.transport)).toEqual([
        "ena-fastq", "ena-fastq", "aws-odp-sra", "ena-fastq", "ena-fastq", "ena-fastq", "ena-fastq", "aws-odp-sra",
      ]);
    });

    it("isn't persisted: a resumed run tries ODP again for its remaining samples", async () => {
      const store = createMemoryCheckpointStore();
      const pairs = many.map(enaPair);
      await store.put(
        newRunCheckpoint({
          runId: "run_odp", runName: "R", status: "active", queueOrder: 1, now: 1, pairs,
          panel: panel.selection, prior: null, options, sampleMeta: {},
        })
      );
      const stop = new AbortController();
      let enaDone = 0;
      demuxOverride = async (msg) => {
        if (msg.type === "demux-sra") return odpFailure(String(msg.sample), "proxy-unavailable");
        // Pause once the breaker is open and four samples are done over ENA.
        if (++enaDone === 4) stop.abort();
        return { ok: true, ...reply(msg) };
      };
      const outcome = await executeNewRun({
        runId: "run_odp", runName: "R", pairs, panel, prior: null, sampleMeta: {},
        options: { ...options, workers: 1 }, onProgress: () => {}, resolvers: enaRegistry, sraProxyBaseUrl: PROXY,
        checkpoint: checkpointSink(store, "run_odp"), stopSignal: stop.signal,
      });
      expect(outcome).toEqual({ status: "paused" });
      expect(workerMessages.filter((m) => m.type === "demux-sra")).toHaveLength(3);

      const e = await store.get("run_odp");
      if (!e?.ok || e.checkpoint.job !== "new-run") throw new Error("no checkpoint");
      workerMessages = [];
      demuxOverride = null;
      const resumed = await odpRun({ pairs: e.checkpoint.pairs, resume: resumeOf(e.checkpoint), options: { ...options, workers: 1 } });
      expect(workerMessages.filter((m) => m.type === "demux-sra").map((m) => m.sample)).toEqual(many.slice(4));
      expect(workerMessages.filter((m) => m.type === "demux")).toEqual([]);
      expect(resumed.inputSources!.map((s) => s.attributes.transport)).toEqual([
        ...Array(4).fill("ena-fastq"),
        ...Array(4).fill("aws-odp-sra"),
      ]);
    });

    it("with the proxy on a dead host, every sample fails over through the real download path and the run completes via ENA", async () => {
      // The fake worker runs the real `demux-sra` download against a fetch that can't connect.
      let fetches = 0;
      const deadFetch = (async () => {
        fetches += 1;
        throw new TypeError("Failed to fetch");
      }) as typeof fetch;
      const deadHost = "https://sra-proxy.invalid";
      demuxOverride = async (msg) => {
        if (msg.type !== "demux-sra") return { ok: true, ...reply(msg) };
        const plan = msg.plan as { url: string; displayName: string };
        expect(plan.url.startsWith(deadHost)).toBe(true);
        try {
          await demuxSraDownload({
            plan,
            sample: String(msg.sample),
            accession: String(msg.accession),
            writer: { open: async () => ({ write: async () => {}, close: async () => new Blob() }), delete: async () => {} },
            pipeline: { fetch: deadFetch, requestFreshPlan: async () => plan, sleep: async () => {} },
            demux: () => {
              throw new Error("never reached");
            },
            writeEvidence: async () => 0,
          });
          throw new Error("downloaded from a dead host");
        } catch (err) {
          if (!(err instanceof OdpTransportError)) throw err;
          return { ok: false, error: err.message, errorInfo: { message: err.message, errorName: err.name, fallbackReason: err.reason } };
        }
      };
      const progress: ActiveRunProgress[] = [];
      const record = await odpRun({
        pairs: many.map(enaPair),
        sraProxyBaseUrl: deadHost,
        onProgress: (p) => progress.push(p),
      });
      expect(record.sampleNames).toEqual(many);
      expect(record.failedSamples ?? []).toEqual([]);
      const odpAttempts = workerMessages.filter((m) => m.type === "demux-sra");
      // Four workers start four ODP attempts at once; the breaker opens on the third failure.
      expect(odpAttempts.length).toBeGreaterThanOrEqual(3);
      expect(odpAttempts.length).toBeLessThanOrEqual(4);
      expect(fetches).toBeGreaterThan(odpAttempts.length); // each attempt retried before giving up
      expect(workerMessages.filter((m) => m.type === "demux")).toHaveLength(8);
      const attrs = record.inputSources!.map((s) => s.attributes);
      expect(attrs.every((a) => a.transport === "ena-fastq")).toBe(true);
      expect(attrs.filter((a) => a.fallback_reason === "proxy-unavailable")).toHaveLength(odpAttempts.length);
      expect(JSON.stringify(provenanceOf(record))).not.toContain(deadHost);
    });
  });

  it("Pause during an ODP download: a failed attempt neither completes nor falls back, and Resume replans it through ODP", async () => {
    const store = createMemoryCheckpointStore();
    const pairs = accs.map(enaPair);
    await store.put(
      newRunCheckpoint({
        runId: "run_odp", runName: "R", status: "active", queueOrder: 1, now: 1, pairs,
        panel: panel.selection, prior: null, options, sampleMeta: {},
      })
    );
    const stop = new AbortController();
    const gates = new Map<string, () => void>();
    demuxOverride = async (msg) => {
      await new Promise<void>((r) => gates.set(String(msg.sample), r));
      // accs[0]'s download drops after Pause; accs[1]'s finishes (Pause lets in-flight work end).
      return msg.sample === accs[0] ? odpFailure(accs[0]!, "proxy-unavailable") : { ok: true, ...reply(msg) };
    };
    const done = executeNewRun({
      runId: "run_odp", runName: "R", pairs, panel, prior: null, sampleMeta: {},
      options: { ...options, workers: 2 }, onProgress: () => {}, resolvers: enaRegistry, sraProxyBaseUrl: PROXY,
      checkpoint: checkpointSink(store, "run_odp"), stopSignal: stop.signal,
    });
    await until(() => expect([...gates.keys()]).toEqual([accs[0], accs[1]]));
    stop.abort();
    gates.get(accs[0]!)!();
    gates.get(accs[1]!)!();
    expect(await done).toEqual({ status: "paused" });
    expect(workerMessages.map((m) => `${m.type}:${m.sample}`)).toEqual([`demux-sra:${accs[0]}`, `demux-sra:${accs[1]}`]);
    const e = await store.get("run_odp");
    if (!e?.ok || e.checkpoint.job !== "new-run") throw new Error("no checkpoint");
    expect(Object.keys(e.checkpoint.completed)).toEqual([accs[1]]);
    expect(e.checkpoint.failedSamples).toEqual([]);

    workerMessages = [];
    demuxOverride = null;
    const resumed = await odpRun({ pairs: e.checkpoint.pairs, resume: resumeOf(e.checkpoint), options: { ...options, workers: 1 } });
    expect(workerMessages.filter((m) => m.type.startsWith("demux")).map((m) => `${m.type}:${m.sample}`)).toEqual([
      `demux-sra:${accs[0]}`,
      `demux-sra:${accs[2]}`,
      `demux-sra:${accs[3]}`,
    ]);
    expect(resumed.inputSources!.every((s) => s.attributes.transport === "aws-odp-sra" && !s.attributes.fallback_reason)).toBe(true);
  });

  it("checkpoints a fallback sample's reason, and a resume keeps it in provenance", async () => {
    const store = createMemoryCheckpointStore();
    const pairs = accs.map(enaPair);
    await store.put(
      newRunCheckpoint({
        runId: "run_odp", runName: "R", status: "active", queueOrder: 1, now: 1, pairs,
        panel: panel.selection, prior: null, options, sampleMeta: {},
      })
    );
    const fallingBack = (msg: Msg) =>
      msg.type === "demux-sra" && msg.sample === accs[0] ? odpFailure(accs[0]!, "corrupt") : { ok: true, ...reply(msg) };
    // accs[0] falls back and finishes on ENA; the others hang when the tab dies.
    demuxOverride = async (msg) => (msg.sample === accs[0] ? fallingBack(msg) : new Promise(() => {}));
    void odpRun({ checkpoint: checkpointSink(store, "run_odp") }).catch(() => {});
    const cp = await until(async () => {
      const e = await store.get("run_odp");
      if (!e?.ok || e.checkpoint.job !== "new-run") throw new Error("no checkpoint");
      expect(Object.keys(e.checkpoint.completed)).toEqual([accs[0]]);
      return e.checkpoint;
    });
    expect(cp.completed[accs[0]!]).toMatchObject({ transport: "ena-fastq", fallbackReason: "corrupt" });

    demuxOverride = async (msg) => fallingBack(msg);
    const uninterrupted = await odpRun();
    workerMessages = [];
    const resumed = await odpRun({ pairs: cp.pairs.map((p, i) => (i < 1 ? p : enaPair(p.sample))), resume: resumeOf(cp) });
    expect(resumed.inputSources![0]!.attributes.fallback_reason).toBe("corrupt");
    expect(provenanceOf(resumed).input_sources).toEqual(provenanceOf(uninterrupted).input_sources);
  });

  it("checkpoints a completed ODP sample's transport and container, and a resume keeps its provenance", async () => {
    const store = createMemoryCheckpointStore();
    const pairs = accs.map(enaPair);
    await store.put(
      newRunCheckpoint({
        runId: "run_odp", runName: "R", status: "active", queueOrder: 1, now: 1, pairs,
        panel: panel.selection, prior: null, options, sampleMeta: {},
      })
    );
    // The first two samples finish; the others are in flight when the tab dies.
    demuxOverride = async (msg) => (msg.sample === accs[0] || msg.sample === accs[1] ? { ok: true, ...reply(msg) } : new Promise(() => {}));
    void odpRun({ checkpoint: checkpointSink(store, "run_odp") }).catch(() => {});
    const cp = await until(async () => {
      const e = await store.get("run_odp");
      if (!e?.ok || e.checkpoint.job !== "new-run") throw new Error("no checkpoint");
      expect(Object.keys(e.checkpoint.completed).sort()).toEqual([accs[0], accs[1]]);
      return e.checkpoint;
    });
    expect(cp.completed[accs[0]!]).toMatchObject({ transport: "aws-odp-sra", container: SRA_CONTAINER });
    expect(cp.pairs[0]!.inputSourceHints).toEqual({ read_count: "6340" });

    demuxOverride = null;
    const uninterrupted = await odpRun();
    workerMessages = [];
    const resumed = await odpRun({ pairs: cp.pairs.map((p, i) => (i < 2 ? p : enaPair(p.sample))), resume: resumeOf(cp) });
    expect(workerMessages.filter((m) => m.type === "demux-sra").map((m) => m.sample)).toEqual([accs[2], accs[3]]);
    expect(resumed.inputSources).toEqual(uninterrupted.inputSources);
    expect(provenanceOf(resumed).input_sources).toEqual(provenanceOf(uninterrupted).input_sources);
  });
});

describe("run ID and evidence retention", () => {
  const local = (sample: string) =>
    pair(sample, new File([new Uint8Array(3)], `${sample}_R1.fastq.gz`), new File([new Uint8Array(4)], `${sample}_R2.fastq.gz`));

  function runWith(keepEvidence: boolean) {
    return runToRecord({
      runId: "run_from_caller",
      runName: "R",
      pairs: [local("S1"), local("S2")],
      panel,
      prior: null,
      sampleMeta: {},
      options: { ...options, keepEvidence },
      onProgress: () => {},
    });
  }

  it("uses the run ID it's given for the saved record and every OPFS path", async () => {
    const record = await runWith(true);
    expect(record.id).toBe("run_from_caller");
    expect(vi.mocked(db.saveRun)).toHaveBeenCalledWith(expect.objectContaining({ id: "run_from_caller" }));
    const ids = new Set(workerMessages.filter((m) => "runId" in m).map((m) => m.runId));
    expect(ids).toEqual(new Set(["run_from_caller"]));
    expect(workerMessages.some((m) => m.type === "demux")).toBe(true);
    expect(vi.mocked(opfs.deleteRunTempDownloads)).toHaveBeenCalledWith("run_from_caller");
  });

  it("with keepEvidence off, deletes evidence only after the run record is saved", async () => {
    const record = await runWith(false);
    expect(record.hasEvidenceCache).toBe(false);
    const saved = vi.mocked(db.saveRun).mock.invocationCallOrder[0]!;
    const deleted = vi.mocked(opfs.deleteRunEvidence).mock.invocationCallOrder[0]!;
    expect(vi.mocked(opfs.deleteRunEvidence)).toHaveBeenCalledWith("run_from_caller");
    expect(saved).toBeLessThan(deleted);
  });

  it("with keepEvidence on, never deletes evidence", async () => {
    await runWith(true);
    expect(vi.mocked(opfs.deleteRunEvidence)).not.toHaveBeenCalled();
  });

  it("keeps the evidence when saving the run record fails", async () => {
    vi.mocked(db.saveRun).mockRejectedValueOnce(new Error("quota exceeded"));
    await expect(runWith(false)).rejects.toThrow(/quota exceeded/);
    expect(vi.mocked(opfs.deleteRunEvidence)).not.toHaveBeenCalled();
  });
});

describe("run checkpoint", () => {
  const ENA = "https://ftp.sra.ebi.ac.uk";
  const ena = (acc: string, mate: 1 | 2): EnaRemoteFastq => ({
    kind: "ena",
    name: `${acc}_${mate}.fastq.gz`,
    url: `${ENA}/vol1/fastq/${acc.slice(0, 6)}/${acc}/${acc}_${mate}.fastq.gz`,
    runAccession: acc,
    mate,
    size: 500,
  });
  const accs = ["SRR1", "SRR2", "SRR3"];
  const pairs = accs.map((a) => pair(a, ena(a, 1), ena(a, 2)));
  const mates = [1, 2].map((mate) => ({ mate, remote: true, bytes: 500, bytesVerified: true, md5Verified: false }));

  async function startRun(store: CheckpointStore, keepEvidence = true) {
    await store.put(
      newRunCheckpoint({
        runId: "run_cp", runName: "R", status: "active", queueOrder: 1, now: 1, pairs,
        panel: panel.selection, prior: null, options: { ...options, keepEvidence }, sampleMeta: {},
      })
    );
    const sink = checkpointSink(store, "run_cp");
    const logged = {
      patchCompleted: async (s: string, d: Parameters<typeof sink.patchCompleted>[1]) => {
        eventLog.push(`checkpoint:completed:${s}`);
        await sink.patchCompleted(s, d);
      },
      patchFailed: async (s: string, e: string) => {
        eventLog.push(`checkpoint:failed:${s}`);
        await sink.patchFailed(s, e);
      },
      setStage: async (stage: "demux" | "pass2") => {
        eventLog.push(`checkpoint:stage:${stage}`);
        await sink.setStage(stage);
      },
      remove: async () => {
        eventLog.push("checkpoint:remove");
        await sink.remove();
      },
    };
    return runToRecord({
      runId: "run_cp", runName: "R", pairs, panel, prior: null, sampleMeta: {},
      options: { ...options, keepEvidence, workers: 3 }, onProgress: () => {},
      resolvers: buildResolverRegistry([createEnaResolver()]),
      checkpoint: logged,
    });
  }

  it("records each finished sample with its summary, evidence length and mates, and each failure", async () => {
    const store = createMemoryCheckpointStore();
    let seen: CheckpointEntry | undefined;
    demuxOverride = async (msg) => {
      if (msg.sample === "SRR2") {
        const message = "SRR2_1.fastq.gz: HTTP 404";
        return { ok: false, error: message, errorInfo: { message, errorName: "RemoteFetchError" } };
      }
      if (msg.sample === "SRR3") seen = await store.get("run_cp");
      return { ok: true, summaryJson: JSON.stringify({ ...SUMMARY, input_pairs: 42 }), evidenceByteLength: 4321, mates };
    };
    // Snapshot the checkpoint as Pass 2 starts, before it's deleted.
    let atCalibrate: CheckpointEntry | undefined;
    const origPatch = store.setStage.bind(store);
    store.setStage = async (id, stage) => {
      await origPatch(id, stage);
      atCalibrate = await store.get(id);
    };
    const record = await startRun(store);
    expect(record.sampleNames).toEqual(["SRR1", "SRR3"]);
    expect(seen?.ok && seen.checkpoint.job === "new-run" && seen.checkpoint.status).toBe("active");
    if (!atCalibrate?.ok || atCalibrate.checkpoint.job !== "new-run") throw new Error("no checkpoint at Pass 2");
    const cp = atCalibrate.checkpoint;
    expect(cp.stage).toBe("pass2");
    expect(Object.keys(cp.completed).sort()).toEqual(["SRR1", "SRR3"]);
    expect(cp.completed.SRR1).toEqual({
      demux: expect.objectContaining({ sample: "SRR1", input_pairs: 42 }),
      evidenceByteLength: 4321,
      mates,
    });
    expect(cp.failedSamples).toEqual([{ sample: "SRR2", error: expect.stringContaining("HTTP 404") }]);
    expect(eventLog.filter((e) => e === "checkpoint:completed:SRR1")).toHaveLength(1);
  });

  it("flips the stage to pass2 before calibrate", async () => {
    await startRun(createMemoryCheckpointStore());
    expect(eventLog.indexOf("checkpoint:stage:pass2")).toBeGreaterThan(-1);
    expect(eventLog.indexOf("checkpoint:stage:pass2")).toBeLessThan(eventLog.indexOf("worker:calibrate"));
  });

  it("saves the record, then deletes the checkpoint, then the evidence", async () => {
    vi.mocked(db.saveRun).mockImplementationOnce(async () => void eventLog.push("saveRun"));
    vi.mocked(opfs.deleteRunEvidence).mockImplementationOnce(async () => void eventLog.push("deleteRunEvidence"));
    const store = createMemoryCheckpointStore();
    await startRun(store, false);
    const tail = eventLog.filter((e) => ["saveRun", "checkpoint:remove", "deleteRunEvidence"].includes(e));
    expect(tail).toEqual(["saveRun", "checkpoint:remove", "deleteRunEvidence"]);
    expect(await store.get("run_cp")).toBeUndefined();
  });

  it("fails the run with a clear message when progress can't be saved", async () => {
    const store = createMemoryCheckpointStore();
    store.patchCompleted = async () => {
      throw new Error("QuotaExceededError");
    };
    await expect(startRun(store)).rejects.toThrow(/Couldn't save progress: QuotaExceededError/);
    expect(vi.mocked(db.saveRun)).not.toHaveBeenCalled();
  });
});

describe("resuming a checkpoint in Pass 2", () => {
  const ENA = "https://ftp.sra.ebi.ac.uk";
  const ena = (acc: string, mate: 1 | 2): EnaRemoteFastq => ({
    kind: "ena",
    name: `${acc}_${mate}.fastq.gz`,
    url: `${ENA}/vol1/fastq/${acc.slice(0, 6)}/${acc}/${acc}_${mate}.fastq.gz`,
    runAccession: acc,
    mate,
    size: 500,
  });
  const accs = ["SRR1", "SRR2", "SRR3", "SRR4"];
  const pairs = accs.map((a) => pair(a, ena(a, 1), ena(a, 2)));
  const mates = [1, 2].map((mate) => ({ mate, remote: true, bytes: 500, bytesVerified: true, md5Verified: false }));
  const enaRegistry = buildResolverRegistry([createEnaResolver()]);
  const failSRR3 = async (msg: Msg) => {
    if (msg.sample === "SRR3") {
      const message = "SRR3_1.fastq.gz: HTTP 404";
      return { ok: false, error: message, errorInfo: { message, errorName: "RemoteFetchError" } };
    }
    return { ok: true, summaryJson: JSON.stringify({ ...SUMMARY, input_pairs: Number(String(msg.sample).slice(3)) }), evidenceByteLength: 100, mates };
  };

  /** Runs to the start of Pass 2, crashes at calibrate, and returns the checkpoint left behind. */
  async function crashAtCalibrate(keepEvidence = true): Promise<NewRunCheckpoint> {
    const store = createMemoryCheckpointStore();
    await store.put(
      newRunCheckpoint({
        runId: "run_r", runName: "R", status: "active", queueOrder: 1, now: 1, pairs,
        panel: panel.selection, prior: null, options: { ...options, keepEvidence }, sampleMeta: {},
      })
    );
    demuxOverride = failSRR3;
    let calibrate = false;
    const worker = FakeWorker.prototype.postMessage;
    vi.spyOn(FakeWorker.prototype, "postMessage").mockImplementation(function (this: FakeWorker, msg: Msg) {
      if (msg.type === "calibrate" && !calibrate) {
        calibrate = true;
        this.onmessage?.({ data: { id: msg.id, ok: false, error: "tab closed" } });
        return;
      }
      worker.call(this, msg);
    });
    await expect(
      executeNewRun({
        runId: "run_r", runName: "R", pairs, panel, prior: null, sampleMeta: {},
        options: { ...options, keepEvidence, workers: 2 }, onProgress: () => {}, resolvers: enaRegistry,
        checkpoint: checkpointSink(store, "run_r"),
      })
    ).rejects.toThrow(/tab closed/);
    vi.mocked(FakeWorker.prototype.postMessage).mockRestore();
    const e = await store.get("run_r");
    if (!e?.ok || e.checkpoint.job !== "new-run") throw new Error("no checkpoint");
    return e.checkpoint;
  }

  function resumeFrom(cp: NewRunCheckpoint, extra: Partial<Parameters<typeof executeNewRun>[0]> = {}) {
    return runToRecord({
      runId: cp.runId, runName: cp.runName, pairs: cp.pairs, panel, prior: null, sampleMeta: cp.sampleMeta,
      options: { ...cp.options, workers: 2 }, onProgress: () => {}, resolvers: enaRegistry,
      resume: { completed: cp.completed, failedSamples: cp.failedSamples, demuxElapsedMs: cp.demuxElapsedMs },
      ...extra,
    });
  }

  it("sends no demux messages and saves a record shaped like an uninterrupted run", async () => {
    demuxOverride = failSRR3;
    const uninterrupted = await runToRecord({
      runId: "run_r", runName: "R", pairs, panel, prior: null, sampleMeta: {},
      options: { ...options, workers: 2 }, onProgress: () => {}, resolvers: enaRegistry,
    });

    const cp = await crashAtCalibrate();
    expect(cp.stage).toBe("pass2");
    workerMessages = [];
    const resumed = await resumeFrom({ ...cp, demuxElapsedMs: 5000 });

    expect(workerMessages.filter((m) => m.type === "demux")).toEqual([]);
    expect(workerMessages.some((m) => m.type === "calibrate")).toBe(true);
    expect(resumed.id).toBe("run_r");
    expect(resumed.sampleNames).toEqual(["SRR1", "SRR2", "SRR4"]);
    expect(resumed.sampleNames).toEqual(uninterrupted.sampleNames);
    expect(resumed.demuxSummaries).toEqual(uninterrupted.demuxSummaries);
    expect(resumed.inputSources).toEqual(uninterrupted.inputSources);
    expect(resumed.failedSamples).toEqual(uninterrupted.failedSamples);
    expect(resumed.failedSamples).toEqual([{ sample: "SRR3", error: expect.stringContaining("HTTP 404") }]);
    expect(resumed.timingsMs.demux).toBeGreaterThanOrEqual(5000);
    expect(resumed.timingsMs.demux).toBeLessThan(5000 + 1000);
  });

  it("keeps the checkpoint's createdAt on the record and counts earlier sessions in the total time", async () => {
    const cp = await crashAtCalibrate();
    // newRunCheckpoint above was created at t=1; an earlier session spent 5 s demuxing.
    const record = await resumeFrom({ ...cp, demuxElapsedMs: 5000 }, { resume: resumeOf({ ...cp, demuxElapsedMs: 5000 }) });
    expect(record.createdAt).toBe(1);
    expect(record.timingsMs.total).toBeGreaterThanOrEqual(5000);
  });

  it("reports the resume on progress and records the summed demux time when entering Pass 2", async () => {
    const cp = await crashAtCalibrate();
    const store = createMemoryCheckpointStore();
    await store.put({ ...cp, demuxElapsedMs: 5000 });
    const seen: ActiveRunProgress[] = [];
    let atPass2: CheckpointEntry | undefined;
    const sink = checkpointSink(store, cp.runId);
    await resumeFrom({ ...cp, demuxElapsedMs: 5000 }, {
      onProgress: (p) => seen.push(p),
      checkpoint: { ...sink, setStage: async (stage, ms) => { await sink.setStage(stage, ms); atPass2 = await store.get(cp.runId); } },
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((p) => p.resumed?.completed === 3 && p.resumed.total === 4)).toBe(true);
    expect(seen.some((p) => p.phase === "demux")).toBe(false);
    expect(atPass2?.ok && atPass2.checkpoint.job === "new-run" && atPass2.checkpoint.demuxElapsedMs).toBeGreaterThanOrEqual(5000);
  });

  it("with keepEvidence off, saves the record, then removes the checkpoint, then deletes the evidence", async () => {
    const cp = await crashAtCalibrate(false);
    const store = createMemoryCheckpointStore();
    await store.put(cp);
    vi.mocked(db.saveRun).mockImplementationOnce(async () => void eventLog.push("saveRun"));
    vi.mocked(opfs.deleteRunEvidence).mockImplementationOnce(async () => void eventLog.push("deleteRunEvidence"));
    const sink = checkpointSink(store, cp.runId);
    eventLog = [];
    await resumeFrom(cp, { checkpoint: { ...sink, remove: async () => { eventLog.push("checkpoint:remove"); await sink.remove(); } } });
    expect(eventLog.filter((e) => !e.startsWith("worker:"))).toEqual(["saveRun", "checkpoint:remove", "deleteRunEvidence"]);
    expect(await store.get(cp.runId)).toBeUndefined();
  });

  it("finishes a Pass 2 checkpoint from any source without credentials, links or files", async () => {
    const local = (name: string) => ({ kind: "local" as const, name, size: 3, lastModified: 1 });
    const stored: CheckpointPair[] = [
      { sample: "L1", r1: local("L1_R1.fastq.gz"), r2: local("L1_R2.fastq.gz"), totalBytes: 6, detectedRole: "sample" },
      { sample: "B1", r1: bs("11", "B1_R1.fastq.gz"), r2: bs("12", "B1_R2.fastq.gz"), totalBytes: 1998, detectedRole: "sample" },
      ...(["1", "2"] as const).map((n) => ({ sample: `G${n}`, totalBytes: 2, detectedRole: "sample" as const,
        r1: { kind: "gdrive" as const, fileId: `g${n}a`, name: `G${n}_R1.fastq.gz`, size: 1 },
        r2: { kind: "gdrive" as const, fileId: `g${n}b`, name: `G${n}_R2.fastq.gz`, size: 1 } })),
      { sample: "S1", totalBytes: 2, detectedRole: "sample",
        r1: { kind: "s3", connectionId: "c1", endpointHost: "s3.example", bucket: "b", key: "k/S1_R1.fastq.gz", region: "us-east-1", addressing: "path", name: "S1_R1.fastq.gz", size: 1 },
        r2: { kind: "s3", connectionId: "c1", endpointHost: "s3.example", bucket: "b", key: "k/S1_R2.fastq.gz", region: "us-east-1", addressing: "path", name: "S1_R2.fastq.gz", size: 1 } },
      { sample: "P1", totalBytes: 2, detectedRole: "sample",
        r1: { kind: "presigned", linkId: "link_gone1", displayUrl: "https://x.example/P1_R1.fastq.gz", name: "P1_R1.fastq.gz", size: 1 },
        r2: { kind: "presigned", linkId: "link_gone2", displayUrl: "https://x.example/P1_R2.fastq.gz", name: "P1_R2.fastq.gz", size: 1 } },
    ];
    const completed = Object.fromEntries(
      stored.map((p) => [p.sample, { demux: { ...SUMMARY, sample: p.sample }, evidenceByteLength: 100 }])
    ) as NewRunCheckpoint["completed"];
    const record = await runToRecord({
      runId: "run_any", runName: "Any", pairs: stored, panel, prior: null, sampleMeta: {},
      options, onProgress: () => {},
      resume: { completed, failedSamples: [{ sample: "G2", error: "HTTP 403" }], demuxElapsedMs: 10 },
    });
    expect(workerMessages.filter((m) => m.type === "demux")).toEqual([]);
    expect(record.sampleNames).toEqual(["L1", "B1", "G1", "S1", "P1"]);
    expect(record.failedSamples).toEqual([{ sample: "G2", error: "HTTP 403" }]);
    expect(record.inputSources?.map((s) => [s.sample, s.provider, s.mates[0]!.uri ?? null])).toEqual([
      ["L1", "local", null],
      ["B1", "basespace", "basespace://files/11"],
      ["G1", "gdrive", "gdrive://files/g1a"],
      ["S1", "s3", "s3://b/k/S1_R1.fastq.gz"],
      ["P1", "presigned", "https://x.example/P1_R1.fastq.gz"],
    ]);
  });

  it("refuses a remaining sample it has no FASTQ for", async () => {
    const local = { kind: "local" as const, name: "x", size: 1, lastModified: 1 };
    await expect(
      executeNewRun({
        runId: "run_x", runName: "X", panel, prior: null, sampleMeta: {}, options, onProgress: () => {},
        pairs: [{ sample: "L1", r1: local, r2: local, totalBytes: 2, detectedRole: "sample" }],
        resume: { completed: {}, failedSamples: [], demuxElapsedMs: 0 },
      })
    ).rejects.toThrow(/No FASTQ inputs for remaining sample L1/);
  });
});

describe("resuming a checkpoint in Pass 1", () => {
  const ENA = "https://ftp.sra.ebi.ac.uk";
  const MB = 1024 * 1024;
  const ena = (acc: string, mate: 1 | 2): EnaRemoteFastq => ({
    kind: "ena",
    name: `${acc}_${mate}.fastq.gz`,
    url: `${ENA}/vol1/fastq/${acc.slice(0, 6)}/${acc}/${acc}_${mate}.fastq.gz`,
    runAccession: acc,
    mate,
    size: 50 * MB,
  });
  const accs = ["SRR1", "SRR2", "SRR3", "SRR4", "SRR5", "SRR6"];
  const pairs = accs.map((a) => pair(a, ena(a, 1), ena(a, 2)));
  const mates = [1, 2].map((mate) => ({ mate, remote: true, bytes: 500, bytesVerified: true, md5Verified: false }));
  const enaRegistry = buildResolverRegistry([createEnaResolver()]);
  const answer = async (msg: Msg) => {
    if (msg.sample === "SRR4") {
      const message = "SRR4_1.fastq.gz: HTTP 404";
      return { ok: false, error: message, errorInfo: { message, errorName: "RemoteFetchError" } };
    }
    return { ok: true, summaryJson: JSON.stringify({ ...SUMMARY, input_pairs: Number(String(msg.sample).slice(3)) }), evidenceByteLength: 100, mates };
  };

  function runWith(extra: Partial<Parameters<typeof executeNewRun>[0]> = {}) {
    return runToRecord({
      runId: "run_p1", runName: "R", pairs, panel, prior: null, sampleMeta: {},
      options: { ...options, workers: 2 }, onProgress: () => {}, resolvers: enaRegistry,
      ...extra,
    });
  }

  /** The checkpoint a crash would leave after SRR1–SRR3 finished and SRR4 failed (2 samples remaining). */
  async function interruptedCheckpoint(): Promise<NewRunCheckpoint> {
    const store = createMemoryCheckpointStore();
    await store.put(
      newRunCheckpoint({
        runId: "run_p1", runName: "R", status: "active", queueOrder: 1, now: 1, pairs,
        panel: panel.selection, prior: null, options, sampleMeta: {},
      })
    );
    const sink = checkpointSink(store, "run_p1");
    demuxOverride = async (msg) => {
      const r = await answer(msg);
      // SRR5 and SRR6 were in flight when the tab died: nothing recorded for them.
      if (msg.sample === "SRR5" || msg.sample === "SRR6") return new Promise(() => {});
      return r;
    };
    void runWith({ checkpoint: sink }).catch(() => {});
    return until(async () => {
      const e = await store.get("run_p1");
      if (!e?.ok || e.checkpoint.job !== "new-run") throw new Error("no checkpoint");
      expect(Object.keys(e.checkpoint.completed)).toHaveLength(3);
      expect(e.checkpoint.failedSamples).toHaveLength(1);
      return e.checkpoint;
    });
  }

  it("dispatches only the remaining samples and saves a record shaped like an uninterrupted run", async () => {
    demuxOverride = answer;
    const uninterrupted = await runWith();

    const cp = await interruptedCheckpoint();
    expect(cp.stage).toBe("demux");
    expect(Object.keys(cp.completed).sort()).toEqual(["SRR1", "SRR2", "SRR3"]);
    expect(cp.failedSamples.map((f) => f.sample)).toEqual(["SRR4"]);

    workerMessages = [];
    demuxOverride = answer;
    const resumed = await runWith({ resume: { completed: cp.completed, failedSamples: cp.failedSamples, demuxElapsedMs: 0 } });

    expect(workerMessages.filter((m) => m.type === "demux").map((m) => m.sample).sort()).toEqual(["SRR5", "SRR6"]);
    expect(resumed.sampleNames).toEqual(["SRR1", "SRR2", "SRR3", "SRR5", "SRR6"]);
    expect(resumed.demuxSummaries).toEqual(uninterrupted.demuxSummaries);
    expect(resumed.inputSources).toEqual(uninterrupted.inputSources);
    expect(resumed.inputSources?.map((s) => s.sample)).toEqual(["SRR1", "SRR2", "SRR3", "SRR5", "SRR6"]);
    expect(resumed.failedSamples).toEqual([{ sample: "SRR4", error: expect.stringContaining("HTTP 404") }]);
  });

  it("seeds live telemetry and the progress bar with the samples already done", async () => {
    const cp = await interruptedCheckpoint();
    demuxOverride = answer;
    const seen: ActiveRunProgress[] = [];
    await runWith({
      resume: { completed: cp.completed, failedSamples: cp.failedSamples, demuxElapsedMs: 0 },
      onProgress: (p) => seen.push(p),
    });
    const first = seen.find((p) => p.phase === "demux")!;
    expect(first.resumed).toEqual({ completed: 3, total: 6 });
    expect(first.completed).toBe(3);
    // 3 of the 5 samples still in the run (300 of 500 MB) were done before the interruption.
    expect(first.percent).toBeGreaterThanOrEqual(50);
    expect(first.telemetry!.demuxDone).toBe(3);
  });
  it("completed-only calls the 4 finished samples with no demux and lists the other 2 as not processed", async () => {
    const store = createMemoryCheckpointStore();
    await store.put(
      newRunCheckpoint({
        runId: "run_p1", runName: "R", status: "active", queueOrder: 1, now: 1, pairs,
        panel: panel.selection, prior: null, options, sampleMeta: {},
      })
    );
    // SRR1–SRR4 finish; SRR5 and SRR6 are in flight when the run is cancelled.
    demuxOverride = async (msg) => {
      if (msg.sample === "SRR5" || msg.sample === "SRR6") return new Promise(() => {});
      const r = await answer({ ...msg, sample: msg.sample === "SRR4" ? "SRR7" : msg.sample });
      return r;
    };
    void runWith({ checkpoint: checkpointSink(store, "run_p1") }).catch(() => {});
    const cp = await until(async () => {
      const e = await store.get("run_p1");
      if (!e?.ok || e.checkpoint.job !== "new-run") throw new Error("no checkpoint");
      expect(Object.keys(e.checkpoint.completed).sort()).toEqual(["SRR1", "SRR2", "SRR3", "SRR4"]);
      return e.checkpoint;
    });

    workerMessages = [];
    demuxOverride = null;
    const record = await runWith({
      pairs: cp.pairs,
      checkpoint: checkpointSink(store, "run_p1"),
      resume: resumeOf(cp),
      subset: "completed-only",
    });

    expect(workerMessages.filter((m) => m.type === "demux")).toEqual([]);
    expect(workerMessages.filter((m) => m.type === "call_sample").map((m) => m.sample)).toEqual(["SRR1", "SRR2", "SRR3", "SRR4"]);
    expect(record.id).toBe("run_p1");
    expect(record.sampleNames).toEqual(["SRR1", "SRR2", "SRR3", "SRR4"]);
    expect(record.failedSamples).toEqual([
      { sample: "SRR5", error: "Not processed (run cancelled before this sample finished)" },
      { sample: "SRR6", error: "Not processed (run cancelled before this sample finished)" },
    ]);
    expect(await store.get("run_p1")).toBeUndefined();
  });
});

describe("resuming a local run from re-selected files", () => {
  const f = (name: string, n: number) => new File([new Uint8Array(n)], name);
  const staged = () => [
    pair("S1", f("S1_R1.fastq.gz", 3), f("S1_R2.fastq.gz", 4)),
    pair("S2", f("S2_R1.fastq.gz", 5), f("S2_R2.fastq.gz", 6)),
    pair("S3", f("S3_R1.fastq.gz", 7), f("S3_R2.fastq.gz", 8)),
  ];
  const runWith = (pairs: Parameters<typeof executeNewRun>[0]["pairs"], extra: Partial<Parameters<typeof executeNewRun>[0]> = {}) =>
    runToRecord({
      runId: "run_local", runName: "R", pairs, panel, prior: null, sampleMeta: {},
      options: { ...options, workers: 3 }, onProgress: () => {}, ...extra,
    });

  it("produces the same input sources as an uninterrupted run, with the finished sample's FASTQs gone", async () => {
    const uninterrupted = await runWith(staged());

    // The tab dies with S1 finished and S2, S3 in flight.
    const store = createMemoryCheckpointStore();
    await store.put(
      newRunCheckpoint({
        runId: "run_local", runName: "R", status: "active", queueOrder: 1, now: 1, pairs: staged(),
        panel: panel.selection, prior: null, options, sampleMeta: {},
      })
    );
    demuxOverride = async (msg) => (msg.sample === "S1" ? { ok: true, ...reply(msg) } : new Promise(() => {}));
    void runWith(staged(), { checkpoint: checkpointSink(store, "run_local") }).catch(() => {});
    const cp = await until(async () => {
      const e = await store.get("run_local");
      if (!e?.ok || e.checkpoint.job !== "new-run") throw new Error("no checkpoint");
      expect(Object.keys(e.checkpoint.completed)).toEqual(["S1"]);
      return e.checkpoint;
    });

    // The user re-selects the folder after deleting S1's FASTQs.
    const { bound, missing } = rebindLocal(cp, staged().slice(1).flatMap((p) => [p.r1 as File, p.r2 as File]));
    expect(missing).toEqual([]);
    workerMessages = [];
    demuxOverride = null;
    const resumed = await runWith(
      cp.pairs.map((p): ResumablePair => {
        const live = bound.get(p.sample);
        return live ? { ...p, r1: live.r1, r2: live.r2 } : p;
      }),
      { resume: { completed: cp.completed, failedSamples: cp.failedSamples, demuxElapsedMs: 0 } }
    );

    expect(workerMessages.filter((m) => m.type === "demux").map((m) => m.sample).sort()).toEqual(["S2", "S3"]);
    expect(resumed.inputSources).toEqual(uninterrupted.inputSources);
    expect(resumed.sampleNames).toEqual(["S1", "S2", "S3"]);
  });
});

describe("pausing a run (soft stop)", () => {
  const ENA = "https://ftp.sra.ebi.ac.uk";
  const ena = (acc: string, mate: 1 | 2): EnaRemoteFastq => ({
    kind: "ena",
    name: `${acc}_${mate}.fastq.gz`,
    url: `${ENA}/vol1/fastq/${acc.slice(0, 6)}/${acc}/${acc}_${mate}.fastq.gz`,
    runAccession: acc,
    mate,
    size: 500,
  });
  const accs = ["SRR1", "SRR2", "SRR3", "SRR4", "SRR5"];
  const pairs = accs.map((a) => pair(a, ena(a, 1), ena(a, 2)));
  const mates = [1, 2].map((mate) => ({ mate, remote: true, bytes: 500, bytesVerified: true, md5Verified: false }));
  const enaRegistry = buildResolverRegistry([createEnaResolver()]);
  const ok = (msg: Msg) => ({
    ok: true,
    summaryJson: JSON.stringify({ ...SUMMARY, input_pairs: Number(String(msg.sample).slice(3)) }),
    evidenceByteLength: 100,
    mates,
  });

  async function freshStore(runId: string) {
    const store = createMemoryCheckpointStore();
    await store.put(
      newRunCheckpoint({
        runId, runName: "R", status: "active", queueOrder: 1, now: 1, pairs,
        panel: panel.selection, prior: null, options, sampleMeta: {},
      })
    );
    return store;
  }
  async function checkpointOf(store: CheckpointStore, runId: string): Promise<NewRunCheckpoint> {
    const e = await store.get(runId);
    if (!e?.ok || e.checkpoint.job !== "new-run") throw new Error("no checkpoint");
    return e.checkpoint;
  }

  it("after 2 of 5 samples returns paused, saves no record, and the checkpoint lists exactly the finished samples", async () => {
    const store = await freshStore("run_pause");
    const stop = new AbortController();
    let replies = 0;
    demuxOverride = async (msg) => {
      replies += 1;
      // The second sample is in flight when Pause is pressed; it still finishes.
      if (replies === 2) stop.abort();
      return ok(msg);
    };
    const outcome = await executeNewRun({
      runId: "run_pause", runName: "R", pairs, panel, prior: null, sampleMeta: {},
      options, onProgress: () => {}, resolvers: enaRegistry,
      checkpoint: checkpointSink(store, "run_pause"), stopSignal: stop.signal,
    });
    expect(outcome).toEqual({ status: "paused" });
    expect(workerMessages.filter((m) => m.type === "demux").map((m) => m.sample)).toEqual(["SRR1", "SRR2"]);
    expect(workerMessages.some((m) => m.type === "calibrate")).toBe(false);
    expect(vi.mocked(db.saveRun)).not.toHaveBeenCalled();
    const cp = await checkpointOf(store, "run_pause");
    expect(Object.keys(cp.completed).sort()).toEqual(["SRR1", "SRR2"]);
    expect(cp.failedSamples).toEqual([]);
    expect(cp.stage).toBe("demux");
    expect(vi.mocked(opfs.deleteRunEvidence)).not.toHaveBeenCalled();
  });

  it("waits for every in-flight sample before returning paused", async () => {
    const localPairs = ["S1", "S2", "S3"].map((s) =>
      pair(s, new File(["r1"], `${s}_R1.fastq.gz`), new File(["r2"], `${s}_R2.fastq.gz`))
    );
    const store = createMemoryCheckpointStore();
    await store.put(
      newRunCheckpoint({
        runId: "run_pause2", runName: "R", status: "active", queueOrder: 1, now: 1, pairs: localPairs,
        panel: panel.selection, prior: null, options, sampleMeta: {},
      })
    );
    const stop = new AbortController();
    const gates: Array<() => void> = [];
    demuxOverride = (msg) => new Promise((resolve) => gates.push(() => resolve(ok(msg))));
    let settled = false;
    const done = executeNewRun({
      runId: "run_pause2", runName: "R", pairs: localPairs, panel, prior: null, sampleMeta: {},
      options: { ...options, workers: 2 }, onProgress: () => {}, resolvers: enaRegistry,
      checkpoint: checkpointSink(store, "run_pause2"), stopSignal: stop.signal,
    }).finally(() => (settled = true));
    await until(() => expect(gates).toHaveLength(2));
    stop.abort();
    // Give the runner a few macrotasks to (wrongly) settle before the in-flight samples finish.
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);
    gates.forEach((g) => g());
    expect(await done).toEqual({ status: "paused" });
    expect(workerMessages.filter((m) => m.type === "demux")).toHaveLength(2);
    expect(Object.keys((await checkpointOf(store, "run_pause2")).completed)).toHaveLength(2);
  });

  it("pausing during Pass 2 stops before saving and resumes into Pass 2 with no demux", async () => {
    const store = await freshStore("run_p2pause");
    const stop = new AbortController();
    demuxOverride = async (msg) => ok(msg);
    const worker = FakeWorker.prototype.postMessage;
    // Pause arrives while calibrate is running; calibrate never answers (the pool is torn down).
    vi.spyOn(FakeWorker.prototype, "postMessage").mockImplementation(function (this: FakeWorker, msg: Msg) {
      if (msg.type === "calibrate") {
        workerMessages.push(msg);
        stop.abort();
        return;
      }
      worker.call(this, msg);
    });
    const outcome = await executeNewRun({
      runId: "run_p2pause", runName: "R", pairs, panel, prior: null, sampleMeta: {},
      options, onProgress: () => {}, resolvers: enaRegistry,
      checkpoint: checkpointSink(store, "run_p2pause"), stopSignal: stop.signal,
    });
    vi.mocked(FakeWorker.prototype.postMessage).mockRestore();
    expect(outcome).toEqual({ status: "paused" });
    expect(vi.mocked(db.saveRun)).not.toHaveBeenCalled();
    const cp = await checkpointOf(store, "run_p2pause");
    expect(cp.stage).toBe("pass2");
    expect(Object.keys(cp.completed)).toHaveLength(5);

    workerMessages = [];
    const resumed = await executeNewRun({
      runId: cp.runId, runName: cp.runName, pairs: cp.pairs, panel, prior: null, sampleMeta: cp.sampleMeta,
      options: cp.options, onProgress: () => {}, resolvers: enaRegistry,
      checkpoint: checkpointSink(store, cp.runId),
      resume: { completed: cp.completed, failedSamples: cp.failedSamples, demuxElapsedMs: cp.demuxElapsedMs },
    });
    expect(resumed.status).toBe("completed");
    expect(workerMessages.filter((m) => m.type === "demux")).toEqual([]);
    expect(workerMessages.some((m) => m.type === "calibrate")).toBe(true);
  });
});

describe("hard cancel while a worker request is in flight", () => {
  const ENA = "https://ftp.sra.ebi.ac.uk";
  const ena = (acc: string, mate: 1 | 2): EnaRemoteFastq => ({
    kind: "ena",
    name: `${acc}_${mate}.fastq.gz`,
    url: `${ENA}/vol1/fastq/${acc.slice(0, 6)}/${acc}/${acc}_${mate}.fastq.gz`,
    runAccession: acc,
    mate,
    size: 500,
  });
  const accs = ["SRR1", "SRR2", "SRR3"];
  const pairs = accs.map((a) => pair(a, ena(a, 1), ena(a, 2)));
  const mates = [1, 2].map((mate) => ({ mate, remote: true, bytes: 500, bytesVerified: true, md5Verified: false }));
  const enaRegistry = buildResolverRegistry([createEnaResolver()]);
  const ok = () => ({ ok: true, summaryJson: JSON.stringify(SUMMARY), evidenceByteLength: 100, mates });

  /** A controller over the real runner, in-memory locks, and files that verify every sample's evidence. */
  async function controllerTab() {
    const store = createMemoryCheckpointStore();
    const registry = memoryLockRegistry();
    const files = {
      deleteRunFiles: vi.fn(async () => {}),
      deleteRunEvidence: vi.fn(async () => {}),
      deleteRunTempDownloads: vi.fn(async () => {}),
      listRunDirIds: async () => [],
      verifyRunEvidence: async () => [],
    };
    const controller = createRunController({
      store,
      leases: createRunLeases({ locks: registry.tab(), heartbeat: (id) => store.touch(id) }),
      runNewRun: executeNewRun,
      files,
      savedRunIds: async () => new Set(),
      resolveRun: async () => ({ panel, prior: null }),
      online: () => true,
      capabilities: () => ({ directoryHandles: true, reconnectable: new Set(["basespace", "gdrive", "s3"]) }),
    });
    const job = {
      runId: "run_cancel", runName: "R", pairs, panel, prior: null, sampleMeta: {},
      options: { ...options, workers: 2 },
    };
    return { controller, store, registry, files, job };
  }

  it("cancelling during Pass 1 settles with an AbortError and stops every worker", async () => {
    const localPairs = ["S1", "S2", "S3"].map((s) =>
      pair(s, new File(["r1"], `${s}_R1.fastq.gz`), new File(["r2"], `${s}_R2.fastq.gz`))
    );
    const cancel = new AbortController();
    demuxOverride = () => new Promise(() => {}); // the worker is busy and never answers on its own
    const done = executeNewRun({
      runId: "run_c1", runName: "R", pairs: localPairs, panel, prior: null, sampleMeta: {},
      options: { ...options, workers: 2 }, onProgress: () => {}, resolvers: enaRegistry, signal: cancel.signal,
    });
    await until(() => expect(workerMessages.filter((m) => m.type === "demux")).toHaveLength(2));
    cancel.abort();
    await expect(done).rejects.toMatchObject({ name: "AbortError" });
    expect(fakeWorkers.length).toBeGreaterThan(0);
    expect(fakeWorkers.every((w) => w.terminated)).toBe(true);
    expect(vi.mocked(opfs.deleteRunTempDownloads)).toHaveBeenCalledWith("run_c1");
  });

  it("Cancel in Pass 1 releases the run's lease, and Discard then frees the run", async () => {
    const { controller, store, registry, files, job } = await controllerTab();
    const cancel = new AbortController();
    let n = 0;
    // The first sample finishes; the next ones are in flight when Cancel lands.
    demuxOverride = () => (++n === 1 ? Promise.resolve(ok()) : new Promise(() => {}));
    const done = controller.startNewRun(job, { onProgress: () => {}, signal: cancel.signal, resolvers: enaRegistry });
    await until(async () => {
      const e = await store.get("run_cancel");
      expect(e?.ok && e.checkpoint.job === "new-run" && Object.keys(e.checkpoint.completed)).toHaveLength(1);
      expect(registry.heldNames()).toContain("twain-run:run_cancel");
    });
    cancel.abort();
    await expect(done).rejects.toMatchObject({ name: "AbortError" });
    expect(registry.heldNames()).not.toContain("twain-run:run_cancel");
    const entry = await store.get("run_cancel");
    expect(entry?.ok && entry.checkpoint.status).toBe("paused");
    await controller.discard("run_cancel");
    expect(await store.get("run_cancel")).toBeUndefined();
    expect(files.deleteRunFiles).toHaveBeenCalledWith("run_cancel");
  });

  it("Cancel in Pass 2 releases the run's lease, and Call completed samples now saves the record", async () => {
    const { controller, store, registry, job } = await controllerTab();
    const cancel = new AbortController();
    demuxOverride = async () => ok();
    const worker = FakeWorker.prototype.postMessage;
    let blockCalibrate = true;
    vi.spyOn(FakeWorker.prototype, "postMessage").mockImplementation(function (this: FakeWorker, msg: Msg) {
      if (msg.type === "calibrate" && blockCalibrate) {
        workerMessages.push(msg);
        return;
      }
      worker.call(this, msg);
    });
    try {
      const done = controller.startNewRun(job, { onProgress: () => {}, signal: cancel.signal, resolvers: enaRegistry });
      await until(() => expect(workerMessages.some((m) => m.type === "calibrate")).toBe(true));
      cancel.abort();
      await expect(done).rejects.toMatchObject({ name: "AbortError" });
      expect(vi.mocked(db.saveRun)).not.toHaveBeenCalled();
      expect(registry.heldNames()).not.toContain("twain-run:run_cancel");
      const entry = await store.get("run_cancel");
      expect(entry?.ok && entry.checkpoint.status).toBe("paused");

      blockCalibrate = false;
      const outcome = await controller.callCompleted("run_cancel", { onProgress: () => {}, resolvers: enaRegistry });
      expect(outcome.status).toBe("completed");
      expect(vi.mocked(db.saveRun)).toHaveBeenCalledTimes(1);
      expect(await store.get("run_cancel")).toBeUndefined();
      expect(registry.heldNames()).not.toContain("twain-run:run_cancel");
    } finally {
      vi.mocked(FakeWorker.prototype.postMessage).mockRestore();
    }
  });
});

describe("credentials that expire mid-run", () => {
  const okDemux = () => ({
    ok: true,
    summaryJson: JSON.stringify(SUMMARY),
    evidenceByteLength: 100,
    mates: [1, 2].map((mate) => ({ mate, remote: true, bytes: 500, bytesVerified: true, md5Verified: false })),
  });
  async function checkpointOf(store: CheckpointStore, runId: string): Promise<NewRunCheckpoint> {
    const e = await store.get(runId);
    if (!e?.ok || e.checkpoint.job !== "new-run") throw new Error("no checkpoint");
    return e.checkpoint;
  }
  async function freshStore(runId: string, pairs: MatchedFastqPair[]) {
    const store = createMemoryCheckpointStore();
    await store.put(
      newRunCheckpoint({
        runId, runName: "R", status: "active", queueOrder: 1, now: 1, pairs,
        panel: panel.selection, prior: null, options, sampleMeta: {},
      })
    );
    return store;
  }

  async function s3Setup() {
    const T0 = Date.UTC(2026, 11, 3, 10, 0, 0);
    let now = T0;
    const fetch = (async (input: RequestInfo | URL) => {
      const key = new URL(String(input)).searchParams.get("prefix") ?? "";
      return new Response(
        `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${key}</Key><Size>500</Size></Contents></ListBucketResult>`,
        { status: 200 }
      );
    }) as typeof globalThis.fetch;
    const session = createS3CredentialSession({
      sessionStorage: () => memoryStorage(),
      fetch: () => fetch,
      now: () => now,
      isOriginAllowed: () => true,
    });
    const connection = { provider: "minio" as const, bucket: "seq-runs", endpoint: "https://minio.lab.example:9000" };
    const creds = { accessKeyId: "AKIDEXAMPLE0001", secretAccessKey: "s3cr3tSECRETvalue" };
    const { connectionId } = session.connect({ connection, credentials: creds, expiresAt: T0 + 60_000 });
    const desc = (key: string) =>
      s3Descriptor({ connectionId, connection, prefix: "plate/" }, { key: `plate/${key}`, size: 500 });
    const pairs = ["S1", "S2", "S3"].map((s) => pair(s, desc(`${s}_R1.fastq.gz`), desc(`${s}_R2.fastq.gz`)));
    const registry = buildResolverRegistry([createS3Resolver({ session })]);
    return {
      pairs,
      registry,
      session,
      expire: () => (now = T0 + 120_000),
      reconnect: () => session.connect({ connection, credentials: creds, expiresAt: now + 3_600_000 }),
    };
  }

  it("S3 keys expiring mid-run pause the run (no sample fails); reconnecting continues it to a full record", async () => {
    const s3 = await s3Setup();
    const store = await freshStore("run_s3", s3.pairs);
    let n = 0;
    demuxOverride = async () => {
      // The keys expire while the first sample is being demuxed.
      if (++n === 1) s3.expire();
      return okDemux();
    };
    const pauses: Array<string | null> = [];
    const record = await runToRecord({
      runId: "run_s3", runName: "R", pairs: s3.pairs, panel, prior: null, sampleMeta: {}, options,
      onProgress: () => {}, resolvers: s3.registry, checkpoint: checkpointSink(store, "run_s3"),
      onPause: (state) => {
        pauses.push(state ? state.providerKind : null);
        if (!state) return;
        // While paused nothing failed: the remaining samples wait.
        void checkpointOf(store, "run_s3").then((cp) => {
          expect(cp.failedSamples).toEqual([]);
          // The pause banner's Reconnect S3: fresh keys for the same bucket, then resume.
          s3.reconnect();
          state.resume();
        });
      },
    });
    expect(pauses).toEqual(["s3", null]);
    expect(record.sampleNames).toEqual(["S1", "S2", "S3"]);
    expect(record.failedSamples).toBeUndefined();
  });

  it("S3 keys expiring mid-run, then Pause: the checkpoint keeps the rest remaining, and a resume after reconnecting finishes them", async () => {
    const s3 = await s3Setup();
    const store = await freshStore("run_s3b", s3.pairs);
    const stop = new AbortController();
    let n = 0;
    demuxOverride = async () => {
      if (++n === 1) s3.expire();
      return okDemux();
    };
    const outcome = await executeNewRun({
      runId: "run_s3b", runName: "R", pairs: s3.pairs, panel, prior: null, sampleMeta: {}, options,
      onProgress: () => {}, resolvers: s3.registry, checkpoint: checkpointSink(store, "run_s3b"),
      stopSignal: stop.signal,
      onPause: (state) => {
        if (state) stop.abort(); // the user presses Pause instead of reconnecting
      },
    });
    expect(outcome).toEqual({ status: "paused" });
    const cp = await checkpointOf(store, "run_s3b");
    expect(Object.keys(cp.completed)).toEqual(["S1"]);
    expect(cp.failedSamples).toEqual([]);
    const plan = planResume(
      { runId: cp.runId, state: "paused", checkpoint: cp },
      { online: true, directoryHandles: false, reconnectable: new Set(["s3"]) }
    );
    expect(plan.remaining).toEqual(["S2", "S3"]);
    expect(plan.requirements).toEqual([{ kind: "reconnect", provider: "s3", samples: ["S2", "S3"] }]);

    s3.reconnect();
    workerMessages = [];
    const record = await runToRecord({
      runId: cp.runId, runName: cp.runName, pairs: cp.pairs, panel, prior: null, sampleMeta: {}, options,
      onProgress: () => {}, resolvers: s3.registry, checkpoint: checkpointSink(store, cp.runId), resume: resumeOf(cp),
    });
    expect(workerMessages.filter((m) => m.type === "demux").map((m) => m.sample)).toEqual(["S2", "S3"]);
    expect(record.sampleNames).toEqual(["S1", "S2", "S3"]);
    expect(record.failedSamples).toBeUndefined();
  });

  it("presigned links expiring mid-run pause it; after Pause, re-pasted links resume the remaining samples", async () => {
    const T0 = Date.UTC(2026, 11, 3, 10, 0, 0);
    let now = T0 + 60_000;
    const links = createPresignedLinkStore();
    const signed = (name: string, date: string) =>
      `https://b.s3.us-west-2.amazonaws.com/run/${name}?X-Amz-Date=${date}&X-Amz-Expires=3600&X-Amz-Signature=sekrit`;
    const desc = (name: string) => presignedDescriptor(links, { url: signed(name, "20261203T100000Z"), fileName: name, size: 500 });
    const pairs = ["S1", "S2", "S3"].map((s) => pair(s, desc(`${s}_R1.fastq.gz`), desc(`${s}_R2.fastq.gz`)));
    const registry = buildResolverRegistry([createPresignedResolver({ store: links, now: () => now })]);
    const store = await freshStore("run_ps", pairs);
    const stop = new AbortController();
    let n = 0;
    demuxOverride = async () => {
      if (++n === 1) now = T0 + 2 * 3_600_000; // the links run out while S1 downloads
      return okDemux();
    };
    let pausedMessage = "";
    const outcome = await executeNewRun({
      runId: "run_ps", runName: "R", pairs, panel, prior: null, sampleMeta: {}, options,
      onProgress: () => {}, resolvers: registry, checkpoint: checkpointSink(store, "run_ps"),
      stopSignal: stop.signal,
      onPause: (state) => {
        if (!state) return;
        pausedMessage = state.message;
        stop.abort();
      },
    });
    expect(outcome).toEqual({ status: "paused" });
    expect(pausedMessage).toMatch(/expired.*paste/i);
    expect(pausedMessage).not.toMatch(/sekrit|X-Amz/);
    const cp = await checkpointOf(store, "run_ps");
    expect(Object.keys(cp.completed)).toEqual(["S1"]);
    expect(cp.failedSamples).toEqual([]);
    const plan = planResume({ runId: cp.runId, state: "paused", checkpoint: cp }, { online: true, directoryHandles: false, reconnectable: new Set() });
    expect(plan.requirements).toEqual([{ kind: "presigned-repaste", samples: ["S2", "S3"] }]);

    // The card's re-paste: fresh links for the remaining files.
    const fresh = ["S2", "S3"].flatMap((s) => [`${s}_R1.fastq.gz`, `${s}_R2.fastq.gz`]).map((f) => signed(f, "20261203T120000Z"));
    const rebound = rebindPresigned(cp, fresh, links);
    expect([...rebound.bound.keys()]).toEqual(["S2", "S3"]);
    const resumedPairs: ResumablePair[] = cp.pairs.map((p) => {
      const live = rebound.bound.get(p.sample);
      return live ? { ...p, r1: live.r1, r2: live.r2 } : p;
    });
    workerMessages = [];
    const record = await runToRecord({
      runId: cp.runId, runName: cp.runName, pairs: resumedPairs, panel, prior: null, sampleMeta: {}, options,
      onProgress: () => {}, resolvers: registry, checkpoint: checkpointSink(store, cp.runId), resume: resumeOf(cp),
    });
    expect(workerMessages.filter((m) => m.type === "demux").map((m) => m.sample)).toEqual(["S2", "S3"]);
    expect(record.sampleNames).toEqual(["S1", "S2", "S3"]);
    expect(record.failedSamples).toBeUndefined();
  });

  it("a credential failure is recorded as retryable, so a resume treats the sample as remaining and retries it", async () => {
    // A 403 on a file read with the browse token (no project grant to re-request) fails only that
    // sample; token-level refusals pause the run instead (see the BaseSpace 401 test below).
    let revoked = new Set(["bs_S2_1"]);
    const registry = buildResolverRegistry([
      createBaseSpaceResolver({
        getSession: () => ({
          regionId: "us", webBase: "https://basespace.illumina.com", apiBase: "https://api.basespace.illumina.com",
          browseToken: "browse", user: { id: "u", name: "U", email: "", isWorkgroup: false },
          projectTokens: { P1: "secret-project-token" }, runTokens: {},
        }),
        fetch: (async (url: string) =>
          [...revoked].some((id) => String(url).includes(`/files/${id}/`))
            ? new Response("", { status: 403 })
            : new Response(JSON.stringify({ HrefContent: "https://s3.example/k?X-Amz-Signature=SIG" }))) as typeof fetch,
      }),
    ]);
    const browse = (fileId: string, name: string) => ({ ...bs(fileId, name), projectId: undefined });
    const pairs = ["S1", "S2", "S3"].map((s) => pair(s, browse(`bs_${s}_1`, `${s}_R1.fastq.gz`), browse(`bs_${s}_2`, `${s}_R2.fastq.gz`)));
    const store = await freshStore("run_bs", pairs);
    const stop = new AbortController();
    let n = 0;
    demuxOverride = async () => {
      // Pause once S3 is in: S2 already failed on its expired session.
      if (++n === 2) stop.abort();
      return okDemux();
    };
    const outcome = await executeNewRun({
      runId: "run_bs", runName: "R", pairs, panel, prior: null, sampleMeta: {}, options,
      onProgress: () => {}, resolvers: registry, checkpoint: checkpointSink(store, "run_bs"), stopSignal: stop.signal,
    });
    expect(outcome).toEqual({ status: "paused" });
    const cp = await checkpointOf(store, "run_bs");
    expect(cp.failedSamples).toEqual([{ sample: "S2", error: expect.stringMatching(/denied/), retryable: true }]);
    expect(checkpointProgress(cp)).toMatchObject({ completed: 2, failed: 0 });
    const plan = planResume({ runId: cp.runId, state: "paused", checkpoint: cp }, { online: true, directoryHandles: false, reconnectable: new Set(["basespace"]) });
    expect(plan.remaining).toEqual(["S2"]);
    expect(plan.requirements).toEqual([{ kind: "reconnect", provider: "basespace", samples: ["S2"] }]);

    // Reconnected: the resume retries S2 and the record has no failures.
    revoked = new Set();
    workerMessages = [];
    const record = await runToRecord({
      runId: cp.runId, runName: cp.runName, pairs: cp.pairs, panel, prior: null, sampleMeta: {}, options,
      onProgress: () => {}, resolvers: registry, checkpoint: checkpointSink(store, cp.runId), resume: resumeOf(cp),
    });
    expect(workerMessages.filter((m) => m.type === "demux").map((m) => m.sample)).toEqual(["S2"]);
    expect(record.sampleNames).toEqual(["S1", "S2", "S3"]);
    expect(record.failedSamples).toBeUndefined();
  });

  it("a BaseSpace 401 mid-run pauses instead of failing the rest; Reconnect replaces the refused token and the run completes", async () => {
    type Session = NonNullable<Parameters<typeof withoutRejectedBaseSpaceToken>[0]>;
    let session: Session | null = {
      regionId: "us", webBase: "https://basespace.illumina.com", apiBase: "https://api.basespace.illumina.com",
      browseToken: "browse", user: { id: "u", name: "U", email: "", isWorkgroup: false },
      projectTokens: { P1: "old-project-token" }, runTokens: {},
    };
    const refused = new Set<string>();
    const sent: string[] = [];
    const registry = buildResolverRegistry([
      createBaseSpaceResolver({
        getSession: () => session,
        forgetToken: (token, rejection) => {
          session = session && withoutRejectedBaseSpaceToken(session, token, rejection);
        },
        fetch: (async (_url: string, init: RequestInit) => {
          const token = (init.headers as Record<string, string>)["x-access-token"]!;
          sent.push(token);
          return refused.has(token)
            ? new Response("", { status: 401 })
            : new Response(JSON.stringify({ HrefContent: "https://s3.example/k?X-Amz-Signature=SIG" }));
        }) as typeof fetch,
      }),
    ]);
    const authorized: string[] = [];
    const reconnect = createBaseSpaceReconnect({
      loadSession: () => session,
      saveSession: (next) => (session = next),
      authorize: async ({ scope }) => {
        authorized.push(scope);
        return { accessToken: "new-project-token", apiBase: "https://api.basespace.illumina.com" } as Awaited<
          ReturnType<Parameters<typeof createBaseSpaceReconnect>[0]["authorize"]>
        >;
      },
      fetchUser: async () => ({ id: "u", name: "U", email: "", isWorkgroup: false }),
    });
    const pairs = ["S1", "S2", "S3", "S4"].map((s) => pair(s, bs(`bs_${s}_1`, `${s}_R1.fastq.gz`), bs(`bs_${s}_2`, `${s}_R2.fastq.gz`)));
    const store = await freshStore("run_bs401", pairs);
    let n = 0;
    demuxOverride = async () => {
      // The project token is revoked while S1 is being demuxed.
      if (++n === 1) refused.add("old-project-token");
      return okDemux();
    };
    const pauses: Array<string | null> = [];
    const record = await runToRecord({
      runId: "run_bs401", runName: "R", pairs, panel, prior: null, sampleMeta: {}, options,
      onProgress: () => {}, resolvers: registry, checkpoint: checkpointSink(store, "run_bs401"),
      onPause: (state) => {
        pauses.push(state ? state.providerKind : null);
        if (!state) return;
        void checkpointOf(store, "run_bs401").then(async (cp) => {
          // Nothing failed while paused, and the refused token is gone from the session.
          expect(cp.failedSamples).toEqual([]);
          expect(session?.projectTokens.P1).toBeUndefined();
          await reconnectAndResume(state, () => reconnect);
        });
      },
    });
    expect(pauses).toEqual(["basespace", null]);
    // One consent popup re-granted the project; it wasn't skipped as "already connected".
    expect(authorized).toEqual(["read project P1"]);
    expect(session?.projectTokens.P1).toBe("new-project-token");
    expect(record.sampleNames).toEqual(["S1", "S2", "S3", "S4"]);
    expect(record.failedSamples).toBeUndefined();
    expect(sent.filter((t) => t === "old-project-token")).toHaveLength(3); // S1's two mates, then S2's refused R1
  });

  it("a Google Drive 401 mid-run pauses instead of failing the rest; Reconnect replaces the refused token and the run completes", async () => {
    const SCOPE = "openid email profile https://www.googleapis.com/auth/drive.file";
    const grants = ["tok-1", "tok-2"];
    const interactive: boolean[] = [];
    const session = createGoogleSession({
      gateway: {
        async prepare() {},
        async requestToken(req) {
          interactive.push(req.interactive);
          // A revoked grant can't be refreshed silently: only a click gets a new token.
          if (!req.interactive) throw new Error("interaction_required");
          return { access_token: grants.shift()!, expires_in: 3600, scope: SCOPE };
        },
        async revoke() {},
      },
      storage: () => memoryStorage(),
      fetch: (async () => new Response(JSON.stringify({ sub: "42", name: "Ada", email: "ada@example.org" }))) as typeof fetch,
      silentTimeoutMs: 50,
    });
    await session.connect();
    const refused = new Set<string>();
    const sent: string[] = [];
    const driveFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      sent.push(auth);
      return refused.has(auth)
        ? new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 })
        : new Response(JSON.stringify({ id: "x", name: "x", mimeType: "application/gzip", size: "500" }));
    }) as typeof fetch;
    const registry = buildResolverRegistry([createGDriveResolver({ session, fetch: driveFetch, retry: { sleep: async () => {} } })]);
    const gd = (name: string) => ({ kind: "gdrive" as const, fileId: name, name, size: 500 });
    const pairs = ["S1", "S2", "S3", "S4"].map((s) => pair(s, gd(`${s}_R1.fastq.gz`), gd(`${s}_R2.fastq.gz`)));
    const store = await freshStore("run_gd401", pairs);
    let n = 0;
    demuxOverride = async () => {
      if (++n === 1) refused.add("Bearer tok-1"); // the grant is revoked while S1 is demuxed
      return okDemux();
    };
    const pauses: Array<string | null> = [];
    const record = await runToRecord({
      runId: "run_gd401", runName: "R", pairs, panel, prior: null, sampleMeta: {}, options,
      onProgress: () => {}, resolvers: registry, checkpoint: checkpointSink(store, "run_gd401"),
      onPause: (state) => {
        pauses.push(state ? state.providerKind : null);
        if (!state) return;
        void checkpointOf(store, "run_gd401").then(async (cp) => {
          expect(cp.failedSamples).toEqual([]);
          // The refused token is no longer handed out: asking for one now needs a click.
          await expect(session.getAccessToken({ minValiditySeconds: 600 })).rejects.toMatchObject({ reason: "needs-user-gesture" });
          await reconnectAndResume(state, () => createGDriveReconnect(session));
        });
      },
    });
    expect(pauses).toEqual(["gdrive", null]);
    expect(record.sampleNames).toEqual(["S1", "S2", "S3", "S4"]);
    expect(record.failedSamples).toBeUndefined();
    // After the reconnect every request carried the new token.
    expect(sent.slice(sent.lastIndexOf("Bearer tok-1") + 1).every((a) => a === "Bearer tok-2")).toBe(true);
    expect(sent.filter((a) => a === "Bearer tok-2").length).toBeGreaterThanOrEqual(6);
  });
});
