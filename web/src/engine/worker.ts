/// <reference lib="webworker" />
/**
 * Dedicated Web Worker for the run pipeline.
 *
 * Memory and scaling:
 * 1. Streams `.fastq.gz` directly from `File` via `FileReaderSync` (never loads raw FASTQs into RAM).
 * 2. Writes Pass-1 evidence blobs straight to OPFS (`createSyncAccessHandle`).
 * 3. `prepare_caller` loads `db.tsv` once directly from OPFS (`priors/<contentHash>.tsv.gz`) so a
 *    35 MB prior snapshot is NEVER structured-cloned across `postMessage` per sample.
 * 4. Reports live `WebAssembly.Memory` byte size on every reply so the pool can recycle any worker
 *    that grew past its high-water threshold after an unusually deep sample.
 */
import init, {
  annotate_rich_calls,
  build_plate_provenance_json,
  calls_header,
  clusters_header,
  compile_prior_from_bundles,
  demux_and_merge_stream,
  demux_sra_stream,
  probe_fastq_meta,
  project_alleles_tsv,
  project_resistance_bundle_wasm,
  project_resistance_export_wasm,
  project_resistance_tsv,
  samples_header,
  WasmBundleBuilder,
  WasmCalibrationBuilder,
  WasmCaller,
  WasmContamBuilder,
} from "@twain-wasm";
import { abortError, isAbortError } from "../lib/abort";
import { RunOutputCache } from "./queryCache";
import { handleQueryMessage, isQueryPayload, type QueryEngine, type QueryWorkerPayload } from "./queryHandlers";
import {
  readEvidenceBlob,
  readPriorSnapshotText,
  readRunOutputText,
  tempFastqWriter,
  tempSraWriter,
  writeEvidenceBlob,
  writeRunOutputText,
} from "../storage/opfs";
import {
  CredentialError,
  isCredentialError,
  scrubUrls,
  type ContainerVerification,
  type CredentialErrorReason,
  type FetchPlan,
  type MateVerification,
  type WorkerFastqInput,
} from "../lib/remote/fetchPlan";
import type { RemoteFastqKind } from "../types";
import { RemoteFetchError, probeRemoteFastq, withRemoteTempFastqs, type RemoteMate } from "../lib/remote/fetchPipeline";
import { demuxSraDownload, OdpTransportError, type OdpFailureReason } from "./sraDemux";
import type { SampleTransport } from "../lib/sraTransport";

let wasmReady: Promise<WebAssembly.Memory | null> | null = null;
let wasmMem: WebAssembly.Memory | null = null;
let cachedCaller: WasmCaller | null = null;
let cachedCallerKey: string | null = null;

/** Warm query worker state: decoded run outputs (one run, LRU-capped) and the projection engine. */
const queryCache = new RunOutputCache(readRunOutputText);
const queryEngine: QueryEngine = {
  project_resistance_bundle_wasm,
  project_resistance_export_wasm,
  project_alleles_tsv,
};

async function ensureInit(): Promise<void> {
  if (!wasmReady) {
    wasmReady = init().then((exports) => {
      wasmMem = exports?.memory ?? null;
      return wasmMem;
    });
  }
  await wasmReady;
}

function wasmBytes(): number {
  return wasmMem ? wasmMem.buffer.byteLength : 0;
}

function makeBlobChunkReader(
  blob: Blob,
  onChunk?: (bytesRead: number) => void
): (offset: number, len: number) => Uint8Array {
  const reader = new FileReaderSync();
  return (offset: number, len: number) => {
    if (offset >= blob.size) return new Uint8Array(0);
    const end = Math.min(offset + len, blob.size);
    const slice = blob.slice(offset, end);
    onChunk?.(end - offset);
    return new Uint8Array(reader.readAsArrayBuffer(slice));
  };
}

function isFetchPlan(input: WorkerFastqInput): input is FetchPlan {
  return !(input instanceof Blob) && typeof (input as FetchPlan).url === "string";
}

/** Per-mate verification in the demux reply (local files report their size, unverified). */
export interface DemuxMateResult extends MateVerification {
  mate: 1 | 2;
  remote: boolean;
}

/** The demux worker's successful reply to the runner. */
export interface DemuxReply {
  id: number;
  ok: true;
  summaryJson: string;
  /** Bytes of `<sample>.tpe1` as written to OPFS; flushed (and renamed into place where `move()` exists) before this reply. */
  evidenceByteLength: number;
  mates: DemuxMateResult[];
  wasmMemoryBytes: number;
  ms: number;
}

