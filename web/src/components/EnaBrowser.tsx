import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AlertTriangle, CheckCircle2, Copy, Globe, Link2, Loader2, Search, WifiOff, XCircle } from "lucide-react";
import { enaAccessionListFromRuns } from "../lib/ena/accessionList";
import { classifyAccessions, unsupportedAccessionHint } from "../lib/ena/accessions";
import type { EnaRun } from "../lib/ena/catalog";
import { enaBrowserStore, type EnaBrowserStore } from "../lib/ena/browserStore";
import {
  catalogFacets,
  catalogStudies,
  displaySample,
  isNonAmplicon,
  isSelectable,
  pageOf,
  selectionWarnings,
  summariseSelection,
  viewCatalog,
  type CatalogSortKey,
} from "../lib/ena/catalogView";
import { CHEMISTRY_HINT_LABELS } from "../lib/ena/chemistry";
import { enaDeepLinkFromCatalog, enaShareUrl } from "../lib/ena/deepLink";
import { enaBrowserUrl } from "../lib/ena/endpoints";
import { enaStagePayload } from "../lib/ena/staging";
import { PANEL_PRESETS } from "../panels/catalog";
import { EnaDiscover } from "./EnaDiscover";
import { EnaFastPathSwitch } from "./EnaFastPathSwitch";
import { sraFastPathSwitch } from "../lib/sraFastPath";
import { sraProxyBaseUrl } from "../lib/sraProxy";
import { formatBytes } from "../lib/format";
import { isBrowserOnline, subscribeOnline } from "../lib/online";
import type { StagePayload } from "../sources/staging";

interface EnaBrowserProps {
  onStage(payload: StagePayload): void;
  stagedCount: number;
  /** Defaults to the app-wide store, so the catalog survives switching source tabs. */
  store?: EnaBrowserStore;
}

const PAGE_SIZE = 100;
const pillStyle = { fontSize: 10.5, padding: "1px 6px" } as const;

const UNAVAILABLE_LABEL: Record<Exclude<EnaRun["availability"], "ok">, string> = {
  "single-end": "Single-end",
  "no-public-fastq": "No public FASTQ",
  "unexpected-files": "Unexpected files",
};

/** Table columns; `sub` sorts by the second line a column shows under its main value. */
const COLUMNS: ReadonlyArray<{
  key: CatalogSortKey;
  label: string;
  num?: boolean;
  sub?: { key: CatalogSortKey; label: string };
}> = [
  { key: "run", label: "Run" },
  { key: "sample", label: "Sample", sub: { key: "sampleAccession", label: "accession" } },
  { key: "instrument", label: "Instrument", sub: { key: "chemistry", label: "chemistry" } },
  { key: "strategy", label: "Strategy", sub: { key: "layout", label: "layout" } },
  { key: "reads", label: "Reads", num: true },
  { key: "size", label: "Size", num: true },
  { key: "status", label: "Status" },
];

function formatEta(seconds: number): string {
  if (seconds < 60) return "under a minute";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `about ${hours} h ${minutes % 60} min`;
}

