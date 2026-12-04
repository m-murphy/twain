/**
 * Main-thread dispatch loop for work that may read remote FASTQs. Just before each dispatch it runs
 * the resolvers' credential refresh hook and turns descriptors into fetch plans, so workers only
 * ever receive plans (and local `File`s). It also owns the pause/resume behaviour:
 *
 * - `CredentialError("needs-user-gesture")` stops new dispatches, lets in-flight items finish, and
 *   reports `paused { providerKind, message, resume() }`. `resume()` re-runs the hook and continues
 *   the remaining queue; completed items are never redone.
 * - `CredentialError("expired" | "rejected")` fails only that item.
 * - Presign failures that are transient (429, 5xx, network) are retried under the same bounded
 *   policy as downloads (`retryTransient`). Anything else a resolver or refresh hook throws (404,
 *   a missing resolver, a plain `Error`) fails only that item; it never ends the run.
 * - Aborting `signal` aborts resolvers and in-flight work and rejects with `AbortError`.
 * - Firing `stopSignal` (soft stop, for Pause) stops new dispatches and lets in-flight items finish;
 *   every item never dispatched comes back as `{ ok: false, notRun: true }`. It also ends a
 *   credential pause: the waiting slots return instead of resuming. Slots waiting on the origin
 *   limiter, or still resolving, return their item undispatched rather than starting it.
 * - `originLimits` caps items in flight per fetch-plan origin (see `originLimiter.ts`).
 * - `inputsOf` is asked again each time an item is prepared, so an item's inputs (and the origins it
 *   takes slots on) follow its *current* transport. An input can be a prebuilt `FetchPlan` (a public
 *   URL needing no resolver, e.g. an ODP `.sra` through the SRA proxy); it is passed through as is
 *   and is its own fresh plan.
 * - `requeueWithFallback` is the "requeue with fallback" outcome: when an item fails and the hook
 *   accepts it (having switched the item to another transport, so `inputsOf` now returns other
 *   inputs), the item goes back to the front of the queue undispatched instead of failing. It then
 *   resolves and waits for origin slots like any other item. Aborts and credential pauses never reach it.
 */
import { abortError, isAbortError } from "../lib/abort";
import { isRemoteFastq, type FastqInput, type RemoteFastqFile, type RemoteFastqKind } from "../types";
import {
  isCredentialError,
  type CredentialError,
  type FetchPlan,
  type WorkerFastqInput,
} from "../lib/remote/fetchPlan";
import type { ResolverRegistry } from "../lib/remote/resolverRegistry";
import type { ResolvePurpose } from "../lib/remote/resolver";
import { retryTransient, type RetryDeps } from "../lib/remote/fetchPipeline";
import { createOriginLimiter, type OriginLimits } from "./originLimiter";

export interface PausedState {
  providerKind: RemoteFastqKind;
  message: string;
  /** The paused item's descriptors from that provider (what reconnecting must make readable). */
  descriptors?: RemoteFastqFile[];
  resume(): void;
}

/** What an item reads: local files, remote descriptors (resolved here), or prebuilt public plans. */
export type DispatchInput = FastqInput | FetchPlan;

export interface DispatchContext {
  slot: number;
  /** Inputs in the same order as `inputsOf(item)`, remote ones replaced by fetch plans. */
  inputs: WorkerFastqInput[];
  /** Re-resolves input `index` (hook + resolver) for a worker retry. */
  freshPlan(index: number): Promise<FetchPlan>;
  signal: AbortSignal;
}

export type DispatchResult<R> =
  | { ok: true; value: R }
  | { ok: false; error: Error; notRun?: undefined }
  /** Never dispatched because `stopSignal` fired first. */
  | { ok: false; notRun: true; error?: undefined };

export interface DispatchOptions<T, R> {
  items: readonly T[];
  concurrency: number;
  registry: ResolverRegistry;
  purpose: ResolvePurpose;
  inputsOf(item: T): readonly DispatchInput[];
  run(item: T, ctx: DispatchContext): Promise<R>;
  signal?: AbortSignal;
  /** Soft stop: no new dispatches, in-flight items complete, the rest come back `notRun`. */
  stopSignal?: AbortSignal;
  onPause?(state: PausedState | null): void;
  /**
   * When false, `needs-user-gesture` fails the item instead of pausing (for best-effort work such
   * as the New Run probe, which has no pause UI). Default true.
   */
  pauseOnUserGesture?: boolean;
  /** Extra errors thrown by `run` (besides expired/rejected credentials) that fail only the item. */
  isSampleFailure?(err: unknown): boolean;
  /**
   * Called when an item fails (not on abort or a credential pause). Returning true requeues it at
   * the front of the queue: the hook has switched what `inputsOf(item)` returns (a transport
   * fallback). Returning false lets the failure take its usual course.
   */
  requeueWithFallback?(item: T, err: unknown): boolean;
  /** Awaited as soon as an item fails on its own (before the other items finish). A throw aborts the dispatch. */
  onItemFailed?(item: T, error: Error): Promise<void> | void;
  /** Backoff hooks for presign retries (tests inject a no-op sleep). */
  retry?: Omit<RetryDeps, "signal">;
  /**
   * Maximum items in flight per fetch-plan origin. A slot whose plans hit a full origin waits
   * (holding its worker) until one frees up. Origins not listed are unlimited; the default is {}.
   */
  originLimits?: OriginLimits;
}

function needsGesture(err: unknown): err is CredentialError {
  return isCredentialError(err) && err.reason === "needs-user-gesture";
}

