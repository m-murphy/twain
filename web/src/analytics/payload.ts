/**
 * Strictly typed, sanitized payload builders for twain-web usage records.
 *
 * Records are assembled field-by-field from closed vocabularies and clamped
 * integers. Caller objects are never spread or copied, so sample names,
 * FASTQ filenames, sequences, custom panel names, and error messages cannot
 * enter a record even if TypeScript types are bypassed at runtime.
 */
import type { PanelSelection, RunRecord } from "../types";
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
  PAYLOAD_VERSION,
  RUN_KINDS,
  RUN_OUTCOMES,
  RUN_VERDICTS,
  SEQUENCING_PLATFORMS,
  passRateBucket,
  readPairsBucket,
  runDurationBucket,
  sampleCountBucket,
  sessionDurationBucket,
  type DisplayMode,
  type NumericTotalKey,
  type PassRateBucket,
  type ReadPairBucket,
  type RunDurationBucket,
  type RunOutcome,
  type RunUsageKind,
  type SampleBucket,
  type SessionDurationBucket,
  type UsageAction,
  type UsageChemistry,
  type UsageErrorCode,
  type UsageExportDestination,
  type UsageExportKind,
  type UsageInputSource,
  type UsagePlatform,
  type UsageVerdict,
  type UsageView,
} from "./vocabulary";

export interface VisitRecord {
  readonly v: typeof PAYLOAD_VERSION;
  readonly kind: "visit";
  readonly app: string;
  readonly engine: string;
  readonly displayMode: DisplayMode;
  readonly online: boolean;
}

export type RunUsageTotals =
  | {
      readonly "run.samples": number;
      readonly "run.samplesPassed": number;
      readonly "run.failedSamples": number;
      readonly "run.readPairs": number;
      readonly "run.mergedPairs": number;
      readonly "run.loci": number;
      readonly "run.calls": number;
      readonly "run.elapsedSec": number;
    }
  | { readonly "recall.elapsedSec": number }
  | { readonly "reannotate.elapsedSec": number }
  | Record<string, never>;

export interface RunUsageRecord {
  readonly v: typeof PAYLOAD_VERSION;
  readonly kind: "run";
  readonly app: string;
  readonly engine: string;
  readonly runKind: RunUsageKind;
  readonly outcome: RunOutcome;
  readonly source: UsageInputSource;
  readonly panel: string;
  readonly chemistry: UsageChemistry;
  readonly platform: UsagePlatform;
  readonly verdict: UsageVerdict;
  readonly samplesBucket: SampleBucket;
  readonly readPairsBucket: ReadPairBucket;
  readonly durationBucket: RunDurationBucket;
  readonly passRateBucket: PassRateBucket;
  readonly usedPrior: boolean;
  readonly usedSampleSheet: boolean;
  readonly usedPlateMap: boolean;
  readonly contamination: boolean;
  readonly annotate: boolean;
  readonly keepEvidence: boolean;
  readonly totals: RunUsageTotals;
}

export interface SessionUsageRecord {
  readonly v: typeof PAYLOAD_VERSION;
  readonly kind: "session";
  readonly app: string;
  readonly engine: string;
  readonly views: readonly UsageView[];
  readonly exports: readonly UsageExportKind[];
  readonly exportDestinations: readonly UsageExportDestination[];
  readonly actions: readonly UsageAction[];
  readonly errors: readonly UsageErrorCode[];
  readonly durationBucket: SessionDurationBucket;
  readonly totals: {
    readonly "session.durationSec": number;
    readonly "session.exports": number;
  };
}

export type UsageRecord = VisitRecord | RunUsageRecord | SessionUsageRecord;

const SEMVER_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const DISPLAY_SET = new Set<string>(DISPLAY_MODES);
const RUN_KIND_SET = new Set<string>(RUN_KINDS);
const RUN_OUTCOME_SET = new Set<string>(RUN_OUTCOMES);
const SOURCE_SET = new Set<string>(INPUT_SOURCES);
const PANEL_SET = new Set<string>(PANEL_IDS);
const CHEM_SET = new Set<string>(CHEMISTRIES);
const PLATFORM_SET = new Set<string>(SEQUENCING_PLATFORMS);
const VERDICT_SET = new Set<string>(RUN_VERDICTS);
const VIEW_SET = new Set<string>(APP_VIEWS);
const EXPORT_KIND_SET = new Set<string>(EXPORT_KINDS);
const EXPORT_DEST_SET = new Set<string>(EXPORT_DESTINATIONS);
const ACTION_SET = new Set<string>(FEATURE_ACTIONS);
const ERROR_SET = new Set<string>(ERROR_CODES);

