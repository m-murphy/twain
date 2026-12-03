/**
 * Synchronous chunked byte source for streaming FASTQ (or `.fastq.gz`) reads into WASM
 * without loading entire files into memory.
 */
export interface ChunkReader {
  /** Read up to `length` bytes starting at `offset`; return an empty `Uint8Array` at EOF. */
  readChunk(offset: number, length: number): Uint8Array;
  /** Optional cleanup hook called after streaming finishes or fails (e.g. closing an fd). */
  close?: () => void;
}

/**
 * Supported FASTQ inputs:
 * - Browser `File` / `Blob` (streamed in chunks via `FileReaderSync` inside Web Workers)
 * - In-memory `Uint8Array`
 * - Custom synchronous `ChunkReader` (e.g. `openFastqChunkSource` from `twain-ts/node`)
 */
export type FastqSource = Blob | Uint8Array | ChunkReader;

export interface SampleFastqPair {
  sample: string;
  r1: FastqSource;
  r2: FastqSource;
  /** Optional qPCR parasite density (parasites/uL) for the sample's log-normal N prior. */
  density?: number;
}

export interface PanelFiles {
  /** MAD4HatTeR `amplicon_info.tsv` (must have target_name, fwd_primer, rev_primer; pool added if absent). */
  ampliconInfoTsv: string;
  /** Panel insert `reference.fasta` (sets overlap lengths and aligns ASVs in `annotate`). */
  referenceFasta: string;
  /** Optional `trf -m` tandem-repeat mask FASTA for `annotate`. */
  trfMaskFasta?: string;
}

/** Per-file trimming chemistry: auto-detect, 2-colour (NextSeq/NovaSeq poly-G), or 4-colour. */
export type ChemistryMode = "auto" | "2colour" | "4colour";

export interface DemuxOptions {
  /** Per-file trimming chemistry. Default "auto" (detected from FASTQ header, Q-bins, poly-G). */
  chemistry?: ChemistryMode;
  /** Primer mismatches per primer: 0 = exact, integer >= 1 = count, 0 < x < 1 = rate. Default 1. */
  primerErrors?: number;
  /** Quality cutoff for the single 3' trim. Default 20. */
  quality?: number;
  /** Drop pairs where either read is shorter than this after trimming. Default 50. */
  minLen?: number;
  /** Pass-1 overlap-aware expected-error cap per merged pair. Default 3. */
  maxEe?: number;
  /** Keep phiX reads. Default false. */
  keepPhix?: boolean;
}

export interface CallOptions {
  /** -log10(p) calling threshold. Default: 5.0. */
  log10p?: number;
  minShare?: number;
  minReads?: number;
  minParent?: number;
  pseudo?: number;
  phi?: number;
  /** Weight on `--db` log10 prior odds (0 = neutral). Default: 1.0. */
  dbWeight?: number;
  /** Effective genomes per locus per parasite/uL. Default: 0.03 (DBS); ~0.15 for culture. */
  kappa?: number;
  eta?: number;
  cycles?: number;
  alpha?: number;
  cmax?: number;
  maxDepthRatio?: number;
  minDepthRatio?: number;
  /** Log-normal prior SD around kappa*density (0 = fix N = kappa*density). Default: 0.7. */
  sigmaN?: number;
  noSiteRates?: boolean;
  noDoubleJackpots?: boolean;
  /** Leave-one-out subtraction when calibration is from this run. Default: true. */
  leaveOneOut?: boolean;
}

export interface ContamOptions {
  /** Case-insensitive substrings identifying negative controls. Default: ['neg','blank','water','ntc']. */
  negativePatterns?: string[];
  defaultRate?: number;
  matchFraction?: number;
  rateQuantile?: number;
  maxNegativeFraction?: number;
  /** Emit `matches_plate_sample` flags (opt-in; keep false on lab control plates). Default: false. */
  plateMatch?: boolean;
}

export interface AnnotateOptions {
  homopolymerThreshold?: number | null;
  masking?: boolean;
  alignmentThreshold?: number;
  collapse?: boolean;
}

export type PlateStage = "demux" | "calibrate" | "call" | "contamination" | "annotate";

export interface PlateProgressEvent {
  stage: PlateStage;
  completed: number;
  total: number;
  sample?: string;
  elapsedMs?: number;
}

