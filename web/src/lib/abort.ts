/** Cancellation helpers shared by the runner, the dispatch loop and the worker fetch pipeline. */

/** The error every cancelled run rejects with. */
export function abortError(message = "Run cancelled"): DOMException {
  return new DOMException(message, "AbortError");
}

/** True for an `AbortError`, whatever produced it. */
export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

/** Throws `abortError()` when `signal` has been aborted. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError();
}
