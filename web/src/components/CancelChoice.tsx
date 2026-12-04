import { useEffect, useRef } from "react";
import type { CancelChoice as Choice } from "../lib/runCancel";

interface CancelChoiceProps {
  /** Finished samples the run would keep with "Call completed samples now". */
  completed: number;
  /** "Keep running" for a run executing here; the card uses "Keep" for a paused run. */
  keepLabel: string;
  busy?: boolean;
  onChoose: (choice: Choice) => void;
  onKeep: () => void;
}

/** Cancel on a run with finished samples: call them now, discard everything, or keep the run. */
export function CancelChoice({ completed, keepLabel, busy = false, onChoose, onKeep }: CancelChoiceProps) {
  // Escape is "keep": it closes the question without cancelling anything.
  const keepRef = useRef(onKeep);
  keepRef.current = onKeep;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busyRef.current) keepRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="alert-banner warn" role="alertdialog" aria-label="Cancel run" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
      <div>
        <strong>Cancel this run?</strong> {completed} {completed === 1 ? "sample has" : "samples have"} finished. Call
        them now to save a run record (the rest are listed as not processed), or discard everything.
      </div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        <button type="button" className="btn primary sm" disabled={busy} onClick={() => onChoose("call-completed")}>
          Call completed samples now ({completed})
        </button>
        <button
          type="button"
          className="btn sm"
          style={{ background: "var(--err)", borderColor: "var(--err)", color: "#fff" }}
          disabled={busy}
          onClick={() => onChoose("discard")}
        >
          {busy ? "Discarding…" : "Discard"}
        </button>
        <button type="button" className="btn sm" disabled={busy} onClick={onKeep}>
          {keepLabel}
        </button>
      </div>
    </div>
  );
}
