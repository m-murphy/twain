import { useEffect, useMemo, useState } from "react";
import { Check, ChevronDown, ChevronUp, Copy, X } from "lucide-react";
import type { ParsedCallEntry } from "../lib/qc";
import { DEFAULT_QC_THRESHOLDS, type QcThresholds } from "../lib/qcThresholds";
import type { LocusQcRow, SampleQcRow } from "../types";
import { sampleStatusPill } from "./PlateQcCard";

interface SampleInspectorProps {
  sample: SampleQcRow;
  calls: ParsedCallEntry[] | null;
  loadingCalls: boolean;
  thresholds?: QcThresholds;
  positionLabel?: string; // e.g. "12 / 192"
  onPrev?: () => void;
  onNext?: () => void;
  onClose: () => void;
  onJumpToLocus: (locus: string) => void;
}

export function SampleInspector({
  sample,
  calls,
  loadingCalls,
  thresholds = DEFAULT_QC_THRESHOLDS,
  positionLabel,
  onPrev,
  onNext,
  onClose,
  onJumpToLocus,
}: SampleInspectorProps) {
  const [callQuery, setCallQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCallQuery("");
    setShowAll(false);
    setCopied(false);
  }, [sample.sample]);

  const badge = sampleStatusPill(sample);
  const mRate =
    sample.mergeRate ?? (sample.inputPairs > 0 ? sample.mergedPairs / sample.inputPairs : 0);

  const filteredCalls = useMemo(() => {
    if (!calls) return [];
    const q = callQuery.trim().toLowerCase();
    if (!q) return calls;
    return calls.filter(
      (c) =>
        c.locus.toLowerCase().includes(q) ||
        c.flagNames.some((f) => f.toLowerCase().includes(q)) ||
        c.seq.toLowerCase().includes(q)
    );
  }, [calls, callQuery]);

  const visibleCalls = showAll ? filteredCalls : filteredCalls.slice(0, 100);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(sample.sample);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  return (
    <aside className="inspector-pane" aria-label={`Details for sample ${sample.sample}`}>
      <div className="inspector-head">
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span className={`pill ${badge.cls}`}>{badge.label}</span>
            {sample.well && (
              <span style={{ fontFamily: "var(--f-mono)", fontSize: 11.5, color: "var(--fg-2)" }}>
                {sample.plate ? `${sample.plate} · ` : ""}
                {sample.well}
              </span>
            )}
            {positionLabel && (
              <span style={{ fontFamily: "var(--f-mono)", fontSize: 11, color: "var(--fg-3)", marginLeft: "auto" }}>
                {positionLabel}
              </span>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 4 }}>
            <code
              style={{
                fontSize: 12,
                fontWeight: 600,
                background: "transparent",
                padding: 0,
                wordBreak: "break-all",
              }}
            >
              {sample.sample}
            </code>
            <button
              type="button"
              className="btn ghost sm"
              style={{ padding: 3, flexShrink: 0 }}
              title="Copy sample ID"
              aria-label="Copy sample ID"
              onClick={handleCopy}
            >
              {copied ? <Check size={12} style={{ color: "var(--ok)" }} /> : <Copy size={12} />}
            </button>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
          {onPrev && (
            <button
              type="button"
              className="btn ghost sm"
              style={{ padding: 4 }}
              title="Previous sample (↑ / k)"
              aria-label="Previous sample"
              onClick={onPrev}
            >
              <ChevronUp size={14} />
            </button>
          )}
          {onNext && (
            <button
              type="button"
              className="btn ghost sm"
              style={{ padding: 4 }}
              title="Next sample (↓ / j)"
              aria-label="Next sample"
              onClick={onNext}
            >
              <ChevronDown size={14} />
            </button>
          )}
          <button
            type="button"
            className="btn ghost sm"
            style={{ padding: 4 }}
            title="Close inspector (Esc)"
            aria-label="Close inspector"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="inspector-body">
        {sample.statusReason && (
          <div className="inspector-note">{sample.statusReason}</div>
        )}

        <div className="inspector-kv-grid">
          <div className="inspector-kv">
            <span>Median Depth</span>
            <strong>{sample.medianDepth.toLocaleString()}×</strong>
          </div>
          <div className="inspector-kv">
            <span>Loci Called</span>
            <strong>
              {sample.lociCalled} / {sample.lociTotal}
            </strong>
          </div>
          <div className="inspector-kv">
            <span>Merged / Input</span>
            <strong>
              {sample.mergedPairs.toLocaleString()}
              {sample.inputPairs > 0 ? ` (${(mRate * 100).toFixed(1)}%)` : ""}
            </strong>
          </div>
          <div className="inspector-kv">
            <span>Est. Genomes</span>
            <strong>
              {sample.genomes > 0 && Number.isFinite(sample.genomes)
                ? Math.round(sample.genomes).toLocaleString()
                : "—"}
            </strong>
          </div>
          <div className="inspector-kv">
            <span>MOI (2nd-max)</span>
            <strong>{sample.role === "neg" ? "—" : sample.moi || "—"}</strong>
          </div>
          <div className="inspector-kv">
            <span>Damage Rate</span>
            <strong>{(sample.damage * 100).toFixed(3)}%</strong>
          </div>
          {sample.chemistry && (
            <div className="inspector-kv">
              <span>Chemistry</span>
              <strong>{sample.chemistry}</strong>
            </div>
          )}
          {typeof sample.density === "number" && Number.isFinite(sample.density) && (
            <div className="inspector-kv">
              <span>qPCR Density</span>
              <strong>{sample.density.toLocaleString()}</strong>
            </div>
          )}
        </div>

        {sample.poolCoverage && Object.keys(sample.poolCoverage).length > 1 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
            {Object.entries(sample.poolCoverage).map(([pool, cov]) => {
              const pct = cov.total > 0 ? Math.round((cov.called / cov.total) * 100) : 0;
              const drop = sample.poolDropouts?.includes(pool);
              return (
                <span
                  key={pool}
                  className={`pill ${drop ? "err" : pct < thresholds.poolActiveMinPct ? "warn" : ""}`}
                  style={{ fontSize: 11 }}
                >
                  {pool}: {cov.called}/{cov.total} ({pct}%) · {cov.depth}×
                </span>
              );
            })}
          </div>
        )}

        {/* Calls section */}
        <div className="inspector-section-head">
          <span>
            Called Alleles ({sample.totalCalls} total · {sample.minorCalls} minor)
          </span>
          <input
            type="text"
            aria-label="Filter calls in inspector"
            placeholder="Filter locus or flag…"
            value={callQuery}
            onChange={(e) => setCallQuery(e.target.value)}
            style={{ width: 155, padding: "4px 8px", fontSize: 11.5 }}
          />
        </div>

        {loadingCalls && (
          <div style={{ fontSize: 12, color: "var(--fg-2)", padding: "8px 0" }}>
            Indexing calls from OPFS…
          </div>
        )}
        {!loadingCalls && calls && filteredCalls.length === 0 && (
          <div style={{ fontSize: 12, color: "var(--fg-3)", padding: "8px 0" }}>
            {calls.length === 0 ? "No alleles called in this sample." : "No calls match filter."}
          </div>
        )}

        {!loadingCalls && visibleCalls.length > 0 && (
          <>
            <div className="inspector-calls-wrap">
              <table className="inspector-calls-table">
                <thead>
                  <tr>
                    <th>Locus / Seq</th>
                    <th className="num">Reads</th>
                    <th className="num">Share</th>
                    <th className="num" title="Evidence (log10 p) / Prior odds">
                      Evidence
                    </th>
                    <th>Flags</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleCalls.map((c, idx) => (
                    <tr key={`${c.locus}-${idx}`}>
                      <td style={{ whiteSpace: "normal", maxWidth: 185 }}>
                        <button
                          type="button"
                          className="inline-link"
                          style={{ fontFamily: "var(--f-mono)", fontSize: 11.5, textAlign: "left", wordBreak: "break-all" }}
                          title={`Jump to ${c.locus} in Loci tab`}
                          onClick={() => onJumpToLocus(c.locus)}
                        >
                          {c.locus}
                        </button>
                        <div
                          style={{
                            fontFamily: "var(--f-mono)",
                            fontSize: 10,
                            color: "var(--fg-3)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                          title={c.seq}
                        >
                          {c.seq.slice(0, 26)}
                          {c.seq.length > 26 ? `… (${c.seq.length}bp)` : ""}
                        </div>
                      </td>
                      <td className="num">{c.reads.toLocaleString()}</td>
                      <td className="num">{(c.share * 100).toFixed(1)}%</td>
                      <td
                        className="num"
                        title={`Evidence (log10 p): ${c.log10Tail || "—"} · Prior odds: ${Number.isFinite(c.log10Odds) ? c.log10Odds.toFixed(2) : "—"}`}
                      >
                        <div>{c.log10Tail || "—"}</div>
                        {Number.isFinite(c.log10Odds) && c.log10Odds !== 0 && (
                          <div style={{ fontSize: 10, color: "var(--fg-3)" }}>
                            {c.log10Odds > 0 ? `+${c.log10Odds.toFixed(1)}` : c.log10Odds.toFixed(1)}
                          </div>
                        )}
                      </td>
                      <td>
                        {c.flags.length > 0 ? (
                          <span className="pill warn" style={{ fontSize: 10.5, padding: "1px 6px" }} title={c.flags.join("; ")}>
                            {c.flagNames.join(", ")}
                          </span>
                        ) : (
                          <span style={{ color: "var(--fg-3)" }}>—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {filteredCalls.length > 100 && (
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11.5, color: "var(--fg-2)" }}>
                <span>
                  Showing {visibleCalls.length} of {filteredCalls.length} calls
                </span>
                <button type="button" className="inline-link" onClick={() => setShowAll((v) => !v)}>
                  {showAll ? "Show top 100" : `Show all ${filteredCalls.length}`}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}

interface LocusInspectorProps {
  locus: LocusQcRow;
  poolColor: string;
  positionLabel?: string;
  onPrev?: () => void;
  onNext?: () => void;
  onClose: () => void;
  onInspectSample: (sample: string) => void;
}

export function LocusInspector({
  locus,
  poolColor,
  positionLabel,
  onPrev,
  onNext,
  onClose,
  onInspectSample,
}: LocusInspectorProps) {
  const [dropQuery, setDropQuery] = useState("");

  useEffect(() => {
    setDropQuery("");
  }, [locus.locus]);

  const usePass = Boolean(
    locus.passingTotal && locus.passingTotal >= 3 && typeof locus.passingCovered === "number"
  );
  const effDrop = usePass ? (locus.passingDropoutPct ?? locus.dropoutPct) : locus.dropoutPct;
  const badgeCls = locus.status === "healthy" ? "ok" : locus.status === "warn" ? "warn" : "err";
  const badgeLabel = locus.statusLabel ?? (locus.status === "healthy" ? "Healthy" : `${effDrop}% dropout`);
  const dropped = locus.droppedSamples ?? [];
  const filteredDropped = useMemo(() => {
    const q = dropQuery.trim().toLowerCase();
    return q ? dropped.filter((s) => s.toLowerCase().includes(q)) : dropped;
  }, [dropped, dropQuery]);

  return (
    <aside className="inspector-pane" aria-label={`Details for locus ${locus.locus}`}>
      <div className="inspector-head">
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span className={`pill ${badgeCls}`}>{badgeLabel}</span>
            <span className="pill" style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <span className="fl-dot" style={{ width: 6, height: 6, background: poolColor }} />
              {locus.pool}
            </span>
            {positionLabel && (
              <span style={{ fontFamily: "var(--f-mono)", fontSize: 11, color: "var(--fg-3)", marginLeft: "auto" }}>
                {positionLabel}
              </span>
            )}
          </div>
          <code
            style={{
              display: "block",
              marginTop: 5,
              fontSize: 12,
              fontWeight: 600,
              background: "transparent",
              padding: 0,
              wordBreak: "break-all",
            }}
          >
            {locus.locus}
          </code>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
          {onPrev && (
            <button
              type="button"
              className="btn ghost sm"
              style={{ padding: 4 }}
              title="Previous locus (↑ / k)"
              aria-label="Previous locus"
              onClick={onPrev}
            >
              <ChevronUp size={14} />
            </button>
          )}
          {onNext && (
            <button
              type="button"
              className="btn ghost sm"
              style={{ padding: 4 }}
              title="Next locus (↓ / j)"
              aria-label="Next locus"
              onClick={onNext}
            >
              <ChevronDown size={14} />
            </button>
          )}
          <button
            type="button"
            className="btn ghost sm"
            style={{ padding: 4 }}
            title="Close inspector (Esc)"
            aria-label="Close inspector"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="inspector-body">
        {locus.statusReason && <div className="inspector-note">{locus.statusReason}</div>}

        <div className="inspector-kv-grid">
          <div className="inspector-kv">
            <span>{usePass ? "Passing Coverage" : "Coverage"}</span>
            <strong>
              {usePass
                ? `${locus.passingCovered}/${locus.passingTotal} (${100 - effDrop}%)`
                : `${locus.samplesCovered}/${locus.totalSamples} (${100 - locus.dropoutPct}%)`}
            </strong>
          </div>
          {usePass && (
            <div className="inspector-kv">
              <span>All Non-Neg Cov.</span>
              <strong>
                {locus.samplesCovered}/{locus.totalSamples} ({100 - locus.dropoutPct}%)
              </strong>
            </div>
          )}
          <div className="inspector-kv">
            <span>Median Called Depth</span>
            <strong>{locus.medianDepth.toLocaleString()}×</strong>
          </div>
          <div className="inspector-kv">
            <span>Unique Clean Alleles</span>
            <strong>{locus.uniqueAlleles}</strong>
          </div>
          <div className="inspector-kv">
            <span>Zero-Cov. Samples</span>
            <strong>{dropped.length}</strong>
          </div>
        </div>

        <div className="inspector-section-head">
          <span>Zero-Coverage Samples ({dropped.length})</span>
          {dropped.length > 8 && (
            <input
              type="text"
              aria-label="Filter dropped samples"
              placeholder="Filter sample…"
              value={dropQuery}
              onChange={(e) => setDropQuery(e.target.value)}
              style={{ width: 140, padding: "4px 8px", fontSize: 11.5 }}
            />
          )}
        </div>

        {dropped.length === 0 ? (
          <div style={{ fontSize: 12, color: "var(--fg-3)" }}>
            Covered in all clinical samples (0 dropouts).
          </div>
        ) : filteredDropped.length === 0 ? (
          <div style={{ fontSize: 12, color: "var(--fg-3)" }}>No dropped samples match filter.</div>
        ) : (
          <div className="inspector-dropout-grid">
            {filteredDropped.map((s) => (
              <button
                key={s}
                type="button"
                className="inspector-dropout-item"
                title={`Open ${s} in Samples & Calls`}
                onClick={() => onInspectSample(s)}
              >
                {s}
              </button>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}