function pick<T extends string>(value: unknown, set: ReadonlySet<string>, fallback: T): T {
  return typeof value === "string" && set.has(value) ? (value as T) : fallback;
}

export function sanitizeVersion(raw: unknown): string {
  if (typeof raw !== "string") return "0.0.0";
  const cleaned = raw.trim().replace(/^v/i, "").split(/[-+]/)[0] ?? "";
  return SEMVER_RE.test(cleaned) ? cleaned : "0.0.0";
}

export function clampTotal(key: NumericTotalKey, raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(NUMERIC_TOTAL_LIMITS[key], Math.round(n));
}

/** Normalizes chemistry labels (`"2-colour"`, `"2colour"`, `"4-colour"`, `"4colour"`). */
export function classifyChemistry(raw: unknown): UsageChemistry {
  if (typeof raw !== "string") return "unknown";
  const normalized = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (normalized === "2colour" || normalized === "2color") return "2colour";
  if (normalized === "4colour" || normalized === "4color") return "4colour";
  return pick(raw, CHEM_SET, "unknown");
}

/** Maps a PanelSelection onto the closed PANEL_IDS list (custom panels become "custom"). */
export function classifyPanel(selection: Pick<PanelSelection, "id" | "pools" | "isCustom"> | null | undefined): string {
  if (!selection) return "other";
  if (selection.isCustom) return "custom";
  if (typeof selection.id === "string" && PANEL_SET.has(selection.id)) return selection.id;
  const pools = Array.isArray(selection.pools) ? selection.pools : [];
  if (pools.length === 1) {
    const candidate = `pool:${pools[0]}`;
    if (PANEL_SET.has(candidate)) return candidate;
  }
  if (pools.length > 1) return "multi-pool";
  return "other";
}

/**
 * Maps a sequencing platform label onto the closed SEQUENCING_PLATFORMS list.
 * Order matters: `miniseq`, `hiseq` and `miseq` all contain `iseq` as a substring
 * and must be matched before it.
 */
export function classifyPlatform(raw: unknown): UsagePlatform {
  if (typeof raw !== "string" || !raw.trim()) return "unknown";
  const lower = raw.toLowerCase();
  if (lower.includes("miniseq")) return "miniseq";
  if (lower.includes("hiseq")) return "hiseq";
  if (lower.includes("miseq")) return "miseq";
  if (lower.includes("nextseq")) return "nextseq";
  if (lower.includes("novaseq")) return "novaseq";
  if (lower.includes("iseq")) return "iseq";
  if (lower.includes("aviti") || lower.includes("element")) return "aviti";
  if (lower.includes("mgi") || lower.includes("dnbseq") || lower.includes("bgiseq")) return "mgi";
  return "other";
}

/** Classifies providers across a run's staged pairs or inputSources. */
export function classifyInputSources(providers: readonly string[]): UsageInputSource {
  const unique = new Set<string>();
  for (const p of providers) {
    if (SOURCE_SET.has(p) && p !== "mixed") {
      unique.add(p);
    } else if (typeof p === "string" && p.length > 0) {
      unique.add("other");
    }
  }
  if (unique.size === 0) return "local";
  if (unique.size === 1) return [...unique][0] as UsageInputSource;
  return "mixed";
}

/** Maps an export profile ID onto a closed UsageExportKind. */
export function classifyExportProfile(profileId: unknown, builtIn?: boolean): UsageExportKind {
  if (builtIn === false) return "profile:custom";
  if (typeof profileId === "string" && profileId.startsWith("builtin:")) {
    const candidate = `profile:${profileId.slice("builtin:".length)}`;
    if (EXPORT_KIND_SET.has(candidate)) return candidate as UsageExportKind;
  }
  return "profile:custom";
}

/** Maps Export Studio dataset + collapse mode onto a closed UsageExportKind. */
export function classifyStudioExport(dataset: unknown, collapse: unknown): UsageExportKind {
  if (dataset === "resistance") return "studio:resistance";
  if (collapse === "exact") return "studio:alleles:exact";
  if (collapse === "masked") return "studio:alleles:masked";
  return "studio:alleles:core";
}

export function classifyExportDestination(provider: unknown): UsageExportDestination {
  return pick(provider, EXPORT_DEST_SET, "other");
}

export function buildVisitRecord(input: {
  app: unknown;
  engine: unknown;
  displayMode: unknown;
  online: unknown;
}): VisitRecord {
  return {
    v: PAYLOAD_VERSION,
    kind: "visit",
    app: sanitizeVersion(input.app),
    engine: sanitizeVersion(input.engine),
    displayMode: pick(input.displayMode, DISPLAY_SET, "browser"),
    online: Boolean(input.online),
  };
}

