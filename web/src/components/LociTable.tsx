import { useEffect, useMemo, useState } from "react";
import { Download, ScatterChart, X } from "lucide-react";
import { median, naturalCompare } from "../lib/qc";
import { DEFAULT_QC_THRESHOLDS, type QcThresholds } from "../lib/qcThresholds";
import type { LocusQcRow, PoolQcRow } from "../types";
import {
  LOCUS_DEFAULT_PAIRS,
  POOL_PALETTE,
  PairwiseBrushPlot,
  buildLocusAxes,
  type LegendItem,
} from "./PairwiseBrushPlot";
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

const PLOTS_STORAGE_KEY = "twain-loci-plots-open-v1";

interface LociTableProps {
  loci: LocusQcRow[];
  pools?: PoolQcRow[];
  thresholds?: QcThresholds;
  query: string;
  onQueryChange: (q: string) => void;
  poolFilter: string;
  onPoolFilterChange: (pool: string) => void;
  statusFilter: "all" | "warn" | "low";
  onStatusFilterChange: (s: "all" | "warn" | "low") => void;
  brushedLoci: Set<string>;
  onChangeBrush: (next: Set<string>) => void;
  onCommitBrush?: (final: Set<string>) => void;
  expandedLocus: string | null;
  onExpandedLocusChange: (locus: string | null) => void;
  onSelectPoint?: (locus: string) => void;
  onInspectSample: (sample: string) => void;
  onExportLoci: (rows: LocusQcRow[], label?: string) => void;
}

type SortKey = "locus" | "pool" | "coverage" | "medianDepth" | "uniqueAlleles" | "dropouts";

function effDropout(l: LocusQcRow): number {
  return l.passingTotal && l.passingTotal >= 3 && typeof l.passingDropoutPct === "number"
    ? l.passingDropoutPct
    : l.dropoutPct;
}

function locusBadge(l: LocusQcRow): { label: string; cls: string } {
  if (l.status === "healthy") return { label: l.statusLabel ?? "Healthy", cls: "ok" };
  if (l.status === "warn") return { label: l.statusLabel ?? `${effDropout(l)}% dropout`, cls: "warn" };
  return { label: l.statusLabel ?? "Low cov / depth", cls: "err" };
}

