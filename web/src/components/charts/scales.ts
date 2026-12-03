import { DEFAULT_QC_THRESHOLDS, type QcThresholds } from "../../lib/qcThresholds";
import type { LocusQcRow, SampleQcRow } from "../../types";

export type PointShape = "circle" | "diamond" | "square";

export interface AxisThreshold {
  value: number;
  label: string;
  severity: "warn" | "fail";
  /** Direction of the bad region relative to `value` (default: "below"). */
  badSide?: "below" | "above";
}

export interface MetricAxis<T> {
  id: string;
  label: string;
  shortLabel: string;
  getValue: (item: T) => number;
  scale?: "linear" | "log";
  /** "count" axes use linear integer ticks with deterministic jitter to reveal overlaps. */
  kind?: "continuous" | "count" | "percent";
  /** Full fixed domain used when domainMode === "full". */
  fullDomain?: [number, number];
  formatTick?: (v: number) => string;
  formatValue?: (v: number) => string;
  thresholds?: AxisThreshold[];
}

/**
 * Unified non-conflicting categorical pool palette (CSS variables with light & dark variants).
 * Intentionally avoids status blue/amber/red so pool colors never collide with QC status.
 */
export const POOL_COLOR_VARS = [
  "var(--viz-teal)",
  "var(--viz-violet)",
  "var(--viz-pink)",
  "var(--viz-olive)",
  "var(--viz-sky)",
  "var(--viz-indigo)",
] as const;

export const STATUS_COLOR_VARS = {
  pass: "var(--viz-pass)",
  warn: "var(--viz-warn)",
  fail: "var(--viz-fail)",
  negOk: "var(--viz-neg)",
} as const;

/** Unified sample color by QC status (controls are distinguished by shape, not a separate hue). */
export function sampleStatusColor(s: SampleQcRow): string {
  switch (s.status) {
    case "neg-fail":
    case "fail":
      return STATUS_COLOR_VARS.fail;
    case "neg-ok":
      return STATUS_COLOR_VARS.negOk;
    case "pos-warn":
    case "warn":
      return STATUS_COLOR_VARS.warn;
    case "pos-ok":
    case "pass":
    default:
      return STATUS_COLOR_VARS.pass;
  }
}

export function samplePointShape(s: SampleQcRow): PointShape {
  if (s.role === "neg") return "diamond";
  if (s.role === "pos") return "square";
  return "circle";
}

export function locusStatusColor(l: LocusQcRow): string {
  if (l.status === "low") return STATUS_COLOR_VARS.fail;
  if (l.status === "warn") return STATUS_COLOR_VARS.warn;
  return STATUS_COLOR_VARS.pass;
}

/** Clean compact number formatting (`1k`, `2.5k`, `10k`, `1.2M` — never `1.0k`). */
export function formatCompact(v: number): string {
  if (!Number.isFinite(v)) return "0";
  const abs = Math.abs(v);
  if (abs >= 1_000_000) {
    const m = v / 1_000_000;
    const s = Math.abs(m) >= 10 ? m.toFixed(0) : m.toFixed(1).replace(/\.0$/, "");
    return `${s}M`;
  }
  if (abs >= 1_000) {
    const k = v / 1_000;
    const s = Math.abs(k) >= 10 ? k.toFixed(0) : k.toFixed(1).replace(/\.0$/, "");
    return `${s}k`;
  }
  if (abs > 0 && abs < 10 && !Number.isInteger(v)) {
    return v.toFixed(1).replace(/\.0$/, "");
  }
  return String(Math.round(v));
}

/** Deterministic FNV-1a jitter in `[-amplitude, +amplitude]` seeded by item ID and salt. */
export function deterministicJitter(id: string, amplitude = 0.28, salt = ""): number {
  let h = 2166136261;
  const key = `${id}\0${salt}`;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  // Map unsigned 32-bit int to [-1, 1]
  const u = ((h >>> 0) / 0xffffffff) * 2 - 1;
  return u * amplitude;
}

