import { useMemo, useState } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Download, RefreshCw, X } from "lucide-react";
import { isWellBeyond96 } from "../lib/sampleSheet";
import type { SampleSheetField, SampleSheetLayer, SampleSheetMergeResult } from "../lib/sampleSheetMerge";
import { listSampleSheetProducers } from "../sampleSheet/registry";

interface SampleSheetPanelProps {
  layers: SampleSheetLayer[];
  merge: SampleSheetMergeResult;
  stagedSampleIds: string[];
  onAddLayers: (layers: SampleSheetLayer[]) => void;
  onRemoveLayer: (id: string) => void;
  /** Replaces a layer in place with a producer's refreshed layers. Without it, no Refresh buttons. */
  onReplaceLayer?: (id: string, layers: SampleSheetLayer[]) => void;
  onAcceptLayer: (id: string) => void;
  onDownloadTemplate?: () => void;
  onError: (message: string) => void;
}

const PREVIEW_COLUMNS: Array<{ field: SampleSheetField; label: string }> = [
  { field: "sheetSampleId", label: "Sheet ID" },
  { field: "plate", label: "Plate" },
  { field: "well", label: "Well" },
  { field: "role", label: "Role" },
  { field: "strain", label: "Strain" },
  { field: "density", label: "Density" },
  { field: "i7", label: "i7" },
  { field: "i5", label: "i5" },
  { field: "project", label: "Project" },
];

const PREVIEW_LIMIT = 400;

/** 384 when any merged well lies past row H or column 12, else 96. */
function plateFormat(merge: SampleSheetMergeResult): 96 | 384 {
  return Object.values(merge.metaBySample).some((m) => m.well && isWellBeyond96(m.well)) ? 384 : 96;
}

/** One-line summary: "96-well layout ready · indexes loaded · densities loaded". */
export function sampleSheetSummaryLine(merge: SampleSheetMergeResult): string {
  const parts: string[] = [];
  if (merge.summary.hasWells) {
    parts.push(
      merge.summary.plates.length > 1
        ? `${merge.summary.plates.length} plates laid out`
        : `${plateFormat(merge)}-well layout ready`
    );
  }
  if (merge.summary.hasIndexes) parts.push("indexes loaded");
  if (merge.summary.hasDensities) parts.push("densities loaded");
  return parts.join(" · ");
}

