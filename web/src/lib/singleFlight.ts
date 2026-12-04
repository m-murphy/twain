/**
 * Runs one async action at a time: a call made while the previous one is still pending is
 * dropped (resolves `undefined`) rather than queued. Guards submit buttons against double clicks,
 * which React state alone can't do because the second click lands before the re-render.
 */
export interface SingleFlight {
  readonly busy: boolean;
  run<T>(action: () => Promise<T>): Promise<T | undefined>;
}

export function createSingleFlight(): SingleFlight {
  let busy = false;
  return {
    get busy() {
      return busy;
    },
    async run(action) {
      if (busy) return undefined;
      busy = true;
      try {
        return await action();
      } finally {
        busy = false;
      }
    },
  };
}
