import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Columns3, Copy, Download, ScatterChart, X } from "lucide-react";
import {
  classifyRerunAction,
  findContamSourcesForSample,
  hasMeaningfulGenomes,
  median,
  naturalCompare,
  parseCallsBySample,
  type ParsedCallEntry,
} from "../lib/qc";
import { DEFAULT_QC_THRESHOLDS, type QcThresholds } from "../lib/qcThresholds";
import { buildSampleDisplayMap, shortSampleName } from "../lib/sampleNames";
import type { PlotViewConfig, SampleViewMode } from "../lib/urlState";
import { readRunOutputText } from "../storage/opfs";
import type {
  RerunAction,
  RunQcSummary,
  RunRecord,
  SampleFilterPreset,
  SampleMeta,
  SampleQcRow,
  SampleRole,
} from "../types";
import {
  POOL_COLOR_VARS,
  SAMPLE_PRESETS,
  buildSampleAxes,
  samplePointShape,
} from "./charts/scales";
import { ScatterExplorer, type ColorOption } from "./charts/ScatterExplorer";
import { buildSampleStatusColorOption, sampleStatusPill } from "./PlateQcCard";
import type { SampleResistanceSummary } from "../lib/resistance/matrix";
import { SampleInspector } from "./SelectionInspector";
import { SampleMetadataEditor } from "./SampleMetadataEditor";
import { resolverRegistry } from "../lib/remote/resolverRegistry";
import { buildIndexContext, flowcellOf } from "../lib/indexContext";
import { annotateContamSources, bestPlateMatch } from "../lib/qcIndexContext";
import { chemistrySourceLabel } from "../lib/ena/chemistry";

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
  damage: "DAM",
};

function shortFlagCode(flag: string): string {
  return FLAG_ABBREV[flag] ?? flag.slice(0, 3).toUpperCase();
}

interface OptionalCols {
  plateWell: boolean;
  genomes: boolean;
  moi: boolean;
  density: boolean;
}

const COLS_STORAGE_KEY = "twain-samples-cols-v2";
const PLOTS_STORAGE_KEY = "twain-samples-plots-open-v2";
const PLOT_HEIGHT_KEY = "twain-samples-plot-h-v1";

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