export async function dispatchWithResolvers<T, R>(opts: DispatchOptions<T, R>): Promise<DispatchResult<R>[]> {
  const { items, registry, purpose } = opts;
  const controller = new AbortController();
  const outer = opts.signal;
  const onOuterAbort = () => controller.abort();
  if (outer?.aborted) controller.abort();
  outer?.addEventListener("abort", onOuterAbort, { once: true });
  const signal = controller.signal;

  const results = new Array<DispatchResult<R>>(items.length);
  const limiter = createOriginLimiter(opts.originLimits);
  const queue = items.map((_, i) => i);
  let pause: { state: PausedState; released: Promise<void> } | null = null;

  const enterPause = (err: CredentialError, item: T) => {
    if (pause) return;
    const descriptors = opts.inputsOf(item).filter((x): x is RemoteFastqFile => isRemoteFastq(x) && x.kind === err.kind);
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const state: PausedState = {
      providerKind: err.kind,
      message: err.message,
      ...(descriptors.length > 0 ? { descriptors } : {}),
      resume: () => {
        if (pause?.state !== state) return;
        pause = null;
        opts.onPause?.(null);
        release();
      },
    };
    pause = { state, released };
    opts.onPause?.(state);
  };

  const stop = opts.stopSignal;
  const stopped = () => stop?.aborted === true;
  /** Aborts on a hard abort or a soft stop: what a slot parked in the origin limiter waits on. */
  const parked = new AbortController();
  const acquireSignal = parked.signal;
  if (signal.aborted || stopped()) parked.abort();
  signal.addEventListener("abort", () => parked.abort(), { once: true });
  const onStop = () => {
    parked.abort();
    if (!pause) return;
    pause.state.resume(); // wakes the waiting slots, which then see the stop and return
  };
  stop?.addEventListener("abort", onStop, { once: true });

  const waitWhilePaused = async () => {
    while (pause && !stopped()) {
      const current = pause;
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(abortError());
        const onAbort = () => reject(abortError());
        signal.addEventListener("abort", onAbort, { once: true });
        void current.released.then(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
    }
    if (signal.aborted) throw abortError();
  };

  const resolveWithRetry = (d: RemoteFastqFile): Promise<FetchPlan> =>
    retryTransient(async () => registry.resolve(d, { purpose, signal }), { ...opts.retry, signal });

  const resolveOne = async (d: RemoteFastqFile): Promise<FetchPlan> => {
    await registry.refreshBeforeDispatch([d], { signal });
    return resolveWithRetry(d);
  };

  const prepare = async (item: T): Promise<WorkerFastqInput[]> => {
    const inputs = opts.inputsOf(item);
    const remotes = inputs.filter(isRemoteFastq);
    if (remotes.length > 0) await registry.refreshBeforeDispatch(remotes, { signal });
    const out: WorkerFastqInput[] = [];
    for (const input of inputs) out.push(isRemoteFastq(input) ? await resolveWithRetry(input) : input);
    return out;
  };

  const slotLoop = async (slot: number) => {
    while (true) {
      await waitWhilePaused();
      if (stopped()) return;
      const idx = queue.shift();
      if (idx === undefined) return;
      const item = items[idx]!;
      // True while the resolvers are building this item's plans: whatever they throw fails only it.
      let resolving = true;
      try {
        const inputs = await prepare(item);
        resolving = false;
        // Paused (soft stop) or credential-paused while resolving: put the item back undispatched.
        if (stopped() || pause) {
          queue.unshift(idx);
          continue;
        }
        const all = opts.inputsOf(item);
        // A slot parked on its origin wakes on a soft stop or abort (`acquireSignal`) and returns the item.
        let release: () => void;
        try {
          release = await limiter.acquire(
            inputs.flatMap((x) => (x instanceof Blob ? [] : [x.url])),
            acquireSignal
          );
        } catch (err) {
          if (!signal.aborted && stopped()) {
            queue.unshift(idx);
            return;
          }
          throw err;
        }
        if (stopped() || pause) {
          // Pause landed while this slot waited for its origin: start nothing. Credential pauses
          // re-resolve after Resume (this item's plans may carry the refused token).
          release();
          queue.unshift(idx);
          continue;
        }
        try {
          const value = await opts.run(item, {
            slot,
            inputs,
            signal,
            freshPlan: (i) => {
              const d = all[i];
              if (d && isRemoteFastq(d)) return resolveOne(d);
              if (d && !(d instanceof Blob)) return Promise.resolve(d);
              return Promise.reject(new Error(`Input ${i} is not a remote FASTQ`));
            },
          });
          results[idx] = { ok: true, value };
        } finally {
          release();
        }
      } catch (err) {
        if (signal.aborted || isAbortError(err)) throw abortError();
        if (needsGesture(err) && opts.pauseOnUserGesture !== false) {
          queue.unshift(idx);
          if (!stopped()) enterPause(err, item);
          continue;
        }
        if (opts.requeueWithFallback?.(item, err)) {
          queue.unshift(idx);
          continue;
        }
        if (resolving || isCredentialError(err) || opts.isSampleFailure?.(err)) {
          const error = err instanceof Error ? err : new Error(String(err));
          results[idx] = { ok: false, error };
          await opts.onItemFailed?.(item, error);
          continue;
        }
        throw err;
      }
    }
  };

  try {
    const active = Math.max(1, Math.min(opts.concurrency, items.length));
    await Promise.all(Array.from({ length: active }, (_, slot) => slotLoop(slot)));
    for (let i = 0; i < items.length; i++) results[i] ??= { ok: false, notRun: true };
    return results;
  } catch (err) {
    controller.abort();
    throw err;
  } finally {
    outer?.removeEventListener("abort", onOuterAbort);
    stop?.removeEventListener("abort", onStop);
  }
}
