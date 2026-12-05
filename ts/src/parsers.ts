import type {
  AlleleRow,
  CallRecord,
  CollapsedAlleleRow,
  ContamMatchRecord,
  DemuxSummary,
  FlagRecord,
  ReadCountByStageRow,
  SampleQcRecord,
  SraBlobChecksum,
  SraErrorCode,
  SraMeta,
  SraSummary,
} from "./types.js";

/**
 * Extracts `sampleID` from a FASTQ filename using the exact mad4hatter v1.0 rule
 * (strip `_R1` or `_R2` and everything after it from the basename).
 */
export function sampleIdFromFilename(filename: string): string | null {
  const base = filename.split(/[/\\]/).pop() ?? filename;
  const idx = base.search(/_R[12](?:[._]|$)/);
  if (idx <= 0) return null;
  return base.slice(0, idx);
}

export function pairFastqFiles(files: Iterable<File>): Array<{ sample: string; r1: File; r2: File }> {
  const map = new Map<string, { sample: string; r1?: File; r2?: File }>();
  for (const file of files) {
    const sample = sampleIdFromFilename(file.name);
    if (!sample) continue;
    const entry = map.get(sample) ?? { sample };
    if (/_R1(?:[._]|$)/.test(file.name)) entry.r1 = file;
    else if (/_R2(?:[._]|$)/.test(file.name)) entry.r2 = file;
    map.set(sample, entry);
  }
  const paired: Array<{ sample: string; r1: File; r2: File }> = [];
  for (const entry of map.values()) {
    if (entry.r1 && entry.r2) {
      paired.push({ sample: entry.sample, r1: entry.r1, r2: entry.r2 });
    }
  }
  paired.sort((a, b) => a.sample.localeCompare(b.sample));
  return paired;
}

/**
 * Ensures `amplicon_info.tsv` has a `pool` column (required by `twain annotate` when joining
 * pool names into `allele_data.txt`).
 */
export function ensurePoolColumn(ampliconInfoTsv: string, defaultPool = "panel"): string {
  const trimmed = ampliconInfoTsv.trimEnd();
  if (!trimmed) return ampliconInfoTsv;
  const lines = trimmed.split(/\r?\n/);
  const header = (lines[0] ?? "").split(/\s+/);
  if (header.includes("pool")) return ampliconInfoTsv;
  return lines.map((line, i) => (i === 0 ? `${line}\tpool` : `${line}\t${defaultPool}`)).join("\n") + "\n";
}

export function parseDensities(tsv: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of tsv.split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const cols = line.split("\t");
    const sample = cols[0];
    const val = Number(cols[1]);
    if (sample && Number.isFinite(val) && val > 0) {
      out.set(sample, val);
    }
  }
  return out;
}

