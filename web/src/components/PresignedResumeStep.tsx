import { useState } from "react";
import { pastedLinkUrls } from "../lib/cloud/deliveryManifest";
import { presignedLinkStore } from "../lib/remote/presignedLinkStore";
import { actionLabel, outstandingRebind, skipLabel, skipUnbound, unmetSteps, type ResumeCardState } from "../lib/resumeCard";
import type { ResumeBindings } from "../lib/runController";
import type { NewRunCheckpoint } from "../lib/runCheckpoint";
import {
  presignedRebindSummary,
  rebindPresigned,
  type PresignedRebindResult,
  type ResumePlan,
  type ResumeRequirement,
} from "../lib/runRecovery";
import { RebindResult } from "./RebindResult";

type RepasteRequirement = Extract<ResumeRequirement, { kind: "presigned-repaste" }>;

interface PresignedResumeStepProps {
  checkpoint: NewRunCheckpoint;
  plan: ResumePlan;
  card: ResumeCardState;
  /** Adds this step's result to the card; true when that met the last requirement and the run resumed. */
  onContribute: (c: ResumeBindings) => boolean;
  disabled?: boolean;
}

/**
 * The resume card's presigned step: paste fresh links (a list, the delivery email or a manifest),
 * see what matched by file name, then resume. Links go to the memory-only link store; the card and
 * the checkpoint only ever hold link ids and redacted URLs.
 */
export function PresignedResumeStep({ checkpoint: cp, plan, card, onContribute, disabled }: PresignedResumeStepProps) {
  const [text, setText] = useState("");
  const [result, setResult] = useState<PresignedRebindResult | null>(null);
  const unmet = unmetSteps(plan, card).find((r): r is RepasteRequirement => r.kind === "presigned-repaste");
  if (!unmet) return null;

  const match = () => {
    const next = rebindPresigned(cp, pastedLinkUrls(text), presignedLinkStore);
    // The signed links now live in the link store only.
    setText("");
    setResult(next);
    // A partial paste keeps what it matched, so the next paste only needs the rest. A paste that
    // completes the step waits for the user to confirm the preview.
    const completes = presignedRebindSummary(outstandingRebind(next, card)).complete;
    if (!completes && next.bound.size > 0) onContribute({ inputs: next.bound });
  };
  const contribute = (c: ResumeBindings) => {
    onContribute(c);
    setResult(null);
  };

  const shown = result ? outstandingRebind(result, card) : null;
  const summary = shown ? presignedRebindSummary(shown) : null;
  const unbound = skipUnbound(plan, card, "presigned-repaste").skip;
  const othersLeft = unmetSteps(plan, card).length > 1;
  const resumeLabel = othersLeft ? "Use these links" : `Resume (${plan.completedCount}/${plan.totalCount} done)`;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ fontWeight: 550, fontSize: 13 }}>{actionLabel(unmet, plan, card)}</div>
      <div style={{ fontSize: 12, color: "var(--fg-2)" }}>
        Paste the links again (one per line, the delivery email or a manifest). They're matched by file name and kept in
        memory only; finished samples don't need theirs.
      </div>
      <textarea
        className="cloud-textarea"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={"https://bucket.s3.amazonaws.com/run1/S1_L001_R1_001.fastq.gz?X-Amz-...\nhttps://bucket.s3.amazonaws.com/run1/S1_L001_R2_001.fastq.gz?X-Amz-..."}
        spellCheck={false}
        autoComplete="off"
        rows={4}
        aria-label="Presigned links to resume"
      />
      <div>
        <button type="button" className="btn sm" disabled={disabled || text.trim() === ""} onClick={match}>
          Match links
        </button>
      </div>

      {result && summary && (
        <div
          className={`alert-banner ${summary.complete ? "" : "warn"}`}
          style={{ display: "flex", flexDirection: "column", gap: 6 }}
        >
          <RebindResult summary={summary} />
          {!summary.complete && (
            <div>Your finished samples are kept. Paste the missing links, or resume without those samples.</div>
          )}
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {summary.complete ? (
              <button
                type="button"
                className="btn primary sm"
                disabled={disabled}
                onClick={() => contribute({ inputs: result.bound })}
              >
                {resumeLabel}
              </button>
            ) : (
              unbound.length > 0 && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={disabled}
                  onClick={() => contribute({ skip: unbound })}
                >
                  {skipLabel(unbound.length, !othersLeft)}
                </button>
              )
            )}
          </div>
        </div>
      )}
    </div>
  );
}
