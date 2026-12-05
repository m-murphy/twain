/**
 * The worker's `demux-sra` pipeline for one AWS ODP sample, kept free of WASM and `self` so it can
 * be tested: stream the `.sra` into its OPFS temp slot through the remote fetch pipeline (retries,
 * fresh plans, abort, streaming MD5, `Content-Length` check), demux it from OPFS, check the spot
 * count against ENA's `read_count`, write the `.tpe1`, and delete the temp file in `finally`.
 *
 * A `corrupt` file (the reader's `corrupt` error, or fewer or more bytes than `Content-Length`) is
 * downloaded and read once more before giving up. Every failure except an abort becomes an
 * `OdpTransportError` carrying its fallback reason, on which the runner requeues the sample as ENA
 * FASTQ.
 */
import { abortError, isAbortError } from "../lib/abort";
import { parseDemuxSummary } from "../lib/demuxSummary";
import { downloadRemoteFastq, RemoteFetchError, type PipelineDeps, type TempFastqWriter } from "../lib/remote/fetchPipeline";
import type { ContainerVerification, FetchPlan } from "../lib/remote/fetchPlan";
import { isSraErrorCode, type OdpFailureReason } from "../lib/sraTransport";

export { isOdpFailureReason, type OdpFailureReason } from "../lib/sraTransport";

/** A fast-path (`aws-odp-sra`) failure with the reason a fallback records. */
export class OdpTransportError extends Error {
  readonly reason: OdpFailureReason;

  constructor(reason: OdpFailureReason, message: string) {
    super(message);
    this.name = "OdpTransportError";
    this.reason = reason;
  }
}

/** Maps a download or reader failure to its fallback reason (an abort is never one). */
export function odpFailureReason(err: unknown): OdpFailureReason {
  if (err instanceof OdpTransportError) return err.reason;
  if (err instanceof RemoteFetchError) {
    if (err.failure === "http" && err.status === 404) return "not-in-odp";
    // Truncated or overlong: the file's problem, so a per-run reason that never feeds the breaker.
    if (err.failure === "size") return "corrupt";
    // The proxy always forwards the bucket's `Content-Length`; a response without one is a broken proxy.
    if (err.failure === "network" || err.failure === "no-length") return "proxy-unavailable";
    if (err.failure === "http" && err.status !== null && err.status >= 500) return "proxy-unavailable";
    return "sra-error";
  }
  if (err instanceof Error && err.name === "SraUnsupportedError") {
    const code = err.message.slice(0, Math.max(0, err.message.indexOf(":")));
    if (isSraErrorCode(code)) return code;
  }
  return "sra-error";
}

/**
 * Runs `demux_sra_stream` over the downloaded file. `onChunk` takes the bytes the reader pulls back
 * from OPFS (demux progress). Returns the summary JSON and the evidence bytes; `free()` releases them.
 */
export type SraDemuxFn = (
  file: Blob,
  totalBytes: number,
  onChunk: (delta: number) => void
) => Promise<SraDemuxOutput> | SraDemuxOutput;

export interface SraDemuxOutput {
  summaryJson: string;
  evidenceBytes: Uint8Array;
  free(): void;
}

export interface DemuxSraArgs {
  plan: FetchPlan;
  sample: string;
  /** Run accession, also the read-name prefix. */
  accession: string;
  /** ENA's `read_count`, when known: the `.sra` must have exactly this many spots. */
  expectedSpots?: number;
  writer: TempFastqWriter;
  pipeline: Omit<PipelineDeps, "onBytes">;
  /** Byte progress: the download and the demux read each count half, like the FASTQ path. */
  onBytes?: (delta: number) => void;
  /** The current attempt's raw download progress, on every change (for live throughput). */
  onDownloadProgress?: (p: SraDownloadProgress) => void;
  demux: SraDemuxFn;
  /** Writes the `.tpe1` and returns its byte length. */
  writeEvidence(bytes: Uint8Array): Promise<number>;
}