/** The `demux-sra` worker's successful reply: a container file's verification instead of per-mate results. */
export interface DemuxSraReply {
  id: number;
  ok: true;
  summaryJson: string;
  evidenceByteLength: number;
  container: ContainerVerification;
  wasmMemoryBytes: number;
  ms: number;
}

/** Worker → runner request for a fresh plan before a retry (the only remote-specific message). */
export interface PlanRequestMessage {
  id: number;
  planRequest: true;
  progress?: undefined;
  requestId: number;
  /** 0 = R1, 1 = R2. */
  index: number;
}

/** Worker → runner byte progress for a running request. */
export interface WorkerProgressMessage {
  id: number;
  progress: true;
  /** Weighted progress: download and demux read count half each for remote inputs (ETA and the bar). */
  bytesRead: number;
  wasmMemoryBytes: number;
  /** Remote inputs: raw bytes the current download attempt has received (drops back after a failed one). */
  downloadBytes?: number;
  /** Remote inputs: still downloading (false once the demux reads the files back). */
  downloading?: boolean;
  /** How the sample's reads arrive, for ENA pairs. */
  transport?: SampleTransport;
  /**
   * `aws-odp-sra`: the `.sra`'s size from `Content-Length`, the unit its `bytesRead` counts in
   * (`null` until a response declares it).
   */
  containerBytes?: number | null;
  planRequest?: undefined;
}

type ProgressFields = Omit<WorkerProgressMessage, "id" | "progress" | "bytesRead" | "wasmMemoryBytes" | "planRequest">;

/** Throttled byte progress for one request: `read` adds weighted bytes, `set` updates the download fields. */
function progressReporter(id: number, fields: ProgressFields = {}) {
  let bytesRead = 0;
  let lastReport = performance.now();
  const post = (force = false) => {
    const now = performance.now();
    if (!force && now - lastReport < 250) return;
    lastReport = now;
    const progress: WorkerProgressMessage = {
      id,
      progress: true,
      bytesRead: Math.max(0, bytesRead),
      wasmMemoryBytes: wasmBytes(),
      ...fields,
    };
    self.postMessage(progress);
  };
  return {
    read(delta: number) {
      bytesRead += delta;
      post();
    },
    set(update: ProgressFields) {
      // The switch from download to demux is posted at once, so the rate stops promptly.
      const phaseChanged = update.downloading !== undefined && update.downloading !== fields.downloading;
      Object.assign(fields, update);
      post(phaseChanged);
    },
  };
}

/** Runner → worker control messages (no `id` reply expected). */
export type WorkerControlMessage =
  | { type: "plan_reply"; requestId: number; plan?: FetchPlan; error?: SerializedWorkerError }
  | { type: "cancel"; targetId: number };

export interface SerializedWorkerError {
  message: string;
  errorName?: string;
  credentialKind?: RemoteFastqKind;
  credentialReason?: CredentialErrorReason;
  /** Set for an `OdpTransportError`: why the fast path failed. */
  fallbackReason?: OdpFailureReason;
}

function serializeError(err: unknown): SerializedWorkerError {
  const message = scrubUrls(err instanceof Error ? err.message : String(err));
  if (isCredentialError(err)) {
    return { message, errorName: "CredentialError", credentialKind: err.kind, credentialReason: err.reason };
  }
  if (err instanceof RemoteFetchError) return { message, errorName: "RemoteFetchError" };
  if (err instanceof OdpTransportError) return { message, errorName: "OdpTransportError", fallbackReason: err.reason };
  if (isAbortError(err)) return { message, errorName: "AbortError" };
  return { message };
}

function deserializeError(e: SerializedWorkerError): Error {
  if (e.errorName === "CredentialError" && e.credentialKind && e.credentialReason) {
    return new CredentialError(e.credentialKind, e.credentialReason, e.message);
  }
  if (e.errorName === "AbortError") return abortError(e.message);
  return new Error(e.message);
}

let nextPlanRequestId = 1;
const pendingPlanRequests = new Map<number, { resolve: (p: FetchPlan) => void; reject: (e: Error) => void }>();
const requestControllers = new Map<number, AbortController>();

