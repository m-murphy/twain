/**
 * The worker's `demux-sra` pipeline for one AWS ODP sample, kept free of WASM and `self` so it can
 * be tested: stream the `.sra` into its OPFS temp slot through the remote fetch pipeline (retries,
 * fresh plans, abort, streaming MD5, `Content-Length` check), demux it from OPFS, check the spot
 * count against ENA's `read_count`, write the `.tpe1`, and delete the temp file in `finally`.
 *
 * Every failure except an abort becomes an `OdpTransportError` carrying its fallback reason. Until
 * the ENA fallback lands, the runner fails the sample with it.
 */
import { abortError, isAbortError } from "../lib/abort";
import { parseDemuxSummary } from "../lib/demuxSummary";
import { downloadRemoteFastq, RemoteFetchError, type PipelineDeps, type TempFastqWriter } from "../lib/remote/fetchPipeline";
import type { ContainerVerification, FetchPlan } from "../lib/remote/fetchPlan";

/** Why an ODP attempt failed: a reader error code, or one of the transport reasons. */
export type OdpFailureReason =
  | "not-in-odp"
  | "proxy-unavailable"
  | "spot-count-mismatch"
  | "sra-error"
  | "not-sra"
  | "aligned"
  | "no-quality"
  | "single-end"
  | "unsupported-layout"
  | "unsupported-codec"
  | "corrupt"
  | "io";

const SRA_ERROR_CODES: ReadonlySet<string> = new Set([
  "not-sra",
  "aligned",
  "no-quality",
  "single-end",
  "unsupported-layout",
  "unsupported-codec",
  "corrupt",
  "io",
]);

const ODP_FAILURE_REASONS: ReadonlySet<string> = new Set([
  ...SRA_ERROR_CODES,
  "not-in-odp",
  "proxy-unavailable",
  "spot-count-mismatch",
  "sra-error",
]);

export function isOdpFailureReason(v: unknown): v is OdpFailureReason {
  return typeof v === "string" && ODP_FAILURE_REASONS.has(v);
}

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
    if (err.failure === "network" || err.failure === "size") return "proxy-unavailable";
    if (err.failure === "http" && err.status !== null && (err.status === 429 || err.status >= 500)) return "proxy-unavailable";
    return "sra-error";
  }
  if (err instanceof Error && err.name === "SraUnsupportedError") {
    const code = err.message.slice(0, Math.max(0, err.message.indexOf(":")));
    if (SRA_ERROR_CODES.has(code)) return code as OdpFailureReason;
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
  demux: SraDemuxFn;
  /** Writes the `.tpe1` and returns its byte length. */
  writeEvidence(bytes: Uint8Array): Promise<number>;
}

export interface SraDemuxResult {
  summaryJson: string;
  evidenceByteLength: number;
  container: ContainerVerification;
}

export async function demuxSraDownload(args: DemuxSraArgs): Promise<SraDemuxResult> {
  const { plan, writer, pipeline } = args;
  const half = (d: number) => args.onBytes?.(d * 0.5);
  try {
    const { file, verification } = await downloadRemoteFastq(
      plan,
      writer,
      { ...pipeline, onBytes: half },
      { alwaysMd5: true, verifyContentLength: true }
    );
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
  } catch (err) {
    if (pipeline.signal?.aborted || isAbortError(err)) throw abortError();
    if (err instanceof OdpTransportError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const reason = odpFailureReason(err);
    throw new OdpTransportError(reason, message.includes(plan.displayName) ? message : `${plan.displayName}: ${message}`);
  } finally {
    await writer.delete().catch(() => {});
  }
}
