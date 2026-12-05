import { detectWorkerHardware } from "./lib/workers";
import type { OdpFailureReason, SampleTransport } from "./lib/sraTransport";

export type ChemistryMode = "auto" | "2colour" | "4colour";

export interface FastqMeta {
  instrument_id: string | null;
  platform: string | null;
  flowcell_id: string | null;
  sequencing_run: string | null;
  nextseq_used: boolean;
  chemistry_source: string;
  multiple_runs_in_file: boolean;
}

/**
 * Per-sample demux + Pass-1 summary from the WASM, plus the sample name. Identities:
 * `input_pairs = dropped_no_fwd_primer + dropped_no_rev_primer + dropped_mismatched_primers +
 * dropped_ambiguous_primer + dropped_primer_dimer + demuxed_pairs`, `demuxed_pairs = dropped_short +
 * dropped_phix + filtered_pairs`, and `pairs_in = pairs_merged + pairs_joined + pairs_dropped_short +
 * pairs_dropped_overlap + pairs_dropped_n + pairs_dropped_ee`.
 */
export interface DemuxSummary {
  sample: string;
  input_pairs: number;
  dropped_no_fwd_primer: number;
  dropped_no_rev_primer: number;
  dropped_mismatched_primers: number;
  dropped_ambiguous_primer: number;
  dropped_primer_dimer: number;
  demuxed_pairs: number;
  trimmed_readthrough: number;
  dropped_short: number;
  dropped_phix: number;
  filtered_pairs: number;
  loci_with_reads: number;
  haplotypes: number;
  pairs_in: number;
  pairs_merged: number;
  pairs_joined: number;
  pairs_dropped_short: number;
  pairs_dropped_overlap: number;
  pairs_dropped_n: number;
  pairs_dropped_ee: number;
  evidence_bytes: number;
  nextseq_used: boolean;
  chemistry_source: string;
  instrument_id: string | null;
  platform: string | null;
  flowcell_id: string | null;
  sequencing_run: string | null;
  multiple_runs_in_file: boolean;
  /** Present only when the sample was demuxed from a `.sra` (`demux_sra_stream`). */
  sra?: SraDemuxSummary;
}

/** How a `.sra`'s blobs were checksummed: 2025-era runs carry none, so nothing can be verified. */
export type SraBlobChecksum = "none" | "crc32" | "md5" | "mixed";

/** The `sra` object `demux_sra_stream` appends to the demux summary. */
export interface SraDemuxSummary {
  spots: number;
  schema: string;
  quality_column: string;
  blob_checksum: SraBlobChecksum;
  blobs_verified: number;
}

