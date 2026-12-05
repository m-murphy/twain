/** Synchronous chunked byte source for streaming FASTQ (or `.fastq.gz`) reads into WASM. */
export interface ChunkReader {
  /** Read up to `length` bytes starting at `offset`; return an empty `Uint8Array` at EOF. */
  readChunk(offset: number, length: number): Uint8Array;
  close?: () => void;
}

export type FastqSource = Blob | Uint8Array | ChunkReader;

export interface SampleFastqPair {
  sample: string;
  r1: FastqSource;
  r2: FastqSource;
  /** Optional qPCR parasite density (parasites/uL) for the sample's log-normal N prior. */
  density?: number;
}

export interface PanelFiles {
  ampliconInfoTsv: string;
  referenceFasta: string;
  trfMaskFasta?: string;
}

export type ChemistryMode = "auto" | "2colour" | "4colour";

export interface DemuxOptions {
  /** Per-file trimming chemistry. Default "auto" (detected from FASTQ header, Q-bins, poly-G). */
  chemistry?: ChemistryMode;
  /** Primer mismatches per primer: 0 = exact, integer >= 1 = count, 0 < x < 1 = rate. Default 1. */
  primerErrors?: number;
  quality?: number;
  minLen?: number;
  maxEe?: number;
  keepPhix?: boolean;
}

export interface CallOptions {
  log10p?: number;
  minShare?: number;
  minReads?: number;
  minParent?: number;
  pseudo?: number;
  phi?: number;
  /** Weight on `dbTsv` log10 prior odds (0 = neutral). Default: 1.0. */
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
  dbTsv?: string;
  /** Optional pinned `calibration.tsv` (skips `calibrate-run` when provided). */
  calibrationTsv?: string;
  demux?: DemuxOptions;
  call?: CallOptions;
  contamination?: boolean | ContamOptions;
  /** Run `annotate` to produce `allele_data.txt` / `allele_data_collapsed.txt`. Default: true. */
  annotate?: boolean | AnnotateOptions;
  onProgress?: (event: PlateProgressEvent) => void;
  signal?: AbortSignal;
}

export interface RecallOptions {
  dbTsv?: string | null;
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
  /** Present only when the sample was read from a `.sra` (`demux_sra_stream`). */
  sra?: SraSummary;
}

/**
 * Stable `SraUnsupportedError` codes: the prefix of the error message (`"<code>: ..."`). Canonical
 * list: `SraError::code` in `src/sra/error.rs`; `web/src/lib/sraTransport.ts` keeps its own copy.
 */
export type SraErrorCode =
  | "not-sra"
  | "aligned"
  | "no-quality"
  | "single-end"
  | "unsupported-layout"
  | "unsupported-codec"
  | "corrupt"
  | "io";

/** Which blob checksum the archive stores (`none` for 2025-era loads; `mixed` when columns disagree). */
export type SraBlobChecksum = "none" | "crc32" | "md5" | "mixed";

/** The `sra` object of a `.sra` sample's demux summary. */
export interface SraSummary {
  spots: number;
  /** `SEQUENCE` table schema with version, e.g. `NCBI:SRA:Illumina:tbl:phred:v2#2`. */
  schema: string;
  /** `ORIGINAL_QUALITY` or `QUALITY`. */
  qualityColumn: string;
  blobChecksum: SraBlobChecksum;
  /** Blobs whose checksum was verified while reading (0 when `blobChecksum` is `none`). */
  blobsVerified: number;
}

/** `probe_sra_meta`'s result (see `parseSraMeta`): what a readable `.sra` holds. */
export interface SraMeta {
  layout: "database" | "table";
  schema: string;
  spotCount: number;
  firstRowId: number;
  /** Biological read lengths when they are the same for every spot; `null` when stored per spot. */
  readLengths: number[] | null;
  qualityColumn: string;
  spotDescriptor: "static" | "per-row";
  readFilter: "none" | "static" | "per-row";
  blobChecksum: SraBlobChecksum;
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
