/**
 * Fetch plans and the errors shared by the main-thread resolvers and the worker pipeline.
 * This module must stay provider-free: the worker imports it.
 */
import type { RemoteFastqKind, SraBlobChecksum } from "../../types";

/**
 * A short-lived, in-memory instruction for fetching one remote FASTQ. Resolvers build it on the
 * main thread just before dispatch; workers only ever see plans, never provider credentials in a
 * descriptor. Plans are never persisted.
 */
export interface FetchPlan {
  url: string;
  headers?: Record<string, string>;
  expected?: { bytes?: number; md5?: string };
  /** Epoch ms after which `url` stops working, when known. */
  expiry?: number;
  /** File name shown in progress and errors. */
  displayName: string;
}

/** What a worker receives for one FASTQ input: a local `File` or a main-thread-resolved fetch plan. */
export type WorkerFastqInput = File | FetchPlan;

/** Per-mate verification reported by the worker after a remote download. */
export interface MateVerification {
  bytes: number;
  md5?: string;
  bytesVerified: boolean;
  md5Verified: boolean;
}

/**
 * The worker's verification of one downloaded container file (an ODP `.sra`): the download's
 * checks plus what the SRA reader reported while demuxing it.
 */
export interface ContainerVerification extends MateVerification {
  /**
   * Every blob carried a checksum (`blobChecksum` `crc32` or `md5`) and all matched. Named after
   * provenance's `crc_verified`, though MD5 blobs count too.
   */
  crcVerified: boolean;
  blobChecksum: SraBlobChecksum;
  spots: number;
  schema: string;
  qualityColumn: string;
}

export type CredentialErrorReason = "needs-user-gesture" | "expired" | "rejected";

/**
 * Thrown by a resolver (or its refresh hook) when credentials can't produce a plan.
 * `needs-user-gesture` pauses the run; `expired` and `rejected` fail only the affected sample.
 */
export class CredentialError extends Error {
  readonly kind: RemoteFastqKind;
  readonly reason: CredentialErrorReason;

  constructor(kind: RemoteFastqKind, reason: CredentialErrorReason, message: string) {
    super(message);
    this.name = "CredentialError";
    this.kind = kind;
    this.reason = reason;
  }
}

export function isCredentialError(err: unknown): err is CredentialError {
  return (
    err instanceof CredentialError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { name?: unknown }).name === "CredentialError" &&
      typeof (err as { reason?: unknown }).reason === "string")
  );
}

/** Strips the query string and fragment from a URL. Never throws. */
export function stripQuery(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url.replace(/[?#].*$/s, "");
  }
}

/** Removes query strings and fragments from any URLs embedded in free text. */
export function scrubUrls(text: string): string {
  return text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#"'<>]*)[?#][^\s"'<>]*/gi, "$1");
}
