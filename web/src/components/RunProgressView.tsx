import { useEffect, useState } from "react";
import { Clock, X } from "lucide-react";
import { formatEta } from "../lib/eta";
import { formatBytes, formatDuration } from "../lib/format";
import type { ActiveRunProgress, QueuedRunSummary } from "../types";

interface RunProgressViewProps {
  progress: ActiveRunProgress;
  queuedRuns: QueuedRunSummary[];
  onCancel: () => void;
  onRemoveQueued: (queueId: string) => void;
  onClearQueue: () => void;
}

const PHASE_ORDER: Array<{ key: ActiveRunProgress["phase"]; label: string }> = [
  { key: "demux", label: "1. Demux" },
  { key: "calibrate", label: "2. Calibrate" },
  { key: "call", label: "3. Call" },
  { key: "annotate", label: "4. QC & Annotate" },
];

function phaseIndex(phase: ActiveRunProgress["phase"]): number {
  if (phase === "demux") return 0;
  if (phase === "calibrate") return 1;
  if (phase === "call") return 2;
  return 3;
}

export function RunProgressView({
  progress,
  queuedRuns,
  onCancel,
  onRemoveQueued,
  onClearQueue,
}: RunProgressViewProps) {
  const curIdx = phaseIndex(progress.phase);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const tm = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tm);
  }, []);

  const elapsedMs = Math.max(0, now - progress.startedAt);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14, maxWidth: 500, width: "100%", margin: "28px auto" }}>
      <div className="progress-card" style={{ margin: 0 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
          <div>
            <div className="page-title">{progress.runName}</div>
            <div className="page-sub">
              {progress.panelLabel} · {progress.priorLabel}
            </div>
          </div>
          <span className="pill brand">{progress.percent}%</span>
        </div>

        <div className="prog-track">
          <div className="prog-fill" style={{ width: `${progress.percent}%` }} />
        </div>

        <div className="stepper">
          {PHASE_ORDER.map((step, i) => (
            <div
              key={step.key}
              className={`step-pill ${i < curIdx ? "done" : i === curIdx ? "now" : ""}`}
            >
              {step.label}
            </div>
          ))}
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", gap: 10, fontSize: 12.5, color: "var(--fg-2)" }}>
          <span>{progress.message}</span>
          <span style={{ fontFamily: "var(--f-mono)", flexShrink: 0 }}>
            {formatEta(progress.etaSeconds)}
          </span>
        </div>

        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            paddingTop: 12,
            borderTop: "1px solid var(--bd)",
            gap: 12,
          }}
        >
          <span style={{ fontSize: 11.5, color: "var(--fg-3)" }}>
            Elapsed {formatDuration(elapsedMs)}
            {progress.demuxRateMBps ? ` · ${progress.demuxRateMBps.toFixed(1)} MB/s` : ""}
            {progress.peakWasmBytes > 0 ? ` · ${formatBytes(progress.peakWasmBytes)} peak WASM` : ""}
          </span>
          <button className="btn sm" onClick={onCancel}>
            Cancel Current
          </button>
        </div>
      </div>

      {queuedRuns.length > 0 && (
        <div className="card">
          <div className="card-head" style={{ marginBottom: 8 }}>
            <div className="card-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Clock size={14} style={{ color: "var(--fg-2)" }} />
              Up next ({queuedRuns.length} queued)
            </div>
            <button type="button" className="btn ghost sm" onClick={onClearQueue}>
              Clear queue
            </button>
          </div>
          {queuedRuns.map((q, idx) => (
            <div key={q.queueId} className="lib-row">
              <div>
                <div style={{ fontWeight: 550, fontSize: 13 }}>
                  <span style={{ color: "var(--fg-3)", marginRight: 6, fontFamily: "var(--f-mono)", fontSize: 11.5 }}>
                    #{idx + 1}
                  </span>
                  {q.kind === "recall" ? `Re-call: ${q.runName}` : q.runName}
                </div>
                <div style={{ fontSize: 11.5, color: "var(--fg-2)" }}>
                  {q.sampleCount} samples · {q.panelLabel} · {q.priorLabel}
                </div>
              </div>
              <button
                type="button"
                className="btn ghost sm"
                title="Remove from queue"
                onClick={() => onRemoveQueued(q.queueId)}
              >
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
