export interface QcThresholds {
  // Sample QC
  samplePassLociPct: number; // default 80
  sampleFailLociPct: number; // default 50
  sampleMinDepth: number; // default 20
  sampleLowMergePct: number; // default 40

  // Controls
  negMaxLoci: number; // default 2
  negMaxPairsPctOfMedian: number; // default 1 (% of median non-neg merged pairs)
  negMaxPairsFloor: number; // default 50
  negMaxPairsCap: number; // default 500
  posMinLociPct: number; // default 75
  posMinDepth: number; // default 50

  // Pools & Loci
  poolDropoutMaxPct: number; // default 10 (pool dropped if < this % while another pool >= poolActiveMinPct)
  poolActiveMinPct: number; // default 50
  locusWarnDropoutPct: number; // default 20
  locusLowDropoutPct: number; // default 40
  locusWarnDepth: number; // default 100
  locusLowDepth: number; // default 30

  // Run-level verdict
  runPassRateWarnPct: number; // default 90
  runPassRateFailPct: number; // default 75
}

export interface QcProfile {
  id: string;
  name: string;
  description?: string;
  builtIn?: boolean;
  thresholds: QcThresholds;
}

export const DEFAULT_QC_THRESHOLDS: QcThresholds = {
  samplePassLociPct: 80,
  sampleFailLociPct: 50,
  sampleMinDepth: 20,
  sampleLowMergePct: 40,

  negMaxLoci: 2,
  negMaxPairsPctOfMedian: 1,
  negMaxPairsFloor: 50,
  negMaxPairsCap: 500,
  posMinLociPct: 75,
  posMinDepth: 50,

  poolDropoutMaxPct: 10,
  poolActiveMinPct: 50,
  locusWarnDropoutPct: 20,
  locusLowDropoutPct: 40,
  locusWarnDepth: 100,
  locusLowDepth: 30,

  runPassRateWarnPct: 90,
  runPassRateFailPct: 75,
};

export const BUILTIN_QC_PROFILES: QcProfile[] = [
  {
    id: "builtin:standard",
    name: "Standard",
    description: "Balanced defaults for routine MADHatTeR / PfPHAST surveillance runs.",
    builtIn: true,
    thresholds: { ...DEFAULT_QC_THRESHOLDS },
  },
  {
    id: "builtin:strict",
    name: "Strict (Clinical)",
    description: "Tighter coverage, depth, and negative-control cutoffs for high-stringency studies.",
    builtIn: true,
    thresholds: {
      ...DEFAULT_QC_THRESHOLDS,
      samplePassLociPct: 90,
      sampleFailLociPct: 70,
      sampleMinDepth: 50,
      sampleLowMergePct: 50,
      negMaxLoci: 1,
      negMaxPairsPctOfMedian: 0.5,
      negMaxPairsFloor: 25,
      negMaxPairsCap: 200,
      posMinLociPct: 85,
      posMinDepth: 100,
      locusWarnDropoutPct: 15,
      locusLowDropoutPct: 30,
      locusWarnDepth: 150,
      locusLowDepth: 50,
      runPassRateWarnPct: 95,
      runPassRateFailPct: 85,
    },
  },
  {
    id: "builtin:low-density",
    name: "Low-Density / DBS",
    description: "Relaxed locus coverage and depth cutoffs for low-parasitemia dried blood spots.",
    builtIn: true,
    thresholds: {
      ...DEFAULT_QC_THRESHOLDS,
      samplePassLociPct: 60,
      sampleFailLociPct: 30,
      sampleMinDepth: 10,
      sampleLowMergePct: 30,
      posMinLociPct: 70,
      posMinDepth: 30,
      locusWarnDropoutPct: 30,
      locusLowDropoutPct: 55,
      locusWarnDepth: 50,
      locusLowDepth: 15,
      runPassRateWarnPct: 80,
      runPassRateFailPct: 60,
    },
  },
];

const STORAGE_KEY = "twain-qc-profiles-v1";

export interface QcProfileStore {
  activeProfileId: string;
  customProfiles: QcProfile[];
  /** Non-null when user tweaked values on a built-in profile before saving as a new custom profile. */
  workingThresholds: QcThresholds | null;
}