/** Free and used browser storage, when the browser reports it. */
function useStorageEstimate(): { quota: number; usage: number } | undefined {
  const [estimate, setEstimate] = useState<{ quota: number; usage: number }>();
  useEffect(() => {
    let live = true;
    navigator.storage
      ?.estimate?.()
      .then((e) => {
        if (live && e.quota !== undefined) setEstimate({ quota: e.quota, usage: e.usage ?? 0 });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return estimate;
}

/** `navigator.onLine`, kept current through the `online` / `offline` events. */
function useOnline(): boolean {
  return useSyncExternalStore(subscribeOnline, isBrowserOnline);
}

/** Copies text and briefly reports which action copied it. */
function useCopy(): [string | null, (key: string, text: string) => void] {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = (key: string, text: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopied(key);
        window.setTimeout(() => setCopied((c) => (c === key ? null : c)), 2000);
      })
      .catch(() => {});
  };
  return [copied, copy];
}

function RunRowCells({ run, checked, onToggle }: { run: EnaRun; checked: boolean; onToggle(): void }) {
  const selectable = isSelectable(run);
  const reason = selectable ? undefined : run.reason;
  return (
    <tr className={checked ? "row-selected" : undefined} title={reason}>
      <td>
        <input
          type="checkbox"
          checked={checked}
          disabled={!selectable}
          onChange={onToggle}
          aria-label={`Select ${run.runAccession}`}
        />
      </td>
      <td style={{ fontFamily: "var(--f-mono)" }}>{run.runAccession}</td>
      <td>
        <div>{displaySample(run)}</div>
        <div className="bs-list-sub">{run.sampleAccession}</div>
      </td>
      <td>
        {run.instrumentModel}
        <div className="bs-list-sub">
          {run.chemistryHint ? CHEMISTRY_HINT_LABELS[run.chemistryHint] : "chemistry auto"}
        </div>
      </td>
      <td>
        {isNonAmplicon(run) ? (
          <span className="pill warn" style={pillStyle} title="Not amplicon sequencing">
            {run.libraryStrategy}
          </span>
        ) : (
          run.libraryStrategy
        )}
        {run.libraryLayout && run.libraryLayout !== "PAIRED" ? (
          <div className="bs-list-sub">{run.libraryLayout}</div>
        ) : null}
      </td>
      <td className="num">{run.readCount?.toLocaleString() ?? "–"}</td>
      <td className="num">{formatBytes(run.totalBytes)}</td>
      <td>
        {selectable ? (
          <span className="pill ok" style={pillStyle}>
            Paired
          </span>
        ) : (
          <>
            <span className="pill warn" style={pillStyle}>
              {UNAVAILABLE_LABEL[run.availability]}
            </span>
            <div className="bs-list-sub">{reason}</div>
          </>
        )}
      </td>
    </tr>
  );
}

export function EnaBrowser({ onStage, stagedCount, store = enaBrowserStore }: EnaBrowserProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const { text, status, progress, catalog, error, filter, sort, page, selected, panelHint, runRoles } = state;
  const storage = useStorageEstimate();
  const online = useOnline();
  const [copied, copy] = useCopy();
  const hintedPanel = PANEL_PRESETS.find((p) => p.id === panelHint);
  const fastPath = useSyncExternalStore(sraFastPathSwitch.subscribe, sraFastPathSwitch.getSnapshot);
  const proxyBaseUrl = useMemo(() => sraProxyBaseUrl(), []);

  const typed = useMemo(() => classifyAccessions(text), [text]);
  const runs: readonly EnaRun[] = useMemo(() => catalog?.runs ?? [], [catalog]);
  const facets = useMemo(() => catalogFacets(runs), [runs]);
  const studies = useMemo(() => catalogStudies(runs), [runs]);
  const visible = useMemo(() => viewCatalog(runs, filter, sort), [runs, filter, sort]);
  const shown = pageOf(visible, page, PAGE_SIZE);
  const selectedRuns = useMemo(() => runs.filter((r) => selected.has(r.runAccession)), [runs, selected]);
  const summary = summariseSelection(selectedRuns, { storage });
  const warnings = useMemo(() => selectionWarnings(selectedRuns), [selectedRuns]);
  const visibleSelectable = visible.filter(isSelectable).length;
  const loading = status === "loading";

  const sortBy = (key: CatalogSortKey) =>
    store.setSort(sort.key === key ? { key, dir: sort.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" });

  return (
    <div className="bs-panel">
      <div className="bs-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Globe size={16} style={{ color: "var(--brand)" }} />
          <span style={{ fontWeight: 600, fontSize: 13.5 }}>Public archive (ENA / SRA)</span>
        </div>
        <span className="pill brand">No sign-in</span>
      </div>

      <div style={{ fontSize: 12.5, color: "var(--fg-2)", lineHeight: 1.5 }}>
        Paste ENA, SRA or DDBJ accessions: studies (<code>PRJNA…</code>, <code>SRP…</code>), experiments (
        <code>SRX…</code>), samples (<code>SAMN…</code>, <code>SRS…</code>) or runs (<code>SRR…</code>). twain looks them
        up in the ENA Portal API and, when you start the run, downloads each run's public paired reads straight into this
        browser. Data only flows in; nothing is uploaded.
      </div>

      <EnaFastPathSwitch proxyBaseUrl={proxyBaseUrl} on={fastPath} onChange={sraFastPathSwitch.set} />

      {!online && (
        <div className="alert-banner warn" role="status" style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <WifiOff size={14} />
          The public archive needs a network connection. You're offline; local files still work in the Local Files
          tab.
        </div>
      )}

      <EnaDiscover store={store} offline={!online} busy={status === "loading"} />

      <textarea
        className="bs-input"
        style={{ height: "auto", minHeight: 64, padding: "8px 10px", resize: "vertical" }}
        rows={3}
        value={text}
        onChange={(e) => store.setText(e.target.value)}
        placeholder="PRJNA1252738"
        aria-label="ENA accessions"
        spellCheck={false}
      />

      {typed.invalid.length > 0 && (
        <div className="bs-list-sub" style={{ color: "var(--warn)" }}>
          {typed.invalid.map(unsupportedAccessionHint).filter((h): h is string => h !== null).map((h) => (
            <div key={h}>{h}</div>
          ))}
          Not a supported accession, skipped: {typed.invalid.join(", ")}. Taxon IDs and submission accessions (ERA…)
          aren't accepted because they can match millions of runs.
        </div>
      )}

      <div className="bs-footer" style={{ paddingTop: 0 }}>
        <span className="bs-list-sub">
          {loading && progress
            ? `Looked up ${progress.done} of ${progress.total} accessions…`
            : `${typed.accessions.length} accession${typed.accessions.length === 1 ? "" : "s"} recognised`}
        </span>
        <button
          type="button"
          className="btn"
          disabled={loading || !online || typed.accessions.length === 0}
          onClick={() => void store.lookUp()}
        >
          {loading ? <Loader2 size={14} className="spin" /> : <Search size={14} />}
          {loading ? "Looking up…" : "Look up runs"}
        </button>
      </div>

      {error && <div className="alert-banner err">{error}</div>}

      {catalog && (catalog.resolved.length > 0 || catalog.errors.length > 0) && (
        <div style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11.5 }}>
          {catalog.resolved.map((a) => (
            <span key={a.accession} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <CheckCircle2 size={12} style={{ color: "var(--ok)" }} />
              <code>{a.accession}</code>
              <span className="bs-list-sub">
                {a.kind} · {a.runCount} run{a.runCount === 1 ? "" : "s"}
              </span>
            </span>
          ))}
          {catalog.errors.map((e) => (
            <span key={e.accession} style={{ display: "inline-flex", alignItems: "center", gap: 5, color: "var(--err)" }}>
              <XCircle size={12} />
              {e.message}
            </span>
          ))}
        </div>
      )}

      {runs.length > 0 && (
        <>
          <div className="bs-subbar" style={{ flexDirection: "column", alignItems: "flex-start", gap: 2 }}>
            {studies.map((s) => (
              <div key={s.accession} style={{ fontSize: 12.5 }}>
                <span style={{ fontWeight: 600 }}>{s.title || "Untitled study"}</span>{" "}
                <a href={enaBrowserUrl(s.accession)} target="_blank" rel="noreferrer">
                  <code>{s.accession}</code>
                </a>
                <span className="bs-list-sub">
                  {" "}
                  · {s.runCount} run{s.runCount === 1 ? "" : "s"}
                </span>
              </div>
            ))}
          </div>

          <div className="bs-filter-row">
            <div className="bs-search-wrap" style={{ flex: 1, minWidth: 180 }}>
              <Search size={13} style={{ color: "var(--fg-3)", flexShrink: 0 }} />
              <input
                type="text"
                value={filter.query}
                onChange={(e) => store.setFilter({ query: e.target.value })}
                placeholder={`Search ${runs.length} runs by accession, sample or title…`}
                aria-label="Search runs"
              />
            </div>
            <select
              value={filter.instruments[0] ?? ""}
              onChange={(e) => store.setFilter({ instruments: e.target.value ? [e.target.value] : [] })}
              aria-label="Instrument"
            >
              <option value="">All instruments</option>
              {facets.instruments.map((f) => (
                <option key={f.value} value={f.value}>
                  {f.value || "Unknown"} ({f.count})
                </option>
              ))}
            </select>
            <select
              value={filter.strategies[0] ?? ""}
              onChange={(e) => store.setFilter({ strategies: e.target.value ? [e.target.value] : [] })}
              aria-label="Library strategy"
            >
              <option value="">All strategies</option>
              {facets.strategies.map((f) => (
                <option key={f.value} value={f.value}>
                  {f.value || "Unknown"} ({f.count})
                </option>
              ))}
            </select>
          </div>

          <div className="bs-select-bar">
            <span style={{ fontSize: 11.5, color: "var(--fg-2)" }}>
              {selected.size} of {runs.length} selected
              {visible.length !== runs.length ? ` · ${visible.length} match the filter` : ""}
            </span>
            <div style={{ display: "flex", gap: 10, fontSize: 11.5 }}>
              <button
                type="button"
                className="inline-link"
                onClick={() => store.selectVisible()}
                disabled={visibleSelectable === 0}
              >
                Select all {visibleSelectable}
                {visible.length !== runs.length ? " filtered" : ""}
              </button>
              <button type="button" className="inline-link" onClick={() => store.clearVisible()}>
                Clear {visible.length !== runs.length ? "filtered" : "all"}
              </button>
            </div>
          </div>

          <div className="table-wrap" style={{ maxHeight: 420, overflow: "auto" }}>
            <table className="data-table compact">
              <thead>
                <tr>
                  <th aria-label="Selected" />
                  {COLUMNS.map(({ key, label, num, sub }) => (
                    <th
                      key={key}
                      className={`sortable${num ? " num" : ""}`}
                      onClick={() => sortBy(key)}
                      aria-sort={
                        sort.key === key || sort.key === sub?.key
                          ? sort.dir === "asc"
                            ? "ascending"
                            : "descending"
                          : undefined
                      }
                    >
                      {label}
                      <span className="sort-slot" style={sort.key === key ? { opacity: 1 } : undefined}>
                        {sort.key === key && sort.dir === "desc" ? "▼" : "▲"}
                      </span>
                      {sub && (
                        <div className="bs-list-sub">
                          <button
                            type="button"
                            className="inline-link"
                            onClick={(e) => {
                              e.stopPropagation();
                              sortBy(sub.key);
                            }}
                          >
                            by {sub.label}
                            {sort.key === sub.key ? (sort.dir === "desc" ? " ▼" : " ▲") : ""}
                          </button>
                        </div>
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.rows.map((r) => (
                  <RunRowCells
                    key={r.runAccession}
                    run={r}
                    checked={selected.has(r.runAccession)}
                    onToggle={() => store.toggle(r)}
                  />
                ))}
              </tbody>
            </table>
          </div>

          {shown.pageCount > 1 && (
            <div className="bs-select-bar" style={{ fontSize: 11.5 }}>
              <span className="bs-list-sub">
                Rows {shown.start + 1}–{shown.start + shown.rows.length} of {visible.length}
              </span>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className="btn sm"
                  disabled={shown.page === 0}
                  onClick={() => store.setPage(shown.page - 1)}
                >
                  Previous
                </button>
                <span className="bs-list-sub" style={{ alignSelf: "center" }}>
                  Page {shown.page + 1} of {shown.pageCount}
                </span>
                <button
                  type="button"
                  className="btn sm"
                  disabled={shown.page >= shown.pageCount - 1}
                  onClick={() => store.setPage(shown.page + 1)}
                >
                  Next
                </button>
              </div>
            </div>
          )}

          {(warnings.length > 0 || summary.quotaWarning) && (
            <div className="alert-banner warn" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {[...warnings.map((w) => w.message), ...(summary.quotaWarning ? [summary.quotaWarning] : [])].map((m) => (
                <span key={m} style={{ display: "inline-flex", alignItems: "flex-start", gap: 6 }}>
                  <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                  {m}
                </span>
              ))}
            </div>
          )}

          <div className="bs-footer">
            <div style={{ fontSize: 11.5, color: "var(--fg-2)", display: "flex", flexDirection: "column", gap: 2 }}>
              <span>
                {summary.runCount} run{summary.runCount === 1 ? "" : "s"} · {formatBytes(summary.totalBytes)}
                {summary.runCount > 0 && ` · download and demux ${formatEta(summary.etaSeconds)}`}
                {summary.runCount > 0 && ` · up to ${formatBytes(summary.peakTempBytes + summary.evidenceBytes)} browser storage`}
              </span>
              {hintedPanel && <span>Staging also selects the suggested panel, {hintedPanel.shortLabel}.</span>}
              {summary.runCount > 0 && catalog && (
                <span style={{ display: "inline-flex", gap: 10 }}>
                  <button
                    type="button"
                    className="inline-link"
                    onClick={() =>
                      copy(
                        "link",
                        enaShareUrl(
                          enaDeepLinkFromCatalog(catalog, selected, panelHint),
                          `${window.location.origin}${window.location.pathname}${window.location.search}`
                        )
                      )
                    }
                  >
                    <Link2 size={12} /> {copied === "link" ? "Link copied" : "Copy share link"}
                  </button>
                  <button
                    type="button"
                    className="inline-link"
                    onClick={() => copy("list", enaAccessionListFromRuns(selectedRuns))}
                  >
                    <Copy size={12} /> {copied === "list" ? "Accession list copied" : "Copy accession list"}
                  </button>
                </span>
              )}
              {stagedCount > 0 && (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5, color: "var(--ok)" }}>
                  <CheckCircle2 size={13} /> {stagedCount} paired samples staged below. Change the selection and stage
                  again to replace them.
                </span>
              )}
            </div>
            <button
              type="button"
              className="btn primary"
              disabled={summary.runCount === 0}
              onClick={() =>
                onStage({ ...enaStagePayload(selectedRuns, { readCount: proxyBaseUrl !== null, runRoles }), ...(panelHint ? { suggestedPanelId: panelHint } : {}) })
              }
            >
              <Globe size={14} />
              {stagedCount > 0 ? "Restage" : "Stage"} {summary.runCount} run{summary.runCount === 1 ? "" : "s"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
