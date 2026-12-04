import { useEffect, useMemo, useRef, useState } from "react";
import { Download, ScatterChart, X } from "lucide-react";
import { median, naturalCompare } from "../lib/qc";
import { DEFAULT_QC_THRESHOLDS, type QcThresholds } from "../lib/qcThresholds";
import type { SampleDisplayMap } from "../lib/sampleNames";
import type { LocusStatusFilter, PlotViewConfig } from "../lib/urlState";
import type { LocusQcRow, PoolQcRow, RunRecord } from "../types";
import {
  LOCUS_PRESETS,
  POOL_COLOR_VARS,
  STATUS_COLOR_VARS,
  buildLocusAxes,
} from "./charts/scales";
import { ScatterExplorer, type ColorOption } from "./charts/ScatterExplorer";
import type { TargetCodon } from "../lib/resistance/matrix";
import { LocusInspector } from "./SelectionInspector";

const COMPACT_FMT = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

function fmtCount(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (Math.abs(n) >= 10_000) return COMPACT_FMT.format(n);
  return Math.round(n).toLocaleString();
}

const PLOTS_STORAGE_KEY = "twain-loci-plots-open-v2";
const PLOT_HEIGHT_KEY = "twain-loci-plot-h-v1";

function loadPlotHeight(): number {
  if (typeof localStorage === "undefined") return 340;
  try {
    const n = Number(localStorage.getItem(PLOT_HEIGHT_KEY));
    const maxH = typeof window !== "undefined" ? Math.min(560, Math.round(window.innerHeight * 0.58)) : 560;
    return Number.isFinite(n) && n >= 240 ? Math.min(maxH, n) : Math.min(maxH, 340);
  } catch {
    return 340;
  }
}

interface LociTableProps {
  run?: RunRecord;
  loci: LocusQcRow[];
  pools?: PoolQcRow[];
  displayMap?: SampleDisplayMap;
  thresholds?: QcThresholds;
  query: string;
  onQueryChange: (q: string) => void;
  poolFilter: string;
  onPoolFilterChange: (pool: string) => void;
  statusFilter: LocusStatusFilter;
  onStatusFilterChange: (s: LocusStatusFilter) => void;
  brushedLoci: Set<string>;
  onChangeBrush: (next: Set<string>) => void;
  /** Curated resistance codons per target, from the resistance bundle (for LocusInspector). */
  resistanceCodons?: ReadonlyMap<string, readonly TargetCodon[]>;
  onOpenResistanceMarker?: (gene: string, aaPosition: number) => void;
  onCommitBrush?: (final: Set<string>) => void;
  plotConfig?: PlotViewConfig;
  onChangePlotConfig?: (next: PlotViewConfig) => void;
  expandedLocus: string | null;
  onExpandedLocusChange: (locus: string | null) => void;
  onInspectSample: (sample: string) => void;
  onViewDroppedInSamples?: (samples: string[]) => void;
  onExportLoci: (rows: LocusQcRow[], label?: string) => void;
}

type SortKey = "locus" | "pool" | "coverage" | "medianDepth" | "uniqueAlleles" | "dropouts";

function effCovPct(l: LocusQcRow): number {
  if (l.effectiveTotal && l.effectiveTotal > 0 && typeof l.effectiveCovered === "number") {
    return Math.max(0, Math.min(100, Math.round((l.effectiveCovered / l.effectiveTotal) * 100)));
  }
  const drop =
    l.passingTotal && l.passingTotal >= 3 && typeof l.passingDropoutPct === "number"
      ? l.passingDropoutPct
      : l.dropoutPct;
  return Math.max(0, Math.min(100, 100 - drop));
}

function effDropCount(l: LocusQcRow): number {
  if (typeof l.effectiveDropouts === "number") return l.effectiveDropouts;
  return l.droppedSamples?.length ?? 0;
}

function locusBadge(l: LocusQcRow): { label: string; cls: string } {
  if (l.isSpeciesMarker) return { label: l.statusLabel ?? "Species", cls: "muted" };
  if (l.status === "healthy") return { label: l.statusLabel ?? "Healthy", cls: "ok" };
  if (l.status === "warn") return { label: l.statusLabel ?? "Low coverage", cls: "warn" };
  return { label: l.statusLabel ?? "Low cov & depth", cls: "err" };
}

