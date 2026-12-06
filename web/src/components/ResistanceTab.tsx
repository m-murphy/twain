/**
 * Resistance workspace shell: Trust & Calling bar (the single Calling-profile entry point), a
 * compact Actionable Alerts strip, toolbar (Overview / Matrix / Haplotypes / Novel / Controls,
 * gene chips, search, Group by, View, Export), the active sub-view in `.data-region`, the docked
 * inspector (with an in-tab Back stack), and the Assign sample roles dialog. Sub-views live in `./resistance/*`; analytics in
 * `lib/resistance/aggregate.ts`; the projected bundle comes from `useResistanceBundle`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Download, Pin, RefreshCw, Settings2, SlidersHorizontal, Users, X } from "lucide-react";
import {
  classifyEmptyState,
  computeAlerts,
  computeAllelePrevalence,
  computeProfilePrevalence,
  detectSuspectedControls,
  drugGroupRank,
  panelHasResistanceMarkers,
  needsMarkerRefresh,
  resolveCohort,
  type AlertAction,
  type ResistanceEmptyState,
} from "../lib/resistance/aggregate";
import { buildControlsView } from "../lib/resistance/novelControls";
import { findSelectionIndex, formatResSelection, parseResSelection, type ResSelection } from "../lib/resistance/selection";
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
import { shortSampleName, type SampleDisplayMap } from "../lib/sampleNames";
import { effectiveResView, type ResistanceView, type RunViewState } from "../lib/urlState";
import type { RunQcSummary, RunRecord, SampleMeta, SampleQcRow, SampleRole } from "../types";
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
  | "novel"
  | "controls"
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
  /** Persists bulk sample-role edits for this run (QC re-evaluates); absent = read-only roles. */
  onAssignSampleRoles?: (updates: Readonly<Record<string, SampleRole>>) => void;
  /** Jumps to Samples & Calls → Metadata & Roles editor (strains, plate/well, Group by fields). */
  onOpenMetadataEditor?: () => void;
}

const VIEWS: Array<[ResistanceView, string]> = [
  ["overview", "Overview"],
  ["matrix", "Matrix"],
  ["haplotypes", "Haplotypes"],
  ["novel", "Novel"],
  ["controls", "Controls"],
];

/** Views that apply gene / search / discordant filters and `Group by`. */
const FILTERED_VIEWS: ReadonlySet<ResistanceView> = new Set<ResistanceView>(["overview", "matrix", "haplotypes"]);

/** Overview columns that are naive (cohort-wide) and so only make sense ungrouped. */
const UNGROUPED_ONLY_PREFS: ReadonlySet<string> = new Set(["meanWsaf", "monoclonal"]);

type PopoverAt = "chip" | "cohort" | "convention";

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

