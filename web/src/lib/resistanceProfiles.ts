/**
 * Saveable Resistance Calling Profiles.
 *
 * - `ResistanceFilterSettings`: calling fields (serialized to the Rust `FilterPolicy` by
 *   `resistanceSettingsToFilterPolicyJson`, the only path from settings to Rust) plus aggregation
 *   fields (`cohortScope`, `mixedConvention`, `categories`) recomputed in JS.
 * - `ResistanceProfileStore`: versioned localStorage store (`twain-resistance-profiles-v1`) with four
 *   immutable built-in presets, custom profiles, an explicit working copy, and per-run pinned
 *   overrides that keep a settings snapshot.
 *
 * Every store operation is pure: it returns a new store and never mutates its input.
 */
import {
  BUILTIN_EXPORT_PROFILES,
  KNOWN_CALLER_FLAGS,
  defaultColumnsFor,
  type ExportProfileSettings,
} from "./exportProfiles";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export type CallerFlag = (typeof KNOWN_CALLER_FLAGS)[number];
/** Rust `OverlapStrategy`. */
export type OverlapResolution = "sum_reads" | "equal_target_weight" | "max_depth_target";
/** Rust `UpstreamFsHandling`. */
export type UpstreamFsHandling = "artefact" | "no_call" | "flag";
/** Rust `StructuralVariantHandling`. */
export type StructuralVariantHandling = "artefact_status" | "no_call";
/** Rust `DiscordanceAction`. */
export type DiscordanceAction = "flag" | "no_call";
/** Rust `ProfileDenominator`. */
export type ProfileDenominator = "complete_only" | "all_resolved";
export type CohortScope = "passing_clinical" | "pass_warn_clinical" | "all_clinical";
export type MixedConvention = "carrier" | "pure_only" | "exclude_mixed";
export type MarkerCategory = "drug_resistance" | "vaccine_antigen" | "background";

export const OVERLAP_RESOLUTIONS: readonly OverlapResolution[] = ["sum_reads", "equal_target_weight", "max_depth_target"];
export const UPSTREAM_FS_HANDLINGS: readonly UpstreamFsHandling[] = ["artefact", "no_call", "flag"];
export const STRUCTURAL_VARIANT_HANDLINGS: readonly StructuralVariantHandling[] = ["artefact_status", "no_call"];
export const DISCORDANCE_ACTIONS: readonly DiscordanceAction[] = ["flag", "no_call"];
export const PROFILE_DENOMINATORS: readonly ProfileDenominator[] = ["complete_only", "all_resolved"];
export const COHORT_SCOPES: readonly CohortScope[] = ["passing_clinical", "pass_warn_clinical", "all_clinical"];
export const MIXED_CONVENTIONS: readonly MixedConvention[] = ["carrier", "pure_only", "exclude_mixed"];
/** Canonical category order. */
export const MARKER_CATEGORIES: readonly MarkerCategory[] = ["drug_resistance", "vaccine_antigen", "background"];

export interface ResistanceFilterSettings {
  // --- Calling (drives the Rust projection; changes re-project in the query worker) ---
  /** Min reads for an amino acid to count at a codon (per target). Integer, 0..1e6. */
  minReads: number;
  /** Min within-sample share for an amino acid, in percent (0..50). Rust gets `/ 100`. */
  minSharePct: number;
  /** Min surviving reads at sample × codon before it counts as genotyped. Integer, 0..1e6. */
  minLocusReads: number;
  /** Caller flags whose rows are dropped. Sorted, deduped subset of `KNOWN_CALLER_FLAGS`. */
  dropFlags: CallerFlag[];
  /** Admit `aln_status = "junction"` reads. */
  keepJunction: boolean;
  overlapResolution: OverlapResolution;
  upstreamFsHandling: UpstreamFsHandling;
  structuralVariantHandling: StructuralVariantHandling;
  discordanceAction: DiscordanceAction;
  /** Max pairwise |Δwsaf| between overlapping targets before `wsaf_divergent` (0..1, `null` disables). */
  wsafDivergenceWarn: number | null;
  /** Min pigeonhole cis frequency to confirm a multi-locus profile (0..1, `null` disables). */
  pigeonholeMinCis: number | null;
  profileDenominator: ProfileDenominator;
  /** Optional quantitative cutoffs (joined from `alleles.tsv` / `haplotypes.tsv` when any is set). */
  minAlnIdentityPct: number | null; // 0..100
  minAlnScore: number | null;
  maxLog10Tail: number | null; // <= 0
  maxChimeraScore: number | null;
  maxCrosstalkP: number | null; // 0..1
  maxPlateMatchPct: number | null; // 0..100
  maxDamageDelta: number | null;
  maxSingleReadRatio: number | null;
  maxStutterRate: number | null; // 0..1

  // --- Aggregation (JS-only recompute over projected rows) ---
  cohortScope: CohortScope;
  mixedConvention: MixedConvention;
  /** Non-empty, canonical order. */
  categories: MarkerCategory[];
}