export function niceLinearTicks(min: number, max: number, targetCount = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  if (max <= min) return [min];
  const span = max - min;
  const rawStep = span / Math.max(2, targetCount);
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  let step: number;
  if (norm <= 1.2) step = 1 * mag;
  else if (norm <= 2.5) step = 2 * mag;
  else if (norm <= 5.5) step = 5 * mag;
  else step = 10 * mag;

  const start = Math.ceil(min / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= max + step * 1e-6 && ticks.length < 12; v += step) {
    const clean = Math.abs(v) < 1e-10 ? 0 : Number(v.toPrecision(10));
    ticks.push(clean);
  }
  return ticks.length > 0 ? ticks : [min, max];
}

export function niceIntegerTicks(min: number, max: number, targetCount = 6): number[] {
  const lo = Math.floor(Math.max(0, min));
  const hi = Math.ceil(Math.max(lo + 1, max));
  const span = hi - lo;
  if (span <= targetCount) {
    const out: number[] = [];
    for (let v = lo; v <= hi; v++) out.push(v);
    return out;
  }
  const rawStep = Math.ceil(span / targetCount);
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  const step = norm <= 1 ? mag : norm <= 2 ? 2 * mag : norm <= 5 ? 5 * mag : 10 * mag;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi && out.length < 12; v += step) {
    out.push(v);
  }
  if (out[0] !== lo && lo === 0) out.unshift(0);
  return out;
}

export interface ComputedAxisScale {
  scale: "linear" | "log";
  kind: "continuous" | "count" | "percent";
  /** True when a log axis has >=1 zero value and reserves a dedicated zero lane. */
  hasZeroLane: boolean;
  /** Positive domain for log scale, or linear [min, max]. */
  min: number;
  max: number;
  majorTicks: number[];
  minorTicks: number[];
  /** Maps a raw numeric value to pixel coordinate along [rangeStart, rangeEnd]. */
  toPx: (v: number) => number;
  /** Maps a pixel coordinate back to raw numeric value (for brush hit testing). */
  fromPx: (px: number) => number;
  /** Pixel position of the axis-break divider when `hasZeroLane` is true. */
  zeroBreakPx: number | null;
  /** Pixel position of the zero-lane center when `hasZeroLane` is true. */
  zeroLanePx: number | null;
}

/**
 * Computes a pixel-exact linear or log10 scale with:
 * - Data-fitted positive domains on log axes + a dedicated 0-gutter behind an axis break
 *   so zero-depth samples/loci never crush positive clusters into a single smear.
 * - Clean decade major ticks + 2×/5× minor ticks on log axes.
 * - Integer ticks on count axes (MOI, Unique Alleles, Flags).
 * - Fit vs Full domain mode for continuous / percent axes.
 */