const EXPORT_REVIEW_ITEMS: Array<[ResistanceExportKind, string]> = [
  ["novel", "Novel variants (TSV)"],
  ["controls", "Control validation (TSV)"],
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
  controls: [],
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

const ROLE_OPTIONS: Array<[SampleRole, string]> = [
  ["sample", "Clinical"],
  ["pos", "Positive control"],
  ["neg", "Negative control"],
];

/** Bulk sample-role editor: toggle any run sample between clinical, positive and negative control. */
function AssignRolesDialog({
  samples,
  displayMap,
  preselect,
  onSave,
  onClose,
  onOpenMetadataEditor,
}: {
  samples: readonly Pick<SampleQcRow, "sample" | "role">[];
  displayMap: SampleDisplayMap;
  /** Samples to start as positive controls (e.g. suspected lab controls), checked for bulk edits. */
  preselect: readonly string[];
  onSave: (updates: Record<string, SampleRole>) => void;
  onClose: () => void;
  onOpenMetadataEditor?: () => void;
}) {
  const current = useMemo(() => new Map(samples.map((s) => [s.sample, s.role])), [samples]);
  const [draft, setDraft] = useState<Record<string, SampleRole>>(() => {
    const out: Record<string, SampleRole> = {};
    for (const s of samples) out[s.sample] = s.role;
    for (const s of preselect) if (current.has(s) && out[s] === "sample") out[s] = "pos";
    return out;
  });
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set(preselect.filter((s) => current.has(s))));
  const [filter, setFilter] = useState("");
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  useEffect(() => {
    dialogRef.current?.querySelector<HTMLInputElement>("input[type=text]")?.focus();
  }, []);

  const q = filter.trim().toLowerCase();
  const shown = useMemo(
    () =>
      samples.filter((s) => !q || s.sample.toLowerCase().includes(q) || shortSampleName(displayMap, s.sample).toLowerCase().includes(q)),
    [samples, q, displayMap]
  );
  const changes = Object.entries(draft).filter(([s, r]) => current.get(s) !== r);
  const allShownChecked = shown.length > 0 && shown.every((s) => checked.has(s.sample));
  const setChecks = (ids: readonly string[], on: boolean) =>
    setChecked((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  const applyToChecked = (role: SampleRole) =>
    setDraft((d) => {
      const next = { ...d };
      for (const s of checked) next[s] = role;
      return next;
    });
  const counts = { sample: 0, pos: 0, neg: 0 } as Record<SampleRole, number>;
  for (const r of Object.values(draft)) counts[r] += 1;

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={dialogRef} className="modal-dialog" role="dialog" aria-modal="true" aria-label="Assign sample roles" style={{ maxWidth: 620 }}>
        <div className="modal-header">
          <div>
            <div style={{ fontWeight: 600, fontSize: 14.5 }}>Assign sample roles</div>
            <div style={{ fontSize: 12, color: "var(--fg-2)", marginTop: 3 }}>
              Controls never enter clinical prevalence. Positive controls with a known strain are validated against expected genotypes; negative
              controls are checked for resistance-marker reads.
            </div>
            {onOpenMetadataEditor && (
              <button
                type="button"
                className="btn ghost sm"
                style={{ marginTop: 4, paddingLeft: 0, color: "var(--brand)" }}
                onClick={() => {
                  onClose();
                  onOpenMetadataEditor();
                }}
              >
                Full metadata &amp; strain editor ›
              </button>
            )}
          </div>
          <button type="button" className="btn ghost sm" aria-label="Close" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
        <div className="modal-body" style={{ gap: 10 }}>
          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            <input
              type="text"
              aria-label="Filter samples"
              placeholder="Filter samples…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              style={{ flex: "1 1 160px", padding: "5px 9px", fontSize: 12.5 }}
            />
            <span style={{ fontSize: 12, color: "var(--fg-2)" }}>{checked.size} checked → set as</span>
            {ROLE_OPTIONS.map(([role, label]) => (
              <button key={role} type="button" className="btn sm" disabled={checked.size === 0} onClick={() => applyToChecked(role)}>
                {label}
              </button>
            ))}
          </div>
          <div className="table-wrap" style={{ maxHeight: "min(50vh, 420px)", overflow: "auto" }}>
            <table className="data-table compact" aria-label="Sample roles">
              <thead>
                <tr>
                  <th style={{ width: 28 }}>
                    <input
                      type="checkbox"
                      aria-label="Check all shown samples"
                      checked={allShownChecked}
                      onChange={(e) => setChecks(shown.map((s) => s.sample), e.target.checked)}
                    />
                  </th>
                  <th>Sample</th>
                  <th>Role</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((s) => {
                  const role = draft[s.sample] ?? s.role;
                  const changed = role !== s.role;
                  return (
                    <tr key={s.sample}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`Check ${s.sample}`}
                          checked={checked.has(s.sample)}
                          onChange={(e) => setChecks([s.sample], e.target.checked)}
                        />
                      </td>
                      <td className="mono" title={s.sample} style={{ fontWeight: changed ? 600 : undefined }}>
                        {shortSampleName(displayMap, s.sample)}
                      </td>
                      <td>
                        <select
                          aria-label={`Role of ${s.sample}`}
                          value={role}
                          onChange={(e) => setDraft((d) => ({ ...d, [s.sample]: e.target.value as SampleRole }))}
                          style={{ padding: "3px 6px", fontSize: 12 }}
                        >
                          {ROLE_OPTIONS.map(([r, label]) => (
                            <option key={r} value={r}>
                              {label}
                            </option>
                          ))}
                        </select>
                        {changed && <span className="pill brand" style={{ marginLeft: 6 }}>changed</span>}
                      </td>
                    </tr>
                  );
                })}
                {shown.length === 0 && (
                  <tr>
                    <td colSpan={3} style={{ color: "var(--fg-3)" }}>
                      No samples match "{filter}".
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
        <div className="modal-footer">
          <span style={{ fontSize: 12, color: "var(--fg-2)" }}>
            {counts.sample} clinical · {counts.pos} pos · {counts.neg} neg
            {changes.length > 0 ? ` · ${changes.length} change${changes.length === 1 ? "" : "s"}` : ""}
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={changes.length === 0}
              onClick={() => {
                onSave(Object.fromEntries(changes));
                onClose();
              }}
            >
              Save
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Short label for the inspector Back affordance. */
function selectionLabel(sel: ResSelection | null, displayMap: SampleDisplayMap): string {
  if (!sel) return "Back";
  switch (sel.kind) {
    case "marker":
      return `${sel.gene} ${sel.aaPosition}${sel.allele ? ` ${sel.allele}` : ""}`;
    case "cell":
      return `${shortSampleName(displayMap, sel.sample)} · ${sel.gene} ${sel.aaPosition}`;
    case "sample":
    case "control":
      return shortSampleName(displayMap, sel.sample);
    case "hap":
      return sel.focus ? `${sel.id} ${sel.focus}` : sel.id;
    case "novel":
      return `${sel.gene} ${sel.aaPosition}${sel.aa}`;
  }
}

/** `true` when an `rsel` of this kind still makes sense on `view` (otherwise it is cleared on switch). */
function selectionFitsView(sel: ResSelection | null, view: ResistanceView): boolean {
  if (!sel) return true;
  if (sel.kind === "novel") return view === "novel";
  if (sel.kind === "control") return view === "controls";
  if (sel.kind === "hap") return view !== "novel" && view !== "controls";
  return true;
}

export function ResistanceTab(props: ResistanceTabProps) {
  const { run, qc, viewState, onPatchView, resistance, resistanceStore, resistanceActions, bundle, displayMap } = props;
  const settings = resistance.settings;
  const [popover, setPopoverState] = useState<null | { at: PopoverAt }>(null);
  const [menu, setMenuState] = useState<null | "view" | "export">(null);
  const [alertsExpanded, setAlertsExpanded] = useState(false);
  const [assignRoles, setAssignRoles] = useState<null | { preselect: readonly string[] }>(null);
  const [refreshDismissed, setRefreshDismissed] = useState(false);
  const [prefs, setPrefs] = useState<ResistanceViewPrefs>(loadResistanceViewPrefs);
  const [visibleSelections, setVisibleSelections] = useState<readonly string[]>([]);
  /** In-tab inspector drill-down history (previous `rsel` values), for the inspector Back button. */
  const selectionHistoryRef = useRef<string[]>([]);
  const view = effectiveResView(viewState);
  const discordantOnly = viewState.resDiscordantOnly && FILTERED_VIEWS.has(view);

  // `menu` and `popover` are mutually exclusive.
  const setMenu = useCallback((next: null | "view" | "export" | ((m: null | "view" | "export") => null | "view" | "export")) => {
    setMenuState(next);
    setPopoverState(null);
  }, []);
  const setPopover = useCallback((next: null | { at: PopoverAt }) => {
    setPopoverState(next);
    if (next) setMenuState(null);
  }, []);

  useEffect(() => saveResistanceViewPrefs(prefs), [prefs]);
  useEffect(() => setMenuState(null), [view]);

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
  const suspectedControls = useMemo(() => detectSuspectedControls(qc.samples, cohort.samples), [qc.samples, cohort.samples]);
  const alerts = useMemo(
    () =>
      bundle.bundle
        ? computeAlerts({
            calls,
            prevalence,
            cohort: cohort.samples,
            controlValidations: bundle.bundle.control_validations,
            negativeLeaks: bundle.bundle.negative_control_leaks,
            suspectedControls,
          })
        : [],
    [bundle.bundle, calls, prevalence, cohort.samples, suspectedControls]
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
  const classified = classifyEmptyState({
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
  // An empty brush still lets Controls (controls are never in the cohort) and Matrix (`Brushed only`
  // can be unchecked) render, so the user can inspect controls or clear the brush from there.
  const emptyState = classified?.kind === "empty_brush" && (view === "controls" || view === "matrix") ? null : classified;
  const replacesRegion = emptyState !== null && emptyState.state <= 3;

  const parsedSelection = useMemo(() => parseResSelection(viewState.resSelection), [viewState.resSelection]);
  /** Top-level (table) selection: starts a fresh inspector history. */
  const onSelect = useCallback(
    (sel: string | null) => {
      selectionHistoryRef.current = [];
      onPatchView({ resSelection: sel }, "push");
    },
    [onPatchView]
  );
  /** Drill-down from inside the inspector: remembers where we came from. */
  const onInspectorSelect = useCallback(
    (sel: string | null) => {
      const cur = viewState.resSelection;
      if (sel === null) selectionHistoryRef.current = [];
      else if (cur && cur !== sel) selectionHistoryRef.current = [...selectionHistoryRef.current, cur].slice(-20);
      onPatchView({ resSelection: sel }, "push");
    },
    [onPatchView, viewState.resSelection]
  );
  const stepSelection = useCallback(
    (sel: string) => {
      selectionHistoryRef.current = [];
      onPatchView({ resSelection: sel }, "replace");
    },
    [onPatchView]
  );
  useEffect(() => {
    if (!viewState.resSelection) {
      selectionHistoryRef.current = [];
      return;
    }
    const hist = selectionHistoryRef.current;
    if (hist.length > 0 && hist[hist.length - 1] === viewState.resSelection) {
      selectionHistoryRef.current = hist.slice(0, -1);
    }
  }, [viewState.resSelection]);
  const history = selectionHistoryRef.current;
  const rawPrev = history.length > 0 ? history[history.length - 1]! : null;
  const prevSelection = rawPrev && rawPrev !== viewState.resSelection ? rawPrev : null;
  const onBack = prevSelection
    ? () => {
        selectionHistoryRef.current = selectionHistoryRef.current.slice(0, -1);
        onPatchView({ resSelection: prevSelection }, "push");
      }
    : undefined;

  const onBrushSamples = useCallback(
    (samples: readonly string[], mode: "push" | "none" = "push") => onPatchView({ brushedSamples: [...samples] }, mode),
    [onPatchView]
  );
  const onSwitchView = useCallback(
    (v: ResistanceView) => {
      const patch: Partial<RunViewState> = { resView: v, resNovelMode: "novel" };
      if (!selectionFitsView(parseResSelection(viewState.resSelection), v)) {
        patch.resSelection = null;
        selectionHistoryRef.current = [];
      }
      onPatchView(patch, "push");
    },
    [onPatchView, viewState.resSelection]
  );
  const onClearFilters = useCallback(
    () => onPatchView({ resGene: "all", resQuery: "", resDiscordantOnly: false }, "push"),
    [onPatchView]
  );
  const openAssignRoles = useCallback(
    (samples?: readonly string[]) => {
      if (!props.onAssignSampleRoles) return;
      setPopover(null);
      setMenuState(null);
      setAssignRoles({ preselect: samples ?? [] });
    },
    [props.onAssignSampleRoles, setPopover]
  );
  const setDiscordant = (on: boolean) => {
    if (on) {
      setPrefs((p) => (p.overview.discordant ? p : { ...p, overview: { ...p.overview, discordant: true } }));
      onPatchView(
        { resDiscordantOnly: true, resGene: "all", resQuery: "", ...(FILTERED_VIEWS.has(view) ? {} : { resView: "overview" as const }) },
        "push"
      );
    } else {
      onPatchView({ resDiscordantOnly: false }, "push");
    }
  };
  const runAction = (a: AlertAction | "clear-brush") => {
    if (a === "clear-brush") return onBrushSamples([], "push");
    switch (a.kind) {
      case "view-controls":
        return onSwitchView("controls");
      case "view-gene":
        return onPatchView({ resView: "overview", resNovelMode: "novel", resGene: a.gene }, "push");
      case "show-discordant":
        return setDiscordant(!discordantOnly);
      case "view-marker": {
        const [g, pos] = a.key.split(":");
        return onPatchView(
          { resView: "overview", resNovelMode: "novel", resGene: "all", resQuery: "", resDiscordantOnly: false, resSelection: `marker:${g}:${pos}` },
          "push"
        );
      }
      case "widen-cohort":
        return resistanceActions.change({ scope: "run", runId: run.id }, { cohortScope: "all_clinical" });
      case "assign-controls":
        if (props.onAssignSampleRoles) {
          props.onAssignSampleRoles(Object.fromEntries(a.samples.map((s) => [s, "pos" as SampleRole])));
        }
        return;
    }
  };

  // Inspector keyboard navigation: Esc closes, ↑/↓ (k/j) step through visible rows.
  const selIdx = findSelectionIndex(visibleSelections, viewState.resSelection);
  useEffect(() => {
    if (!viewState.resSelection) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (popover || menu || assignRoles || e.defaultPrevented) return;
      if (typeof document !== "undefined" && document.querySelector('[role="dialog"]')) return;
      if (e.key === "Escape") onSelect(null);
      else if ((e.key === "ArrowDown" || e.key === "j") && selIdx >= 0 && selIdx < visibleSelections.length - 1) {
        e.preventDefault();
        stepSelection(visibleSelections[selIdx + 1]!);
      } else if ((e.key === "ArrowUp" || e.key === "k") && selIdx > 0) {
        e.preventDefault();
        stepSelection(visibleSelections[selIdx - 1]!);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [viewState.resSelection, visibleSelections, selIdx, popover, menu, assignRoles, onSelect, stepSelection]);

  // Toolbar menus close on outside click and Escape.
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest?.(".res-menu-anchor")) setMenuState(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setMenuState(null);
      }
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const closePopover = useCallback(() => setPopoverState(null), []);
  const popoverEl = (at: PopoverAt) =>
    popover?.at === at ? (
      <ResistanceProfilePopover
        store={resistanceStore}
        resolved={resistance}
        runId={run.id}
        actions={resistanceActions}
        counts={liveCounts}
        reprojecting={bundle.reprojecting}
        projectionMs={bundle.projectionMs}
        focusSection={at === "chip" ? null : at}
        qcProfileName={props.qcProfileName}
        align="left"
        onOpenExportStudio={props.onExport ? () => props.onExport!("studio") : undefined}
        onClose={closePopover}
      />
    ) : null;
  const togglePopover = (at: PopoverAt) => setPopover(popover?.at === at ? null : { at });

  // Share `buildControlsView` as the single source of truth with the Controls view so unknown-strain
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
        : { posOk: 0, posChecked: 0, posObserved: 0, posFailed: 0, posTotal: 0, negOk: 0, negTotal: 0 },
    [qc.samples, sampleMeta, bundle.bundle, allCalls]
  );
  const hasControls = controls.posTotal > 0 || controls.negTotal > 0;
  const controlsBad = controls.posFailed > 0 || controls.negOk < controls.negTotal;
  const controlsAllCheckedOk = hasControls && !controlsBad && (controls.posChecked > 0 || controls.negTotal > 0);
  const profileLabel = `${resistance.profile.name}${resistance.orphaned ? " (deleted · snapshot)" : resistance.modified ? " (modified)" : ""}`;
  const isRaw = resistance.profile.id === RAW_RESISTANCE_PROFILE_ID;
  const showTrustBar = !(emptyState && emptyState.state <= 2);
  const projectionStatus = bundle.reprojecting ? "Re-projecting…" : bundle.status === "loading" ? "Projecting…" : "";

  const trustBar = showTrustBar && (
    <div className="res-trust-bar" role="region" aria-label="Trust and calling">
      <span className="res-pop-anchor">
        <button
          type="button"
          className="res-profile-chip"
          aria-haspopup="dialog"
          aria-expanded={popover?.at === "chip"}
          title={`Calling profile: ${resistance.profile.description ?? resistance.profile.name}\nFingerprint ${resistance.fingerprint}${
            resistance.scope === "run" ? "\nPinned to this run" : ""
          }${bundle.projectionMs !== null ? `\nLast projection ${Math.round(bundle.projectionMs)} ms` : ""}`}
          onClick={() => togglePopover("chip")}
        >
          {resistance.scope === "run" ? <Pin size={11} aria-label="Pinned to this run" /> : <Settings2 size={11} />}
          Calling: {profileLabel}
          <ChevronDown size={11} />
        </button>
        {popoverEl("chip")}
      </span>
      <span className="res-trust-seg summary" title={`${summarizeResistanceSettings(settings)} · #${resistance.fingerprint}`}>
        <span className="res-trust-summary-text">{summarizeResistanceSettings(settings)}</span>
        <span className="fp">#{resistance.fingerprint}</span>
      </span>
      <span className="res-pop-anchor">
        <button
          type="button"
          className="res-trust-seg"
          aria-haspopup="dialog"
          aria-expanded={popover?.at === "cohort"}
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
        {popoverEl("cohort")}
      </span>
      <span className="res-pop-anchor">
        <button
          type="button"
          className="res-trust-seg"
          aria-haspopup="dialog"
          aria-expanded={popover?.at === "convention"}
          title="Prevalence convention (Calling profile)"
          onClick={() => togglePopover("convention")}
        >
          {CONVENTION_SHORT[settings.mixedConvention]}
        </button>
        {popoverEl("convention")}
      </span>
      <button
        type="button"
        className={`res-trust-seg ${hasControls ? (controlsBad ? "err" : controlsAllCheckedOk ? "ok" : "") : ""}`}
        style={hasControls ? undefined : { color: "var(--fg-3)" }}
        aria-pressed={view === "controls"}
        title={
          hasControls
            ? "Positive controls vs expected strain genotypes (mixture controls are observed only); negative controls checked for resistance-marker reads"
            : "No positive or negative controls assigned in this run"
        }
        onClick={() => onSwitchView("controls")}
      >
        {hasControls ? "Controls" : "Controls: none"}
        {controls.posTotal > 0 && (
          <span>
            {controls.posChecked > 0
              ? `${controls.posFailed === 0 && controls.posOk === controls.posChecked ? "✓" : "✗"} ${controls.posOk}/${controls.posChecked} pos${controls.posObserved > 0 ? ` (+${controls.posObserved} obs)` : ""}`
              : `${controls.posObserved} pos (observed)`}
          </span>
        )}
        {controls.negTotal > 0 && (
          <span>
            {controls.negOk === controls.negTotal ? "✓" : "✗"} {controls.negOk}/{controls.negTotal} neg
          </span>
        )}
      </button>
      {cohort.brushSize > 0 && (
        <span className="res-trust-seg">
          <span className="pill brand" title={`${cohort.brushSize} brushed samples; ${cohort.samples.size} of them are in the cohort`}>
            {cohort.samples.size === cohort.brushSize
              ? `Scoped to ${cohort.samples.size} brushed`
              : `Scoped to ${cohort.samples.size} of ${cohort.brushSize} brushed`}
          </span>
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
      {projectionStatus && (
        <span className="res-trust-seg" style={{ marginLeft: "auto", color: "var(--fg-3)", fontSize: 11 }} aria-live="polite">
          {projectionStatus}
        </span>
      )}
    </div>
  );

  const alertButtonLabel = (a: (typeof alerts)[number]) =>
    a.action.kind === "show-discordant" && discordantOnly ? "Showing discordant ✕" : a.actionLabel;
  const alertDisabled = (a: (typeof alerts)[number]) => a.action.kind === "assign-controls" && !props.onAssignSampleRoles;
  const renderAlert = (a: (typeof alerts)[number]) => (
    <div key={a.id} className="res-alert">
      <span className={`reason-dot ${a.tone === "qc-err" ? "fail" : a.tone === "qc-warn" ? "warn" : a.tone}`} aria-hidden="true" />
      <span className="msg" title={a.message}>
        {a.message}
      </span>
      {a.action.kind === "assign-controls" && props.onAssignSampleRoles && (
        <button type="button" className="btn ghost sm" onClick={() => openAssignRoles(a.action.kind === "assign-controls" ? a.action.samples : [])}>
          Review…
        </button>
      )}
      <button
        type="button"
        className="btn sm"
        aria-pressed={a.action.kind === "show-discordant" ? discordantOnly : undefined}
        disabled={alertDisabled(a)}
        title={alertDisabled(a) ? "Sample roles can't be edited here" : undefined}
        onClick={() => runAction(a.action)}
      >
        {alertButtonLabel(a)}
      </button>
    </div>
  );
  const alertsCollapsed = alerts.length > 1 && !alertsExpanded;
  const alertsStrip = !classified && bundle.status === "ready" && alerts.length > 0 && (
    <div className={`res-alerts ${alertsCollapsed ? "res-alerts-collapsed" : ""}`} role="region" aria-label="Alerts">
      {alertsCollapsed ? renderAlert(alerts[0]!) : alerts.map(renderAlert)}
      {alerts.length > 1 && (
        <button type="button" className="res-alert-toggle" aria-expanded={alertsExpanded} onClick={() => setAlertsExpanded((x) => !x)}>
          {alertsExpanded ? "Show fewer" : `+${alerts.length - 1} more`} <ChevronDown size={11} style={alertsExpanded ? { transform: "rotate(180deg)" } : undefined} />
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

  const exportDisabledReason = (kind: ResistanceExportKind): string | undefined => {
    if (!props.onExport) return "Exports are not available for this run";
    if (!(props.exportKinds ?? []).includes(kind)) return "Needs amino-acid calls (aa_calls.tsv) and the projection worker; annotate the run first";
    return undefined;
  };
  const exportItem = (kind: ResistanceExportKind, label: string) => {
    const reason = exportDisabledReason(kind);
    return (
      <button
        key={kind}
        type="button"
        role="menuitem"
        disabled={Boolean(reason)}
        title={reason}
        onClick={() => {
          setMenuState(null);
          props.onExport?.(kind);
        }}
      >
        {label}
      </button>
    );
  };

  const viewPrefItems = EMPTY_PREFS_VIEW[view];
  const filtersApply = view !== "controls";
  const groupApplies = FILTERED_VIEWS.has(view);
  const searchPlaceholder = view === "novel" ? "Search gene, codon, variant, sample…" : "Search gene, codon, allele, sample…";
  const toolbar = !replacesRegion && (
    <div className="table-toolbar">
      <div className="toolbar-group" style={{ flex: "1 1 auto", minWidth: 0 }}>
        <div className="seg" role="group" aria-label="Resistance view">
          {VIEWS.map(([v, label]) => (
            <button key={v} type="button" className={view === v ? "active" : ""} aria-pressed={view === v} onClick={() => onSwitchView(v)}>
              {label}
            </button>
          ))}
        </div>
        {filtersApply && genes.length > 1 && (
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
        {filtersApply && (
          <span style={{ position: "relative", display: "inline-flex", alignItems: "center", flex: "1 1 130px", minWidth: 110, maxWidth: 210 }}>
            <input
              type="text"
              className="res-toolbar-search"
              aria-label={searchPlaceholder.replace("…", "")}
              placeholder={searchPlaceholder}
              value={viewState.resQuery}
              onChange={(e) => onPatchView({ resQuery: e.target.value }, "replace")}
              onKeyDown={(e) => {
                if (e.key === "Escape" && viewState.resQuery) {
                  e.preventDefault();
                  e.stopPropagation();
                  onPatchView({ resQuery: "" }, "replace");
                }
              }}
              style={{ maxWidth: "none", width: "100%", paddingRight: viewState.resQuery ? 24 : undefined }}
            />
            {viewState.resQuery && (
              <button
                type="button"
                className="btn ghost sm"
                aria-label="Clear search"
                title="Clear search"
                style={{ position: "absolute", right: 2, padding: 2 }}
                onClick={() => onPatchView({ resQuery: "" }, "replace")}
              >
                <X size={12} />
              </button>
            )}
          </span>
        )}
        {discordantOnly && (
          <span className="pill warn">
            Discordant only{" "}
            <button type="button" className="btn ghost sm" style={{ padding: 0 }} aria-label="Show all markers" onClick={() => setDiscordant(false)}>
              <X size={11} />
            </button>
          </span>
        )}
      </div>
      <div className="toolbar-group">
        {view === "controls" && props.onAssignSampleRoles && (
          <button type="button" className="btn sm" onClick={() => openAssignRoles()}>
            <Users size={12} /> Assign roles…
          </button>
        )}
        {view === "controls" && props.onOpenMetadataEditor && (
          <button
            type="button"
            className="btn ghost sm"
            onClick={props.onOpenMetadataEditor}
            title="Edit control strains, plate/well positions, density, and custom Group by fields"
          >
            Edit metadata &amp; strains ›
          </button>
        )}
        {groupApplies && groupFields.length > 0 && (
          <label className="res-toolbar-label">
            Group by
            <select
              aria-label="Group by"
              value={groupBy ?? ""}
              onChange={(e) => onPatchView({ resGroupBy: e.target.value || null }, "push")}
              style={{ padding: "4px 6px", fontSize: 12 }}
            >
              <option value="">None</option>
              {groupFields.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label} ({f.values.length})
                </option>
              ))}
            </select>
          </label>
        )}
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
                  const ungroupedOnly = section === "overview" && groupBy !== null && UNGROUPED_ONLY_PREFS.has(key);
                  return (
                    <label
                      key={key}
                      title={ungroupedOnly ? "Naive cohort-wide column; shown only when Group by is None" : undefined}
                      style={ungroupedOnly ? { opacity: 0.55, cursor: "not-allowed" } : undefined}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={ungroupedOnly}
                        onChange={(e) => setPrefs((p) => ({ ...p, [section]: { ...p[section], [key]: e.target.checked } }))}
                      />
                      {label}
                      {ungroupedOnly && <span style={{ color: "var(--fg-3)", fontSize: 11 }}>(ungrouped only)</span>}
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
        <span className="res-pop-anchor res-menu-anchor">
          <button type="button" className="btn sm" aria-expanded={menu === "export"} onClick={() => setMenu((m) => (m === "export" ? null : "export"))}>
            <Download size={12} /> Export resistance <ChevronDown size={11} />
          </button>
          {menu === "export" && (
            <div className="res-menu" role="menu">
              {EXPORT_SURVEILLANCE_ITEMS.map(([kind, baseLabel]) => {
                const groupLabel = groupBy ? (groupBy.startsWith("attributes.") ? groupBy.slice("attributes.".length) : groupBy) : null;
                const label =
                  groupLabel && (kind === "prevalence" || kind === "haplotypes")
                    ? `${baseLabel.replace(" (TSV)", "")} by ${groupLabel} (TSV)`
                    : baseLabel;
                return exportItem(kind, label);
              })}
              <div className="res-menu-sep" />
              {EXPORT_REVIEW_ITEMS.map(([kind, label]) => exportItem(kind, label))}
              <div className="res-menu-sep" />
              {EXPORT_MAD4HATTER_ITEMS.map(([kind, label]) => exportItem(kind, label))}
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
                          setMenuState(null);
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
              {exportItem("studio", "Open in Export Studio…")}
            </div>
          )}
        </span>
      </div>
    </div>
  );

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
      novelMode: view === "controls" ? "controls" : "novel",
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
      onClearFilters,
      onAssignControls: props.onAssignSampleRoles ? openAssignRoles : undefined,
      hasControlsDefined: hasControls,
    };
    content =
      view === "matrix" ? (
        <MatrixView {...viewProps} />
      ) : view === "haplotypes" ? (
        <HaplotypesView {...viewProps} />
      ) : view === "novel" || view === "controls" ? (
        <NovelControlsView {...viewProps} novelMode={view === "controls" ? "controls" : "novel"} />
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
              onPrev={selIdx > 0 ? () => stepSelection(visibleSelections[selIdx - 1]!) : undefined}
              onNext={selIdx >= 0 && selIdx < visibleSelections.length - 1 ? () => stepSelection(visibleSelections[selIdx + 1]!) : undefined}
              onClose={() => onSelect(null)}
              onSelect={onInspectorSelect}
              onBrushSamples={onBrushSamples}
              onInspectSample={props.onInspectSample}
              onJumpToLocus={props.onJumpToLocus}
              onBack={onBack}
              backLabel={prevSelection ? selectionLabel(parseResSelection(prevSelection), displayMap) : undefined}
              onViewInMatrix={(gene) =>
                onPatchView({ resView: "matrix", resNovelMode: "novel", resGene: gene ?? viewState.resGene, resQuery: "", resDiscordantOnly: false }, "push")
              }
              onOpenWindow={(windowId) => onInspectorSelect(formatResSelection({ kind: "hap", id: windowId }))}
            />
          </>
        )}
      </div>
      {assignRoles && props.onAssignSampleRoles && (
        <AssignRolesDialog
          samples={qc.samples}
          displayMap={displayMap}
          preselect={assignRoles.preselect}
          onSave={(updates) => props.onAssignSampleRoles?.(updates)}
          onClose={() => setAssignRoles(null)}
          onOpenMetadataEditor={props.onOpenMetadataEditor}
        />
      )}
    </div>
  );
}