export interface SraDownloadProgress {
  /** Bytes received so far by this attempt; drops back when an attempt's bytes are discarded. */
  downloadBytes: number;
  /** The `.sra`'s size from `Content-Length`, once a response declares it. */
  containerBytes: number | null;
  /** False once the file is downloaded and the reader is reading it back. */
  downloading: boolean;
}

export interface SraDemuxResult {
  summaryJson: string;
  evidenceByteLength: number;
  container: ContainerVerification;
}

/** Downloads of one `.sra` when the reader finds it corrupt: the second copy may be clean. */
const CORRUPT_ATTEMPTS = 2;


export async function demuxSraDownload(args: DemuxSraArgs): Promise<SraDemuxResult> {
  const { plan, writer } = args;
  try {
    for (let attempt = 1; ; attempt++) {
      // This attempt's progress, taken back if a corrupt read sends it round again.
      let reported = 0;
      const half = (d: number) => {
        reported += d * 0.5;
        args.onBytes?.(d * 0.5);
      };
      try {
        return await downloadAndDemux(args, half, downloadMeter(args.onDownloadProgress));
      } catch (err) {
        if (attempt >= CORRUPT_ATTEMPTS || odpFailureReason(err) !== "corrupt" || args.pipeline.signal?.aborted) throw err;
        args.onBytes?.(-reported);
        await writer.delete().catch(() => {});
      }
    }
  } catch (err) {
    if (args.pipeline.signal?.aborted || isAbortError(err)) throw abortError();
    if (err instanceof OdpTransportError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const reason = odpFailureReason(err);
    throw new OdpTransportError(reason, message.includes(plan.displayName) ? message : `${plan.displayName}: ${message}`);
  } finally {
    await writer.delete().catch(() => {});
  }
}

interface DownloadMeter {
  bytes(delta: number): void;
  contentLength(bytes: number | null): void;
  demuxing(): void;
}

/** Tracks one attempt's raw download progress and reports each change. */
function downloadMeter(report: ((p: SraDownloadProgress) => void) | undefined): DownloadMeter {
  const p: SraDownloadProgress = { downloadBytes: 0, containerBytes: null, downloading: true };
  const emit = () => report?.({ ...p });
  return {
    bytes(delta) {
      p.downloadBytes = Math.max(0, p.downloadBytes + delta);
      p.downloading = true;
      emit();
    },
    contentLength(bytes) {
      p.containerBytes = bytes;
      emit();
    },
    demuxing() {
      if (!p.downloading) return;
      p.downloading = false;
      emit();
    },
  };
}

/** One download of the `.sra` and one demux of it; any failure propagates as thrown. */
async function downloadAndDemux(args: DemuxSraArgs, half: (delta: number) => void, meter: DownloadMeter): Promise<SraDemuxResult> {
  const { plan, writer, pipeline } = args;
  const { file, verification } = await downloadRemoteFastq(
    plan,
    writer,
    {
      ...pipeline,
      onBytes: (d) => {
        meter.bytes(d);
        half(d);
      },
    },
    { alwaysMd5: true, verifyContentLength: true, onContentLength: (n) => meter.contentLength(n) }
  );
  meter.demuxing();
  const out = await args.demux(file, file.size, half);
  try {
    const summary = parseDemuxSummary(args.sample, out.summaryJson);
    const sra = summary.sra;
    if (!sra) throw new Error(`${plan.displayName}: the demux summary has no sra section`);
    if (args.expectedSpots !== undefined && sra.spots !== args.expectedSpots) {
      throw new OdpTransportError(
        "spot-count-mismatch",
        `${plan.displayName}: ${sra.spots} spots, but ENA reports ${args.expectedSpots} reads`
      );
    }
    const evidenceByteLength = await args.writeEvidence(out.evidenceBytes);
    return {
      summaryJson: out.summaryJson,
      evidenceByteLength,
      container: {
        ...verification,
        md5Verified: false,
        crcVerified: sra.blob_checksum === "crc32" || sra.blob_checksum === "md5",
        blobChecksum: sra.blob_checksum,
        spots: sra.spots,
        schema: sra.schema,
        qualityColumn: sra.quality_column,
      },
    };
  } finally {
    out.free();
  }
}
