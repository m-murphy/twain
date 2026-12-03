/**
 * When will the run reach a link? Estimates, per staged pair, how long after the run starts it will
 * begin downloading that pair, so the link check can warn about links that will expire first.
 * Pure and UI-free.
 *
 * The estimate is deliberately conservative: pairs are taken one after another in staging order,
 * at `REACH_THROUGHPUT_BYTES_PER_SEC` (download plus in-browser demux of compressed FASTQ on a
 * modest laptop and connection), after `REACH_FLOOR_MS` for staging, setup and the first probes. A
 * mate whose size the link check couldn't learn counts as the largest known mate (1 GiB when none
 * is known). A pair is reached when its download starts; a download in progress outlives its link.
 */

/** Conservative end-to-end throughput: 2 MiB/s. */
export const REACH_THROUGHPUT_BYTES_PER_SEC = 2 * 1024 * 1024;
/** Time before the first pair is reached, and the smallest warning horizon: 30 minutes. */
export const REACH_FLOOR_MS = 30 * 60 * 1000;
/** Size assumed for an unknown-size mate when no mate's size is known. */
const DEFAULT_UNKNOWN_BYTES = 1024 ** 3;

export interface ReachMate {
  name: string;
  /** Size from the link check, `null` when unknown. */
  bytes: number | null;
  /** Expiry the URL encodes (epoch ms), when it encodes one. */
  expiry?: number;
}

export interface ReachWarning {
  /** Index of the pair in `pairs`. */
  pair: number;
  /** Index of the mate within the pair. */
  mate: number;
  name: string;
  expiry: number;
  /** Estimated time from now until the run reaches the pair. */
  reachMs: number;
}

export interface ReachOptions {
  throughputBytesPerSec?: number;
  floorMs?: number;
}

/**
 * Links (in `pairs` order, which is staging order) that are still valid now but expire before the
 * run is estimated to reach their pair.
 */
export function linksExpiringBeforeReach(
  pairs: ReadonlyArray<ReadonlyArray<ReachMate>>,
  now: number,
  opts: ReachOptions = {}
): ReachWarning[] {
  const throughput = opts.throughputBytesPerSec ?? REACH_THROUGHPUT_BYTES_PER_SEC;
  const floorMs = opts.floorMs ?? REACH_FLOOR_MS;
  const known = pairs.flatMap((mates) => mates.flatMap((m) => (m.bytes === null ? [] : [m.bytes])));
  const unknownBytes = known.length > 0 ? Math.max(...known) : DEFAULT_UNKNOWN_BYTES;

  const warnings: ReachWarning[] = [];
  let bytesAhead = 0;
  pairs.forEach((mates, pair) => {
    const reachMs = floorMs + (bytesAhead / throughput) * 1000;
    mates.forEach((m, mate) => {
      if (m.expiry !== undefined && m.expiry > now && m.expiry - now <= reachMs) {
        warnings.push({ pair, mate, name: m.name, expiry: m.expiry, reachMs });
      }
      bytesAhead += m.bytes ?? unknownBytes;
    });
  });
  return warnings;
}
