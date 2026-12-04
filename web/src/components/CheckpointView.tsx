import { useEffect, useRef, useState } from "react";
import { getReconnect, reconnectForResume } from "../lib/remote/reconnect";
import { actionLabel, contribute, emptyResumeCard, unmetSteps, type ResumeCardState } from "../lib/resumeCard";
import type { ResumeBindings } from "../lib/runController";
import { checkpointProgress } from "../lib/runCheckpoint";
import {
  canDiscardCheckpoint,
  blockedMessage,
  checkpointStatusLabel,
  providerLabel,
  reconnectDescriptors,
  requirementMessage,
  type BlockedRequirement,
  type ClassifiedCheckpoint,
  type ReconnectRequirement,
  type ResumePlan,
} from "../lib/runRecovery";
import { CancelChoice } from "./CancelChoice";
import { LocalResumeStep } from "./LocalResumeStep";
import { PresignedResumeStep } from "./PresignedResumeStep";

type Provider = ReconnectRequirement["provider"];

interface CheckpointViewProps {
  checkpoint: ClassifiedCheckpoint;
  onDiscard: (runId: string) => Promise<void>;
  /** What resuming needs now (re-asked when the checkpoint changes or the network comes and goes). */
  loadPlan?: (runId: string) => Promise<ResumePlan | null>;
  /** The run's stored local-folder handle (Allow access & Resume). */
  loadDirHandle?: (runId: string) => Promise<FileSystemDirectoryHandle | undefined>;
  /**
   * Continues the run in this tab with what the user supplied. Offered when nothing but the network
   * is missing; otherwise called by the card action that meets the last requirement, with the
   * bindings every action on the card contributed.
   */
  onResume?: (runId: string, bindings?: ResumeBindings) => void;
  /** Cancel -> Call completed samples now: Pass 2 over the finished samples, saved as a run record. */
  onCallCompleted?: (runId: string) => void;
}

function explanation(c: ClassifiedCheckpoint): string {
  switch (c.state) {
    case "running-elsewhere":
      return "Another twain tab is running this. If you close that tab, this one offers to recover it within 15 seconds.";
    case "interrupted":
      return "The tab running this closed before it finished. Finished samples are kept on this device.";
    case "paused":
      return c.checkpoint.job === "new-run" && c.checkpoint.lastError
        ? `Failed: ${c.checkpoint.lastError}. Finished samples are kept on this device; Resume tries the rest again.`
        : "Paused. Finished samples are kept on this device.";
    case "queued":
      return "Waiting for the runs ahead of it.";
    case "unreadable":
      return `twain can't read this saved run (${c.error}). You can only discard it.`;
    default:
      return "";
  }
}

