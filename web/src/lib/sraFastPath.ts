/**
 * The ENA tab's "Fast download via AWS Open Data" switch. It lives outside React (like the ENA
 * browser's state) so it survives switching source tabs, and New Run records it on the run at
 * submit time; the transport planner then honours it for that run, resumes included.
 */

export interface FastPathSwitch {
  subscribe(listener: () => void): () => void;
  /** On (the default) or off; backs `useSyncExternalStore`. */
  getSnapshot(): boolean;
  set(on: boolean): void;
}

export function createFastPathSwitch(initial = true): FastPathSwitch {
  let on = initial;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => on,
    set(next) {
      if (next === on) return;
      on = next;
      for (const l of listeners) l();
    },
  };
}

/** The app-wide switch the ENA tab shows and New Run reads at submit. */
export const sraFastPathSwitch = createFastPathSwitch();

/**
 * What a submitted run records as its fast-path preference: the switch's state when the
 * deployment has a proxy, and nothing otherwise (there was no switch to set).
 */
export function fastPathAtSubmit(proxyBaseUrl: string | null, sw: Pick<FastPathSwitch, "getSnapshot"> = sraFastPathSwitch): boolean | undefined {
  return proxyBaseUrl ? sw.getSnapshot() : undefined;
}
