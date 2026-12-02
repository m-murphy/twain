import { useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Download, X } from "lucide-react";
import { DEFAULT_QC_THRESHOLDS, type QcThresholds } from "../lib/qcThresholds";
import type { LocusQcRow, SampleQcRow } from "../types";

export interface AxisThreshold {
  value: number;
  label: string;
  severity: "warn" | "fail";
}

export interface MetricAxis<T> {
  id: string;
  label: string;
  shortLabel: string;
  getValue: (item: T) => number;
  scale?: "linear" | "log1p";
  domain?: [number, number];
  formatTick?: (v: number) => string;
  formatValue?: (v: number) => string;
  thresholds?: AxisThreshold[];
}

export type PointShape = "circle" | "diamond" | "square";

export interface LegendItem {
  label: string;
  color: string;
  shape?: PointShape;
}

export interface PairwiseBrushPlotProps<T> {
  items: T[];
  getId: (item: T) => string;
  getLabel: (item: T) => string;
  getSublabel?: (item: T) => string;
  getColor: (item: T) => string;
  getShape?: (item: T) => PointShape;
  axes: MetricAxis<T>[];
  defaultPairs: Array<[string, string]>; // [xAxisId, yAxisId]
  selectedIds: Set<string>;
  onChangeSelection: (next: Set<string>) => void;
  /** Called once when a brush drag finishes, a point toggles, or selection is cleared (for history push). */
  onCommitSelection?: (final: Set<string>) => void;
  onPointClick?: (item: T) => void;
  legend?: LegendItem[];
  entityLabel: string; // e.g. "samples" or "loci"
  renderSelectionSummary?: (selectedItems: T[]) => ReactNode;
  primaryActionLabel?: string;
  onPrimaryAction?: (selectedItems: T[]) => void;
  onExportSelected?: (selectedItems: T[]) => void;
  compact?: boolean;
}

// Color-blind-safe Okabe-Ito categorical palette for primer pools
export const POOL_PALETTE = [
  "#2563eb", // blue
  "#d97706", // amber/orange
  "#0d9488", // teal
  "#9333ea", // purple
  "#e11d48", // rose
  "#0284c7", // sky
  "#65a30d", // olive
  "#ea580c", // vermilion
];

