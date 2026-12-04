/**
 * Resistance workspace shell: Trust & Calling bar, Actionable Alerts strip, toolbar
 * (view switch, gene chips, search, Group by, View, Calling, Export), the active sub-view in
 * `.data-region`, and the docked inspector. Sub-views live in `./resistance/*`; analytics in
 * `lib/resistance/aggregate.ts`; the projected bundle comes from `useResistanceBundle`.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ChevronDown, Download, Pin, RefreshCw, Settings2, SlidersHorizontal, X } from "lucide-react";
import {
  classifyEmptyState,
  computeAlerts,
  computeAllelePrevalence,
  computeProfilePrevalence,
  drugGroupRank,
  panelHasResistanceMarkers,
  needsMarkerRefresh,
  resolveCohort,
  type AlertAction,
  type ResistanceEmptyState,
} from "../lib/resistance/aggregate";
import { buildControlsView } from "../lib/resistance/novelControls";
import { parseResSelection } from "../lib/resistance/selection";
import type { ResistanceBundleState } from "../lib/resistance/useResistanceBundle";
import {
  loadResistanceViewPrefs,
  saveResistanceViewPrefs,
  type ResistanceViewPrefs,
} from "../lib/resistance/viewPrefs";
import {
  COHORT_SCOPES,
  MARKER_CATEGORIES,
  RAW_RESISTANCE_PROFILE_ID,
  summarizeResistanceSettings,
  type CohortScope,
  type MarkerCategory,
  type MixedConvention,
  type ResistanceProfileStore,
  type ResolvedResistance,
} from "../lib/resistanceProfiles";
import { getStratifiableFields, type StratifiableField } from "../lib/sampleAttributes";
import type { SampleDisplayMap } from "../lib/sampleNames";
import type { ResistanceView, RunViewState } from "../lib/urlState";
import type { RunQcSummary, RunRecord, SampleMeta } from "../types";
import { ResistanceInspector } from "./ResistanceInspectors";
import { ResistanceProfilePopover, type ResistanceLiveCounts, type ResistanceProfileActions } from "./ResistanceProfilePopover";
import { HaplotypesView } from "./resistance/HaplotypesView";
import { MatrixView } from "./resistance/MatrixView";
import { NovelControlsView } from "./resistance/NovelControlsView";
import { OverviewView } from "./resistance/OverviewView";
import type { ResistanceViewProps } from "./resistance/types";

/** Toolbar `Export ▾` items synced 1:1 with the active Resistance profile & Export Studio. */
export type ResistanceExportKind =
  | "summary"
  | "prevalence"
  | "haplotypes"
  | "matrix"
  | "resmarker"
  | "resmarker_mhap"
  | "studio";

export interface ExtraResistanceExportItem {
  id: string;
  label: string;
  disabled?: boolean;
  title?: string;
  onClick: () => void;
}

export interface ResistanceTabProps {
  run: RunRecord;
  /** QC under the active QC profile (`reapplyQcThresholds`). */
  qc: RunQcSummary;
  qcProfileName: string;
  displayMap: SampleDisplayMap;
  viewState: RunViewState;
  onPatchView: (patch: Partial<RunViewState>, mode?: "push" | "replace" | "none") => void;
  resistance: ResolvedResistance;
  resistanceStore: ResistanceProfileStore;
  resistanceActions: ResistanceProfileActions;
  bundle: ResistanceBundleState;
  busy: boolean;
  reannotating: boolean;
  onReannotate: () => void;
  onInspectSample: (sample: string) => void;
  onJumpToLocus: (target: string) => void;
  onViewPools: () => void;
  /** Optional validated `Group by` field & candidates computed once by parent `RunDetailView`. */
  groupBy?: string | null;
  groupFields?: readonly StratifiableField[];
  /** Export menu handler; items without a handler are disabled. */
  onExport?: (kind: ResistanceExportKind) => void;
  exportKinds?: readonly ResistanceExportKind[];
  /** Optional extra export actions (e.g. `nf-core/plasmodiumdrugres` ZIP bundle). */
  extraExportItems?: readonly ExtraResistanceExportItem[];
}

const VIEWS: Array<[ResistanceView, string]> = [
  ["overview", "Overview"],
  ["matrix", "Matrix"],
  ["haplotypes", "Haplotypes"],
  ["novel", "Novel & Controls"],
];