export function computeAxisScale(
  values: readonly number[],
  opts: {
    scale?: "linear" | "log";
    kind?: "continuous" | "count" | "percent";
    fullDomain?: [number, number];
    thresholds?: readonly AxisThreshold[];
    domainMode?: "fit" | "full";
    rangeStart: number;
    rangeEnd: number;
    targetTicks?: number;
  }
): ComputedAxisScale {
  const scale = opts.scale ?? "linear";
  const kind = opts.kind ?? "continuous";
  const domainMode = opts.domainMode ?? "fit";
  const rangeStart = opts.rangeStart;
  const rangeEnd = opts.rangeEnd;
  const dir = rangeEnd >= rangeStart ? 1 : -1;
  const spanPx = Math.abs(rangeEnd - rangeStart);

  const finite = values.filter((v) => Number.isFinite(v));
  const threshVals = (opts.thresholds ?? []).map((t) => t.value).filter((v) => Number.isFinite(v));

  if (scale === "log") {
    const positives = finite.filter((v) => v > 0);
    const hasZero = finite.some((v) => v <= 0);
    const lanePx = hasZero ? Math.min(20, Math.max(14, spanPx * 0.06)) : 0;
    const gapPx = hasZero ? 6 : 0;
    const zeroLanePx = hasZero ? rangeStart + dir * (lanePx * 0.5) : null;
    const zeroBreakPx = hasZero ? rangeStart + dir * (lanePx + gapPx * 0.5) : null;
    const posStart = rangeStart + dir * (lanePx + gapPx);
    const posEnd = rangeEnd;

    const allPos = [...positives, ...threshVals.filter((v) => v > 0)];
    let minPos = allPos.length > 0 ? Math.min(...allPos) : 1;
    let maxPos = allPos.length > 0 ? Math.max(...allPos) : 100;
    if (domainMode === "full") {
      minPos = Math.min(1, minPos);
    }
    const domMin = Math.max(0.5, minPos * 0.6);
    let domMax = Math.max(domMin * 10, maxPos * 1.35);
    if (positives.length > 0 && Math.max(...positives) === Math.min(...positives)) {
      domMax = Math.max(domMax, positives[0]! * 2);
    }

    const logMin = Math.log10(domMin);
    const logMax = Math.log10(domMax);
    const logSpan = Math.max(1e-6, logMax - logMin);

    const minExp = Math.floor(logMin);
    const maxExp = Math.ceil(logMax);
    const majorTicks: number[] = [];
    const minorTicks: number[] = [];
    for (let e = minExp; e <= maxExp; e++) {
      const base = Math.pow(10, e);
      if (base >= domMin * 0.999 && base <= domMax * 1.001) {
        majorTicks.push(base);
      }
      for (const mult of [2, 5]) {
        const mv = base * mult;
        if (mv > domMin && mv < domMax) {
          minorTicks.push(mv);
        }
      }
    }
    // If span is < 1 decade (no exact power of 10 inside), promote 2×/5× minors to majors
    if (majorTicks.length < 2) {
      const promoted = [...majorTicks, ...minorTicks].sort((a, b) => a - b);
      majorTicks.length = 0;
      for (const t of promoted) majorTicks.push(t);
    }

    const toPx = (v: number): number => {
      if (!Number.isFinite(v) || v <= 0) {
        return zeroLanePx ?? posStart;
      }
      const lv = Math.log10(Math.max(domMin, v));
      const frac = Math.max(0, Math.min(1, (lv - logMin) / logSpan));
      return posStart + frac * (posEnd - posStart);
    };

    const fromPx = (px: number): number => {
      if (hasZero && zeroBreakPx !== null) {
        if ((dir > 0 && px <= zeroBreakPx) || (dir < 0 && px >= zeroBreakPx)) {
          return 0;
        }
      }
      const frac = (px - posStart) / Math.max(1e-6, Math.abs(posEnd - posStart)) * dir;
      return Math.pow(10, logMin + Math.max(0, Math.min(1, frac)) * logSpan);
    };

    return {
      scale: "log",
      kind,
      hasZeroLane: hasZero,
      min: domMin,
      max: domMax,
      majorTicks,
      minorTicks,
      toPx,
      fromPx,
      zeroBreakPx,
      zeroLanePx,
    };
  }

  // Linear scale (continuous, percent, or integer count)
  let domMin: number;
  let domMax: number;

  if (kind === "count") {
    const hi = finite.length > 0 ? Math.max(...finite, ...threshVals) : 1;
    domMin = 0;
    domMax = Math.max(2, Math.ceil(hi) + 0.6);
    if (hi > 0 && hi <= 1) domMax = 2.4;
    domMin = -0.45; // padding so 0-count points don't clip the axis line
  } else if (kind === "percent") {
    const all = [...finite, ...threshVals];
    if (all.length === 0 || domainMode === "full") {
      domMin = -2;
      domMax = 104;
    } else {
      const lo = Math.min(...all);
      const hi = Math.max(...all);
      const pad = Math.max(4, (hi - lo) * 0.1);
      domMin = Math.max(0, Math.floor((lo - pad) / 5) * 5);
      const rawMax = Math.ceil((hi + pad) / 5) * 5;
      domMax = hi >= 96 ? 104 : Math.min(104, rawMax);
      if (domMax - domMin < 18) {
        domMin = Math.max(0, Math.min(domMin, 100 - 20));
      }
      if (domMin === 0 && lo <= 2) {
        domMin = -2;
      }
    }
  } else {
    const all = [...finite, ...threshVals];
    if (all.length === 0) {
      domMin = opts.fullDomain?.[0] ?? 0;
      domMax = opts.fullDomain?.[1] ?? 1;
    } else {
      const lo = Math.min(...all);
      const hi = Math.max(...all);
      const pad = Math.max(hi * 0.08, (hi - lo) * 0.1, 0.05);
      domMin = lo >= 0 && lo - pad <= 0 ? 0 : lo - pad;
      domMax = hi + pad;
      if (domMax <= domMin) domMax = domMin + 1;
    }
  }

  const domSpan = Math.max(1e-6, domMax - domMin);
  const majorTicks =
    kind === "count"
      ? niceIntegerTicks(0, Math.floor(domMax), opts.targetTicks ?? 6)
      : kind === "percent"
        ? niceLinearTicks(Math.max(0, domMin), Math.min(100, domMax), opts.targetTicks ?? 5)
        : niceLinearTicks(domMin, domMax, opts.targetTicks ?? 5);

  const toPx = (v: number): number => {
    const safe = Number.isFinite(v) ? v : domMin;
    const frac = Math.max(0, Math.min(1, (safe - domMin) / domSpan));
    return rangeStart + frac * (rangeEnd - rangeStart);
  };

  const fromPx = (px: number): number => {
    const frac = (px - rangeStart) / (rangeEnd - rangeStart || 1);
    return domMin + frac * domSpan;
  };

  return {
    scale: "linear",
    kind,
    hasZeroLane: false,
    min: domMin,
    max: domMax,
    majorTicks,
    minorTicks: [],
    toPx,
    fromPx,
    zeroBreakPx: null,
    zeroLanePx: null,
  };
}