export function formatCompactNum(v: number): string {
  if (!Number.isFinite(v)) return "0";
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 0 : 1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 10_000 ? 0 : 1)}k`;
  if (Math.abs(v) < 10 && !Number.isInteger(v)) return v.toFixed(1);
  return String(Math.round(v));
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

export function buildSampleAxes(t: QcThresholds = DEFAULT_QC_THRESHOLDS): MetricAxis<SampleQcRow>[] {
  return [
    {
      id: "medianDepth",
      label: "Median Depth (×)",
      shortLabel: "Median Depth",
      getValue: (s) => Math.max(0, s.medianDepth),
      scale: "log1p",
      formatTick: (v) => (v === 0 ? "0" : `${formatCompactNum(v)}×`),
      formatValue: (v) => `${Math.round(v).toLocaleString()}×`,
      thresholds: [{ value: t.sampleMinDepth, label: `${t.sampleMinDepth}×`, severity: "fail" }],
    },
    {
      id: "lociPct",
      label: "Loci Called (%)",
      shortLabel: "Loci %",
      getValue: (s) => (s.lociTotal > 0 ? Math.min(100, (s.lociCalled / s.lociTotal) * 100) : 0),
      scale: "linear",
      domain: [0, 100],
      formatTick: (v) => `${Math.round(v)}%`,
      formatValue: (v) => `${v.toFixed(1)}%`,
      thresholds: dedupeThresholds([
        { value: t.sampleFailLociPct, label: `${t.sampleFailLociPct}%`, severity: "fail" },
        { value: t.samplePassLociPct, label: `${t.samplePassLociPct}%`, severity: "warn" },
      ]),
    },
    {
      id: "mergedPairs",
      label: "Merged Pairs",
      shortLabel: "Merged Pairs",
      getValue: (s) => Math.max(0, s.mergedPairs),
      scale: "log1p",
      formatTick: formatCompactNum,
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
      domain: [0, 100],
      formatTick: (v) => `${Math.round(v)}%`,
      formatValue: (v) => `${v.toFixed(1)}%`,
      thresholds: [{ value: t.sampleLowMergePct, label: `${t.sampleLowMergePct}%`, severity: "warn" }],
    },
    {
      id: "genomes",
      label: "Est. Genomes",
      shortLabel: "Est. Genomes",
      getValue: (s) => (Number.isFinite(s.genomes) && s.genomes > 0 ? s.genomes : 0),
      scale: "log1p",
      formatTick: formatCompactNum,
      formatValue: (v) => (v > 0 ? Math.round(v).toLocaleString() : "0"),
    },
    {
      id: "moi",
      label: "MOI (2nd-max)",
      shortLabel: "MOI",
      getValue: (s) => Math.max(0, s.moi),
      scale: "linear",
      formatTick: (v) => String(Math.round(v)),
      formatValue: (v) => String(Math.round(v)),
    },
    {
      id: "flagCount",
      label: "Flagged Calls",
      shortLabel: "Flags",
      getValue: (s) => Math.max(0, s.flagCount),
      scale: "log1p",
      formatTick: formatCompactNum,
      formatValue: (v) => String(Math.round(v)),
    },
    {
      id: "damagePct",
      label: "Damage (%)",
      shortLabel: "Damage %",
      getValue: (s) => Math.max(0, (s.damage || 0) * 100),
      scale: "linear",
      formatTick: (v) => `${v.toFixed(2)}%`,
      formatValue: (v) => `${v.toFixed(3)}%`,
    },
  ];
}

export const SAMPLE_AXES: MetricAxis<SampleQcRow>[] = buildSampleAxes();

export const SAMPLE_DEFAULT_PAIRS: Array<[string, string]> = [
  ["medianDepth", "lociPct"],
  ["mergedPairs", "mergeRate"],
  ["genomes", "moi"],
];

export const SAMPLE_LEGEND: LegendItem[] = [
  { label: "Pass", color: "#2563eb", shape: "circle" },
  { label: "Warn / Partial", color: "#d97706", shape: "circle" },
  { label: "Fail", color: "#dc2626", shape: "circle" },
  { label: "Pos control", color: "#0d9488", shape: "square" },
  { label: "Neg control", color: "#64748b", shape: "diamond" },
];

export function samplePointColor(s: SampleQcRow): string {
  switch (s.status) {
    case "neg-fail":
    case "fail":
      return "#dc2626";
    case "neg-ok":
      return "#64748b";
    case "pos-ok":
      return "#0d9488";
    case "pos-warn":
    case "warn":
      return "#d97706";
    default:
      return "#2563eb";
  }
}

export function samplePointShape(s: SampleQcRow): PointShape {
  if (s.role === "neg") return "diamond";
  if (s.role === "pos") return "square";
  return "circle";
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
      scale: "log1p",
      formatTick: (v) => (v === 0 ? "0" : `${formatCompactNum(v)}×`),
      formatValue: (v) => `${Math.round(v).toLocaleString()}×`,
      thresholds: dedupeThresholds([
        { value: t.locusLowDepth, label: `${t.locusLowDepth}×`, severity: "fail" },
        { value: t.locusWarnDepth, label: `${t.locusWarnDepth}×`, severity: "warn" },
      ]),
    },
    {
      id: "coveragePct",
      label: "Sample Coverage (%)",
      shortLabel: "Coverage %",
      getValue: (l) => {
        const drop =
          l.passingTotal && l.passingTotal >= 3 && typeof l.passingDropoutPct === "number"
            ? l.passingDropoutPct
            : l.dropoutPct;
        return Math.max(0, Math.min(100, 100 - drop));
      },
      scale: "linear",
      domain: [0, 100],
      formatTick: (v) => `${Math.round(v)}%`,
      formatValue: (v) => `${Math.round(v)}%`,
      thresholds: dedupeThresholds([
        { value: lowCovPct, label: `${lowCovPct}%`, severity: "fail" },
        { value: warnCovPct, label: `${warnCovPct}%`, severity: "warn" },
      ]),
    },
    {
      id: "uniqueAlleles",
      label: "Unique Clean Alleles",
      shortLabel: "Unique Alleles",
      getValue: (l) => Math.max(0, l.uniqueAlleles),
      scale: "log1p",
      formatTick: formatCompactNum,
      formatValue: (v) => String(Math.round(v)),
    },
    {
      id: "dropoutPct",
      label: "Dropout (%)",
      shortLabel: "Dropout %",
      getValue: (l) => {
        const drop =
          l.passingTotal && l.passingTotal >= 3 && typeof l.passingDropoutPct === "number"
            ? l.passingDropoutPct
            : l.dropoutPct;
        return Math.max(0, Math.min(100, drop));
      },
      scale: "linear",
      domain: [0, 100],
      formatTick: (v) => `${Math.round(v)}%`,
      formatValue: (v) => `${Math.round(v)}%`,
      thresholds: dedupeThresholds([
        { value: t.locusLowDropoutPct, label: `${t.locusLowDropoutPct}%`, severity: "fail" },
        { value: t.locusWarnDropoutPct, label: `${t.locusWarnDropoutPct}%`, severity: "warn" },
      ]),
    },
  ];
}

export const LOCUS_AXES: MetricAxis<LocusQcRow>[] = buildLocusAxes();

export const LOCUS_DEFAULT_PAIRS: Array<[string, string]> = [
  ["medianDepth", "coveragePct"],
  ["medianDepth", "uniqueAlleles"],
];

const VB_W = 340;
const VB_H = 212;
const PAD = { left: 46, right: 14, top: 12, bottom: 30 };
const PLOT_W = VB_W - PAD.left - PAD.right;
const PLOT_H = VB_H - PAD.top - PAD.bottom;

function transformVal(v: number, scale: "linear" | "log1p"): number {
  const safe = Number.isFinite(v) ? Math.max(0, v) : 0;
  return scale === "log1p" ? Math.log10(safe + 1) : safe;
}

function computeScale<T>(items: T[], axis: MetricAxis<T>) {
  const scale = axis.scale ?? "linear";
  let minRaw = axis.domain ? axis.domain[0] : 0;
  let maxRaw = axis.domain ? axis.domain[1] : 1;

  if (!axis.domain) {
    let hi = 0;
    for (const item of items) {
      const v = axis.getValue(item);
      if (Number.isFinite(v) && v > hi) hi = v;
    }
    if (scale === "log1p") {
      maxRaw = Math.max(10, hi * 1.15);
    } else {
      maxRaw = hi > 0 ? hi * 1.1 : 1;
    }
  }

  const tMin = transformVal(minRaw, scale);
  const tMax = Math.max(tMin + 1e-6, transformVal(maxRaw, scale));

  const ticks: number[] = [];
  if (scale === "log1p") {
    ticks.push(0);
    const maxPow = Math.ceil(Math.log10(Math.max(10, maxRaw)));
    const stepPow = maxPow > 4 ? 2 : 1;
    for (let p = 1; p <= maxPow; p += stepPow) {
      const val = 10 ** p;
      if (val <= maxRaw * 1.05) ticks.push(val);
    }
    if (ticks.length < 3 && maxPow >= 2) {
      ticks.length = 0;
      ticks.push(0, 10, 100);
      for (let p = 3; p <= maxPow; p++) {
        const val = 10 ** p;
        if (val <= maxRaw * 1.05) ticks.push(val);
      }
    }
  } else if (axis.domain && axis.domain[0] === 0 && axis.domain[1] === 100) {
    ticks.push(0, 25, 50, 75, 100);
  } else {
    const step = niceStep(maxRaw - minRaw, 4);
    for (let v = minRaw; v <= maxRaw + step * 0.01 && ticks.length < 6; v += step) {
      ticks.push(v);
    }
  }

  const toNorm = (v: number) => {
    const t = transformVal(v, scale);
    return Math.max(0, Math.min(1, (t - tMin) / (tMax - tMin)));
  };

  return { minRaw, maxRaw, ticks, toNorm };
}

function niceStep(range: number, targetTicks: number): number {
  if (range <= 0) return 1;
  const rough = range / Math.max(1, targetTicks);
  const mag = 10 ** Math.floor(Math.log10(rough));
  const norm = rough / mag;
  if (norm <= 1) return mag;
  if (norm <= 2) return 2 * mag;
  if (norm <= 5) return 5 * mag;
  return 10 * mag;
}

function renderPointShape(
  shape: PointShape,
  cx: number,
  cy: number,
  r: number,
  fill: string,
  fillOpacity: number,
  stroke: string,
  strokeWidth: number
) {
  if (shape === "diamond") {
    const d = r * 1.25;
    return (
      <polygon
        points={`${cx},${cy - d} ${cx + d},${cy} ${cx},${cy + d} ${cx - d},${cy}`}
        fill={fill}
        fillOpacity={fillOpacity}
        stroke={stroke}
        strokeWidth={strokeWidth}
      />
    );
  }
  if (shape === "square") {
    const s = r * 1.75;
    return (
      <rect
        x={cx - s / 2}
        y={cy - s / 2}
        width={s}
        height={s}
        rx={1}
        fill={fill}
        fillOpacity={fillOpacity}
        stroke={stroke}
        strokeWidth={strokeWidth}
      />
    );
  }
  return (
    <circle
      cx={cx}
      cy={cy}
      r={r}
      fill={fill}
      fillOpacity={fillOpacity}
      stroke={stroke}
      strokeWidth={strokeWidth}
    />
  );
}

interface BrushRect {
  panelIdx: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export function PairwiseBrushPlot<T>({
  items,
  getId,
  getLabel,
  getSublabel,
  getColor,
  getShape,
  axes,
  defaultPairs,
  selectedIds,
  onChangeSelection,
  onCommitSelection,
  onPointClick,
  legend,
  entityLabel,
  renderSelectionSummary,
  primaryActionLabel,
  onPrimaryAction,
  onExportSelected,
  compact = false,
}: PairwiseBrushPlotProps<T>) {
  const [pairs, setPairs] = useState<Array<[string, string]>>(defaultPairs);
  const [brush, setBrush] = useState<BrushRect | null>(null);
  const [hovered, setHovered] = useState<{
    panelIdx: number;
    item: T;
    cx: number;
    cy: number;
  } | null>(null);

  const dragRef = useRef<{
    panelIdx: number;
    startX: number;
    startY: number;
    moved: boolean;
    additive: boolean;
    baseIds: Set<string>;
    lastIds: Set<string> | null;
  } | null>(null);

  const axisById = useMemo(() => new Map(axes.map((a) => [a.id, a])), [axes]);

  const panelData = useMemo(() => {
    return pairs.map(([xId, yId]) => {
      const xAxis = axisById.get(xId) ?? axes[0]!;
      const yAxis = axisById.get(yId) ?? axes[1] ?? axes[0]!;
      const xScale = computeScale(items, xAxis);
      const yScale = computeScale(items, yAxis);
      const pts = items.map((item) => {
        const xv = xAxis.getValue(item);
        const yv = yAxis.getValue(item);
        const cx = PAD.left + xScale.toNorm(xv) * PLOT_W;
        const cy = PAD.top + (1 - yScale.toNorm(yv)) * PLOT_H;
        return {
          id: getId(item),
          item,
          xv,
          yv,
          cx,
          cy,
          color: getColor(item),
          shape: getShape ? getShape(item) : ("circle" as PointShape),
        };
      });
      return { xAxis, yAxis, xScale, yScale, pts };
    });
  }, [pairs, axisById, axes, items, getId, getColor, getShape]);

  const selectedItems = useMemo(() => {
    if (selectedIds.size === 0) return [];
    return items.filter((it) => selectedIds.has(getId(it)));
  }, [items, selectedIds, getId]);

  const clientToSvg = (svg: SVGSVGElement, clientX: number, clientY: number) => {
    const rect = svg.getBoundingClientRect();
    const x = ((clientX - rect.left) / Math.max(1, rect.width)) * VB_W;
    const y = ((clientY - rect.top) / Math.max(1, rect.height)) * VB_H;
    return {
      x: Math.max(PAD.left, Math.min(PAD.left + PLOT_W, x)),
      y: Math.max(PAD.top, Math.min(PAD.top + PLOT_H, y)),
    };
  };

  const applyBrushSelection = (
    panelIdx: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    additive: boolean,
    baseIds: Set<string>
  ): Set<string> => {
    const minX = Math.min(x0, x1);
    const maxX = Math.max(x0, x1);
    const minY = Math.min(y0, y1);
    const maxY = Math.max(y0, y1);
    const next = additive ? new Set(baseIds) : new Set<string>();
    const pts = panelData[panelIdx]?.pts ?? [];
    for (const p of pts) {
      if (p.cx >= minX && p.cx <= maxX && p.cy >= minY && p.cy <= maxY) {
        next.add(p.id);
      }
    }
    onChangeSelection(next);
    return next;
  };

  const handleClear = () => {
    setBrush(null);
    const empty = new Set<string>();
    onChangeSelection(empty);
    onCommitSelection?.(empty);
  };

  const hasSelection = selectedIds.size > 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {/* Legend & usage hint */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "6px 14px",
          flexWrap: "wrap",
          fontSize: 11.5,
          color: "var(--fg-2)",
        }}
      >
        {legend && legend.length > 0 && (
          <div style={{ display: "flex", alignItems: "center", gap: "4px 12px", flexWrap: "wrap" }}>
            {legend.map((l) => (
              <span key={l.label} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <svg width={10} height={10} viewBox="0 0 10 10" aria-hidden="true">
                  {renderPointShape(l.shape ?? "circle", 5, 5, 3.6, l.color, 0.9, "none", 0)}
                </svg>
                {l.label}
              </span>
            ))}
          </div>
        )}
        <span style={{ color: "var(--fg-3)", fontSize: 11 }}>
          Drag any plot to brush · Shift+drag to add · Click point to inspect
        </span>
      </div>

      {/* Pairwise SVG Panels */}
      <div className={`pairwise-grid ${pairs.length === 2 ? "cols-2" : "cols-3"}`}>
        {panelData.map((panel, pIdx) => {
          const { xAxis, yAxis, xScale, yScale, pts } = panel;
          const activeBrush = brush && brush.panelIdx === pIdx && hasSelection ? brush : null;
          const hoverPt = hovered && hovered.panelIdx === pIdx ? hovered : null;

          // Render unselected points underneath selected points
          const bgPts = hasSelection ? pts.filter((p) => !selectedIds.has(p.id)) : pts;
          const fgPts = hasSelection ? pts.filter((p) => selectedIds.has(p.id)) : [];

          return (
            <div key={pIdx} className={`pairwise-panel ${compact ? "compact" : ""}`}>
              <div className="pairwise-panel-head">
                <select
                  aria-label={`Plot ${pIdx + 1} Y axis`}
                  className="axis-select"
                  value={yAxis.id}
                  onChange={(e) => {
                    const val = e.target.value;
                    setPairs((prev) => prev.map((pr, idx) => (idx === pIdx ? [pr[0], val] : pr)));
                    if (brush?.panelIdx === pIdx) setBrush(null);
                  }}
                >
                  {axes.map((a) => (
                    <option key={a.id} value={a.id}>
                      Y: {a.shortLabel}
                    </option>
                  ))}
                </select>
                <span style={{ color: "var(--fg-3)", fontSize: 10.5 }}>vs</span>
                <select
                  aria-label={`Plot ${pIdx + 1} X axis`}
                  className="axis-select"
                  value={xAxis.id}
                  onChange={(e) => {
                    const val = e.target.value;
                    setPairs((prev) => prev.map((pr, idx) => (idx === pIdx ? [val, pr[1]] : pr)));
                    if (brush?.panelIdx === pIdx) setBrush(null);
                  }}
                >
                  {axes.map((a) => (
                    <option key={a.id} value={a.id}>
                      X: {a.shortLabel}
                    </option>
                  ))}
                </select>
              </div>

              <div style={{ position: "relative" }}>
                <svg
                  viewBox={`0 0 ${VB_W} ${VB_H}`}
                  className="pairwise-svg"
                  role="img"
                  aria-label={`${yAxis.label} versus ${xAxis.label} scatter plot (${items.length} ${entityLabel})`}
                  onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    const svg = e.currentTarget;
                    svg.setPointerCapture(e.pointerId);
                    const { x, y } = clientToSvg(svg, e.clientX, e.clientY);
                    dragRef.current = {
                      panelIdx: pIdx,
                      startX: x,
                      startY: y,
                      moved: false,
                      additive: e.shiftKey,
                      baseIds: new Set(selectedIds),
                      lastIds: null,
                    };
                  }}
                  onPointerMove={(e) => {
                    const svg = e.currentTarget;
                    const { x, y } = clientToSvg(svg, e.clientX, e.clientY);
                    const drag = dragRef.current;
                    if (drag && drag.panelIdx === pIdx) {
                      const dist = Math.hypot(x - drag.startX, y - drag.startY);
                      if (dist > 4 || drag.moved) {
                        drag.moved = true;
                        setHovered(null);
                        setBrush({
                          panelIdx: pIdx,
                          x0: drag.startX,
                          y0: drag.startY,
                          x1: x,
                          y1: y,
                        });
                        drag.lastIds = applyBrushSelection(
                          pIdx,
                          drag.startX,
                          drag.startY,
                          x,
                          y,
                          drag.additive,
                          drag.baseIds
                        );
                      }
                      return;
                    }

                    // Hover hit-test (nearest point within 11px)
                    let best: (typeof pts)[number] | null = null;
                    let bestDist = 11;
                    for (let i = pts.length - 1; i >= 0; i--) {
                      const p = pts[i]!;
                      const d = Math.hypot(p.cx - x, p.cy - y);
                      if (d < bestDist) {
                        bestDist = d;
                        best = p;
                      }
                    }
                    if (best) {
                      setHovered({ panelIdx: pIdx, item: best.item, cx: best.cx, cy: best.cy });
                    } else if (hovered?.panelIdx === pIdx) {
                      setHovered(null);
                    }
                  }}
                  onPointerUp={(e) => {
                    const drag = dragRef.current;
                    dragRef.current = null;
                    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                      e.currentTarget.releasePointerCapture(e.pointerId);
                    }
                    if (!drag || drag.panelIdx !== pIdx) return;
                    if (drag.moved) {
                      if (drag.lastIds) {
                        onCommitSelection?.(drag.lastIds);
                      }
                      return;
                    }
                    // Click: check if user clicked a point
                    let best: (typeof pts)[number] | null = null;
                    let bestDist = 11;
                    for (let i = pts.length - 1; i >= 0; i--) {
                      const p = pts[i]!;
                      const d = Math.hypot(p.cx - drag.startX, p.cy - drag.startY);
                      if (d < bestDist) {
                        bestDist = d;
                        best = p;
                      }
                    }
                    if (best) {
                      if (e.shiftKey) {
                        const next = new Set(selectedIds);
                        if (next.has(best.id)) next.delete(best.id);
                        else next.add(best.id);
                        onChangeSelection(next);
                        onCommitSelection?.(next);
                      } else if (onPointClick) {
                        onPointClick(best.item);
                      } else {
                        const single = new Set([best.id]);
                        onChangeSelection(single);
                        onCommitSelection?.(single);
                      }
                    } else if (hasSelection || brush) {
                      handleClear();
                    }
                  }}
                  onPointerLeave={() => {
                    if (!dragRef.current) setHovered(null);
                  }}
                >
                  {/* Gridlines & ticks */}
                  {xScale.ticks.map((t) => {
                    const x = PAD.left + xScale.toNorm(t) * PLOT_W;
                    return (
                      <g key={`xt-${t}`}>
                        <line
                          x1={x}
                          x2={x}
                          y1={PAD.top}
                          y2={PAD.top + PLOT_H}
                          stroke="var(--bd)"
                          strokeWidth={0.75}
                        />
                        <text
                          x={x}
                          y={PAD.top + PLOT_H + 14}
                          textAnchor="middle"
                          fontSize={9}
                          fill="var(--fg-3)"
                          fontFamily="var(--f-mono)"
                        >
                          {xAxis.formatTick ? xAxis.formatTick(t) : formatCompactNum(t)}
                        </text>
                      </g>
                    );
                  })}

                  {yScale.ticks.map((t) => {
                    const y = PAD.top + (1 - yScale.toNorm(t)) * PLOT_H;
                    return (
                      <g key={`yt-${t}`}>
                        <line
                          x1={PAD.left}
                          x2={PAD.left + PLOT_W}
                          y1={y}
                          y2={y}
                          stroke="var(--bd)"
                          strokeWidth={0.75}
                        />
                        <text
                          x={PAD.left - 6}
                          y={y + 3}
                          textAnchor="end"
                          fontSize={9}
                          fill="var(--fg-3)"
                          fontFamily="var(--f-mono)"
                        >
                          {yAxis.formatTick ? yAxis.formatTick(t) : formatCompactNum(t)}
                        </text>
                      </g>
                    );
                  })}

                  {/* Plot frame */}
                  <rect
                    x={PAD.left}
                    y={PAD.top}
                    width={PLOT_W}
                    height={PLOT_H}
                    fill="none"
                    stroke="var(--bd-strong)"
                    strokeWidth={0.9}
                  />

                  {/* Optional QC threshold reference lines (fail + warn) */}
                  {(xAxis.thresholds ?? []).map((th, idx) => {
                    const tx = PAD.left + xScale.toNorm(th.value) * PLOT_W;
                    const strokeColor = th.severity === "fail" ? "var(--err)" : "var(--warn)";
                    const nearRight = tx > PAD.left + PLOT_W - 26;
                    return (
                      <g key={`xth-${th.severity}-${th.value}`}>
                        <line
                          x1={tx}
                          x2={tx}
                          y1={PAD.top}
                          y2={PAD.top + PLOT_H}
                          stroke={strokeColor}
                          strokeWidth={1}
                          strokeDasharray={th.severity === "fail" ? "4 2" : "3 3"}
                          strokeOpacity={0.75}
                        />
                        <text
                          x={nearRight ? tx - 3 : tx + 3}
                          y={PAD.top + 10 + idx * 10}
                          textAnchor={nearRight ? "end" : "start"}
                          fontSize={8.5}
                          fill={strokeColor}
                          fontFamily="var(--f-mono)"
                        >
                          {th.label}
                        </text>
                      </g>
                    );
                  })}
                  {(() => {
                    const yLines = (yAxis.thresholds ?? []).map((th) => ({
                      ...th,
                      ty: PAD.top + (1 - yScale.toNorm(th.value)) * PLOT_H,
                    }));
                    return yLines.map((th, idx) => {
                      const strokeColor = th.severity === "fail" ? "var(--err)" : "var(--warn)";
                      const other = yLines.find((_, j) => j !== idx);
                      // If another threshold sits close above this one, place this label below its line
                      const placeBelow =
                        (other && th.ty >= other.ty && th.ty - other.ty < 12) ||
                        th.ty < PAD.top + 11;
                      return (
                        <g key={`yth-${th.severity}-${th.value}`}>
                          <line
                            x1={PAD.left}
                            x2={PAD.left + PLOT_W}
                            y1={th.ty}
                            y2={th.ty}
                            stroke={strokeColor}
                            strokeWidth={1}
                            strokeDasharray={th.severity === "fail" ? "4 2" : "3 3"}
                            strokeOpacity={0.75}
                          />
                          <text
                            x={PAD.left + PLOT_W - 3}
                            y={placeBelow ? Math.min(PAD.top + PLOT_H - 3, th.ty + 9) : th.ty - 3}
                            textAnchor="end"
                            fontSize={8.5}
                            fill={strokeColor}
                            fontFamily="var(--f-mono)"
                          >
                            {th.label}
                          </text>
                        </g>
                      );
                    });
                  })()}

                  {/* Background / unselected points */}
                  {bgPts.map((p) => (
                    <g key={p.id}>
                      {renderPointShape(
                        p.shape,
                        p.cx,
                        p.cy,
                        items.length > 150 ? 3.1 : 3.7,
                        p.color,
                        hasSelection ? 0.16 : 0.78,
                        hasSelection ? "none" : "var(--bg-card)",
                        hasSelection ? 0 : 0.6
                      )}
                    </g>
                  ))}

                  {/* Selected / brushed points rendered on top */}
                  {fgPts.map((p) => (
                    <g key={`sel-${p.id}`}>
                      {renderPointShape(
                        p.shape,
                        p.cx,
                        p.cy,
                        items.length > 150 ? 3.8 : 4.3,
                        p.color,
                        0.96,
                        "var(--fg)",
                        1.1
                      )}
                    </g>
                  ))}

                  {/* Hover ring */}
                  {hoverPt && (
                    <circle
                      cx={hoverPt.cx}
                      cy={hoverPt.cy}
                      r={7}
                      fill="none"
                      stroke="var(--fg)"
                      strokeWidth={1.5}
                      pointerEvents="none"
                    />
                  )}

                  {/* Brush rectangle */}
                  {activeBrush && (
                    <rect
                      x={Math.min(activeBrush.x0, activeBrush.x1)}
                      y={Math.min(activeBrush.y0, activeBrush.y1)}
                      width={Math.abs(activeBrush.x1 - activeBrush.x0)}
                      height={Math.abs(activeBrush.y1 - activeBrush.y0)}
                      fill="var(--brand)"
                      fillOpacity={0.14}
                      stroke="var(--brand)"
                      strokeWidth={1.25}
                      strokeDasharray="3 2"
                      pointerEvents="none"
                    />
                  )}
                </svg>

                {/* Crisp floating hover tooltip */}
                {hoverPt && (
                  <div
                    className="pairwise-tooltip"
                    style={{
                      left: `${Math.min(68, Math.max(4, (hoverPt.cx / VB_W) * 100 + 3))}%`,
                      top: `${Math.max(4, Math.min(64, (hoverPt.cy / VB_H) * 100 - 12))}%`,
                    }}
                  >
                    <div style={{ fontWeight: 600, fontFamily: "var(--f-mono)", fontSize: 11 }}>
                      {getLabel(hoverPt.item)}
                    </div>
                    {getSublabel && (
                      <div style={{ fontSize: 10.5, color: "var(--fg-2)" }}>
                        {getSublabel(hoverPt.item)}
                      </div>
                    )}
                    <div style={{ fontSize: 10.5, color: "var(--fg-2)", fontFamily: "var(--f-mono)", marginTop: 2 }}>
                      {xAxis.shortLabel}:{" "}
                      {xAxis.formatValue
                        ? xAxis.formatValue(xAxis.getValue(hoverPt.item))
                        : formatCompactNum(xAxis.getValue(hoverPt.item))}
                      {" · "}
                      {yAxis.shortLabel}:{" "}
                      {yAxis.formatValue
                        ? yAxis.formatValue(yAxis.getValue(hoverPt.item))
                        : formatCompactNum(yAxis.getValue(hoverPt.item))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Brushed cohort summary & action bar */}
      {hasSelection && (
        <div className="brush-bar">
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span className="pill brand">
              {selectedItems.length} {entityLabel} selected
            </span>
            {renderSelectionSummary && (
              <span style={{ fontSize: 12, color: "var(--fg-2)" }}>
                {renderSelectionSummary(selectedItems)}
              </span>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            {primaryActionLabel && onPrimaryAction && (
              <button
                type="button"
                className="btn primary sm"
                onClick={() => onPrimaryAction(selectedItems)}
              >
                {primaryActionLabel}
              </button>
            )}
            {onExportSelected && (
              <button
                type="button"
                className="btn sm"
                onClick={() => onExportSelected(selectedItems)}
              >
                <Download size={12} /> Export TSV
              </button>
            )}
            <button type="button" className="btn ghost sm" onClick={handleClear}>
              <X size={12} /> Clear
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