/** Calling-field keys (everything that changes the Rust projection). */
export const RESISTANCE_CALLING_KEYS = [
  "minReads",
  "minSharePct",
  "minLocusReads",
  "dropFlags",
  "keepJunction",
  "overlapResolution",
  "upstreamFsHandling",
  "structuralVariantHandling",
  "discordanceAction",
  "wsafDivergenceWarn",
  "pigeonholeMinCis",
  "profileDenominator",
  "minAlnIdentityPct",
  "minAlnScore",
  "maxLog10Tail",
  "maxChimeraScore",
  "maxCrosstalkP",
  "maxPlateMatchPct",
  "maxDamageDelta",
  "maxSingleReadRatio",
  "maxStutterRate",
] as const satisfies readonly (keyof ResistanceFilterSettings)[];

export const RESISTANCE_AGGREGATION_KEYS = ["cohortScope", "mixedConvention", "categories"] as const satisfies readonly (keyof ResistanceFilterSettings)[];

const METRIC_KEYS = [
  "minAlnIdentityPct",
  "minAlnScore",
  "maxLog10Tail",
  "maxChimeraScore",
  "maxCrosstalkP",
  "maxPlateMatchPct",
  "maxDamageDelta",
  "maxSingleReadRatio",
  "maxStutterRate",
] as const satisfies readonly (keyof ResistanceFilterSettings)[];

const NO_METRICS = {
  minAlnIdentityPct: null,
  minAlnScore: null,
  maxLog10Tail: null,
  maxChimeraScore: null,
  maxCrosstalkP: null,
  maxPlateMatchPct: null,
  maxDamageDelta: null,
  maxSingleReadRatio: null,
  maxStutterRate: null,
} satisfies Pick<ResistanceFilterSettings, (typeof METRIC_KEYS)[number]>;

export const DEFAULT_RESISTANCE_SETTINGS: ResistanceFilterSettings = {
  minReads: 5,
  minSharePct: 1,
  minLocusReads: 20,
  dropFlags: ["chimera", "cross_talk", "stutter"],
  keepJunction: false,
  overlapResolution: "sum_reads",
  upstreamFsHandling: "artefact",
  structuralVariantHandling: "artefact_status",
  discordanceAction: "flag",
  wsafDivergenceWarn: 0.2,
  pigeonholeMinCis: 0.5,
  profileDenominator: "complete_only",
  ...NO_METRICS,
  cohortScope: "passing_clinical",
  mixedConvention: "carrier",
  categories: ["drug_resistance"],
};

export interface ResistanceProfile {
  id: string;
  name: string;
  description?: string;
  builtIn?: boolean;
  /** Custom profiles only: last save time (ms since epoch). */
  updatedAt?: number;
  settings: ResistanceFilterSettings;
}

export const STANDARD_RESISTANCE_PROFILE_ID = "builtin:res-standard";
export const RAW_RESISTANCE_PROFILE_ID = "builtin:res-raw";

export const BUILTIN_RESISTANCE_PROFILES: readonly ResistanceProfile[] = [
  {
    id: STANDARD_RESISTANCE_PROFILE_ID,
    name: "Standard",
    description:
      "Routine surveillance: ≥5 reads, ≥1% share, ≥20 reads per codon; chimera, cross-talk and stutter removed; QC-passing clinical samples.",
    builtIn: true,
    settings: DEFAULT_RESISTANCE_SETTINGS,
  },
  {
    id: "builtin:res-strict",
    name: "Strict (Clinical)",
    description: "Reporting-grade calls for low-WSAF claims and publication tables: ≥10 reads, ≥5% share, ≥50 reads per codon.",
    builtIn: true,
    settings: {
      ...DEFAULT_RESISTANCE_SETTINGS,
      minReads: 10,
      minSharePct: 5,
      minLocusReads: 50,
      dropFlags: [
        "chimera",
        "cross_talk",
        "damage",
        "low_confidence",
        "matches_plate_sample",
        "single_read_site",
        "stutter",
      ],
      overlapResolution: "equal_target_weight",
      cohortScope: "passing_clinical",
    },
  },
  {
    id: "builtin:res-sensitive",
    name: "Sensitive (Minor Clone)",
    description: "Minor-clone detection: ≥3 reads, ≥0.5% share, ≥10 reads per codon; junction alignments admitted; QC pass + warn clinical samples.",
    builtIn: true,
    settings: {
      ...DEFAULT_RESISTANCE_SETTINGS,
      minReads: 3,
      minSharePct: 0.5,
      minLocusReads: 10,
      dropFlags: ["chimera", "cross_talk"],
      keepJunction: true,
      cohortScope: "pass_warn_clinical",
    },
  },
  {
    id: RAW_RESISTANCE_PROFILE_ID,
    name: "Raw / Unfiltered",
    description: "Every surviving read counts. For debugging only. A single stray read can turn WT into Mixed.",
    builtIn: true,
    settings: {
      ...DEFAULT_RESISTANCE_SETTINGS,
      minReads: 0,
      minSharePct: 0,
      minLocusReads: 0,
      dropFlags: [],
      keepJunction: true,
      upstreamFsHandling: "flag",
      cohortScope: "all_clinical",
      categories: ["drug_resistance", "vaccine_antigen", "background"],
    },
  },
];

