/**
 * Pure normalisers shared by stored run records (`db.ts`) and run checkpoints
 * (`checkpointFormat.ts`). Nothing here touches IndexedDB.
 */
import type { DemuxSummary, FunnelTotals, RunRecord, SampleSheetSourceRef } from "../types";

export function finiteNum(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/**
 * Normalizes `FunnelTotals` from older runs stored in IndexedDB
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
 * Normalizes a persisted `DemuxSummary` so runs saved before the native-demux §C9 schema
 * continue to render, export, and re-call without `undefined` / `NaN` errors.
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
  };
}

export function normalizeSampleSheetSources(raw: unknown): SampleSheetSourceRef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter(
    (s): s is SampleSheetSourceRef =>
      Boolean(s) &&
      typeof s === "object" &&
      typeof (s as SampleSheetSourceRef).kind === "string" &&
      typeof (s as SampleSheetSourceRef).label === "string"
  ).map((s) => ({ ...s, rowsMatched: finiteNum(s.rowsMatched) }));
}


/** Keeps well-formed `{ sample, error }` entries; anything that isn't a list becomes absent. */
export function normalizeFailedSamples(raw: unknown): NonNullable<RunRecord["failedSamples"]> | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((f) => {
    if (!f || typeof f !== "object") return [];
    const { sample, error, retryable } = f as Record<string, unknown>;
    if (typeof sample !== "string" || typeof error !== "string") return [];
    return [retryable === true ? { sample, error, retryable: true } : { sample, error }];
  });
}