export interface CallSummary {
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

export interface ContamSummary {
  rate: number;
  negatives: number;
  n_flags: number;
}

export type SampleRole = "sample" | "neg" | "pos";

export interface SampleMeta {
  sample: string;
  plate?: string;
  well?: string; // normalized e.g. "A1".."H12"
  role?: SampleRole;
  strain?: string;
  density?: number;
  /** i7 index sequence, uppercased. */
  i7?: string;
  /** i5 index sequence, uppercased and as written in the sheet (never reverse-complemented). */
  i5?: string;
  i7Id?: string;
  i5Id?: string;
  project?: string;
  /** The sheet's own sample ID before fuzzy matching to the FASTQ sample ID. */
  sheetSampleId?: string;
  /**
   * Extra study metadata columns from sample sheets (e.g. `site`, `district`, `arm`, `day`), keyed by
   * the sheet header. Sanitized (see `sampleAttributes.ts`); absent when the sample has none.
   */
  attributes?: Record<string, string>;
}

/** JSON-serialisable value (provider-specific references stored on run records). */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** A sample-sheet layer that supplied metadata to a run (per-field provenance is not persisted). */
export interface SampleSheetSourceRef {
  kind: string;
  label: string;
  externalIds?: string[];
  fetchedAt?: number;
  rowsMatched: number;
  sheetVersion?: string;
  sourceRef?: JsonValue;
}

export interface RunOptions {
  chemistry: ChemistryMode;
  log10p: number;
  dbWeight: number;
  kappa: number;
  minReads: number;
  minShare: number;
  minParent: number;
  contamination: boolean;
  plateMatch: boolean;
  annotate: boolean;
  keepEvidence: boolean;
  workers: number;
  negativePatterns: string[];
}

export const DEFAULT_RUN_OPTIONS: RunOptions = {
  chemistry: "auto",
  log10p: 5.0,
  dbWeight: 1.0,
  kappa: 0.03,
  minReads: 3,
  minShare: 0.005,
  minParent: 50,
  contamination: true,
  plateMatch: false,
  annotate: true,
  keepEvidence: true,
  workers: detectWorkerHardware().recommended,
  negativePatterns: ["neg", "blank", "water", "ntc"],
};

export interface PanelSelection {
  id: string;
  label: string;
  pools: string[];
  targetCount: number;
  isCustom: boolean;
}

export interface PriorDbRecord {
  id: string;
  name: string;
  fileName: string;
  contentHash: string;
  rowCount: number;
  byteSize: number;
  compressedBytes: number;
  runs: string[];
  headerLines: string[];
  createdAt: number;
}

export interface CustomPanelRecord {
  id: string;
  name: string;
  targetCount: number;
  ampliconInfo: string;
  referenceFasta: string;
  createdAt: number;
}

export interface PoolCoverageEntry {
  called: number;
  total: number;
  depth: number;
}

export interface SampleQcRow {
  sample: string;
  role: SampleRole;
  strain?: string;
  plate?: string;
  well?: string;
  density?: number;
  inputPairs: number;
  mergedPairs: number;
  mergeRate?: number;
  primerDimerPairs?: number;
  primerDimerRate?: number;
  lociCalled: number;
  lociTotal: number;
  totalCalls: number;
  minorCalls: number;
  medianDepth: number;
  genomes: number;
  damage: number;
  moi: number;
  flagCount: number;
  severeFlagCount?: number;
  flagTypes: string[];
  status: "pass" | "warn" | "fail" | "neg-ok" | "neg-fail" | "pos-ok" | "pos-warn";
  statusLabel?: string;
  statusReason?: string;
  poolCoverage?: Record<string, PoolCoverageEntry>;
  poolDropouts?: string[];
  sequencingRun?: string | null;
  chemistry?: "2-colour" | "4-colour" | null;
}

export interface LocusQcRow {
  locus: string;
  pool: string;
  samplesCovered: number;
  totalSamples: number;
  dropoutPct: number;
  passingCovered?: number;
  passingTotal?: number;
  passingDropoutPct?: number;
  /** Consistent denominator used for both Coverage % and Dropouts display. */
  effectiveCovered?: number;
  effectiveTotal?: number;
  effectiveDropouts?: number;
  effectiveScope?: "passing" | "clinical";
  /** True for non-Pf species identification markers (Pv, Pm, Po, Pk) that should not trigger Pf dropout alarms. */
  isSpeciesMarker?: boolean;
  medianDepth: number;
  uniqueAlleles: number;
  status: "healthy" | "warn" | "low";
  statusLabel?: string;
  statusReason?: string;
  droppedSamples?: string[];
}

export type RerunAction = "re-prep" | "re-pool" | "pool-repeat" | "re-extract" | "partial";

export interface SystemicPoolDropout {
  pool: string;
  count: number;
  total: number;
}

export interface SpeciesMarkerHit {
  locus: string;
  samplesCovered: number;
  medianDepth: number;
}

export interface PoolQcRow {
  pool: string;
  lociCount: number;
  medianDepth: number;
  medianDropoutPct: number;
  samplesWithDropout: number;
}

export type SampleFilterPreset =
  | "all"
  | "review"
  | "flagged"
  | "controls"
  | "pool-dropout"
  | "unmapped";

export interface QcVerdictReason {
  severity: "fail" | "warn" | "info";
  text: string;
  target?:
    | { tab: "samples"; filter?: SampleFilterPreset; query?: string; sample?: string }
    | { tab: "loci"; pool?: string; status?: "all" | "warn" | "low" };
}

/** Read-loss funnel. The seven stages after `input` sum to `input` exactly. */
export interface FunnelTotals {
  input: number;
  kept: number; // pairs_merged + pairs_joined
  noPrimer: number; // dropped_no_fwd_primer + dropped_no_rev_primer
  primerDimers: number; // dropped_primer_dimer
  primerMismatch: number; // dropped_mismatched_primers + dropped_ambiguous_primer
  shortOrPhix: number; // dropped_short + dropped_phix
  lowQuality: number; // pairs_dropped_ee + pairs_dropped_n
  unmerged: number; // pairs_dropped_short + pairs_dropped_overlap
}

export interface RunQcSummary {
  passRate: number;
  passedSamples: number;
  nonNegSamples: number;
  clinicalPassRate?: number;
  clinicalPassed?: number;
  clinicalTotal?: number;
  medianDepth: number;
  medianLociCovered: number;
  crosstalkRate: number;
  crosstalkStatus?: "not_run" | "assumed" | "measured";
  crosstalkNegativesUsed?: number;
  negPairThreshold?: number;
  negTotal: number;
  negClean: number;
  posTotal: number;
  posOk: number;
  flaggedCalls: number;
  severeFlaggedCalls?: number;
  flagBreakdown: Record<string, number>;
  verdict: "pass" | "warn" | "fail";
  reasons?: QcVerdictReason[];
  panelMissing?: boolean;
  detectedRuns?: string[];
  detectedPlatforms?: string[];
  mixedChemistry?: boolean;
  mixedSequencingRuns?: boolean;
  systemicPoolDropouts?: SystemicPoolDropout[];
  speciesHits?: SpeciesMarkerHit[];
  pools?: PoolQcRow[];
  funnel: FunnelTotals;
  samples: SampleQcRow[];
  loci: LocusQcRow[];
}

export interface RunOutputIndex {
  fileName: string;
  opfsKey: string;
  rawBytes: number;
  compressedBytes: number;
}

export interface RunRecord {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  status: "completed" | "failed";
  panel: PanelSelection;
  prior: {
    id: string;
    name: string;
    contentHash: string;
    rowCount: number;
  } | null;
  options: RunOptions;
  sampleNames: string[];
  sampleMeta: Record<string, SampleMeta>;
  hasEvidenceCache: boolean;
  evidenceBytes: number;
  demuxSummaries: DemuxSummary[];
  callSummaries: CallSummary[];
  contamSummary: ContamSummary | null;
  qc: RunQcSummary;
  outputs: RunOutputIndex[];
  timingsMs: {
    demux: number;
    calibrate: number;
    call: number;
    contam: number;
    annotate: number;
    total: number;
  };
  peakWasmMemoryBytes: number;
  recallCount: number;
  /** Sample-sheet layers that supplied `sampleMeta`. Absent on runs created before layered sheets. */
  sampleSheetSources?: SampleSheetSourceRef[];
  /** Final snapshot of the live telemetry dashboard, preserved so the Dashboard tab stays available after completion. */
  telemetry?: LiveRunTelemetry;
  /** Samples left out because their remote FASTQs couldn't be fetched (sanitised messages). */
  failedSamples?: { sample: string; error: string; retryable?: boolean }[];
  /** Receipts of exports to destinations, oldest first. Absent on runs never exported. */
  exports?: ExportReceipt[];
  /** Set when this run was reconstructed from another device's `twain_run.json`. */
  importedFrom?: RunImportOrigin;
  /** Where each sample's FASTQs came from (secret-free). Absent on runs created before input-source provenance. */
  inputSources?: InputSourceRecord[];
}

/** Where a sample's FASTQs came from: a local file or one of the remote FASTQ kinds. */
export type InputProvider = "local" | RemoteFastqKind;

export interface InputSourceMate {
  mate: 1 | 2;
  name: string;
  /** Bytes read (or the provider's size when nothing was read); `null` when unknown. */
  bytes: number | null;
  /** Stable, secret-free identifier, e.g. `basespace://files/<id>`. Never a signed or token-bearing URL. */
  uri?: string;
  md5?: string;
  bytesVerified: boolean;
  md5Verified: boolean;
}

/** A single input file holding both mates (an AWS ODP `.sra`), recorded instead of mates. */
export interface InputSourceContainer {
  name: string;
  bytes: number | null;
  /** The canonical public URL (never a proxy or signed URL). */
  uri?: string;
  /** Computed while streaming. */
  md5?: string;
  /** Bytes received equal the response's `Content-Length`. */
  bytesVerified: boolean;
  /** Always false for ODP: the bucket publishes no MD5. */
  md5Verified: boolean;
  /**
   * Every blob carried a checksum and all matched (false when the archive has none). The kind,
   * CRC-32 or MD5, is the record's `sra_blob_checksum` attribute.
   */
  crcVerified: boolean;
  format: "sra";
}

/** One sample's input provenance, recorded on the run and in `provenance.json`. */
export interface InputSourceRecord {
  sample: string;
  provider: InputProvider;
  /** Empty when the reads came from a `container` file. */
  mates: InputSourceMate[];
  container?: InputSourceContainer;
  /** Non-secret provider attributes (e.g. `project_id`, `endpoint_host`). */
  attributes: Record<string, string>;
}

/** Export destination providers. */
export const EXPORT_PROVIDERS = ["zip", "gdrive", "s3", "presigned"] as const;
export type ExportProvider = (typeof EXPORT_PROVIDERS)[number];

/** What a run remembers about one export. Never holds tokens, credentials or presigned query strings. */
export interface ExportReceipt {
  provider: ExportProvider;
  destinationId: string;
  destinationLabel: string;
  /** Secret-free link to open the exported files (for example a Drive folder). */
  webUrl?: string;
  /** ISO 8601 timestamp. */
  exportedAt: string;
  includedEvidence: boolean;
  files: Array<{ path: string; bytes: number; ok: boolean }>;
  partial: boolean;
}

/** Where an imported run came from. */
export interface RunImportOrigin {
  provider: ExportProvider;
  /** Provider-specific, secret-free locator (for example a Drive folder ID or `s3://bucket/prefix/`). */
  locator: string;
  /** `exportedAt` of the source manifest. */
  exportedAt: string;
  sourceAppVersion: string;
  sourceRunId: string;
}

export type LiveSampleStage = "queued" | "demuxing" | "demuxed" | "calling" | "called";

export interface LiveSampleTelemetry {
  sample: string;
  role: SampleRole;
  plate?: string;
  well?: string;
  totalBytes: number;
  bytesRead: number;
  stage: LiveSampleStage;
  workerIdx: number | null;
  inputPairs?: number;
  keptPairs?: number;
  mergeRate?: number;
  lociWithReads?: number;
  chemistry?: "2-colour" | "4-colour";
  /** Where the chemistry came from, e.g. "ENA instrument_model: Illumina NextSeq 500". */
  chemistrySource?: string;
  lociCalled?: number;
  totalCalls?: number;
  minorCalls?: number;
  medianDepth?: number;
  genomes?: number;
  damage?: number;
  /** ENA pairs: how this sample's reads are arriving (or arrived). */
  transport?: SampleTransport;
  /** Set once the sample fell back to ENA FASTQ: why its AWS Open Data attempt failed. */
  fallbackReason?: OdpFailureReason;
  /** Raw bytes received so far by the current download attempt (drops back after a failed one). */
  downloadBytes?: number;
  /** Bytes per second over the last few seconds, only while the sample is downloading. */
  downloadRate?: number;
}

export interface LiveWorkerSlot {
  workerIdx: number;
  sample: string | null;
  well?: string;
  phase: "idle" | "demux" | "calibrate" | "call" | "contam" | "annotate" | "saving";
  progress: number; // 0..1
  wasmBytes: number;
}

export interface LiveTracePoint {
  elapsedSec: number;
  inputPairs: number;
  keptPairs: number;
  mbps: number;
}

export interface LivePoolStat {
  pool: string;
  lociTotal: number;
  samplesCalled: number;
  meanCoveragePct: number;
  medianDepth: number;
}

export interface LiveRunTelemetry {
  targetCount: number;
  poolNames: string[];
  samples: LiveSampleTelemetry[];
  workers: LiveWorkerSlot[];
  funnel: FunnelTotals;
  trace: LiveTracePoint[];
  poolStats: LivePoolStat[];
  demuxDone: number;
  callDone: number;
  detectedChemistry: string | null;
  detectedPlatform: string | null;
  lastCompletedSample: string | null;
  isRecall: boolean;
  /** Bytes per second downloaded across the run over the last few seconds. */
  downloadRate?: number;
  /** The fast-path breaker opened: the rest of this run downloads from ENA because the SRA proxy kept failing. */
  fastPathOff?: boolean;
}

export interface ActiveRunProgress {
  runId: string;
  runName: string;
  panelLabel: string;
  priorLabel: string;
  phase: "demux" | "calibrate" | "call" | "contam" | "annotate" | "saving";
  completed: number;
  total: number;
  percent: number;
  message: string;
  startedAt: number;
  etaSeconds: number | null;
  demuxRateMBps?: number | null;
  activeWorkers: number;
  peakWasmBytes: number;
  telemetry?: LiveRunTelemetry;
  /** Set on a run resumed from a checkpoint: samples already done when it resumed, of all samples. */
  resumed?: { completed: number; total: number };
}

/** Provider kinds a remote FASTQ descriptor can name. */
export const REMOTE_FASTQ_KINDS = ["basespace", "presigned", "s3", "gdrive", "ena"] as const;
export type RemoteFastqKind = (typeof REMOTE_FASTQ_KINDS)[number];

export type ChemistryHint = "2colour" | "4colour";

/**
 * Shared fields of every remote FASTQ descriptor. Descriptors are secret-free and
 * `structuredClone`-safe: credentials (tokens, keys, signed URLs) live in main-thread sessions or
 * stores and are only turned into short-lived fetch plans by a resolver just before dispatch.
 */
interface RemoteFastqBase {
  name: string;
  /** Byte size, or `null` when the provider doesn't report one. */
  size: number | null;
  expectedMd5?: string;
  chemistryHint?: ChemistryHint;
  /** Non-secret attributes recorded in provenance. */
  sourceAttributes?: Record<string, string>;
}

export interface BaseSpaceRemoteFastq extends RemoteFastqBase {
  kind: "basespace";
  fileId: string;
  apiBase: string;
  projectId?: string;
  datasetId?: string;
  appSessionId?: string;
}

export interface PresignedRemoteFastq extends RemoteFastqBase {
  kind: "presigned";
  /** Key into the main-thread, memory-only presigned link store. */
  linkId: string;
  /** The link with its query string and fragment removed. */
  displayUrl: string;
}

export interface S3RemoteFastq extends RemoteFastqBase {
  kind: "s3";
  connectionId: string;
  endpointHost: string;
  bucket: string;
  key: string;
  region: string;
  addressing: "virtual" | "path";
}

export interface GDriveRemoteFastq extends RemoteFastqBase {
  kind: "gdrive";
  fileId: string;
  resourceKey?: string;
  parentId?: string;
}

export interface EnaRemoteFastq extends RemoteFastqBase {
  kind: "ena";
  /** Public HTTPS URL on `ftp.sra.ebi.ac.uk`. */
  url: string;
  runAccession: string;
  mate: 1 | 2;
}

export type RemoteFastqFile =
  | BaseSpaceRemoteFastq
  | PresignedRemoteFastq
  | S3RemoteFastq
  | GDriveRemoteFastq
  | EnaRemoteFastq;

export type FastqInput = File | RemoteFastqFile;

const REMOTE_KIND_SET: ReadonlySet<string> = new Set(REMOTE_FASTQ_KINDS);

/** True for a remote descriptor; false for a local `File` (or a stored local fingerprint). */
export function isRemoteFastq(input: unknown): input is RemoteFastqFile {
  if (typeof File !== "undefined" && input instanceof File) return false;
  return (
    typeof input === "object" &&
    input !== null &&
    typeof (input as { kind?: unknown }).kind === "string" &&
    REMOTE_KIND_SET.has((input as { kind: string }).kind)
  );
}

/** Byte size of a local or remote FASTQ input, treating an unknown remote size as 0. */
export function fastqInputSize(input: FastqInput): number {
  return input.size ?? 0;
}

/**
 * Normalises a remote descriptor that may predate the secret-free shape. Legacy BaseSpace objects
 * (for example a queued submission held in memory) carried `accessToken`; it is dropped here.
 */
export function normalizeRemoteFastq<T extends RemoteFastqFile>(input: T | (T & { accessToken?: unknown })): T {
  if (!("accessToken" in input)) return input;
  const { accessToken: _dropped, ...rest } = input as T & { accessToken?: unknown };
  return rest as T;
}

export interface MatchedFastqPair {
  sample: string;
  r1: FastqInput;
  r2: FastqInput;
  totalBytes: number;
  detectedRole: SampleRole;
  detectedStrain?: string;
  /** Provider-supplied chemistry hint, carried through staging unchanged. */
  chemistryHint?: ChemistryHint;
  /** Non-secret hints from the source tab that staged this pair, recorded as input-source attributes. */
  inputSourceHints?: Record<string, string>;
}

export interface QueuedRunSummary {
  queueId: string;
  /** The queued checkpoint's run ID (its resume card's route). */
  runId?: string;
  /** It waits for the user on its resume card; the runs behind it go first. */
  needsInput?: boolean;
  kind: "new-run" | "recall";
  runName: string;
  sampleCount: number;
  panelLabel: string;
  priorLabel: string;
}