function loadOptionalCols(): OptionalCols {
  const defaults: OptionalCols = { plateWell: true, genomes: false, moi: false, density: true };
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
  /** Resistance card for the expanded sample (`undefined` hides it). */
  sampleResistance?: SampleResistanceSummary | "loading";
  onOpenResistance?: (sample: string) => void;
  onChangeBrush: (next: Set<string>) => void;
  onCommitBrush?: (final: Set<string>) => void;
  plotConfig?: PlotViewConfig;
  onChangePlotConfig?: (next: PlotViewConfig) => void;
  expandedSample: string | null;
  onExpandedSampleChange: (sample: string | null) => void;
  onJumpToLocus: (locus: string) => void;
  onExportSamples: (rows: SampleQcRow[], label?: string) => void;
  onExportRerunList?: (rows: SampleQcRow[]) => void;
  onChangeRole?: (sample: string, role: SampleRole) => void;
  sampleMode?: SampleViewMode;
  onSampleModeChange?: (mode: SampleViewMode) => void;
  onMetadataDirtyChange?: (dirty: boolean) => void;
  onSaveSampleMeta?: (mergedMeta: Record<string, SampleMeta>, changedCount: number) => void | Promise<void>;
  onImportPlateMap?: (file: File) => void;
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
  sampleResistance,
  onOpenResistance,
  onChangeBrush,
  onCommitBrush,
  plotConfig,
  onChangePlotConfig,
  expandedSample,
  onExpandedSampleChange,
  onJumpToLocus,
  onExportSamples,
  onExportRerunList,
  onChangeRole,
  sampleMode,
  onSampleModeChange,
  onMetadataDirtyChange,
  onSaveSampleMeta,
  onImportPlateMap,
}: SamplesTableProps) {
  const mode = sampleMode ?? "calls";
  const [plateFilter, setPlateFilter] = useState<string>("all");
  const [rerunBucket, setRerunBucket] = useState<RerunAction | "all">("all");
  const [sortKey, setSortKey] = useState<SortKey>("status");
  const [desc, setDesc] = useState(false);
  const [densityMode, setDensityMode] = useState<"compact" | "comfortable">(() =>
    qc.samples.length > 96 ? "compact" : "comfortable"
  );
  const [optCols, setOptCols] = useState<OptionalCols>(loadOptionalCols);
  const [colsOpen, setColsOpen] = useState(false);
  const colsRef = useRef<HTMLDivElement>(null);
  const tableBodyRef = useRef<HTMLTableSectionElement>(null);

  const displayMap = useMemo(
    () => buildSampleDisplayMap(qc.samples.map((s) => s.sample)),
    [qc.samples]
  );

  const [showPlots, setShowPlots] = useState<boolean>(() => {
    if (brushedSamples.size > 0) return true;
    try {
      const saved = localStorage.getItem(PLOTS_STORAGE_KEY);
      if (saved !== null) return saved === "true";
    } catch {
      // ignore
    }
    return qc.samples.length >= 3;
  });
  const [plotPaneHeight, setPlotPaneHeight] = useState<number>(loadPlotHeight);
  const [hoveredSample, setHoveredSample] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [sampleCalls, setSampleCalls] = useState<ParsedCallEntry[] | null>(null);
  const [callsMapTick, setCallsMapTick] = useState(0);
  const [loadingCalls, setLoadingCalls] = useState(false);

  useEffect(() => {
    if (filter !== "review" && filter !== "pool-dropout") {
      setRerunBucket("all");
    }
  }, [filter]);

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

  const sampleColorOptions: ColorOption<SampleQcRow>[] = useMemo(() => {
    const opts: ColorOption<SampleQcRow>[] = [buildSampleStatusColorOption()];
    if (plates.length > 1) {
      const plateIdx = new Map(plates.map((p, i) => [p, i]));
      opts.push({
        id: "plate",
        label: "Plate",
        getKey: (s) => s.plate || "Unmapped",
        getLabel: (k) => k,
        getColor: (k) =>
          k === "Unmapped"
            ? "var(--fg-3)"
            : POOL_COLOR_VARS[(plateIdx.get(k) ?? 0) % POOL_COLOR_VARS.length]!,
        getShape: samplePointShape,
        order: [...plates, "Unmapped"],
      });
    }
    return opts;
  }, [plates]);

  const hasWells = useMemo(() => qc.samples.some((s) => Boolean(s.well)), [qc.samples]);
  const hasUnmapped = useMemo(
    () => hasWells && qc.samples.some((s) => !s.well),
    [hasWells, qc.samples]
  );
  const hasDensities = useMemo(
    () => qc.samples.some((s) => typeof s.density === "number" && Number.isFinite(s.density)),
    [qc.samples]
  );
  const rerunCounts = useMemo(() => {
    const counts: Record<RerunAction, number> = {
      "re-prep": 0,
      "re-pool": 0,
      "pool-repeat": 0,
      "re-extract": 0,
      partial: 0,
    };
    let total = 0;
    for (const s of qc.samples) {
      const cls = classifyRerunAction(s, thresholds);
      if (cls) {
        counts[cls.action] += 1;
        total += 1;
      }
    }
    return { total, counts };
  }, [qc.samples, thresholds]);

  const controlsCount = useMemo(
    () => qc.samples.filter((s) => s.role === "neg" || s.role === "pos").length,
    [qc.samples]
  );

  const systemicPoolSet = useMemo(
    () => new Set((qc.systemicPoolDropouts ?? []).map((d) => d.pool)),
    [qc.systemicPoolDropouts]
  );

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
          setCallsMapTick((t) => t + 1);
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

  // Compute likely contamination sources when inspecting a contaminated negative control
  const contamSources = useMemo(() => {
    if (!expandedSample) return [];
    const target = qc.samples.find((s) => s.sample === expandedSample);
    if (!target || target.status !== "neg-fail") return [];
    const cached = getCachedCallsMap(`${run.id}:${run.updatedAt}`);
    if (!cached) return [];
    return findContamSourcesForSample(expandedSample, cached, qc.samples, 3);
  }, [expandedSample, qc.samples, run.id, run.updatedAt, callsMapTick]);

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
        const cls = classifyRerunAction(s, thresholds);
        if (!cls) return false;
        if (rerunBucket !== "all" && cls.action !== rerunBucket) return false;
        return true;
      }
      if (filter === "pool-dropout") return (s.poolDropouts?.length ?? 0) > 0;
      if (filter === "unmapped") return !s.well;
      return true;
    });

    const mul = desc ? -1 : 1;
    return [...list].sort((a, b) => {
      switch (sortKey) {
        case "sample":
          return naturalCompare(shortSampleName(displayMap, a.sample), shortSampleName(displayMap, b.sample)) * mul;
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
            ((hasMeaningfulGenomes(a) ? a.genomes : -1) -
              (hasMeaningfulGenomes(b) ? b.genomes : -1)) *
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
  }, [qc.samples, brushedSamples, plateFilter, query, filter, rerunBucket, thresholds, displayMap, sortKey, desc]);

  const selectedIdx = useMemo(
    () => (expandedSample ? filtered.findIndex((s) => s.sample === expandedSample) : -1),
    [filtered, expandedSample]
  );
  const selectedSampleObj = useMemo(
    () => (expandedSample ? qc.samples.find((s) => s.sample === expandedSample) ?? null : null),
    [qc.samples, expandedSample]
  );
  const indexContext = useMemo(
    () => buildIndexContext(run.sampleMeta, flowcellOf(run.demuxSummaries)),
    [run.sampleMeta, run.demuxSummaries]
  );

  const selectedInputSource = useMemo(
    () => (expandedSample ? run.inputSources?.find((s) => s.sample === expandedSample) : undefined),
    [run.inputSources, expandedSample]
  );

  // Scroll the selected row into view when it's chosen from the plot or keyboard
  useEffect(() => {
    if (!expandedSample || !tableBodyRef.current) return;
    const row = tableBodyRef.current.querySelector<HTMLTableRowElement>(
      `tr[data-sample="${CSS.escape(expandedSample)}"]`
    );
    row?.scrollIntoView({ block: "nearest" });
  }, [expandedSample]);

  // Keyboard ↑/↓ (or j/k) stepping when the inspector is open, Esc to close
  useEffect(() => {
    if (!expandedSample || mode === "metadata") return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "Escape") {
        e.preventDefault();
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
  }, [expandedSample, filtered, selectedIdx, onExpandedSampleChange, mode]);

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

  if (mode === "metadata") {
    return (
      <SampleMetadataEditor
        run={run}
        qc={qc}
        displayMap={displayMap}
        brushedSamples={brushedSamples}
        query={query}
        onQueryChange={onQueryChange}
        onSwitchToCalls={onSampleModeChange ? () => onSampleModeChange("calls") : undefined}
        onDirtyChange={onMetadataDirtyChange}
        onSave={onSaveSampleMeta}
        onImportPlateMap={onImportPlateMap}
      />
    );
  }

  return (
    <div className="table-workspace">
      <div className="table-toolbar">
        <div className="toolbar-group">
          {onSampleModeChange && (
            <div className="seg" role="group" aria-label="Samples workspace view">
              <button
                type="button"
                className="active"
                aria-pressed={true}
                onClick={() => onSampleModeChange("calls")}
              >
                Calls
              </button>
              <button
                type="button"
                aria-pressed={false}
                onClick={() => onSampleModeChange("metadata")}
              >
                Metadata &amp; Roles
              </button>
            </div>
          )}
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
              aria-pressed={filter === "review" || filter === "pool-dropout"}
              className={filter === "review" || filter === "pool-dropout" ? "active" : ""}
              onClick={() => onFilterChange("review")}
            >
              Re-run{rerunCounts.total > 0 ? ` (${rerunCounts.total})` : ""}
            </button>
            <button
              type="button"
              aria-pressed={filter === "controls"}
              className={filter === "controls" ? "active" : ""}
              onClick={() => onFilterChange("controls")}
            >
              Controls{controlsCount > 0 ? ` (${controlsCount})` : ""}
            </button>
            <button
              type="button"
              aria-pressed={filter === "flagged"}
              className={filter === "flagged" ? "active" : ""}
              onClick={() => onFilterChange("flagged")}
            >
              Flagged
            </button>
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

      {/* Main full-height split region: [Plot Explorer + Table] on left, full-height Inspector on right */}
      <div className="data-region">
        <div className="data-left">
          {showPlots && (
            <>
              <div className="card explorer-pane" style={{ height: plotPaneHeight }}>
                <ScatterExplorer
                  items={qc.samples}
                  getId={(s) => s.sample}
                  getLabel={(s) => shortSampleName(displayMap, s.sample)}
                  getTooltipMeta={(s) => {
                    const p = sampleStatusPill(s);
                    return {
                      statusLabel: p.label,
                      statusCls: p.cls,
                      reason: s.statusReason,
                      extras: [
                        ...(s.well ? [{ label: "Well", value: s.well }] : []),
                        { label: "Loci", value: `${s.lociCalled} / ${s.lociTotal}` },
                      ],
                    };
                  }}
                  axes={sampleAxes}
                  presets={SAMPLE_PRESETS}
                  colorOptions={sampleColorOptions}
                  plotConfig={plotConfig}
                  onChangePlotConfig={onChangePlotConfig}
                  selectedIds={brushedSamples}
                  onChangeSelection={onChangeBrush}
                  onCommitSelection={onCommitBrush}
                  focusedId={expandedSample}
                  onFocusItem={(s) => onExpandedSampleChange(s.sample)}
                  hoveredId={hoveredSample}
                  onHoverItem={setHoveredSample}
                  entityLabel="samples"
                  variant="explorer"
                  renderSelectionSummary={(sel) => {
                    const medD = Math.round(median(sel.map((s) => s.medianDepth)));
                    const medL = Math.round(
                      median(sel.map((s) => (s.lociTotal > 0 ? (s.lociCalled / s.lociTotal) * 100 : 0)))
                    );
                    return `Med ${medD.toLocaleString()}× · ${medL}% loci`;
                  }}
                  onExportSelected={(sel) => onExportSamples(sel, "brushed")}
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

          {!showPlots && brushedSamples.size > 0 && (
            <div className="brush-bar compact-bar">
              <span className="pill brand">Selected {brushedSamples.size} samples</span>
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

          {/* Contextual Re-run Pick List bar when filtering Re-run candidates */}
          {(filter === "review" || filter === "pool-dropout") && rerunCounts.total > 0 && (
            <div className="workflow-strip">
              <div className="workflow-strip-left">
                <button
                  type="button"
                  className={`wf-chip ${rerunBucket === "all" && filter === "review" ? "active" : ""}`}
                  onClick={() => {
                    setRerunBucket("all");
                    if (filter !== "review") onFilterChange("review");
                  }}
                >
                  All ({rerunCounts.total})
                </button>
                {rerunCounts.counts["re-prep"] > 0 && (
                  <button
                    type="button"
                    className={`wf-chip ${rerunBucket === "re-prep" ? "active" : ""}`}
                    onClick={() => {
                      if (filter !== "review") onFilterChange("review");
                      setRerunBucket((b) => (b === "re-prep" ? "all" : "re-prep"));
                    }}
                  >
                    Re-prep ({rerunCounts.counts["re-prep"]})
                  </button>
                )}
                {rerunCounts.counts["re-pool"] > 0 && (
                  <button
                    type="button"
                    className={`wf-chip ${rerunBucket === "re-pool" ? "active" : ""}`}
                    onClick={() => {
                      if (filter !== "review") onFilterChange("review");
                      setRerunBucket((b) => (b === "re-pool" ? "all" : "re-pool"));
                    }}
                  >
                    Re-pool ({rerunCounts.counts["re-pool"]})
                  </button>
                )}
                {rerunCounts.counts["pool-repeat"] > 0 && (
                  <button
                    type="button"
                    className={`wf-chip ${rerunBucket === "pool-repeat" || filter === "pool-dropout" ? "active" : ""}`}
                    onClick={() => {
                      if (filter !== "review") onFilterChange("review");
                      setRerunBucket((b) => (b === "pool-repeat" ? "all" : "pool-repeat"));
                    }}
                  >
                    Pool repeat ({rerunCounts.counts["pool-repeat"]})
                  </button>
                )}
                {rerunCounts.counts.partial > 0 && (
                  <button
                    type="button"
                    className={`wf-chip ${rerunBucket === "partial" ? "active" : ""}`}
                    onClick={() => {
                      if (filter !== "review") onFilterChange("review");
                      setRerunBucket((b) => (b === "partial" ? "all" : "partial"));
                    }}
                  >
                    Partial ({rerunCounts.counts.partial})
                  </button>
                )}
                {rerunCounts.counts["re-extract"] > 0 && (
                  <button
                    type="button"
                    className={`wf-chip ${rerunBucket === "re-extract" ? "active" : ""}`}
                    onClick={() => {
                      if (filter !== "review") onFilterChange("review");
                      setRerunBucket((b) => (b === "re-extract" ? "all" : "re-extract"));
                    }}
                  >
                    Contam ({rerunCounts.counts["re-extract"]})
                  </button>
                )}
              </div>
              <button
                type="button"
                className="btn sm primary"
                disabled={filtered.length === 0}
                onClick={() =>
                  onExportRerunList ? onExportRerunList(filtered) : onExportSamples(filtered, "rerun_list")
                }
              >
                <Download size={12} /> Export Re-run List ({filtered.length})
              </button>
            </div>
          )}

          {/* Contextual Controls Triage strip */}
          {filter === "controls" && controlsCount > 0 && (
            <div className="workflow-strip">
              <div className="workflow-strip-left" style={{ fontSize: 12, color: "var(--fg-2)" }}>
                <span>
                  {qc.negClean}/{qc.negTotal} negative controls clean
                  {qc.posTotal > 0 ? ` · ${qc.posOk}/${qc.posTotal} positive controls OK` : ""}
                </span>
                <span style={{ color: "var(--fg-3)" }}>·</span>
                <span style={{ color: "var(--fg-3)" }}>
                  Click a contaminated negative to inspect matching source samples, or re-assign role in the Inspector.
                </span>
              </div>
            </div>
          )}

          <div className="table-wrap fill">
          <table className={`data-table ${densityMode}`}>
            <thead>
              <tr>
                <th
                  className="sortable"
                  onClick={() => handleSort("sample")}
                  title={
                    displayMap.strippedSummary
                      ? `Shared prefix hidden: ${displayMap.strippedSummary}`
                      : undefined
                  }
                >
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
            <tbody ref={tableBodyRef}>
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
                const lociFrac = s.lociTotal > 0 ? s.lociCalled / s.lociTotal : 0;
                const lociPct =
                  lociFrac < thresholds.samplePassLociPct / 100
                    ? Math.floor(lociFrac * 100)
                    : Math.min(100, Math.round(lociFrac * 100));
                const shortName = shortSampleName(displayMap, s.sample);
                // Single-encode status: only true anomalies (contamination) get loud pills;
                // systemic pool dropouts and routine failures render quietly.
                const isSystemicPoolDrop =
                  s.status === "warn" &&
                  Boolean(s.poolDropouts?.length) &&
                  s.poolDropouts!.every((p) => systemicPoolSet.has(p));
                const isHighSeverityPill =
                  s.status === "neg-fail" || (s.severeFlagCount ?? 0) > 0;
                const statusToneCls =
                  isHighSeverityPill
                    ? "pill err"
                    : s.status === "pass" || s.status === "pos-ok"
                      ? "status-txt ok"
                      : s.status === "neg-ok"
                        ? "status-txt muted"
                        : isSystemicPoolDrop
                          ? "status-txt muted"
                          : s.status === "fail"
                            ? "status-txt err"
                            : "status-txt warn";

                return (
                  <tr
                    key={s.sample}
                    data-sample={s.sample}
                    className={`clickable ${isSelected ? "row-selected" : ""} ${hoveredSample === s.sample ? "row-hovered" : ""}`}
                    tabIndex={0}
                    aria-selected={isSelected}
                    onMouseEnter={() => setHoveredSample(s.sample)}
                    onMouseLeave={() => setHoveredSample((prev) => (prev === s.sample ? null : prev))}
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
                        <span className="sample-id-text">{shortName}</span>
                        <button
                          type="button"
                          className="row-copy-btn"
                          title="Copy full sample ID"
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
                      <span className={statusToneCls} title={s.statusReason ?? badge.label}>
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
                          s.role !== "neg" &&
                          s.status === "pass" &&
                          mRate > 0 &&
                          mRate < thresholds.sampleLowMergePct / 100
                            ? "var(--warn)"
                            : undefined,
                      }}
                    >
                      {s.inputPairs > 0 ? `${(mRate * 100).toFixed(1)}%` : "—"}
                    </td>
                    <td className="num" title={`${s.lociCalled} / ${s.lociTotal} loci (${lociPct}%)`}>
                      <span className="micro-bar-cell">
                        <span className="micro-bar">
                          <span className="micro-bar-fill neutral" style={{ width: `${lociPct}%` }} />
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
                          hasMeaningfulGenomes(s)
                            ? `${Math.round(s.genomes).toLocaleString()} estimated template genomes`
                            : undefined
                        }
                      >
                        {hasMeaningfulGenomes(s) ? fmtCount(s.genomes) : "—"}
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
                          {s.flagTypes.slice(0, 2).map((ft) => (
                            <span key={ft} className="flag-code">
                              {shortFlagCode(ft)}
                            </span>
                          ))}
                          {s.flagTypes.length > 2 && (
                            <span className="flag-more">+{s.flagTypes.length - 2}</span>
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
        </div>

        {/* Docked full-height right-hand Inspector (spans both plot and table) */}
        {selectedSampleObj && (
          <>
            <div
              className="inspector-backdrop"
              onClick={() => onExpandedSampleChange(null)}
              aria-hidden="true"
            />
            <SampleInspector
              sample={selectedSampleObj}
              inputSource={selectedInputSource}
              inputSourceLinks={selectedInputSource ? resolverRegistry.presentInputSource(selectedInputSource) : []}
              indexInfo={indexContext.samples.get(selectedSampleObj.sample)}
              chemistrySource={chemistrySourceLabel({
                runChemistry: run.options.chemistry,
                inputSource: selectedInputSource,
              })}
              calls={sampleCalls}
              loadingCalls={loadingCalls}
              contamSources={annotateContamSources(indexContext, selectedSampleObj.sample, contamSources)}
              plateMatch={
                sampleCalls ? bestPlateMatch(indexContext, selectedSampleObj.sample, sampleCalls) : null
              }
              displayMap={displayMap}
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
              onInspectSample={(s) => onExpandedSampleChange(s)}
              onChangeRole={onChangeRole}
              resistance={sampleResistance}
              onOpenResistance={onOpenResistance}
            />
          </>
        )}
      </div>
    </div>
  );
}