export function LociTable({
  loci,
  pools,
  thresholds = DEFAULT_QC_THRESHOLDS,
  query,
  onQueryChange,
  poolFilter,
  onPoolFilterChange,
  statusFilter,
  onStatusFilterChange,
  brushedLoci,
  onChangeBrush,
  onCommitBrush,
  expandedLocus,
  onExpandedLocusChange,
  onSelectPoint,
  onInspectSample,
  onExportLoci,
}: LociTableProps) {
  const [sortKey, setSortKey] = useState<SortKey>("coverage");
  const [desc, setDesc] = useState(false); // ascending coverage puts worst-covered loci first
  const [showPlots, setShowPlots] = useState<boolean>(() => {
    if (brushedLoci.size > 0) return true;
    try {
      return localStorage.getItem(PLOTS_STORAGE_KEY) === "true";
    } catch {
      return false;
    }
  });
  const locusAxes = useMemo(() => buildLocusAxes(thresholds), [thresholds]);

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
      m.set(p, POOL_PALETTE[idx % POOL_PALETTE.length]!);
    });
    return m;
  }, [poolNames]);

  const poolLegend: LegendItem[] = useMemo(
    () => poolNames.map((p) => ({ label: p, color: poolColorMap.get(p) ?? "#2563eb", shape: "circle" })),
    [poolNames, poolColorMap]
  );

  const poolSummaries: PoolQcRow[] = useMemo(() => {
    if (pools && pools.length > 0) return pools;
    return poolNames.map((pool) => {
      const pLoci = loci.filter((l) => l.pool === pool);
      return {
        pool,
        lociCount: pLoci.length,
        medianDepth: Math.round(median(pLoci.map((l) => l.medianDepth))),
        medianDropoutPct: Math.round(median(pLoci.map((l) => effDropout(l)))),
        samplesWithDropout: 0,
      };
    });
  }, [pools, poolNames, loci]);

  const maxLogDepth = useMemo(() => {
    let hi = 100;
    for (const l of loci) {
      if (l.medianDepth > hi) hi = l.medianDepth;
    }
    return Math.log10(hi + 1);
  }, [loci]);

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
      if (statusFilter === "warn" && l.status !== "warn" && l.status !== "low") return false;
      if (statusFilter === "low" && l.status !== "low") return false;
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
          const ca = 100 - effDropout(a);
          const cb = 100 - effDropout(b);
          return (ca - cb || a.medianDepth - b.medianDepth) * mul;
        }
        case "medianDepth":
          return (a.medianDepth - b.medianDepth) * mul;
        case "uniqueAlleles":
          return (a.uniqueAlleles - b.uniqueAlleles) * mul;
        case "dropouts":
          return ((a.droppedSamples?.length ?? 0) - (b.droppedSamples?.length ?? 0)) * mul;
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

  // Keyboard ↑/↓ (or j/k) stepping when inspector is open, Esc to close
  useEffect(() => {
    if (!expandedLocus) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "Escape") {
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

      {/* Collapsible pairwise brush plots */}
      {showPlots && (
        <div className="card plot-strip">
          <PairwiseBrushPlot
            items={loci}
            getId={(l) => l.locus}
            getLabel={(l) => l.locus}
            getSublabel={(l) => `${l.pool} · ${locusBadge(l).label}`}
            getColor={(l) => poolColorMap.get(l.pool) ?? "#2563eb"}
            axes={locusAxes}
            defaultPairs={LOCUS_DEFAULT_PAIRS}
            selectedIds={brushedLoci}
            onChangeSelection={onChangeBrush}
            onCommitSelection={onCommitBrush}
            onPointClick={(l) => {
              if (onSelectPoint) {
                onSelectPoint(l.locus);
              } else {
                onExpandedLocusChange(l.locus);
                onChangeBrush(new Set([l.locus]));
              }
            }}
            legend={poolLegend}
            entityLabel="loci"
            compact
            renderSelectionSummary={(sel) => {
              const medD = Math.round(median(sel.map((l) => l.medianDepth)));
              const medCov = Math.round(median(sel.map((l) => 100 - effDropout(l))));
              return `Table filtered · Median ${medD.toLocaleString()}× · ${medCov}% coverage`;
            }}
            onExportSelected={(sel) => onExportLoci(sel, "brushed")}
          />
        </div>
      )}

      {!showPlots && brushedLoci.size > 0 && (
        <div className="brush-bar compact-bar">
          <span className="pill brand">Brushed {brushedLoci.size} loci</span>
          <div style={{ display: "flex", gap: 6 }}>
            <button type="button" className="btn sm" onClick={togglePlots}>
              Edit brush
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

      {/* Main full-height split region: fixed-column table + docked right Inspector */}
      <div className="data-region">
        <div className="table-wrap fill">
          <table className="data-table compact loci-fixed-table">
            <colgroup>
              <col />
              <col style={{ width: 92 }} />
              <col style={{ width: 146 }} />
              <col style={{ width: 122 }} />
              <col style={{ width: 82 }} />
              <col style={{ width: 92 }} />
              <col style={{ width: 138 }} />
            </colgroup>
            <thead>
              <tr>
                <th className="sortable" onClick={() => handleSort("locus")}>
                  Amplicon{renderSortIcon("locus")}
                </th>
                <th className="sortable" onClick={() => handleSort("pool")}>
                  Pool{renderSortIcon("pool")}
                </th>
                <th
                  className="num sortable"
                  onClick={() => handleSort("coverage")}
                  title="Fraction of samples with called alleles (evaluated over passing clinical samples when ≥3 passed)"
                >
                  Coverage{renderSortIcon("coverage")}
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
                  title="Number of clinical samples with zero called reads at this locus"
                >
                  Dropouts{renderSortIcon("dropouts")}
                </th>
                <th>QC</th>
              </tr>
            </thead>
            <tbody>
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
                const usePass = Boolean(
                  l.passingTotal && l.passingTotal >= 3 && typeof l.passingCovered === "number"
                );
                const covNum = usePass ? l.passingCovered! : l.samplesCovered;
                const covDen = usePass ? l.passingTotal! : l.totalSamples;
                const dropPct = effDropout(l);
                const covPct = Math.max(0, Math.min(100, 100 - dropPct));
                const covBarCls =
                  dropPct > thresholds.locusLowDropoutPct
                    ? "err"
                    : dropPct > thresholds.locusWarnDropoutPct
                      ? "warn"
                      : "";
                const depthLogPct = Math.min(
                  100,
                  Math.round((Math.log10(Math.max(0, l.medianDepth) + 1) / Math.max(1, maxLogDepth)) * 100)
                );
                const depthBarCls =
                  l.medianDepth < thresholds.locusLowDepth
                    ? "err"
                    : l.medianDepth < thresholds.locusWarnDepth
                      ? "warn"
                      : "";
                const dropCount = l.droppedSamples?.length ?? 0;
                const sevCls =
                  l.status === "low" ? "sev-err" : l.status === "warn" ? "sev-warn" : "";

                return (
                  <tr
                    key={l.locus}
                    className={`clickable ${isSelected ? "row-selected" : ""} ${sevCls}`}
                    tabIndex={0}
                    aria-selected={isSelected}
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
                      style={{ overflow: "hidden", textOverflow: "ellipsis" }}
                      title={l.locus}
                    >
                      {l.locus}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="pill"
                        style={{
                          cursor: "pointer",
                          border: "none",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                        }}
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
                        {l.pool}
                      </button>
                    </td>
                    <td
                      className="num"
                      title={
                        usePass
                          ? `Passing samples: ${l.passingCovered}/${l.passingTotal} (${covPct}%) · All non-neg: ${l.samplesCovered}/${l.totalSamples} (${100 - l.dropoutPct}%)`
                          : `${covNum}/${covDen} non-neg samples (${covPct}%)`
                      }
                    >
                      <span className="micro-bar-cell">
                        <span className="micro-bar">
                          <span className={`micro-bar-fill ${covBarCls}`} style={{ width: `${covPct}%` }} />
                        </span>
                        <span className="micro-bar-val">{covPct}%</span>
                      </span>
                    </td>
                    <td className="num" title={`${l.medianDepth.toLocaleString()}× median called depth`}>
                      <span className="micro-bar-cell">
                        <span className="micro-bar" style={{ width: 38 }}>
                          <span className={`micro-bar-fill ${depthBarCls}`} style={{ width: `${depthLogPct}%` }} />
                        </span>
                        <span className="micro-bar-val">{fmtCount(l.medianDepth)}×</span>
                      </span>
                    </td>
                    <td className="num">{l.uniqueAlleles}</td>
                    <td
                      className="num"
                      style={{ color: dropCount > 0 ? "var(--fg)" : "var(--fg-3)" }}
                      title={
                        dropCount > 0
                          ? `${dropCount} clinical sample${dropCount === 1 ? "" : "s"} with 0 reads — click row to view`
                          : "0 dropouts"
                      }
                    >
                      {dropCount}
                    </td>
                    <td>
                      <span className={`pill ${badge.cls}`} title={l.statusReason ?? badge.label}>
                        {badge.label}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Docked right-hand Locus Inspector */}
        {selectedLocusObj && (
          <>
            <div
              className="inspector-backdrop"
              onClick={() => onExpandedLocusChange(null)}
              aria-hidden="true"
            />
            <LocusInspector
              locus={selectedLocusObj}
              poolColor={poolColorMap.get(selectedLocusObj.pool) ?? "#2563eb"}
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
            />
          </>
        )}
      </div>
    </div>
  );
}