function clampNum(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  return Math.floor(clampNum(v, fallback, min, max));
}

/** `null`/absent/blank/non-finite → `null`; otherwise clamped. */
function optNum(v: unknown, min: number, max: number): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, n));
}

/** Like `optNum`, but an absent key keeps the fallback (only explicit `null` disables). */
function optNumWithDefault(v: unknown, fallback: number | null, min: number, max: number): number | null {
  if (v === undefined) return fallback;
  return optNum(v, min, max);
}

function pickEnum<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

/** Clamps every field and fixes enums, flags and categories. Never throws. */
export function normalizeResistanceSettings(raw?: Partial<ResistanceFilterSettings> | null): ResistanceFilterSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_RESISTANCE_SETTINGS;

  const known = new Set<string>(KNOWN_CALLER_FLAGS);
  const dropFlags = Array.isArray(r.dropFlags)
    ? (Array.from(new Set(r.dropFlags.filter((f): f is string => typeof f === "string" && known.has(f)))).sort() as CallerFlag[])
    : [...d.dropFlags];

  const catSet = new Set(Array.isArray(r.categories) ? r.categories : []);
  const categories = MARKER_CATEGORIES.filter((c) => catSet.has(c));

  return {
    minReads: clampInt(r.minReads, d.minReads, 0, 1_000_000),
    minSharePct: clampNum(r.minSharePct, d.minSharePct, 0, 50),
    minLocusReads: clampInt(r.minLocusReads, d.minLocusReads, 0, 1_000_000),
    dropFlags,
    keepJunction: typeof r.keepJunction === "boolean" ? r.keepJunction : d.keepJunction,
    overlapResolution: pickEnum(r.overlapResolution, OVERLAP_RESOLUTIONS, d.overlapResolution),
    upstreamFsHandling: pickEnum(r.upstreamFsHandling, UPSTREAM_FS_HANDLINGS, d.upstreamFsHandling),
    structuralVariantHandling: pickEnum(r.structuralVariantHandling, STRUCTURAL_VARIANT_HANDLINGS, d.structuralVariantHandling),
    discordanceAction: pickEnum(r.discordanceAction, DISCORDANCE_ACTIONS, d.discordanceAction),
    wsafDivergenceWarn: optNumWithDefault(r.wsafDivergenceWarn, d.wsafDivergenceWarn, 0, 1),
    pigeonholeMinCis: optNumWithDefault(r.pigeonholeMinCis, d.pigeonholeMinCis, 0, 1),
    profileDenominator: pickEnum(r.profileDenominator, PROFILE_DENOMINATORS, d.profileDenominator),
    minAlnIdentityPct: optNum(r.minAlnIdentityPct, 0, 100),
    minAlnScore: optNum(r.minAlnScore, -10_000, 100_000),
    maxLog10Tail: optNum(r.maxLog10Tail, -1000, 0),
    maxChimeraScore: optNum(r.maxChimeraScore, 0, 1000),
    maxCrosstalkP: optNum(r.maxCrosstalkP, 0, 1),
    maxPlateMatchPct: optNum(r.maxPlateMatchPct, 0, 100),
    maxDamageDelta: optNum(r.maxDamageDelta, 0, 1000),
    maxSingleReadRatio: optNum(r.maxSingleReadRatio, 0, 1000),
    maxStutterRate: optNum(r.maxStutterRate, 0, 1),
    cohortScope: pickEnum(r.cohortScope, COHORT_SCOPES, d.cohortScope),
    mixedConvention: pickEnum(r.mixedConvention, MIXED_CONVENTIONS, d.mixedConvention),
    categories: categories.length > 0 ? categories : [...d.categories],
  };
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => v === b[i]);
  }
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) < 1e-9;
  return a === b;
}

function keysEqual(
  a: ResistanceFilterSettings,
  b: ResistanceFilterSettings,
  keys: readonly (keyof ResistanceFilterSettings)[]
): boolean {
  const na = normalizeResistanceSettings(a);
  const nb = normalizeResistanceSettings(b);
  return keys.every((k) => sameValue(na[k], nb[k]));
}

export function resistanceSettingsEqual(a: ResistanceFilterSettings, b: ResistanceFilterSettings): boolean {
  return keysEqual(a, b, [...RESISTANCE_CALLING_KEYS, ...RESISTANCE_AGGREGATION_KEYS]);
}

/** Compares calling fields only: `true` means the cached projection is still valid. */
export function resistanceCallingEqual(a: ResistanceFilterSettings, b: ResistanceFilterSettings): boolean {
  return keysEqual(a, b, RESISTANCE_CALLING_KEYS);
}