export interface PlateRunOptions {
  runName?: string;
  samples: SampleFastqPair[];
  panel: PanelFiles;
  /** Optional cross-run field allele database snapshot (`db.tsv`). */
  dbTsv?: string;
  /** Optional pinned `calibration.tsv` (skips `calibrate-run` when provided). */
  calibrationTsv?: string;
  demux?: DemuxOptions;
  call?: CallOptions;
  /** Enable plate-level contamination step (`true` for defaults, or pass `ContamOptions`). */
  contamination?: boolean | ContamOptions;
  /** Run `annotate` to produce `allele_data.txt` / `allele_data_collapsed.txt`. Default: true. */
  annotate?: boolean | AnnotateOptions;
  onProgress?: (event: PlateProgressEvent) => void;
  signal?: AbortSignal;
}

export interface RecallOptions {
  dbTsv?: string | null;
  /** Optional per-sample density overrides (parasites/uL). */
  densities?: ReadonlyMap<string, number> | Record<string, number>;
  call?: CallOptions;
  contamination?: boolean | ContamOptions;
  annotate?: boolean | AnnotateOptions;
  onProgress?: (event: PlateProgressEvent) => void;
  signal?: AbortSignal;
}

/**
 * Per-sample demux + Pass-1 summary: the camelCase mirror of the WASM `summary_json` (see
 * `parseDemuxSummary`). Demux identities:
 * `inputPairs = droppedNoFwdPrimer + droppedNoRevPrimer + droppedMismatchedPrimers + droppedAmbiguousPrimer + droppedPrimerDimer + demuxedPairs`,
 * `demuxedPairs = droppedShort + droppedPhix + filteredPairs`, and
 * `pairsIn = pairsMerged + pairsJoined + pairsDroppedShort + pairsDroppedOverlap + pairsDroppedN + pairsDroppedEe`.
 */
export interface DemuxSummary {
  sample: string;
  inputPairs: number;
  droppedNoFwdPrimer: number;
  droppedNoRevPrimer: number;
  droppedMismatchedPrimers: number;
  droppedAmbiguousPrimer: number;
  droppedPrimerDimer: number;
  demuxedPairs: number;
  /** Pairs whose reads ran through into the opposite primer/adapter and were trimmed (not a drop). */
  trimmedReadthrough: number;
  droppedShort: number;
  droppedPhix: number;
  filteredPairs: number;
  lociWithReads: number;
  haplotypes: number;
  pairsIn: number;
  pairsMerged: number;
  pairsJoined: number;
  pairsDroppedShort: number;
  pairsDroppedOverlap: number;
  pairsDroppedN: number;
  pairsDroppedEe: number;
  evidenceBytes: number;
  /** Resolved chemistry for this file: true when 2-colour poly-G trimming was applied. */
  nextseqUsed: boolean;
  /** How the chemistry was resolved: "explicit", "header", "binned_q", "polyg", or "default". */
  chemistrySource: string;
  instrumentId: string | null;
  platform: string | null;
  flowcellId: string | null;
  sequencingRun: string | null;
  multipleRunsInFile: boolean;
}

export interface CallSummary {
  sample: string;
  pairs: number;
  lociCalled: number;
  totalCalls: number;
  minorCalls: number;
  priorGenomes: number | null;
  genomes: number;
  damage: number;
  detectionShare: number;
}

export interface ContamSummary {
  rate: number;
  negatives: number;
  nFlags: number;
}

export interface CallRecord {
  sample: string;
  locus: string;
  asv: string;
  reads: number;
  share: number;
  /** `null` for the locus major allele; numeric log10 tail for minor calls. */
  log10Tail: number | null;
  log10Odds: number;
  needsPrior: boolean;
  expectedTemplates: number | null;
  chimeraScore: number;
  stutterRate: number;
  damageDelta: number;
  singleReadRatio: number;
  crosstalkP: number | null;
  plateMatchFrac: number | null;
  flags: string[];
}

export interface SampleQcRecord {
  sample: string;
  pairs: number;
  lociCalled: number;
  priorGenomes: number | null;
  genomes: number;
  damage: number;
  detectionShare: number;
}

export interface FlagRecord {
  sample: string;
  locus: string;
  asv: string;
  reads: number;
  flag: string;
}

export interface ContamMatchRecord {
  sample: string;
  bestMatch: string | null;
  matchFraction: number | null;
  informativeLoci: number | null;
}

export interface AlleleRow {
  sampleName: string;
  targetName: string;
  asv: string;
  pseudocigarUnmasked: string;
  asvMasked: string;
  pseudocigarMasked: string;
  reads: number;
  pool: string;
}

