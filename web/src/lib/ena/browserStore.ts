/**
 * State behind the ENA source tab: accession text, the resolved catalog, filters, sort, page and
 * selection. It lives outside React because New Run unmounts a source tab when the user switches
 * tabs, and the user expects to come back to the same catalog and selection.
 *
 * `lookUp(text)` is also the programmatic entry point for anything that wants to load accessions
 * into the browser (an example picker, a search result, a deep link).
 */
import { isAbortError } from "../abort";
import { resolveEnaAccessions, type EnaCatalog, type EnaRun } from "./catalog";
import {
  clearVisible,
  defaultSelection,
  EMPTY_FILTER,
  selectVisible,
  toggleRun,
  viewCatalog,
  type CatalogFilter,
  type CatalogSort,
} from "./catalogView";

export type EnaLookupStatus = "idle" | "loading" | "ready" | "failed";

export interface EnaBrowserState {
  /** Accession text as typed (or as last looked up). */
  text: string;
  status: EnaLookupStatus;
  /** Accessions settled so far during a lookup, and how many there are. */
  progress: { done: number; total: number } | null;
  catalog: EnaCatalog | null;
  /** A lookup failure not tied to one accession. */
  error: string | null;
  filter: CatalogFilter;
  sort: CatalogSort;
  page: number;
  selected: ReadonlySet<string>;
}

export interface EnaBrowserStore {
  subscribe(listener: () => void): () => void;
  /** The current state. Each change produces a new object, so it can back `useSyncExternalStore`. */
  getSnapshot(): EnaBrowserState;
  setText(text: string): void;
  /** Resolves `text` (or the current text) and replaces the catalog. A newer lookup supersedes it. */
  lookUp(text?: string): Promise<void>;
  setFilter(patch: Partial<CatalogFilter>): void;
  setSort(sort: CatalogSort): void;
  setPage(page: number): void;
  toggle(run: EnaRun): void;
  /** Selects every selectable run that passes the current filter. */
  selectVisible(): void;
  /** Deselects every run that passes the current filter. */
  clearVisible(): void;
  /** Selected runs in catalog order. */
  selectedRuns(): EnaRun[];
}

export interface EnaBrowserStoreDeps {
  fetch?: typeof fetch;
}

const INITIAL: EnaBrowserState = {
  text: "",
  status: "idle",
  progress: null,
  catalog: null,
  error: null,
  filter: EMPTY_FILTER,
  sort: { key: "input", dir: "asc" },
  page: 0,
  selected: new Set(),
};

export function createEnaBrowserStore(deps: EnaBrowserStoreDeps = {}): EnaBrowserStore {
  let state = INITIAL;
  const listeners = new Set<() => void>();
  let current: AbortController | null = null;

  const set = (patch: Partial<EnaBrowserState>) => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };
  const visible = () => viewCatalog(state.catalog?.runs ?? [], state.filter, state.sort);

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => state,
    setText: (text) => set({ text }),

    async lookUp(text = state.text) {
      current?.abort();
      const ctrl = new AbortController();
      current = ctrl;
      set({ text, status: "loading", progress: null, error: null });
      try {
        const catalog = await resolveEnaAccessions(text, {
          fetch: deps.fetch,
          signal: ctrl.signal,
          onProgress: (done, total) => {
            if (current === ctrl) set({ progress: { done, total } });
          },
        });
        if (current !== ctrl) return;
        set({
          status: "ready",
          progress: null,
          catalog,
          filter: EMPTY_FILTER,
          page: 0,
          selected: defaultSelection(catalog.runs),
        });
      } catch (err) {
        if (current !== ctrl || isAbortError(err)) return;
        set({
          status: "failed",
          progress: null,
          error: `ENA lookup failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },

    setFilter: (patch) => set({ filter: { ...state.filter, ...patch }, page: 0 }),
    setSort: (sort) => set({ sort, page: 0 }),
    setPage: (page) => set({ page }),
    toggle: (run) => set({ selected: toggleRun(state.selected, run) }),
    selectVisible: () => set({ selected: selectVisible(state.selected, visible()) }),
    clearVisible: () => set({ selected: clearVisible(state.selected, visible()) }),
    selectedRuns: () => (state.catalog?.runs ?? []).filter((r) => state.selected.has(r.runAccession)),
  };
}

/** The app-wide instance the ENA source tab uses. */
export const enaBrowserStore = createEnaBrowserStore();
