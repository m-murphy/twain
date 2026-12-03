import { useState } from "react";
import { checkpointProgress } from "../lib/runCheckpoint";
import { checkpointStatusLabel, type ClassifiedCheckpoint } from "../lib/runRecovery";

interface CheckpointViewProps {
  checkpoint: ClassifiedCheckpoint;
  onDiscard: (runId: string) => Promise<void>;
  /** Continues the run in this tab. Offered for interrupted Pass 2 runs (Pass 1 arrives in 04). */
  onResume?: (runId: string) => void;
}

function explanation(c: ClassifiedCheckpoint): string {
  switch (c.state) {
    case "running-elsewhere":
      return "Another twain tab is running this. If you close that tab, this one offers to recover it within 15 seconds.";
    case "interrupted":
      return "The tab running this closed before it finished. Finished samples are kept on this device.";
    case "paused":
      return "Paused. Finished samples are kept on this device.";
    case "queued":
      return "Waiting for the runs ahead of it.";
    case "unreadable":
      return `twain can't read this saved run (${c.error}). You can only discard it.`;
    default:
      return "";
  }
}

/** The resume card for a paused, interrupted or unreadable run checkpoint. */
export function CheckpointView({ checkpoint: c, onDiscard, onResume }: CheckpointViewProps) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { chip } = checkpointStatusLabel(c);
  const cp = c.checkpoint;
  const progress = cp ? checkpointProgress(cp) : null;
  const canDiscard = c.state !== "running-elsewhere";
  const canResume = Boolean(onResume) && c.state === "interrupted" && cp?.job === "new-run" && cp.stage === "pass2";

  const discard = async () => {
    setBusy(true);
    setError(null);
    try {
      await onDiscard(c.runId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't discard this run.");
      setBusy(false);
      setConfirm(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <div>
        <div className="page-title">{cp?.runName ?? c.runId}</div>
        <div className="page-sub">
          {chip}
          {cp?.job === "new-run" && ` · ${cp.stage === "pass2" ? "Calling (Pass 2)" : "Downloading & demultiplexing (Pass 1)"}`}
          {cp?.job === "new-run" && ` · ${cp.panel.label}`}
        </div>
      </div>

      {error && <div className="alert-banner err">{error}</div>}

      <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {progress && progress.total > 0 && (
          <div style={{ fontSize: 15, fontWeight: 600 }}>
            {progress.completed}/{progress.total} samples done
            {progress.failed > 0 && (
              <span style={{ color: "var(--err)", fontWeight: 400, marginLeft: 8, fontSize: 13 }}>
                {progress.failed} failed
              </span>
            )}
          </div>
        )}
        {cp?.job === "recall" && <div style={{ fontSize: 13 }}>Re-call of a saved run.</div>}
        <div style={{ fontSize: 13, color: "var(--fg-2)" }}>{explanation(c)}</div>

        {canDiscard && (
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            {canResume && !confirm && (
              <button type="button" className="btn primary sm" onClick={() => onResume?.(c.runId)}>
                Resume
              </button>
            )}
            {confirm ? (
              <>
                <span style={{ fontSize: 12, color: "var(--err)" }}>
                  Delete this run's finished samples and downloads?
                </span>
                <button
                  type="button"
                  className="btn sm"
                  style={{ background: "var(--err)", borderColor: "var(--err)", color: "#fff" }}
                  disabled={busy}
                  onClick={() => void discard()}
                >
                  {busy ? "Discarding…" : "Discard"}
                </button>
                <button type="button" className="btn sm" disabled={busy} onClick={() => setConfirm(false)}>
                  Keep
                </button>
              </>
            ) : (
              <button type="button" className="btn danger sm" onClick={() => setConfirm(true)}>
                Discard
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