function requestFreshPlan(id: number, index: number): Promise<FetchPlan> {
  return new Promise((resolve, reject) => {
    const requestId = nextPlanRequestId++;
    pendingPlanRequests.set(requestId, { resolve, reject });
    const msg: PlanRequestMessage = { id, planRequest: true, requestId, index };
    self.postMessage(msg);
  });
}

function pipelineDeps(signal: AbortSignal, onBytes?: (delta: number) => void) {
  return { fetch: self.fetch.bind(self), signal, onBytes };
}

export type PwaWorkerPayload =
  | QueryWorkerPayload
  | {
      type: "probe_fastq";
      sample: string;
      r1: WorkerFastqInput;
    }
  | {
      type: "demux";
      runId: string;
      sample: string;
      r1: WorkerFastqInput;
      r2: WorkerFastqInput;
      ampliconInfo: string;
      referenceFasta: string;
      optionsJson: string;
      /** Set for an ENA pair (`ena-fastq`), echoed on progress messages. */
      transport?: SampleTransport;
    }
  | {
      /** One AWS ODP sample: download its `.sra` through the proxy plan and demux it. */
      type: "demux-sra";
      runId: string;
      sample: string;
      plan: FetchPlan;
      /** Run accession, used as the read-name prefix. */
      accession: string;
      /** ENA's `read_count`, when known. */
      expectedSpots?: number;
      ampliconInfo: string;
      referenceFasta: string;
      optionsJson: string;
    }
  | {
      type: "calibrate";
      runId: string;
      runName: string;
      samples: string[];
      minParent: number;
    }
  | {
      type: "prepare_caller";
      callerKey: string;
      calibrationTsv: string;
      priorContentHash: string | null;
      optionsJson: string;
    }
  | {
      type: "call_sample";
      runId: string;
      sample: string;
      density: number | null;
    }
  | {
      type: "contam";
      runId: string;
      samples: string[];
      perSampleCallsRows: string[];
      optionsJson: string;
    }
  | {
      type: "annotate_rich";
      callsTsv: string;
      referenceFasta: string;
      ampliconInfo: string;
      markersTsv?: string | null;
      cdsTsv?: string | null;
      optionsJson?: string | null;
    }
  | {
      type: "project_alleles";
      allelesTsv: string;
      haplotypesTsv: string;
      policyJson?: string | null;
      referenceFasta?: string | null;
      trfMaskFasta?: string | null;
    }
  | {
      type: "project_resistance";
      aaCallsTsv: string;
      policyJson?: string | null;
    }
  | {
      type: "save_output";
      runId: string;
      fileName: string;
      text: string;
    }
  | {
      type: "build_bundle";
      runId: string;
      runName: string;
      panelLabel: string;
      samples: string[];
    }
  | {
      type: "compile_prior";
      bundleTsvs: string[];
    }
  | {
      type: "provenance";
      runName: string;
      ampliconInfo: string;
      referenceFasta: string;
      trfMaskFasta?: string | null;
      densitiesCanonical: string | null;
      calibrationTsv: string;
      calibrationPinned: boolean;
      priorContentHash: string | null;
      demuxOptionsJson: string;
      callOptionsJson: string;
      contamEnabled: boolean;
      contamOptionsJson: string | null;
      annotateEnabled: boolean;
      annotateOptionsJson: string | null;
      /** Snake_case `input_sources` JSON array, or `null` to omit it. */
      inputSourcesJson?: string | null;
      /** Optional rich annotation metadata JSON (`RichProvArgs`), or `null` for v1 runs. */
      richAnnotateJson?: string | null;
    };

export type PwaWorkerRequest = PwaWorkerPayload & { id: number };