function parseOptionalNumber(raw: string | undefined): number | null {
  if (!raw || raw === "NA" || raw === "major") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function dataLines(tsv: string): string[] {
  return tsv
    .split(/\r?\n/)
    .filter((l) => l.length > 0 && !l.startsWith("#"))
    .slice(1);
}

export function parseCallsTsv(tsv: string): CallRecord[] {
  const out: CallRecord[] = [];
  for (const line of dataLines(tsv)) {
    const c = line.split("\t");
    if (c.length < 16) continue;
    const flagsRaw = c[15] ?? "";
    out.push({
      sample: c[0] ?? "",
      locus: c[1] ?? "",
      asv: c[2] ?? "",
      reads: Number(c[3]),
      share: Number(c[4]),
      log10Tail: parseOptionalNumber(c[5]),
      log10Odds: Number(c[6]),
      needsPrior: c[7] === "true",
      expectedTemplates: parseOptionalNumber(c[8]),
      chimeraScore: Number(c[9]),
      stutterRate: Number(c[10]),
      damageDelta: Number(c[11]),
      singleReadRatio: Number(c[12]),
      crosstalkP: parseOptionalNumber(c[13]),
      plateMatchFrac: parseOptionalNumber(c[14]),
      flags: flagsRaw ? flagsRaw.split(";") : [],
    });
  }
  return out;
}

export function parseSamplesTsv(tsv: string): SampleQcRecord[] {
  const out: SampleQcRecord[] = [];
  for (const line of dataLines(tsv)) {
    const c = line.split("\t");
    if (c.length < 7) continue;
    out.push({
      sample: c[0] ?? "",
      pairs: Number(c[1]),
      lociCalled: Number(c[2]),
      priorGenomes: parseOptionalNumber(c[3]),
      genomes: Number(c[4]),
      damage: Number(c[5]),
      detectionShare: Number(c[6]),
    });
  }
  return out;
}

export function parseFlagsTsv(tsv: string): FlagRecord[] {
  const out: FlagRecord[] = [];
  for (const line of dataLines(tsv)) {
    const c = line.split("\t");
    if (c.length < 5) continue;
    out.push({
      sample: c[0] ?? "",
      locus: c[1] ?? "",
      asv: c[2] ?? "",
      reads: Number(c[3]),
      flag: c[4] ?? "",
    });
  }
  return out;
}

export function parseContaminationTsv(tsv: string): ContamMatchRecord[] {
  const out: ContamMatchRecord[] = [];
  for (const line of dataLines(tsv)) {
    const c = line.split("\t");
    if (c.length < 1) continue;
    out.push({
      sample: c[0] ?? "",
      bestMatch: c[1] ? c[1] : null,
      matchFraction: parseOptionalNumber(c[2]),
      informativeLoci: parseOptionalNumber(c[3]),
    });
  }
  return out;
}

export function parseAlleleDataTsv(tsv: string): AlleleRow[] {
  const out: AlleleRow[] = [];
  for (const line of dataLines(tsv)) {
    const c = line.split("\t");
    if (c.length < 8) continue;
    out.push({
      sampleName: c[0] ?? "",
      targetName: c[1] ?? "",
      asv: c[2] ?? "",
      pseudocigarUnmasked: c[3] ?? "",
      asvMasked: c[4] ?? "",
      pseudocigarMasked: c[5] ?? "",
      reads: Number(c[6]),
      pool: c[7] ?? "NA",
    });
  }
  return out;
}

export function parseCollapsedAlleleDataTsv(tsv: string): CollapsedAlleleRow[] {
  const out: CollapsedAlleleRow[] = [];
  for (const line of dataLines(tsv)) {
    const c = line.split("\t");
    if (c.length < 6) continue;
    out.push({
      sampleName: c[0] ?? "",
      targetName: c[1] ?? "",
      asvMasked: c[2] ?? "",
      pseudocigarMasked: c[3] ?? "",
      reads: Number(c[4]),
      pool: c[5] ?? "NA",
    });
  }
  return out;
}

const DEMUX_COUNTERS = [
  ["input_pairs", "inputPairs"],
  ["dropped_no_fwd_primer", "droppedNoFwdPrimer"],
  ["dropped_no_rev_primer", "droppedNoRevPrimer"],
  ["dropped_mismatched_primers", "droppedMismatchedPrimers"],
  ["dropped_ambiguous_primer", "droppedAmbiguousPrimer"],
  ["dropped_primer_dimer", "droppedPrimerDimer"],
  ["demuxed_pairs", "demuxedPairs"],
  ["trimmed_readthrough", "trimmedReadthrough"],
  ["dropped_short", "droppedShort"],
  ["dropped_phix", "droppedPhix"],
  ["filtered_pairs", "filteredPairs"],
  ["loci_with_reads", "lociWithReads"],
  ["haplotypes", "haplotypes"],
  ["pairs_in", "pairsIn"],
  ["pairs_merged", "pairsMerged"],
  ["pairs_joined", "pairsJoined"],
  ["pairs_dropped_short", "pairsDroppedShort"],
  ["pairs_dropped_overlap", "pairsDroppedOverlap"],
  ["pairs_dropped_n", "pairsDroppedN"],
  ["pairs_dropped_ee", "pairsDroppedEe"],
  ["evidence_bytes", "evidenceBytes"],
] as const satisfies ReadonlyArray<readonly [string, keyof DemuxSummary]>;

type DemuxCounterKey = (typeof DEMUX_COUNTERS)[number][1];

function optionalString(raw: Record<string, unknown>, key: string): string | null {
  const v = raw[key];
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") throw new Error(`demux summary ${key} is not a string`);
  return v;
}

function requiredBoolean(raw: Record<string, unknown>, key: string): boolean {
  const v = raw[key];
  if (typeof v !== "boolean") throw new Error(`demux summary missing ${key}`);
  return v;
}

/**
 * Parses the WASM demux `summary_json` into a typed `DemuxSummary`. Every numeric counter is
 * required; a missing or non-finite counter throws `Error("demux summary missing <key>")`.
 * This is the only demux-summary parser; the direct and browser runners both use it.
 */
export function parseDemuxSummary(sample: string, json: string): DemuxSummary {
  const parsed: unknown = JSON.parse(json);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("demux summary is not a JSON object");
  }
  const raw = parsed as Record<string, unknown>;
  const counters = {} as Record<DemuxCounterKey, number>;
  for (const [key, field] of DEMUX_COUNTERS) {
    const v = raw[key];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(`demux summary missing ${key}`);
    }
    counters[field] = v;
  }
  const chemistrySource = raw["chemistry_source"];
  if (typeof chemistrySource !== "string") throw new Error("demux summary missing chemistry_source");
  const sra = raw["sra"] === undefined ? undefined : parseSraSummary(raw["sra"]);
  return {
    sample,
    ...counters,
    nextseqUsed: requiredBoolean(raw, "nextseq_used"),
    chemistrySource,
    instrumentId: optionalString(raw, "instrument_id"),
    platform: optionalString(raw, "platform"),
    flowcellId: optionalString(raw, "flowcell_id"),
    sequencingRun: optionalString(raw, "sequencing_run"),
    multipleRunsInFile: requiredBoolean(raw, "multiple_runs_in_file"),
    ...(sra ? { sra } : {}),
  };
}

