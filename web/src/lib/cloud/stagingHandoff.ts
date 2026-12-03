/**
 * Hands sample-sheet layers from a Cloud storage mode to its layer-producer plug-in. Producers'
 * `onStaged` gets no payload from the source tab, so the mode sets layers here just before calling
 * `onStage`, and the producer takes them. Each entry is keyed by the consuming producer's kind and
 * remembers the sample IDs it was built for: a take for any other staging gets nothing, so a
 * staging that failed or came from another mode never picks up stale layers. Takes are one-shot.
 * Memory only; layers must already be secret-free.
 */
import type { SampleSheetLayer } from "../sampleSheetMerge";

export interface CloudStagingHandoff {
  set(consumer: string, stagedSampleIds: readonly string[], layers: readonly SampleSheetLayer[]): void;
  /** The layers set for `consumer` if they were set for exactly these samples; always clears the entry. */
  take(consumer: string, stagedSampleIds: readonly string[]): SampleSheetLayer[];
  clear(consumer?: string): void;
}

const sampleKey = (ids: readonly string[]) => JSON.stringify([...new Set(ids)].sort());

export function createCloudStagingHandoff(): CloudStagingHandoff {
  const pending = new Map<string, { key: string; layers: SampleSheetLayer[] }>();
  return {
    set(consumer, stagedSampleIds, layers) {
      pending.set(consumer, { key: sampleKey(stagedSampleIds), layers: [...layers] });
    },
    take(consumer, stagedSampleIds) {
      const entry = pending.get(consumer);
      pending.delete(consumer);
      return entry && entry.key === sampleKey(stagedSampleIds) ? entry.layers : [];
    },
    clear(consumer) {
      if (consumer === undefined) pending.clear();
      else pending.delete(consumer);
    },
  };
}

/** App-wide handoff used by the Cloud storage tab and its producers. */
export const cloudStagingHandoff: CloudStagingHandoff = createCloudStagingHandoff();
