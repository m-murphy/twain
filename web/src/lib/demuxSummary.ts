import type { DemuxSummary, FunnelTotals, SraBlobChecksum, SraDemuxSummary } from "../types";

function finiteNum(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/**
 * Normalizes `FunnelTotals` from older runs stored in IndexedDB or exported manifests
 * (`{ input, merged, dimers, primerOrTrim, filterDrops, unmerged }` or the 6-stage schema)
 * into the current 7-stage schema.
 */
export function normalizeFunnelTotals(raw: unknown): FunnelTotals {
  const f = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    input: finiteNum(f.input),
    kept: finiteNum(f.kept, finiteNum(f.merged)),
    noPrimer: finiteNum(f.noPrimer, finiteNum(f.primerOrTrim)),
    primerDimers: finiteNum(f.primerDimers, finiteNum(f.dimers)),
    primerMismatch: finiteNum(f.primerMismatch),
    shortOrPhix: finiteNum(f.shortOrPhix),
    lowQuality: finiteNum(f.lowQuality, finiteNum(f.filterDrops)),
    unmerged: finiteNum(f.unmerged),
  };
}

/**
 * Normalizes a persisted `DemuxSummary` so runs saved before the native-demux summary schema
 * or before `dropped_primer_dimer` continue to render, export, and re-call without
 * `undefined` / `NaN` errors.
 */
export function normalizeDemuxSummary(raw: unknown): DemuxSummary {
  const d = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const filteredPairs = finiteNum(d.filtered_pairs);
  return {
    sample: typeof d.sample === "string" ? d.sample : "",
    input_pairs: finiteNum(d.input_pairs),
    dropped_no_fwd_primer: finiteNum(d.dropped_no_fwd_primer),
    dropped_no_rev_primer: finiteNum(d.dropped_no_rev_primer),
    dropped_mismatched_primers: finiteNum(d.dropped_mismatched_primers),
    dropped_ambiguous_primer: finiteNum(d.dropped_ambiguous_primer),
    dropped_primer_dimer: finiteNum(d.dropped_primer_dimer, finiteNum(d.dropped_dimer)),
    demuxed_pairs: finiteNum(d.demuxed_pairs, finiteNum(d.amplicon_pairs, filteredPairs)),
    trimmed_readthrough: finiteNum(d.trimmed_readthrough),
    dropped_short: finiteNum(
      d.dropped_short,
      finiteNum(d.dropped_short_after_trim) + finiteNum(d.filter_dropped_short)
    ),
    dropped_phix: finiteNum(d.dropped_phix, finiteNum(d.filter_dropped_phix)),
    filtered_pairs: filteredPairs,
    loci_with_reads: finiteNum(d.loci_with_reads),
    haplotypes: finiteNum(d.haplotypes),
    pairs_in: finiteNum(d.pairs_in, filteredPairs),
    pairs_merged: finiteNum(d.pairs_merged, finiteNum(d.merged_pairs)),
    pairs_joined: finiteNum(d.pairs_joined),
    pairs_dropped_short: finiteNum(d.pairs_dropped_short),
    pairs_dropped_overlap: finiteNum(d.pairs_dropped_overlap, finiteNum(d.dropped_pairs)),
    pairs_dropped_n: finiteNum(d.pairs_dropped_n, finiteNum(d.filter_dropped_n)),
    pairs_dropped_ee: finiteNum(d.pairs_dropped_ee, finiteNum(d.filter_dropped_ee)),
    evidence_bytes: finiteNum(d.evidence_bytes),
    nextseq_used: Boolean(d.nextseq_used),
    chemistry_source: typeof d.chemistry_source === "string" ? d.chemistry_source : "legacy",
    instrument_id: typeof d.instrument_id === "string" ? d.instrument_id : null,
    platform: typeof d.platform === "string" ? d.platform : null,
    flowcell_id: typeof d.flowcell_id === "string" ? d.flowcell_id : null,
    sequencing_run: typeof d.sequencing_run === "string" ? d.sequencing_run : null,
    multiple_runs_in_file: Boolean(d.multiple_runs_in_file),
    ...sraOf(d.sra),
  };
}

// Canonical list: Rust `BlobChecksum` (`src/sra/mod.rs`); `ts/src/parsers.ts` keeps its own copy.
const SRA_BLOB_CHECKSUMS: ReadonlySet<unknown> = new Set<SraBlobChecksum>(["none", "crc32", "md5", "mixed"]);