function dedupeThresholds(list: AxisThreshold[]): AxisThreshold[] {
  const out: AxisThreshold[] = [];
  for (const item of list) {
    if (!out.some((existing) => existing.value === item.value)) {
      out.push(item);
    }
  }
  return out;
}

export interface ScatterPreset {
  id: string;
  label: string;
  x: string;
  y: string;
}

export const SAMPLE_PRESETS: readonly ScatterPreset[] = [
  { id: "depth-loci", label: "Depth × Loci", x: "medianDepth", y: "lociPct" },
  { id: "yield-merge", label: "Yield × Merge", x: "mergedPairs", y: "mergeRate" },
  { id: "genomes-moi", label: "Genomes × MOI", x: "genomes", y: "moi" },
  { id: "flags-depth", label: "Depth × Flags", x: "medianDepth", y: "flagCount" },
];

export const LOCUS_PRESETS: readonly ScatterPreset[] = [
  { id: "depth-cov", label: "Depth × Coverage", x: "medianDepth", y: "coveragePct" },
  { id: "depth-alleles", label: "Depth × Alleles", x: "medianDepth", y: "uniqueAlleles" },
];

export function buildSampleAxes(t: QcThresholds = DEFAULT_QC_THRESHOLDS): MetricAxis<SampleQcRow>[] {
  return [
    {
      id: "medianDepth",
      label: "Median Depth (×)",
      shortLabel: "Median Depth",
      getValue: (s) => Math.max(0, s.medianDepth),
      scale: "log",
      kind: "continuous",
      formatTick: (v) => (v === 0 ? "0" : `${formatCompact(v)}×`),
      formatValue: (v) => `${Math.round(v).toLocaleString()}×`,
      thresholds: [{ value: t.sampleMinDepth, label: `${t.sampleMinDepth}×`, severity: "fail", badSide: "below" }],
    },
    {
      id: "lociPct",
      label: "Loci Called (%)",
      shortLabel: "Loci %",
      getValue: (s) => (s.lociTotal > 0 ? Math.min(100, (s.lociCalled / s.lociTotal) * 100) : 0),
      scale: "linear",
      kind: "percent",
      fullDomain: [0, 100],
      formatTick: (v) => `${Math.round(v)}%`,
      formatValue: (v) => `${v.toFixed(1)}%`,
      thresholds: dedupeThresholds([
        { value: t.sampleFailLociPct, label: `${t.sampleFailLociPct}%`, severity: "fail", badSide: "below" },
        { value: t.samplePassLociPct, label: `${t.samplePassLociPct}%`, severity: "warn", badSide: "below" },
      ]),
    },
    {
      id: "mergedPairs",
      label: "Merged Pairs",
      shortLabel: "Merged Pairs",
      getValue: (s) => Math.max(0, s.mergedPairs),
      scale: "log",
      kind: "continuous",
      formatTick: formatCompact,
      formatValue: (v) => Math.round(v).toLocaleString(),
    },
    {
      id: "mergeRate",
      label: "Merge Rate (%)",
      shortLabel: "Merge %",
      getValue: (s) => {
        const rate = s.mergeRate ?? (s.inputPairs > 0 ? s.mergedPairs / s.inputPairs : 0);
        return Math.min(100, Math.max(0, rate * 100));
      },
      scale: "linear",
      kind: "percent",
      fullDomain: [0, 100],
      formatTick: (v) => `${Math.round(v)}%`,
      formatValue: (v) => `${v.toFixed(1)}%`,
      thresholds: [{ value: t.sampleLowMergePct, label: `${t.sampleLowMergePct}%`, severity: "warn", badSide: "below" }],
    },
    {
      id: "genomes",
      label: "Est. Genomes",
      shortLabel: "Est. Genomes",
      getValue: (s) => (Number.isFinite(s.genomes) && s.genomes > 0 ? s.genomes : 0),
      scale: "log",
      kind: "continuous",
      formatTick: formatCompact,
      formatValue: (v) => (v > 0 ? Math.round(v).toLocaleString() : "0"),
    },
    {
      id: "moi",
      label: "MOI (2nd-max)",
      shortLabel: "MOI",
      getValue: (s) => Math.max(0, s.moi),
      scale: "linear",
      kind: "count",
      formatTick: (v) => String(Math.round(v)),
      formatValue: (v) => String(Math.round(v)),
    },
    {
      id: "flagCount",
      label: "Flagged Calls",
      shortLabel: "Flags",
      getValue: (s) => Math.max(0, s.flagCount),
      scale: "linear",
      kind: "count",
      formatTick: (v) => String(Math.round(v)),
      formatValue: (v) => String(Math.round(v)),
    },
    {
      id: "damagePct",
      label: "Damage (%)",
      shortLabel: "Damage %",
      getValue: (s) => Math.max(0, (s.damage || 0) * 100),
      scale: "linear",
      kind: "continuous",
      formatTick: (v) => `${v.toFixed(2)}%`,
      formatValue: (v) => `${v.toFixed(3)}%`,
    },
  ];
}

