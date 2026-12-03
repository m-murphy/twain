import { sharedIndexBetween, type IndexContext, type SharedIndex } from "./indexContext";
import type { ContamSourceMatch, ParsedCallEntry } from "./qc";
import { DEFAULT_PLATE } from "./sampleSheetMerge";

/**
 * Shared-index annotations on contamination results. These only add context for the analyst
 * (possible index hopping); they never change QC status, thresholds, or flags.
 */

/** A contamination source match tagged with the i7/i5 it shares with the contaminated sample. */
export interface AnnotatedContamSource extends ContamSourceMatch {
  sharedIndex: SharedIndex | null;
}

/** Tags each of `target`'s contamination sources with any i7/i5 it shares with `target`. */
export function annotateContamSources(
  ctx: IndexContext,
  target: string,
  sources: readonly ContamSourceMatch[]
): AnnotatedContamSource[] {
  return sources.map((src) => ({ ...src, sharedIndex: sharedIndexBetween(ctx, target, src.sample) }));
}

/** The sample most often named by a sample's `matches_plate_sample(...)` flags. */
export interface PlateMatch {
  sample: string;
  /** Calls of the flagged sample carrying a `matches_plate_sample` flag naming `sample`. */
  flaggedCalls: number;
  /** Highest "% of loci" the flags report for `sample`. */
  pctOfLoci: number;
  sharedIndex: SharedIndex | null;
}

const PLATE_MATCH_RE = /^matches_plate_sample\((.*),\s*(\d+(?:\.\d+)?)% of loci\)$/;

/**
 * Best match among `sample`'s `matches_plate_sample(<other>, <pct>% of loci)` call flags: the
 * partner named on the most calls, ties broken by the higher loci share. Null when unflagged, or when
 * the run has no index metadata (the match is shown as index context only).
 */
export function bestPlateMatch(
  ctx: IndexContext,
  sample: string,
  calls: readonly ParsedCallEntry[]
): PlateMatch | null {
  if (!ctx.hasIndexes) return null;
  const byPartner = new Map<string, { flaggedCalls: number; pctOfLoci: number }>();
  for (const call of calls) {
    for (const flag of call.flags) {
      const m = PLATE_MATCH_RE.exec(flag.trim());
      if (!m) continue;
      const partner = m[1]!.trim();
      const pct = Number(m[2]);
      const entry = byPartner.get(partner);
      if (entry) {
        entry.flaggedCalls += 1;
        entry.pctOfLoci = Math.max(entry.pctOfLoci, pct);
      } else {
        byPartner.set(partner, { flaggedCalls: 1, pctOfLoci: pct });
      }
    }
  }
  let best: PlateMatch | null = null;
  for (const [partner, e] of byPartner) {
    if (
      !best ||
      e.flaggedCalls > best.flaggedCalls ||
      (e.flaggedCalls === best.flaggedCalls && e.pctOfLoci > best.pctOfLoci)
    ) {
      best = { sample: partner, ...e, sharedIndex: null };
    }
  }
  if (best) best.sharedIndex = sharedIndexBetween(ctx, sample, best.sample);
  return best;
}

/** Why a well lights up in the plate view's shared-index highlight mode. */
export interface PlateIndexHighlight {
  /** The i7/i5 it shares with the focus well, if any. */
  sharedIndex: SharedIndex | null;
  /** Physically adjacent (including diagonals) to the focus well on the same plate. */
  neighbour: boolean;
}

function parseWellPos(well: string | undefined): { row: number; col: number } | null {
  const m = /^([A-P])0*(\d{1,2})$/i.exec(well?.trim() ?? "");
  if (!m) return null;
  return { row: m[1]!.toUpperCase().charCodeAt(0) - 65, col: Number(m[2]) };
}

/**
 * Wells to light up around `focus`: those sharing an i7 or i5 with it (any plate) and its
 * physical neighbours on the same plate. Keyed by sample; the focus itself is excluded.
 */
export function plateIndexHighlight(
  ctx: IndexContext,
  focus: string | null,
  wells: readonly { sample: string; plate?: string; well?: string }[]
): Map<string, PlateIndexHighlight> {
  const out = new Map<string, PlateIndexHighlight>();
  if (!focus) return out;
  const focusWell = wells.find((w) => w.sample === focus);
  const focusPos = parseWellPos(focusWell?.well);
  const focusPlate = focusWell?.plate || DEFAULT_PLATE;
  for (const w of wells) {
    if (w.sample === focus) continue;
    const sharedIndex = sharedIndexBetween(ctx, focus, w.sample);
    const pos = parseWellPos(w.well);
    const neighbour =
      !!focusPos &&
      !!pos &&
      (w.plate || DEFAULT_PLATE) === focusPlate &&
      Math.abs(pos.row - focusPos.row) <= 1 &&
      Math.abs(pos.col - focusPos.col) <= 1;
    if (sharedIndex || neighbour) out.set(w.sample, { sharedIndex, neighbour });
  }
  return out;
}

/** "shares i7 ATTACTCG: possible index hopping" (or both indexes, joined with "and"). */
export function sharedIndexLabel(shared: SharedIndex): string {
  const parts: string[] = [];
  if (shared.i7) parts.push(`i7 ${shared.i7}`);
  if (shared.i5) parts.push(`i5 ${shared.i5}`);
  return `shares ${parts.join(" and ")}: possible index hopping`;
}

/** Run-level index note for the QC summary. */
export interface RunIndexNote {
  /** True when some i7 or i5 is used by more than one sample. */
  shared: boolean;
  text: string;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Run-level note on index sharing, or null when the sample sheet carries no indexes. */
export function runIndexNote(ctx: IndexContext): RunIndexNote | null {
  if (!ctx.hasIndexes) return null;
  if (ctx.sharedI7Groups > 0 || ctx.sharedI5Groups > 0) {
    const groups = [
      ctx.sharedI7Groups > 0 ? plural(ctx.sharedI7Groups, "shared i7 group") : "",
      ctx.sharedI5Groups > 0 ? plural(ctx.sharedI5Groups, "shared i5 group") : "",
    ].filter(Boolean);
    return {
      shared: true,
      text: `Non-unique dual indexes: ${groups.join(" and ")}. Contamination between samples that share an index may be index hopping.`,
    };
  }
  return {
    shared: false,
    text: ctx.uniqueDualIndexed
      ? "Unique dual indexes: no sample shares an i7 or i5."
      : "No sample shares an i7 or i5.",
  };
}
