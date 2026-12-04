/**
 * Run checkpoint: the secret-free IndexedDB record for a run that has been queued or started but
 * whose run record isn't saved yet. Shapes and pure helpers live here; the normaliser that guards
 * reads and writes is `normalizeRunCheckpoint` in `storage/checkpointFormat.ts`.
 */
import type { DemuxMateResult } from "../engine/worker";
import {
  isRemoteFastq,
  type ChemistryHint,
  type DemuxSummary,
  type FastqInput,
  type MatchedFastqPair,
  type PanelSelection,
  type PriorDbRecord,
  type RemoteFastqFile,
  type RunOptions,
  type SampleMeta,
  type SampleRole,
  type SampleSheetSourceRef,
} from "../types";
import { redactUrlForDisplay } from "./remote/presignedLinkStore";
import { containsSecret } from "./secrets";
import type { ContainerVerification } from "./remote/fetchPlan";
import type { OdpFailureReason, SampleTransport } from "./sraTransport";

export const CHECKPOINT_VERSION = 1;

/** A fresh run ID. Minted when a job is submitted, so its checkpoint and its run record share it. */
export function newRunId(): string {
  return `run_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

export type CheckpointStatus = "queued" | "active" | "paused";
export type CheckpointStage = "demux" | "pass2";

/** Identifies a local FASTQ without holding the `File` (IndexedDB would copy its bytes). */
export interface LocalFileFingerprint {
  kind: "local";
  name: string;
  size: number;
  lastModified: number;
  /** Path inside the staged folder when known (handle walk or webkitRelativePath). */
  relativePath?: string;
}

/** A pair mate as stored: a secret-free remote descriptor or a local fingerprint, never a `File`. */
export type CheckpointInput = RemoteFastqFile | LocalFileFingerprint;

export interface CheckpointPair {
  sample: string;
  r1: CheckpointInput;
  r2: CheckpointInput;
  totalBytes: number;
  detectedRole: SampleRole;
  chemistryHint?: ChemistryHint;
  inputSourceHints?: Record<string, string>;
}

/**
 * A pair as the runner takes it: staged with live inputs, or as stored in a checkpoint (local mates
 * fingerprinted). Stored pairs are allowed only for samples a resume already completed or failed.
 */
export type ResumablePair = MatchedFastqPair | CheckpointPair;

export interface CompletedSample {
  demux: DemuxSummary;
  /** Byte length of the `.tpe1` as written; resume checks the file against this. */
  evidenceByteLength: number;
  /** Per-mate verification from the demux reply (input-source provenance). */
  mates?: DemuxMateResult[];
  /** How the reads arrived (ENA pairs only), so a resumed run's provenance matches an uninterrupted one. */
  transport?: SampleTransport;
  /** The `.sra`'s verification, for `aws-odp-sra` samples (which have no `mates`). */
  container?: ContainerVerification;
  /** For `ena-fastq` samples whose ODP attempt failed: why they fell back. */
  fallbackReason?: OdpFailureReason;
}

export interface CheckpointPriorRef {
  id: string;
  name: string;
  contentHash: string;
}

export interface FailedSample {
  sample: string;
  error: string;
  /**
   * The failure came from credentials (expired, revoked, a link that ran out), not from the sample:
   * a resume treats the sample as remaining and tries it again once the user reconnects.
   */
  retryable?: boolean;
}

/** Samples that failed for good: a resume never dispatches them again (retryable failures are remaining). */
export function finalFailures(cp: Pick<NewRunCheckpoint, "failedSamples">): Set<string> {
  return new Set(cp.failedSamples.filter((f) => !f.retryable).map((f) => f.sample));
}

/** What a resumed run carries over from earlier sessions (the runner's `resume` option). */
export interface RunResume {
  completed: Record<string, CompletedSample>;
  failedSamples: FailedSample[];
  /** Demux time already spent in earlier sessions. */
  demuxElapsedMs: number;
  /** When the run was first submitted (the checkpoint's `createdAt`), kept as the record's `createdAt`. */
  createdAt?: number;
}

interface CheckpointBase {
  version: typeof CHECKPOINT_VERSION;
  runId: string;
  runName: string;
  status: CheckpointStatus;
  /** FIFO order across queued checkpoints. */
  queueOrder: number;
  createdAt: number;
  /** Also the heartbeat when Web Locks are missing. */
  updatedAt: number;
}

export interface NewRunCheckpoint extends CheckpointBase {
  job: "new-run";
  stage: CheckpointStage;
  /** Resolved to a merged panel at resume time. */
  panel: PanelSelection;
  prior: CheckpointPriorRef | null;
  options: RunOptions;
  sampleMeta: Record<string, SampleMeta>;
  sampleSheetSources?: SampleSheetSourceRef[];
  /** Staging order = final sample order. */
  pairs: CheckpointPair[];
  completed: Record<string, CompletedSample>;
  failedSamples: FailedSample[];
  /** Summed across sessions. */
  demuxElapsedMs: number;
  localSource?: "directory-handle" | "files";
  /**
   * The ENA tab's "Fast download via AWS Open Data" switch as it was at submit time. Absent on
   * runs submitted before the switch existed, which keep the default (on).
   */
  sraFastPath?: boolean;
  /**
   * Why the run last failed in a tab (secret-free, one line; see `checkpointErrorMessage`). A failed
   * run is `paused`, so it never auto-resumes; the card offers Resume (retry) and Discard.
   */
  lastError?: string;
}

export interface RecallCheckpoint extends CheckpointBase {
  job: "recall";
  targetRunId: string;
  priorId: string | null;
  options: RunOptions;
}

export type RunCheckpoint = NewRunCheckpoint | RecallCheckpoint;

/**
 * A stored checkpoint as read back: normalised, or unreadable (it failed to normalise, so it can
 * only be discarded).
 */
export type CheckpointEntry =
  | { ok: true; runId: string; checkpoint: RunCheckpoint }
  | { ok: false; runId: string; error: string };

/** The file's path inside the folder it was picked or dropped from (`webkitRelativePath`), if any. */
export function webkitRelativePathOf(file: File): string | undefined {
  return file.webkitRelativePath || undefined;
}

/** Fingerprints a staged local `File` (name, size, mtime and its folder-relative path when known). */
export function fingerprintLocalFile(file: File, relativePath?: string): LocalFileFingerprint {
  const path = relativePath ?? webkitRelativePathOf(file);
  return {
    kind: "local",
    name: file.name,
    size: file.size,
    lastModified: file.lastModified,
    ...(path ? { relativePath: path } : {}),
  };
}

/** The stored form of a pair mate. The normaliser strips secrets from remote descriptors. */
export function toCheckpointInput(input: FastqInput, relativePathOf?: (file: File) => string | undefined): CheckpointInput {
  return isRemoteFastq(input) ? input : fingerprintLocalFile(input, relativePathOf?.(input));
}

/** True when the pairs have local mates and every one of them has a path (came from one staged folder). */
export function everyLocalMateHasPath(
  pairs: readonly MatchedFastqPair[],
  relativePathOf: (file: File) => string | undefined
): boolean {
  const locals = pairs.flatMap((p) => [p.r1, p.r2]).filter((m): m is File => !isRemoteFastq(m));
  return locals.length > 0 && locals.every((f) => relativePathOf(f) !== undefined);
}

export interface NewRunCheckpointArgs {
  runId: string;
  runName: string;
  status: CheckpointStatus;
  queueOrder: number;
  now: number;
  pairs: readonly MatchedFastqPair[];
  panel: PanelSelection;
  prior: Pick<PriorDbRecord, "id" | "name" | "contentHash"> | null;
  options: RunOptions;
  sampleMeta: Record<string, SampleMeta>;
  sampleSheetSources?: SampleSheetSourceRef[];
  /** Paths of staged local files inside their folder (a directory-handle walk). */
  relativePathOf?: (file: File) => string | undefined;
  /** The folder's directory handle is stored for this run, so local mates resume by permission. */
  dirHandleStored?: boolean;
  /** The fast-path switch at submit time. */
  sraFastPath?: boolean;
}

/** A fresh `new-run` checkpoint for a submitted job (nothing completed yet, stage `demux`). */
export function newRunCheckpoint(args: NewRunCheckpointArgs): NewRunCheckpoint {
  const hasLocal = args.pairs.some((p) => !isRemoteFastq(p.r1) || !isRemoteFastq(p.r2));
  return {
    version: CHECKPOINT_VERSION,
    runId: args.runId,
    runName: args.runName,
    status: args.status,
    queueOrder: args.queueOrder,
    createdAt: args.now,
    updatedAt: args.now,
    job: "new-run",
    stage: "demux",
    panel: args.panel,
    prior: args.prior ? { id: args.prior.id, name: args.prior.name, contentHash: args.prior.contentHash } : null,
    options: args.options,
    sampleMeta: args.sampleMeta,
    ...(args.sampleSheetSources && args.sampleSheetSources.length > 0
      ? { sampleSheetSources: args.sampleSheetSources }
      : {}),
    pairs: args.pairs.map((p) => ({
      sample: p.sample,
      r1: toCheckpointInput(p.r1, args.relativePathOf),
      r2: toCheckpointInput(p.r2, args.relativePathOf),
      totalBytes: p.totalBytes,
      detectedRole: p.detectedRole,
      ...(p.chemistryHint ? { chemistryHint: p.chemistryHint } : {}),
      ...(p.inputSourceHints ? { inputSourceHints: p.inputSourceHints } : {}),
    })),
    completed: {},
    failedSamples: [],
    demuxElapsedMs: 0,
    ...(hasLocal ? { localSource: args.dirHandleStored ? ("directory-handle" as const) : ("files" as const) } : {}),
    ...(args.sraFastPath !== undefined ? { sraFastPath: args.sraFastPath } : {}),
  };
}

/** Records a sample's durable evidence; it stops counting as failed. */
export function withCompleted(cp: RunCheckpoint, sample: string, done: CompletedSample, now: number): NewRunCheckpoint {
  const c = requireNewRun(cp);
  return {
    ...c,
    completed: { ...c.completed, [sample]: done },
    failedSamples: c.failedSamples.filter((f) => f.sample !== sample),
    updatedAt: now,
  };
}

/** Records a sample failure (replacing an earlier one for the same sample). */
export function withFailed(cp: RunCheckpoint, sample: string, error: string, now: number, retryable = false): NewRunCheckpoint {
  const c = requireNewRun(cp);
  return {
    ...c,
    failedSamples: [
      ...c.failedSamples.filter((f) => f.sample !== sample),
      { sample, error, ...(retryable ? { retryable: true } : {}) },
    ],
    updatedAt: now,
  };
}

/**
 * Writes re-pasted presigned links back: each remaining sample's presigned mates in `bound` take
 * the new `linkId` and redacted `displayUrl`. Nothing else changes, so no signed URL can reach the
 * checkpoint (the display URL is redacted again here).
 */
export function withPresignedLinks(
  cp: RunCheckpoint,
  bound: ReadonlyMap<string, { r1: FastqInput; r2: FastqInput }>,
  now: number
): NewRunCheckpoint {
  const c = requireNewRun(cp);
  const failed = finalFailures(c);
  const swap = (stored: CheckpointInput, live: FastqInput | undefined): CheckpointInput =>
    stored.kind === "presigned" && live && isRemoteFastq(live) && live.kind === "presigned"
      ? { ...stored, linkId: live.linkId, displayUrl: redactUrlForDisplay(live.displayUrl) }
      : stored;
  return {
    ...c,
    pairs: c.pairs.map((p) => {
      const live = bound.get(p.sample);
      if (!live || c.completed[p.sample] || failed.has(p.sample)) return p;
      return { ...p, r1: swap(p.r1, live.r1), r2: swap(p.r2, live.r2) };
    }),
    updatedAt: now,
  };
}

/** Moves to `stage`; entering Pass 2 also records the demux time summed across sessions. */
export function withStage(cp: RunCheckpoint, stage: CheckpointStage, now: number, demuxElapsedMs?: number): RunCheckpoint {
  return { ...requireNewRun(cp), stage, ...(demuxElapsedMs !== undefined ? { demuxElapsedMs } : {}), updatedAt: now };
}

/**
 * Samples whose `.tpe1` turned out missing or damaged go back to remaining, and the run drops back
 * to Pass 1 so they are processed again.
 */
export function withEvidenceMissing(cp: RunCheckpoint, samples: readonly string[], now: number): NewRunCheckpoint {
  const c = requireNewRun(cp);
  if (samples.length === 0) return c;
  const drop = new Set(samples);
  return {
    ...c,
    stage: "demux",
    completed: Object.fromEntries(Object.entries(c.completed).filter(([s]) => !drop.has(s))),
    updatedAt: now,
  };
}

/** The runner's `resume` option for a checkpoint. */
export function resumeOf(cp: NewRunCheckpoint): RunResume {
  return { completed: cp.completed, failedSamples: cp.failedSamples, demuxElapsedMs: cp.demuxElapsedMs, createdAt: cp.createdAt };
}

/** Moves to `status`; running again (`active`) clears an earlier failure. */
export function withStatus(cp: RunCheckpoint, status: CheckpointStatus, now: number): RunCheckpoint {
  if (status === "active" && cp.job === "new-run" && cp.lastError !== undefined) {
    const { lastError: _cleared, ...rest } = cp;
    return { ...rest, status, updatedAt: now };
  }
  return { ...cp, status, updatedAt: now };
}

/**
 * A run that failed in this tab: `paused` with the (secret-free) error, so it waits for the user
 * (Resume retries it) instead of auto-resuming into the same failure on every open.
 */
export function withFailure(cp: RunCheckpoint, error: unknown, now: number): RunCheckpoint {
  if (cp.job !== "new-run") return { ...cp, status: "paused", updatedAt: now };
  return { ...cp, status: "paused", lastError: checkpointErrorMessage(error), updatedAt: now };
}

function requireNewRun(cp: RunCheckpoint): NewRunCheckpoint {
  if (cp.job !== "new-run") throw new Error(`Checkpoint ${cp.runId} is a re-call; it has no per-sample progress.`);
  return cp;
}

/** Completed / failed / total sample counts ("N/M done"). A re-call counts as 0/0. */
export function checkpointProgress(cp: RunCheckpoint): { completed: number; failed: number; total: number } {
  if (cp.job !== "new-run") return { completed: 0, failed: 0, total: 0 };
  const samples = new Set(cp.pairs.map((p) => p.sample));
  return {
    completed: Object.keys(cp.completed).filter((s) => samples.has(s)).length,
    failed: [...finalFailures(cp)].filter((s) => samples.has(s)).length,
    total: cp.pairs.length,
  };
}

const MAX_ERROR_LENGTH = 300;
const FALLBACK_ERROR = "The run failed.";

/**
 * A run failure as stored on its checkpoint: one line, URLs without their query string or
 * fragment, nothing secret-looking, at most 300 characters. Idempotent.
 */
export function checkpointErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const line = raw
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, (url) => redactUrlForDisplay(url));
  if (!line) return FALLBACK_ERROR;
  if (containsSecret(line)) return "The run failed (the details were hidden because they contained a credential).";
  return line.length > MAX_ERROR_LENGTH ? `${line.slice(0, MAX_ERROR_LENGTH - 1)}…` : line;
}
