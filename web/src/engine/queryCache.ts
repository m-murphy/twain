/**
 * Worker-side decoded-text cache for the warm query worker: one run at a time, keyed by OPFS key and
 * the `rawBytes:compressedBytes` output fingerprint, bounded by total characters (LRU), with
 * single-flight de-duplication of concurrent reads.
 */

/** One saved run output: its OPFS key and `"${rawBytes}:${compressedBytes}"` fingerprint. */
export interface OutputFileRef {
  opfsKey: string;
  fingerprint: string;
}

/** 64M UTF-16 code units (~64–128 MB). */
export const MAX_QUERY_CACHE_CHARS = 64 * 1024 * 1024;

export type ReadRunOutputText = (runId: string, opfsKey: string) => Promise<string>;

interface Entry {
  fingerprint: string;
  text: string;
}

export class RunOutputCache {
  private runId: string | null = null;
  /** Map iteration order doubles as LRU order (oldest first). */
  private files = new Map<string, Entry>();
  private totalChars = 0;
  private inflight = new Map<string, Promise<string>>();
  /** Bumped on every drop, so reads that started before an invalidation are not cached. */
  private generation = 0;

  constructor(
    private readonly readText: ReadRunOutputText,
    private readonly maxChars: number = MAX_QUERY_CACHE_CHARS
  ) {}

  async get(runId: string, ref: OutputFileRef): Promise<{ text: string; hit: boolean }> {
    if (this.runId !== runId) {
      this.dropAll();
      this.runId = runId;
    }
    const cached = this.files.get(ref.opfsKey);
    if (cached && cached.fingerprint === ref.fingerprint) {
      this.files.delete(ref.opfsKey);
      this.files.set(ref.opfsKey, cached);
      return { text: cached.text, hit: true };
    }
    const flightKey = `${runId}:${ref.opfsKey}:${ref.fingerprint}`;
    let flight = this.inflight.get(flightKey);
    if (!flight) {
      const gen = this.generation;
      flight = this.readText(runId, ref.opfsKey)
        .then((text) => {
          if (gen === this.generation && this.runId === runId) this.put(ref, text);
          return text;
        })
        .finally(() => this.inflight.delete(flightKey));
      this.inflight.set(flightKey, flight);
    }
    return { text: await flight, hit: false };
  }

  /** Drops one run's files (`runId` given) or everything (`null`/omitted). */
  invalidate(runId?: string | null): void {
    if (runId == null || runId === this.runId) {
      this.dropAll();
      this.runId = null;
    }
  }

  stats(): { runId: string | null; files: number; totalChars: number } {
    return { runId: this.runId, files: this.files.size, totalChars: this.totalChars };
  }

  private put(ref: OutputFileRef, text: string): void {
    const prev = this.files.get(ref.opfsKey);
    if (prev) {
      this.totalChars -= prev.text.length;
      this.files.delete(ref.opfsKey);
    }
    if (text.length > this.maxChars) return;
    while (this.totalChars + text.length > this.maxChars && this.files.size > 0) {
      const [oldestKey, oldest] = this.files.entries().next().value as [string, Entry];
      this.files.delete(oldestKey);
      this.totalChars -= oldest.text.length;
    }
    this.files.set(ref.opfsKey, { fingerprint: ref.fingerprint, text });
    this.totalChars += text.length;
  }

  private dropAll(): void {
    this.files.clear();
    this.totalChars = 0;
    this.generation++;
  }
}
