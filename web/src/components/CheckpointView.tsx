import { useEffect, useState } from "react";
import { getReconnect, reconnectForResume } from "../lib/remote/reconnect";
import type { ResumeBindings } from "../lib/runController";
import { checkpointProgress } from "../lib/runCheckpoint";
import {
  blockedMessage,
  checkpointStatusLabel,
  providerLabel,
  reconnectActionLabel,
  reconnectDescriptors,
  requirementMessage,
  type ClassifiedCheckpoint,
  type ReconnectRequirement,
  type ResumePlan,
} from "../lib/runRecovery";

type Provider = ReconnectRequirement["provider"];

interface CheckpointViewProps {
  checkpoint: ClassifiedCheckpoint;
  onDiscard: (runId: string) => Promise<void>;
  /** What resuming needs now (re-asked when the checkpoint changes or the network comes and goes). */
  loadPlan?: (runId: string) => Promise<ResumePlan | null>;
  /**
   * Continues the run in this tab with what the user supplied. Offered when nothing but the network
   * is missing, and after the card's reconnect buttons met every reconnect requirement.
   */
  onResume?: (runId: string, bindings?: ResumeBindings) => void;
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
export function CheckpointView({ checkpoint: c, onDiscard, loadPlan, onResume }: CheckpointViewProps) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<ResumePlan | null>(null);
  const [networkTick, setNetworkTick] = useState(0);
  const [reconnected, setReconnected] = useState<Provider[]>([]);
  const [reconnecting, setReconnecting] = useState<Provider | null>(null);
  const { chip } = checkpointStatusLabel(c);
  const cp = c.checkpoint;
  const progress = cp ? checkpointProgress(cp) : null;
  const canDiscard = c.state !== "running-elsewhere";
  const resumable = c.state === "interrupted" || c.state === "paused";

  useEffect(() => {
    const bump = () => setNetworkTick((t) => t + 1);
    window.addEventListener("online", bump);
    window.addEventListener("offline", bump);
    return () => {
      window.removeEventListener("online", bump);
      window.removeEventListener("offline", bump);
    };
  }, []);

  useEffect(() => {
    let live = true;
    setPlan(null);
    if (!loadPlan || !resumable) return;
    loadPlan(c.runId)
      .then((p) => live && setPlan(p))
      .catch(() => live && setPlan(null));
    return () => {
      live = false;
    };
  }, [loadPlan, c.runId, cp?.updatedAt, resumable, networkTick]);

  const blocked = plan?.requirements.find((r) => r.kind === "blocked");
  const waitingForNetwork = Boolean(plan?.requirements.some((r) => r.kind === "online"));
  const userSteps = plan?.requirements.filter((r) => r.kind !== "online" && r.kind !== "blocked") ?? [];
  const canResume = Boolean(onResume) && resumable && plan !== null && !blocked && userSteps.length === 0;
  const reconnects = blocked ? [] : userSteps.filter((r): r is ReconnectRequirement => r.kind === "reconnect");
  const otherSteps = userSteps.filter((r) => r.kind !== "reconnect");
  const reconnectKey = reconnects.map((r) => r.provider).join(",");

  useEffect(() => {
    // Warm up sign-in scripts so the click can open its popup straight away.
    for (const r of reconnects) void getReconnect(r.provider)?.prepare?.();
    // Only when the set of providers changes, not on every plan reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reconnectKey]);

  /** Runs the provider's connect flow inside the click, then resumes once every provider is reconnected. */
  const reconnect = async (r: ReconnectRequirement) => {
    if (!cp || !plan || !onResume) return;
    setReconnecting(r.provider);
    setError(null);
    try {
      const next = await reconnectForResume({
        provider: r.provider,
        descriptors: reconnectDescriptors(cp, r),
        reconnected,
        required: reconnects.map((x) => x.provider),
        resume: (providers) => {
          if (otherSteps.length === 0) onResume(c.runId, { reconnected: providers });
        },
      });
      setReconnected(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't reconnect. Try again.");
    } finally {
      setReconnecting(null);
    }
  };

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
        {blocked && blocked.kind === "blocked" && cp && (
          <div className="alert-banner err">Can't resume: {blockedMessage(blocked.reason, cp)}. You can only discard it.</div>
        )}
        {!blocked && userSteps.length > 0 && (
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
            {userSteps.map((r) => (
              <li key={r.kind === "reconnect" ? `${r.kind}:${r.provider}` : r.kind}>{requirementMessage(r)}</li>
            ))}
          </ul>
        )}
        {!blocked && waitingForNetwork && (
          <div style={{ fontSize: 13 }}>Waiting for network: the remaining ENA downloads continue once you're online.</div>
        )}

        {canDiscard && onResume && resumable && reconnects.length > 0 && !confirm && (
          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            {reconnects.map((r) =>
              reconnected.includes(r.provider) ? (
                <span key={r.provider} className="pill">
                  {providerLabel(r.provider)} reconnected
                </span>
              ) : (
                <button
                  key={r.provider}
                  type="button"
                  className="btn primary sm"
                  disabled={reconnecting !== null}
                  onClick={() => void reconnect(r)}
                >
                  {reconnecting === r.provider ? "Reconnecting…" : reconnectActionLabel(r, plan!)}
                </button>
              )
            )}
          </div>
        )}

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