self.onmessage = async (ev: MessageEvent<PwaWorkerRequest | WorkerControlMessage>) => {
  const data = ev.data;
  if (!("id" in data)) {
    if (data.type === "plan_reply") {
      const pending = pendingPlanRequests.get(data.requestId);
      if (!pending) return;
      pendingPlanRequests.delete(data.requestId);
      if (data.plan) pending.resolve(data.plan);
      else pending.reject(deserializeError(data.error ?? { message: "No fresh fetch plan" }));
    } else if (data.type === "cancel") {
      requestControllers.get(data.targetId)?.abort();
    }
    return;
  }
  const msg = data;
  const { id } = msg;
  const controller = new AbortController();
  requestControllers.set(id, controller);
  try {
    await ensureInit();
    const t0 = performance.now();

    if (isQueryPayload(msg)) {
      const fields = await handleQueryMessage(msg, queryCache, queryEngine);
      self.postMessage({ id, ok: true, ...fields, wasmMemoryBytes: wasmBytes(), ms: performance.now() - t0 });
      return;
    }

    if (msg.type === "probe_fastq") {
      const probeBlob = isFetchPlan(msg.r1)
        ? new Blob([
            toArrayBuffer(
              await probeRemoteFastq(msg.r1, {
                ...pipelineDeps(controller.signal),
                requestFreshPlan: () => requestFreshPlan(id, 0),
              })
            ),
          ])
        : msg.r1;
      const metaJson = probe_fastq_meta(makeBlobChunkReader(probeBlob), msg.sample);
      self.postMessage({
        id,
        ok: true,
        metaJson,
        wasmMemoryBytes: wasmBytes(),
        ms: performance.now() - t0,
      });
      return;
    }

    if (msg.type === "demux") {
      const demux = msg;
      const inputs = [demux.r1, demux.r2] as const;
      const hasRemote = inputs.some(isFetchPlan);

      const progress = progressReporter(
        id,
        hasRemote ? { downloadBytes: 0, downloading: true, ...(demux.transport ? { transport: demux.transport } : {}) } : {}
      );
      const reportProgress = (delta: number) => progress.read(delta);
      let downloaded = 0;

      const runDemux = async (files: [Blob, Blob], verification: DemuxMateResult[]) => {
        if (hasRemote) progress.set({ downloading: false });
        const demuxWeight = hasRemote ? 0.5 : 1.0;
        const reportDemuxChunk = (delta: number) => reportProgress(delta * demuxWeight);
        const out = demux_and_merge_stream(
          makeBlobChunkReader(files[0], reportDemuxChunk),
          makeBlobChunkReader(files[1], reportDemuxChunk),
          demux.sample,
          demux.ampliconInfo,
          demux.referenceFasta,
          demux.optionsJson
        );
        try {
          const bytes = out.evidence_bytes;
          const summaryJson = out.summary_json;
          const evidenceByteLength = await writeEvidenceBlob(demux.runId, demux.sample, bytes);
          self.postMessage({
            id,
            ok: true,
            summaryJson,
            evidenceByteLength,
            mates: verification,
            wasmMemoryBytes: wasmBytes(),
            ms: performance.now() - t0,
          } satisfies DemuxReply);
        } finally {
          out.free();
        }
      };

      const localResult = (mate: 1 | 2, f: Blob): DemuxMateResult => ({
        mate,
        remote: false,
        bytes: f.size,
        bytesVerified: false,
        md5Verified: false,
      });

      if (!hasRemote) {
        const [f1, f2] = inputs as readonly [File, File];
        await runDemux([f1, f2], [localResult(1, f1), localResult(2, f2)]);
        return;
      }

      // Remote mates stream to temporary OPFS files (first 50% of byte progress), WASM demux reads
      // them back (second 50%), and every temp FASTQ is deleted in `finally` whatever the outcome.
      const remoteIdx = [0, 1].filter((i) => isFetchPlan(inputs[i]!));
      const mates: RemoteMate[] = remoteIdx.map((i) => ({
        plan: inputs[i] as FetchPlan,
        writer: tempFastqWriter(demux.runId, demux.sample, (i + 1) as 1 | 2),
        requestFreshPlan: () => requestFreshPlan(id, i),
      }));
      await withRemoteTempFastqs(
        mates,
        pipelineDeps(controller.signal, (d) => {
          downloaded = Math.max(0, downloaded + d);
          progress.set({ downloadBytes: downloaded });
          reportProgress(d * 0.5);
        }),
        async (downloaded, verifications) => {
          const files = inputs.map((input) => input) as [Blob | FetchPlan, Blob | FetchPlan];
          const results: DemuxMateResult[] = [];
          for (const i of [0, 1]) {
            const k = remoteIdx.indexOf(i);
            if (k >= 0) {
              files[i] = downloaded[k]!;
              results.push({ mate: (i + 1) as 1 | 2, remote: true, ...verifications[k]! });
            } else {
              results.push(localResult((i + 1) as 1 | 2, files[i] as Blob));
            }
          }
          await runDemux(files as [Blob, Blob], results);
        }
      );
      return;
    }

    if (msg.type === "demux-sra") {
      const req = msg;
      const progress = progressReporter(id, { transport: "aws-odp-sra", downloadBytes: 0, downloading: true, containerBytes: null });
      const result = await demuxSraDownload({
        plan: req.plan,
        sample: req.sample,
        accession: req.accession,
        ...(req.expectedSpots !== undefined ? { expectedSpots: req.expectedSpots } : {}),
        writer: tempSraWriter(req.runId, req.sample),
        pipeline: { ...pipelineDeps(controller.signal), requestFreshPlan: () => requestFreshPlan(id, 0) },
        onBytes: (d) => progress.read(d),
        onDownloadProgress: (p) => progress.set(p),
        demux: (file, totalBytes, onChunk) => {
          const out = demux_sra_stream(
            makeBlobChunkReader(file, onChunk),
            totalBytes,
            req.accession,
            req.sample,
            req.ampliconInfo,
            req.referenceFasta,
            req.optionsJson
          );
          return { summaryJson: out.summary_json, evidenceBytes: out.evidence_bytes, free: () => out.free() };
        },
        writeEvidence: (bytes) => writeEvidenceBlob(req.runId, req.sample, bytes),
      });
      self.postMessage({ id, ok: true, ...result, wasmMemoryBytes: wasmBytes(), ms: performance.now() - t0 } satisfies DemuxSraReply);
      return;
    }

    if (msg.type === "calibrate") {
      const builder = new WasmCalibrationBuilder(msg.runName, msg.minParent);
      try {
        for (const s of msg.samples) {
          builder.observe_majors(await readEvidenceBlob(msg.runId, s));
        }
        builder.begin_counts();
        for (const s of msg.samples) {
          builder.observe_counts(await readEvidenceBlob(msg.runId, s));
        }
        const calibrationTsv = builder.finish();
        self.postMessage({
          id,
          ok: true,
          calibrationTsv,
          wasmMemoryBytes: wasmBytes(),
          ms: performance.now() - t0,
        });
      } catch (err) {
        builder.free();
        throw err;
      }
      return;
    }

    if (msg.type === "prepare_caller") {
      if (!cachedCaller || cachedCallerKey !== msg.callerKey) {
        cachedCaller?.free();
        cachedCaller = null;
        cachedCallerKey = null;
        const dbText = msg.priorContentHash
          ? await readPriorSnapshotText(msg.priorContentHash)
          : null;
        cachedCaller = new WasmCaller(msg.calibrationTsv, dbText, msg.optionsJson);
        cachedCallerKey = msg.callerKey;
      }
      self.postMessage({
        id,
        ok: true,
        headers: {
          clusters: clusters_header(),
          calls: calls_header(),
          samples: samples_header(),
        },
        wasmMemoryBytes: wasmBytes(),
        ms: performance.now() - t0,
      });
      return;
    }

    if (msg.type === "call_sample") {
      if (!cachedCaller) {
        throw new Error("Worker caller not initialized — call prepare_caller first.");
      }
      const evBytes = await readEvidenceBlob(msg.runId, msg.sample);
      const out = cachedCaller.call_sample(msg.sample, evBytes, msg.density ?? undefined);
      try {
        self.postMessage({
          id,
          ok: true,
          clustersRows: out.clusters_rows,
          callsRows: out.calls_rows,
          sampleRow: out.sample_row,
          summaryJson: out.summary_json,
          wasmMemoryBytes: wasmBytes(),
          ms: performance.now() - t0,
        });
      } finally {
        out.free();
      }
      return;
    }

    if (msg.type === "contam") {
      const builder = new WasmContamBuilder(msg.optionsJson);
      try {
        for (let i = 0; i < msg.samples.length; i++) {
          const s = msg.samples[i]!;
          builder.observe_sample(s, await readEvidenceBlob(msg.runId, s), msg.perSampleCallsRows[i] ?? "");
        }
        for (const s of msg.samples) {
          builder.observe_totals(await readEvidenceBlob(msg.runId, s));
        }
        const out = builder.finish();
        try {
          self.postMessage({
            id,
            ok: true,
            callsTsv: out.calls_tsv,
            flagsTsv: out.flags_tsv,
            contaminationTsv: out.contamination_tsv,
            summaryJson: out.summary_json,
            wasmMemoryBytes: wasmBytes(),
            ms: performance.now() - t0,
          });
        } finally {
          out.free();
        }
      } catch (err) {
        builder.free();
        throw err;
      }
      return;
    }

    if (msg.type === "annotate_rich") {
      const out = annotate_rich_calls(
        msg.callsTsv,
        msg.referenceFasta,
        msg.ampliconInfo,
        msg.markersTsv ?? null,
        msg.cdsTsv ?? null,
        msg.optionsJson ?? null
      );
      try {
        self.postMessage({
          id,
          ok: true,
          haplotypesTsv: out.haplotypes_tsv,
          allelesTsv: out.alleles_tsv,
          tractsTsv: out.tracts_tsv,
          aaCallsTsv: out.aa_calls_tsv,
          aaHaplotypesTsv: out.aa_haplotypes_tsv,
          aaVariantsTsv: out.aa_variants_tsv,
          summaryJson: out.summary_json,
          wasmMemoryBytes: wasmBytes(),
          ms: performance.now() - t0,
        });
      } finally {
        out.free();
      }
      return;
    }

    if (msg.type === "project_alleles") {
      const out = project_alleles_tsv(
        msg.allelesTsv,
        msg.haplotypesTsv,
        msg.policyJson ?? null,
        msg.referenceFasta ?? null,
        msg.trfMaskFasta ?? null
      );
      try {
        self.postMessage({
          id,
          ok: true,
          primaryTsv: out.primary_tsv,
          uncollapsedTsv: out.uncollapsed_tsv,
          reportJson: out.report_json,
          wasmMemoryBytes: wasmBytes(),
          ms: performance.now() - t0,
        });
      } finally {
        out.free();
      }
      return;
    }

    if (msg.type === "project_resistance") {
      const out = project_resistance_tsv(msg.aaCallsTsv, msg.policyJson ?? null);
      try {
        self.postMessage({
          id,
          ok: true,
          primaryTsv: out.primary_tsv,
          uncollapsedTsv: out.uncollapsed_tsv,
          reportJson: out.report_json,
          wasmMemoryBytes: wasmBytes(),
          ms: performance.now() - t0,
        });
      } finally {
        out.free();
      }
      return;
    }

    if (msg.type === "save_output") {
      const saved = await writeRunOutputText(msg.runId, msg.fileName, msg.text);
      self.postMessage({
        id,
        ok: true,
        ...saved,
        wasmMemoryBytes: wasmBytes(),
        ms: performance.now() - t0,
      });
      return;
    }

    if (msg.type === "build_bundle") {
      const builder = new WasmBundleBuilder(msg.runName, msg.panelLabel || undefined);
      try {
        for (const s of msg.samples) {
          builder.observe_sample(await readEvidenceBlob(msg.runId, s));
        }
        const bundleTsv = builder.finish();
        self.postMessage({
          id,
          ok: true,
          bundleTsv,
          wasmMemoryBytes: wasmBytes(),
          ms: performance.now() - t0,
        });
      } catch (err) {
        builder.free();
        throw err;
      }
      return;
    }

    if (msg.type === "compile_prior") {
      const dbTsv = compile_prior_from_bundles(JSON.stringify(msg.bundleTsvs));
      self.postMessage({
        id,
        ok: true,
        dbTsv,
        wasmMemoryBytes: wasmBytes(),
        ms: performance.now() - t0,
      });
      return;
    }

    if (msg.type === "provenance") {
      const dbText = msg.priorContentHash
        ? await readPriorSnapshotText(msg.priorContentHash)
        : null;
      const json = build_plate_provenance_json(
        msg.runName,
        msg.ampliconInfo,
        msg.referenceFasta,
        msg.trfMaskFasta ?? null,
        msg.densitiesCanonical,
        msg.calibrationTsv,
        msg.calibrationPinned,
        dbText,
        msg.demuxOptionsJson,
        msg.callOptionsJson,
        msg.contamEnabled,
        msg.contamOptionsJson,
        msg.annotateEnabled,
        msg.annotateOptionsJson,
        msg.inputSourcesJson ?? null,
        msg.richAnnotateJson ?? null
      );
      self.postMessage({
        id,
        ok: true,
        provenanceJson: json,
        wasmMemoryBytes: wasmBytes(),
        ms: performance.now() - t0,
      });
      return;
    }
  } catch (err) {
    const e = serializeError(err);
    self.postMessage({ id, ok: false, error: e.message, errorInfo: e });
  } finally {
    requestControllers.delete(id);
  }
};

function toArrayBuffer(u: Uint8Array): ArrayBuffer {
  return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
}