function clampNum(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function normalizeQcThresholds(raw?: Partial<QcThresholds> | null): QcThresholds {
  const r = raw ?? {};
  const d = DEFAULT_QC_THRESHOLDS;
  const samplePassLociPct = clampNum(r.samplePassLociPct, d.samplePassLociPct, 1, 100);
  const sampleFailLociPct = Math.min(
    samplePassLociPct,
    clampNum(r.sampleFailLociPct, d.sampleFailLociPct, 0, 100)
  );
  const negMaxPairsFloor = clampNum(r.negMaxPairsFloor, d.negMaxPairsFloor, 0, 100000);
  const negMaxPairsCap = Math.max(
    negMaxPairsFloor,
    clampNum(r.negMaxPairsCap, d.negMaxPairsCap, 0, 1000000)
  );
  const locusWarnDropoutPct = clampNum(r.locusWarnDropoutPct, d.locusWarnDropoutPct, 0, 100);
  const locusLowDropoutPct = Math.max(
    locusWarnDropoutPct,
    clampNum(r.locusLowDropoutPct, d.locusLowDropoutPct, 0, 100)
  );
  const locusLowDepth = clampNum(r.locusLowDepth, d.locusLowDepth, 0, 100000);
  const locusWarnDepth = Math.max(
    locusLowDepth,
    clampNum(r.locusWarnDepth, d.locusWarnDepth, 0, 100000)
  );
  const runPassRateWarnPct = clampNum(r.runPassRateWarnPct, d.runPassRateWarnPct, 0, 100);
  const runPassRateFailPct = Math.min(
    runPassRateWarnPct,
    clampNum(r.runPassRateFailPct, d.runPassRateFailPct, 0, 100)
  );

  return {
    samplePassLociPct,
    sampleFailLociPct,
    sampleMinDepth: clampNum(r.sampleMinDepth, d.sampleMinDepth, 0, 100000),
    sampleLowMergePct: clampNum(r.sampleLowMergePct, d.sampleLowMergePct, 0, 100),

    negMaxLoci: Math.round(clampNum(r.negMaxLoci, d.negMaxLoci, 0, 500)),
    negMaxPairsPctOfMedian: clampNum(r.negMaxPairsPctOfMedian, d.negMaxPairsPctOfMedian, 0, 100),
    negMaxPairsFloor: Math.round(negMaxPairsFloor),
    negMaxPairsCap: Math.round(negMaxPairsCap),
    posMinLociPct: clampNum(r.posMinLociPct, d.posMinLociPct, 0, 100),
    posMinDepth: clampNum(r.posMinDepth, d.posMinDepth, 0, 100000),

    poolDropoutMaxPct: clampNum(r.poolDropoutMaxPct, d.poolDropoutMaxPct, 0, 100),
    poolActiveMinPct: clampNum(r.poolActiveMinPct, d.poolActiveMinPct, 0, 100),
    locusWarnDropoutPct,
    locusLowDropoutPct,
    locusWarnDepth,
    locusLowDepth,

    runPassRateWarnPct,
    runPassRateFailPct,
  };
}

export function thresholdsEqual(a: QcThresholds, b: QcThresholds): boolean {
  return (Object.keys(DEFAULT_QC_THRESHOLDS) as Array<keyof QcThresholds>).every(
    (k) => a[k] === b[k]
  );
}

export function getAllProfiles(store: QcProfileStore): QcProfile[] {
  return [...BUILTIN_QC_PROFILES, ...store.customProfiles];
}

export function getActiveProfile(store: QcProfileStore): QcProfile {
  const all = getAllProfiles(store);
  return all.find((p) => p.id === store.activeProfileId) ?? BUILTIN_QC_PROFILES[0]!;
}

export function getEffectiveThresholds(store: QcProfileStore): QcThresholds {
  const profile = getActiveProfile(store);
  if (profile.builtIn && store.workingThresholds) {
    return normalizeQcThresholds(store.workingThresholds);
  }
  return normalizeQcThresholds(profile.thresholds);
}

export function loadQcProfileStore(): QcProfileStore {
  const fallback: QcProfileStore = {
    activeProfileId: BUILTIN_QC_PROFILES[0]!.id,
    customProfiles: [],
    workingThresholds: null,
  };
  if (typeof localStorage === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<QcProfileStore>;
    const customProfiles: QcProfile[] = Array.isArray(parsed.customProfiles)
      ? parsed.customProfiles
          .filter(
            (p): p is QcProfile =>
              Boolean(p && typeof p.id === "string" && typeof p.name === "string" && p.thresholds)
          )
          .map((p) => ({
            id: p.id,
            name: p.name.trim() || "Custom",
            description: typeof p.description === "string" ? p.description : undefined,
            builtIn: false,
            thresholds: normalizeQcThresholds(p.thresholds),
          }))
      : [];
    const allIds = new Set([...BUILTIN_QC_PROFILES.map((p) => p.id), ...customProfiles.map((p) => p.id)]);
    const activeProfileId =
      typeof parsed.activeProfileId === "string" && allIds.has(parsed.activeProfileId)
        ? parsed.activeProfileId
        : BUILTIN_QC_PROFILES[0]!.id;
    const workingThresholds = parsed.workingThresholds
      ? normalizeQcThresholds(parsed.workingThresholds)
      : null;
    return { activeProfileId, customProfiles, workingThresholds };
  } catch {
    return fallback;
  }
}

export function saveQcProfileStore(store: QcProfileStore): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // ignore storage quota errors
  }
}
