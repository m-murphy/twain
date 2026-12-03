/**
 * The single staging entry point for FASTQ source tabs. A tab hands New Run either loose files
 * (paired by name) or explicit pairs (from a manifest or accession list), never both shapes of
 * logic of its own.
 */
import { detectRoleFromName, matchFastqInputs, type FastqMatchResult } from "../lib/fastqMatch";
import { fastqInputSize, type ChemistryHint, type FastqInput, type MatchedFastqPair } from "../types";

/** A pair a source already knows (it bypasses filename-based pairing). */
export interface ExplicitFastqPair {
  sample: string;
  r1: FastqInput;
  r2: FastqInput;
  chemistryHint?: ChemistryHint;
}

export interface StagePayload {
  /** Loose files, paired by `*_R1` / `*_R2` name rules. */
  files?: readonly FastqInput[];
  /** Explicit pairs, staged as given. */
  pairs?: readonly ExplicitFastqPair[];
  suggestedRunName?: string;
  /** Short label for the staged-summary pill, e.g. "BaseSpace". */
  sourceLabel: string;
  /** Non-secret per-source hints for input-source provenance. */
  inputSourceHints?: Record<string, string>;
}

const DEFAULT_NEGATIVE_PATTERNS = ["neg", "blank", "water", "ntc"];

export function matchStagePayload(
  payload: StagePayload,
  negativePatterns: string[] = DEFAULT_NEGATIVE_PATTERNS
): FastqMatchResult {
  const byName = matchFastqInputs(payload.files ?? [], negativePatterns);
  const explicit: MatchedFastqPair[] = (payload.pairs ?? []).map((p) => {
    const det = detectRoleFromName(p.sample, negativePatterns);
    const pair: MatchedFastqPair = {
      sample: p.sample,
      r1: p.r1,
      r2: p.r2,
      totalBytes: fastqInputSize(p.r1) + fastqInputSize(p.r2),
      detectedRole: det.role,
    };
    if (det.strain) pair.detectedStrain = det.strain;
    if (p.chemistryHint) pair.chemistryHint = p.chemistryHint;
    return pair;
  });
  const explicitSamples = new Set(explicit.map((p) => p.sample));
  const pairs = [...explicit, ...byName.pairs.filter((p) => !explicitSamples.has(p.sample))];
  return {
    pairs,
    orphans: byName.orphans,
    ignored: byName.ignored,
    totalBytes: pairs.reduce((acc, p) => acc + p.totalBytes, 0),
    negCount: pairs.filter((p) => p.detectedRole === "neg").length,
    posCount: pairs.filter((p) => p.detectedRole === "pos").length,
  };
}
