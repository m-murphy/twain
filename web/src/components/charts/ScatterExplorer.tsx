import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Columns2, Download, X } from "lucide-react";
import type { PlotDomainMode, PlotViewConfig } from "../../lib/urlState";
import {
  computeAxisScale,
  deterministicJitter,
  type MetricAxis,
  type PointShape,
  type ScatterPreset,
} from "./scales";
import { useElementSize } from "./useElementSize";

export interface ColorOption<T> {
  id: string;
  label: string;
  getKey: (item: T) => string;
  getLabel: (key: string) => string;
  getColor: (key: string) => string;
  getShape?: (item: T) => PointShape;
  /** Higher values draw on top (e.g. fail=3, warn=2, control=1, pass=0). */
  getPriority?: (item: T) => number;
  order?: string[];
}

export interface TooltipMeta {
  statusLabel?: string;
  statusCls?: string;
  reason?: string;
  extras?: Array<{ label: string; value: string }>;
}

export interface ScatterExplorerProps<T> {
  items: T[];
  getId: (item: T) => string;
  getLabel: (item: T) => string;
  getTooltipMeta?: (item: T) => TooltipMeta;
  axes: MetricAxis<T>[];
  presets: readonly ScatterPreset[];
  colorOptions: ColorOption<T>[];
  /** Controlled or persisted plot view config (from URL state). */
  plotConfig?: PlotViewConfig;
  onChangePlotConfig?: (next: PlotViewConfig) => void;
  /** Brush selection (filters table). */
  selectedIds: Set<string>;
  onChangeSelection: (next: Set<string>) => void;
  onCommitSelection?: (final: Set<string>) => void;
  /** Focused item (open in Inspector) — separate from brush selection. */
  focusedId?: string | null;
  onFocusItem?: (item: T) => void;
  onDoubleClickItem?: (item: T) => void;
  hoveredId?: string | null;
  onHoverItem?: (id: string | null) => void;
  entityLabel: string;
  variant?: "explorer" | "embedded";
  /** Explicit pixel height for embedded mode; omitted in explorer mode so SVG fills flex stage cleanly. */
  plotHeight?: number;
  renderSelectionSummary?: (selectedItems: T[]) => ReactNode;
  primaryActionLabel?: string;
  onPrimaryAction?: (selectedItems: T[]) => void;
  onExportSelected?: (selectedItems: T[]) => void;
}

interface PlottedPoint<T> {
  item: T;
  id: string;
  rawX: number;
  rawY: number;
  x: number;
  y: number;
  color: string;
  colorKey: string;
  shape: PointShape;
  priority: number;
  overlapCount: number;
}

const PAD = { top: 18, right: 24, bottom: 40, left: 58 };

function renderShapePath(shape: PointShape, cx: number, cy: number, r: number): ReactNode {
  if (shape === "diamond") {
    const d = r * 1.32;
    return <polygon points={`${cx},${cy - d} ${cx + d},${cy} ${cx},${cy + d} ${cx - d},${cy}`} />;
  }
  if (shape === "square") {
    const s = r * 1.05;
    return <rect x={cx - s} y={cy - s} width={s * 2} height={s * 2} rx={1.5} />;
  }
  return <circle cx={cx} cy={cy} r={r} />;
}

interface SingleScatterProps<T> {
  items: T[];
  getId: (item: T) => string;
  getLabel: (item: T) => string;
  getTooltipMeta?: (item: T) => TooltipMeta;
  xAxis: MetricAxis<T>;
  yAxis: MetricAxis<T>;
  colorOption: ColorOption<T>;
  domainMode: PlotDomainMode;
  selectedIds: Set<string>;
  onChangeSelection: (next: Set<string>) => void;
  onCommitSelection?: (final: Set<string>) => void;
  focusedId?: string | null;
  onFocusItem?: (item: T) => void;
  onDoubleClickItem?: (item: T) => void;
  hoveredId?: string | null;
  onHoverItem?: (id: string | null) => void;
  fixedHeight?: number;
}