export function buildLocusAxes(t: QcThresholds = DEFAULT_QC_THRESHOLDS): MetricAxis<LocusQcRow>[] {
  const lowCovPct = Math.max(0, Math.min(100, 100 - t.locusLowDropoutPct));
  const warnCovPct = Math.max(0, Math.min(100, 100 - t.locusWarnDropoutPct));
  return [
    {
      id: "medianDepth",
      label: "Median Called Depth (×)",
      shortLabel: "Median Depth",
      getValue: (l) => Math.max(0, l.medianDepth),
      scale: "log",
      kind: "continuous",
      formatTick: (v) => (v === 0 ? "0" : `${formatCompact(v)}×`),
      formatValue: (v) => `${Math.round(v).toLocaleString()}×`,
      thresholds: dedupeThresholds([
        { value: t.locusLowDepth, label: `${t.locusLowDepth}×`, severity: "fail", badSide: "below" },
        { value: t.locusWarnDepth, label: `${t.locusWarnDepth}×`, severity: "warn", badSide: "below" },
      ]),
    },
    {
      id: "coveragePct",
      label: "Sample Coverage (%)",
      shortLabel: "Coverage %",
      getValue: (l) => {
        if (l.effectiveTotal && l.effectiveTotal > 0 && typeof l.effectiveCovered === "number") {
          return Math.max(0, Math.min(100, Math.round((l.effectiveCovered / l.effectiveTotal) * 100)));
        }
        const drop =
          l.passingTotal && l.passingTotal >= 3 && typeof l.passingDropoutPct === "number"
            ? l.passingDropoutPct
            : l.dropoutPct;
        return Math.max(0, Math.min(100, 100 - drop));
      },
      scale: "linear",
      kind: "percent",
      fullDomain: [0, 100],
      formatTick: (v) => `${Math.round(v)}%`,
      formatValue: (v) => `${Math.round(v)}%`,
      thresholds: dedupeThresholds([
        { value: lowCovPct, label: `${lowCovPct}%`, severity: "fail", badSide: "below" },
        { value: warnCovPct, label: `${warnCovPct}%`, severity: "warn", badSide: "below" },
      ]),
    },
    {
      id: "uniqueAlleles",
      label: "Unique Clean Alleles",
      shortLabel: "Unique Alleles",
      getValue: (l) => Math.max(0, l.uniqueAlleles),
      scale: "linear",
      kind: "count",
      formatTick: (v) => String(Math.round(v)),
      formatValue: (v) => String(Math.round(v)),
    },
  ];
}
