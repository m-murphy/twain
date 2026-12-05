import { useRef, useState } from "react";
import { BookOpen, Loader2, Search } from "lucide-react";
import type { EnaBrowserStore } from "../lib/ena/browserStore";
import { CURATED_EXAMPLES, curatedRunRoles } from "../lib/ena/curatedExamples";
import { enaBrowserUrl } from "../lib/ena/endpoints";
import { searchEnaStudies, type EnaStudyHit } from "../lib/ena/studySearch";
import { formatBytes } from "../lib/format";
import { PANEL_PRESETS } from "../panels/catalog";

interface EnaDiscoverProps {
  store: EnaBrowserStore;
  /** Disables the network actions while the browser is offline. */
  offline: boolean;
  busy: boolean;
}

const panelLabel = (id: string | undefined) => PANEL_PRESETS.find((p) => p.id === id)?.shortLabel;

/** Curated example cards and the ENA study search; both load accessions into the catalog. */
export function EnaDiscover({ store, offline, busy }: EnaDiscoverProps) {
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [hits, setHits] = useState<EnaStudyHit[] | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const searchRef = useRef<AbortController | null>(null);

  const runSearch = async () => {
    searchRef.current?.abort();
    const ctrl = new AbortController();
    searchRef.current = ctrl;
    setSearching(true);
    setSearchError(null);
    try {
      const found = await searchEnaStudies(query, { signal: ctrl.signal });
      if (searchRef.current === ctrl) setHits(found);
    } catch (err) {
      if (searchRef.current === ctrl && !ctrl.signal.aborted) {
        setSearchError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (searchRef.current === ctrl) setSearching(false);
    }
  };

  const disabled = offline || busy;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {CURATED_EXAMPLES.map((ex) => (
        <div key={ex.id} className="bs-subbar" style={{ flexDirection: "column", alignItems: "stretch", gap: 4 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
            <BookOpen size={13} style={{ color: "var(--brand)" }} />
            <span style={{ fontWeight: 600 }}>{ex.label}</span>
            <a href={enaBrowserUrl(ex.study)} target="_blank" rel="noreferrer">
              <code>{ex.study}</code>
            </a>
          </div>
          <span className="bs-list-sub">
            {ex.description} {ex.runs.length} runs · {formatBytes(ex.approxBytes)}
            {panelLabel(ex.panelHint) ? ` · panel ${panelLabel(ex.panelHint)}` : ""}
          </span>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn sm"
              disabled={disabled}
              onClick={() =>
                void store.lookUp(ex.runs.map((r) => r.run).join(" "), {
                  panelHint: ex.panelHint,
                  runRoles: curatedRunRoles(ex.runs),
                })
              }
            >
              Load {ex.runs.length} runs
            </button>
            {ex.full && (
              <button
                type="button"
                className="btn sm"
                disabled={disabled}
                onClick={() =>
                  void store.lookUp(ex.full!.accessions.join(" "), {
                    panelHint: ex.panelHint,
                    runRoles: curatedRunRoles(ex.runs),
                  })
                }
              >
                Open full BioProject ({ex.full.runCount} runs, {formatBytes(ex.full.approxBytes)})
              </button>
            )}
          </div>
        </div>
      ))}

      <form
        className="bs-filter-row"
        onSubmit={(e) => {
          e.preventDefault();
          void runSearch();
        }}
      >
        <div className="bs-search-wrap" style={{ flex: 1, minWidth: 180 }}>
          <Search size={13} style={{ color: "var(--fg-3)", flexShrink: 0 }} />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search ENA for paired amplicon studies, e.g. MAD4HatTeR"
            aria-label="Search ENA studies"
          />
        </div>
        <button type="submit" className="btn sm" disabled={offline || searching || !query.trim()}>
          {searching ? <Loader2 size={13} className="spin" /> : <Search size={13} />}
          Search
        </button>
      </form>

      {searchError && <div className="alert-banner err">{searchError}</div>}
      {hits && hits.length === 0 && (
        <span className="bs-list-sub">No public studies with paired amplicon runs match “{query.trim()}”.</span>
      )}
      {hits && hits.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          {hits.map((h) => (
            <div key={h.accession} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div>{h.title || "Untitled study"}</div>
                <div className="bs-list-sub">
                  <code>{h.accession}</code>
                  {h.secondaryAccession ? ` (${h.secondaryAccession})` : ""} · {h.runCount} paired amplicon run
                  {h.runCount === 1 ? "" : "s"} · {formatBytes(h.totalBytes)}
                </div>
              </div>
              <button type="button" className="btn sm" disabled={disabled} onClick={() => void store.lookUp(h.accession)}>
                Load
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
