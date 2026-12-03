import { naturalCompare } from "./qc";
import type { SampleMeta } from "../types";

/** One sample's index pair and the other samples that share each index. */
export interface SampleIndexInfo {
  i7?: string;
  i5?: string;
  i7Id?: string;
  i5Id?: string;
  /** Other samples with the same i7 sequence, naturally sorted. */
  sharesI7With: string[];
  /** Other samples with the same i5 sequence (as written, never reverse-complemented). */
  sharesI5With: string[];
}

/**
 * Shared-index context for a run, derived from its sample sheet. Index sharing is context for
 * the analyst (possible index hopping), never QC evidence.
 */
export interface IndexContext {
  /** True when at least one sample has an i7 or i5. */
  hasIndexes: boolean;
  /** Per-sample index info, keyed by sample ID. Only samples with an i7 or i5 appear. */
  samples: Map<string, SampleIndexInfo>;
  /** Number of distinct i7 sequences used by more than one sample. */
  sharedI7Groups: number;
  /** Number of distinct i5 sequences used by more than one sample. */
  sharedI5Groups: number;
  /** Every indexed sample has both an i7 and an i5, and no i7 or i5 is shared. */
  uniqueDualIndexed: boolean;
}

function normalizeIndex(seq: string | undefined): string | undefined {
  const s = seq?.trim().toUpperCase();
  return s ? s : undefined;
}

function groupBy(entries: [string, string | undefined][]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const [sample, seq] of entries) {
    if (!seq) continue;
    const g = groups.get(seq);
    if (g) g.push(sample);
    else groups.set(seq, [sample]);
  }
  return groups;
}

function partners(groups: Map<string, string[]>, seq: string | undefined, self: string): string[] {
  if (!seq) return [];
  return (groups.get(seq) ?? []).filter((s) => s !== self).sort(naturalCompare);
}

/**
 * Builds per-sample shared-i7/shared-i5 partners and run-level counts from `sampleMeta`.
 * Sequences are compared exactly after trimming and uppercasing.
 */
export function buildIndexContext(
  sampleMeta: Record<string, SampleMeta> | undefined
): IndexContext {
  const indexed = Object.entries(sampleMeta ?? {})
    .map(([sample, m]) => ({ sample, m, i7: normalizeIndex(m.i7), i5: normalizeIndex(m.i5) }))
    .filter((r) => r.i7 || r.i5);

  const byI7 = groupBy(indexed.map((r) => [r.sample, r.i7]));
  const byI5 = groupBy(indexed.map((r) => [r.sample, r.i5]));

  const samples = new Map<string, SampleIndexInfo>();
  for (const { sample, m, i7, i5 } of indexed) {
    samples.set(sample, {
      i7,
      i5,
      i7Id: m.i7Id,
      i5Id: m.i5Id,
      sharesI7With: partners(byI7, i7, sample),
      sharesI5With: partners(byI5, i5, sample),
    });
  }

  const countShared = (groups: Map<string, string[]>) =>
    [...groups.values()].filter((g) => g.length > 1).length;
  const sharedI7Groups = countShared(byI7);
  const sharedI5Groups = countShared(byI5);
  const hasIndexes = indexed.length > 0;

  return {
    hasIndexes,
    samples,
    sharedI7Groups,
    sharedI5Groups,
    uniqueDualIndexed:
      hasIndexes &&
      indexed.every((r) => r.i7 && r.i5) &&
      sharedI7Groups === 0 &&
      sharedI5Groups === 0,
  };
}

/** Index sequences two samples have in common. */
export interface SharedIndex {
  i7?: string;
  i5?: string;
}

/**
 * The i7 and/or i5 that samples `a` and `b` share, or null when they share neither (or either
 * sample has no index, or `a === b`). Used to annotate contamination and plate-match events.
 */
export function sharedIndexBetween(ctx: IndexContext, a: string, b: string): SharedIndex | null {
  if (a === b) return null;
  const ia = ctx.samples.get(a);
  const ib = ctx.samples.get(b);
  if (!ia || !ib) return null;
  const shared: SharedIndex = {};
  if (ia.i7 && ia.i7 === ib.i7) shared.i7 = ia.i7;
  if (ia.i5 && ia.i5 === ib.i5) shared.i5 = ia.i5;
  return shared.i7 || shared.i5 ? shared : null;
}

/** Column names appended to the samples-table export, matching `indexExportCells`. */
export const INDEX_EXPORT_COLUMNS = ["i7", "i5", "shared_i7_with", "shared_i5_with"] as const;

/** Export cells for `INDEX_EXPORT_COLUMNS`; all empty when the sample has no index. */
export function indexExportCells(ctx: IndexContext, sample: string): string[] {
  const info = ctx.samples.get(sample);
  return [
    info?.i7 ?? "",
    info?.i5 ?? "",
    (info?.sharesI7With ?? []).join(";"),
    (info?.sharesI5With ?? []).join(";"),
  ];
}
