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
  /** The library (sheet sample ID, else the sample ID): lane splits of one library share it. */
  library?: string;
  /** The flowcell or sequencing run, when known. */
  runKey?: string;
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

interface IndexedSample {
  sample: string;
  /** The library: the sheet's own sample ID, shared by the lane splits of one library. */
  library: string;
  /** The flowcell or sequencing run, when known; samples on different runs never share an index. */
  runKey?: string;
  i7?: string;
  i5?: string;
}

/**
 * The run bucket index sharing is compared within. A sample whose flowcell is unknown is only
 * compared with other unknown-flowcell samples (never with one on a known flowcell), so a run with
 * no flowcell information compares every sample. `groupBy`/`partners` and `sharedIndexBetween`
 * both use this, so the partner lists and the pairwise check always agree.
 */
const runBucket = (r: { runKey?: string }): string => r.runKey ?? "";

/** Index sequence -> samples, within one run bucket (see `runBucket`). */
function groupBy(entries: IndexedSample[], seqOf: (r: IndexedSample) => string | undefined): Map<string, IndexedSample[]> {
  const groups = new Map<string, IndexedSample[]>();
  for (const r of entries) {
    const seq = seqOf(r);
    if (!seq) continue;
    const key = `${runBucket(r)}\u0000${seq}`;
    const g = groups.get(key);
    if (g) g.push(r);
    else groups.set(key, [r]);
  }
  return groups;
}

/** Other libraries on the same run with the same index (lane splits of one library aren't partners). */
function partners(groups: Map<string, IndexedSample[]>, seq: string | undefined, self: IndexedSample): string[] {
  if (!seq) return [];
  return (groups.get(`${runBucket(self)}\u0000${seq}`) ?? [])
    .filter((r) => r.library !== self.library)
    .map((r) => r.sample)
    .sort(naturalCompare);
}

/**
 * Builds per-sample shared-i7/shared-i5 partners and run-level counts from `sampleMeta`.
 * Sequences are compared exactly after trimming and uppercasing. Samples with the same sheet sample
 * ID (one library split across lanes, `_L001`..`_L004`) never count as sharing an index, and when
 * `runOf` names a sample's flowcell or sequencing run, only samples on the same run are compared.
 */
export function buildIndexContext(
  sampleMeta: Record<string, SampleMeta> | undefined,
  runOf: (sample: string) => string | null | undefined = () => undefined
): IndexContext {
  const indexed: Array<IndexedSample & { m: SampleMeta }> = Object.entries(sampleMeta ?? {})
    .map(([sample, m]) => {
      const runKey = runOf(sample) ?? undefined;
      return {
        sample,
        m,
        library: m.sheetSampleId?.trim() || sample,
        ...(runKey ? { runKey } : {}),
        i7: normalizeIndex(m.i7),
        i5: normalizeIndex(m.i5),
      };
    })
    .filter((r) => r.i7 || r.i5);

  const byI7 = groupBy(indexed, (r) => r.i7);
  const byI5 = groupBy(indexed, (r) => r.i5);

  const samples = new Map<string, SampleIndexInfo>();
  for (const r of indexed) {
    samples.set(r.sample, {
      i7: r.i7,
      i5: r.i5,
      i7Id: r.m.i7Id,
      i5Id: r.m.i5Id,
      sharesI7With: partners(byI7, r.i7, r),
      sharesI5With: partners(byI5, r.i5, r),
      library: r.library,
      ...(r.runKey ? { runKey: r.runKey } : {}),
    });
  }

  const countShared = (groups: Map<string, IndexedSample[]>) =>
    [...groups.values()].filter((g) => new Set(g.map((r) => r.library)).size > 1).length;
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

/** A run record's per-sample flowcell (else sequencing run), for `buildIndexContext`'s `runOf`. */
export function flowcellOf(
  demuxSummaries: ReadonlyArray<{ sample: string; flowcell_id?: string | null; sequencing_run?: string | null }> | undefined
): (sample: string) => string | undefined {
  const bySample = new Map((demuxSummaries ?? []).map((d) => [d.sample, d.flowcell_id || d.sequencing_run || undefined]));
  return (sample) => bySample.get(sample);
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
  // One library on several lanes, or two different run buckets: neither is index sharing.
  if (ia.library !== undefined && ia.library === ib.library) return null;
  if (runBucket(ia) !== runBucket(ib)) return null;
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
