/**
 * Closed vocabularies and numeric bounds for twain-web anonymous usage records.
 *
 * Every categorical value sent to the receiver must come from one of the lists
 * below, and every numeric total is clamped to a bounded non-negative integer.
 * The receiver's `allowed-facts.json` is generated directly from this file so
 * the client and Cloudflare Worker always agree.
 */
import { PANEL_PRESETS, POOL_CATALOG } from "../panels/catalog";

/** Current record format version. */
export const PAYLOAD_VERSION = 1 as const;

export const RECORD_KINDS = ["visit", "run", "session"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

export const DISPLAY_MODES = ["browser", "standalone"] as const;
export type DisplayMode = (typeof DISPLAY_MODES)[number];

export const RUN_KINDS = ["new-run", "recall", "reannotate"] as const;
export type RunUsageKind = (typeof RUN_KINDS)[number];

export const RUN_OUTCOMES = ["complete", "failed", "cancelled"] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

export const INPUT_SOURCES = [
  "local",
  "basespace",
  "presigned",
  "s3",
  "gdrive",
  "ena",
  "mixed",
  "other",
] as const;
export type UsageInputSource = (typeof INPUT_SOURCES)[number];

export const PANEL_IDS: readonly string[] = [
  ...PANEL_PRESETS.map((p) => p.id),
  ...POOL_CATALOG.map((p) => `pool:${p.id}`),
  "multi-pool",
  "custom",
  "other",
];

export const CHEMISTRIES = ["2colour", "4colour", "unknown"] as const;
export type UsageChemistry = (typeof CHEMISTRIES)[number];

export const SEQUENCING_PLATFORMS = [
  "miseq",
  "nextseq",
  "novaseq",
  "iseq",
  "miniseq",
  "hiseq",
  "aviti",
  "mgi",
  "other",
  "unknown",
] as const;
export type UsagePlatform = (typeof SEQUENCING_PLATFORMS)[number];

export const RUN_VERDICTS = ["pass", "warn", "fail", "unknown"] as const;
export type UsageVerdict = (typeof RUN_VERDICTS)[number];

export const APP_VIEWS = [
  "new-run",
  "running",
  "library",
  "run:qc",
  "run:samples",
  "run:loci",
  "run:resistance",
  "run:processing",
] as const;
export type UsageView = (typeof APP_VIEWS)[number];

export const EXPORT_KINDS = [
  "zip",
  "profile:mad4hatter-core",
  "profile:mad4hatter-strict",
  "profile:rich-alleles",
  "profile:mad4hatter-legacy-trf",
  "profile:resistance-summary",
  "profile:custom",
  "studio:alleles:core",
  "studio:alleles:exact",
  "studio:alleles:masked",
  "studio:resistance",
  "resistance-output",
  "clean-calls",
  "rerun-list",
  "samples-tsv",
  "loci-tsv",
  "plate-map-template",
  "sample-sheet-template",
  "single-file",
  "remote",
] as const;
export type UsageExportKind = (typeof EXPORT_KINDS)[number];

export const EXPORT_DESTINATIONS = [
  "zip",
  "download",
  "gdrive",
  "s3",
  "presigned",
  "other",
] as const;
export type UsageExportDestination = (typeof EXPORT_DESTINATIONS)[number];

export const FEATURE_ACTIONS = [
  "prior-uploaded",
  "prior-built-from-runs",
  "prior-downloaded",
  "custom-panel-saved",
  "plate-map-attached",
  "sample-role-edited",
  "qc-profile-switched",
  "qc-thresholds-edited",
  "qc-profile-saved",
  "export-profile-saved",
  "run-renamed",
  "run-deleted",
  "evidence-pruned",
  "update-applied",
] as const;
export type UsageAction = (typeof FEATURE_ACTIONS)[number];

export const ERROR_CODES = [
  "run-failed",
  "recall-failed",
  "reannotate-failed",
  "export-failed",
  "prior-upload-failed",
  "prior-build-failed",
  "custom-panel-failed",
  "plate-map-failed",
  "storage-init-failed",
  "view-crash",
  "other",
] as const;
export type UsageErrorCode = (typeof ERROR_CODES)[number];

export const SAMPLE_BUCKETS = [
  "0",
  "1-9",
  "10-24",
  "25-49",
  "50-99",
  "100-199",
  "200-499",
  "500+",
] as const;
export type SampleBucket = (typeof SAMPLE_BUCKETS)[number];

export const READ_PAIR_BUCKETS = [
  "0",
  "1-10k",
  "10k-100k",
  "100k-1m",
  "1m-10m",
  "10m-50m",
  "50m+",
] as const;
export type ReadPairBucket = (typeof READ_PAIR_BUCKETS)[number];

export const RUN_DURATION_BUCKETS = [
  "0-10s",
  "10-60s",
  "1-5m",
  "5-15m",
  "15-60m",
  "60m+",
] as const;
export type RunDurationBucket = (typeof RUN_DURATION_BUCKETS)[number];

export const SESSION_DURATION_BUCKETS = [
  "0-1m",
  "1-5m",
  "5-15m",
  "15-60m",
  "60m+",
] as const;
export type SessionDurationBucket = (typeof SESSION_DURATION_BUCKETS)[number];

export const PASS_RATE_BUCKETS = [
  "none",
  "0-49%",
  "50-79%",
  "80-94%",
  "95-100%",
] as const;
export type PassRateBucket = (typeof PASS_RATE_BUCKETS)[number];

/** Upper bounds for numeric daily totals enforced by both client and Worker. */
export const NUMERIC_TOTAL_LIMITS = {
  "run.samples": 50_000,
  "run.samplesPassed": 50_000,
  "run.failedSamples": 50_000,
  "run.readPairs": 5_000_000_000,
  "run.mergedPairs": 5_000_000_000,
  "run.loci": 50_000,
  "run.calls": 50_000_000,
  "run.elapsedSec": 86_400,
  "recall.elapsedSec": 86_400,
  "reannotate.elapsedSec": 86_400,
  "session.durationSec": 86_400,
  "session.exports": 1_000,
} as const;

export type NumericTotalKey = keyof typeof NUMERIC_TOTAL_LIMITS;

export function sampleCountBucket(n: number): SampleBucket {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n < 10) return "1-9";
  if (n < 25) return "10-24";
  if (n < 50) return "25-49";
  if (n < 100) return "50-99";
  if (n < 200) return "100-199";
  if (n < 500) return "200-499";
  return "500+";
}