/** `true` when any quantitative cutoff is active (the projection then needs alleles + haplotypes). */
export function resistanceSettingsNeedMetrics(s: ResistanceFilterSettings): boolean {
  const n = normalizeResistanceSettings(s);
  return METRIC_KEYS.some((k) => n[k] !== null);
}

/**
 * The only serializer from settings to the Rust `FilterPolicy` JSON
 * (`FilterPolicy::from_json_with_preset_defaults`, which rejects unknown keys). Keys are emitted in
 * a fixed order, so equal settings give byte-identical JSON.
 */
export function resistanceSettingsToFilterPolicyJson(settings: ResistanceFilterSettings): string {
  const s = normalizeResistanceSettings(settings);
  const payload: Record<string, unknown> = {
    preset: "default",
    collapse: "core",
    allowed_aln_status: s.keepJunction ? ["ok", "junction"] : ["ok"],
    drop_flags: [...s.dropFlags],
    min_reads: s.minReads,
    min_share: roundShare(s.minSharePct / 100),
    min_locus_reads: s.minLocusReads,
    overlap_strategy: s.overlapResolution,
    upstream_fs_handling: s.upstreamFsHandling,
    structural_variant_handling: s.structuralVariantHandling,
    discordance_action: s.discordanceAction,
    wsaf_divergence_warn: s.wsafDivergenceWarn,
    pigeonhole_min_cis: s.pigeonholeMinCis,
    profile_denominator: s.profileDenominator,
  };
  if (s.minAlnIdentityPct !== null) payload.min_aln_identity = roundShare(s.minAlnIdentityPct / 100);
  if (s.minAlnScore !== null) payload.min_aln_score = s.minAlnScore;
  if (s.maxLog10Tail !== null) payload.max_log10_tail = s.maxLog10Tail;
  if (s.maxChimeraScore !== null) payload.max_chimera_score = s.maxChimeraScore;
  if (s.maxCrosstalkP !== null) payload.max_crosstalk_p = s.maxCrosstalkP;
  if (s.maxPlateMatchPct !== null) payload.max_plate_match_frac = roundShare(s.maxPlateMatchPct / 100);
  if (s.maxDamageDelta !== null) payload.max_damage_delta = s.maxDamageDelta;
  if (s.maxSingleReadRatio !== null) payload.max_single_read_ratio = s.maxSingleReadRatio;
  if (s.maxStutterRate !== null) payload.max_stutter_rate = s.maxStutterRate;
  return JSON.stringify(payload);
}

/** Removes float noise from percent → fraction conversion (`0.5 / 100` stays `0.005`). */
function roundShare(x: number): number {
  return Math.round(x * 1e12) / 1e12;
}

/** Canonical JSON of normalized settings: fixed key order (`DEFAULT_RESISTANCE_SETTINGS` order). */
export function canonicalResistanceSettingsJson(settings: ResistanceFilterSettings): string {
  const s = normalizeResistanceSettings(settings);
  const keys = Object.keys(DEFAULT_RESISTANCE_SETTINGS) as (keyof ResistanceFilterSettings)[];
  return JSON.stringify(Object.fromEntries(keys.map((k) => [k, s[k]])));
}

