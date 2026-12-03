import type { AppRoute } from "../components/Sidebar";
import type { SampleFilterPreset } from "../types";

export type RunSubTab = "qc" | "samples" | "loci" | "processing";
export type LocusStatusFilter = "all" | "warn" | "low" | "species";
export type PlotDomainMode = "fit" | "full";

export interface PlotViewConfig {
  x?: string;
  y?: string;
  colorBy?: string;
  domainMode?: PlotDomainMode;
}

export interface RunViewState {
  tab: RunSubTab;
  sampleFilter: SampleFilterPreset;
  sampleQuery: string;
  expandedSample: string | null;
  brushedSamples: string[];
  samplePlot?: PlotViewConfig;
  locusQuery: string;
  locusPool: string;
  locusStatus: LocusStatusFilter;
  expandedLocus: string | null;
  brushedLoci: string[];
  locusPlot?: PlotViewConfig;
}

export interface AppUrlState {
  route: AppRoute;
  runView: RunViewState;
}

export const DEFAULT_RUN_VIEW: RunViewState = {
  tab: "qc",
  sampleFilter: "all",
  sampleQuery: "",
  expandedSample: null,
  brushedSamples: [],
  locusQuery: "",
  locusPool: "all",
  locusStatus: "all",
  expandedLocus: null,
  brushedLoci: [],
};

const VALID_TABS = new Set<RunSubTab>(["qc", "samples", "loci", "processing"]);

function parseTabParam(raw: string | null): RunSubTab {
  if (!raw) return "qc";
  if (raw === "dashboard") return "processing"; // backwards-compatible alias
  return VALID_TABS.has(raw as RunSubTab) ? (raw as RunSubTab) : "qc";
}

function plotConfigEquals(a?: PlotViewConfig, b?: PlotViewConfig): boolean {
  return (
    (a?.x ?? "") === (b?.x ?? "") &&
    (a?.y ?? "") === (b?.y ?? "") &&
    (a?.colorBy ?? "") === (b?.colorBy ?? "") &&
    (a?.domainMode ?? "fit") === (b?.domainMode ?? "fit")
  );
}

function normalizePlotConfig(c?: PlotViewConfig): PlotViewConfig | undefined {
  if (!c) return undefined;
  const out: PlotViewConfig = {};
  if (c.x) out.x = c.x;
  if (c.y) out.y = c.y;
  if (c.colorBy) out.colorBy = c.colorBy;
  if (c.domainMode === "full") out.domainMode = "full";
  return Object.keys(out).length > 0 ? out : undefined;
}
const VALID_SAMPLE_FILTERS = new Set<SampleFilterPreset>([
  "all",
  "review",
  "flagged",
  "controls",
  "pool-dropout",
  "unmapped",
]);
const VALID_LOCUS_STATUS = new Set<LocusStatusFilter>(["all", "warn", "low", "species"]);

function normalizeStringList(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((x): x is string => typeof x === "string" && x.length > 0);
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameParams(a?: Readonly<Record<string, string>>, b?: Readonly<Record<string, string>>): boolean {
  const ak = Object.keys(a ?? {});
  return ak.length === Object.keys(b ?? {}).length && ak.every((k) => b?.[k] === a?.[k]);
}

export function routeEquals(a: AppRoute, b: AppRoute): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "run" && b.kind === "run") return a.runId === b.runId;
  if (a.kind === "checkpoint" && b.kind === "checkpoint") return a.runId === b.runId;
  if (a.kind === "new-run" && b.kind === "new-run") return sameParams(a.params, b.params);
  return true;
}