const CONVENTION_SHORT: Record<MixedConvention, string> = {
  carrier: "Carrier prevalence",
  pure_only: "Pure-only prevalence",
  exclude_mixed: "Excl. mixed prevalence",
};

const COHORT_SCOPE_LABEL: Record<CohortScope, string> = {
  passing_clinical: "QC-passing clinical",
  pass_warn_clinical: "QC pass + warn clinical",
  all_clinical: "All clinical",
};

const EXPORT_SURVEILLANCE_ITEMS: Array<[ResistanceExportKind, string]> = [
  ["summary", "Per-sample summary (TSV)"],
  ["prevalence", "Allele prevalence (TSV)"],
  ["haplotypes", "Haplotypes & profiles (TSV)"],
  ["matrix", "Sample × marker matrix (TSV)"],
];

const EXPORT_MAD4HATTER_ITEMS: Array<[ResistanceExportKind, string]> = [
  ["resmarker", "MAD4HatTeR resmarker_table.txt"],
  ["resmarker_mhap", "MAD4HatTeR resmarker_microhaplotype_table.txt"],
];

const EMPTY_PREFS_VIEW: Record<ResistanceView, Array<[keyof ResistanceViewPrefs["overview"] | keyof ResistanceViewPrefs["matrix"], string]>> = {
  overview: [
    ["meanWsaf", "Mean WSAF (naive)"],
    ["monoclonal", "Monoclonal-only frequency (naive)"],
    ["medianDepth", "Median depth"],
    ["noCall", "No-call"],
    ["uncallable", "Uncallable (indel / FS)"],
    ["discordant", "Discordant"],
    ["targets", "Targets"],
  ],
  matrix: [
    ["keyMarkersOnly", "Key markers only"],
    ["showExcluded", "Show excluded samples"],
    ["showComposites", "Show composite profiles"],
  ],
  haplotypes: [],
  novel: [],
};

function EmptyState({ state, props, onAction }: { state: ResistanceEmptyState; props: ResistanceTabProps; onAction: (a: AlertAction | "clear-brush") => void }) {
  const { run, resistance, reannotating, busy } = props;
  switch (state.kind) {
    case "no_markers":
      return (
        <div className="card empty-state" role="status">
          <h3>No drug-resistance markers</h3>
          <p>{run.panel.label} has no drug-resistance marker loci, so there is nothing to call here.</p>
        </div>
      );
    case "no_aa_outputs":
      return (
        <div className="card empty-state" role="status">
          <h3>Resistance calls haven't been generated for this run</h3>
          <p>Annotate the run to translate amplicon calls into amino-acid calls at the curated resistance codons.</p>
          <button type="button" className="btn primary sm" disabled={busy || reannotating} onClick={props.onReannotate}>
            <RefreshCw size={12} className={reannotating ? "spin" : ""} /> {reannotating ? "Annotating…" : "Generate AA outputs"}
          </button>
        </div>
      );
    case "no_marker_rows":
      return (
        <div className="card empty-state" role="status">
          <h3>No resistance-marker targets amplified in this run</h3>
          <p>
            Panel pools: {run.panel.pools.join(", ") || run.panel.label}. Marker calls need a resistance pool (for example R1.2, R2.1 or M1.1) to
            amplify; this run produced no reads at any curated codon.
          </p>
          <button type="button" className="btn sm" onClick={props.onViewPools}>
            View pools in Loci ›
          </button>
        </div>
      );
    case "empty_cohort":
      return (
        <div className="card empty-state" role="status">
          <h3>No samples in the cohort</h3>
          <p>
            0 of {state.clinicalTotal} clinical samples are in scope ({COHORT_SCOPE_LABEL[resistance.settings.cohortScope]}) under the "
            {props.qcProfileName}" QC profile and the "{resistance.profile.name}" calling profile.
          </p>
          {resistance.settings.cohortScope !== "all_clinical" && state.clinicalTotal > 0 && (
            <button type="button" className="btn primary sm" onClick={() => onAction({ kind: "widen-cohort" })}>
              Widen to All clinical
            </button>
          )}
        </div>
      );
    case "empty_brush":
      return (
        <div className="card empty-state" role="status">
          <h3>No brushed samples in the cohort</h3>
          <p>None of the {state.brushSize} brushed samples are in the cohort.</p>
          <button type="button" className="btn primary sm" onClick={() => onAction("clear-brush")}>
            Clear brush
          </button>
        </div>
      );
    case "error":
      return (
        <div className="alert-banner err" role="alert" style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ flex: 1 }}>Resistance projection failed: {state.message}</span>
          <button type="button" className="btn sm" onClick={props.bundle.retry}>
            Retry
          </button>
        </div>
      );
    case "no_matches":
      return null;
  }
}

