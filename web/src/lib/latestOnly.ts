/**
 * Tracks a series of async starts (each staging's FASTQ probe, say) so only the latest one's
 * completion counts: an earlier one that settles late is told it's stale and ignores its result.
 */
export function createLatestOnly(): { begin(): { isCurrent(): boolean } } {
  let generation = 0;
  return {
    begin() {
      const mine = ++generation;
      return { isCurrent: () => mine === generation };
    },
  };
}
