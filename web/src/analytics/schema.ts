/**
 * Generates the receiver's `allowed-facts.json` from the closed vocabularies.
 *
 * Keeping the Worker allowlist derived from the same lists as the TypeScript
 * client ensures any drift between client and Worker fails unit tests.
 */
import {
  APP_VIEWS,
  CHEMISTRIES,
  DISPLAY_MODES,
  ERROR_CODES,
  EXPORT_DESTINATIONS,
  EXPORT_KINDS,
  FEATURE_ACTIONS,
  INPUT_SOURCES,
  NUMERIC_TOTAL_LIMITS,
  PANEL_IDS,
  PASS_RATE_BUCKETS,
  PAYLOAD_VERSION,
  READ_PAIR_BUCKETS,
  RECORD_KINDS,
  RUN_DURATION_BUCKETS,
  RUN_KINDS,
  RUN_OUTCOMES,
  RUN_VERDICTS,
  SAMPLE_BUCKETS,
  SEQUENCING_PLATFORMS,
  SESSION_DURATION_BUCKETS,
} from "./vocabulary";

export interface AllowedFacts {
  readonly values: Readonly<Record<string, readonly string[]>>;
  readonly patterns: Readonly<Record<string, string>>;
  readonly totals: Readonly<Record<string, number>>;
}

const BOOLS = ["true", "false"] as const;

export function buildAllowedFacts(): AllowedFacts {
  return {
    values: {
      v: [String(PAYLOAD_VERSION)],
      kind: [...RECORD_KINDS],
      displayMode: [...DISPLAY_MODES],
      online: [...BOOLS],
      runKind: [...RUN_KINDS],
      outcome: [...RUN_OUTCOMES],
      source: [...INPUT_SOURCES],
      panel: [...PANEL_IDS],
      chemistry: [...CHEMISTRIES],
      platform: [...SEQUENCING_PLATFORMS],
      verdict: [...RUN_VERDICTS],
      samplesBucket: [...SAMPLE_BUCKETS],
      readPairsBucket: [...READ_PAIR_BUCKETS],
      durationBucket: [...new Set([...RUN_DURATION_BUCKETS, ...SESSION_DURATION_BUCKETS])],
      passRateBucket: [...PASS_RATE_BUCKETS],
      usedPrior: [...BOOLS],
      usedSampleSheet: [...BOOLS],
      usedPlateMap: [...BOOLS],
      contamination: [...BOOLS],
      annotate: [...BOOLS],
      keepEvidence: [...BOOLS],
      views: [...APP_VIEWS],
      exports: [...EXPORT_KINDS],
      exportDestinations: [...EXPORT_DESTINATIONS],
      actions: [...FEATURE_ACTIONS],
      errors: [...ERROR_CODES],
    },
    patterns: {
      app: "^\\d+\\.\\d+\\.\\d+$",
      engine: "^\\d+\\.\\d+\\.\\d+$",
    },
    totals: { ...NUMERIC_TOTAL_LIMITS },
  };
}