function SingleScatter<T>({
  items,
  getId,
  getLabel,
  getTooltipMeta,
  xAxis,
  yAxis,
  colorOption,
  domainMode,
  selectedIds,
  onChangeSelection,
  onCommitSelection,
  focusedId,
  onFocusItem,
  onDoubleClickItem,
  hoveredId,
  onHoverItem,
  fixedHeight,
}: SingleScatterProps<T>) {
  const { ref: boxRef, width, height: measuredHeight } = useElementSize<HTMLDivElement>(560, fixedHeight ?? 240);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [localHoverId, setLocalHoverId] = useState<string | null>(null);
  const pendingDragRef = useRef<{
    x0: number;
    y0: number;
    mode: "replace" | "add" | "sub";
    baseSelection: Set<string>;
  } | null>(null);
  const [brushBox, setBrushBox] = useState<{
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    mode: "replace" | "add" | "sub";
    baseSelection: Set<string>;
  } | null>(null);

  const w = Math.max(240, width);
  const h = Math.max(150, fixedHeight ?? measuredHeight);
  const plotLeft = PAD.left;
  const plotRight = w - PAD.right;
  const plotTop = PAD.top;
  const plotBottom = h - PAD.bottom;
  const plotW = Math.max(40, plotRight - plotLeft);
  const plotH = Math.max(40, plotBottom - plotTop);

  const xValues = useMemo(() => items.map((it) => xAxis.getValue(it)), [items, xAxis]);
  const yValues = useMemo(() => items.map((it) => yAxis.getValue(it)), [items, yAxis]);

  const xScale = useMemo(
    () =>
      computeAxisScale(xValues, {
        scale: xAxis.scale,
        kind: xAxis.kind,
        fullDomain: xAxis.fullDomain,
        thresholds: xAxis.thresholds,
        domainMode,
        rangeStart: plotLeft,
        rangeEnd: plotRight,
        targetTicks: Math.max(3, Math.min(7, Math.floor(plotW / 85))),
      }),
    [xValues, xAxis, domainMode, plotLeft, plotRight, plotW]
  );

  const yScale = useMemo(
    () =>
      computeAxisScale(yValues, {
        scale: yAxis.scale,
        kind: yAxis.kind,
        fullDomain: yAxis.fullDomain,
        thresholds: yAxis.thresholds,
        domainMode,
        rangeStart: plotBottom,
        rangeEnd: plotTop,
        targetTicks: Math.max(3, Math.min(6, Math.floor(plotH / 52))),
      }),
    [yValues, yAxis, domainMode, plotBottom, plotTop, plotH]
  );

  const points: PlottedPoint<T>[] = useMemo(() => {
    const rawPts = items.map((item) => {
      const id = getId(item);
      const rawX = xAxis.getValue(item);
      const rawY = yAxis.getValue(item);
      const jx = xAxis.kind === "count" ? deterministicJitter(id, 0.26, xAxis.id) : 0;
      const jy = yAxis.kind === "count" ? deterministicJitter(id, 0.26, yAxis.id) : 0;
      const x = xScale.toPx(rawX + jx);
      const y = yScale.toPx(rawY + jy);
      const colorKey = colorOption.getKey(item);
      const color = colorOption.getColor(colorKey);
      const shape = colorOption.getShape ? colorOption.getShape(item) : "circle";
      const priority = colorOption.getPriority ? colorOption.getPriority(item) : 0;
      return { item, id, rawX, rawY, x, y, color, colorKey, shape, priority, overlapCount: 1 };
    });

    // Bucket into 5px cells to detect overplotted clusters
    const cellCounts = new Map<string, number>();
    for (const p of rawPts) {
      const key = `${Math.round(p.x / 5)}:${Math.round(p.y / 5)}`;
      cellCounts.set(key, (cellCounts.get(key) ?? 0) + 1);
    }
    for (const p of rawPts) {
      const key = `${Math.round(p.x / 5)}:${Math.round(p.y / 5)}`;
      p.overlapCount = cellCounts.get(key) ?? 1;
    }

    // Sort so fail/warn, selected, and focused points always draw on top
    return rawPts.sort((a, b) => {
      const aRank = a.priority + (selectedIds.has(a.id) ? 10 : 0) + (a.id === focusedId ? 20 : 0);
      const bRank = b.priority + (selectedIds.has(b.id) ? 10 : 0) + (b.id === focusedId ? 20 : 0);
      return aRank - bRank;
    });
  }, [items, getId, xAxis, yAxis, xScale, yScale, colorOption, focusedId, selectedIds]);

  const baseRadius = items.length <= 50 ? 5 : items.length <= 300 ? 4 : 3;
  const baseAlpha = items.length <= 50 ? 0.88 : items.length <= 300 ? 0.76 : 0.62;
  const hasSelection = selectedIds.size > 0;

  // Live preview of brush selection during drag
  const previewSelection = useMemo(() => {
    if (!brushBox) return null;
    const minX = Math.min(brushBox.x0, brushBox.x1);
    const maxX = Math.max(brushBox.x0, brushBox.x1);
    const minY = Math.min(brushBox.y0, brushBox.y1);
    const maxY = Math.max(brushBox.y0, brushBox.y1);
    const inside = new Set<string>();
    for (const p of points) {
      if (p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY) {
        inside.add(p.id);
      }
    }
    if (brushBox.mode === "add") {
      const out = new Set(brushBox.baseSelection);
      for (const id of inside) out.add(id);
      return out;
    }
    if (brushBox.mode === "sub") {
      const out = new Set(brushBox.baseSelection);
      for (const id of inside) out.delete(id);
      return out;
    }
    return inside;
  }, [brushBox, points]);

  const activeSel = previewSelection ?? selectedIds;
  const activeHoverId = hoveredId ?? localHoverId;
  const hoveredPoint = useMemo(
    () => (activeHoverId ? points.find((p) => p.id === activeHoverId) ?? null : null),
    [points, activeHoverId]
  );
  // Show floating tooltip ONLY when pointer is hovering inside the SVG (not when hovering a table row)
  const localHoveredPoint = useMemo(
    () => (localHoverId ? points.find((p) => p.id === localHoverId) ?? null : null),
    [points, localHoverId]
  );
  const focusedPoint = useMemo(
    () => (focusedId ? points.find((p) => p.id === focusedId) ?? null : null),
    [points, focusedId]
  );

  // Deduplicated, non-colliding overlap cluster badges (only dense 5+ stacks, max 3, spaced >= 34px apart)
  const clusterBadges = useMemo(() => {
    if (points.length <= 16) return [];
    const seen = new Map<string, { x: number; y: number; count: number }>();
    for (const p of points) {
      if (p.overlapCount < 5) continue;
      const key = `${Math.round(p.x / 6)}:${Math.round(p.y / 6)}`;
      if (!seen.has(key)) {
        seen.set(key, { x: p.x, y: p.y, count: p.overlapCount });
      }
    }
    const sorted = [...seen.values()].sort((a, b) => b.count - a.count);
    const placed: Array<{ x: number; y: number; count: number }> = [];
    for (const cand of sorted) {
      if (placed.length >= 3) break;
      const tooClose = placed.some((q) => Math.hypot(q.x - cand.x, q.y - cand.y) < 34);
      if (!tooClose) placed.push(cand);
    }
    return placed;
  }, [points]);

  const pointerToLocal = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const findNearestPoint = (px: number, py: number, maxDist = 14): PlottedPoint<T> | null => {
    let best: PlottedPoint<T> | null = null;
    let bestD2 = maxDist * maxDist;
    // Prefer focused/selected/topmost on ties by scanning in reverse
    for (let i = points.length - 1; i >= 0; i--) {
      const p = points[i]!;
      const dx = p.x - px;
      const dy = p.y - py;
      const d2 = dx * dx + dy * dy;
      if (d2 <= bestD2) {
        bestD2 = d2;
        best = p;
      }
    }
    return best;
  };

  const cancelBrush = () => {
    pendingDragRef.current = null;
    setBrushBox(null);
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    const pt = pointerToLocal(e);
    if (pt.x < plotLeft - 8 || pt.x > plotRight + 8 || pt.y < plotTop - 8 || pt.y > plotBottom + 8) {
      return;
    }
    svgRef.current?.setPointerCapture(e.pointerId);
    const mode = e.shiftKey ? "add" : e.altKey ? "sub" : "replace";
    // Defer creating visual brushBox until pointer moves >= 5px so normal clicks never flicker
    pendingDragRef.current = {
      x0: Math.max(plotLeft, Math.min(plotRight, pt.x)),
      y0: Math.max(plotTop, Math.min(plotBottom, pt.y)),
      mode,
      baseSelection: new Set(selectedIds),
    };
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const pt = pointerToLocal(e);
    const cx = Math.max(plotLeft, Math.min(plotRight, pt.x));
    const cy = Math.max(plotTop, Math.min(plotBottom, pt.y));

    if (brushBox) {
      setBrushBox((prev) => (prev ? { ...prev, x1: cx, y1: cy } : null));
      return;
    }
    if (pendingDragRef.current) {
      const p0 = pendingDragRef.current;
      if (Math.hypot(cx - p0.x0, cy - p0.y0) >= 5) {
        setBrushBox({
          x0: p0.x0,
          y0: p0.y0,
          x1: cx,
          y1: cy,
          mode: p0.mode,
          baseSelection: p0.baseSelection,
        });
      }
      return;
    }
    const near = findNearestPoint(pt.x, pt.y);
    const nextId = near?.id ?? null;
    if (nextId !== localHoverId) {
      setLocalHoverId(nextId);
      onHoverItem?.(nextId);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    const pending = pendingDragRef.current;
    const box = brushBox;
    pendingDragRef.current = null;
    setBrushBox(null);
    try {
      svgRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    if (!pending && !box) return;

    if (!box) {
      // Click (pointer moved < 5px)
      const pt = pointerToLocal(e);
      const hit = findNearestPoint(pt.x, pt.y);
      if (hit) {
        if (e.shiftKey) {
          const next = new Set(selectedIds);
          if (next.has(hit.id)) next.delete(hit.id);
          else next.add(hit.id);
          onChangeSelection(next);
          onCommitSelection?.(next);
        } else {
          onFocusItem?.(hit.item);
        }
      }
      return;
    }

    // Commit brush selection once on pointer-up
    const minX = Math.min(box.x0, box.x1);
    const maxX = Math.max(box.x0, box.x1);
    const minY = Math.min(box.y0, box.y1);
    const maxY = Math.max(box.y0, box.y1);
    const inside = new Set<string>();
    for (const p of points) {
      if (p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY) {
        inside.add(p.id);
      }
    }
    let finalSel: Set<string>;
    if (box.mode === "add") {
      finalSel = new Set(box.baseSelection);
      for (const id of inside) finalSel.add(id);
    } else if (box.mode === "sub") {
      finalSel = new Set(box.baseSelection);
      for (const id of inside) finalSel.delete(id);
    } else {
      finalSel = inside;
    }
    onChangeSelection(finalSel);
    onCommitSelection?.(finalSel);
  };

  const handleDoubleClick = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!onDoubleClickItem) return;
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return;
    const hit = findNearestPoint(e.clientX - rect.left, e.clientY - rect.top);
    if (hit) onDoubleClickItem(hit.item);
  };

  const handlePointerLeave = () => {
    if (!brushBox && !pendingDragRef.current && localHoverId !== null) {
      setLocalHoverId(null);
      onHoverItem?.(null);
    }
  };

  const fmtXTick = xAxis.formatTick ?? ((v: number) => String(Math.round(v)));
  const fmtYTick = yAxis.formatTick ?? ((v: number) => String(Math.round(v)));
  const fmtXVal = xAxis.formatValue ?? fmtXTick;
  const fmtYVal = yAxis.formatValue ?? fmtYTick;

  // Smart tooltip positioning — only shown when pointer is directly hovering inside the SVG
  const tooltipMeta =
    localHoveredPoint && !brushBox && getTooltipMeta ? getTooltipMeta(localHoveredPoint.item) : null;
  const tooltipStyle = useMemo(() => {
    if (!localHoveredPoint || brushBox) return null;
    const preferRight = localHoveredPoint.x < w * 0.6;
    const preferBelow = localHoveredPoint.y < h * 0.45;
    const left = preferRight
      ? Math.min(w - 220, localHoveredPoint.x + 14)
      : Math.max(8, localHoveredPoint.x - 248);
    const top = preferBelow
      ? Math.min(h - 90, localHoveredPoint.y + 12)
      : Math.max(8, localHoveredPoint.y - 96);
    return { left, top };
  }, [localHoveredPoint, brushBox, w, h]);

  return (
    <div ref={boxRef} className="scatter-canvas-wrap" style={fixedHeight ? { height: fixedHeight } : undefined}>
      <svg
        ref={svgRef}
        width={w}
        height={h}
        className="scatter-svg"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={cancelBrush}
        onLostPointerCapture={cancelBrush}
        onPointerLeave={handlePointerLeave}
        onDoubleClick={handleDoubleClick}
        role="img"
        aria-label={`${yAxis.label} versus ${xAxis.label} scatter plot`}
      >
        {/* Plot frame background */}
        <rect
          x={plotLeft}
          y={plotTop}
          width={plotW}
          height={plotH}
          fill="var(--bg-page)"
          stroke="var(--bd)"
          strokeWidth={1}
          rx={3}
        />

        {/* Minor log gridlines */}
        {xScale.minorTicks.map((t) => {
          const px = xScale.toPx(t);
          return (
            <line
              key={`xm-${t}`}
              x1={px}
              y1={plotTop}
              x2={px}
              y2={plotBottom}
              stroke="var(--viz-grid)"
              strokeOpacity={0.5}
              strokeWidth={1}
            />
          );
        })}
        {yScale.minorTicks.map((t) => {
          const py = yScale.toPx(t);
          return (
            <line
              key={`ym-${t}`}
              x1={plotLeft}
              y1={py}
              x2={plotRight}
              y2={py}
              stroke="var(--viz-grid)"
              strokeOpacity={0.5}
              strokeWidth={1}
            />
          );
        })}

        {/* Major gridlines + tick labels */}
        {xScale.majorTicks.map((t) => {
          const px = xScale.toPx(t);
          return (
            <g key={`x-${t}`}>
              <line x1={px} y1={plotTop} x2={px} y2={plotBottom} stroke="var(--viz-grid)" strokeWidth={1} />
              <line x1={px} y1={plotBottom} x2={px} y2={plotBottom + 4} stroke="var(--bd-strong)" strokeWidth={1} />
              <text
                x={px}
                y={plotBottom + 16}
                textAnchor="middle"
                className="chart-tick"
              >
                {fmtXTick(t)}
              </text>
            </g>
          );
        })}
        {yScale.majorTicks.map((t) => {
          const py = yScale.toPx(t);
          return (
            <g key={`y-${t}`}>
              <line x1={plotLeft} y1={py} x2={plotRight} y2={py} stroke="var(--viz-grid)" strokeWidth={1} />
              <line x1={plotLeft - 4} y1={py} x2={plotLeft} y2={py} stroke="var(--bd-strong)" strokeWidth={1} />
              <text
                x={plotLeft - 8}
                y={py + 3.5}
                textAnchor="end"
                className="chart-tick"
              >
                {fmtYTick(t)}
              </text>
            </g>
          );
        })}

        {/* Log zero-lane dividers & "0" tick */}
        {xScale.hasZeroLane && xScale.zeroBreakPx !== null && xScale.zeroLanePx !== null && (
          <g>
            <line
              x1={xScale.zeroBreakPx}
              y1={plotTop}
              x2={xScale.zeroBreakPx}
              y2={plotBottom}
              stroke="var(--bd-strong)"
              strokeDasharray="2 3"
              strokeWidth={1}
            />
            <text
              x={xScale.zeroLanePx}
              y={plotBottom + 16}
              textAnchor="middle"
              className="chart-tick"
            >
              0
            </text>
          </g>
        )}
        {yScale.hasZeroLane && yScale.zeroBreakPx !== null && yScale.zeroLanePx !== null && (
          <g>
            <line
              x1={plotLeft}
              y1={yScale.zeroBreakPx}
              x2={plotRight}
              y2={yScale.zeroBreakPx}
              stroke="var(--bd-strong)"
              strokeDasharray="2 3"
              strokeWidth={1}
            />
            <text
              x={plotLeft - 8}
              y={yScale.zeroLanePx + 3.5}
              textAnchor="end"
              className="chart-tick"
            >
              0
            </text>
          </g>
        )}

        {/* Subtle neutral threshold hairlines & margin labels */}
        {(xAxis.thresholds ?? []).map((th) => {
          const px = xScale.toPx(th.value);
          if (px <= plotLeft + 2 || px >= plotRight - 2) return null;
          const lx = Math.max(plotLeft + 14, Math.min(plotRight - 14, px));
          return (
            <g key={`xth-${th.value}-${th.severity}`}>
              <line
                x1={px}
                y1={plotTop}
                x2={px}
                y2={plotBottom}
                stroke="var(--fg-3)"
                strokeWidth={1}
                strokeDasharray={th.severity === "fail" ? "4 3" : "2 3"}
                strokeOpacity={0.55}
              />
              <text
                x={lx}
                y={plotTop - 5}
                textAnchor="middle"
                className="chart-th-label"
                fill="var(--fg-3)"
              >
                {th.label}
              </text>
            </g>
          );
        })}
        {(yAxis.thresholds ?? []).map((th) => {
          const py = yScale.toPx(th.value);
          if (py <= plotTop + 2 || py >= plotBottom - 2) return null;
          return (
            <g key={`yth-${th.value}-${th.severity}`}>
              <line
                x1={plotLeft}
                y1={py}
                x2={plotRight}
                y2={py}
                stroke="var(--fg-3)"
                strokeWidth={1}
                strokeDasharray={th.severity === "fail" ? "4 3" : "2 3"}
                strokeOpacity={0.55}
              />
              <text
                x={plotRight - 5}
                y={py - 4}
                textAnchor="end"
                className="chart-th-label"
                fill="var(--fg-3)"
              >
                {th.label}
              </text>
            </g>
          );
        })}

        {/* Axis titles */}
        <text
          x={plotLeft + plotW / 2}
          y={h - 6}
          textAnchor="middle"
          className="chart-axis-title"
        >
          {xAxis.label}
        </text>
        <text
          x={14}
          y={plotTop + plotH / 2}
          textAnchor="middle"
          transform={`rotate(-90 14 ${plotTop + plotH / 2})`}
          className="chart-axis-title"
        >
          {yAxis.label}
        </text>

        {/* Data points */}
        <g>
          {points.map((p) => {
            const isSelected = activeSel.has(p.id);
            const isHovered = activeHoverId === p.id;
            const isFocused = focusedId === p.id;
            const dimmed = (hasSelection || brushBox !== null) && !isSelected && !isFocused && !isHovered;
            const r = isHovered || isFocused ? baseRadius + 1.5 : isSelected ? baseRadius + 0.8 : baseRadius;
            const isControl = p.shape !== "circle";
            return (
              <g
                key={p.id}
                fill={dimmed ? "var(--fg-3)" : p.color}
                fillOpacity={dimmed ? 0.28 : isControl ? 0.25 : baseAlpha}
                stroke={
                  isFocused
                    ? "var(--brand)"
                    : isSelected
                      ? "var(--fg)"
                      : isControl
                        ? dimmed
                          ? "var(--fg-3)"
                          : p.color
                        : "var(--bg-page)"
                }
                strokeWidth={isFocused ? 2 : isSelected ? 1.5 : isControl ? 1.8 : 0.9}
                style={{ cursor: "pointer" }}
              >
                {renderShapePath(p.shape, p.x, p.y, r)}
              </g>
            );
          })}
        </g>

        {/* Overlap cluster count pills (5+ stacked points, clamped inside frame) */}
        {clusterBadges.map((cb, idx) => {
          const bw = cb.count >= 100 ? 26 : cb.count >= 10 ? 21 : 16;
          const bx = Math.min(plotRight - bw - 3, cb.x + 6);
          const by = Math.max(plotTop + 3, cb.y - 12);
          return (
            <g key={`cb-${idx}`} style={{ pointerEvents: "none" }}>
              <rect
                x={bx}
                y={by}
                width={bw}
                height={13}
                rx={6}
                fill="var(--bg-card)"
                stroke="var(--bd-strong)"
                strokeWidth={0.8}
              />
              <text
                x={bx + bw / 2}
                y={by + 9.5}
                textAnchor="middle"
                className="chart-th-label"
                fill="var(--fg-2)"
              >
                {cb.count}
              </text>
            </g>
          );
        })}

        {/* Small-N direct labels for non-passing or control points (N <= 15) */}
        {points.length <= 15 &&
          points
            .filter((p) => p.id !== focusedId && (p.shape !== "circle" || p.priority > 0))
            .slice(0, 6)
            .map((p) => {
              const alignRight = p.x > plotLeft + plotW * 0.68;
              const shortName = getLabel(p.item).replace(/_S\d+_L\d+$/i, "");
              return (
                <text
                  key={`lbl-${p.id}`}
                  x={alignRight ? p.x - 8 : p.x + 8}
                  y={p.y + 3.5}
                  textAnchor={alignRight ? "end" : "start"}
                  className="chart-point-label"
                >
                  {shortName.length > 18 ? `${shortName.slice(0, 17)}…` : shortName}
                </text>
              );
            })}

        {/* Persistent focus ring for open Inspector item (no floating text over points) */}
        {focusedPoint && (
          <circle
            cx={focusedPoint.x}
            cy={focusedPoint.y}
            r={baseRadius + 4.5}
            fill="none"
            stroke="var(--brand)"
            strokeWidth={1.8}
            style={{ pointerEvents: "none" }}
          />
        )}

        {/* Hover ring (works for both SVG hover and linked table-row hover) */}
        {hoveredPoint && hoveredPoint.id !== focusedId && (
          <circle
            cx={hoveredPoint.x}
            cy={hoveredPoint.y}
            r={baseRadius + 4}
            fill="none"
            stroke="var(--fg)"
            strokeWidth={1.5}
            strokeOpacity={0.75}
            style={{ pointerEvents: "none" }}
          />
        )}

        {/* Active brush rectangle */}
        {brushBox && (
          <rect
            x={Math.min(brushBox.x0, brushBox.x1)}
            y={Math.min(brushBox.y0, brushBox.y1)}
            width={Math.abs(brushBox.x1 - brushBox.x0)}
            height={Math.abs(brushBox.y1 - brushBox.y0)}
            fill="var(--brand)"
            fillOpacity={0.14}
            stroke="var(--brand)"
            strokeWidth={1.3}
            strokeDasharray="4 2"
            style={{ pointerEvents: "none" }}
          />
        )}
      </svg>

      {/* Crisp floating hover tooltip (only when hovering directly on the plot) */}
      {localHoveredPoint && tooltipStyle && (
        <div
          className="chart-tooltip"
          style={{ left: tooltipStyle.left, top: tooltipStyle.top }}
        >
          <div className="chart-tt-head">
            <span className="chart-tt-title">{getLabel(localHoveredPoint.item)}</span>
            {tooltipMeta?.statusLabel && (
              <span className={`pill ${tooltipMeta.statusCls ?? ""}`} style={{ fontSize: 10, padding: "1px 6px" }}>
                {tooltipMeta.statusLabel}
              </span>
            )}
          </div>
          {tooltipMeta?.reason && <div className="chart-tt-reason">{tooltipMeta.reason}</div>}
          <div className="chart-tt-grid">
            <span>{xAxis.shortLabel}</span>
            <strong className="mono">{fmtXVal(localHoveredPoint.rawX)}</strong>
            <span>{yAxis.shortLabel}</span>
            <strong className="mono">{fmtYVal(localHoveredPoint.rawY)}</strong>
            {(tooltipMeta?.extras ?? []).map((ex) => (
              <div key={ex.label} style={{ display: "contents" }}>
                <span>{ex.label}</span>
                <strong className="mono">{ex.value}</strong>
              </div>
            ))}
          </div>
          {localHoveredPoint.overlapCount > 1 && (
            <div className="chart-tt-overlap">
              +{localHoveredPoint.overlapCount - 1} overlapping here · drag to select all
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ScatterExplorer<T>({
  items,
  getId,
  getLabel,
  getTooltipMeta,
  axes,
  presets,
  colorOptions,
  plotConfig,
  onChangePlotConfig,
  selectedIds,
  onChangeSelection,
  onCommitSelection,
  focusedId,
  onFocusItem,
  onDoubleClickItem,
  hoveredId,
  onHoverItem,
  entityLabel,
  variant = "explorer",
  plotHeight,
  renderSelectionSummary,
  primaryActionLabel,
  onPrimaryAction,
  onExportSelected,
}: ScatterExplorerProps<T>) {
  const defaultPreset = presets[0] ?? { id: "default", label: "Default", x: axes[0]?.id ?? "", y: axes[1]?.id ?? "" };
  const [localX, setLocalX] = useState(plotConfig?.x ?? defaultPreset.x);
  const [localY, setLocalY] = useState(plotConfig?.y ?? defaultPreset.y);
  const [localColor, setLocalColor] = useState(plotConfig?.colorBy ?? colorOptions[0]?.id ?? "status");
  const [localDomain, setLocalDomain] = useState<PlotDomainMode>(plotConfig?.domainMode ?? "fit");
  const [compare, setCompare] = useState(false);
  const [customAxesOpen, setCustomAxesOpen] = useState(false);
  const { ref: outerRef, width: outerWidth } = useElementSize<HTMLDivElement>(760, 340);

  const xId = plotConfig?.x ?? localX;
  const yId = plotConfig?.y ?? localY;
  const colorId = plotConfig?.colorBy ?? localColor;
  const domainMode = plotConfig?.domainMode ?? localDomain;
  const matchesPreset = presets.some((p) => p.x === xId && p.y === yId);
  const showCustomAxes = customAxesOpen || !matchesPreset;

  const updateConfig = (patch: Partial<PlotViewConfig>) => {
    const next: PlotViewConfig = {
      x: patch.x ?? xId,
      y: patch.y ?? yId,
      colorBy: patch.colorBy ?? colorId,
      domainMode: patch.domainMode ?? domainMode,
    };
    setLocalX(next.x!);
    setLocalY(next.y!);
    setLocalColor(next.colorBy!);
    setLocalDomain(next.domainMode!);
    onChangePlotConfig?.(next);
  };

  // Esc clears active brush selection (only if Inspector didn't already consume Esc)
  useEffect(() => {
    if (selectedIds.size === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "Escape") {
        e.preventDefault();
        const empty = new Set<string>();
        onChangeSelection(empty);
        onCommitSelection?.(empty);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedIds.size, onChangeSelection, onCommitSelection]);

  const axisById = useMemo(() => new Map(axes.map((a) => [a.id, a])), [axes]);
  const xAxis = axisById.get(xId) ?? axes[0]!;
  const yAxis = axisById.get(yId) ?? axes[1] ?? axes[0]!;
  const colorOption = colorOptions.find((c) => c.id === colorId) ?? colorOptions[0]!;

  // Second plot for Compare mode (next distinct preset)
  const comparePreset = useMemo(() => {
    return presets.find((p) => p.x !== xAxis.id || p.y !== yAxis.id) ?? presets[1] ?? presets[0];
  }, [presets, xAxis.id, yAxis.id]);
  const canCompare = variant === "explorer" && outerWidth >= 880 && presets.length > 1;
  const showCompare = compare && canCompare && Boolean(comparePreset);

  // Legend entries with live counts (only categories present in `items`)
  const legendEntries = useMemo(() => {
    const counts = new Map<string, { key: string; label: string; color: string; count: number; ids: string[] }>();
    for (const item of items) {
      const key = colorOption.getKey(item);
      const existing = counts.get(key);
      if (existing) {
        existing.count += 1;
        existing.ids.push(getId(item));
      } else {
        counts.set(key, {
          key,
          label: colorOption.getLabel(key),
          color: colorOption.getColor(key),
          count: 1,
          ids: [getId(item)],
        });
      }
    }
    const entries = [...counts.values()];
    if (colorOption.order) {
      const rank = new Map(colorOption.order.map((k, i) => [k, i]));
      entries.sort((a, b) => (rank.get(a.key) ?? 99) - (rank.get(b.key) ?? 99));
    }
    return entries;
  }, [items, colorOption, getId]);

  const selectedItems = useMemo(
    () => (selectedIds.size > 0 ? items.filter((it) => selectedIds.has(getId(it))) : []),
    [items, selectedIds, getId]
  );

  const toggleLegendCohort = (ids: string[]) => {
    const same =
      ids.length > 0 &&
      selectedIds.size === ids.length &&
      ids.every((id) => selectedIds.has(id));
    const next = same ? new Set<string>() : new Set(ids);
    onChangeSelection(next);
    onCommitSelection?.(next);
  };

  const fixedPlotHeight = variant === "embedded" ? (plotHeight ?? 285) : plotHeight;

  // Small-N bullet summary fallback (N < 3)
  if (items.length < 3) {
    return (
      <div ref={outerRef} className="scatter-small-n">
        <div style={{ fontSize: 12, fontWeight: 600, color: "var(--fg-2)" }}>
          {items.length} {items.length === 1 ? entityLabel.replace(/s$/, "") : entityLabel} — metric summary
        </div>
        <div className="scatter-small-grid">
          {items.map((item) => {
            const id = getId(item);
            const meta = getTooltipMeta?.(item);
            return (
              <button
                key={id}
                type="button"
                className={`scatter-small-row ${focusedId === id ? "focused" : ""}`}
                onClick={() => onFocusItem?.(item)}
              >
                <span className="mono" style={{ fontWeight: 600 }}>{getLabel(item)}</span>
                {meta?.statusLabel && (
                  <span className={`pill ${meta.statusCls ?? ""}`} style={{ fontSize: 10.5, padding: "1px 6px" }}>
                    {meta.statusLabel}
                  </span>
                )}
                <span className="mono" style={{ color: "var(--fg-2)", fontSize: 11.5 }}>
                  {xAxis.shortLabel}: {xAxis.formatValue ? xAxis.formatValue(xAxis.getValue(item)) : xAxis.getValue(item)} ·{" "}
                  {yAxis.shortLabel}: {yAxis.formatValue ? yAxis.formatValue(yAxis.getValue(item)) : yAxis.getValue(item)}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div ref={outerRef} className={`scatter-explorer ${variant}`}>
      {/* Header controls */}
      {variant === "explorer" ? (
        <div className="scatter-header">
          <div className="scatter-presets" role="group" aria-label="Plot presets">
            {presets.map((p) => {
              const active = p.x === xAxis.id && p.y === yAxis.id && !customAxesOpen;
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`scatter-preset-btn ${active ? "active" : ""}`}
                  onClick={() => {
                    setCustomAxesOpen(false);
                    updateConfig({ x: p.x, y: p.y });
                  }}
                >
                  {p.label}
                </button>
              );
            })}
            {axes.length > 2 && (
              <button
                type="button"
                className={`scatter-preset-btn ${showCustomAxes ? "active" : ""}`}
                onClick={() => setCustomAxesOpen((o) => !o)}
                title="Choose custom X and Y axes"
              >
                Custom…
              </button>
            )}
          </div>

          <div className="scatter-controls">
            {showCustomAxes && (
              <>
                <label className="scatter-select-wrap">
                  <span>X</span>
                  <select value={xAxis.id} onChange={(e) => updateConfig({ x: e.target.value })}>
                    {axes.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.shortLabel}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="scatter-select-wrap">
                  <span>Y</span>
                  <select value={yAxis.id} onChange={(e) => updateConfig({ y: e.target.value })}>
                    {axes.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.shortLabel}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
            {colorOptions.length === 2 && (
              <button
                type="button"
                className={`btn sm ${colorOption.id !== colorOptions[0]!.id ? "primary" : ""}`}
                onClick={() => {
                  const next = colorOptions.find((c) => c.id !== colorOption.id) ?? colorOptions[0]!;
                  updateConfig({ colorBy: next.id });
                }}
                title={`Color points by ${colorOptions.find((c) => c.id !== colorOption.id)?.label}`}
              >
                By {colorOption.id === colorOptions[0]!.id ? colorOptions[1]!.label : colorOptions[0]!.label}
              </button>
            )}
            {colorOptions.length > 2 && (
              <label className="scatter-select-wrap">
                <span>Color</span>
                <select value={colorOption.id} onChange={(e) => updateConfig({ colorBy: e.target.value })}>
                  {colorOptions.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="seg sm" role="group" aria-label="Axis scale range">
              <button
                type="button"
                aria-pressed={domainMode === "fit"}
                className={domainMode === "fit" ? "active" : ""}
                onClick={() => updateConfig({ domainMode: "fit" })}
                title="Fit axes tightly around data and QC thresholds"
              >
                Fit
              </button>
              <button
                type="button"
                aria-pressed={domainMode === "full"}
                className={domainMode === "full" ? "active" : ""}
                onClick={() => updateConfig({ domainMode: "full" })}
                title="Show full 0–100% / full range"
              >
                Full
              </button>
            </div>
            {canCompare && outerWidth >= 1020 && (
              <button
                type="button"
                className={`btn sm ghost ${showCompare ? "primary" : ""}`}
                onClick={() => setCompare((c) => !c)}
                title="Show two linked scatter plots side by side"
              >
                <Columns2 size={12} /> Compare
              </button>
            )}
          </div>
        </div>
      ) : null}

      {/* Plot surface (single focal or 2-up compare) */}
      <div className={`scatter-stage ${showCompare ? "compare" : ""}`}>
        <SingleScatter
          items={items}
          getId={getId}
          getLabel={getLabel}
          getTooltipMeta={getTooltipMeta}
          xAxis={xAxis}
          yAxis={yAxis}
          colorOption={colorOption}
          domainMode={domainMode}
          selectedIds={selectedIds}
          onChangeSelection={onChangeSelection}
          onCommitSelection={onCommitSelection}
          focusedId={focusedId}
          onFocusItem={onFocusItem}
          onDoubleClickItem={onDoubleClickItem}
          hoveredId={hoveredId}
          onHoverItem={onHoverItem}
          fixedHeight={fixedPlotHeight}
        />
        {showCompare && comparePreset && (
          <SingleScatter
            items={items}
            getId={getId}
            getLabel={getLabel}
            getTooltipMeta={getTooltipMeta}
            xAxis={axisById.get(comparePreset.x) ?? xAxis}
            yAxis={axisById.get(comparePreset.y) ?? yAxis}
            colorOption={colorOption}
            domainMode={domainMode}
            selectedIds={selectedIds}
            onChangeSelection={onChangeSelection}
            onCommitSelection={onCommitSelection}
            focusedId={focusedId}
            onFocusItem={onFocusItem}
            onDoubleClickItem={onDoubleClickItem}
            hoveredId={hoveredId}
            onHoverItem={onHoverItem}
            fixedHeight={fixedPlotHeight}
          />
        )}
      </div>

      {/* Reserved 34px footer: clickable legend counts + selection actions (zero layout shift) */}
      <div className="scatter-footer">
        <div className="scatter-legend">
          {legendEntries.map((entry) => {
            const isActive =
              selectedIds.size === entry.ids.length &&
              entry.ids.every((id) => selectedIds.has(id));
            return (
              <button
                key={entry.key}
                type="button"
                className={`scatter-legend-btn ${isActive ? "active" : ""}`}
                onClick={() => toggleLegendCohort(entry.ids)}
                title={`Click to select all ${entry.count} ${entry.label}`}
              >
                <span className="scatter-legend-dot" style={{ background: entry.color }} />
                <span>{entry.label}</span>
                <span className="mono scatter-legend-count">{entry.count}</span>
              </button>
            );
          })}
        </div>

        <div className="scatter-sel-actions">
          {selectedItems.length > 0 ? (
            <>
              <span className="pill brand" style={{ fontSize: 11, padding: "1px 7px" }}>
                {selectedItems.length} selected
              </span>
              {renderSelectionSummary && (
                <span className="scatter-sel-summary">{renderSelectionSummary(selectedItems)}</span>
              )}
              {primaryActionLabel && onPrimaryAction && (
                <button
                  type="button"
                  className="btn sm primary"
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
                  <Download size={12} /> Export
                </button>
              )}
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => {
                  const empty = new Set<string>();
                  onChangeSelection(empty);
                  onCommitSelection?.(empty);
                }}
                title="Clear selection (Esc)"
              >
                <X size={12} /> Clear
              </button>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
