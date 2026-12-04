/**
 * Per-origin concurrency limits for remote downloads, counted in samples. ENA's FASTQ host
 * (`ftp.sra.ebi.ac.uk`) is HTTP/1.1 and aggressively rate-limits / drops connections per IP when
 * many streams open at once, so capping at 1 paired sample (2 concurrent mate streams: R1 + R2)
 * avoids connection drops and lets each sample complete sooner for live QC.
 * Origins without a limit are unlimited.
 */
import { isRemoteFastq, type FastqInput } from "../types";
import { abortError } from "../lib/abort";
import { ENA_FASTQ_ORIGIN } from "../lib/ena/endpoints";

/** Maximum samples in flight per origin (`https://host[:port]`). */
export type OriginLimits = Readonly<Record<string, number>>;

/** Samples in flight at once from ENA's FASTQ host (1 sample = 2 mate connections: R1 + R2). */
export const ENA_FASTQ_SAMPLE_LIMIT = 1;

/** Limits for the download dispatch: ENA's FASTQ host is HTTP/1.1. */
export const DOWNLOAD_ORIGIN_LIMITS: OriginLimits = { [ENA_FASTQ_ORIGIN]: ENA_FASTQ_SAMPLE_LIMIT };

export function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** The origin a remote descriptor downloads from, when it is known before resolving (public URLs). */
export function knownOriginOf(input: FastqInput): string | null {
  if (!isRemoteFastq(input) || !("url" in input)) return null;
  return originOf(input.url);
}

function limitOf(limits: OriginLimits, origin: string): number | null {
  const limit = limits[origin];
  return typeof limit === "number" && Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : null;
}

export interface OriginLimiter {
  /**
   * Waits until every limited origin among `urls` has room, takes one slot on each (all at once,
   * so two samples can't deadlock holding one origin each), and returns the release function.
   * Rejects with `AbortError` if `signal` aborts while waiting.
   */
  acquire(urls: readonly string[], signal: AbortSignal): Promise<() => void>;
}

export function createOriginLimiter(limits: OriginLimits = {}): OriginLimiter {
  const inFlight = new Map<string, number>();
  const waiters = new Set<() => void>();

  const hasRoom = (origins: readonly string[]) =>
    origins.every((o) => (inFlight.get(o) ?? 0) < limitOf(limits, o)!);

  const take = (origins: readonly string[]) => {
    for (const o of origins) inFlight.set(o, (inFlight.get(o) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const o of origins) inFlight.set(o, (inFlight.get(o) ?? 1) - 1);
      for (const wake of [...waiters]) wake();
    };
  };

  return {
    async acquire(urls, signal) {
      const origins = [...new Set(urls.map(originOf))].filter(
        (o): o is string => o !== null && limitOf(limits, o) !== null
      );
      if (signal.aborted) throw abortError();
      if (hasRoom(origins)) return take(origins);
      return new Promise<() => void>((resolve, reject) => {
        const onAbort = () => {
          waiters.delete(wake);
          reject(abortError());
        };
        const wake = () => {
          if (!hasRoom(origins)) return;
          waiters.delete(wake);
          signal.removeEventListener("abort", onAbort);
          resolve(take(origins));
        };
        waiters.add(wake);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

/**
 * How many items can actually run at once under `limits`, for ETA and the live dashboard. When
 * every item downloads from a limited origin known up front, that's the sum of those origins'
 * limits (capped at `concurrency`); otherwise unlimited items can fill every slot.
 */
export function cappedConcurrency(
  itemOrigins: ReadonlyArray<ReadonlyArray<string | null>>,
  concurrency: number,
  limits: OriginLimits
): number {
  const used = new Set<string>();
  for (const origins of itemOrigins) {
    const limited = origins.filter((o): o is string => o !== null && limitOf(limits, o) !== null);
    if (limited.length === 0) return concurrency;
    for (const o of limited) used.add(o);
  }
  if (used.size === 0) return concurrency;
  let total = 0;
  for (const o of used) total += limitOf(limits, o)!;
  return Math.max(1, Math.min(concurrency, total));
}
