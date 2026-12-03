import { useEffect, useRef } from "react";
import { LEASE_RECHECK_MS } from "../lib/runLease";

/**
 * While `active`, calls `recheck` on window focus, when the page becomes visible, and every 15 s
 * while it's visible: how a tab notices that another tab released a run or the queue.
 */
export function useRecheckWhile(active: boolean, recheck: () => void): void {
  const latest = useRef(recheck);
  latest.current = recheck;
  useEffect(() => {
    if (!active) return;
    const run = () => {
      if (document.visibilityState === "visible") latest.current();
    };
    const id = window.setInterval(run, LEASE_RECHECK_MS);
    document.addEventListener("visibilitychange", run);
    window.addEventListener("focus", run);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", run);
      window.removeEventListener("focus", run);
    };
  }, [active]);
}