function formatFetchedAt(ts: number | undefined): string {
  if (!ts) return "";
  return new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** The New Run sample-sheet area: layers, proposed layers, merged preview, conflicts and unmatched lists. */
export function SampleSheetPanel({
  layers,
  merge,
  stagedSampleIds,
  onAddLayers,
  onRemoveLayer,
  onReplaceLayer,
  onAcceptLayer,
  onDownloadTemplate,
  onError,
}: SampleSheetPanelProps) {
  const allProducers = useMemo(() => listSampleSheetProducers().filter((p) => p.available()), []);
  const producers = allProducers.filter((p) => p.addAction);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [refreshing, setRefreshing] = useState<ReadonlySet<string>>(new Set());

  const refresherFor = (layer: SampleSheetLayer) =>
    onReplaceLayer ? allProducers.find((p) => p.kind === layer.kind)?.refresh : undefined;

  const handleRefresh = async (layer: SampleSheetLayer) => {
    const refresh = refresherFor(layer);
    if (!refresh || !onReplaceLayer) return;
    setRefreshing((prev) => new Set(prev).add(layer.id));
    try {
      const replacements = await refresh(layer, { stagedSampleIds });
      onReplaceLayer(layer.id, replacements);
    } catch (err) {
      onError(err instanceof Error ? err.message : `Couldn't refresh ${layer.label}.`);
    } finally {
      setRefreshing((prev) => {
        const next = new Set(prev);
        next.delete(layer.id);
        return next;
      });
    }
  };

  const active = layers.filter((l) => !l.proposed);
  const proposed = layers.filter((l) => l.proposed);
  const markerOf = useMemo(() => {
    const m = new Map<string, number>();
    active.forEach((l, i) => m.set(l.id, i + 1));
    return m;
  }, [active]);
  const labelOf = (id: string) => layers.find((l) => l.id === id)?.label ?? id;
  const conflictKeys = useMemo(
    () => new Set(merge.conflicts.map((c) => `${c.sample}\u0000${c.field}`)),
    [merge.conflicts]
  );
  const previewSamples = Object.keys(merge.metaBySample);
  const summary = sampleSheetSummaryLine(merge);
  const unmatchedRowEntries = Object.entries(merge.unmatchedRows);

  return (
    <div className="field sheet-panel">
      <label>
        Sample sheets — plate maps, qPCR densities, indexes <span className="hint">Optional</span>
      </label>

      <div className="sheet-actions">
        {producers.map((p) => {
          const Action = p.addAction!;
          return (
            <Action key={p.kind} stagedSampleIds={stagedSampleIds} addLayers={onAddLayers} onError={onError} />
          );
        })}
        {onDownloadTemplate && (
          <button
            type="button"
            className="btn sm"
            title="Download a TSV template with the staged sample IDs and any known wells and indexes"
            onClick={onDownloadTemplate}
          >
            <Download size={13} /> Template
          </button>
        )}
      </div>

      {proposed.length > 0 && (
        <div className="sheet-proposed">
          {proposed.map((l) => (
            <div key={l.id} className="sheet-layer-row proposed">
              <span className="pill brand">Proposed</span>
              <span className="sheet-layer-label" title={l.label}>
                {l.label}
              </span>
              <span className="pill">{l.kind}</span>
              <span className="sheet-layer-meta">{l.rows.length} rows</span>
              <button type="button" className="btn sm" onClick={() => onAcceptLayer(l.id)}>
                <Check size={12} /> Accept
              </button>
              <button type="button" className="btn sm ghost" onClick={() => onRemoveLayer(l.id)}>
                <X size={12} /> Drop
              </button>
            </div>
          ))}
        </div>
      )}

      {active.length > 0 && (
        <div className="sheet-layer-list">
          {active.map((l) => {
            const counts = merge.matchCounts[l.id] ?? { matched: 0, total: 0 };
            const low = merge.lowMatch.some((w) => w.layerId === l.id);
            return (
              <div key={l.id} className="sheet-layer-row">
                <sup className="src-mark">{markerOf.get(l.id)}</sup>
                <span className="sheet-layer-label" title={l.label}>
                  {l.label}
                </span>
                <span className="pill">{l.kind}</span>
                {l.fetchedAt ? <span className="sheet-layer-meta">{formatFetchedAt(l.fetchedAt)}</span> : null}
                <span className={`pill ${low ? "warn" : "ok"}`}>
                  {counts.matched}/{counts.total} rows matched
                </span>
                {refresherFor(l) && (
                  <button
                    type="button"
                    className="btn sm ghost"
                    aria-label={`Refresh ${l.label}`}
                    title="Re-read this layer from its source"
                    disabled={refreshing.has(l.id)}
                    onClick={() => void handleRefresh(l)}
                  >
                    <RefreshCw size={12} className={refreshing.has(l.id) ? "spin" : undefined} /> Refresh
                  </button>
                )}
                <button
                  type="button"
                  className="btn sm ghost"
                  aria-label={`Remove ${l.label}`}
                  title="Remove this layer"
                  onClick={() => onRemoveLayer(l.id)}
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {active.length > 0 && summary && <span style={{ fontSize: 11.5, color: "var(--ok)" }}>{summary}</span>}

      {stagedSampleIds.length > 0 && merge.lowMatch.map((w) => (
        <div key={w.layerId} className="alert-banner warn">
          <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            Only {w.matched} of {w.total} rows in <strong>{labelOf(w.layerId)}</strong> match staged samples. Is
            this sheet from a different run?
          </div>
        </div>
      ))}

      {merge.conflicts.length > 0 && (
        <details className="sheet-details">
          <summary>
            {merge.conflicts.length} conflict{merge.conflicts.length === 1 ? "" : "s"} between layers
          </summary>
          <ul>
            {merge.conflicts.slice(0, 200).map((c) => (
              <li key={`${c.sample}:${c.field}`}>
                <code>{c.sample}</code> {c.field}:{" "}
                {c.values.map((v, i) => (
                  <span key={`${v.layerId}:${i}`}>
                    {i > 0 ? " vs " : ""}
                    <strong>{String(v.value)}</strong> ({labelOf(v.layerId)})
                  </span>
                ))}{" "}
                → using <strong>{String(c.winner.value)}</strong>
              </li>
            ))}
          </ul>
        </details>
      )}

      {active.length > 0 && stagedSampleIds.length > 0 && (unmatchedRowEntries.length > 0 || merge.unmatchedSamples.length > 0) && (
        <details className="sheet-details">
          <summary>Unmatched</summary>
          {unmatchedRowEntries.map(([layerId, ids]) => (
            <div key={layerId}>
              {ids.length} row{ids.length === 1 ? "" : "s"} in {labelOf(layerId)} matched no staged sample:{" "}
              <code>{ids.slice(0, 30).join(", ")}{ids.length > 30 ? ", …" : ""}</code>
            </div>
          ))}
          {merge.unmatchedSamples.length > 0 && (
            <div>
              {merge.unmatchedSamples.length} staged sample{merge.unmatchedSamples.length === 1 ? "" : "s"} have no
              sheet row:{" "}
              <code>
                {merge.unmatchedSamples.slice(0, 30).join(", ")}
                {merge.unmatchedSamples.length > 30 ? ", …" : ""}
              </code>
            </div>
          )}
        </details>
      )}

      {previewSamples.length > 0 && (
        <div>
          <button
            type="button"
            className="btn ghost sm"
            style={{ paddingLeft: 0 }}
            onClick={() => setPreviewOpen((v) => !v)}
          >
            {previewOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            Merged preview ({previewSamples.length} samples)
          </button>
          {previewOpen && (
            <div className="table-wrap sheet-preview">
              <table>
                <thead>
                  <tr>
                    <th>Sample</th>
                    {PREVIEW_COLUMNS.map((c) => (
                      <th key={c.field}>{c.label}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {previewSamples.slice(0, PREVIEW_LIMIT).map((sample) => {
                    const meta = merge.metaBySample[sample]!;
                    const prov = merge.provenance[sample] ?? {};
                    return (
                      <tr key={sample}>
                        <td>
                          <code>{sample}</code>
                        </td>
                        {PREVIEW_COLUMNS.map(({ field }) => {
                          const value = meta[field];
                          const src = prov[field];
                          const conflicted = conflictKeys.has(`${sample}\u0000${field}`);
                          return (
                            <td
                              key={field}
                              className={conflicted ? "sheet-conflict" : undefined}
                              title={src ? `From ${labelOf(src)}${conflicted ? " (conflict)" : ""}` : undefined}
                            >
                              {value === undefined ? "" : String(value)}
                              {src && <sup className="src-mark">{markerOf.get(src)}</sup>}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {previewSamples.length > PREVIEW_LIMIT && (
                <div className="sheet-layer-meta" style={{ padding: 8 }}>
                  Showing the first {PREVIEW_LIMIT} samples.
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
