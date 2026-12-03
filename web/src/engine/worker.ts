/// <reference lib="webworker" />
/**
 * Dedicated Web Worker for `twain.eppi.center`.
 *
 * Key memory & scaling optimizations:
 * 1. Streams `.fastq.gz` directly from `File` via `FileReaderSync` (never loads raw FASTQs into RAM).
 * 2. Writes Pass-1 evidence blobs straight to OPFS (`createSyncAccessHandle`).
 * 3. `prepare_caller` loads `db.tsv` once directly from OPFS (`priors/<contentHash>.tsv.gz`) so a
 *    35 MB prior snapshot is NEVER structured-cloned across `postMessage` per sample.
 * 4. Reports live `WebAssembly.Memory` byte size on every reply so the pool can recycle any worker
 *    that grew past its high-water threshold after an unusually deep sample.
 */
import init, {
  annotate_clusters,
  build_plate_provenance_json,
  calls_header,
  clusters_header,
  compile_prior_from_bundles,
  demux_and_merge_stream,
  probe_fastq_meta,
  samples_header,
  WasmBundleBuilder,
  WasmCalibrationBuilder,
  WasmCaller,
  WasmContamBuilder,
} from "@twain-wasm";
import {
  deleteTempFastq,
  readEvidenceBlob,
  readPriorSnapshotText,
  streamResponseToTempFastq,
  writeEvidenceBlob,
  writeRunOutputText,
} from "../storage/opfs";
import { resolvePresignedFileUrl } from "../lib/basespace";
import { isRemoteFastq, type FastqInput, type RemoteFastqFile } from "../types";

let wasmReady: Promise<WebAssembly.Memory | null> | null = null;
let wasmMem: WebAssembly.Memory | null = null;
let cachedCaller: WasmCaller | null = null;
let cachedCallerKey: string | null = null;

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

const PROBE_RANGE_BYTES = 256 * 1024;

async function fetchRemoteProbeBlob(remote: RemoteFastqFile): Promise<Blob> {
  const s3Url = await resolvePresignedFileUrl(remote.apiBase, remote.accessToken, remote.fileId);
  const headers: Record<string, string> = {};
  if (remote.size === 0 || remote.size > PROBE_RANGE_BYTES) {
    headers["Range"] = `bytes=0-${PROBE_RANGE_BYTES - 1}`;
  }
  const res = await fetch(s3Url, { method: "GET", headers });
  if (!res.ok && res.status !== 206) {
    throw new Error(`Failed to probe BaseSpace FASTQ (${remote.name}, HTTP ${res.status}).`);
  }
  const buf = await res.arrayBuffer();
  return new Blob([buf]);
}

async function downloadRemoteFastqToTemp(
  runId: string,
  sample: string,
  mate: 1 | 2,
  remote: RemoteFastqFile,
  onChunk?: (bytesWritten: number) => void
): Promise<File> {
  const s3Url = await resolvePresignedFileUrl(remote.apiBase, remote.accessToken, remote.fileId);
  const res = await fetch(s3Url, { method: "GET" });
  if (!res.ok) {
    throw new Error(`Failed to download ${remote.name} from BaseSpace S3 (HTTP ${res.status}).`);
  }
  return streamResponseToTempFastq(runId, sample, mate, res, onChunk);
}

export type PwaWorkerPayload =
  | {
      type: "probe_fastq";
      sample: string;
      r1: FastqInput;
    }
  | {
      type: "demux";
      runId: string;
      sample: string;
      r1: FastqInput;
      r2: FastqInput;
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
      type: "annotate";
      clustersTsv: string;
      referenceFasta: string;
      ampliconInfo: string;
      optionsJson: string;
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
    };

export type PwaWorkerRequest = PwaWorkerPayload & { id: number };

self.onmessage = async (ev: MessageEvent<PwaWorkerRequest>) => {
  const msg = ev.data;
  const { id } = msg;
  try {
    await ensureInit();
    const t0 = performance.now();

    if (msg.type === "probe_fastq") {
      const probeBlob = isRemoteFastq(msg.r1) ? await fetchRemoteProbeBlob(msg.r1) : msg.r1;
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
      const r1Remote = isRemoteFastq(msg.r1) ? msg.r1 : null;
      const r2Remote = isRemoteFastq(msg.r2) ? msg.r2 : null;
      const hasRemote = Boolean(r1Remote || r2Remote);

      let bytesRead = 0;
      let lastReport = performance.now();
      const reportProgress = (delta: number) => {
        bytesRead += delta;
        const now = performance.now();
        if (now - lastReport >= 250) {
          lastReport = now;
          self.postMessage({ id, progress: true, bytesRead, wasmMemoryBytes: wasmBytes() });
        }
      };

      // When streaming from BaseSpace S3, download both mates to temporary OPFS files
      // (first 50% of reported byte progress), run WASM demux from OPFS (second 50%),
      // and immediately delete the raw temp FASTQs in `finally`.
      let r1File: File | null = null;
      let r2File: File | null = null;
      try {
        if (r1Remote || r2Remote) {
          const [f1, f2] = await Promise.all([
            r1Remote
              ? downloadRemoteFastqToTemp(msg.runId, msg.sample, 1, r1Remote, (d) =>
                  reportProgress(d * 0.5)
                )
              : Promise.resolve(msg.r1 as File),
            r2Remote
              ? downloadRemoteFastqToTemp(msg.runId, msg.sample, 2, r2Remote, (d) =>
                  reportProgress(d * 0.5)
                )
              : Promise.resolve(msg.r2 as File),
          ]);
          r1File = f1;
          r2File = f2;
        } else {
          r1File = msg.r1 as File;
          r2File = msg.r2 as File;
        }

        const demuxWeight = hasRemote ? 0.5 : 1.0;
        const reportDemuxChunk = (delta: number) => reportProgress(delta * demuxWeight);

        const out = demux_and_merge_stream(
          makeBlobChunkReader(r1File, reportDemuxChunk),
          makeBlobChunkReader(r2File, reportDemuxChunk),
          msg.sample,
          msg.ampliconInfo,
          msg.referenceFasta,
          msg.optionsJson
        );
        try {
          const bytes = out.evidence_bytes;
          const summaryJson = out.summary_json;
          await writeEvidenceBlob(msg.runId, msg.sample, bytes);
          self.postMessage({
            id,
            ok: true,
            summaryJson,
            wasmMemoryBytes: wasmBytes(),
            ms: performance.now() - t0,
          });
        } finally {
          out.free();
        }
      } finally {
        if (r1Remote) await deleteTempFastq(msg.runId, msg.sample, 1);
        if (r2Remote) await deleteTempFastq(msg.runId, msg.sample, 2);
      }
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

    if (msg.type === "annotate") {
      const out = annotate_clusters(
        msg.clustersTsv,
        msg.referenceFasta,
        msg.ampliconInfo,
        null,
        msg.optionsJson
      );
      try {
        self.postMessage({
          id,
          ok: true,
          alleleDataTsv: out.allele_data,
          alleleDataCollapsedTsv: out.allele_data_collapsed,
          alignmentsFilename: out.alignments_filename,
          alignmentsTsv: out.alignments,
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
        null,
        msg.densitiesCanonical,
        msg.calibrationTsv,
        msg.calibrationPinned,
        dbText,
        msg.demuxOptionsJson,
        msg.callOptionsJson,
        msg.contamEnabled,
        msg.contamOptionsJson,
        msg.annotateEnabled,
        msg.annotateOptionsJson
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
    const message = err instanceof Error ? err.message : String(err);
    self.postMessage({ id, ok: false, error: message });
  }
};
