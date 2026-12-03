import { detectWorkerHardware } from "./lib/workers";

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
 * Per-sample demux + Pass-1 summary from the WASM (§C9), plus the sample name. Identities:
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

/** Read-loss funnel (§C10). The seven stages after `input` sum to `input` exactly. */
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
  /** Receipts of exports to destinations, oldest first. Absent on runs never exported. */
  exports?: ExportReceipt[];
  /** Set when this run was reconstructed from another device's `twain_run.json`. */
  importedFrom?: RunImportOrigin;
}

/** Export destination providers. Feature branches add destination plug-ins for the non-ZIP kinds. */
export type ExportProvider = "zip" | "gdrive" | "s3" | "presigned";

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
  lociCalled?: number;
  totalCalls?: number;
  minorCalls?: number;
  medianDepth?: number;
  genomes?: number;
  damage?: number;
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
}

export interface RemoteFastqFile {
  kind: "basespace";
  fileId: string;
  name: string;
  size: number;
  apiBase: string;
  accessToken: string;
}

export type FastqInput = File | RemoteFastqFile;

export function isRemoteFastq(input: FastqInput): input is RemoteFastqFile {
  return !(input instanceof File) && typeof input === "object" && input !== null && input.kind === "basespace";
}

export interface MatchedFastqPair {
  sample: string;
  r1: FastqInput;
  r2: FastqInput;
  totalBytes: number;
  detectedRole: SampleRole;
  detectedStrain?: string;
}

export interface QueuedRunSummary {
  queueId: string;
  kind: "new-run" | "recall";
  runName: string;
  sampleCount: number;
  panelLabel: string;
  priorLabel: string;
}
