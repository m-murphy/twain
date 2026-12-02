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

export interface DemuxSummary {
  sample: string;
  input_pairs: number;
  no_dimers: number;
  amplicon_pairs: number;
  filtered_pairs: number;
  loci_with_reads: number;
  merged_pairs: number;
  dropped_pairs: number;
  evidence_bytes: number;
  dropped_dimer: number;
  dropped_no_fwd_primer: number;
  dropped_no_rev_primer: number;
  dropped_short_after_trim: number;
  filter_dropped_short: number;
  filter_dropped_n: number;
  filter_dropped_ee: number;
  filter_dropped_phix: number;
  nextseq_used?: boolean;
  chemistry_source?: string;
  instrument_id?: string | null;
  platform?: string | null;
  flowcell_id?: string | null;
  sequencing_run?: string | null;
  multiple_runs_in_file?: boolean;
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
}

export interface RunOptions {
  chemistry: ChemistryMode;
  nextseq: boolean;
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
  nextseq: true,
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
  medianDepth: number;
  uniqueAlleles: number;
  status: "healthy" | "warn" | "low";
  statusLabel?: string;
  statusReason?: string;
  droppedSamples?: string[];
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

export interface FunnelTotals {
  input: number;
  merged: number;
  dimers: number;
  primerOrTrim: number;
  filterDrops: number;
  unmerged: number;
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
}

export interface MatchedFastqPair {
  sample: string;
  r1: File;
  r2: File;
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