export function readPairsBucket(n: number): ReadPairBucket {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n < 10_000) return "1-10k";
  if (n < 100_000) return "10k-100k";
  if (n < 1_000_000) return "100k-1m";
  if (n < 10_000_000) return "1m-10m";
  if (n < 50_000_000) return "10m-50m";
  return "50m+";
}

export function runDurationBucket(seconds: number): RunDurationBucket {
  if (!Number.isFinite(seconds) || seconds < 10) return "0-10s";
  if (seconds < 60) return "10-60s";
  if (seconds < 300) return "1-5m";
  if (seconds < 900) return "5-15m";
  if (seconds < 3600) return "15-60m";
  return "60m+";
}

export function sessionDurationBucket(seconds: number): SessionDurationBucket {
  if (!Number.isFinite(seconds) || seconds < 60) return "0-1m";
  if (seconds < 300) return "1-5m";
  if (seconds < 900) return "5-15m";
  if (seconds < 3600) return "15-60m";
  return "60m+";
}

export function passRateBucket(passed: number, total: number): PassRateBucket {
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(passed) || passed < 0) return "none";
  const pct = (passed / total) * 100;
  if (pct < 50) return "0-49%";
  if (pct < 80) return "50-79%";
  if (pct < 95) return "80-94%";
  return "95-100%";
}
