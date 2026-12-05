/**
 * Download throughput over a short sliding window, from a series of cumulative byte counts.
 * Used by the live telemetry collector for each in-flight sample and for the whole run.
 */

/** How far back the rate looks. Short enough to show a stall within seconds, long enough to smooth bursts. */
export const DOWNLOAD_RATE_WINDOW_MS = 3000;

interface Point {
  t: number;
  bytes: number;
}

/**
 * Feed it the cumulative byte count as it grows (`record`) and read the bytes per second over the
 * last window (`rate`). A count that falls (a failed attempt's bytes taken back) starts a new
 * series instead of counting as negative throughput. With no new bytes the rate decays to zero
 * as the window slides past the last ones.
 */
export class SlidingRate {
  private points: Point[] = [];

  constructor(private readonly windowMs = DOWNLOAD_RATE_WINDOW_MS) {}

  record(bytes: number, atMs: number): void {
    const last = this.points[this.points.length - 1];
    if (last && (bytes < last.bytes || atMs < last.t)) this.points = [];
    this.points.push({ t: atMs, bytes });
    // Keep the newest point at or before the window's start as the baseline; drop older ones.
    const start = atMs - this.windowMs;
    let keepFrom = 0;
    for (let i = 0; i < this.points.length; i++) if (this.points[i]!.t <= start) keepFrom = i;
    if (keepFrom > 0) this.points = this.points.slice(keepFrom);
  }

  /** Bytes per second over the window ending at `nowMs`. */
  rate(nowMs: number): number {
    const last = this.points[this.points.length - 1];
    if (!last) return 0;
    const start = nowMs - this.windowMs;
    let base = this.points[0]!;
    for (const p of this.points) if (p.t <= start) base = p;
    // The baseline can sit before the window's start (updates are sparse): measure over the time
    // the bytes actually took, not the window's length.
    const span = nowMs - base.t;
    if (span <= 0) return 0;
    return Math.max(0, last.bytes - base.bytes) / (span / 1000);
  }
}