export interface CollapsedAlleleRow {
  sampleName: string;
  targetName: string;
  asvMasked: string;
  pseudocigarMasked: string;
  reads: number;
  pool: string;
}

/** Per-sample read counts across pipeline stages (maps directly to PMO read_counts_by_stage). */
export interface ReadCountByStageRow {
  sample: string;
  inputPairs: number;
  demuxedPairs: number;
  filteredPairs: number;
  /** `pairsMerged + pairsJoined` (pairs kept by Pass 1). */
  keptPairs: number;
  calledPairs: number;
}

export interface AnnotateResult {
  alleleDataTsv: string;
  alleleDataCollapsedTsv: string;
  alignmentsFilename: string;
  alignmentsTsv: string;
}

export interface FileDigest {
  name: string;
  fnv1a64: string;
}

export interface BuildInfo {
  version: string;
  git_sha: string | null;
  /** Pass-1 evidence format version ("5" for native demux). */
  pass1_version?: string;
}

export interface CalibrationRef {
  pinned: boolean;
  run: string;
  samples: number;
  min_parent: number;
  leave_one_out: boolean;
  content_hash: string;
}

export interface DbRef {
  name: string;
  content_hash: string;
}

export interface PlateProvenance {
  /** Provenance schema version (2). */
  schema_version: number;
  twain: BuildInfo;
  run: string;
  inputs: {
    amplicon_info: FileDigest;
    reference: FileDigest;
    trf_mask: FileDigest | null;
    densities_fnv1a64: string | null;
    calibration: CalibrationRef;
    db: DbRef | null;
  };
  demux: {
    /** Requested chemistry mode (per-sample resolved chemistry is in `DemuxSummary`). */
    chemistry: ChemistryMode;
    primer_errors: number;
    min_len: number;
    quality: number;
    rm_phix: boolean;
  };
  pass1: {
    max_ee: number;
  };
  call: {
    mode: string;
    min_reads: number;
    min_share: number;
    model: {
      log10p: number;
      min_parent: number;
      pseudo: number;
      phi: number;
      double_jackpots: boolean;
      db_weight: number;
      jackpot: {
        kappa: number;
        eta: number;
        cycles: number;
        alpha: number;
        cmax: number;
        min_depth_ratio: number;
        max_depth_ratio: number;
        sigma_n: number | null;
        site_rates: boolean;
      } | null;
    } | null;
    contamination: {
      negative_patterns: string[];
      crosstalk_rate: number;
      match_fraction: number;
      crosstalk_quantile: number;
      max_negative_fraction: number;
      plate_match: boolean;
    } | null;
  };
  annotate: {
    collapse: boolean;
    alignment_threshold: number;
    masking: boolean;
    homopolymer_threshold: number | null;
  } | null;
}

export interface PlateResult {
  runName: string;
  samples: string[];
  calibrationTsv: string;
  clustersTsv: string;
  callsTsv: string;
  samplesTsv: string;
  flagsTsv: string | null;
  contaminationTsv: string | null;
  contamSummary: ContamSummary | null;
  annotate: AnnotateResult | null;
  demuxSummaries: DemuxSummary[];
  callSummaries: CallSummary[];
  provenance: PlateProvenance;
  timingsMs: {
    demux: number;
    calibrate: number;
    call: number;
    contamination: number;
    annotate: number;
    total: number;
  };
}

/**
 * Persistent handle to a completed plate run whose compact Pass-1 evidence blobs remain stored
 * (in OPFS, tempdir, or memory) for instant Pass-2 re-calling without re-streaming FASTQs.
 */
export interface PlateSession {
  readonly result: PlateResult;
  /** Re-run Pass 2 (`call` + optional `contamination` + `annotate`) directly from stored Pass-1 blobs. */
  recall(options: RecallOptions): Promise<PlateResult>;
  /** Release stored Pass-1 scratch blobs for this session. */
  dispose(): Promise<void>;
}

/** Pluggable scratch store for compact zlib-compressed per-sample Pass-1 evidence blobs (~0.4 MB/sample). */
export interface EvidenceStore {
  write(sample: string, bytes: Uint8Array): Promise<void>;
  read(sample: string): Promise<Uint8Array>;
  remove(sample: string): Promise<void>;
  clear(): Promise<void>;
}

export interface TwainRunner {
  runPlate(options: PlateRunOptions): Promise<PlateSession>;
  terminate(): void;
}
