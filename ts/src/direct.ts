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
  type InitInput,
} from "../wasm/twain_wasm.js";
import {
  canonicalizeDensities,
  normalizeDensities,
  serializeAnnotateOptions,
  serializeCallOptions,
  serializeContamOptions,
  serializeDemuxOptions,
  throwIfAborted,
} from "./options.js";
import { ensurePoolColumn } from "./parsers.js";
import { MemoryEvidenceStore } from "./storage.js";
import type {
  AnnotateOptions,
  AnnotateResult,
  CallOptions,
  CallSummary,
  ChunkReader,
  ContamOptions,
  ContamSummary,
  DemuxOptions,
  DemuxSummary,
  EvidenceStore,
  FastqSource,
  PlateProvenance,
  PlateResult,
  PlateRunOptions,
  PlateSession,
  RecallOptions,
  TwainRunner,
} from "./types.js";

let initPromise: Promise<unknown> | null = null;

/**
 * Initializes the `twain-wasm` module once.
 * - In browsers/Vite, call with no arguments (loads `twain_wasm_bg.wasm` via `import.meta.url`).
 * - In Node.js, pass the `.wasm` `Buffer`/`Uint8Array` (or use `initNodeWasm()` from `twain-ts/node`).
 */
export async function initWasm(source?: InitInput | Promise<InitInput>): Promise<void> {
  if (!initPromise) {
    initPromise = source !== undefined ? init({ module_or_path: source }) : init();
  }
  await initPromise;
}

function isChunkReader(src: FastqSource): src is ChunkReader {
  return typeof (src as ChunkReader).readChunk === "function";
}

function isBlob(src: FastqSource): src is Blob {
  return typeof Blob !== "undefined" && src instanceof Blob;
}

async function toChunkReader(src: FastqSource): Promise<ChunkReader> {
  if (isChunkReader(src)) return src;
  if (src instanceof Uint8Array) {
    return {
      readChunk(offset: number, length: number): Uint8Array {
        if (offset >= src.byteLength) return new Uint8Array(0);
        return src.subarray(offset, Math.min(offset + length, src.byteLength));
      },
    };
  }
  if (isBlob(src)) {
    if (typeof FileReaderSync !== "undefined") {
      const fr = new FileReaderSync();
      return {
        readChunk(offset: number, length: number): Uint8Array {
          if (offset >= src.size) return new Uint8Array(0);
          const slice = src.slice(offset, Math.min(offset + length, src.size));
          return new Uint8Array(fr.readAsArrayBuffer(slice));
        },
      };
    }
    // Main-thread fallback when FileReaderSync is unavailable: buffer the Blob.
    const buf = new Uint8Array(await src.arrayBuffer());
    return toChunkReader(buf);
  }
  throw new Error("Unsupported FastqSource");
}

interface RawDemuxSummary {
  input_pairs: number;
  no_dimers: number;
  amplicon_pairs: number;
  filtered_pairs: number;
  loci_with_reads: number;
  merged_pairs: number;
  dropped_pairs: number;
  evidence_bytes: number;
}

interface RawCallSummary {
  sample: string;
  pairs: number;
  loci_called: number;
  total_calls: number;
  minor_calls: number;
  prior_genomes: number | null;
  genomes: number;
  damage: number;
  detection_share: number;
}

interface RawContamSummary {
  rate: number;
  negatives: number;
  n_flags: number;
}

export interface DirectRunnerOptions {
  /** Scratch store for Pass-1 evidence blobs. Defaults to `MemoryEvidenceStore`. */
  store?: EvidenceStore;
  /** Optional WASM module source passed to `initWasm`. */
  wasmSource?: InitInput | Promise<InitInput>;
}

/**
 * Single-threaded direct runner (works in Node.js, Vitest, Deno, or inside a single Web Worker).
 * For multi-core browser apps (like `pmo-builder`), prefer `createBrowserRunner()`.
 */