/** The resume card for a paused, interrupted or unreadable run checkpoint. */
export function CheckpointView({
  checkpoint: c,
  onDiscard,
  loadPlan,
  loadDirHandle,
  onResume,
  onCallCompleted,
}: CheckpointViewProps) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<ResumePlan | null>(null);
  const [networkTick, setNetworkTick] = useState(0);
  // What the card's actions supplied so far (the ref keeps async actions off stale state).
  const cardRef = useRef<ResumeCardState>(emptyResumeCard);
  const [card, setCardState] = useState<ResumeCardState>(emptyResumeCard);
  const [reconnecting, setReconnecting] = useState<Provider | null>(null);
  const { chip } = checkpointStatusLabel(c);
  const cp = c.checkpoint;
  const progress = cp ? checkpointProgress(cp) : null;
  const canDiscard = canDiscardCheckpoint(c.state);
  // A queued run's card shows what it needs before it can start (after a reload its local files are
  // gone, credentials died with the tab); it keeps its place in the queue meanwhile.
  const queued = c.state === "queued";
  const resumable = c.state === "interrupted" || c.state === "paused" || (queued && cp?.job === "new-run");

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
    // A reload keeps the current plan on screen, so the card's steps (and their results) stay mounted.
    if (!loadPlan || !resumable) {
      setPlan(null);
      return;
    }
    loadPlan(c.runId)
      .then((p) => live && setPlan(p))
      .catch(() => live && setPlan(null));
    return () => {
      live = false;
    };
  }, [loadPlan, c.runId, cp?.updatedAt, resumable, networkTick]);

  const blocked = plan?.requirements.find((r): r is BlockedRequirement => r.kind === "blocked");
  const waitingForNetwork = Boolean(plan?.requirements.some((r) => r.kind === "online"));
  const userSteps = plan?.requirements.filter((r) => r.kind !== "online" && r.kind !== "blocked") ?? [];
  const canAct = Boolean(onResume) && resumable && plan !== null && !blocked;
  const canResume = canAct && userSteps.length === 0 && !queued;
  const unmet = plan && !blocked ? unmetSteps(plan, card) : [];
  const reconnects = canAct ? userSteps.filter((r): r is ReconnectRequirement => r.kind === "reconnect") : [];
  const localStep = canAct
    ? userSteps.find((r): r is Extract<typeof r, { kind: "local-permission" | "local-reselect" }> =>
        r.kind === "local-permission" || r.kind === "local-reselect"
      )
    : undefined;
  const repasteStep = canAct && userSteps.some((r) => r.kind === "presigned-repaste");
  // Cancel offers the choice when there are finished samples to call (and their panel and prior exist).
  // A missing reconnect only stops the remaining samples; the finished ones can still be called.
  const callable = !blocked || blocked.reason === "reconnect-unavailable";
  const canCallCompleted =
    Boolean(onCallCompleted) && resumable && cp?.job === "new-run" && plan !== null && callable && (progress?.completed ?? 0) > 0;
  const reconnectKey = reconnects.map((r) => r.provider).join(",");

  /**
   * Adds one action's result to the card. The action that meets the last requirement resumes the
   * run with everything the card collected; returns whether it did.
   */
  const contributeToCard = (contribution: ResumeBindings): boolean => {
    if (!plan || !onResume) return false;
    const { state, resumeWith } = contribute(plan, cardRef.current, contribution);
    cardRef.current = state;
    setCardState(state);
    if (resumeWith) onResume(c.runId, resumeWith);
    return resumeWith !== null;
  };

  useEffect(() => {
    // Warm up sign-in scripts so the click can open its popup straight away.
    for (const r of reconnects) void getReconnect(r.provider)?.prepare?.();
    // Only when the set of providers changes, not on every plan reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reconnectKey]);

  /** Runs the provider's connect flow inside the click, then adds it to the card (resuming if it was the last step). */
  const reconnect = async (r: ReconnectRequirement) => {
    if (!cp) return;
    setReconnecting(r.provider);
    setError(null);
    try {
      await reconnectForResume({
        provider: r.provider,
        descriptors: reconnectDescriptors(cp, r),
        reconnected: cardRef.current.reconnected,
        required: [r.provider],
        resume: (providers) => void contributeToCard({ reconnected: providers }),
      });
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
        <div style={{ fontSize: 13, color: "var(--fg-2)" }}>
          {queued && userSteps.length > 0
            ? "Queued. It can't start until you do the steps below; the runs behind it go first."
            : explanation(c)}
        </div>
        {blocked && cp && (
          <div className="alert-banner err">
            Can't resume: {blockedMessage(blocked, cp)}.{" "}
            {canCallCompleted ? "You can call its finished samples now or discard it." : "You can only discard it."}
          </div>
        )}
        {unmet.length > 0 && (
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
            {unmet.map((r) => (
              <li key={r.kind === "reconnect" ? `${r.kind}:${r.provider}` : r.kind}>{requirementMessage(r)}</li>
            ))}
          </ul>
        )}
        {!blocked && waitingForNetwork && (
          <div style={{ fontSize: 13 }}>Waiting for network: the remaining ENA downloads continue once you're online.</div>
        )}

        {canDiscard && localStep && cp?.job === "new-run" && plan && !confirm && (
          <LocalResumeStep
            runId={c.runId}
            checkpoint={cp}
            requirement={localStep}
            plan={plan}
            card={card}
            onContribute={contributeToCard}
            loadDirHandle={loadDirHandle}
            disabled={reconnecting !== null}
          />
        )}

        {canDiscard && repasteStep && cp?.job === "new-run" && plan && !confirm && (
          <PresignedResumeStep
            checkpoint={cp}
            plan={plan}
            card={card}
            onContribute={contributeToCard}
            disabled={reconnecting !== null}
          />
        )}

        {canDiscard && plan && reconnects.length > 0 && !confirm && (
          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            {reconnects.map((r) =>
              card.reconnected.includes(r.provider) ? (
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
                  {reconnecting === r.provider ? "Reconnecting…" : actionLabel(r, plan, card)}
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
            {confirm && canCallCompleted ? (
              <CancelChoice
                completed={progress!.completed}
                keepLabel="Keep"
                busy={busy}
                onChoose={(choice) => (choice === "discard" ? void discard() : onCallCompleted?.(c.runId))}
                onKeep={() => setConfirm(false)}
              />
            ) : confirm ? (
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
                {canCallCompleted ? "Cancel run" : "Discard"}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
