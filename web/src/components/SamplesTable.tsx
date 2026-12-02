import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Columns3, Copy, Download, ScatterChart, X } from "lucide-react";
import { median, naturalCompare, parseCallsBySample, type ParsedCallEntry } from "../lib/qc";
import { DEFAULT_QC_THRESHOLDS, type QcThresholds } from "../lib/qcThresholds";
import { readRunOutputText } from "../storage/opfs";
import type { RunQcSummary, RunRecord, SampleFilterPreset, SampleQcRow } from "../types";
import {
  PairwiseBrushPlot,
  SAMPLE_DEFAULT_PAIRS,
  SAMPLE_LEGEND,
  buildSampleAxes,
  samplePointColor,
  samplePointShape,
} from "./PairwiseBrushPlot";
import { sampleStatusPill } from "./PlateQcCard";
import { SampleInspector } from "./SelectionInspector";

// Cache parsed calls.tsv per run so inspecting rows is instant at 192+ samples
const callsCache = new Map<string, Map<string, ParsedCallEntry[]>>();

function getCachedCallsMap(cacheKey: string): Map<string, ParsedCallEntry[]> | undefined {
  return callsCache.get(cacheKey);
}

function setCachedCallsMap(cacheKey: string, map: Map<string, ParsedCallEntry[]>) {
  if (callsCache.size >= 2) {
    const oldest = callsCache.keys().next().value;
    if (oldest) callsCache.delete(oldest);
  }
  callsCache.set(cacheKey, map);
}

const COMPACT_FMT = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

function fmtCount(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (Math.abs(n) >= 10_000) return COMPACT_FMT.format(n);
  return Math.round(n).toLocaleString();
}

const FLAG_ABBREV: Record<string, string> = {
  cross_talk: "XT",
  chimera: "CH",
  stutter: "ST",
  matches_plate_sample: "PM",
  neg_control: "NC",
  low_confidence: "LC",
  single_read_site: "SR",
};

function shortFlagCode(flag: string): string {
  return FLAG_ABBREV[flag] ?? flag.slice(0, 3).toUpperCase();
}

function MiddleTruncate({ text }: { text: string }) {
  if (text.length <= 26) return <span>{text}</span>;
  const tailLen = 11;
  const head = text.slice(0, text.length - tailLen);
  const tail = text.slice(text.length - tailLen);
  return (
    <span className="mid-trunc">
      <span className="mid-trunc-head">{head}</span>
      <span className="mid-trunc-tail">{tail}</span>
    </span>
  );
}

interface OptionalCols {
  plateWell: boolean;
  genomes: boolean;
  moi: boolean;
  density: boolean;
}

const COLS_STORAGE_KEY = "twain-samples-cols-v1";
const PLOTS_STORAGE_KEY = "twain-samples-plots-open-v1";

function loadOptionalCols(): OptionalCols {
  const defaults: OptionalCols = { plateWell: true, genomes: true, moi: true, density: true };
  if (typeof localStorage === "undefined") return defaults;
  try {
    const raw = localStorage.getItem(COLS_STORAGE_KEY);
    if (!raw) return defaults;
    return { ...defaults, ...(JSON.parse(raw) as Partial<OptionalCols>) };
  } catch {
    return defaults;
  }
}

interface SamplesTableProps {
  run: RunRecord;
  qc: RunQcSummary;
  thresholds?: QcThresholds;
  query: string;
  onQueryChange: (q: string) => void;
  filter: SampleFilterPreset;
  onFilterChange: (f: SampleFilterPreset) => void;
  brushedSamples: Set<string>;
  onChangeBrush: (next: Set<string>) => void;
  onCommitBrush?: (final: Set<string>) => void;
  onSelectPoint?: (sample: string) => void;
  expandedSample: string | null;
  onExpandedSampleChange: (sample: string | null) => void;
  onJumpToLocus: (locus: string) => void;
  onExportSamples: (rows: SampleQcRow[], label?: string) => void;
}

type SortKey =
  | "sample"
  | "plateWell"
  | "status"
  | "mergedPairs"
  | "mergeRate"
  | "lociCalled"
  | "medianDepth"
  | "genomes"
  | "moi"
  | "density"
  | "flagCount";

