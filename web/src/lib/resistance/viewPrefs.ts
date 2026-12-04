/**
 * Per-view layout preferences from the Resistance `View ▾` menu. Stored in localStorage
 * (`twain-resistance-view-v1`), not in the URL, because they are personal layout choices.
 */
export const RESISTANCE_VIEW_PREFS_KEY = "twain-resistance-view-v1";

export interface ResistanceViewPrefs {
  overview: {
    meanWsaf: boolean;
    monoclonal: boolean;
    medianDepth: boolean;
    noCall: boolean;
    uncallable: boolean;
    discordant: boolean;
    targets: boolean;
  };
  matrix: {
    /** `true` = key markers only, `false` = every codon in scope. */
    keyMarkersOnly: boolean;
    showExcluded: boolean;
    showComposites: boolean;
    controlsCollapsed: boolean;
  };
}

export const DEFAULT_RESISTANCE_VIEW_PREFS: ResistanceViewPrefs = {
  overview: { meanWsaf: true, monoclonal: false, medianDepth: false, noCall: false, uncallable: false, discordant: false, targets: false },
  matrix: { keyMarkersOnly: true, showExcluded: false, showComposites: false, controlsCollapsed: false },
};

interface PrefsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): PrefsStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function pickBools<T extends Record<string, boolean>>(raw: unknown, defaults: T): T {
  const src = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out = { ...defaults };
  for (const k of Object.keys(defaults) as (keyof T)[]) {
    const v = src[k as string];
    if (typeof v === "boolean") out[k] = v as T[keyof T];
  }
  return out;
}

export function normalizeResistanceViewPrefs(raw: unknown): ResistanceViewPrefs {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    overview: pickBools(r.overview, DEFAULT_RESISTANCE_VIEW_PREFS.overview),
    matrix: pickBools(r.matrix, DEFAULT_RESISTANCE_VIEW_PREFS.matrix),
  };
}

export function loadResistanceViewPrefs(storage: PrefsStorage | null = defaultStorage()): ResistanceViewPrefs {
  try {
    const raw = storage?.getItem(RESISTANCE_VIEW_PREFS_KEY);
    return raw ? normalizeResistanceViewPrefs(JSON.parse(raw)) : DEFAULT_RESISTANCE_VIEW_PREFS;
  } catch {
    return DEFAULT_RESISTANCE_VIEW_PREFS;
  }
}

export function saveResistanceViewPrefs(prefs: ResistanceViewPrefs, storage: PrefsStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(RESISTANCE_VIEW_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore quota / restricted-storage errors.
  }
}
