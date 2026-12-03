import { useMemo, useState } from "react";
import type { QcThresholds } from "../../lib/qcThresholds";
import type { LivePoolStat, LiveSampleTelemetry, LiveTracePoint } from "../../types";
import { deterministicJitter, formatCompact, niceLinearTicks } from "./scales";
import { useElementSize } from "./useElementSize";

export function YieldTimeSeries({
  trace,
  durationMs,
  completed = false,
}: {
  trace: LiveTracePoint[];
  durationMs?: number;
  completed?: boolean;
}) {
  const { ref, width } = useElementSize<HTMLDivElement>(480, 214);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const w = Math.max(240, width);
  const padL = 52;
  const padR = 14;
  const topH = 128;
  const gap = 14;
  const botH = 52;
  const padT = 10;
  const padB = 22;
  const totalH = padT + topH + gap + botH + padB;
  const plotW = Math.max(80, w - padL - padR);

  const maxDataT = trace.length > 0 ? trace[trace.length - 1]!.elapsedSec : 0;
  const maxT = Math.max(
    0.5,
    typeof durationMs === "number" && durationMs > 0 ? Math.max(durationMs / 1000, maxDataT) : maxDataT || 2
  );
  const maxPairs = Math.max(100, ...trace.map((p) => p.inputPairs));
  const maxMbps = Math.max(2, ...trace.map((p) => p.mbps));

  const xTicks = useMemo(() => niceLinearTicks(0, maxT, Math.min(6, Math.floor(plotW / 70))), [maxT, plotW]);
  const pairTicks = useMemo(() => niceLinearTicks(0, maxPairs, 4), [maxPairs]);
  const mbpsTicks = useMemo(() => niceLinearTicks(0, maxMbps, 2), [maxMbps]);

  const toX = (sec: number) => padL + (Math.min(maxT, Math.max(0, sec)) / maxT) * plotW;
  const toPairY = (v: number) => padT + topH - (Math.min(maxPairs, Math.max(0, v)) / maxPairs) * topH;
  const botTop = padT + topH + gap;
  const toMbpsY = (v: number) => botTop + botH - (Math.min(maxMbps, Math.max(0, v)) / maxMbps) * botH;

  const fmtSec = (s: number) => (s >= 60 ? `${Math.floor(s / 60)}m${Math.round(s % 60)}s` : `${s >= 10 ? Math.round(s) : s.toFixed(1).replace(/\.0$/, "")}s`);

  if (trace.length === 0) {
    return (
      <div ref={ref} className="proc-chart-empty" style={{ height: totalH }}>
        {completed
          ? "No throughput trace recorded for this run."
          : "Throughput trace will appear during demuxing…"}
      </div>
    );
  }

  const inputPts = trace.map((p) => `${toX(p.elapsedSec).toFixed(1)},${toPairY(p.inputPairs).toFixed(1)}`).join(" ");
  const keptPts = trace.map((p) => `${toX(p.elapsedSec).toFixed(1)},${toPairY(p.keptPairs).toFixed(1)}`).join(" ");
  const mbpsPts = trace.map((p) => `${toX(p.elapsedSec).toFixed(1)},${toMbpsY(p.mbps).toFixed(1)}`).join(" ");
  const keptArea =
    `M ${toX(trace[0]!.elapsedSec).toFixed(1)} ${(padT + topH).toFixed(1)} ` +
    trace.map((p) => `L ${toX(p.elapsedSec).toFixed(1)} ${toPairY(p.keptPairs).toFixed(1)}`).join(" ") +
    ` L ${toX(trace[trace.length - 1]!.elapsedSec).toFixed(1)} ${(padT + topH).toFixed(1)} Z`;

  const hoverPt = hoverIdx !== null ? trace[hoverIdx] ?? null : null;

  return (
    <div ref={ref} style={{ position: "relative", width: "100%" }}>
      <svg
        width={w}
        height={totalH}
        style={{ display: "block" }}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const mx = e.clientX - rect.left;
          if (mx < padL || mx > padL + plotW) {
            setHoverIdx(null);
            return;
          }
          const tTarget = ((mx - padL) / plotW) * maxT;
          let best = 0;
          let bestD = Infinity;
          for (let i = 0; i < trace.length; i++) {
            const d = Math.abs(trace[i]!.elapsedSec - tTarget);
            if (d < bestD) {
              bestD = d;
              best = i;
            }
          }
          setHoverIdx(best);
        }}
        onMouseLeave={() => setHoverIdx(null)}
        role="img"
        aria-label="Cumulative read yield and throughput over time"
      >
        {/* Top track: Cumulative Pairs */}
        <rect x={padL} y={padT} width={plotW} height={topH} fill="var(--bg-page)" stroke="var(--bd)" rx={3} />
        {pairTicks.map((t) => {
          const y = toPairY(t);
          return (
            <g key={`py-${t}`}>
              <line x1={padL} y1={y} x2={padL + plotW} y2={y} stroke="var(--viz-grid)" />
              <text x={padL - 7} y={y + 3.5} textAnchor="end" className="chart-tick">
                {formatCompact(t)}
              </text>
            </g>
          );
        })}
        <path d={keptArea} fill="var(--viz-pass)" fillOpacity={0.14} />
        <polyline points={inputPts} fill="none" stroke="var(--viz-violet)" strokeWidth={1.6} />
        <polyline points={keptPts} fill="none" stroke="var(--viz-pass)" strokeWidth={2} />

        {/* Bottom track: MB/s */}
        <rect x={padL} y={botTop} width={plotW} height={botH} fill="var(--bg-page)" stroke="var(--bd)" rx={3} />
        {mbpsTicks.map((t) => {
          const y = toMbpsY(t);
          return (
            <g key={`my-${t}`}>
              <line x1={padL} y1={y} x2={padL + plotW} y2={y} stroke="var(--viz-grid)" />
              <text x={padL - 7} y={y + 3.5} textAnchor="end" className="chart-tick">
                {formatCompact(t)}
              </text>
            </g>
          );
        })}
        <text x={padL + 6} y={botTop + 12} className="chart-th-label" fill="var(--viz-teal)">
          MB/s
        </text>
        <polyline points={mbpsPts} fill="none" stroke="var(--viz-teal)" strokeWidth={1.6} />

        {/* Shared X ticks */}
        {xTicks.map((t) => {
          const x = toX(t);
          return (
            <g key={`xt-${t}`}>
              <line x1={x} y1={padT} x2={x} y2={padT + topH} stroke="var(--viz-grid)" strokeOpacity={0.6} />
              <line x1={x} y1={botTop} x2={x} y2={botTop + botH} stroke="var(--viz-grid)" strokeOpacity={0.6} />
              <text x={x} y={totalH - 5} textAnchor="middle" className="chart-tick">
                {fmtSec(t)}
              </text>
            </g>
          );
        })}

        {/* Hover crosshair */}
        {hoverPt && (
          <g style={{ pointerEvents: "none" }}>
            <line
              x1={toX(hoverPt.elapsedSec)}
              y1={padT}
              x2={toX(hoverPt.elapsedSec)}
              y2={botTop + botH}
              stroke="var(--fg-2)"
              strokeDasharray="3 2"
              strokeWidth={1}
            />
            <circle cx={toX(hoverPt.elapsedSec)} cy={toPairY(hoverPt.keptPairs)} r={3.5} fill="var(--viz-pass)" stroke="var(--bg-page)" strokeWidth={1.5} />
            <circle cx={toX(hoverPt.elapsedSec)} cy={toMbpsY(hoverPt.mbps)} r={3} fill="var(--viz-teal)" stroke="var(--bg-page)" strokeWidth={1.5} />
          </g>
        )}
      </svg>

      {hoverPt && (
        <div
          className="chart-tooltip"
          style={{
            left: Math.min(w - 190, Math.max(padL + 4, toX(hoverPt.elapsedSec) + 10)),
            top: 8,
            minWidth: 165,
          }}
        >
          <div className="chart-tt-head">
            <span className="chart-tt-title mono">{fmtSec(hoverPt.elapsedSec)}</span>
          </div>
          <div className="chart-tt-grid">
            <span>Input pairs</span>
            <strong className="mono">{hoverPt.inputPairs.toLocaleString()}</strong>
            <span>Kept pairs</span>
            <strong className="mono">{hoverPt.keptPairs.toLocaleString()}</strong>
            <span>Throughput</span>
            <strong className="mono">{hoverPt.mbps.toFixed(1)} MB/s</strong>
          </div>
        </div>
      )}
    </div>
  );
}