export function ResistanceTab(props: ResistanceTabProps) {
  const { run, qc, viewState, onPatchView, resistance, resistanceStore, resistanceActions, bundle, displayMap } = props;
  const settings = resistance.settings;
  const [popover, setPopover] = useState<null | { at: "chip" | "toolbar" | "cohort" }>(null);
  const [menu, setMenu] = useState<null | "view" | "export">(null);
  const [alertsExpanded, setAlertsExpanded] = useState(false);
  const [discordantOnly, setDiscordantOnly] = useState(false);
  const [refreshDismissed, setRefreshDismissed] = useState(false);
  const [prefs, setPrefs] = useState<ResistanceViewPrefs>(loadResistanceViewPrefs);
  const [visibleSelections, setVisibleSelections] = useState<readonly string[]>([]);

  useEffect(() => saveResistanceViewPrefs(prefs), [prefs]);

  const brushed = useMemo(() => new Set(viewState.brushedSamples), [viewState.brushedSamples]);
  const cohort = useMemo(
    () => resolveCohort({ samples: qc.samples, scope: settings.cohortScope, brushed }),
    [qc.samples, settings.cohortScope, brushed]
  );
  const cohortCounts = useMemo(() => {
    const out = {} as Record<CohortScope, number>;
    for (const scope of COHORT_SCOPES) out[scope] = resolveCohort({ samples: qc.samples, scope }).scoped.size;
    return out;
  }, [qc.samples]);

  const allCalls = bundle.calls;
  const categorySet = useMemo(() => new Set<string>(settings.categories), [settings.categories]);
  const calls = useMemo(() => allCalls.filter((c) => categorySet.has(c.category)), [allCalls, categorySet]);
  const prevalence = useMemo(
    () => computeAllelePrevalence(allCalls, { cohort: cohort.samples, convention: settings.mixedConvention, categories: settings.categories }),
    [allCalls, cohort.samples, settings.mixedConvention, settings.categories]
  );
  const profilePrevalence = useMemo(
    () => computeProfilePrevalence(bundle.bundle?.sample_profiles ?? [], cohort.samples, settings.profileDenominator),
    [bundle.bundle, cohort.samples, settings.profileDenominator]
  );
  const alerts = useMemo(
    () =>
      bundle.bundle
        ? computeAlerts({
            calls,
            prevalence,
            cohort: cohort.samples,
            controlValidations: bundle.bundle.control_validations,
            negativeLeaks: bundle.bundle.negative_control_leaks,
          })
        : [],
    [bundle.bundle, calls, prevalence, cohort.samples]
  );

  const liveCounts: ResistanceLiveCounts = useMemo(() => {
    const perCat = new Map<string, Set<string>>();
    for (const c of allCalls) {
      const set = perCat.get(c.category) ?? new Set<string>();
      set.add(`${c.gene}:${c.aa_position}`);
      perCat.set(c.category, set);
    }
    const categories = {} as Record<MarkerCategory, number>;
    for (const cat of MARKER_CATEGORIES) categories[cat] = perCat.get(cat)?.size ?? 0;
    return { cohort: cohortCounts, categories };
  }, [allCalls, cohortCounts]);

  const genes = useMemo(() => {
    const rank = new Map<string, number>();
    for (const c of calls) {
      const r = drugGroupRank(c.group);
      if (!rank.has(c.gene) || r < rank.get(c.gene)!) rank.set(c.gene, r);
    }
    return [...rank.entries()].sort(([a, ra], [b, rb]) => ra - rb || a.localeCompare(b)).map(([g]) => g);
  }, [calls]);

  const sampleMeta: Readonly<Record<string, SampleMeta | undefined>> = run.sampleMeta;
  const computedGroupFields = useMemo(
    () =>
      props.groupFields ??
      getStratifiableFields([...cohort.scoped].map((s) => sampleMeta[s] ?? { sample: s })),
    [props.groupFields, cohort.scoped, sampleMeta]
  );
  const groupFields = computedGroupFields;
  const groupBy =
    props.groupBy !== undefined
      ? props.groupBy
      : viewState.resGroupBy && groupFields.some((f) => f.id === viewState.resGroupBy)
        ? viewState.resGroupBy
        : null;

  const hasAaCalls = run.outputs.some((o) => o.fileName === "aa_calls.tsv");
  const emptyState = classifyEmptyState({
    hasAaCalls,
    panelHasMarkers: panelHasResistanceMarkers(run.panel),
    status: bundle.status === "unavailable" ? "ready" : bundle.status,
    error: bundle.error,
    nCalls: allCalls.length,
    clinicalTotal: cohort.clinicalTotal,
    nScoped: cohort.scoped.size,
    brushSize: cohort.brushSize,
    nCohort: cohort.samples.size,
    // State 6 (filters match nothing) is shown inline by each view.
    nVisible: 1,
  });
  const replacesRegion = emptyState !== null && emptyState.state <= 3;

  const parsedSelection = useMemo(() => parseResSelection(viewState.resSelection), [viewState.resSelection]);
  const onSelect = useCallback((sel: string | null) => onPatchView({ resSelection: sel }, "push"), [onPatchView]);
  const onBrushSamples = useCallback(
    (samples: readonly string[], mode: "push" | "none" = "push") => onPatchView({ brushedSamples: [...samples] }, mode),
    [onPatchView]
  );
  const onSwitchView = useCallback((v: ResistanceView) => onPatchView({ resView: v }, "push"), [onPatchView]);
  const runAction = (a: AlertAction | "clear-brush") => {
    if (a === "clear-brush") return onBrushSamples([], "push");
    switch (a.kind) {
      case "view-controls":
        return onPatchView({ resView: "novel", resNovelMode: "controls" }, "push");
      case "view-gene":
        return onPatchView({ resView: "overview", resGene: a.gene }, "push");
      case "show-discordant":
        setDiscordantOnly(true);
        return onPatchView({ resView: "overview" }, "push");
      case "view-marker": {
        const [g, pos] = a.key.split(":");
        return onPatchView({ resView: "overview", resSelection: `marker:${g}:${pos}` }, "push");
      }
      case "widen-cohort":
        return resistanceActions.change({ scope: "run", runId: run.id }, { cohortScope: "all_clinical" });
    }
  };

  // Inspector keyboard navigation: Esc closes, ↑/↓ (k/j) step through visible rows.
  const selIdx = viewState.resSelection ? visibleSelections.indexOf(viewState.resSelection) : -1;
  useEffect(() => {
    if (!viewState.resSelection) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (popover || menu) return;
      if (typeof document !== "undefined" && document.querySelector('[role="dialog"]')) return;
      if (e.key === "Escape") onSelect(null);
      else if ((e.key === "ArrowDown" || e.key === "j") && selIdx >= 0 && selIdx < visibleSelections.length - 1) {
        e.preventDefault();
        onPatchView({ resSelection: visibleSelections[selIdx + 1]! }, "replace");
      } else if ((e.key === "ArrowUp" || e.key === "k") && selIdx > 0) {
        e.preventDefault();
        onPatchView({ resSelection: visibleSelections[selIdx - 1]! }, "replace");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [viewState.resSelection, visibleSelections, selIdx, popover, menu, onSelect, onPatchView]);

  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest?.(".res-menu-anchor")) setMenu(null);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menu]);

  const popoverEl = (at: "chip" | "toolbar" | "cohort", align: "left" | "right") =>
    popover?.at === at ? (
      <ResistanceProfilePopover
        store={resistanceStore}
        resolved={resistance}
        runId={run.id}
        actions={resistanceActions}
        counts={liveCounts}
        reprojecting={bundle.reprojecting}
        projectionMs={bundle.projectionMs}
        focusSection={at === "cohort" ? "cohort" : null}
        align={align}
        onOpenExportStudio={props.onExport ? () => props.onExport!("studio") : undefined}
        onClose={() => setPopover(null)}
      />
    ) : null;
  const togglePopover = (at: "chip" | "toolbar" | "cohort") => setPopover((p) => (p?.at === at ? null : { at }));

  // ---- Trust bar -----------------------------------------------------------
  // Share `buildControlsView` as the single source of truth with Novel & Controls so unknown-strain
  // or all-no-call controls never report `1/1 OK` in the Trust bar.
  const controls = useMemo(
    () =>
      bundle.bundle
        ? buildControlsView({
            qcSamples: qc.samples,
            sampleMeta,
            validations: bundle.bundle.control_validations,
            leaks: bundle.bundle.negative_control_leaks,
            calls: allCalls,
          }).summary
        : { posOk: 0, posTotal: 0, negOk: 0, negTotal: 0 },
    [qc.samples, sampleMeta, bundle.bundle, allCalls]
  );
  const controlsBad = controls.posOk < controls.posTotal || controls.negOk < controls.negTotal;
  const profileLabel = `${resistance.profile.name}${resistance.orphaned ? " (deleted · snapshot)" : resistance.modified ? " (modified)" : ""}`;
  const isRaw = resistance.profile.id === RAW_RESISTANCE_PROFILE_ID;
  const showTrustBar = !(emptyState && emptyState.state <= 2);

  const trustBar = showTrustBar && (
    <div className="res-trust-bar" role="region" aria-label="Trust and calling">
      <div className="res-trust-seg">
        <span className="res-pop-anchor">
          <button
            type="button"
            className="res-profile-chip"
            aria-expanded={popover?.at === "chip"}
            title={`${resistance.profile.description ?? resistance.profile.name}\nFingerprint ${resistance.fingerprint}${
              resistance.scope === "run" ? "\nPinned to this run" : ""
            }`}
            onClick={() => togglePopover("chip")}
          >
            {resistance.scope === "run" ? <Pin size={11} aria-label="Pinned to this run" /> : <Settings2 size={11} />}
            {profileLabel}
            <ChevronDown size={11} />
          </button>
          {popoverEl("chip", "left")}
        </span>
        {resistance.scope === "run" && <span style={{ fontSize: 11 }}>Pinned to this run</span>}
      </div>
      <span
        className="res-trust-seg summary"
        title={`${summarizeResistanceSettings(settings)} · #${resistance.fingerprint}`}
      >
        <span className="res-trust-summary-text">{summarizeResistanceSettings(settings)}</span>
        <span className="fp">#{resistance.fingerprint}</span>
      </span>
      <span className="res-pop-anchor">
        <button
          type="button"
          className="res-trust-seg"
          title={`Cohort: ${COHORT_SCOPE_LABEL[settings.cohortScope]} under QC profile "${props.qcProfileName}"`}
          onClick={() => togglePopover("cohort")}
        >
          Cohort{" "}
          <strong>
            {cohort.scoped.size} / {cohort.clinicalTotal}
          </strong>{" "}
          clinical
          {(cohort.excluded.warn > 0 || cohort.excluded.fail > 0) && (
            <span style={{ color: "var(--fg-3)" }}>
              ({[cohort.excluded.warn > 0 ? `${cohort.excluded.warn} warn` : "", cohort.excluded.fail > 0 ? `${cohort.excluded.fail} fail` : ""]
                .filter(Boolean)
                .join(", ")}{" "}
              excluded)
            </span>
          )}
        </button>
        {popoverEl("cohort", "left")}
      </span>
      <span className="res-trust-seg">{CONVENTION_SHORT[settings.mixedConvention]}</span>
      {(controls.posTotal > 0 || controls.negTotal > 0) && (
        <button
          type="button"
          className={`res-trust-seg ${controlsBad ? "err" : "ok"}`}
          title="Positive controls vs expected strain genotypes; negative controls checked for resistance-marker reads"
          onClick={() => runAction({ kind: "view-controls" })}
        >
          Controls{" "}
          {controls.posTotal > 0 && (
            <span>
              {controls.posOk === controls.posTotal ? "✓" : "✗"} {controls.posOk}/{controls.posTotal} pos
            </span>
          )}
          {controls.negTotal > 0 && (
            <span>
              {controls.negOk === controls.negTotal ? "✓" : "✗"} {controls.negOk}/{controls.negTotal} neg
            </span>
          )}
        </button>
      )}
      {cohort.brushSize > 0 && (
        <span className="res-trust-seg">
          <span className="pill brand">Scoped to {cohort.brushSize} brushed samples</span>
          <button type="button" className="btn ghost sm" style={{ padding: 2 }} aria-label="Clear brush" title="Clear brush" onClick={() => onBrushSamples([])}>
            <X size={12} />
          </button>
        </span>
      )}
      {isRaw && (
        <span className="res-trust-seg">
          <span className="pill warn">Raw profile, not for reporting</span>
        </span>
      )}
      <span className="res-trust-seg" style={{ marginLeft: "auto", color: "var(--fg-3)", fontSize: 11 }} aria-live="polite">
        {bundle.reprojecting ? "Re-projecting…" : bundle.projectionMs !== null ? `${Math.round(bundle.projectionMs)} ms` : bundle.status === "loading" ? "Projecting…" : ""}
      </span>
    </div>
  );

  // ---- Alerts strip ---------------------------------------------------------
  const shownAlerts = alertsExpanded ? alerts : alerts.slice(0, 3);
  const alertsStrip = !emptyState && bundle.status === "ready" && alerts.length > 0 && (
    <div className="res-alerts" role="region" aria-label="Alerts">
      {shownAlerts.map((a) => (
        <div key={a.id} className="res-alert">
          <span className={`reason-dot ${a.tone === "qc-err" ? "fail" : a.tone === "qc-warn" ? "warn" : a.tone}`} aria-hidden="true" />
          <span className="msg">{a.message}</span>
          <button type="button" className="btn sm" onClick={() => runAction(a.action)}>
            {a.actionLabel}
          </button>
        </div>
      ))}
      {alerts.length > 3 && (
        <button type="button" className="res-alert-more" onClick={() => setAlertsExpanded((x) => !x)}>
          {alertsExpanded ? "Show fewer" : `+${alerts.length - 3} more`}
        </button>
      )}
    </div>
  );

  const refreshBanner = !refreshDismissed && bundle.status === "ready" && allCalls.length > 0 && needsMarkerRefresh(bundle.markersSchemaVersion) && (
    <div className="res-refresh-banner" role="status">
      <span className="msg">
        This run was annotated before the curated marker update. Refresh to add crt piperaquine codons, coronin, ubp1, arps10 128 and full
        synonymous-call detection.
      </span>
      <button type="button" className="btn sm" disabled={props.busy || props.reannotating} onClick={props.onReannotate}>
        <RefreshCw size={12} /> {props.reannotating ? "Refreshing…" : "Refresh"}
      </button>
      <button type="button" className="btn ghost sm" style={{ padding: 3 }} aria-label="Dismiss" onClick={() => setRefreshDismissed(true)}>
        <X size={12} />
      </button>
    </div>
  );

  // ---- Toolbar --------------------------------------------------------------
  const view = viewState.resView;
  const viewPrefItems = EMPTY_PREFS_VIEW[view];
  const toolbar = !replacesRegion && (
    <div className="table-toolbar">
      <div className="toolbar-group">
        <div className="seg" role="group" aria-label="Resistance view">
          {VIEWS.map(([v, label]) => (
            <button key={v} type="button" className={view === v ? "active" : ""} aria-pressed={view === v} onClick={() => onSwitchView(v)}>
              {label}
            </button>
          ))}
        </div>
        {genes.length > 1 && (
          <div className="pool-chips" role="group" aria-label="Filter by gene">
            <button
              type="button"
              className={`pool-chip ${viewState.resGene === "all" ? "active" : ""}`}
              aria-pressed={viewState.resGene === "all"}
              onClick={() => onPatchView({ resGene: "all" }, "push")}
            >
              All
            </button>
            {genes.map((g) => {
              const active = viewState.resGene === g;
              return (
                <button
                  key={g}
                  type="button"
                  className={`pool-chip ${active ? "active" : ""}`}
                  aria-pressed={active}
                  onClick={() => onPatchView({ resGene: active ? "all" : g }, "push")}
                >
                  <span className="mono">{g}</span>
                </button>
              );
            })}
          </div>
        )}
        <input
          type="text"
          aria-label="Search gene, codon, allele or sample"
          placeholder="Search gene, codon, allele, sample…"
          value={viewState.resQuery}
          onChange={(e) => onPatchView({ resQuery: e.target.value }, "replace")}
          style={{ width: 210, padding: "5px 9px", fontSize: 12.5 }}
        />
        {discordantOnly && (
          <span className="pill warn">
            Discordant only{" "}
            <button type="button" className="btn ghost sm" style={{ padding: 0 }} aria-label="Show all markers" onClick={() => setDiscordantOnly(false)}>
              <X size={11} />
            </button>
          </span>
        )}
      </div>
      <div className="toolbar-group">
        <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, color: "var(--fg-2)" }}>
          Group by
          <select
            aria-label="Group by"
            value={groupBy ?? ""}
            onChange={(e) => onPatchView({ resGroupBy: e.target.value || null }, "push")}
            style={{ padding: "4px 6px", fontSize: 12 }}
            disabled={groupFields.length === 0}
            title={groupFields.length === 0 ? "No sample-sheet field has 2–30 distinct values in the cohort" : undefined}
          >
            <option value="">None</option>
            {groupFields.map((f) => (
              <option key={f.id} value={f.id}>
                {f.label} ({f.values.length})
              </option>
            ))}
          </select>
        </label>
        {viewPrefItems.length > 0 && (
          <span className="res-pop-anchor res-menu-anchor">
            <button type="button" className="btn sm" aria-expanded={menu === "view"} onClick={() => setMenu((m) => (m === "view" ? null : "view"))}>
              <SlidersHorizontal size={12} /> View <ChevronDown size={11} />
            </button>
            {menu === "view" && (
              <div className="res-menu" role="menu">
                {viewPrefItems.map(([key, label]) => {
                  const section = view === "matrix" ? "matrix" : "overview";
                  const checked = (prefs[section] as Record<string, boolean>)[key] ?? false;
                  return (
                    <label key={key}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => setPrefs((p) => ({ ...p, [section]: { ...p[section], [key]: e.target.checked } }))}
                      />
                      {label}
                    </label>
                  );
                })}
                {view === "overview" && (
                  <>
                    <div className="res-menu-sep" />
                    <label>
                      <input type="checkbox" checked={viewState.resExpandWt} onChange={(e) => onPatchView({ resExpandWt: e.target.checked }, "replace")} />
                      Expand all-wild-type codons
                    </label>
                  </>
                )}
              </div>
            )}
          </span>
        )}
        <span className="res-pop-anchor">
          <button type="button" className="btn sm" aria-expanded={popover?.at === "toolbar"} onClick={() => togglePopover("toolbar")}>
            <Settings2 size={12} /> Calling
          </button>
          {popoverEl("toolbar", "right")}
        </span>
        <span className="res-pop-anchor res-menu-anchor">
          <button type="button" className="btn sm" aria-expanded={menu === "export"} onClick={() => setMenu((m) => (m === "export" ? null : "export"))}>
            <Download size={12} /> Export <ChevronDown size={11} />
          </button>
          {menu === "export" && (
            <div className="res-menu" role="menu">
              {EXPORT_SURVEILLANCE_ITEMS.map(([kind, baseLabel]) => {
                const enabled = Boolean(props.onExport) && (props.exportKinds ?? []).includes(kind);
                const groupLabel = groupBy ? (groupBy.startsWith("attributes.") ? groupBy.slice("attributes.".length) : groupBy) : null;
                const label =
                  groupLabel && (kind === "prevalence" || kind === "haplotypes")
                    ? `${baseLabel.replace(" (TSV)", "")} by ${groupLabel} (TSV)`
                    : baseLabel;
                return (
                  <button
                    key={kind}
                    type="button"
                    role="menuitem"
                    disabled={!enabled}
                    onClick={() => {
                      setMenu(null);
                      props.onExport?.(kind);
                    }}
                  >
                    {label}
                  </button>
                );
              })}
              <div className="res-menu-sep" />
              {EXPORT_MAD4HATTER_ITEMS.map(([kind, label]) => {
                const enabled = Boolean(props.onExport) && (props.exportKinds ?? []).includes(kind);
                return (
                  <button
                    key={kind}
                    type="button"
                    role="menuitem"
                    disabled={!enabled}
                    onClick={() => {
                      setMenu(null);
                      props.onExport?.(kind);
                    }}
                  >
                    {label}
                  </button>
                );
              })}
              {props.extraExportItems && props.extraExportItems.length > 0 && (
                <>
                  <div className="res-menu-sep" />
                  {props.extraExportItems.map((item) => (
                    <span key={item.id} title={item.title} style={{ display: "block" }}>
                      <button
                        type="button"
                        role="menuitem"
                        disabled={item.disabled}
                        title={item.title}
                        style={{ width: "100%" }}
                        onClick={() => {
                          setMenu(null);
                          item.onClick();
                        }}
                      >
                        {item.label}
                      </button>
                    </span>
                  ))}
                </>
              )}
              <div className="res-menu-sep" />
              <button
                type="button"
                role="menuitem"
                disabled={!props.onExport || !(props.exportKinds ?? []).includes("studio")}
                onClick={() => {
                  setMenu(null);
                  props.onExport?.("studio");
                }}
              >
                Open in Export Studio…
              </button>
            </div>
          )}
        </span>
      </div>
    </div>
  );

  // ---- Data region ----------------------------------------------------------
  let content: ReactNode;
  if (emptyState) {
    content = <EmptyState state={emptyState} props={props} onAction={runAction} />;
  } else if (!bundle.bundle) {
    content = (
      <div className="card empty-state" role="status">
        <p>Projecting resistance calls…</p>
      </div>
    );
  } else {
    const viewProps: ResistanceViewProps = {
      run,
      bundle: bundle.bundle,
      calls,
      settings,
      cohort,
      prevalence,
      profilePrevalence,
      qcSamples: qc.samples,
      sampleMeta,
      displayMap,
      gene: viewState.resGene,
      query: viewState.resQuery,
      groupBy,
      expandWt: viewState.resExpandWt,
      hapMode: viewState.resHapMode,
      novelMode: viewState.resNovelMode,
      discordantOnly,
      prefs,
      onChangePrefs: setPrefs,
      brushedSamples: viewState.brushedSamples,
      selection: viewState.resSelection,
      parsedSelection,
      onSelect,
      onPatchView,
      onBrushSamples,
      onSwitchView,
      onVisibleSelectionsChange: setVisibleSelections,
    };
    content =
      view === "matrix" ? (
        <MatrixView {...viewProps} />
      ) : view === "haplotypes" ? (
        <HaplotypesView {...viewProps} />
      ) : view === "novel" ? (
        <NovelControlsView {...viewProps} />
      ) : (
        <OverviewView {...viewProps} />
      );
  }

  return (
    <div className="table-workspace">
      {trustBar}
      {alertsStrip}
      {refreshBanner}
      {toolbar}
      <div className="data-region">
        <div className="data-left">{content}</div>
        {parsedSelection && bundle.bundle && !replacesRegion && (
          <>
            <div className="inspector-backdrop" onClick={() => onSelect(null)} aria-hidden="true" />
            <ResistanceInspector
              run={run}
              bundle={bundle.bundle}
              calls={calls}
              settings={settings}
              cohort={cohort}
              prevalence={prevalence}
              profilePrevalence={profilePrevalence}
              displayMap={displayMap}
              qcSamples={qc.samples}
              selection={parsedSelection}
              positionLabel={selIdx >= 0 ? `${selIdx + 1} / ${visibleSelections.length}` : undefined}
              onPrev={selIdx > 0 ? () => onPatchView({ resSelection: visibleSelections[selIdx - 1]! }, "replace") : undefined}
              onNext={
                selIdx >= 0 && selIdx < visibleSelections.length - 1
                  ? () => onPatchView({ resSelection: visibleSelections[selIdx + 1]! }, "replace")
                  : undefined
              }
              onClose={() => onSelect(null)}
              onSelect={onSelect}
              onBrushSamples={onBrushSamples}
              onInspectSample={props.onInspectSample}
              onJumpToLocus={props.onJumpToLocus}
            />
          </>
        )}
      </div>
    </div>
  );
}