export function createDirectRunner(config: DirectRunnerOptions = {}): TwainRunner {
  const store = config.store ?? new MemoryEvidenceStore();

  async function runPass2(
    runName: string,
    sampleNames: string[],
    calibrationTsv: string,
    calibrationPinned: boolean,
    ampliconInfoTsv: string,
    referenceFasta: string,
    trfMaskFasta: string | undefined,
    demuxOpts: DemuxOptions | undefined,
    demuxSummaries: DemuxSummary[],
    demuxMs: number,
    calMs: number,
    densities: ReadonlyMap<string, number>,
    dbTsv: string | undefined,
    callOpts: CallOptions | undefined,
    contamOpt: boolean | ContamOptions | undefined,
    annotateOpt: boolean | AnnotateOptions | undefined,
    onProgress: PlateRunOptions["onProgress"],
    signal: AbortSignal | undefined,
    tStart: number
  ): Promise<PlateResult> {
    // Stage 3: Independent R7 per-sample calling
    const tCall0 = performance.now();
    const caller = new WasmCaller(calibrationTsv, dbTsv ?? null, serializeCallOptions(callOpts) ?? null);
    let clustersTsv = clusters_header();
    let callsTsv = calls_header();
    let samplesTsv = samples_header();
    const perSampleCallsRows: string[] = [];
    const callSummaries: CallSummary[] = [];

    try {
      for (let i = 0; i < sampleNames.length; i++) {
        throwIfAborted(signal);
        const sample = sampleNames[i]!;
        const evBytes = await store.read(sample);
        const out = caller.call_sample(sample, evBytes, densities.get(sample) ?? null);
        try {
          clustersTsv += out.clusters_rows;
          const rows = out.calls_rows;
          perSampleCallsRows.push(rows);
          callsTsv += rows;
          samplesTsv += out.sample_row;
          const raw = JSON.parse(out.summary_json) as RawCallSummary;
          callSummaries.push({
            sample: raw.sample,
            pairs: raw.pairs,
            lociCalled: raw.loci_called,
            totalCalls: raw.total_calls,
            minorCalls: raw.minor_calls,
            priorGenomes: raw.prior_genomes,
            genomes: raw.genomes,
            damage: raw.damage,
            detectionShare: raw.detection_share,
          });
        } finally {
          out.free();
        }
        onProgress?.({
          stage: "call",
          completed: i + 1,
          total: sampleNames.length,
          sample,
          elapsedMs: performance.now() - tCall0,
        });
      }
    } finally {
      caller.free();
    }
    const callMs = performance.now() - tCall0;

    // Stage 4 (optional): Two-pass streaming plate-level contamination
    let flagsTsv: string | null = null;
    let contaminationTsv: string | null = null;
    let contamSummary: ContamSummary | null = null;
    let contamMs = 0;

    if (contamOpt) {
      throwIfAborted(signal);
      const tContam0 = performance.now();
      const opts = typeof contamOpt === "object" ? contamOpt : undefined;
      const builder = new WasmContamBuilder(serializeContamOptions(opts) ?? null);
      try {
        for (let i = 0; i < sampleNames.length; i++) {
          throwIfAborted(signal);
          const sample = sampleNames[i]!;
          builder.observe_sample(sample, await store.read(sample), perSampleCallsRows[i] ?? "");
        }
        for (let i = 0; i < sampleNames.length; i++) {
          throwIfAborted(signal);
          const sample = sampleNames[i]!;
          builder.observe_totals(await store.read(sample));
        }
        const out = builder.finish();
        try {
          callsTsv = out.calls_tsv;
          flagsTsv = out.flags_tsv;
          contaminationTsv = out.contamination_tsv;
          const raw = JSON.parse(out.summary_json) as RawContamSummary;
          contamSummary = { rate: raw.rate, negatives: raw.negatives, nFlags: raw.n_flags };
        } finally {
          out.free();
        }
      } catch (err) {
        builder.free();
        throw err;
      }
      contamMs = performance.now() - tContam0;
      onProgress?.({
        stage: "contamination",
        completed: 1,
        total: 1,
        elapsedMs: contamMs,
      });
    }

    // Stage 5 (optional, default true): Annotate
    let annotateResult: AnnotateResult | null = null;
    let annotateMs = 0;
    if (annotateOpt !== false) {
      throwIfAborted(signal);
      const tAnn0 = performance.now();
      const opts = typeof annotateOpt === "object" ? annotateOpt : undefined;
      const out = annotate_clusters(
        clustersTsv,
        referenceFasta,
        ampliconInfoTsv,
        trfMaskFasta ?? null,
        serializeAnnotateOptions(opts) ?? null
      );
      try {
        annotateResult = {
          alleleDataTsv: out.allele_data,
          alleleDataCollapsedTsv: out.allele_data_collapsed,
          alignmentsFilename: out.alignments_filename,
          alignmentsTsv: out.alignments,
        };
      } finally {
        out.free();
      }
      annotateMs = performance.now() - tAnn0;
      onProgress?.({
        stage: "annotate",
        completed: 1,
        total: 1,
        elapsedMs: annotateMs,
      });
    }

    const provenance = JSON.parse(
      build_plate_provenance_json(
        runName,
        ampliconInfoTsv,
        referenceFasta,
        trfMaskFasta ?? null,
        canonicalizeDensities(densities) ?? null,
        calibrationTsv,
        calibrationPinned,
        dbTsv ?? null,
        serializeDemuxOptions(demuxOpts) ?? null,
        serializeCallOptions(callOpts) ?? null,
        Boolean(contamOpt),
        typeof contamOpt === "object" ? (serializeContamOptions(contamOpt) ?? null) : null,
        annotateOpt !== false,
        typeof annotateOpt === "object" ? (serializeAnnotateOptions(annotateOpt) ?? null) : null
      )
    ) as PlateProvenance;

    return {
      runName,
      samples: sampleNames,
      calibrationTsv,
      clustersTsv,
      callsTsv,
      samplesTsv,
      flagsTsv,
      contaminationTsv,
      contamSummary,
      annotate: annotateResult,
      demuxSummaries,
      callSummaries,
      provenance,
      timingsMs: {
        demux: demuxMs,
        calibrate: calMs,
        call: callMs,
        contamination: contamMs,
        annotate: annotateMs,
        total: performance.now() - tStart,
      },
    };
  }

  return {
    async runPlate(options: PlateRunOptions): Promise<PlateSession> {
      await initWasm(config.wasmSource);
      const tStart = performance.now();
      const runName = options.runName ?? "WEB_RUN";
      const ampliconInfoTsv = ensurePoolColumn(options.panel.ampliconInfoTsv);
      const referenceFasta = options.panel.referenceFasta;
      const trfMaskFasta = options.panel.trfMaskFasta;

      const sorted = [...options.samples].sort((a, b) => a.sample.localeCompare(b.sample));
      const sampleNames = sorted.map((s) => s.sample);
      const baseDensities = new Map<string, number>();
      for (const s of sorted) {
        if (s.density !== undefined && Number.isFinite(s.density) && s.density > 0) {
          baseDensities.set(s.sample, s.density);
        }
      }

      // Stage 1: Streaming demux + Pass 1
      const tDemux0 = performance.now();
      const demuxSummaries: DemuxSummary[] = [];
      const demuxJson = serializeDemuxOptions(options.demux) ?? null;
      for (let i = 0; i < sorted.length; i++) {
        throwIfAborted(options.signal);
        const pair = sorted[i]!;
        const r1 = await toChunkReader(pair.r1);
        const r2 = await toChunkReader(pair.r2);
        try {
          const out = demux_and_merge_stream(
            (off: number, len: number) => r1.readChunk(off, len),
            (off: number, len: number) => r2.readChunk(off, len),
            pair.sample,
            ampliconInfoTsv,
            referenceFasta,
            demuxJson
          );
          try {
            const bytes = out.evidence_bytes;
            const raw = JSON.parse(out.summary_json) as RawDemuxSummary;
            await store.write(pair.sample, bytes);
            demuxSummaries.push({
              sample: pair.sample,
              inputPairs: raw.input_pairs,
              noDimers: raw.no_dimers,
              ampliconPairs: raw.amplicon_pairs,
              filteredPairs: raw.filtered_pairs,
              lociWithReads: raw.loci_with_reads,
              mergedPairs: raw.merged_pairs,
              droppedPairs: raw.dropped_pairs,
              evidenceBytes: raw.evidence_bytes,
            });
          } finally {
            out.free();
          }
        } finally {
          r1.close?.();
          r2.close?.();
        }
        options.onProgress?.({
          stage: "demux",
          completed: i + 1,
          total: sorted.length,
          sample: pair.sample,
          elapsedMs: performance.now() - tDemux0,
        });
      }
      const demuxMs = performance.now() - tDemux0;

      // Stage 2: Two-pass streaming calibration (unless pinned calibrationTsv provided)
      const calibrationPinned = Boolean(options.calibrationTsv);
      let calibrationTsv = options.calibrationTsv ?? "";
      let calMs = 0;
      if (!calibrationTsv) {
        throwIfAborted(options.signal);
        const tCal0 = performance.now();
        const builder = new WasmCalibrationBuilder(runName, options.call?.minParent ?? 50);
        try {
          for (const sample of sampleNames) {
            throwIfAborted(options.signal);
            builder.observe_majors(await store.read(sample));
          }
          builder.begin_counts();
          for (const sample of sampleNames) {
            throwIfAborted(options.signal);
            builder.observe_counts(await store.read(sample));
          }
          calibrationTsv = builder.finish();
        } catch (err) {
          builder.free();
          throw err;
        }
        calMs = performance.now() - tCal0;
        options.onProgress?.({
          stage: "calibrate",
          completed: 1,
          total: 1,
          elapsedMs: calMs,
        });
      }

      let currentResult = await runPass2(
        runName,
        sampleNames,
        calibrationTsv,
        calibrationPinned,
        ampliconInfoTsv,
        referenceFasta,
        trfMaskFasta,
        options.demux,
        demuxSummaries,
        demuxMs,
        calMs,
        baseDensities,
        options.dbTsv,
        options.call,
        options.contamination,
        options.annotate,
        options.onProgress,
        options.signal,
        tStart
      );

      return {
        get result(): PlateResult {
          return currentResult;
        },
        async recall(recallOpts: RecallOptions): Promise<PlateResult> {
          const t0 = performance.now();
          const dens = recallOpts.densities ? normalizeDensities(recallOpts.densities) : baseDensities;
          const db = recallOpts.dbTsv === undefined ? options.dbTsv : (recallOpts.dbTsv ?? undefined);
          currentResult = await runPass2(
            runName,
            sampleNames,
            calibrationTsv,
            calibrationPinned,
            ampliconInfoTsv,
            referenceFasta,
            trfMaskFasta,
            options.demux,
            demuxSummaries,
            0,
            0,
            dens,
            db,
            recallOpts.call ?? options.call,
            recallOpts.contamination ?? options.contamination,
            recallOpts.annotate ?? options.annotate,
            recallOpts.onProgress,
            recallOpts.signal,
            t0
          );
          return currentResult;
        },
        async dispose(): Promise<void> {
          await store.clear();
        },
      };
    },
    terminate(): void {
      // No background workers to terminate in direct mode.
    },
  };
}
