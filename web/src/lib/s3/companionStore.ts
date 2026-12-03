/**
 * Companion sample-sheet state shared by the bucket browser (which prepares a search just before it
 * stages) and the `s3-companion` producer (which claims it in `onStaged`, runs detection and keeps
 * the candidates for the "pick another" control). Keyed by the staged sample IDs, so a search never
 * applies to another staging; claims are one-shot. Memory only and secret-free.
 */
import type { CompanionCandidate } from "./companionSheets";
import type { CompanionPreview, CompanionSearch } from "./companionDetection";

export interface CompanionState {
  search: CompanionSearch;
  status: "searching" | "done" | "failed";
  candidates: CompanionCandidate[];
  /** Downloaded previews by object key. */
  previews: Readonly<Record<string, CompanionPreview>>;
  error?: string;
}

export interface CompanionSheetStore {
  /** Called by the bucket browser right before `onStage`. */
  prepare(search: CompanionSearch): void;
  /** The prepared search if it was prepared for exactly these samples; always clears it and the last state. */
  claim(stagedSampleIds: readonly string[]): CompanionSearch | null;
  /** Replaces the state (ignored unless `state.search` is the latest claimed search). */
  update(state: CompanionState): void;
  /** Adds one preview to the state of `search`. */
  addPreview(search: CompanionSearch, preview: CompanionPreview): void;
  /** The state for exactly these staged samples, if any. */
  current(stagedSampleIds: readonly string[]): CompanionState | null;
  /** Stable snapshot for `useSyncExternalStore`. */
  snapshot(): CompanionState | null;
  subscribe(listener: () => void): () => void;
}

const sampleKey = (ids: readonly string[]) => JSON.stringify([...new Set(ids)].sort());

export function createCompanionSheetStore(): CompanionSheetStore {
  let prepared: CompanionSearch | null = null;
  let claimed: CompanionSearch | null = null;
  let state: CompanionState | null = null;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());

  return {
    prepare(search) {
      prepared = search;
    },
    claim(stagedSampleIds) {
      const p = prepared;
      prepared = null;
      claimed = p && sampleKey(p.stagedSampleIds) === sampleKey(stagedSampleIds) ? p : null;
      if (state) {
        state = null;
        emit();
      }
      return claimed;
    },
    update(next) {
      if (next.search !== claimed) return;
      state = next;
      emit();
    },
    addPreview(search, preview) {
      if (!state || state.search !== search) return;
      state = { ...state, previews: { ...state.previews, [preview.candidate.key]: preview } };
      emit();
    },
    current(stagedSampleIds) {
      return state && sampleKey(state.search.stagedSampleIds) === sampleKey(stagedSampleIds) ? state : null;
    },
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** App-wide store used by the bucket browser and the `s3-companion` producer. */
export const companionSheetStore: CompanionSheetStore = createCompanionSheetStore();