export interface RunUsageInput {
  app: unknown;
  engine: unknown;
  runKind: unknown;
  outcome: unknown;
  source?: unknown;
  panel?: unknown;
  chemistry?: unknown;
  platform?: unknown;
  verdict?: unknown;
  samples?: unknown;
  samplesPassed?: unknown;
  clinicalTotal?: unknown;
  failedSamples?: unknown;
  readPairs?: unknown;
  mergedPairs?: unknown;
  loci?: unknown;
  calls?: unknown;
  elapsedSec?: unknown;
  usedPrior?: unknown;
  usedSampleSheet?: unknown;
  usedPlateMap?: unknown;
  contamination?: unknown;
  annotate?: unknown;
  keepEvidence?: unknown;
}

export function buildRunRecord(input: RunUsageInput): RunUsageRecord {
  const runKind = pick<RunUsageKind>(input.runKind, RUN_KIND_SET, "new-run");
  const outcome = pick<RunOutcome>(input.outcome, RUN_OUTCOME_SET, "failed");

  const samples = clampTotal("run.samples", input.samples);
  const samplesPassed = Math.min(samples, clampTotal("run.samplesPassed", input.samplesPassed));
  const clinicalTotal = clampTotal("run.samples", input.clinicalTotal);
  const failedSamples = clampTotal("run.failedSamples", input.failedSamples);
  const readPairs = clampTotal("run.readPairs", input.readPairs);
  const mergedPairs = Math.min(
    readPairs > 0 ? readPairs : NUMERIC_TOTAL_LIMITS["run.mergedPairs"],
    clampTotal("run.mergedPairs", input.mergedPairs),
  );
  const loci = clampTotal("run.loci", input.loci);
  const calls = clampTotal("run.calls", input.calls);
  const elapsedSec = clampTotal("run.elapsedSec", input.elapsedSec);

  // Only completed new runs add to cumulative sample/read/call throughput totals
  // so re-calls, re-annotations, failed runs, and cancellations never double-count
  // or skew averages.
  let totals: RunUsageTotals = {};
  if (outcome === "complete") {
    if (runKind === "new-run") {
      totals = {
        "run.samples": samples,
        "run.samplesPassed": samplesPassed,
        "run.failedSamples": failedSamples,
        "run.readPairs": readPairs,
        "run.mergedPairs": mergedPairs,
        "run.loci": loci,
        "run.calls": calls,
        "run.elapsedSec": elapsedSec,
      };
    } else if (runKind === "recall") {
      totals = {
        "recall.elapsedSec": clampTotal("recall.elapsedSec", input.elapsedSec),
      };
    } else if (runKind === "reannotate") {
      totals = {
        "reannotate.elapsedSec": clampTotal("reannotate.elapsedSec", input.elapsedSec),
      };
    }
  }

  return {
    v: PAYLOAD_VERSION,
    kind: "run",
    app: sanitizeVersion(input.app),
    engine: sanitizeVersion(input.engine),
    runKind,
    outcome,
    source: pick(input.source, SOURCE_SET, "other"),
    panel: pick(input.panel, PANEL_SET, "other"),
    chemistry: classifyChemistry(input.chemistry),
    platform: pick(input.platform, PLATFORM_SET, "unknown"),
    verdict: pick(input.verdict, VERDICT_SET, "unknown"),
    samplesBucket: sampleCountBucket(samples),
    readPairsBucket: readPairsBucket(readPairs),
    durationBucket: runDurationBucket(elapsedSec),
    passRateBucket: passRateBucket(samplesPassed, clinicalTotal > 0 ? clinicalTotal : samples),
    usedPrior: Boolean(input.usedPrior),
    usedSampleSheet: Boolean(input.usedSampleSheet),
    usedPlateMap: Boolean(input.usedPlateMap),
    contamination: Boolean(input.contamination),
    annotate: Boolean(input.annotate),
    keepEvidence: Boolean(input.keepEvidence),
    totals,
  };
}