/** FNV-1a (32-bit) over the canonical settings JSON, as 8 lowercase hex characters. */
export function fingerprintResistanceSettings(settings: ResistanceFilterSettings): string {
  const text = canonicalResistanceSettingsJson(settings);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

const OVERLAP_SHORT: Record<OverlapResolution, string> = {
  sum_reads: "sum",
  equal_target_weight: "equal weight",
  max_depth_target: "deepest",
};
const COHORT_SHORT: Record<CohortScope, string> = {
  passing_clinical: "passing",
  pass_warn_clinical: "pass+warn",
  all_clinical: "all clinical",
};
const MIXED_SHORT: Record<MixedConvention, string> = {
  carrier: "carrier",
  pure_only: "pure only",
  exclude_mixed: "excl. mixed",
};

/** One-line summary, e.g. `≥5 reads · ≥1% · codon ≥20 · −3 flags · sum · passing · carrier`. */
export function summarizeResistanceSettings(settings: ResistanceFilterSettings): string {
  const s = normalizeResistanceSettings(settings);
  const parts: string[] = [];
  if (s.minReads > 0) parts.push(`≥${s.minReads} reads`);
  if (s.minSharePct > 0) parts.push(`≥${s.minSharePct}%`);
  if (s.minLocusReads > 0) parts.push(`codon ≥${s.minLocusReads}`);
  if (parts.length === 0) parts.push("no thresholds");
  if (s.dropFlags.length > 0) parts.push(`−${s.dropFlags.length} ${s.dropFlags.length === 1 ? "flag" : "flags"}`);
  const metrics = METRIC_KEYS.filter((k) => s[k] !== null).length;
  if (metrics > 0) parts.push(`${metrics} metric ${metrics === 1 ? "cutoff" : "cutoffs"}`);
  if (s.keepJunction) parts.push("+junction");
  parts.push(OVERLAP_SHORT[s.overlapResolution], COHORT_SHORT[s.cohortScope], MIXED_SHORT[s.mixedConvention]);
  const isDefaultCats = s.categories.length === 1 && s.categories[0] === "drug_resistance";
  if (!isDefaultCats) parts.push(`${s.categories.length} ${s.categories.length === 1 ? "category" : "categories"}`);
  return parts.join(" · ");
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const RESISTANCE_PROFILES_STORAGE_KEY = "twain-resistance-profiles-v1";

export interface ResistanceRunOverride {
  /** May point at a deleted profile; the snapshot then wins. */
  profileId: string;
  /** Profile name at pin time (kept current on rename), for "(deleted · snapshot)" display. */
  profileName: string;
  /** Run-local settings snapshot, so the run stays reproducible if the profile changes or goes away. */
  settings: ResistanceFilterSettings;
}

export interface ResistanceProfileStore {
  version: 1;
  /** Profile used by every run without an override. */
  defaultProfileId: string;
  customProfiles: ResistanceProfile[];
  /** Unsaved edits on top of the default profile (`null` = none). */
  workingSettings: ResistanceFilterSettings | null;
  /** Keyed by `RunRecord.id`. */
  runOverrides: Record<string, ResistanceRunOverride>;
}

/** Where an edit or selection applies: every run without a pin, or one run's pinned override. */
export type ResistanceScopeRef = { scope: "default" } | { scope: "run"; runId: string };

export interface ResolvedResistance {
  /** The default or pinned profile (live copy if it still exists, else rebuilt from the snapshot). */
  profile: ResistanceProfile;
  /** Effective settings: override snapshot, or working copy, or the profile's saved settings. */
  settings: ResistanceFilterSettings;
  scope: "default" | "run";
  /** Effective settings differ from the saved profile. */
  modified: boolean;
  /** The pinned profile was deleted. */
  orphaned: boolean;
  fingerprint: string;
}

/** Minimal `Storage` subset, injectable for tests. */
export interface ResistanceProfileStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function emptyResistanceProfileStore(): ResistanceProfileStore {
  return {
    version: 1,
    defaultProfileId: STANDARD_RESISTANCE_PROFILE_ID,
    customProfiles: [],
    workingSettings: null,
    runOverrides: {},
  };
}

const BUILTIN_IDS = new Set(BUILTIN_RESISTANCE_PROFILES.map((p) => p.id));

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** Validates and normalizes an untrusted store payload (never throws). */
export function normalizeResistanceProfileStore(raw: unknown): ResistanceProfileStore {
  if (!isRecord(raw)) return emptyResistanceProfileStore();
  const seen = new Set<string>();
  const customProfiles: ResistanceProfile[] = [];
  for (const p of Array.isArray(raw.customProfiles) ? raw.customProfiles : []) {
    if (!isRecord(p) || typeof p.id !== "string" || typeof p.name !== "string") continue;
    const name = p.name.trim();
    if (!p.id || !name || BUILTIN_IDS.has(p.id) || seen.has(p.id)) continue;
    seen.add(p.id);
    customProfiles.push({
      id: p.id,
      name,
      description: typeof p.description === "string" && p.description.trim() ? p.description.trim() : undefined,
      builtIn: false,
      updatedAt: typeof p.updatedAt === "number" && Number.isFinite(p.updatedAt) ? p.updatedAt : undefined,
      settings: normalizeResistanceSettings(isRecord(p.settings) ? p.settings : null),
    });
  }
  const defaultProfileId =
    typeof raw.defaultProfileId === "string" && (BUILTIN_IDS.has(raw.defaultProfileId) || seen.has(raw.defaultProfileId))
      ? raw.defaultProfileId
      : STANDARD_RESISTANCE_PROFILE_ID;
  const runOverrides: Record<string, ResistanceRunOverride> = {};
  if (isRecord(raw.runOverrides)) {
    for (const [runId, o] of Object.entries(raw.runOverrides)) {
      if (!isRecord(o) || typeof o.profileId !== "string" || !o.profileId || !isRecord(o.settings)) continue;
      runOverrides[runId] = {
        profileId: o.profileId,
        profileName: typeof o.profileName === "string" && o.profileName.trim() ? o.profileName.trim() : o.profileId,
        settings: normalizeResistanceSettings(o.settings),
      };
    }
  }
  return {
    version: 1,
    defaultProfileId,
    customProfiles,
    workingSettings: isRecord(raw.workingSettings) ? normalizeResistanceSettings(raw.workingSettings) : null,
    runOverrides,
  };
}

function defaultStorage(): ResistanceProfileStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadResistanceProfileStore(storage: ResistanceProfileStorage | null = defaultStorage()): ResistanceProfileStore {
  try {
    const raw = storage?.getItem(RESISTANCE_PROFILES_STORAGE_KEY);
    if (!raw) return emptyResistanceProfileStore();
    return normalizeResistanceProfileStore(JSON.parse(raw));
  } catch {
    return emptyResistanceProfileStore();
  }
}

export function saveResistanceProfileStore(
  store: ResistanceProfileStore,
  storage: ResistanceProfileStorage | null = defaultStorage()
): void {
  try {
    storage?.setItem(RESISTANCE_PROFILES_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore quota / restricted-storage errors.
  }
}

/** Built-ins first, then custom profiles in creation order. */
export function getAllResistanceProfiles(store: ResistanceProfileStore): ResistanceProfile[] {
  return [...BUILTIN_RESISTANCE_PROFILES, ...store.customProfiles];
}

function findProfile(store: ResistanceProfileStore, id: string): ResistanceProfile | undefined {
  return getAllResistanceProfiles(store).find((p) => p.id === id);
}

/** Looks up a profile, falling back to Standard. */
export function getResistanceProfile(store: ResistanceProfileStore, id: string): ResistanceProfile {
  return findProfile(store, id) ?? BUILTIN_RESISTANCE_PROFILES[0]!;
}

export function resolveRunResistance(store: ResistanceProfileStore, runId: string | null | undefined): ResolvedResistance {
  const override = runId != null ? store.runOverrides[runId] : undefined;
  if (override) {
    const live = findProfile(store, override.profileId);
    const settings = normalizeResistanceSettings(override.settings);
    const profile: ResistanceProfile = live ?? {
      id: override.profileId,
      name: override.profileName,
      builtIn: false,
      settings,
    };
    return {
      profile,
      settings,
      scope: "run",
      modified: live ? !resistanceSettingsEqual(settings, live.settings) : false,
      orphaned: !live,
      fingerprint: fingerprintResistanceSettings(settings),
    };
  }
  const profile = getResistanceProfile(store, store.defaultProfileId);
  const settings = normalizeResistanceSettings(store.workingSettings ?? profile.settings);
  return {
    profile,
    settings,
    scope: "default",
    modified: !resistanceSettingsEqual(settings, profile.settings),
    orphaned: false,
    fingerprint: fingerprintResistanceSettings(settings),
  };
}

function effective(store: ResistanceProfileStore, ref: ResistanceScopeRef): ResolvedResistance {
  return resolveRunResistance(store, ref.scope === "run" ? ref.runId : null);
}

function pin(store: ResistanceProfileStore, runId: string, profile: ResistanceProfile, settings: ResistanceFilterSettings): ResistanceProfileStore {
  return {
    ...store,
    runOverrides: {
      ...store.runOverrides,
      [runId]: { profileId: profile.id, profileName: profile.name, settings: normalizeResistanceSettings(settings) },
    },
  };
}

/** Selects a profile as the default (discarding the working copy) or pins it to one run. */
export function selectResistanceProfile(store: ResistanceProfileStore, ref: ResistanceScopeRef, profileId: string): ResistanceProfileStore {
  const profile = findProfile(store, profileId);
  if (!profile) return store;
  if (ref.scope === "run") return pin(store, ref.runId, profile, profile.settings);
  return { ...store, defaultProfileId: profile.id, workingSettings: null };
}

/**
 * Applies an edit to the working copy (default scope) or to the run's override snapshot (run scope,
 * creating a pin to the current default profile when the run had none). Saved profiles never change.
 */
export function updateResistanceSettings(
  store: ResistanceProfileStore,
  ref: ResistanceScopeRef,
  patch: Partial<ResistanceFilterSettings>
): ResistanceProfileStore {
  const cur = effective(store, ref);
  const next = normalizeResistanceSettings({ ...cur.settings, ...patch });
  if (ref.scope === "run") return pin(store, ref.runId, cur.profile, next);
  return {
    ...store,
    workingSettings: resistanceSettingsEqual(next, cur.profile.settings) ? null : next,
  };
}

interface NewProfileOptions {
  id?: string;
  now?: number;
}

function newProfileId(): string {
  const rand = Math.floor(Math.random() * 36 ** 4).toString(36).padStart(4, "0");
  return `res_${Date.now().toString(36)}_${rand}`;
}

/** Writes the effective settings into the selected custom profile. No-op for built-ins or when unmodified. */
export function saveResistanceProfile(
  store: ResistanceProfileStore,
  ref: ResistanceScopeRef,
  opts: { now?: number } = {}
): ResistanceProfileStore {
  const cur = effective(store, ref);
  if (cur.profile.builtIn || cur.orphaned || !cur.modified) return store;
  const updatedAt = opts.now ?? Date.now();
  const customProfiles = store.customProfiles.map((p) =>
    p.id === cur.profile.id ? { ...p, settings: cur.settings, updatedAt } : p
  );
  return { ...store, customProfiles, workingSettings: ref.scope === "default" ? null : store.workingSettings };
}

/** Creates a custom profile from the effective settings and selects it in the same scope. */
export function saveResistanceProfileAsNew(
  store: ResistanceProfileStore,
  ref: ResistanceScopeRef,
  name: string,
  opts: NewProfileOptions = {}
): ResistanceProfileStore {
  const cur = effective(store, ref);
  return addAndSelect(store, ref, name.trim() || "Custom profile", cur.settings, opts);
}

function addAndSelect(
  store: ResistanceProfileStore,
  ref: ResistanceScopeRef,
  name: string,
  settings: ResistanceFilterSettings,
  opts: NewProfileOptions
): ResistanceProfileStore {
  const profile: ResistanceProfile = {
    id: opts.id ?? newProfileId(),
    name,
    builtIn: false,
    updatedAt: opts.now ?? Date.now(),
    settings: normalizeResistanceSettings(settings),
  };
  return selectResistanceProfile({ ...store, customProfiles: [...store.customProfiles, profile] }, ref, profile.id);
}

/** Copies a profile's saved settings into `"<name> copy"` and selects it. */
export function duplicateResistanceProfile(
  store: ResistanceProfileStore,
  ref: ResistanceScopeRef,
  profileId: string,
  opts: NewProfileOptions = {}
): ResistanceProfileStore {
  const src = findProfile(store, profileId);
  if (!src) return store;
  return addAndSelect(store, ref, `${src.name} copy`, src.settings, opts);
}

/** Renames a custom profile (and the pinned-name label of runs pinned to it). */
export function renameResistanceProfile(store: ResistanceProfileStore, profileId: string, name: string): ResistanceProfileStore {
  const clean = name.trim();
  if (!clean || !store.customProfiles.some((p) => p.id === profileId)) return store;
  const runOverrides = Object.fromEntries(
    Object.entries(store.runOverrides).map(([k, o]) => [k, o.profileId === profileId ? { ...o, profileName: clean } : o])
  );
  return {
    ...store,
    customProfiles: store.customProfiles.map((p) => (p.id === profileId ? { ...p, name: clean } : p)),
    runOverrides,
  };
}

/** Makes a profile the default. With `runId`, also removes that run's pin (promote from run scope). */
export function setDefaultResistanceProfile(
  store: ResistanceProfileStore,
  profileId: string,
  runId?: string | null
): ResistanceProfileStore {
  if (!findProfile(store, profileId)) return store;
  const next: ResistanceProfileStore = { ...store, defaultProfileId: profileId, workingSettings: null };
  return runId != null ? clearRunOverride(next, runId) : next;
}

/** Deletes a custom profile. Pinned runs keep their snapshot; a deleted default falls back to Standard. */
export function deleteResistanceProfile(store: ResistanceProfileStore, profileId: string): ResistanceProfileStore {
  if (!store.customProfiles.some((p) => p.id === profileId)) return store;
  const wasDefault = store.defaultProfileId === profileId;
  return {
    ...store,
    customProfiles: store.customProfiles.filter((p) => p.id !== profileId),
    defaultProfileId: wasDefault ? STANDARD_RESISTANCE_PROFILE_ID : store.defaultProfileId,
    workingSettings: wasDefault ? null : store.workingSettings,
  };
}

/** Drops the working copy, or re-snapshots the run's override from its live profile. */
export function resetResistanceProfile(store: ResistanceProfileStore, ref: ResistanceScopeRef): ResistanceProfileStore {
  if (ref.scope === "default") return store.workingSettings ? { ...store, workingSettings: null } : store;
  const o = store.runOverrides[ref.runId];
  const live = o ? findProfile(store, o.profileId) : undefined;
  return o && live ? pin(store, ref.runId, live, live.settings) : store;
}

export function clearRunOverride(store: ResistanceProfileStore, runId: string): ResistanceProfileStore {
  if (!(runId in store.runOverrides)) return store;
  const { [runId]: _removed, ...runOverrides } = store.runOverrides;
  return { ...store, runOverrides };
}

/** Removes overrides for runs that no longer exist. Returns the same store when nothing changes. */
export function pruneRunOverrides(store: ResistanceProfileStore, liveRunIds: Iterable<string>): ResistanceProfileStore {
  const live = new Set(liveRunIds);
  const entries = Object.entries(store.runOverrides);
  const kept = entries.filter(([runId]) => live.has(runId));
  return kept.length === entries.length ? store : { ...store, runOverrides: Object.fromEntries(kept) };
}

/** Run ids pinned to a profile (for the delete confirmation). */
export function runsPinnedToProfile(store: ResistanceProfileStore, profileId: string): string[] {
  return Object.entries(store.runOverrides)
    .filter(([, o]) => o.profileId === profileId)
    .map(([runId]) => runId);
}

// ---------------------------------------------------------------------------
// Export Studio sync
// ---------------------------------------------------------------------------

/** Resistance-only fields carried alongside `ExportProfileSettings` (Export Studio v4 adds them). */
export type ResistanceExportFields = Pick<
  ResistanceFilterSettings,
  | "overlapResolution"
  | "upstreamFsHandling"
  | "structuralVariantHandling"
  | "discordanceAction"
  | "wsafDivergenceWarn"
  | "pigeonholeMinCis"
  | "profileDenominator"
  | "cohortScope"
  | "mixedConvention"
  | "categories"
>;

export type ResistanceExportSettings = ExportProfileSettings & ResistanceExportFields;

const RESISTANCE_SUMMARY_EXPORT_SETTINGS: ExportProfileSettings = BUILTIN_EXPORT_PROFILES.find(
  (p) => p.id === "builtin:resistance-summary"
)!.settings;

/**
 * Copies every resistance field onto an Export Studio draft (dataset forced to `resistance`).
 * Columns are kept when `base` is already a resistance draft. Lossless:
 * `exportSettingsToResistanceSettings(resistanceSettingsToExportSettings(rs, b))` equals
 * `normalizeResistanceSettings(rs)` for any `rs` and `b`.
 */
export function resistanceSettingsToExportSettings(
  settings: ResistanceFilterSettings,
  base: ExportProfileSettings = RESISTANCE_SUMMARY_EXPORT_SETTINGS
): ResistanceExportSettings {
  const s = normalizeResistanceSettings(settings);
  return {
    ...base,
    dataset: "resistance",
    collapse: "core",
    granularity: "collapsed",
    dropUncollapsedStutter: false,
    keepLowScore: false,
    columns:
      base.dataset === "resistance"
        ? base.columns.map((c) => ({ ...c }))
        : defaultColumnsFor("resistance", "core", "collapsed"),
    minReads: s.minReads,
    minSharePct: s.minSharePct,
    minLocusReads: s.minLocusReads,
    dropFlags: [...s.dropFlags],
    keepJunction: s.keepJunction,
    minAlnIdentityPct: s.minAlnIdentityPct,
    minAlnScore: s.minAlnScore,
    maxLog10Tail: s.maxLog10Tail,
    maxChimeraScore: s.maxChimeraScore,
    maxCrosstalkP: s.maxCrosstalkP,
    maxPlateMatchPct: s.maxPlateMatchPct,
    maxDamageDelta: s.maxDamageDelta,
    maxSingleReadRatio: s.maxSingleReadRatio,
    maxStutterRate: s.maxStutterRate,
    overlapResolution: s.overlapResolution,
    upstreamFsHandling: s.upstreamFsHandling,
    structuralVariantHandling: s.structuralVariantHandling,
    discordanceAction: s.discordanceAction,
    wsafDivergenceWarn: s.wsafDivergenceWarn,
    pigeonholeMinCis: s.pigeonholeMinCis,
    profileDenominator: s.profileDenominator,
    cohortScope: s.cohortScope,
    mixedConvention: s.mixedConvention,
    categories: [...s.categories],
  };
}

/** Reads resistance settings back out of an Export Studio draft; missing resistance fields take Standard defaults. */
export function exportSettingsToResistanceSettings(
  es: ExportProfileSettings & Partial<ResistanceExportFields>
): ResistanceFilterSettings {
  return normalizeResistanceSettings({
    minReads: es.minReads,
    minSharePct: es.minSharePct,
    minLocusReads: es.minLocusReads,
    dropFlags: es.dropFlags as CallerFlag[],
    keepJunction: es.keepJunction,
    minAlnIdentityPct: es.minAlnIdentityPct,
    minAlnScore: es.minAlnScore,
    maxLog10Tail: es.maxLog10Tail,
    maxChimeraScore: es.maxChimeraScore,
    maxCrosstalkP: es.maxCrosstalkP,
    maxPlateMatchPct: es.maxPlateMatchPct,
    maxDamageDelta: es.maxDamageDelta,
    maxSingleReadRatio: es.maxSingleReadRatio,
    maxStutterRate: es.maxStutterRate,
    overlapResolution: es.overlapResolution,
    upstreamFsHandling: es.upstreamFsHandling,
    structuralVariantHandling: es.structuralVariantHandling,
    discordanceAction: es.discordanceAction,
    wsafDivergenceWarn: es.wsafDivergenceWarn,
    pigeonholeMinCis: es.pigeonholeMinCis,
    profileDenominator: es.profileDenominator,
    cohortScope: es.cohortScope,
    mixedConvention: es.mixedConvention,
    categories: es.categories,
  });
}

/** Loads the stored profile store, prunes overrides for runs not in `liveRunIds`, and saves if anything changed. */
export function pruneStoredRunOverrides(
  liveRunIds: Iterable<string>,
  storage: ResistanceProfileStorage | null = defaultStorage()
): ResistanceProfileStore {
  const store = loadResistanceProfileStore(storage);
  const pruned = pruneRunOverrides(store, liveRunIds);
  if (pruned !== store) saveResistanceProfileStore(pruned, storage);
  return pruned;
}