/** A `.sra` blob-checksum kind as the reader reports it (summary `sra.blob_checksum`, checkpoint `container`). */
export const isSraBlobChecksum = (v: unknown): v is SraBlobChecksum => SRA_BLOB_CHECKSUMS.has(v);

/** A non-negative safe integer (byte, spot and blob counts). */
export const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Checks a `.sra` summary object; the error names the offending key. */
function checkSra(raw: unknown): SraDemuxSummary | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "sra";
  const r = raw as Record<string, unknown>;
  if (!isCount(r.spots)) return "sra.spots";
  if (typeof r.schema !== "string") return "sra.schema";
  if (typeof r.quality_column !== "string") return "sra.quality_column";
  if (!isSraBlobChecksum(r.blob_checksum)) return "sra.blob_checksum";
  if (!isCount(r.blobs_verified)) return "sra.blobs_verified";
  return {
    spots: r.spots,
    schema: r.schema,
    quality_column: r.quality_column,
    blob_checksum: r.blob_checksum,
    blobs_verified: r.blobs_verified,
  };
}

/** A stored summary's `sra` object when well-formed (absent otherwise). */
function sraOf(raw: unknown): { sra?: SraDemuxSummary } {
  const sra = raw === undefined ? null : checkSra(raw);
  return sra && typeof sra === "object" ? { sra } : {};
}

type CounterKey = {
  [K in keyof DemuxSummary]-?: DemuxSummary[K] extends number ? K : never;
}[keyof DemuxSummary];
type NullableStringKey = "instrument_id" | "platform" | "flowcell_id" | "sequencing_run";

/** Demux summary counter keys, in WASM emission order. */
const COUNTER_KEYS = [
  "input_pairs",
  "dropped_no_fwd_primer",
  "dropped_no_rev_primer",
  "dropped_mismatched_primers",
  "dropped_ambiguous_primer",
  "dropped_primer_dimer",
  "demuxed_pairs",
  "trimmed_readthrough",
  "dropped_short",
  "dropped_phix",
  "filtered_pairs",
  "loci_with_reads",
  "haplotypes",
  "pairs_in",
  "pairs_merged",
  "pairs_joined",
  "pairs_dropped_short",
  "pairs_dropped_overlap",
  "pairs_dropped_n",
  "pairs_dropped_ee",
  "evidence_bytes",
] as const satisfies readonly CounterKey[];

const NULLABLE_STRING_KEYS = [
  "instrument_id",
  "platform",
  "flowcell_id",
  "sequencing_run",
] as const satisfies readonly NullableStringKey[];

/**
 * Parse and validate the WASM demux summary JSON for one sample.
 * Local copy of the twain-ts logic (twain-web imports the WASM directly, not twain-ts).
 * Throws naming the sample and key when any field is missing or has the wrong type.
 */
export function parseDemuxSummary(sample: string, json: string): DemuxSummary {
  const raw: unknown = JSON.parse(json);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`demux summary for ${sample}: expected a JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  const fail = (key: string, want: string): never => {
    throw new Error(
      `demux summary for ${sample}: "${key}" must be ${want}, got ${JSON.stringify(obj[key])}`
    );
  };

  const counters = {} as Record<CounterKey, number>;
  for (const key of COUNTER_KEYS) {
    const v = obj[key];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) fail(key, "a non-negative integer");
    counters[key] = v as number;
  }
  const strings = {} as Record<NullableStringKey, string | null>;
  for (const key of NULLABLE_STRING_KEYS) {
    const v = obj[key];
    if (v !== null && typeof v !== "string") fail(key, "a string or null");
    strings[key] = v as string | null;
  }
  for (const key of ["nextseq_used", "multiple_runs_in_file"]) {
    if (typeof obj[key] !== "boolean") fail(key, "a boolean");
  }
  if (typeof obj.chemistry_source !== "string") fail("chemistry_source", "a string");
  let sra: SraDemuxSummary | undefined;
  if (obj.sra !== undefined) {
    const checked = checkSra(obj.sra);
    if (typeof checked === "string") {
      throw new Error(`demux summary for ${sample}: "${checked}" is malformed in ${JSON.stringify(obj.sra)}`);
    }
    sra = checked;
  }

  return {
    sample,
    ...counters,
    nextseq_used: obj.nextseq_used as boolean,
    chemistry_source: obj.chemistry_source as string,
    ...strings,
    multiple_runs_in_file: obj.multiple_runs_in_file as boolean,
    ...(sra ? { sra } : {}),
  };
}
