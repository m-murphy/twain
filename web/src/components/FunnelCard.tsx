import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { DEFAULT_QC_THRESHOLDS, type QcThresholds } from "../lib/qcThresholds";
import type { FunnelTotals, SampleQcRow } from "../types";

interface FunnelCardProps {
  funnel: FunnelTotals;
  samples?: SampleQcRow[];
  thresholds?: QcThresholds;
  onInspectSample?: (sample: string) => void;
}

function pct(part: number, total: number): number {
  if (total <= 0) return 0;
  return (part / total) * 100;
}

function fmtPct(v: number): string {
  if (v === 0) return "0.0%";
  return v < 1 ? `${v.toFixed(2)}%` : `${v.toFixed(1)}%`;
}

export function FunnelCard({
  funnel,
  samples,
  thresholds = DEFAULT_QC_THRESHOLDS,
  onInspectSample,
}: FunnelCardProps) {
  const [showWorst, setShowWorst] = useState(false);
  const total = Math.max(1, funnel.input);
  const segments = [
    { label: "Kept (merged / joined)", count: funnel.kept, color: "var(--brand)" },
    { label: "No primer", count: funnel.noPrimer, color: "#8b5cf6" },
    { label: "Primer mismatch / ambiguous", count: funnel.primerMismatch, color: "var(--warn)" },
    { label: "Short / PhiX", count: funnel.shortOrPhix, color: "var(--fg-3)" },
    { label: "Low quality (EE / N)", count: funnel.lowQuality, color: "var(--err)" },
    { label: "Unmerged", count: funnel.unmerged, color: "var(--bd-strong)" },
  ];

  const lowestMergeSamples = useMemo(() => {
    if (!samples || samples.length === 0) return [];
    return samples
      .filter((s) => s.role !== "neg" && s.inputPairs > 0)
      .map((s) => ({
        sample: s.sample,
        inputPairs: s.inputPairs,
        mergedPairs: s.mergedPairs,
        rate: s.mergeRate ?? (s.inputPairs > 0 ? s.mergedPairs / s.inputPairs : 0),
      }))
      .sort((a, b) => a.rate - b.rate)
      .slice(0, 6);
  }, [samples]);

  return (
    <div className="card">
      <div className="card-head" style={{ marginBottom: 10 }}>
        <div className="card-title">Read-Loss Funnel</div>
        <span style={{ fontSize: 12, color: "var(--fg-2)", fontFamily: "var(--f-mono)" }}>
          {funnel.input.toLocaleString()} input → {funnel.kept.toLocaleString()} kept (
          {fmtPct(pct(funnel.kept, total))})
        </span>
      </div>

      <div className="funnel-bar">
        {segments.map((s) => {
          const w = pct(s.count, total);
          if (w <= 0) return null;
          return (
            <div
              key={s.label}
              style={{ width: `${w}%`, background: s.color }}
              title={`${s.label}: ${s.count.toLocaleString()} (${fmtPct(w)})`}
            />
          );
        })}
      </div>

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div className="funnel-legend">
          {segments.map((s) => (
            <span key={s.label} className="fl-item">
              <span className="fl-dot" style={{ background: s.color }} />
              {s.label} {fmtPct(pct(s.count, total))}
            </span>
          ))}
        </div>

        {lowestMergeSamples.length > 0 && (
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => setShowWorst((v) => !v)}
            style={{ fontSize: 11.5 }}
          >
            {showWorst ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            Lowest merge-rate samples
          </button>
        )}
      </div>

      {showWorst && lowestMergeSamples.length > 0 && (
        <div
          style={{
            marginTop: 10,
            paddingTop: 10,
            borderTop: "1px solid var(--bd)",
            display: "flex",
            flexWrap: "wrap",
            gap: 6,
          }}
        >
          {lowestMergeSamples.map((s) => (
            <button
              key={s.sample}
              type="button"
              className="btn sm"
              style={{ fontFamily: "var(--f-mono)", fontSize: 11.5 }}
              title={`${s.mergedPairs.toLocaleString()} / ${s.inputPairs.toLocaleString()} pairs merged — click to inspect`}
              onClick={() => onInspectSample?.(s.sample)}
            >
              <span>{s.sample}</span>
              <span
                style={{
                  color: s.rate < thresholds.sampleLowMergePct / 100 ? "var(--err)" : "var(--warn)",
                }}
              >
                {(s.rate * 100).toFixed(1)}%
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