export function QcDistributionChart({
  mode,
  samples,
  targetCount,
  poolStats,
  thresholds,
  inCallPhase,
}: {
  mode: "loci" | "depth" | "pools";
  samples: LiveSampleTelemetry[];
  targetCount: number;
  poolStats: LivePoolStat[];
  thresholds: QcThresholds;
  inCallPhase: boolean;
}) {
  const { ref, width } = useElementSize<HTMLDivElement>(480, 180);
  const [hoveredSample, setHoveredSample] = useState<string | null>(null);

  const w = Math.max(240, width);
  const h = 180;

  // --- Pools horizontal bar chart (generous right gutter so values never clip) ---
  if (mode === "pools") {
    if (poolStats.length === 0) {
      return (
        <div ref={ref} className="proc-chart-empty" style={{ height: h }}>
          Pool coverage populates as samples finish calling…
        </div>
      );
    }
    const labelW = 90;
    const rightW = 108;
    const barW = Math.max(60, w - labelW - rightW);
    const padT = 14;
    const rowH = Math.min(34, Math.max(24, (h - padT - 12) / poolStats.length));
    const svgH = Math.max(h, padT + poolStats.length * rowH + 12);
    const threshX = labelW + (thresholds.poolActiveMinPct / 100) * barW;

    return (
      <div ref={ref} style={{ width: "100%" }}>
        <svg width={w} height={svgH} style={{ display: "block" }} role="img" aria-label="Pool coverage balance">
          <line
            x1={threshX}
            y1={padT - 6}
            x2={threshX}
            y2={padT + poolStats.length * rowH}
            stroke="var(--warn)"
            strokeDasharray="3 3"
            strokeWidth={1}
          />
          {poolStats.map((ps, i) => {
            const y = padT + i * rowH;
            const pct = Math.max(0, Math.min(100, ps.meanCoveragePct));
            const fill =
              pct < thresholds.poolActiveMinPct
                ? "var(--viz-fail)"
                : pct < thresholds.samplePassLociPct
                  ? "var(--viz-warn)"
                  : "var(--viz-pass)";
            return (
              <g key={ps.pool}>
                <text x={labelW - 8} y={y + rowH * 0.5 + 3} textAnchor="end" className="chart-tick" fill="var(--fg-2)">
                  {ps.pool.length > 11 ? `${ps.pool.slice(0, 10)}…` : ps.pool}
                </text>
                <rect x={labelW} y={y + 4} width={barW} height={rowH - 10} rx={3} fill="var(--bg-sub)" />
                <rect
                  x={labelW}
                  y={y + 4}
                  width={Math.max(2, (pct / 100) * barW)}
                  height={rowH - 10}
                  rx={3}
                  fill={fill}
                  fillOpacity={0.85}
                />
                <text
                  x={labelW + barW + 8}
                  y={y + rowH * 0.5 + 3}
                  textAnchor="start"
                  className="chart-tick"
                  fill="var(--fg-2)"
                >
                  {Math.round(pct)}% · {ps.medianDepth.toLocaleString()}×
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    );
  }

  // --- Depth or Loci distribution (dot strip for N < 30, histogram with y-axis for N >= 30) ---
  const clinical = samples.filter((s) => {
    if (s.role === "neg") return false;
    if (mode === "depth") return s.stage === "called";
    return s.stage === "demuxed" || s.stage === "calling" || s.stage === "called";
  });

  if (clinical.length === 0) {
    return (
      <div ref={ref} className="proc-chart-empty" style={{ height: h }}>
        {mode === "depth" ? "Depth distribution populates during calling…" : "Waiting for first completed sample…"}
      </div>
    );
  }

  const padL = 44;
  const padR = 16;
  const padT = 22;
  const padB = 34;
  const plotW = Math.max(80, w - padL - padR);
  const plotH = Math.max(60, h - padT - padB);

  const isDepth = mode === "depth";
  const maxDepthLog = Math.max(3, ...clinical.map((s) => Math.log10(Math.max(1, s.medianDepth ?? 0) + 1)));
  const maxXVal = isDepth ? maxDepthLog : Math.max(1, targetCount);
  const getVal = (s: LiveSampleTelemetry) =>
    isDepth
      ? Math.log10(Math.max(0, s.medianDepth ?? 0) + 1)
      : inCallPhase && s.stage === "called"
        ? (s.lociCalled ?? 0)
        : (s.lociWithReads ?? 0);

  const toX = (v: number) => padL + (Math.max(0, Math.min(maxXVal, v)) / maxXVal) * plotW;

  const threshVal = isDepth
    ? Math.log10(thresholds.sampleMinDepth + 1)
    : (thresholds.samplePassLociPct / 100) * targetCount;
  const threshLabel = isDepth ? `${thresholds.sampleMinDepth}×` : `${thresholds.samplePassLociPct}%`;
  const threshX = toX(threshVal);

  const xTicks = isDepth
    ? [0, 1, 2, 3, 4].filter((e) => e <= maxDepthLog + 0.05).map((e) => ({
        v: e,
        label: e === 0 ? "0" : `${formatCompact(Math.pow(10, e))}×`,
      }))
    : niceLinearTicks(0, targetCount, 5).map((v) => ({ v, label: String(Math.round(v)) }));

  const dotColor = (s: LiveSampleTelemetry) => {
    if (isDepth) {
      return (s.medianDepth ?? 0) < thresholds.sampleMinDepth ? "var(--viz-fail)" : "var(--viz-pass)";
    }
    const loci = inCallPhase && s.stage === "called" ? (s.lociCalled ?? 0) : (s.lociWithReads ?? 0);
    const pct = targetCount > 0 ? (loci / targetCount) * 100 : 0;
    if (pct < thresholds.sampleFailLociPct) return "var(--viz-fail)";
    if (pct < thresholds.samplePassLociPct) return "var(--viz-warn)";
    return "var(--viz-pass)";
  };

  // Dot strip when N < 30 (much more informative than 2 lonely histogram bars)
  if (clinical.length < 30) {
    const hovered = hoveredSample ? clinical.find((s) => s.sample === hoveredSample) ?? null : null;
    const labelW = threshLabel.length * 6.5 + 10;
    return (
      <div ref={ref} style={{ position: "relative", width: "100%" }}>
        <svg width={w} height={h} style={{ display: "block" }} role="img" aria-label={`${mode} distribution`}>
          <rect x={padL} y={padT} width={plotW} height={plotH} fill="var(--bg-page)" stroke="var(--bd)" rx={3} />
          {xTicks.map((t) => {
            const x = toX(t.v);
            return (
              <g key={`xt-${t.v}`}>
                <line x1={x} y1={padT} x2={x} y2={padT + plotH} stroke="var(--viz-grid)" />
                <text x={x} y={padT + plotH + 15} textAnchor="middle" className="chart-tick">
                  {t.label}
                </text>
              </g>
            );
          })}
          {/* Shaded below-threshold zone */}
          <rect
            x={padL}
            y={padT}
            width={Math.max(0, threshX - padL)}
            height={plotH}
            fill={isDepth ? "var(--err)" : "var(--warn)"}
            fillOpacity={0.05}
          />
          <line
            x1={threshX}
            y1={padT}
            x2={threshX}
            y2={padT + plotH}
            stroke={isDepth ? "var(--err)" : "var(--warn)"}
            strokeDasharray="4 3"
            strokeWidth={1}
          />
          <rect
            x={Math.max(padL, Math.min(padL + plotW - labelW, threshX - labelW / 2))}
            y={padT - 15}
            width={labelW}
            height={14}
            rx={3}
            fill="var(--bg-card)"
            stroke={isDepth ? "var(--err)" : "var(--warn)"}
            strokeOpacity={0.6}
            strokeWidth={0.8}
          />
          <text
            x={Math.max(padL, Math.min(padL + plotW - labelW, threshX - labelW / 2)) + labelW / 2}
            y={padT - 5}
            textAnchor="middle"
            className="chart-th-label"
            fill={isDepth ? "var(--err)" : "var(--warn)"}
          >
            {threshLabel}
          </text>

          {/* Horizontal baseline & jittered sample dots */}
          <line
            x1={padL}
            y1={padT + plotH / 2}
            x2={padL + plotW}
            y2={padT + plotH / 2}
            stroke="var(--viz-grid)"
          />
          {clinical.map((s) => {
            const x = toX(getVal(s));
            const y = padT + plotH / 2 + deterministicJitter(s.sample, plotH * 0.32, mode);
            const isHov = hoveredSample === s.sample;
            return (
              <circle
                key={s.sample}
                cx={x}
                cy={y}
                r={isHov ? 6.5 : 5}
                fill={dotColor(s)}
                fillOpacity={0.88}
                stroke={isHov ? "var(--fg)" : "var(--bg-page)"}
                strokeWidth={isHov ? 1.8 : 1.1}
                style={{ cursor: "pointer" }}
                onMouseEnter={() => setHoveredSample(s.sample)}
                onMouseLeave={() => setHoveredSample(null)}
              />
            );
          })}
          <text x={padL + plotW / 2} y={h - 4} textAnchor="middle" className="chart-axis-title">
            {isDepth ? "Median Called Depth (log)" : `Loci (out of ${targetCount})`}
          </text>
        </svg>

        {hovered && (
          <div
            className="chart-tooltip"
            style={{
              left: Math.min(w - 190, Math.max(padL, toX(getVal(hovered)) + 10)),
              top: 10,
              minWidth: 160,
            }}
          >
            <div className="chart-tt-head">
              <span className="chart-tt-title">{hovered.sample}</span>
            </div>
            <div className="chart-tt-grid">
              <span>{isDepth ? "Median Depth" : "Loci"}</span>
              <strong className="mono">
                {isDepth
                  ? `${(hovered.medianDepth ?? 0).toLocaleString()}×`
                  : `${inCallPhase && hovered.stage === "called" ? (hovered.lociCalled ?? 0) : (hovered.lociWithReads ?? 0)} / ${targetCount}`}
              </strong>
            </div>
          </div>
        )}
      </div>
    );
  }

  // Histogram with count y-axis when N >= 30
  const binsCount = 16;
  const counts = new Array<number>(binsCount).fill(0);
  for (const s of clinical) {
    const frac = Math.max(0, Math.min(0.9999, getVal(s) / maxXVal));
    counts[Math.floor(frac * binsCount)]! += 1;
  }
  const maxC = Math.max(1, ...counts);
  const yTicks = niceLinearTicks(0, maxC, 4);
  const bw = plotW / binsCount;
  const labelW = threshLabel.length * 6.5 + 10;

  return (
    <div ref={ref} style={{ width: "100%" }}>
      <svg width={w} height={h} style={{ display: "block" }} role="img" aria-label={`${mode} histogram`}>
        <rect x={padL} y={padT} width={plotW} height={plotH} fill="var(--bg-page)" stroke="var(--bd)" rx={3} />
        {yTicks.map((t) => {
          const y = padT + plotH - (t / maxC) * plotH;
          return (
            <g key={`hy-${t}`}>
              <line x1={padL} y1={y} x2={padL + plotW} y2={y} stroke="var(--viz-grid)" />
              <text x={padL - 7} y={y + 3.5} textAnchor="end" className="chart-tick">
                {Math.round(t)}
              </text>
            </g>
          );
        })}
        {counts.map((c, i) => {
          if (c === 0) return null;
          const bh = (c / maxC) * plotH;
          const binMidVal = ((i + 0.5) / binsCount) * maxXVal;
          const fill = isDepth
            ? binMidVal < threshVal
              ? "var(--viz-fail)"
              : "var(--viz-pass)"
            : (binMidVal / maxXVal) * 100 < thresholds.sampleFailLociPct
              ? "var(--viz-fail)"
              : (binMidVal / maxXVal) * 100 < thresholds.samplePassLociPct
                ? "var(--viz-warn)"
                : "var(--viz-pass)";
          return (
            <rect
              key={`hb-${i}`}
              x={padL + i * bw + 1}
              y={padT + plotH - bh}
              width={Math.max(2, bw - 2)}
              height={bh}
              rx={2}
              fill={fill}
              fillOpacity={0.85}
            />
          );
        })}
        <line
          x1={threshX}
          y1={padT}
          x2={threshX}
          y2={padT + plotH}
          stroke={isDepth ? "var(--err)" : "var(--warn)"}
          strokeDasharray="4 3"
          strokeWidth={1}
        />
        <rect
          x={Math.max(padL, Math.min(padL + plotW - labelW, threshX - labelW / 2))}
          y={padT - 15}
          width={labelW}
          height={14}
          rx={3}
          fill="var(--bg-card)"
          stroke={isDepth ? "var(--err)" : "var(--warn)"}
          strokeOpacity={0.6}
          strokeWidth={0.8}
        />
        <text
          x={Math.max(padL, Math.min(padL + plotW - labelW, threshX - labelW / 2)) + labelW / 2}
          y={padT - 5}
          textAnchor="middle"
          className="chart-th-label"
          fill={isDepth ? "var(--err)" : "var(--warn)"}
        >
          {threshLabel}
        </text>
        {xTicks.map((t) => (
          <text key={`hxt-${t.v}`} x={toX(t.v)} y={padT + plotH + 15} textAnchor="middle" className="chart-tick">
            {t.label}
          </text>
        ))}
        <text x={padL + plotW / 2} y={h - 4} textAnchor="middle" className="chart-axis-title">
          {isDepth ? "Median Called Depth (log)" : `Loci (out of ${targetCount})`}
        </text>
      </svg>
    </div>
  );
}
