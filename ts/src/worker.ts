/**
 * Dedicated module Web Worker for `twain-ts`.
 *
 * Uses `FileReaderSync` for constant-memory chunked streaming of `.fastq.gz` files and
 * `OpfsEvidenceStore` (`createSyncAccessHandle`) for compact per-sample Pass-1 scratch storage.
 */
import init, {
  annotate_clusters,
  build_plate_provenance_json,
  calls_header,
  clusters_header,
  demux_and_merge_stream,
  samples_header,
  WasmCalibrationBuilder,
  WasmCaller,
  WasmContamBuilder,
} from "../wasm/twain_wasm.js";
import { OpfsEvidenceStore } from "./storage.js";

let ready: Promise<unknown> | null = null;
let cachedCaller: WasmCaller | null = null;
let cachedCallerKey: string | null = null;

async function ensureInit(): Promise<void> {
  if (!ready) {
    ready = init();
  }
  await ready;
}

function makeBlobChunkReader(blob: Blob | Uint8Array): (offset: number, len: number) => Uint8Array {
  if (blob instanceof Uint8Array) {
    return (offset: number, len: number) => {
      if (offset >= blob.byteLength) return new Uint8Array(0);
      return blob.subarray(offset, Math.min(offset + len, blob.byteLength));
    };
  }
  const reader = new FileReaderSync();
  return (offset: number, len: number) => {
    if (offset >= blob.size) return new Uint8Array(0);
    const slice = blob.slice(offset, Math.min(offset + len, blob.size));
    return new Uint8Array(reader.readAsArrayBuffer(slice));
  };
}

export type WorkerRequest =
  | {
      id: number;
      type: "demux";
      namespace: string;
      sample: string;
      r1: Blob | Uint8Array;
      r2: Blob | Uint8Array;
      ampliconInfo: string;
      referenceFasta: string;
      optionsJson?: string;
    }
  | {
      id: number;
      type: "calibrate";
      namespace: string;
      runName: string;
      samples: string[];
      minParent: number;
    }
  | {
      id: number;
      type: "call";
      namespace: string;
      sample: string;
      calibrationTsv: string;
      dbTsv?: string;
      density?: number;
      optionsJson?: string;
    }
  | {
      id: number;
      type: "contam";
      namespace: string;
      samples: string[];
      perSampleCallsRows: string[];
      optionsJson?: string;
    }
  | {
      id: number;
      type: "annotate";
      clustersTsv: string;
      referenceFasta: string;
      ampliconInfo: string;
      trfMaskFasta?: string;
      optionsJson?: string;
    }
  | {
      id: number;
      type: "provenance";
      runName: string;
      ampliconInfo: string;
      referenceFasta: string;
      trfMaskFasta?: string;
      densitiesCanonical?: string;
      calibrationTsv: string;
      calibrationPinned: boolean;
      dbTsv?: string;
      demuxOptionsJson?: string;
      callOptionsJson?: string;
      contamEnabled: boolean;
      contamOptionsJson?: string;
      annotateEnabled: boolean;
      annotateOptionsJson?: string;
    }
  | {
      id: number;
      type: "clear";
      namespace: string;
    };

self.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  const { id } = msg;
  try {
    await ensureInit();
    const t0 = performance.now();

    if (msg.type === "demux") {
      const store = new OpfsEvidenceStore(msg.namespace);
      const out = demux_and_merge_stream(
        makeBlobChunkReader(msg.r1),
        makeBlobChunkReader(msg.r2),
        msg.sample,
        msg.ampliconInfo,
        msg.referenceFasta,
        msg.optionsJson ?? null
      );
      try {
        const bytes = out.evidence_bytes;
        const summaryJson = out.summary_json;
        await store.write(msg.sample, bytes);
        self.postMessage({ id, ok: true, summaryJson, ms: performance.now() - t0 });
      } finally {
        out.free();
      }
      return;
    }

    if (msg.type === "calibrate") {
      const store = new OpfsEvidenceStore(msg.namespace);
      const builder = new WasmCalibrationBuilder(msg.runName, msg.minParent);
      try {
        for (const s of msg.samples) {
          builder.observe_majors(await store.read(s));
        }
        builder.begin_counts();
        for (const s of msg.samples) {
          builder.observe_counts(await store.read(s));
        }
        const calibrationTsv = builder.finish();
        self.postMessage({ id, ok: true, calibrationTsv, ms: performance.now() - t0 });
      } catch (err) {
        builder.free();
        throw err;
      }
      return;
    }

    if (msg.type === "call") {
      const store = new OpfsEvidenceStore(msg.namespace);
      const key = `${msg.calibrationTsv.length}:${msg.calibrationTsv.slice(0, 256)}:${msg.dbTsv?.length ?? 0}:${msg.optionsJson ?? ""}`;
      if (!cachedCaller || cachedCallerKey !== key) {
        cachedCaller?.free();
        cachedCaller = new WasmCaller(msg.calibrationTsv, msg.dbTsv ?? null, msg.optionsJson ?? null);
        cachedCallerKey = key;
      }
      const evBytes = await store.read(msg.sample);
      const out = cachedCaller.call_sample(msg.sample, evBytes, msg.density ?? null);
      try {
        self.postMessage({
          id,
          ok: true,
          clustersRows: out.clusters_rows,
          callsRows: out.calls_rows,
          sampleRow: out.sample_row,
          summaryJson: out.summary_json,
          headers: {
            clusters: clusters_header(),
            calls: calls_header(),
            samples: samples_header(),
          },
          ms: performance.now() - t0,
        });
      } finally {
        out.free();
      }
      return;
    }

    if (msg.type === "contam") {
      const store = new OpfsEvidenceStore(msg.namespace);
      const builder = new WasmContamBuilder(msg.optionsJson ?? null);
      try {
        for (let i = 0; i < msg.samples.length; i++) {
          const s = msg.samples[i]!;
          builder.observe_sample(s, await store.read(s), msg.perSampleCallsRows[i] ?? "");
        }
        for (const s of msg.samples) {
          builder.observe_totals(await store.read(s));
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
        msg.trfMaskFasta ?? null,
        msg.optionsJson ?? null
      );
      try {
        self.postMessage({
          id,
          ok: true,
          alleleDataTsv: out.allele_data,
          alleleDataCollapsedTsv: out.allele_data_collapsed,
          alignmentsFilename: out.alignments_filename,
          alignmentsTsv: out.alignments,
          ms: performance.now() - t0,
        });
      } finally {
        out.free();
      }
      return;
    }

    if (msg.type === "provenance") {
      const provenanceJson = build_plate_provenance_json(
        msg.runName,
        msg.ampliconInfo,
        msg.referenceFasta,
        msg.trfMaskFasta ?? null,
        msg.densitiesCanonical ?? null,
        msg.calibrationTsv,
        msg.calibrationPinned,
        msg.dbTsv ?? null,
        msg.demuxOptionsJson ?? null,
        msg.callOptionsJson ?? null,
        msg.contamEnabled,
        msg.contamOptionsJson ?? null,
        msg.annotateEnabled,
        msg.annotateOptionsJson ?? null
      );
      self.postMessage({ id, ok: true, provenanceJson, ms: performance.now() - t0 });
      return;
    }

    if (msg.type === "clear") {
      const store = new OpfsEvidenceStore(msg.namespace);
      await store.clear();
      self.postMessage({ id, ok: true, ms: performance.now() - t0 });
      return;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    self.postMessage({ id, ok: false, error: message });
  }
};