function statusSeverity(s: SampleQcRow): number {
  switch (s.status) {
    case "neg-fail":
      return 0;
    case "fail":
      return 1;
    case "pos-warn":
      return 2;
    case "warn":
      return 3;
    case "pass":
      return 4;
    case "pos-ok":
      return 5;
    case "neg-ok":
      return 6;
  }
}

export function SamplesTable({
  run,
  qc,
  thresholds = DEFAULT_QC_THRESHOLDS,
  query,
  onQueryChange,
  filter,
  onFilterChange,
  brushedSamples,
  onChangeBrush,
  onCommitBrush,
  onSelectPoint,
  expandedSample,
  onExpandedSampleChange,
  onJumpToLocus,
  onExportSamples,
}: SamplesTableProps) {
  const [plateFilter, setPlateFilter] = useState<string>("all");
  const [sortKey, setSortKey] = useState<SortKey>("status");
  const [desc, setDesc] = useState(false);
  const [densityMode, setDensityMode] = useState<"compact" | "comfortable">(() =>
    qc.samples.length > 96 ? "compact" : "comfortable"
  );
  const [optCols, setOptCols] = useState<OptionalCols>(loadOptionalCols);
  const [colsOpen, setColsOpen] = useState(false);
  const colsRef = useRef<HTMLDivElement>(null);

  const [showPlots, setShowPlots] = useState<boolean>(() => {
    if (brushedSamples.size > 0) return true;
    try {
      return localStorage.getItem(PLOTS_STORAGE_KEY) === "true";
    } catch {
      return false;
    }
  });
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [sampleCalls, setSampleCalls] = useState<ParsedCallEntry[] | null>(null);
  const [loadingCalls, setLoadingCalls] = useState(false);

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

  useEffect(() => {
    try {
      localStorage.setItem(COLS_STORAGE_KEY, JSON.stringify(optCols));
    } catch {
      // ignore
    }
  }, [optCols]);

  useEffect(() => {
    if (!colsOpen) return;
    const onClick = (e: MouseEvent) => {
      if (!colsRef.current?.contains(e.target as Node)) setColsOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [colsOpen]);

  const sampleAxes = useMemo(() => buildSampleAxes(thresholds), [thresholds]);

  const plates = useMemo(() => {
    const names = [...new Set(qc.samples.filter((s) => s.plate).map((s) => s.plate!))];
    return names.sort(naturalCompare);
  }, [qc.samples]);

  const hasWells = useMemo(() => qc.samples.some((s) => Boolean(s.well)), [qc.samples]);
  const hasUnmapped = useMemo(
    () => hasWells && qc.samples.some((s) => !s.well),
    [hasWells, qc.samples]
  );
  const hasDensities = useMemo(
    () => qc.samples.some((s) => typeof s.density === "number" && Number.isFinite(s.density)),
    [qc.samples]
  );
  const poolDropoutCount = useMemo(
    () => qc.samples.filter((s) => (s.poolDropouts?.length ?? 0) > 0).length,
    [qc.samples]
  );
  const reviewCount = useMemo(
    () =>
      qc.samples.filter(
        (s) =>
          s.status === "fail" ||
          s.status === "warn" ||
          s.status === "neg-fail" ||
          s.status === "pos-warn"
      ).length,
    [qc.samples]
  );

  // Load calls for selected sample (instant once calls.tsv is cached)
  useEffect(() => {
    let cancelled = false;
    if (!expandedSample) {
      setSampleCalls(null);
      return;
    }
    const cacheKey = `${run.id}:${run.updatedAt}`;
    const cached = getCachedCallsMap(cacheKey);
    if (cached) {
      const entries = [...(cached.get(expandedSample) ?? [])].sort(
        (a, b) => b.flags.length - a.flags.length || b.reads - a.reads
      );
      setSampleCalls(entries);
      setLoadingCalls(false);
      return;
    }

    const callsOut = run.outputs.find((o) => o.fileName === "calls.tsv");
    if (!callsOut) {
      setSampleCalls([]);
      return;
    }
    setLoadingCalls(true);
    setSampleCalls(null);
    readRunOutputText(run.id, callsOut.opfsKey)
      .then((text) => {
        const parsed = parseCallsBySample(text);
        setCachedCallsMap(cacheKey, parsed);
        if (!cancelled) {
          const entries = [...(parsed.get(expandedSample) ?? [])].sort(
            (a, b) => b.flags.length - a.flags.length || b.reads - a.reads
          );
          setSampleCalls(entries);
        }
      })
      .catch(() => {
        if (!cancelled) setSampleCalls([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingCalls(false);
      });
    return () => {
      cancelled = true;
    };
  }, [expandedSample, run.id, run.updatedAt, run.outputs]);

  const handleSort = (key: SortKey) => {
    if (sortKey === key) setDesc((d) => !d);
    else {
      setSortKey(key);
      setDesc(key !== "sample" && key !== "plateWell" && key !== "status");
    }
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = qc.samples.filter((s) => {
      if (brushedSamples.size > 0 && !brushedSamples.has(s.sample)) return false;
      if (plateFilter !== "all" && (s.plate ?? "") !== plateFilter) return false;
      if (
        q &&
        !s.sample.toLowerCase().includes(q) &&
        !(s.well?.toLowerCase().includes(q)) &&
        !(s.plate?.toLowerCase().includes(q)) &&
        !(s.sequencingRun?.toLowerCase().includes(q)) &&
        !(s.chemistry?.toLowerCase().includes(q))
      ) {
        return false;
      }
      if (filter === "flagged") return s.flagCount > 0;
      if (filter === "controls") return s.role === "neg" || s.role === "pos";
      if (filter === "review") {
        return (
          s.status === "fail" ||
          s.status === "warn" ||
          s.status === "neg-fail" ||
          s.status === "pos-warn"
        );
      }
      if (filter === "pool-dropout") return (s.poolDropouts?.length ?? 0) > 0;
      if (filter === "unmapped") return !s.well;
      return true;
    });

    const mul = desc ? -1 : 1;
    return [...list].sort((a, b) => {
      switch (sortKey) {
        case "sample":
          return naturalCompare(a.sample, b.sample) * mul;
        case "plateWell": {
          const ap = `${a.plate ?? "zzz"} ${a.well ?? "zzz"}`;
          const bp = `${b.plate ?? "zzz"} ${b.well ?? "zzz"}`;
          return naturalCompare(ap, bp) * mul;
        }
        case "status":
          return (statusSeverity(a) - statusSeverity(b) || a.medianDepth - b.medianDepth) * mul;
        case "mergedPairs":
          return (a.mergedPairs - b.mergedPairs) * mul;
        case "mergeRate": {
          const ar = a.mergeRate ?? (a.inputPairs > 0 ? a.mergedPairs / a.inputPairs : 0);
          const br = b.mergeRate ?? (b.inputPairs > 0 ? b.mergedPairs / b.inputPairs : 0);
          return (ar - br) * mul;
        }
        case "lociCalled":
          return (a.lociCalled - b.lociCalled) * mul;
        case "medianDepth":
          return (a.medianDepth - b.medianDepth) * mul;
        case "genomes":
          return (
            ((Number.isFinite(a.genomes) ? a.genomes : -1) -
              (Number.isFinite(b.genomes) ? b.genomes : -1)) *
            mul
          );
        case "moi":
          return (a.moi - b.moi) * mul;
        case "density":
          return ((a.density ?? -1) - (b.density ?? -1)) * mul;
        case "flagCount":
          return (a.flagCount - b.flagCount) * mul;
      }
    });
  }, [qc.samples, brushedSamples, plateFilter, query, filter, sortKey, desc]);

  // Keyboard ↑/↓ (or j/k) stepping when inspector is open, Esc to close
  const selectedIdx = useMemo(
    () => (expandedSample ? filtered.findIndex((s) => s.sample === expandedSample) : -1),
    [filtered, expandedSample]
  );
  const selectedSampleObj = useMemo(
    () => (expandedSample ? qc.samples.find((s) => s.sample === expandedSample) ?? null : null),
    [qc.samples, expandedSample]
  );

  useEffect(() => {
    if (!expandedSample) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "Escape") {
        onExpandedSampleChange(null);
      } else if ((e.key === "ArrowDown" || e.key === "j") && filtered.length > 0) {
        e.preventDefault();
        const nextIdx = selectedIdx >= 0 ? Math.min(filtered.length - 1, selectedIdx + 1) : 0;
        onExpandedSampleChange(filtered[nextIdx]!.sample);
      } else if ((e.key === "ArrowUp" || e.key === "k") && filtered.length > 0) {
        e.preventDefault();
        const prevIdx = selectedIdx > 0 ? selectedIdx - 1 : 0;
        onExpandedSampleChange(filtered[prevIdx]!.sample);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expandedSample, filtered, selectedIdx, onExpandedSampleChange]);

  const showPlateWell = hasWells && optCols.plateWell;
  const showGenomes = optCols.genomes;
  const showMoi = optCols.moi;
  const showDensity = hasDensities && optCols.density;

  const colCount =
    7 + (showPlateWell ? 1 : 0) + (showGenomes ? 1 : 0) + (showMoi ? 1 : 0) + (showDensity ? 1 : 0);

  const renderSortIcon = (k: SortKey) => (
    <span className={`sort-slot ${sortKey === k ? "on" : ""}`} aria-hidden="true">
      {sortKey === k ? (desc ? "↓" : "↑") : "↕"}
    </span>
  );

  return (
    <div className="table-workspace">
      {/* Compact Toolbar */}
      <div className="table-toolbar">
        <div className="toolbar-group">
          <input
            type="text"
            aria-label="Filter samples, wells, plates, or runs"
            placeholder="Filter sample, well, plate…"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            style={{ width: 205, padding: "5px 9px", fontSize: 12.5 }}
          />

          {plates.length > 1 && (
            <select
              aria-label="Filter by plate"
              value={plateFilter}
              onChange={(e) => setPlateFilter(e.target.value)}
              style={{ width: "auto", padding: "5px 8px", fontSize: 12 }}
            >
              <option value="all">All plates ({plates.length})</option>
              {plates.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          )}

          <div className="seg" role="group" aria-label="Sample status filter">
            <button
              type="button"
              aria-pressed={filter === "all"}
              className={filter === "all" ? "active" : ""}
              onClick={() => onFilterChange("all")}
            >
              All ({qc.samples.length})
            </button>
            <button
              type="button"
              aria-pressed={filter === "review"}
              className={filter === "review" ? "active" : ""}
              onClick={() => onFilterChange("review")}
            >
              Review{reviewCount > 0 ? ` (${reviewCount})` : ""}
            </button>
            <button
              type="button"
              aria-pressed={filter === "flagged"}
              className={filter === "flagged" ? "active" : ""}
              onClick={() => onFilterChange("flagged")}
            >
              Flagged
            </button>
            <button
              type="button"
              aria-pressed={filter === "controls"}
              className={filter === "controls" ? "active" : ""}
              onClick={() => onFilterChange("controls")}
            >
              Controls
            </button>
            {poolDropoutCount > 0 && (
              <button
                type="button"
                aria-pressed={filter === "pool-dropout"}
                className={filter === "pool-dropout" ? "active" : ""}
                onClick={() => onFilterChange("pool-dropout")}
              >
                Pool drop ({poolDropoutCount})
              </button>
            )}
            {hasUnmapped && (
              <button
                type="button"
                aria-pressed={filter === "unmapped"}
                className={filter === "unmapped" ? "active" : ""}
                onClick={() => onFilterChange("unmapped")}
              >
                Unmapped
              </button>
            )}
          </div>
        </div>

        <div className="toolbar-group">
          <button
            type="button"
            className={`btn sm ${showPlots ? "primary" : ""}`}
            onClick={togglePlots}
            title="Show interactive pairwise scatter plots to brush and filter sample cohorts"
          >
            <ScatterChart size={13} /> {showPlots ? "Hide plots" : "Plots"}
          </button>

          <div style={{ position: "relative" }} ref={colsRef}>
            <button
              type="button"
              className="btn sm"
              onClick={() => setColsOpen((o) => !o)}
              title="Customize visible columns & row density"
            >
              <Columns3 size={13} /> View
            </button>
            {colsOpen && (
              <div className="popover" style={{ width: 210, gap: 8, padding: 10 }}>
                <div style={{ fontSize: 11, fontWeight: 650, color: "var(--fg-3)", textTransform: "uppercase" }}>
                  Row Density
                </div>
                <div className="seg" style={{ width: "100%" }}>
                  <button
                    type="button"
                    style={{ flex: 1 }}
                    className={densityMode === "compact" ? "active" : ""}
                    onClick={() => setDensityMode("compact")}
                  >
                    Compact
                  </button>
                  <button
                    type="button"
                    style={{ flex: 1 }}
                    className={densityMode === "comfortable" ? "active" : ""}
                    onClick={() => setDensityMode("comfortable")}
                  >
                    Normal
                  </button>
                </div>
                <div style={{ fontSize: 11, fontWeight: 650, color: "var(--fg-3)", textTransform: "uppercase", marginTop: 2 }}>
                  Optional Columns
                </div>
                {hasWells && (
                  <label className="col-check">
                    <input
                      type="checkbox"
                      checked={optCols.plateWell}
                      onChange={(e) => setOptCols((c) => ({ ...c, plateWell: e.target.checked }))}
                    />
                    Plate / Well
                  </label>
                )}
                <label className="col-check">
                  <input
                    type="checkbox"
                    checked={optCols.genomes}
                    onChange={(e) => setOptCols((c) => ({ ...c, genomes: e.target.checked }))}
                  />
                  Est. Genomes
                </label>
                <label className="col-check">
                  <input
                    type="checkbox"
                    checked={optCols.moi}
                    onChange={(e) => setOptCols((c) => ({ ...c, moi: e.target.checked }))}
                  />
                  MOI
                </label>
                {hasDensities && (
                  <label className="col-check">
                    <input
                      type="checkbox"
                      checked={optCols.density}
                      onChange={(e) => setOptCols((c) => ({ ...c, density: e.target.checked }))}
                    />
                    qPCR Density
                  </label>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            className="btn sm"
            disabled={filtered.length === 0}
            onClick={() => onExportSamples(filtered, "filtered")}
            title="Download visible rows as TSV"
          >
            <Download size={12} /> {filtered.length}
          </button>
        </div>
      </div>

      {/* Collapsible pairwise brush plot strip */}
      {showPlots && (
        <div className="card plot-strip">
          <PairwiseBrushPlot
            items={qc.samples}
            getId={(s) => s.sample}
            getLabel={(s) => s.sample}
            getSublabel={(s) => sampleStatusPill(s).label}
            getColor={samplePointColor}
            getShape={samplePointShape}
            axes={sampleAxes}
            defaultPairs={SAMPLE_DEFAULT_PAIRS}
            selectedIds={brushedSamples}
            onChangeSelection={onChangeBrush}
            onCommitSelection={onCommitBrush}
            onPointClick={(s) => {
              if (onSelectPoint) {
                onSelectPoint(s.sample);
              } else {
                onExpandedSampleChange(s.sample);
                onChangeBrush(new Set([s.sample]));
              }
            }}
            legend={SAMPLE_LEGEND}
            entityLabel="samples"
            compact
            renderSelectionSummary={(sel) => {
              const medD = Math.round(median(sel.map((s) => s.medianDepth)));
              const medL = Math.round(
                median(sel.map((s) => (s.lociTotal > 0 ? (s.lociCalled / s.lociTotal) * 100 : 0)))
              );
              return `Table filtered · Median ${medD.toLocaleString()}× · ${medL}% loci`;
            }}
            onExportSelected={(sel) => onExportSamples(sel, "brushed")}
          />
        </div>
      )}

      {!showPlots && brushedSamples.size > 0 && (
        <div className="brush-bar compact-bar">
          <span className="pill brand">Brushed {brushedSamples.size} samples</span>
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

      {/* Main full-height split region: single-scroll table + docked right Inspector */}
      <div className="data-region">
        <div className="table-wrap fill">
          <table className={`data-table ${densityMode}`}>
            <thead>
              <tr>
                <th className="sortable" onClick={() => handleSort("sample")}>
                  Sample{renderSortIcon("sample")}
                </th>
                {showPlateWell && (
                  <th className="sortable" onClick={() => handleSort("plateWell")}>
                    Well{renderSortIcon("plateWell")}
                  </th>
                )}
                <th className="sortable" onClick={() => handleSort("status")}>
                  Status{renderSortIcon("status")}
                </th>
                <th className="num sortable" onClick={() => handleSort("mergedPairs")}>
                  Pairs{renderSortIcon("mergedPairs")}
                </th>
                <th
                  className="num sortable"
                  onClick={() => handleSort("mergeRate")}
                  title="Merged pairs / total input read pairs"
                >
                  Merge %{renderSortIcon("mergeRate")}
                </th>
                <th className="num sortable" onClick={() => handleSort("lociCalled")}>
                  Loci{renderSortIcon("lociCalled")}
                </th>
                <th
                  className="num sortable"
                  onClick={() => handleSort("medianDepth")}
                  title="Median called-allele read depth across called loci"
                >
                  Depth{renderSortIcon("medianDepth")}
                </th>
                {showGenomes && (
                  <th
                    className="num sortable"
                    onClick={() => handleSort("genomes")}
                    title="Estimated template genomes input to PCR from read duplicate structure"
                  >
                    Genomes{renderSortIcon("genomes")}
                  </th>
                )}
                {showMoi && (
                  <th
                    className="num sortable"
                    onClick={() => handleSort("moi")}
                    title="2nd-highest clean (unflagged) allele count across called loci"
                  >
                    MOI{renderSortIcon("moi")}
                  </th>
                )}
                {showDensity && (
                  <th className="num sortable" onClick={() => handleSort("density")}>
                    Density{renderSortIcon("density")}
                  </th>
                )}
                <th className="sortable" onClick={() => handleSort("flagCount")}>
                  Flags{renderSortIcon("flagCount")}
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={colCount} style={{ textAlign: "center", color: "var(--fg-3)", padding: 28 }}>
                    No samples match the current filter.
                  </td>
                </tr>
              )}
              {filtered.map((s) => {
                const badge = sampleStatusPill(s);
                const isSelected = expandedSample === s.sample;
                const mRate = s.mergeRate ?? (s.inputPairs > 0 ? s.mergedPairs / s.inputPairs : 0);
                const lociPct = s.lociTotal > 0 ? Math.min(100, Math.round((s.lociCalled / s.lociTotal) * 100)) : 0;
                const barCls =
                  s.role === "neg"
                    ? s.status === "neg-fail"
                      ? "err"
                      : ""
                    : lociPct < thresholds.sampleFailLociPct
                      ? "err"
                      : lociPct < thresholds.samplePassLociPct
                        ? "warn"
                        : "";
                const sevCls =
                  s.status === "fail" || s.status === "neg-fail"
                    ? "sev-err"
                    : s.status === "warn" || s.status === "pos-warn"
                      ? "sev-warn"
                      : "";

                return (
                  <tr
                    key={s.sample}
                    className={`clickable ${isSelected ? "row-selected" : ""} ${sevCls}`}
                    tabIndex={0}
                    aria-selected={isSelected}
                    onClick={() => onExpandedSampleChange(isSelected ? null : s.sample)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onExpandedSampleChange(isSelected ? null : s.sample);
                      }
                    }}
                  >
                    <td className="sample-id-cell" title={s.sample}>
                      <div className="sample-id-inner">
                        <MiddleTruncate text={s.sample} />
                        <button
                          type="button"
                          className="row-copy-btn"
                          title="Copy sample ID"
                          aria-label={`Copy ${s.sample}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void navigator.clipboard?.writeText(s.sample);
                            setCopiedId(s.sample);
                            window.setTimeout(() => setCopiedId((prev) => (prev === s.sample ? null : prev)), 1200);
                          }}
                        >
                          {copiedId === s.sample ? <Check size={11} style={{ color: "var(--ok)" }} /> : <Copy size={11} />}
                        </button>
                      </div>
                    </td>
                    {showPlateWell && (
                      <td style={{ fontFamily: "var(--f-mono)", fontSize: 11.5, color: "var(--fg-2)" }}>
                        {s.well ? `${s.plate && plates.length > 1 ? `${s.plate} ` : ""}${s.well}` : "—"}
                      </td>
                    )}
                    <td>
                      <span className={`pill ${badge.cls}`} title={s.statusReason ?? badge.label}>
                        {badge.label}
                      </span>
                    </td>
                    <td
                      className="num"
                      title={
                        s.inputPairs > 0
                          ? `${s.mergedPairs.toLocaleString()} merged of ${s.inputPairs.toLocaleString()} input pairs`
                          : s.mergedPairs.toLocaleString()
                      }
                    >
                      {fmtCount(s.mergedPairs)}
                    </td>
                    <td
                      className="num"
                      style={{
                        color:
                          mRate > 0 && mRate < thresholds.sampleLowMergePct / 100
                            ? "var(--warn)"
                            : undefined,
                      }}
                    >
                      {s.inputPairs > 0 ? `${(mRate * 100).toFixed(1)}%` : "—"}
                    </td>
                    <td className="num" title={`${s.lociCalled} / ${s.lociTotal} loci (${lociPct}%)`}>
                      <span className="micro-bar-cell">
                        <span className="micro-bar">
                          <span className={`micro-bar-fill ${barCls}`} style={{ width: `${lociPct}%` }} />
                        </span>
                        <span className="micro-bar-val">{lociPct}%</span>
                      </span>
                    </td>
                    <td className="num" title={`${s.medianDepth.toLocaleString()}× median called depth`}>
                      {fmtCount(s.medianDepth)}×
                    </td>
                    {showGenomes && (
                      <td
                        className="num"
                        title={
                          s.genomes > 0 && Number.isFinite(s.genomes)
                            ? `${Math.round(s.genomes).toLocaleString()} estimated template genomes`
                            : undefined
                        }
                      >
                        {s.genomes > 0 && Number.isFinite(s.genomes) ? fmtCount(s.genomes) : "—"}
                      </td>
                    )}
                    {showMoi && <td className="num">{s.role === "neg" ? "—" : s.moi || "—"}</td>}
                    {showDensity && (
                      <td className="num">
                        {typeof s.density === "number" && Number.isFinite(s.density)
                          ? fmtCount(s.density)
                          : "—"}
                      </td>
                    )}
                    <td
                      title={
                        s.flagCount > 0
                          ? `${s.flagCount} flagged calls: ${s.flagTypes.join(", ")}`
                          : "No flagged calls"
                      }
                    >
                      {s.flagCount > 0 ? (
                        <span className="flag-badges">
                          <span className="flag-count">{s.flagCount}</span>
                          {s.flagTypes.slice(0, 3).map((ft) => (
                            <span key={ft} className="flag-code">
                              {shortFlagCode(ft)}
                            </span>
                          ))}
                          {s.flagTypes.length > 3 && (
                            <span className="flag-more">+{s.flagTypes.length - 3}</span>
                          )}
                        </span>
                      ) : (
                        <span style={{ color: "var(--fg-3)" }}>—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Docked right-hand Inspector (or slide-over drawer below 1280px) */}
        {selectedSampleObj && (
          <>
            <div
              className="inspector-backdrop"
              onClick={() => onExpandedSampleChange(null)}
              aria-hidden="true"
            />
            <SampleInspector
              sample={selectedSampleObj}
              calls={sampleCalls}
              loadingCalls={loadingCalls}
              thresholds={thresholds}
              positionLabel={
                selectedIdx >= 0 ? `${selectedIdx + 1} / ${filtered.length}` : undefined
              }
              onPrev={
                selectedIdx > 0
                  ? () => onExpandedSampleChange(filtered[selectedIdx - 1]!.sample)
                  : undefined
              }
              onNext={
                selectedIdx >= 0 && selectedIdx < filtered.length - 1
                  ? () => onExpandedSampleChange(filtered[selectedIdx + 1]!.sample)
                  : undefined
              }
              onClose={() => onExpandedSampleChange(null)}
              onJumpToLocus={onJumpToLocus}
            />
          </>
        )}
      </div>
    </div>
  );
}