export function runViewEquals(a: RunViewState, b: RunViewState): boolean {
  return (
    a.tab === b.tab &&
    a.sampleFilter === b.sampleFilter &&
    a.sampleQuery === b.sampleQuery &&
    a.expandedSample === b.expandedSample &&
    a.locusQuery === b.locusQuery &&
    a.locusPool === b.locusPool &&
    a.locusStatus === b.locusStatus &&
    a.expandedLocus === b.expandedLocus &&
    sameStringArray(a.brushedSamples, b.brushedSamples) &&
    sameStringArray(a.brushedLoci, b.brushedLoci) &&
    plotConfigEquals(a.samplePlot, b.samplePlot) &&
    plotConfigEquals(a.locusPlot, b.locusPlot)
  );
}

export function appStateEquals(a: AppUrlState, b: AppUrlState): boolean {
  if (!routeEquals(a.route, b.route)) return false;
  if (a.route.kind !== "run") return true;
  return runViewEquals(a.runView, b.runView);
}

export function serializeAppHash(state: AppUrlState): string {
  const { route, runView } = state;
  if (route.kind === "new-run") {
    const qs = new URLSearchParams(Object.entries(route.params ?? {})).toString();
    return qs ? `#/new?${qs}` : "#/new";
  }
  if (route.kind === "running") return "#/running";
  if (route.kind === "library") return "#/library";
  if (route.kind === "checkpoint") return `#/checkpoint/${encodeURIComponent(route.runId)}`;

  const base = `#/run/${encodeURIComponent(route.runId)}`;
  const params = new URLSearchParams();
  if (runView.tab !== "qc") params.set("tab", runView.tab);
  if (runView.sampleFilter !== "all") params.set("filter", runView.sampleFilter);
  if (runView.sampleQuery.trim()) params.set("sq", runView.sampleQuery);
  if (runView.expandedSample) params.set("sample", runView.expandedSample);
  if (runView.locusQuery.trim()) params.set("lq", runView.locusQuery);
  if (runView.locusPool !== "all") params.set("pool", runView.locusPool);
  if (runView.locusStatus !== "all") params.set("lstatus", runView.locusStatus);
  if (runView.expandedLocus) params.set("locus", runView.expandedLocus);
  if (runView.samplePlot?.x) params.set("spx", runView.samplePlot.x);
  if (runView.samplePlot?.y) params.set("spy", runView.samplePlot.y);
  if (runView.samplePlot?.colorBy) params.set("spc", runView.samplePlot.colorBy);
  if (runView.samplePlot?.domainMode === "full") params.set("spd", "full");
  if (runView.locusPlot?.x) params.set("lpx", runView.locusPlot.x);
  if (runView.locusPlot?.y) params.set("lpy", runView.locusPlot.y);
  if (runView.locusPlot?.colorBy) params.set("lpc", runView.locusPlot.colorBy);
  if (runView.locusPlot?.domainMode === "full") params.set("lpd", "full");
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

interface StoredHistoryPayload {
  twainNav?: true;
  brushedSamples?: string[];
  brushedLoci?: string[];
  depth?: number;
}

export function parseAppLocation(
  hash: string,
  historyState: unknown
): { state: AppUrlState; hasExplicitHash: boolean; depth: number } {
  const payload =
    historyState && typeof historyState === "object"
      ? (historyState as StoredHistoryPayload)
      : {};
  const depth = typeof payload.depth === "number" && payload.depth >= 0 ? payload.depth : 0;

  const cleaned = (hash || "").replace(/^#/, "");
  if (!cleaned || cleaned === "/") {
    return {
      state: { route: { kind: "new-run" }, runView: { ...DEFAULT_RUN_VIEW } },
      hasExplicitHash: false,
      depth,
    };
  }

  const qIdx = cleaned.indexOf("?");
  const path = qIdx >= 0 ? cleaned.slice(0, qIdx) : cleaned;
  const queryStr = qIdx >= 0 ? cleaned.slice(qIdx + 1) : "";
  const params = new URLSearchParams(queryStr);

  if (path === "/new") {
    const newRunParams = Object.fromEntries(params);
    return {
      state: {
        route: Object.keys(newRunParams).length > 0 ? { kind: "new-run", params: newRunParams } : { kind: "new-run" },
        runView: { ...DEFAULT_RUN_VIEW },
      },
      hasExplicitHash: true,
      depth,
    };
  }
  if (path === "/running") {
    return {
      state: { route: { kind: "running" }, runView: { ...DEFAULT_RUN_VIEW } },
      hasExplicitHash: true,
      depth,
    };
  }
  if (path === "/library") {
    return {
      state: { route: { kind: "library" }, runView: { ...DEFAULT_RUN_VIEW } },
      hasExplicitHash: true,
      depth,
    };
  }

  const checkpointMatch = /^\/checkpoint\/([^/]+)$/.exec(path);
  if (checkpointMatch) {
    let runId = checkpointMatch[1]!;
    try {
      runId = decodeURIComponent(runId);
    } catch {
      // keep raw
    }
    return {
      state: { route: { kind: "checkpoint", runId }, runView: { ...DEFAULT_RUN_VIEW } },
      hasExplicitHash: true,
      depth,
    };
  }

  const runMatch = /^\/run\/([^/]+)$/.exec(path);
  if (runMatch) {
    let runId = runMatch[1]!;
    try {
      runId = decodeURIComponent(runId);
    } catch {
      // keep raw
    }
    const rawTab = params.get("tab");
    const rawFilter = params.get("filter") as SampleFilterPreset | null;
    const rawLStatus = params.get("lstatus") as LocusStatusFilter | null;

    const samplePlot = normalizePlotConfig({
      x: params.get("spx") || undefined,
      y: params.get("spy") || undefined,
      colorBy: params.get("spc") || undefined,
      domainMode: params.get("spd") === "full" ? "full" : undefined,
    });
    const locusPlot = normalizePlotConfig({
      x: params.get("lpx") || undefined,
      y: params.get("lpy") || undefined,
      colorBy: params.get("lpc") || undefined,
      domainMode: params.get("lpd") === "full" ? "full" : undefined,
    });

    const runView: RunViewState = {
      tab: parseTabParam(rawTab),
      sampleFilter:
        rawFilter && VALID_SAMPLE_FILTERS.has(rawFilter) ? rawFilter : "all",
      sampleQuery: params.get("sq") ?? "",
      expandedSample: params.get("sample") || null,
      brushedSamples: normalizeStringList(payload.brushedSamples),
      ...(samplePlot ? { samplePlot } : {}),
      locusQuery: params.get("lq") ?? "",
      locusPool: params.get("pool") || "all",
      locusStatus: rawLStatus && VALID_LOCUS_STATUS.has(rawLStatus) ? rawLStatus : "all",
      expandedLocus: params.get("locus") || null,
      brushedLoci: normalizeStringList(payload.brushedLoci),
      ...(locusPlot ? { locusPlot } : {}),
    };

    return {
      state: { route: { kind: "run", runId }, runView },
      hasExplicitHash: true,
      depth,
    };
  }

  return {
    state: { route: { kind: "new-run" }, runView: { ...DEFAULT_RUN_VIEW } },
    hasExplicitHash: false,
    depth,
  };
}

export function syncBrowserHistory(
  state: AppUrlState,
  mode: "push" | "replace",
  nextDepth: number
): boolean {
  if (typeof window === "undefined" || !window.history) return false;
  const current = parseAppLocation(window.location.hash, window.history.state);
  const hash = serializeAppHash(state);
  const payload: StoredHistoryPayload = {
    twainNav: true,
    brushedSamples: state.route.kind === "run" ? state.runView.brushedSamples : [],
    brushedLoci: state.route.kind === "run" ? state.runView.brushedLoci : [],
    depth: nextDepth,
  };

  if (mode === "push" && current.hasExplicitHash && appStateEquals(current.state, state)) {
    return false;
  }

  if (mode === "push") {
    window.history.pushState(payload, "", hash);
  } else {
    window.history.replaceState(payload, "", hash);
  }
  return true;
}