const SRA_ERROR_CODES: readonly SraErrorCode[] = [
  "not-sra",
  "aligned",
  "no-quality",
  "single-end",
  "unsupported-layout",
  "unsupported-codec",
  "corrupt",
  "io",
];
// Canonical list: Rust `BlobChecksum` (`src/sra/mod.rs`); `web/src/lib/demuxSummary.ts` keeps its own copy.
const SRA_BLOB_CHECKSUMS: readonly SraBlobChecksum[] = ["none", "crc32", "md5", "mixed"];

/**
 * The code of a WASM `SraUnsupportedError` (`demux_sra_stream`, `probe_sra_meta`), or `null` for
 * any other error. Every code means "read this run some other way" (ENA FASTQ).
 */
export function sraErrorCode(err: unknown): SraErrorCode | null {
  if (!(err instanceof Error) || err.name !== "SraUnsupportedError") return null;
  const code = err.message.slice(0, Math.max(0, err.message.indexOf(":")));
  return (SRA_ERROR_CODES as readonly string[]).includes(code) ? (code as SraErrorCode) : null;
}

function sraObject(v: unknown, what: string): Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error(`${what} is not a JSON object`);
  return v as Record<string, unknown>;
}

function sraField<T>(raw: Record<string, unknown>, key: string, what: string, ok: (v: unknown) => boolean): T {
  const v = raw[key];
  if (!ok(v)) throw new Error(`${what} missing ${key}`);
  return v as T;
}

const isCount = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isString = (v: unknown) => typeof v === "string";
const isOneOf = (values: readonly string[]) => (v: unknown) => typeof v === "string" && values.includes(v);

function parseSraSummary(v: unknown): SraSummary {
  const what = "demux summary sra";
  const raw = sraObject(v, what);
  return {
    spots: sraField(raw, "spots", what, isCount),
    schema: sraField(raw, "schema", what, isString),
    qualityColumn: sraField(raw, "quality_column", what, isString),
    blobChecksum: sraField(raw, "blob_checksum", what, isOneOf(SRA_BLOB_CHECKSUMS)),
    blobsVerified: sraField(raw, "blobs_verified", what, isCount),
  };
}

/** Parses `probe_sra_meta`'s JSON into a typed `SraMeta`. */
export function parseSraMeta(json: string): SraMeta {
  const what = "SRA meta";
  const raw = sraObject(JSON.parse(json), what);
  const lengths = raw["read_lengths"];
  if (lengths !== null && !(Array.isArray(lengths) && lengths.every(isCount))) {
    throw new Error(`${what} missing read_lengths`);
  }
  return {
    layout: sraField(raw, "layout", what, isOneOf(["database", "table"])),
    schema: sraField(raw, "schema", what, isString),
    spotCount: sraField(raw, "spot_count", what, isCount),
    firstRowId: sraField(raw, "first_row_id", what, Number.isSafeInteger),
    readLengths: lengths as number[] | null,
    qualityColumn: sraField(raw, "quality_column", what, isString),
    spotDescriptor: sraField(raw, "spot_descriptor", what, isOneOf(["static", "per-row"])),
    readFilter: sraField(raw, "read_filter", what, isOneOf(["none", "static", "per-row"])),
    blobChecksum: sraField(raw, "blob_checksum", what, isOneOf(SRA_BLOB_CHECKSUMS)),
  };
}

/**
 * Builds per-sample read counts across stages (input → demuxed → filtered → kept → called) from a plate run's
 * demux summaries and `calls.tsv`, ready to map into PMO `read_counts_by_stage`.
 */
export function buildReadCountsByStage(
  demuxSummaries: readonly DemuxSummary[],
  callsTsv: string
): ReadCountByStageRow[] {
  const calledBySample = new Map<string, number>();
  for (const row of parseCallsTsv(callsTsv)) {
    calledBySample.set(row.sample, (calledBySample.get(row.sample) ?? 0) + row.reads);
  }
  return demuxSummaries.map((d) => ({
    sample: d.sample,
    inputPairs: d.inputPairs,
    demuxedPairs: d.demuxedPairs,
    filteredPairs: d.filteredPairs,
    keptPairs: d.pairsMerged + d.pairsJoined,
    calledPairs: calledBySample.get(d.sample) ?? 0,
  }));
}
