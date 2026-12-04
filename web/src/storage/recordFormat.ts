/**
 * Pure normalisers shared by stored run records (`db.ts`) and run checkpoints
 * (`checkpointFormat.ts`). Nothing here touches IndexedDB.
 */
import type { RunRecord, SampleSheetSourceRef } from "../types";
export { normalizeDemuxSummary, normalizeFunnelTotals } from "../lib/demuxSummary";

export function finiteNum(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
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

