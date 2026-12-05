/**
 * The single staging entry point for FASTQ source tabs. A tab hands New Run loose files (paired by
 * name), explicit pairs (from a manifest or accession list), or both; the results are merged, so
 * no tab carries pairing logic of its own.
 */
import { detectRoleFromName, matchFastqInputs, type FastqMatchResult } from "../lib/fastqMatch";
import { containsSecret, isUrlWithQuery } from "../lib/secrets";
import { fastqInputSize, type ChemistryHint, type FastqInput, type MatchedFastqPair, type SampleRole } from "../types";

/** A pair a source already knows (it bypasses filename-based pairing). */
export interface ExplicitFastqPair {
  sample: string;
  r1: FastqInput;
  r2: FastqInput;
  chemistryHint?: ChemistryHint;
  /** Non-secret hints for this pair only (e.g. ENA's `read_count`), over the payload's. */
  inputSourceHints?: Record<string, string>;
  /** A role the source already knows (e.g. a curated control); wins over the name-based guess. */
  role?: SampleRole;
}

export interface StagePayload {
  /** Loose files, paired by `*_R1` / `*_R2` name rules. */
  files?: readonly FastqInput[];
  /** Explicit pairs, staged as given. */
  pairs?: readonly ExplicitFastqPair[];
  suggestedRunName?: string;
  /** A `PANEL_PRESETS` id to preselect; ignored when no embedded preset has that id. */
  suggestedPanelId?: string;
  /** Short label for the staged-summary pill, e.g. "BaseSpace". */
  sourceLabel: string;
  /** Non-secret per-source hints for input-source provenance. */
  inputSourceHints?: Record<string, string>;
  /**
   * The folder `files` came from, when the browser gave a directory handle (Chrome, Edge folder
   * picker or drop). A run over these files stores it so it can resume with one permission click.
   */
  directoryHandle?: FileSystemDirectoryHandle;
  /** Each staged file's path inside that folder, starting with the folder's name. */
  relativePaths?: ReadonlyMap<File, string>;
}

/** The hints minus any entry whose key or value looks like a credential or signed URL. */
function secretFreeHints(hints: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!hints) return undefined;
  const kept = Object.entries(hints).filter(
    ([k, v]) => typeof v === "string" && !containsSecret(k) && !containsSecret(v) && !isUrlWithQuery(v)
  );
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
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
      detectedRole: p.role ?? det.role,
    };
    if (det.strain && (p.role === undefined || p.role === det.role)) pair.detectedStrain = det.strain;
    if (p.chemistryHint) pair.chemistryHint = p.chemistryHint;
    const own = secretFreeHints(p.inputSourceHints);
    if (own) pair.inputSourceHints = own;
    return pair;
  });
  const explicitSamples = new Set(explicit.map((p) => p.sample));
  const hints = secretFreeHints(payload.inputSourceHints);
  const pairs = [...explicit, ...byName.pairs.filter((p) => !explicitSamples.has(p.sample))].map((p) =>
    hints ? { ...p, inputSourceHints: { ...hints, ...p.inputSourceHints } } : p
  );
  return {
    pairs,
    orphans: byName.orphans,
    ignored: byName.ignored,
    totalBytes: pairs.reduce((acc, p) => acc + p.totalBytes, 0),
    negCount: pairs.filter((p) => p.detectedRole === "neg").length,
    posCount: pairs.filter((p) => p.detectedRole === "pos").length,
  };
}