/** Extracts strictly non-identifying usage fields from a completed RunRecord. */
export function summarizeCompletedRun(
  run: RunRecord,
  runKind: RunUsageKind,
  appVersion: string,
  engineVersion: string,
  elapsedSecOverride?: number,
): RunUsageRecord {
  const inputPairs =
    run.qc?.funnel?.input ??
    run.demuxSummaries.reduce((acc, d) => acc + (d.input_pairs || 0), 0);
  const mergedPairs =
    run.qc?.funnel?.kept ??
    run.demuxSummaries.reduce((acc, d) => acc + (d.pairs_merged || 0) + (d.pairs_joined || 0), 0);
  const totalCalls = run.callSummaries.reduce((acc, c) => acc + (c.total_calls || 0), 0);
  const samplesPassed = run.qc?.clinicalPassed ?? run.qc?.passedSamples ?? 0;
  const clinicalTotal = run.qc?.clinicalTotal ?? run.qc?.nonNegSamples ?? run.sampleNames.length;

  const detectedChem =
    run.telemetry?.detectedChemistry ??
    (run.demuxSummaries.length > 0
      ? run.demuxSummaries.some((d) => d.nextseq_used)
        ? "2colour"
        : "4colour"
      : undefined);

  const rawPlatform =
    run.telemetry?.detectedPlatform ??
    run.qc?.detectedPlatforms?.[0] ??
    run.demuxSummaries.find((d) => d.platform)?.platform ??
    null;

  const providers = (run.inputSources ?? []).map((s) => s.provider);
  const metaValues = Object.values(run.sampleMeta ?? {});
  const usedSampleSheet =
    (run.sampleSheetSources?.length ?? 0) > 0 || metaValues.length > 0;
  const usedPlateMap = metaValues.some((m) => Boolean(m.well));
  const elapsedSec =
    elapsedSecOverride !== undefined && Number.isFinite(elapsedSecOverride)
      ? elapsedSecOverride
      : (run.timingsMs?.total ?? 0) / 1000;

  return buildRunRecord({
    app: appVersion,
    engine: engineVersion,
    runKind,
    outcome: run.status === "completed" ? "complete" : "failed",
    source: classifyInputSources(providers),
    panel: classifyPanel(run.panel),
    chemistry: classifyChemistry(detectedChem),
    platform: classifyPlatform(rawPlatform),
    verdict: run.qc?.verdict ?? "unknown",
    samples: run.sampleNames.length,
    samplesPassed,
    clinicalTotal,
    failedSamples: run.failedSamples?.length ?? 0,
    readPairs: inputPairs,
    mergedPairs,
    loci: run.panel?.targetCount ?? 0,
    calls: totalCalls,
    elapsedSec,
    usedPrior: Boolean(run.prior),
    usedSampleSheet,
    usedPlateMap,
    contamination: Boolean(run.options?.contamination),
    annotate: Boolean(run.options?.annotate),
    keepEvidence: Boolean(run.options?.keepEvidence),
  });
}

export function buildSessionRecord(input: {
  app: unknown;
  engine: unknown;
  views: readonly unknown[];
  exports: readonly unknown[];
  exportDestinations: readonly unknown[];
  actions: readonly unknown[];
  errors: readonly unknown[];
  durationSec: unknown;
  exportCount: unknown;
}): SessionUsageRecord {
  const uniqueValid = <T extends string>(items: readonly unknown[], set: ReadonlySet<string>): T[] => {
    const out: T[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      if (typeof item === "string" && set.has(item) && !seen.has(item)) {
        seen.add(item);
        out.push(item as T);
      }
    }
    return out;
  };

  const durationSec = clampTotal("session.durationSec", input.durationSec);
  const exportCount = clampTotal("session.exports", input.exportCount);

  return {
    v: PAYLOAD_VERSION,
    kind: "session",
    app: sanitizeVersion(input.app),
    engine: sanitizeVersion(input.engine),
    views: uniqueValid<UsageView>(input.views, VIEW_SET),
    exports: uniqueValid<UsageExportKind>(input.exports, EXPORT_KIND_SET),
    exportDestinations: uniqueValid<UsageExportDestination>(input.exportDestinations, EXPORT_DEST_SET),
    actions: uniqueValid<UsageAction>(input.actions, ACTION_SET),
    errors: uniqueValid<UsageErrorCode>(input.errors, ERROR_SET),
    durationBucket: sessionDurationBucket(durationSec),
    totals: {
      "session.durationSec": durationSec,
      "session.exports": exportCount,
    },
  };
}

export function sanitizeView(value: unknown): UsageView | null {
  return typeof value === "string" && VIEW_SET.has(value) ? (value as UsageView) : null;
}

export function sanitizeExportKind(value: unknown): UsageExportKind | null {
  return typeof value === "string" && EXPORT_KIND_SET.has(value) ? (value as UsageExportKind) : null;
}

export function sanitizeExportDestination(value: unknown): UsageExportDestination | null {
  return typeof value === "string" && EXPORT_DEST_SET.has(value) ? (value as UsageExportDestination) : null;
}

export function sanitizeAction(value: unknown): UsageAction | null {
  return typeof value === "string" && ACTION_SET.has(value) ? (value as UsageAction) : null;
}

export function sanitizeErrorCode(value: unknown): UsageErrorCode {
  return pick(value, ERROR_SET, "other");
}