export function LociTable({
  run,
  loci,
  pools,
  displayMap,
  thresholds = DEFAULT_QC_THRESHOLDS,
  query,
  onQueryChange,
  poolFilter,
  onPoolFilterChange,
  statusFilter,
  onStatusFilterChange,
  brushedLoci,
  onChangeBrush,
  resistanceCodons,
  onOpenResistanceMarker,
  onCommitBrush,
  plotConfig,
  onChangePlotConfig,
  expandedLocus,
  onExpandedLocusChange,
  onInspectSample,
  onViewDroppedInSamples,
  onExportLoci,
}: LociTableProps) {
  const [sortKey, setSortKey] = useState<SortKey>("coverage");
  const [desc, setDesc] = useState(false); // ascending coverage puts worst-covered loci first
  const tableBodyRef = useRef<HTMLTableSectionElement>(null);
  const [showPlots, setShowPlots] = useState<boolean>(() => {
    if (brushedLoci.size > 0) return true;
    try {
      const saved = localStorage.getItem(PLOTS_STORAGE_KEY);
      if (saved !== null) return saved === "true";
    } catch {
      // ignore
    }
    return loci.length >= 3;
  });
  const [plotPaneHeight, setPlotPaneHeight] = useState<number>(loadPlotHeight);
  const [hoveredLocus, setHoveredLocus] = useState<string | null>(null);
  const locusAxes = useMemo(() => buildLocusAxes(thresholds), [thresholds]);

  const startResizePlot = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = plotPaneHeight;
    const onMove = (ev: PointerEvent) => {
      const maxH = Math.min(560, Math.round(window.innerHeight * 0.58));
      const next = Math.max(220, Math.min(maxH, startH + (ev.clientY - startY)));
      setPlotPaneHeight(next);
    };
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      const maxH = Math.min(560, Math.round(window.innerHeight * 0.58));
      const finalH = Math.max(240, Math.min(maxH, startH + (ev.clientY - startY)));
      try {
        localStorage.setItem(PLOT_HEIGHT_KEY, String(finalH));
      } catch {
        // ignore
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const togglePlots = () => {
    setShowPlots((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(PLOTS_STORAGE_KEY, String(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const poolNames = useMemo(() => {
    const set = new Set(loci.map((l) => l.pool));
    return [...set].sort(naturalCompare);
  }, [loci]);

  const poolColorMap = useMemo(() => {
    const m = new Map<string, string>();
    poolNames.forEach((p, idx) => {
      m.set(p, POOL_COLOR_VARS[idx % POOL_COLOR_VARS.length]!);
    });
    return m;
  }, [poolNames]);

  const speciesCount = useMemo(() => loci.filter((l) => l.isSpeciesMarker).length, [loci]);
  const scopeSample = loci.find((l) => !l.isSpeciesMarker && l.effectiveTotal);
  const scopeLabel =
    scopeSample?.effectiveTotal
      ? scopeSample.effectiveScope === "passing"
        ? `of ${scopeSample.effectiveTotal} pass`
        : `of ${scopeSample.effectiveTotal}`
      : null;

  const locusColorOptions: ColorOption<LocusQcRow>[] = useMemo(() => {
    const locusPriority = (l: LocusQcRow) =>
      l.isSpeciesMarker ? 0 : l.status === "low" ? 3 : l.status === "warn" ? 2 : 1;
    const statusOpt: ColorOption<LocusQcRow> = {
      id: "status",
      label: "QC Status",
      getKey: (l) => (l.isSpeciesMarker ? "species" : l.status),
      getLabel: (k) =>
        k === "species" ? "Species" : k === "low" ? "Low" : k === "warn" ? "Warning" : "Healthy",
      getColor: (k) =>
        k === "species"
          ? STATUS_COLOR_VARS.negOk
          : k === "low"
            ? STATUS_COLOR_VARS.fail
            : k === "warn"
              ? STATUS_COLOR_VARS.warn
              : STATUS_COLOR_VARS.pass,
      getPriority: locusPriority,
      order: ["healthy", "warn", "low", "species"],
    };
    if (poolNames.length <= 1) return [statusOpt];
    return [
      statusOpt,
      {
        id: "pool",
        label: "Pool",
        getKey: (l) => l.pool,
        getLabel: (k) => k,
        getColor: (k) => poolColorMap.get(k) ?? POOL_COLOR_VARS[0]!,
        getPriority: locusPriority,
        order: poolNames,
      },
    ];
  }, [poolNames, poolColorMap]);

  const poolSummaries: PoolQcRow[] = useMemo(() => {
    if (pools && pools.length > 0) return pools;
    return poolNames.map((pool) => {
      const pLoci = loci.filter((l) => l.pool === pool);
      return {
        pool,
        lociCount: pLoci.length,
        medianDepth: Math.round(median(pLoci.map((l) => l.medianDepth))),
        medianDropoutPct: Math.round(median(pLoci.map((l) => 100 - effCovPct(l)))),
        samplesWithDropout: 0,
      };
    });
  }, [pools, poolNames, loci]);

  const handleSort = (key: SortKey) => {
    if (sortKey === key) setDesc((d) => !d);
    else {
      setSortKey(key);
      setDesc(key === "medianDepth" || key === "uniqueAlleles" || key === "dropouts");
    }
  };

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = loci.filter((l) => {
      if (brushedLoci.size > 0 && !brushedLoci.has(l.locus)) return false;
      if (poolFilter !== "all" && l.pool !== poolFilter) return false;
      if (statusFilter === "species") {
        if (!l.isSpeciesMarker) return false;
      } else if (statusFilter === "warn") {
        if (l.isSpeciesMarker || (l.status !== "warn" && l.status !== "low")) return false;
      } else if (statusFilter === "low") {
        if (l.isSpeciesMarker || l.status !== "low") return false;
      }
      if (q && !l.locus.toLowerCase().includes(q) && !l.pool.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
    const mul = desc ? -1 : 1;
    return [...list].sort((a, b) => {
      switch (sortKey) {
        case "locus":
          return naturalCompare(a.locus, b.locus) * mul;
        case "pool":
          return (naturalCompare(a.pool, b.pool) || naturalCompare(a.locus, b.locus)) * mul;
        case "coverage": {
          // Put species markers at bottom when sorting by coverage ascending so failed Pf loci surface first
          if (statusFilter === "all" && !desc && Boolean(a.isSpeciesMarker) !== Boolean(b.isSpeciesMarker)) {
            return a.isSpeciesMarker ? 1 : -1;
          }
          const ca = effCovPct(a);
          const cb = effCovPct(b);
          return (ca - cb || a.medianDepth - b.medianDepth) * mul;
        }
        case "medianDepth":
          return (a.medianDepth - b.medianDepth) * mul;
        case "uniqueAlleles":
          return (a.uniqueAlleles - b.uniqueAlleles) * mul;
        case "dropouts":
          return (effDropCount(a) - effDropCount(b)) * mul;
      }
    });
  }, [loci, brushedLoci, poolFilter, statusFilter, query, sortKey, desc]);

  const selectedIdx = useMemo(
    () => (expandedLocus ? rows.findIndex((l) => l.locus === expandedLocus) : -1),
    [rows, expandedLocus]
  );
  const selectedLocusObj = useMemo(
    () => (expandedLocus ? loci.find((l) => l.locus === expandedLocus) ?? null : null),
    [loci, expandedLocus]
  );

  // Scroll selected locus row into view
  useEffect(() => {
    if (!expandedLocus || !tableBodyRef.current) return;
    const row = tableBodyRef.current.querySelector<HTMLTableRowElement>(
      `tr[data-locus="${CSS.escape(expandedLocus)}"]`
    );
    row?.scrollIntoView({ block: "nearest" });
  }, [expandedLocus]);

  // Keyboard ↑/↓ (or j/k) stepping when inspector is open, Esc to close
  useEffect(() => {
    if (!expandedLocus) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "Escape") {
        e.preventDefault();
        onExpandedLocusChange(null);
      } else if ((e.key === "ArrowDown" || e.key === "j") && rows.length > 0) {
        e.preventDefault();
        const nextIdx = selectedIdx >= 0 ? Math.min(rows.length - 1, selectedIdx + 1) : 0;
        onExpandedLocusChange(rows[nextIdx]!.locus);
      } else if ((e.key === "ArrowUp" || e.key === "k") && rows.length > 0) {
        e.preventDefault();
        const prevIdx = selectedIdx > 0 ? selectedIdx - 1 : 0;
        onExpandedLocusChange(rows[prevIdx]!.locus);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expandedLocus, rows, selectedIdx, onExpandedLocusChange]);

  const renderSortIcon = (k: SortKey) => (
    <span className={`sort-slot ${sortKey === k ? "on" : ""}`} aria-hidden="true">
      {sortKey === k ? (desc ? "↓" : "↑") : "↕"}
    </span>
  );

  return (
    <div className="table-workspace">
      {/* Compact Toolbar with inline pool filter chips */}
      <div className="table-toolbar">
        <div className="toolbar-group">
          <input
            type="text"
            aria-label="Filter amplicon or pool"
            placeholder="Filter amplicon or pool…"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            style={{ width: 195, padding: "5px 9px", fontSize: 12.5 }}
          />

          {poolSummaries.length > 1 && (
            <div className="pool-chips" role="group" aria-label="Filter by primer pool">
              {poolSummaries.map((p) => {
                const active = poolFilter === p.pool;
                const color = poolColorMap.get(p.pool) ?? "var(--brand)";
                return (
                  <button
                    key={p.pool}
                    type="button"
                    className={`pool-chip ${active ? "active" : ""}`}
                    aria-pressed={active}
                    onClick={() => onPoolFilterChange(active ? "all" : p.pool)}
                    title={`Pool ${p.pool}: ${p.lociCount} loci · ${p.medianDepth}× med · ${100 - p.medianDropoutPct}% cov${p.samplesWithDropout > 0 ? ` · ${p.samplesWithDropout} sample dropouts` : ""}`}
                  >
                    <span className="fl-dot" style={{ width: 6, height: 6, background: color }} />
                    <span>{p.pool}</span>
                    <span className="pool-chip-meta">{p.lociCount}</span>
                  </button>
                );
              })}
            </div>
          )}

          <div className="seg" role="group" aria-label="Locus QC status filter">
            <button
              type="button"
              aria-pressed={statusFilter === "all"}
              className={statusFilter === "all" ? "active" : ""}
              onClick={() => onStatusFilterChange("all")}
            >
              All ({loci.length})
            </button>
            <button
              type="button"
              aria-pressed={statusFilter === "warn"}
              className={statusFilter === "warn" ? "active" : ""}
              onClick={() => onStatusFilterChange("warn")}
            >
              Review
            </button>
            <button
              type="button"
              aria-pressed={statusFilter === "low"}
              className={statusFilter === "low" ? "active" : ""}
              onClick={() => onStatusFilterChange("low")}
            >
              Low
            </button>
            {speciesCount > 0 && (
              <button
                type="button"
                aria-pressed={statusFilter === "species"}
                className={statusFilter === "species" ? "active" : ""}
                onClick={() => onStatusFilterChange("species")}
                title="Non-P. falciparum species identification markers"
              >
                Species ({speciesCount})
              </button>
            )}
          </div>
        </div>

        <div className="toolbar-group">
          <button
            type="button"
            className={`btn sm ${showPlots ? "primary" : ""}`}
            onClick={togglePlots}
          >
            <ScatterChart size={13} /> {showPlots ? "Hide plots" : "Plots"}
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={rows.length === 0}
            onClick={() => onExportLoci(rows, "filtered")}
            title="Download visible loci rows as TSV"
          >
            <Download size={12} /> {rows.length}
          </button>
        </div>
      </div>

      {/* Main full-height split region: [Plot Explorer + Table] on left, full-height Inspector on right */}
      <div className="data-region">
        <div className="data-left">
          {showPlots && (
            <>
              <div className="card explorer-pane" style={{ height: plotPaneHeight }}>
                <ScatterExplorer
                  items={loci}
                  getId={(l) => l.locus}
                  getLabel={(l) => l.locus}
                  getTooltipMeta={(l) => {
                    const b = locusBadge(l);
                    return {
                      statusLabel: b.label,
                      statusCls: b.cls,
                      reason: l.statusReason,
                      extras: [
                        { label: "Pool", value: l.pool },
                        { label: "Alleles", value: String(l.uniqueAlleles) },
                      ],
                    };
                  }}
                  axes={locusAxes}
                  presets={LOCUS_PRESETS}
                  colorOptions={locusColorOptions}
                  plotConfig={plotConfig}
                  onChangePlotConfig={onChangePlotConfig}
                  selectedIds={brushedLoci}
                  onChangeSelection={onChangeBrush}
                  onCommitSelection={onCommitBrush}
                  focusedId={expandedLocus}
                  onFocusItem={(l) => onExpandedLocusChange(l.locus)}
                  hoveredId={hoveredLocus}
                  onHoverItem={setHoveredLocus}
                  entityLabel="loci"
                  variant="explorer"
                  renderSelectionSummary={(sel) => {
                    const medD = Math.round(median(sel.map((l) => l.medianDepth)));
                    const medCov = Math.round(median(sel.map((l) => effCovPct(l))));
                    return `Med ${medD.toLocaleString()}× · ${medCov}% cov`;
                  }}
                  onExportSelected={(sel) => onExportLoci(sel, "brushed")}
                />
              </div>
              <div
                className="explorer-resize"
                onPointerDown={startResizePlot}
                title="Drag to resize plot height"
                role="separator"
                aria-orientation="horizontal"
              />
            </>
          )}

          {!showPlots && brushedLoci.size > 0 && (
            <div className="brush-bar compact-bar">
              <span className="pill brand">Selected {brushedLoci.size} loci</span>
              <div style={{ display: "flex", gap: 6 }}>
                <button type="button" className="btn sm" onClick={togglePlots}>
                  Show plot
                </button>
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => {
                    const empty = new Set<string>();
                    onChangeBrush(empty);
                    onCommitBrush?.(empty);
                  }}
                >
                  <X size={12} /> Clear
                </button>
              </div>
            </div>
          )}

          <div className="table-wrap fill">
          <table className="data-table compact">
            <thead>
              <tr>
                <th className="sortable" style={{ minWidth: 180 }} onClick={() => handleSort("locus")}>
                  Amplicon{renderSortIcon("locus")}
                </th>
                <th className="sortable" onClick={() => handleSort("pool")}>
                  Pool{renderSortIcon("pool")}
                </th>
                <th
                  className="num sortable"
                  onClick={() => handleSort("coverage")}
                  title={
                    scopeLabel
                      ? `Fraction of samples with called alleles (${scopeLabel})`
                      : "Fraction of clinical samples with called alleles"
                  }
                >
                  Coverage{scopeLabel ? ` (${scopeLabel})` : ""}{renderSortIcon("coverage")}
                </th>
                <th
                  className="num sortable"
                  onClick={() => handleSort("medianDepth")}
                  title="Median sum of called-allele reads across covered samples"
                >
                  Depth{renderSortIcon("medianDepth")}
                </th>
                <th className="num sortable" onClick={() => handleSort("uniqueAlleles")}>
                  Alleles{renderSortIcon("uniqueAlleles")}
                </th>
                <th
                  className="num sortable"
                  onClick={() => handleSort("dropouts")}
                  title={
                    scopeLabel
                      ? `Samples with zero called reads (${scopeLabel})`
                      : "Clinical samples with zero called reads at this locus"
                  }
                >
                  Dropouts{renderSortIcon("dropouts")}
                </th>
                <th>QC</th>
              </tr>
            </thead>
            <tbody ref={tableBodyRef}>
              {rows.length === 0 && (
                <tr>
                  <td colSpan={7} style={{ textAlign: "center", color: "var(--fg-3)", padding: 28 }}>
                    No loci match the current filter.
                  </td>
                </tr>
              )}
              {rows.map((l) => {
                const badge = locusBadge(l);
                const isSelected = expandedLocus === l.locus;
                const covNum = l.effectiveCovered ?? l.samplesCovered;
                const covDen = l.effectiveTotal ?? l.totalSamples;
                const covPct = effCovPct(l);
                const dropCount = effDropCount(l);

                return (
                  <tr
                    key={l.locus}
                    data-locus={l.locus}
                    className={`clickable ${isSelected ? "row-selected" : ""} ${hoveredLocus === l.locus ? "row-hovered" : ""}`}
                    tabIndex={0}
                    aria-selected={isSelected}
                    onMouseEnter={() => setHoveredLocus(l.locus)}
                    onMouseLeave={() => setHoveredLocus((prev) => (prev === l.locus ? null : prev))}
                    onClick={() => onExpandedLocusChange(isSelected ? null : l.locus)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onExpandedLocusChange(isSelected ? null : l.locus);
                      }
                    }}
                  >
                    <td
                      className="sample-id-cell"
                      style={{ overflow: "hidden", textOverflow: "ellipsis", maxWidth: 260 }}
                      title={l.locus}
                    >
                      {l.locus}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="pool-inline-btn"
                        title={`Filter to pool ${l.pool}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onPoolFilterChange(poolFilter === l.pool ? "all" : l.pool);
                        }}
                      >
                        <span
                          className="fl-dot"
                          style={{ width: 6, height: 6, background: poolColorMap.get(l.pool) ?? "var(--fg-3)" }}
                        />
                        <span>{l.pool}</span>
                      </button>
                    </td>
                    <td
                      className="num"
                      title={`${covNum}/${covDen} samples (${covPct}%)`}
                    >
                      <span className="micro-bar-cell">
                        <span className="micro-bar">
                          <span className="micro-bar-fill neutral" style={{ width: `${covPct}%` }} />
                        </span>
                        <span className="micro-bar-val">{covPct}%</span>
                      </span>
                    </td>
                    <td className="num" title={`${l.medianDepth.toLocaleString()}× median called depth`}>
                      {fmtCount(l.medianDepth)}×
                    </td>
                    <td className="num">{l.uniqueAlleles}</td>
                    <td
                      className="num"
                      style={{ color: dropCount > 0 ? "var(--fg-2)" : "var(--fg-3)" }}
                      title={
                        dropCount > 0
                          ? `${dropCount} of ${covDen} samples with 0 reads — click row to inspect`
                          : "0 dropouts"
                      }
                    >
                      {dropCount}
                    </td>
                    <td>
                      <span className={`status-txt ${badge.cls}`} title={l.statusReason ?? badge.label}>
                        {badge.label}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        </div>

        {/* Docked full-height right-hand Locus Inspector */}
        {selectedLocusObj && (
          <>
            <div
              className="inspector-backdrop"
              onClick={() => onExpandedLocusChange(null)}
              aria-hidden="true"
            />
            <LocusInspector
              run={run}
              locus={selectedLocusObj}
              poolColor={poolColorMap.get(selectedLocusObj.pool) ?? "var(--viz-teal)"}
              displayMap={displayMap}
              positionLabel={selectedIdx >= 0 ? `${selectedIdx + 1} / ${rows.length}` : undefined}
              onPrev={
                selectedIdx > 0
                  ? () => onExpandedLocusChange(rows[selectedIdx - 1]!.locus)
                  : undefined
              }
              onNext={
                selectedIdx >= 0 && selectedIdx < rows.length - 1
                  ? () => onExpandedLocusChange(rows[selectedIdx + 1]!.locus)
                  : undefined
              }
              onClose={() => onExpandedLocusChange(null)}
              onInspectSample={onInspectSample}
              onViewDroppedInSamples={onViewDroppedInSamples}
              resistanceCodons={resistanceCodons?.get(selectedLocusObj.locus)}
              onOpenResistanceMarker={onOpenResistanceMarker}
            />
          </>
        )}
      </div>
    </div>
  );
}
