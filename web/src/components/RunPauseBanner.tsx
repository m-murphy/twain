import { useEffect, useState } from "react";
import type { PausedState } from "../engine/runner";
import { getReconnect, pauseBanner, reconnectAndResume } from "../lib/remote/reconnect";

/**
 * Shown while a run is paused for re-authorisation. When the paused provider registered a reconnect
 * action, the button re-authorises inside the click and then resumes; otherwise it just resumes.
 */
export function RunPauseBanner({ paused }: { paused: PausedState }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copy = pauseBanner(paused);

  useEffect(() => {
    setError(null);
    // Warm up the sign-in script so the click can open its popup straight away.
    void getReconnect(paused.providerKind)?.prepare?.();
  }, [paused]);

  const onClick = async () => {
    setBusy(true);
    setError(null);
    try {
      await reconnectAndResume(paused);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't reconnect. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="alert-banner warn" role="status" style={{ justifyContent: "space-between", gap: 12 }}>
      <span>
        <strong>{copy.title}</strong> {paused.message} Samples already in progress will finish; completed samples are
        kept when you continue.
        {error && (
          <>
            {" "}
            <span role="alert">{error}</span>
          </>
        )}
      </span>
      <button type="button" className="btn sm" disabled={busy} onClick={() => void onClick()}>
        {busy ? "Reconnecting…" : copy.action}
      </button>
    </div>
  );
}
