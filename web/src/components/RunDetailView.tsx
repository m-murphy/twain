import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Bookmark,
  Check,
  ChevronDown,
  Download,
  Pencil,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import {
  classifyExportDestination,
  classifyExportProfile,
  usageAnalytics,
} from "../analytics";
import {
  buildCompletedProgressFromRun,
  buildResistanceExportCohort,
  canRunBeUsedAsPrior,
  type ProjectRunOptions,
  type ProjectRunResult,
} from "../engine/runner";
import {
  BUILTIN_EXPORT_PROFILES,
  buildExportProfileFilename,
  exportSettingsToProjectOptions,
  normalizeExportSettings,
  resolveLinkedExportSettings,
  summarizeExportSettings,
  type ExportProfile,
  type ExportProfileSettings,
  type ResistanceExportOutputFormat,
  type ResistanceExportSeed,
} from "../lib/exportProfiles";
import { formatBytes, formatDuration, formatRelativeTime, triggerDownload } from "../lib/format";
import {
  buildCleanCallsTsv,
  classifyRerunAction,
  computeDepthSkew,
  hasMeaningfulGenomes,
  reapplyQcThresholds,
} from "../lib/qc";
import {
  thresholdsEqual,
  type QcProfile,
  type QcThresholds,
} from "../lib/qcThresholds";
import { buildSampleDisplayMap } from "../lib/sampleNames";
import { getStratifiableFields } from "../lib/sampleAttributes";
import { INDEX_EXPORT_COLUMNS, buildIndexContext, flowcellOf, indexExportCells } from "../lib/indexContext";
import { runIndexNote } from "../lib/qcIndexContext";
import type { LocusStatusFilter, RunSubTab, RunViewState } from "../lib/urlState";
import { tabSwitchPatch } from "../lib/urlState";
import {
  latestReceiptsByProvider,
  listExportDestinations,
  type ExportDestinationPlugin,
} from "../lib/export/destinationRegistry";
import { listRunActions, type RunActionPlugin } from "../lib/export/runActionRegistry";
import {
  buildPlasmodiumDrugResBundle,
  plasmodiumDrugResDisabledReason,
  resolvePlasmodiumDrugResOverride,
  type PlasmodiumDrugResExportOverride,
} from "../lib/export/plasmodiumdrugres";
import {
  buildEmbeddedPanel,
  resolvePresetPanel,
  type MergedPanelPayload,
} from "../panels/catalog";
import { opfsRunBundleReader, readRunOutputBytes, readRunOutputText } from "../storage/opfs";
import type {
  ExportReceipt,
  LocusQcRow,
  PriorDbRecord,
  QcVerdictReason,
  RerunAction,
  RunOptions,
  RunRecord,
  SampleFilterPreset,
  SampleMeta,
  SampleQcRow,
  SampleRole,
} from "../types";
import { useDestinationExport } from "./ExportProgressPanel";
import { ExportModal } from "./ExportModal";
import { FunnelCard } from "./FunnelCard";
import { SourcesCard } from "./SourcesCard";
import { resolverRegistry } from "../lib/remote/resolverRegistry";
import { importProviderLabel, recallUnavailableReason } from "../lib/import/importRun";
import { LociTable } from "./LociTable";
import { PlateQcCard } from "./PlateQcCard";
import { QcThresholdsPopover } from "./QcThresholdsPopover";
import {
  ResistanceTab,
  type ExtraResistanceExportItem,
  type ResistanceExportKind,
} from "./ResistanceTab";
import type { ResistanceProfileActions } from "./ResistanceProfilePopover";
import { useResistanceBundle } from "../lib/resistance/useResistanceBundle";
import { panelHasResistanceMarkers, resolveCohort } from "../lib/resistance/aggregate";
import { buildTargetCodonIndex, summarizeSampleResistance, type SampleResistanceSummary } from "../lib/resistance/matrix";
import { buildControlsView, buildNovelVariantRows, resistanceLabFindings } from "../lib/resistance/novelControls";
import { formatResSelection } from "../lib/resistance/selection";
import {
  getAllResistanceProfiles,
  resistanceSettingsToExportSettings,
  type ResistanceProfileStore,
  type ResolvedResistance,
} from "../lib/resistanceProfiles";
import { RunProgressView } from "./RunProgressView";
import { SamplesTable } from "./SamplesTable";

interface RunDetailViewProps {
  run: RunRecord;
  allRuns: RunRecord[];
  priors: PriorDbRecord[];
  busy: boolean;
  viewState: RunViewState;
  canGoBack: boolean;
  onGoBack: () => void;
  onChangeView: (next: RunViewState, historyMode?: "push" | "replace" | "none") => void;
  qcProfiles: QcProfile[];
  activeQcProfile: QcProfile;
  qcThresholds: QcThresholds;
  onSelectQcProfile: (profileId: string) => void;
  onChangeQcThresholds: (patch: Partial<QcThresholds>) => void;
  onSaveNewQcProfile: (name: string) => void;
  onDeleteQcProfile: (profileId: string) => void;
  onResetQcProfile: () => void;
  onBuildPriorFromRuns: (runIds: string[], customName?: string) => Promise<PriorDbRecord>;
  onRecall: (priorId: string | null, opts: RunOptions) => void;
  reannotating?: boolean;
  onReannotate?: () => void;
  onRunProjection?: (opts: ProjectRunOptions) => Promise<ProjectRunResult>;
  resolvePanel?: () => MergedPanelPayload;
  exportProfiles?: ExportProfile[];
  activeExportProfileId?: string;
  onSelectExportProfile?: (id: string) => void;
  onSaveNewExportProfile?: (name: string, settings: ExportProfileSettings, description?: string) => ExportProfile;
  onUpdateExportProfile?: (
    id: string,
    patch: { name?: string; description?: string; settings?: ExportProfileSettings }
  ) => void;
  onDeleteExportProfile?: (id: string) => void;
  onRenameRun: (runId: string, name: string) => void;
  onAttachPlateMap: (file: File) => void;
  onUpdateSampleRole?: (sample: string, role: SampleRole) => void;
  /** Bulk role edit (e.g. assigning lab controls from the Resistance tab); re-evaluates QC once. */
  onUpdateSampleRoles?: (runId: string, updates: Readonly<Record<string, SampleRole>>) => void;
  /** Bulk sample metadata edit (roles, strains, plate/well, density, custom fields); re-evaluates QC once. */
  onUpdateSampleMeta?: (runId: string, mergedMeta: Record<string, SampleMeta>, changedCount: number) => void | Promise<void>;
  onDeleteRun: (runId: string) => void;
  onRecordExport: (runId: string, receipt: ExportReceipt) => void;
  onNotify: (msg: string) => void;
  /** Effective resistance calling profile for this run (`resolveRunResistance`). */
  resistance: ResolvedResistance;
  resistanceStore: ResistanceProfileStore;
  resistanceActions: ResistanceProfileActions;
}

/** The Export menu item under the pointer or keyboard focus, for the description footer. */
type ExportMenuItem =
  | { kind: "rerun" }
  | { kind: "clean" }
  | { kind: "destination"; id: string }
  | { kind: "action"; id: string }
  | { kind: "profile"; id: string }
  | { kind: "custom" }
  | { kind: "output"; fileName: string };

function describeOutputFile(fileName: string): string {
  switch (fileName) {
    case "calls.tsv":
      return "Final per-sample, per-locus haplotype calls with read counts, shares, log10_tail evidence, prior odds, and flags.";
    case "haplotypes.tsv":
      return "Lossless per-haplotype alignment & typed variant table (SNP, INDEL, HP, STR, COMPLEX) plus deterministic core_asv / core_id.";
    case "alleles.tsv":
      return "Lossless calls.tsv joined with deduplicated pool tags, hap_id, core_id, and alignment status (no rows dropped).";
    case "aa_calls.tsv":
      return "Reference-anchored per-haplotype codon & amino-acid calls from exact unmasked alignments (with ref_aa, sensitive_aa, and exon-aware upstream_fs).";
    case "aa_haplotypes.tsv":
      return "Within-ASV physically phased multi-codon haplotypes (e.g. crt 72–76 CVMNK/CVIET), carrying Pass-2 chimera flags.";
    case "aa_variants.tsv":
      return "Full-CDS nonsynonymous, synonymous, stop, and indel variants across all covered resistance exons (tagging known vs novel mutations).";
    case "resistance_summary.tsv":
      return "Per-(sample, gene, codon) drug-resistance summary rolled up across overlapping amplicons with WT/MUT/MIXED status, mutant WSAF, and concordance.";
    case "allele_data.txt":
      return "Legacy MAD4HatTeR-format uncollapsed haplotype table from an earlier run (re-annotate or use Export Studio for fresh Core / Masked exports).";
    case "allele_data_collapsed.txt":
      return "Legacy MAD4HatTeR-format collapsed haplotype table from an earlier run (re-annotate or use Export Studio for fresh Core / Masked exports).";
    case "dada2.clusters.txt":
      return "DADA2-style sequence cluster table of all called haplotypes and read counts per sample and locus.";
    case "samples.tsv":
      return "Per-sample Pass-2 model summary: merged pairs, loci called, minor calls, estimated template genomes, and damage rate.";
    case "calibration.tsv":
      return "Run-level sequencing error model calibrated from Pass-1 evidence (substitution & indel rates used in Pass-2 calling).";
    case "flags.tsv":
      return "Detailed table of calls flagged for cross-talk, plate-match contamination, chimeras, or stutter.";
    case "contamination.tsv":
      return "Run-level contamination summary: estimated cross-talk rate, negative controls used, and total flags.";
    case "provenance.json":
      return "Deterministic manifest recording twain version, panel & prior hashes, calibration state, and calling parameters.";
    case "db_bundle.tsv":
      return "Sample-ID-free Level-1 haplotype evidence bundle used to compile allele priors for other runs (compatible with twain db-merge).";
    default:
      if (fileName.includes("alignments")) {
        return "Pairwise alignments of every called haplotype sequence against its panel reference amplicon.";
      }
      return "Tab-delimited output file generated by twain.";
  }
}

export function RunDetailView({
  run,
  allRuns,
  priors,
  busy,
  viewState,
  onChangeView,
  qcProfiles,
  activeQcProfile,
  qcThresholds,
  onSelectQcProfile,
  onChangeQcThresholds,
  onSaveNewQcProfile,
  onDeleteQcProfile,
  onResetQcProfile,
  onBuildPriorFromRuns,
  onRecall,
  reannotating = false,
  onReannotate,
  onRunProjection,
  resolvePanel,
  exportProfiles = BUILTIN_EXPORT_PROFILES,
  activeExportProfileId = BUILTIN_EXPORT_PROFILES[0]!.id,
  onSelectExportProfile,
  onSaveNewExportProfile,
  onUpdateExportProfile,
  onDeleteExportProfile,
  onRenameRun,
  onAttachPlateMap,
  onUpdateSampleRole,
  onUpdateSampleRoles,
  onUpdateSampleMeta,
  onDeleteRun,
  onRecordExport,
  onNotify,
  resistance,
  resistanceStore,
  resistanceActions,
}: RunDetailViewProps) {
  const [openPop, setOpenPop] = useState<"recall" | "export" | "rules" | "issues" | null>(null);
  const [hoveredExport, setHoveredExport] = useState<ExportMenuItem | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState(run.name);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const [recallPriorId, setRecallPriorId] = useState<string>(run.prior?.id ?? "none");
  const [recallPriorRunIds, setRecallPriorRunIds] = useState<string[]>([]);
  const [buildingRecallPrior, setBuildingRecallPrior] = useState(false);
  const [recallLog10p, setRecallLog10p] = useState<number>(run.options.log10p);
  const [recallDbWeight, setRecallDbWeight] = useState<number>(run.options.dbWeight);
  const [exporting, setExporting] = useState(false);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportModalSeed, setExportModalSeed] = useState<ResistanceExportSeed | null>(null);
  const hasRichOutputs = useMemo(
    () => run.outputs.some((o) => o.fileName === "haplotypes.tsv" && run.outputs.some((a) => a.fileName === "alleles.tsv")),
    [run.outputs]
  );
  const hasAaCalls = useMemo(
    () => run.outputs.some((o) => o.fileName === "aa_calls.tsv"),
    [run.outputs]
  );
  const canOpenExportStudio = Boolean(onRunProjection) && (hasRichOutputs || hasAaCalls);
  const allResistanceProfiles = useMemo(
    () => getAllResistanceProfiles(resistanceStore),
    [resistanceStore]
  );
  const customExportProfiles = useMemo(
    () => exportProfiles.filter((p) => !p.builtIn),
    [exportProfiles]
  );

  async function handleQuickExportProfile(profile: ExportProfile) {
    if (!onRunProjection) return;
    if (profile.settings.dataset === "alleles" && !hasRichOutputs) {
      onNotify(`"${profile.name}" requires canonical allele tables, which are not present on this run.`);
      return;
    }
    if (profile.settings.dataset === "resistance" && !hasAaCalls) {
      onNotify(`"${profile.name}" requires resistance marker calls, which are not covered by this panel.`);
      return;
    }
    setExporting(true);
    setOpenPop(null);
    try {
      const resolved = resolveLinkedExportSettings(profile.settings, allResistanceProfiles);
      const settings = resolved.settings;
      const baseOpts = exportSettingsToProjectOptions(settings);
      const opts: ProjectRunOptions =
        settings.dataset === "resistance"
          ? {
              ...baseOpts,
              ...buildResistanceExportCohort({
                samples: qc.samples,
                sampleMeta: run.sampleMeta,
                cohortScope: settings.cohortScope,
                brushedSamples,
                groupBy: effectiveGroupBy,
              }),
            }
          : baseOpts;
      const res = await onRunProjection(opts);
      const text =
        settings.dataset === "alleles" && settings.granularity === "uncollapsed"
          ? res.uncollapsedTsv
          : res.primaryTsv;
      const fileName = buildExportProfileFilename(run.name, profile.name, settings, !profile.builtIn);
      const blob = new Blob([text], { type: "text/tab-separated-values;charset=utf-8" });
      triggerDownload(blob, fileName);
      usageAnalytics.recordExport(classifyExportProfile(profile.id, profile.builtIn), "download");
      onNotify(
        res.report
          ? `Downloaded ${fileName} (${res.report.output_rows.toLocaleString()} rows)`
          : `Downloaded ${fileName}`
      );
    } catch (err) {
      usageAnalytics.recordError("export-failed");
      onNotify(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  }
  const exportDestinations = useMemo(
    () => listExportDestinations().filter((d) => d.available(run)),
    [run]
  );
  const latestExports = useMemo(() => latestReceiptsByProvider(run.exports), [run.exports]);
  const runActions = useMemo(() => listRunActions().filter((a) => a.available(run)), [run]);
  const [activeRunAction, setActiveRunAction] = useState<RunActionPlugin | null>(null);

  const describeExportMenuItem = (item: ExportMenuItem): string | undefined => {
    switch (item.kind) {
      case "rerun":
        return "Cherry-pick TSV of non-passing clinical samples grouped with recommended action (re-prep, re-pool, pool repeat) and plate/well.";
      case "clean":
        return "Analysis-ready calls.tsv filtered to passing clinical samples only, with controls and artifact-flagged calls removed.";
      case "destination":
        return exportDestinations.find((d) => d.id === item.id)?.description;
      case "action":
        return runActions.find((a) => a.id === item.id)?.description;
      case "profile": {
        const p = exportProfiles.find((x) => x.id === item.id);
        return p ? [p.description, summarizeExportSettings(p.settings)].filter(Boolean).join(" — ") : undefined;
      }
      case "custom":
        return "Open Export Studio to select columns, rename headers, tune depth/artifact thresholds, preview rows, and save reusable named exports.";
      case "output":
        return describeOutputFile(item.fileName);
      default: {
        const _exhaustive: never = item;
        return _exhaustive;
      }
    }
  };

  const otherEligibleRuns = useMemo(
    () => allRuns.filter((r) => r.id !== run.id && canRunBeUsedAsPrior(r)),
    [allRuns, run.id]
  );

  // Client-side evaluation against the active QC threshold profile and role overrides
  const qc = useMemo(
    () => reapplyQcThresholds(run.qc, qcThresholds, run.sampleMeta, run.options.negativePatterns),
    [run.qc, qcThresholds, run.sampleMeta, run.options.negativePatterns]
  );

  const sampleDisplayMap = useMemo(
    () => buildSampleDisplayMap(qc.samples.map((s) => s.sample)),
    [qc.samples]
  );

  // Lazy: projects through the warm query worker while the Resistance or Overview & QC tab is open,
  // or a Sample / Locus inspector on a run with resistance calls needs its resistance card / codon links.
  const runHasResistance = hasAaCalls && panelHasResistanceMarkers(run.panel);
  const resistanceInspectorOpen =
    runHasResistance &&
    ((viewState.tab === "samples" && viewState.expandedSample !== null) || (viewState.tab === "loci" && viewState.expandedLocus !== null));
  const resistanceBundle = useResistanceBundle(run, resistance.settings, {
    enabled: viewState.tab === "resistance" || viewState.tab === "qc" || resistanceInspectorOpen,
    samples: qc.samples,
    sampleMeta: run.sampleMeta,
  });
  const scopedResistanceCalls = useMemo(() => {
    const cats = new Set<string>(resistance.settings.categories);
    return resistanceBundle.calls.filter((c) => cats.has(c.category));
  }, [resistanceBundle.calls, resistance.settings.categories]);
  const expandedSampleResistance = useMemo((): SampleResistanceSummary | "loading" | undefined => {
    const sample = viewState.expandedSample;
    if (!runHasResistance || !sample) return undefined;
    if (!resistanceBundle.bundle) return resistanceBundle.status === "error" ? undefined : "loading";
    return (
      summarizeSampleResistance({ calls: scopedResistanceCalls, profiles: resistanceBundle.bundle.sample_profiles, sample }) ?? undefined
    );
  }, [runHasResistance, viewState.expandedSample, resistanceBundle.bundle, resistanceBundle.status, scopedResistanceCalls]);
  const resistanceCodonIndex = useMemo(
    () => (runHasResistance && resistanceBundle.bundle ? buildTargetCodonIndex(scopedResistanceCalls) : undefined),
    [runHasResistance, resistanceBundle.bundle, scopedResistanceCalls]
  );

  // Critical resistance signals for Actionable Lab Findings (WHO-validated k13, control failures).
  const resistanceFindings = useMemo(() => {
    const b = resistanceBundle.bundle;
    if (!b) return [];
    const cohort = resolveCohort({ samples: qc.samples, scope: resistance.settings.cohortScope });
    return resistanceLabFindings({
      calls: b.calls,
      cohort: cohort.samples,
      controlValidations: b.control_validations,
      negativeLeaks: b.negative_control_leaks,
      categories: resistance.settings.categories,
      convention: resistance.settings.mixedConvention,
    });
  }, [resistanceBundle.bundle, qc.samples, resistance.settings.cohortScope, resistance.settings.categories, resistance.settings.mixedConvention]);

  const rerunSummary = useMemo(() => {
    const rows: SampleQcRow[] = [];
    const counts: Record<RerunAction, number> = {
      "re-prep": 0,
      "re-pool": 0,
      "pool-repeat": 0,
      "re-extract": 0,
      partial: 0,
    };
    for (const s of qc.samples) {
      const cls = classifyRerunAction(s, qcThresholds);
      if (cls) {
        rows.push(s);
        counts[cls.action] += 1;
      }
    }
    return { rows, counts };
  }, [qc.samples, qcThresholds]);

  const depthSkew = useMemo(() => computeDepthSkew(qc.samples), [qc.samples]);

  // Per-sample demux/Pass-1 counters for TSV exports. Records saved before the native-demux summary
  // have no such counters, so those cells stay blank.
  const pass1CountsBySample = useMemo(() => {
    const m = new Map<string, (string | number)[]>();
    for (const d of run.demuxSummaries) {
      m.set(
        d.sample,
        [d.dropped_primer_dimer, d.pairs_merged, d.pairs_joined, d.pairs_dropped_ee, d.pairs_dropped_n].map(
          (v) => v ?? ""
        )
      );
    }
    return m;
  }, [run.demuxSummaries]);
  const pass1Cells = (sample: string) => pass1CountsBySample.get(sample) ?? ["", "", "", "", ""];

  const isModifiedBuiltIn =
    Boolean(activeQcProfile.builtIn) && !thresholdsEqual(qcThresholds, activeQcProfile.thresholds);

  const sub: RunSubTab = viewState.tab;
  const brushedSamples = useMemo(
    () => new Set(viewState.brushedSamples),
    [viewState.brushedSamples]
  );
  const brushedLoci = useMemo(
    () => new Set(viewState.brushedLoci),
    [viewState.brushedLoci]
  );

  const actionsRef = useRef<HTMLDivElement>(null);
  const issuesRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDraftName(run.name);
    setEditingName(false);
  }, [run.id, run.name]);

  useEffect(() => {
    if (editingName) {
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
    }
  }, [editingName]);

  const startRename = () => {
    setDraftName(run.name);
    setEditingName(true);
  };

  const commitRename = () => {
    const trimmed = draftName.trim();
    setEditingName(false);
    if (trimmed && trimmed !== run.name) {
      onRenameRun(run.id, trimmed);
    } else {
      setDraftName(run.name);
    }
  };

  const cancelRename = () => {
    setDraftName(run.name);
    setEditingName(false);
  };

  useEffect(() => {
    setRecallPriorId(run.prior?.id ?? "none");
    setRecallLog10p(run.options.log10p);
    setRecallDbWeight(run.options.dbWeight);
  }, [run.id, run.prior?.id, run.options.log10p, run.options.dbWeight]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!actionsRef.current?.contains(target) && !issuesRef.current?.contains(target)) {
        setOpenPop(null);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  const viewStateRef = useRef(viewState);
  viewStateRef.current = viewState;
  const metadataDirtyRef = useRef(false);

  const patchView = (
    patch: Partial<RunViewState>,
    mode: "push" | "replace" | "none" = "push"
  ) => {
    const cur = viewStateRef.current;
    const next = { ...cur, ...patch };
    const leavingMetadata =
      cur.tab === "samples" &&
      cur.sampleMode === "metadata" &&
      (next.tab !== "samples" || next.sampleMode !== "metadata");
    if (leavingMetadata && metadataDirtyRef.current) {
      if (typeof window !== "undefined" && !window.confirm("You have unsaved metadata edits. Leave without saving?")) {
        return;
      }
      metadataDirtyRef.current = false;
    }
    viewStateRef.current = next;
    onChangeView(next, mode);
  };

  // Cross-link navigation helpers (each pushes a browser history step)
  const openSampleMetadataEditor = () =>
    patchView({ tab: "samples", sampleMode: "metadata", expandedSample: null }, "push");

  const jumpToSample = (sample: string) => {
    patchView(
      {
        tab: "samples",
        sampleMode: "calls",
        sampleFilter: "all",
        sampleQuery: "",
        // Keep the shared brush so returning to the previous tab restores its scope.
        brushedSamples: viewStateRef.current.brushedSamples,
        expandedSample: sample,
      },
      "push"
    );
  };

  const jumpToSamplesFilter = (filter: SampleFilterPreset, query = "") => {
    patchView(
      {
        tab: "samples",
        sampleMode: "calls",
        sampleFilter: filter,
        sampleQuery: query,
        brushedSamples: [],
        expandedSample: null,
      },
      "push"
    );
  };

  const jumpToBrushedSamples = (ids: Set<string>) => {
    patchView(
      {
        tab: "samples",
        sampleMode: "calls",
        sampleFilter: "all",
        sampleQuery: "",
        brushedSamples: [...ids],
        expandedSample: null,
      },
      "push"
    );
  };

  const openSampleInResistance = (sample: string) => {
    patchView(
      {
        ...tabSwitchPatch(viewStateRef.current, "resistance"),
        resView: "matrix",
        resQuery: "",
        resGene: "all",
        resDiscordantOnly: false,
        resSelection: formatResSelection({ kind: "sample", sample }),
      },
      "push"
    );
  };

  const openMarkerInResistance = (gene: string, aaPosition: number) => {
    patchView(
      {
        ...tabSwitchPatch(viewStateRef.current, "resistance"),
        // The marker's row must be visible: Overview, unfiltered.
        resView: "overview",
        resGene: "all",
        resQuery: "",
        resDiscordantOnly: false,
        resSelection: formatResSelection({ kind: "marker", gene, aaPosition, allele: null }),
      },
      "push"
    );
  };

  const jumpToLocus = (locus: string) => {
    patchView(
      {
        tab: "loci",
        locusPool: "all",
        locusStatus: "all",
        brushedLoci: [],
        locusQuery: locus,
        expandedLocus: locus,
      },
      "push"
    );
  };

  const jumpToLociFilter = (opts: { pool?: string; status?: LocusStatusFilter }) => {
    patchView(
      {
        tab: "loci",
        locusQuery: "",
        brushedLoci: [],
        locusPool: opts.pool ?? "all",
        locusStatus: opts.status ?? "all",
        expandedLocus: null,
      },
      "push"
    );
  };

  const applyReasonTarget = (target: NonNullable<QcVerdictReason["target"]>) => {
    if (target.tab === "samples") {
      if (target.sample) {
        jumpToSample(target.sample);
      } else {
        jumpToSamplesFilter(target.filter ?? "all", target.query ?? "");
      }
    } else {
      jumpToLociFilter({ pool: target.pool, status: target.status });
    }
  };

  const exportSamplesTsv = (rows: SampleQcRow[], label = "selected") => {
    const indexContext = buildIndexContext(run.sampleMeta, flowcellOf(run.demuxSummaries));
    const header =
      "sample\trole\tplate\twell\tstatus\tstatus_label\tinput_pairs\tdropped_primer_dimer\tpairs_merged\tpairs_joined\tpairs_dropped_ee\tpairs_dropped_n\tmerge_pct\tloci_called\tloci_total\tmedian_depth\test_genomes\tmoi\tdensity\tflag_count\tflags\t" +
      INDEX_EXPORT_COLUMNS.join("\t");
    const body = rows.map((s) => {
      const mRate = s.mergeRate ?? (s.inputPairs > 0 ? s.mergedPairs / s.inputPairs : 0);
      return [
        s.sample,
        s.role,
        s.plate ?? "",
        s.well ?? "",
        s.status,
        s.statusLabel ?? "",
        s.inputPairs,
        ...pass1Cells(s.sample),
        s.inputPairs > 0 ? (mRate * 100).toFixed(1) : "",
        s.lociCalled,
        s.lociTotal,
        s.medianDepth,
        hasMeaningfulGenomes(s) ? s.genomes.toFixed(1) : "",
        s.role === "neg" ? "" : s.moi,
        typeof s.density === "number" ? s.density : "",
        s.flagCount,
        s.flagTypes.join(";"),
        ...indexExportCells(indexContext, s.sample),
      ].join("\t");
    });
    const tsv = [header, ...body].join("\n") + "\n";
    triggerDownload(
      new Blob([tsv], { type: "text/tab-separated-values" }),
      `${run.name}_samples_${label}.tsv`
    );
    usageAnalytics.recordExport("samples-tsv", "download");
    onNotify(`Exported ${rows.length} samples to TSV`);
  };

  const exportRerunListTsv = (rows: SampleQcRow[] = rerunSummary.rows) => {
    setOpenPop(null);
    const header =
      "sample\tplate\twell\trecommended_action\tstatus\treason\tmissing_pools\tloci_called\tloci_total\tloci_pct\tmedian_depth\tmerged_pairs";
    const body = rows.map((s) => {
      const cls = classifyRerunAction(s, qcThresholds);
      const pct = s.lociTotal > 0 ? Math.floor((s.lociCalled / s.lociTotal) * 100) : 0;
      return [
        s.sample,
        s.plate ?? "",
        s.well ?? "",
        cls?.label ?? s.statusLabel ?? s.status,
        s.statusLabel ?? s.status,
        s.statusReason ?? "",
        (s.poolDropouts ?? []).join(","),
        s.lociCalled,
        s.lociTotal,
        pct,
        s.medianDepth,
        s.mergedPairs,
      ].join("\t");
    });
    const tsv = [header, ...body].join("\n") + "\n";
    triggerDownload(
      new Blob([tsv], { type: "text/tab-separated-values" }),
      `${run.name}_rerun_list.tsv`
    );
    usageAnalytics.recordExport("rerun-list", "download");
    onNotify(`Exported ${rows.length} re-run candidate${rows.length === 1 ? "" : "s"} to TSV`);
  };

  const handleDownloadCleanCalls = async () => {
    setOpenPop(null);
    const callsOut = run.outputs.find((o) => o.fileName === "calls.tsv");
    if (!callsOut) {
      onNotify("No calls.tsv available for this run");
      return;
    }
    setExporting(true);
    try {
      const rawText = await readRunOutputText(run.id, callsOut.opfsKey);
      const res = buildCleanCallsTsv(rawText, qc);
      if (res.callCount === 0) {
        onNotify("No passing clean calls under current QC thresholds");
        return;
      }
      triggerDownload(
        new Blob([res.tsv], { type: "text/tab-separated-values" }),
        `${run.name}_clean_calls.tsv`
      );
      usageAnalytics.recordExport("clean-calls", "download");
      onNotify(
        `Exported ${res.callCount.toLocaleString()} clean calls across ${res.sampleCount} passing samples`
      );
    } catch (err) {
      usageAnalytics.recordError("export-failed");
      onNotify(err instanceof Error ? err.message : "Clean calls export failed");
    } finally {
      setExporting(false);
    }
  };

  const exportLociTsv = (rows: LocusQcRow[], label = "selected") => {
    const header =
      "locus\tpool\tsamples_covered\ttotal_samples\tdropout_pct\tpassing_covered\tpassing_total\tpassing_dropout_pct\tmedian_called_depth\tunique_alleles\tstatus";
    const body = rows.map((l) =>
      [
        l.locus,
        l.pool,
        l.samplesCovered,
        l.totalSamples,
        l.dropoutPct,
        l.passingCovered ?? "",
        l.passingTotal ?? "",
        l.passingDropoutPct ?? "",
        l.medianDepth,
        l.uniqueAlleles,
        l.statusLabel ?? l.status,
      ].join("\t")
    );
    const tsv = [header, ...body].join("\n") + "\n";
    triggerDownload(
      new Blob([tsv], { type: "text/tab-separated-values" }),
      `${run.name}_loci_${label}.tsv`
    );
    usageAnalytics.recordExport("loci-tsv", "download");
    onNotify(`Exported ${rows.length} loci to TSV`);
  };

  const handleDownloadSingle = async (fileName: string, opfsKey: string) => {
    setOpenPop(null);
    setExporting(true);
    try {
      const bytes = await readRunOutputBytes(run.id, opfsKey);
      const mime = fileName.endsWith(".json") ? "application/json" : "text/tab-separated-values";
      triggerDownload(
        new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
          type: mime,
        }),
        `${run.name}_${fileName}`
      );
      usageAnalytics.recordExport("single-file", "download");
      onNotify(`Exported ${fileName}`);
    } catch (err) {
      usageAnalytics.recordError("export-failed");
      onNotify(err instanceof Error ? err.message : "Export failed");
    } finally {
      setExporting(false);
    }
  };

  const destinationExport = useDestinationExport({
    request: {
      source: { run, qc, profile: activeQcProfile },
      reader: opfsRunBundleReader(run.id),
      notify: onNotify,
      download: triggerDownload,
    },
    onReceipt: (receipt) => {
      usageAnalytics.recordExport(
        receipt.provider === "zip" ? "zip" : "remote",
        classifyExportDestination(receipt.provider),
      );
      onRecordExport(run.id, receipt);
    },
  });

  const handleExportTo = (destination: ExportDestinationPlugin<unknown>) => {
    setOpenPop(null);
    destinationExport.start(destination);
  };

  const handleApplyRecall = async () => {
    let targetPriorId: string | null = recallPriorId === "none" ? null : recallPriorId;
    if (recallPriorId === "__from_runs__") {
      if (recallPriorRunIds.length === 0) {
        onNotify("Select at least one other run to build a prior.");
        return;
      }
      setBuildingRecallPrior(true);
      try {
        const built = await onBuildPriorFromRuns(recallPriorRunIds);
        targetPriorId = built.id;
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Failed to build prior from runs");
        return;
      } finally {
        setBuildingRecallPrior(false);
      }
    }
    setOpenPop(null);
    onRecall(targetPriorId, {
      ...run.options,
      log10p: recallLog10p,
      dbWeight: recallDbWeight,
    });
  };

  const verdictLabel =
    qc.verdict === "pass"
      ? { text: "QC Passed", cls: "ok" }
      : qc.verdict === "warn"
        ? { text: "Review Warnings", cls: "warn" }
        : { text: "QC Failed", cls: "err" };

  const reasons: QcVerdictReason[] = qc.reasons ?? [];

  const totalRawBytes = run.outputs.reduce((a, o) => a + o.rawBytes, 0);

  // Consistent locus denominator across KPIs & sample table
  const locusDenom = qc.samples[0]?.lociTotal ?? run.panel.targetCount;
  const displayPassRate = qc.clinicalPassRate ?? qc.passRate;
  const displayPassed = qc.clinicalPassed ?? qc.passedSamples;
  const displayTotal = qc.clinicalTotal ?? qc.nonNegSamples;
  const passSubCls =
    displayPassRate >= qcThresholds.runPassRateWarnPct
      ? "ok"
      : displayPassRate >= qcThresholds.runPassRateFailPct
        ? "warn"
        : "err";

  const poolNames = useMemo(
    () => (qc.pools ? qc.pools.map((p) => p.pool) : [...new Set(qc.loci.map((l) => l.pool))]),
    [qc.pools, qc.loci]
  );

  // Exclude species-only pools (every locus a species marker) from the Overview pool KPI summary
  const mainPools = useMemo(() => {
    const pools = qc.pools ?? [];
    if (pools.length <= 1) return pools;
    const filtered = pools.filter((p) => {
      const pLoci = qc.loci.filter((l) => l.pool === p.pool);
      return pLoci.some((l) => !l.isSpeciesMarker);
    });
    return filtered.length > 0 ? filtered : pools;
  }, [qc.pools, qc.loci]);

  const controlsOk =
    (qc.negTotal === 0 || qc.negClean === qc.negTotal) &&
    (qc.posTotal === 0 || qc.posOk === qc.posTotal);
  const controlsFail = qc.negTotal > 0 && qc.negClean < qc.negTotal;
  const isTableTab = sub === "samples" || sub === "loci" || sub === "resistance";
  const completedProgress = useMemo(() => buildCompletedProgressFromRun(run), [run]);
  const issueReasons = useMemo(
    () => reasons.filter((r) => r.severity === "fail" || r.severity === "warn"),
    [reasons]
  );
  const indexNote = useMemo(
    () => runIndexNote(buildIndexContext(run.sampleMeta, flowcellOf(run.demuxSummaries))),
    [run.sampleMeta, run.demuxSummaries]
  );
  const keptRatePct =
    qc.funnel.input > 0 ? ((qc.funnel.kept / qc.funnel.input) * 100).toFixed(1) : null;
  const contamNegs = useMemo(
    () => qc.samples.filter((s) => s.status === "neg-fail"),
    [qc.samples]
  );
  const majorContamNegs = contamNegs.filter((s) => s.lociCalled >= 10 || s.mergedPairs >= 500).length;
  const traceContamNegs = contamNegs.length - majorContamNegs;

  const resistanceClinicalCohort = useMemo(
    () =>
      resolveCohort({
        samples: qc.samples,
        scope: resistance.settings.cohortScope,
        brushed: brushedSamples,
      }),
    [qc.samples, resistance.settings.cohortScope, brushedSamples]
  );

  // Validate `resGroupBy` once against stratifiable cohort fields so ResistanceTab, quick exports,
  // Export Studio, and the nf-core/plasmodiumdrugres ZIP bundle always share one `effectiveGroupBy`.
  const resistanceGroupFields = useMemo(
    () =>
      getStratifiableFields(
        [...resistanceClinicalCohort.scoped].map((s) => run.sampleMeta[s] ?? { sample: s })
      ),
    [resistanceClinicalCohort.scoped, run.sampleMeta]
  );
  const effectiveGroupBy =
    viewState.resGroupBy && resistanceGroupFields.some((f) => f.id === viewState.resGroupBy)
      ? viewState.resGroupBy
      : null;

  // Resistance toolbar `Export ▾`: synced 1:1 quick exports + Linked Export Studio handoff.
  const resistanceExportKinds: ResistanceExportKind[] =
    onRunProjection && hasAaCalls
      ? ["summary", "prevalence", "haplotypes", "matrix", "novel", "controls", "resmarker", "resmarker_mhap", "studio"]
      : [];

  /** Novel variants / control validation TSVs, built from the projected bundle the tab shows. */
  const downloadResistanceTableTsv = (kind: "novel" | "controls") => {
    const b = resistanceBundle.bundle;
    if (!b) {
      onNotify("Resistance calls are still loading; try again in a moment.");
      return;
    }
    const tsvCell = (v: string | number | boolean | null | undefined) =>
      v === null || v === undefined ? "" : String(v).replace(/[\t\r\n]+/g, " ");
    const lines: string[] = [];
    const push = (cols: Array<string | number | boolean | null | undefined>) => lines.push(cols.map(tsvCell).join("\t"));
    if (kind === "novel") {
      const rows = buildNovelVariantRows(b.novel_variants, {
        cohort: resistanceClinicalCohort.samples,
        positiveControls: new Set(qc.samples.filter((s) => s.role === "pos").map((s) => s.sample)),
        categories: resistance.settings.categories,
        minReads: resistance.settings.minReads,
        minSharePct: resistance.settings.minSharePct,
        showLowSupport: true,
      });
      push(["gene", "aa_position", "ref_aa", "aa", "change", "effect", "category", "n_samples", "max_share", "total_reads", "in_k13_propeller", "in_positive_controls", "low_support", "flags", "carriers"]);
      for (const r of rows) {
        push([
          r.gene,
          r.aaPosition,
          r.refAa,
          r.aa,
          r.change,
          r.effect,
          r.category,
          r.samples,
          r.maxShare.toFixed(4),
          r.totalReads,
          r.inK13Propeller,
          r.inControls,
          r.lowSupport,
          r.flags.join(","),
          r.carriers.map((c) => `${c.sample}:${c.share.toFixed(3)}:${c.reads}`).join(","),
        ]);
      }
    } else {
      const view = buildControlsView({
        qcSamples: qc.samples,
        sampleMeta: run.sampleMeta,
        validations: b.control_validations,
        leaks: b.negative_control_leaks,
        calls: resistanceBundle.calls,
      });
      push(["role", "sample", "strain", "control_verdict", "target", "expected", "observed", "call_status", "check_verdict", "reads"]);
      for (const p of view.positives) {
        if (p.checks.length === 0) push(["pos", p.sample, p.strain ?? p.strainNote ?? "", p.verdictText, "", "", "", "", "", ""]);
        for (const c of p.checks) {
          push(["pos", p.sample, p.strain ?? p.strainNote ?? "", p.verdictText, c.targetKey, c.expected ?? "", c.observed, c.status, c.verdict, c.totalReads]);
        }
      }
      for (const n of view.negatives) {
        if (n.leaks.length === 0) push(["neg", n.sample, "", n.verdictText, "", "", "", "", "clean", 0]);
        for (const l of n.leaks) {
          push(["neg", n.sample, "", n.verdictText, `${l.gene}:${l.aa_position}`, "", l.genotype, l.status, "leak", l.total_reads]);
        }
      }
    }
    const fileName = `${run.name}_resistance_${kind === "novel" ? "novel_variants" : "controls"}.tsv`.replace(/[^\w.-]+/g, "_");
    triggerDownload(new Blob([lines.join("\n") + "\n"], { type: "text/tab-separated-values;charset=utf-8" }), fileName);
    usageAnalytics.recordExport("resistance-output", "download");
    onNotify(`Downloaded ${fileName} (${Math.max(0, lines.length - 1).toLocaleString()} rows)`);
  };

  const handleResistanceExport = (kind: ResistanceExportKind) => {
    if (!onRunProjection || !hasAaCalls) return;
    if (kind === "novel" || kind === "controls") {
      downloadResistanceTableTsv(kind);
      return;
    }
    if (kind === "studio") {
      setExportModalSeed({
        source: "resistance-tab",
        settings: resistance.settings,
        profileId: resistance.profile.id,
        profileName: resistance.profile.name,
        modified: resistance.modified,
        scope: resistance.scope,
        fingerprint: resistance.fingerprint,
        groupBy: effectiveGroupBy,
      });
      setExportModalOpen(true);
      return;
    }
    const formatByKind: Record<Exclude<ResistanceExportKind, "studio" | "novel" | "controls">, ResistanceExportOutputFormat> = {
      summary: "summary",
      prevalence: "allele_prev",
      haplotypes: "haplotype_prev",
      matrix: "matrix",
      resmarker: "resmarker",
      resmarker_mhap: "resmarker_mhap",
    };
    const resistanceFormat = formatByKind[kind];
    const exportSettings = normalizeExportSettings({
      ...resistanceSettingsToExportSettings(resistance.settings),
      resistanceFormat,
      resistanceLink: { profileId: resistance.profile.id, profileName: resistance.profile.name },
    });
    const { universe, cohort } = buildResistanceExportCohort({
      samples: qc.samples,
      sampleMeta: run.sampleMeta,
      cohortScope: resistance.settings.cohortScope,
      brushedSamples,
      groupBy: effectiveGroupBy,
    });
    const fileName = buildExportProfileFilename(
      run.name,
      resistance.profile.name,
      exportSettings,
      resistance.modified || !resistance.profile.builtIn,
      resistance.modified ? resistance.fingerprint : null
    );
    setExporting(true);
    void onRunProjection({
      ...exportSettingsToProjectOptions(exportSettings),
      universe,
      cohort,
    })
      .then((res) => {
        const blob = new Blob([res.primaryTsv], { type: "text/tab-separated-values;charset=utf-8" });
        triggerDownload(blob, fileName);
        usageAnalytics.recordExport("resistance-output", "download");
        const rows = Math.max(0, res.primaryTsv.split(/\r?\n/).filter(Boolean).length - 1);
        onNotify(`Downloaded ${fileName} (${rows.toLocaleString()} rows)`);
      })
      .catch((err) => {
        usageAnalytics.recordError("export-failed");
        onNotify(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => setExporting(false));
  };

  const pdrDisabledReason = plasmodiumDrugResDisabledReason({
    hasRichOutputs,
    eligibleClinicalCount: resistanceClinicalCohort.samples.size,
    hasProjection: Boolean(onRunProjection),
  });

  const handleExportPlasmodiumDrugRes = async (override?: PlasmodiumDrugResExportOverride) => {
    if (!onRunProjection || !hasRichOutputs) {
      onNotify(
        plasmodiumDrugResDisabledReason({
          hasRichOutputs,
          eligibleClinicalCount: resistanceClinicalCohort.samples.size,
          hasProjection: Boolean(onRunProjection),
        }) ?? "Cannot export nf-core/plasmodiumdrugres bundle."
      );
      return;
    }
    const effectiveRes = resolvePlasmodiumDrugResOverride(resistance, override);
    setExporting(true);
    try {
      const panel: MergedPanelPayload = resolvePanel
        ? resolvePanel()
        : run.panel.pools && run.panel.pools.length > 0
          ? buildEmbeddedPanel(run.panel.pools, run.panel.id, run.panel.label)
          : resolvePresetPanel(run.panel.id);
      const bundle = await buildPlasmodiumDrugResBundle({
        run,
        panel,
        resistance: effectiveRes,
        qcSamples: qc.samples,
        qcProfileName: activeQcProfile.name,
        brushedSamples,
        groupBy: effectiveGroupBy,
        projectAlleles: (opts) => onRunProjection({ ...opts, channel: "plasmodiumdrugres" }),
      });
      triggerDownload(bundle.blob, bundle.filename);
      usageAnalytics.recordExport("resistance-output", "download");
      onNotify(
        `Downloaded ${bundle.filename} (${bundle.counts.specimens} specimens, ${bundle.counts.loci} loci, ${bundle.counts.groups} groups)`
      );
    } catch (err) {
      usageAnalytics.recordError("export-failed");
      onNotify(`Bundle export failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  };

  const resistanceExtraExportItems: ExtraResistanceExportItem[] = [
    {
      id: "plasmodiumdrugres",
      label: "nf-core/plasmodiumdrugres Bundle (.zip)",
      disabled: exporting || pdrDisabledReason !== null,
      title:
        pdrDisabledReason ??
        `Download ready-to-run nf-core/plasmodiumdrugres ZIP bundle (${resistanceClinicalCohort.samples.size} clinical specimens)`,
      onClick: () => void handleExportPlasmodiumDrugRes(),
    },
  ];

  const switchTab = (nextTab: RunSubTab) => {
    patchView(
      {
        ...tabSwitchPatch(viewState, nextTab),
        ...(nextTab !== "samples" ? { sampleMode: "calls" as const } : {}),
      },
      "push"
    );
  };

  return (
    <div className={`run-workspace ${isTableTab ? "fill" : ""}`}>
      {/* Run header (all tabs) */}
      <div className="run-header-wrap">
        <div className="run-header-top">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
            {editingName ? (
              <span className="run-title-edit">
                <input
                  ref={nameInputRef}
                  type="text"
                  className="run-title-input compact-title"
                  aria-label="Run name"
                  value={draftName}
                  maxLength={120}
                  onChange={(e) => setDraftName(e.target.value)}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitRename();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      cancelRename();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn ghost sm"
                  style={{ padding: 4 }}
                  title="Save name (Enter)"
                  aria-label="Save run name"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={commitRename}
                >
                  <Check size={13} style={{ color: "var(--ok)" }} />
                </button>
                <button
                  type="button"
                  className="btn ghost sm"
                  style={{ padding: 4 }}
                  title="Cancel (Esc)"
                  aria-label="Cancel rename"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={cancelRename}
                >
                  <X size={13} />
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="run-title-btn"
                title="Click to rename run"
                onClick={startRename}
              >
                <span className="page-title compact-title">{run.name}</span>
                <Pencil size={12} className="run-title-pencil" aria-hidden="true" />
              </button>
            )}
            <span className={`pill ${verdictLabel.cls}`}>{verdictLabel.text}</span>
            {issueReasons.length > 0 && (
              <div style={{ position: "relative" }} ref={issuesRef}>
                <button
                  type="button"
                  className={`reason-chip ${issueReasons.some((r) => r.severity === "fail") ? "fail" : "warn"}`}
                  style={{ padding: "2px 8px", fontSize: 11.5 }}
                  onClick={() => setOpenPop((p) => (p === "issues" ? null : "issues"))}
                >
                  <span>
                    {issueReasons.length} issue{issueReasons.length === 1 ? "" : "s"}
                  </span>
                  <ChevronDown size={11} />
                </button>
                {openPop === "issues" && (
                  <div className="popover" style={{ left: 0, right: "auto", width: 356, gap: 6, padding: 10 }}>
                    <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--fg-2)" }}>
                      Verdict Reasons
                    </div>
                    {reasons.map((r, idx) => (
                      <button
                        key={idx}
                        type="button"
                        className={`reason-chip ${r.severity}`}
                        style={{ width: "100%", justifyContent: "space-between", borderRadius: "var(--r-sm)", textAlign: "left" }}
                        disabled={!r.target}
                        onClick={() => {
                          setOpenPop(null);
                          if (r.target) applyReasonTarget(r.target);
                        }}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          <span className={`reason-dot ${r.severity}`} />
                          <span>{r.text}</span>
                        </span>
                        {r.target && <ArrowRight size={11} style={{ flexShrink: 0, opacity: 0.7 }} />}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            <span
              className="compact-meta"
              title={[
                `${run.sampleNames.length} samples`,
                run.panel.label,
                qc.detectedPlatforms?.length ? qc.detectedPlatforms.join(" / ") : null,
                run.prior ? `Prior: ${run.prior.name}` : null,
                formatDuration(run.timingsMs.total),
              ]
                .filter(Boolean)
                .join(" · ")}
            >
              {run.sampleNames.length} samples · {run.panel.label}
              {run.prior ? ` · Prior: ${run.prior.name}` : ""}
            </span>
          </div>

          <div className="actions-wrap" ref={actionsRef}>
            <button
              type="button"
              className="btn sm"
              title="Configure global QC threshold profiles"
              onClick={() => setOpenPop((p) => (p === "rules" ? null : "rules"))}
            >
              <SlidersHorizontal size={13} />
              <span>
                QC profile: {activeQcProfile.name}
                {isModifiedBuiltIn ? "*" : ""}
              </span>
            </button>

            <button
              type="button"
              className="btn"
              disabled={!run.hasEvidenceCache}
              title={
                recallUnavailableReason(run) ??
                (busy ? "Queue a Pass-2 re-call after the active run finishes" : "Re-call instantly from cached Pass-1 evidence")
              }
              onClick={() => setOpenPop((p) => (p === "recall" ? null : "recall"))}
            >
              <RefreshCw size={13} /> Re-call
            </button>

            <button
              type="button"
              className="btn primary"
              disabled={exporting || destinationExport.busy}
              onClick={() => setOpenPop((p) => (p === "export" ? null : "export"))}
            >
              <Download size={13} /> Export <ChevronDown size={13} />
            </button>

            <button
              type="button"
              className="btn danger sm"
              title="Delete run from local storage"
              aria-label="Delete run from local storage"
              onClick={() => onDeleteRun(run.id)}
            >
              <Trash2 size={14} />
            </button>

            {openPop === "rules" && (
              <QcThresholdsPopover
                profiles={qcProfiles}
                activeProfile={activeQcProfile}
                thresholds={qcThresholds}
                onSelectProfile={onSelectQcProfile}
                onChangeThresholds={onChangeQcThresholds}
                onSaveAsNewProfile={onSaveNewQcProfile}
                onDeleteProfile={onDeleteQcProfile}
                onResetProfile={onResetQcProfile}
                onClose={() => setOpenPop(null)}
              />
            )}

            {openPop === "recall" && (
              <div className="popover" style={{ width: 320 }}>
                <div style={{ fontWeight: 600, fontSize: 13 }}>Instant Re-call from Cache</div>
                <div style={{ fontSize: 11.5, color: "var(--fg-2)", marginTop: -6 }}>
                  Re-runs Pass 2 using cached Pass-1 evidence ({formatBytes(run.evidenceBytes)}) without re-demuxing.
                </div>
                <div className="field">
                  <label>Allele Prior</label>
                  <select
                    value={recallPriorId}
                    disabled={buildingRecallPrior}
                    onChange={(e) => {
                      const v = e.target.value;
                      setRecallPriorId(v);
                      if (v === "__from_runs__" && recallPriorRunIds.length === 0 && otherEligibleRuns.length > 0) {
                        const samePanel = otherEligibleRuns.filter((r) => r.panel.id === run.panel.id);
                        setRecallPriorRunIds(
                          (samePanel.length > 0 ? samePanel : [otherEligibleRuns[0]!]).map((r) => r.id)
                        );
                      }
                    }}
                  >
                    <option value="none">None (neutral prior)</option>
                    {otherEligibleRuns.length > 0 && (
                      <option value="__from_runs__">
                        Use other runs as prior ({otherEligibleRuns.length} available)…
                      </option>
                    )}
                    {priors.length > 0 && (
                      <optgroup label="Saved Prior Snapshots">
                        {priors.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name} ({p.rowCount.toLocaleString()})
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </div>
                {recallPriorId === "__from_runs__" && otherEligibleRuns.length > 0 && (
                  <div className="prior-run-picker" style={{ maxHeight: 136 }}>
                    {otherEligibleRuns.map((r) => {
                      const checked = recallPriorRunIds.includes(r.id);
                      return (
                        <label key={r.id} className={`prior-run-row ${checked ? "checked" : ""}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setRecallPriorRunIds((prev) =>
                                prev.includes(r.id) ? prev.filter((x) => x !== r.id) : [...prev, r.id]
                              )
                            }
                          />
                          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {r.name}
                          </span>
                          <span style={{ fontSize: 10.5, color: "var(--fg-3)", fontFamily: "var(--f-mono)" }}>
                            {r.sampleNames.length}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}
                <div className="field">
                  <label>
                    log10p threshold <span className="hint">{recallLog10p.toFixed(1)}</span>
                  </label>
                  <input
                    type="range"
                    min={3}
                    max={8}
                    step={0.5}
                    value={recallLog10p}
                    onChange={(e) => setRecallLog10p(Number(e.target.value))}
                  />
                </div>
                {recallPriorId !== "none" && (
                  <div className="field">
                    <label>
                      db_weight <span className="hint">{recallDbWeight.toFixed(1)}</span>
                    </label>
                    <input
                      type="range"
                      min={0}
                      max={2}
                      step={0.1}
                      value={recallDbWeight}
                      onChange={(e) => setRecallDbWeight(Number(e.target.value))}
                    />
                  </div>
                )}
                <button
                  type="button"
                  className="btn primary"
                  style={{ justifyContent: "center" }}
                  disabled={buildingRecallPrior || (recallPriorId === "__from_runs__" && recallPriorRunIds.length === 0)}
                  onClick={() => void handleApplyRecall()}
                >
                  {buildingRecallPrior ? "Building Prior…" : busy ? "Queue Re-call" : "Apply & Re-call"}
                </button>
              </div>
            )}

            {openPop === "export" && (
              <div
                className="popover"
                style={{ width: 310, gap: 4, padding: 8 }}
                onMouseLeave={() => setHoveredExport(null)}
              >
                {rerunSummary.rows.length > 0 && (
                  <button
                    type="button"
                    className="pop-item"
                    onMouseEnter={() => setHoveredExport({ kind: "rerun" })}
                    onFocus={() => setHoveredExport({ kind: "rerun" })}
                    onClick={() => exportRerunListTsv(rerunSummary.rows)}
                  >
                    <strong>Re-run Pick List (.tsv)</strong>
                    <small>{rerunSummary.rows.length} samples</small>
                  </button>
                )}
                <button
                  type="button"
                  className="pop-item"
                  disabled={displayPassed === 0}
                  onMouseEnter={() => setHoveredExport({ kind: "clean" })}
                  onFocus={() => setHoveredExport({ kind: "clean" })}
                  onClick={() => void handleDownloadCleanCalls()}
                >
                  <strong>Clean Allele Calls (.tsv)</strong>
                  <small>{displayPassed} passing</small>
                </button>
                {exportDestinations.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    className="pop-item"
                    onMouseEnter={() => setHoveredExport({ kind: "destination", id: d.id })}
                    onFocus={() => setHoveredExport({ kind: "destination", id: d.id })}
                    onClick={() => handleExportTo(d)}
                  >
                    <span>{d.label}</span>
                    {d.id === "zip" && <small>{formatBytes(totalRawBytes)}</small>}
                  </button>
                ))}
                {runActions.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    className="pop-item"
                    onMouseEnter={() => setHoveredExport({ kind: "action", id: a.id })}
                    onFocus={() => setHoveredExport({ kind: "action", id: a.id })}
                    onClick={() => {
                      setOpenPop(null);
                      setActiveRunAction(a);
                    }}
                  >
                    <span>{a.label}</span>
                  </button>
                ))}
                <div style={{ height: 1, background: "var(--bd)", margin: "4px 0" }} />
                {canOpenExportStudio ? (
                  <>
                    {[
                      ...customExportProfiles,
                      ...exportProfiles.filter(
                        (p) =>
                          p.id === "builtin:mad4hatter-core" ||
                          p.id === "builtin:mad4hatter-legacy-trf" ||
                          (hasAaCalls && p.id === "builtin:resistance-summary")
                      ),
                    ].map((p) => {
                      const disabled =
                        (p.settings.dataset === "resistance" && !hasAaCalls) ||
                        (p.settings.dataset === "alleles" && !hasRichOutputs);
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className="pop-item"
                          disabled={disabled || exporting}
                          onMouseEnter={() => setHoveredExport({ kind: "profile", id: p.id })}
                          onFocus={() => setHoveredExport({ kind: "profile", id: p.id })}
                          onClick={() => void handleQuickExportProfile(p)}
                        >
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                            {!p.builtIn && (
                              <Bookmark size={12} style={{ color: "var(--brand)", flexShrink: 0 }} />
                            )}
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {p.name}
                            </span>
                          </span>
                          <small>{p.settings.columns.length} cols</small>
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      className="pop-item"
                      onMouseEnter={() => setHoveredExport({ kind: "custom" })}
                      onFocus={() => setHoveredExport({ kind: "custom" })}
                      onClick={() => {
                        setOpenPop(null);
                        setExportModalSeed(null);
                        setExportModalOpen(true);
                      }}
                    >
                      <strong style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--brand)" }}>
                        <SlidersHorizontal size={13} /> Export Studio…
                      </strong>
                      <small>{exportProfiles.length} presets</small>
                    </button>
                  </>
                ) : onReannotate ? (
                  <button
                    type="button"
                    className="pop-item"
                    disabled={busy || reannotating}
                    onClick={() => {
                      setOpenPop(null);
                      onReannotate();
                    }}
                  >
                    <strong>{reannotating ? "Annotating…" : "Generate Rich & AA Outputs"}</strong>
                    <small>~2s</small>
                  </button>
                ) : null}
                <div style={{ height: 1, background: "var(--bd)", margin: "4px 0" }} />
                {run.outputs.map((o) => (
                  <button
                    key={o.fileName}
                    type="button"
                    className="pop-item"
                    onMouseEnter={() => setHoveredExport({ kind: "output", fileName: o.fileName })}
                    onFocus={() => setHoveredExport({ kind: "output", fileName: o.fileName })}
                    onClick={() => void handleDownloadSingle(o.fileName, o.opfsKey)}
                  >
                    <span>{o.fileName}</span>
                    <small>{formatBytes(o.rawBytes)}</small>
                  </button>
                ))}
                <div
                  style={{
                    marginTop: 4,
                    padding: "7px 9px",
                    borderRadius: "var(--r-sm)",
                    background: "var(--bg-sub)",
                    fontSize: 11.5,
                    lineHeight: 1.4,
                    color: hoveredExport ? "var(--fg-2)" : "var(--fg-3)",
                    minHeight: 44,
                  }}
                >
                  {hoveredExport ? describeExportMenuItem(hoveredExport) : "Hover any export to see what it contains."}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {destinationExport.ui}

      {activeRunAction && (
        <activeRunAction.component
          run={run}
          qc={qc}
          profile={activeQcProfile}
          notify={onNotify}
          onClose={() => setActiveRunAction(null)}
        />
      )}

      {/* Latest export per destination provider (ZIP downloads aren't shown) and import origin */}
      {(latestExports.length > 0 || run.importedFrom) && (
        <div className="alert-banner info" style={{ flexWrap: "wrap", gap: "4px 16px", fontSize: 12 }}>
          {run.importedFrom && (
            <span>
              Imported from {importProviderLabel(run.importedFrom.provider)} · exported{" "}
              {formatRelativeTime(Date.parse(run.importedFrom.exportedAt))} by twain v
              {run.importedFrom.sourceAppVersion}
              {!run.hasEvidenceCache && " · read-only: no Pass-1 evidence, so re-call is off"}
            </span>
          )}
          {latestExports.map((r) => (
            <span key={r.provider}>
              {r.partial ? "Partially exported" : "Exported"} to {r.destinationLabel}{" "}
              {formatRelativeTime(Date.parse(r.exportedAt))}
              {r.includedEvidence ? " (with evidence)" : ""}
              {r.webUrl && (
                <>
                  {" · "}
                  <a href={r.webUrl} target="_blank" rel="noopener noreferrer">
                    Open
                  </a>
                </>
              )}
            </span>
          ))}
        </div>
      )}

      {/* Mixed-run / mixed-chemistry calibration QC warning (Overview only) */}
      {sub === "qc" && (qc.mixedSequencingRuns || qc.mixedChemistry) && (
        <div className="alert-banner warn" style={{ justifyContent: "space-between", alignItems: "center", flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "flex-start", gap: 8, flex: "1 1 320px" }}>
            <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <div>
              <strong>Calibration warning:</strong>{" "}
              {qc.mixedChemistry
                ? "Samples in this run used mixed 2-colour and 4-colour chemistries. "
                : ""}
              {qc.mixedSequencingRuns && qc.detectedRuns && qc.detectedRuns.length > 1
                ? `Detected ${qc.detectedRuns.length} physical sequencing runs (${qc.detectedRuns.join(", ")}). `
                : qc.mixedSequencingRuns
                  ? "One or more FASTQ files contain reads from multiple sequencing runs. "
                  : ""}
              For best error-model accuracy, calibrate each physical sequencing run separately.
            </div>
          </div>
          {qc.detectedRuns && qc.detectedRuns.length > 1 && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {qc.detectedRuns.slice(0, 3).map((rId) => (
                <button
                  key={rId}
                  type="button"
                  className="btn sm"
                  style={{ fontFamily: "var(--f-mono)", fontSize: 11 }}
                  onClick={() => jumpToSamplesFilter("all", rId)}
                >
                  Filter {rId}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Run-level index note: context for contamination triage, never a QC verdict input */}
      {sub === "qc" && indexNote && (
        <div className="alert-banner info" role="note" aria-label="Index note">
          <span>{indexNote.text}</span>
        </div>
      )}

      {/* 5 Subtabs */}
      <div className="subtabs" role="tablist" aria-label="Run views">
        <button
          type="button"
          role="tab"
          aria-selected={sub === "qc"}
          className={`subtab ${sub === "qc" ? "active" : ""}`}
          onClick={() => switchTab("qc")}
        >
          Overview &amp; QC
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={sub === "samples"}
          className={`subtab ${sub === "samples" ? "active" : ""}`}
          onClick={() => switchTab("samples")}
        >
          Samples &amp; Calls ({qc.samples.length})
          {brushedSamples.size > 0 && (
            <span className="pill brand" style={{ marginLeft: 6, fontSize: 10.5, padding: "0 6px" }}>
              {brushedSamples.size}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={sub === "loci"}
          className={`subtab ${sub === "loci" ? "active" : ""}`}
          onClick={() => switchTab("loci")}
        >
          Loci ({qc.loci.length})
          {brushedLoci.size > 0 && (
            <span className="pill brand" style={{ marginLeft: 6, fontSize: 10.5, padding: "0 6px" }}>
              {brushedLoci.size}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={sub === "resistance"}
          className={`subtab ${sub === "resistance" ? "active" : ""}`}
          onClick={() => switchTab("resistance")}
        >
          Resistance
          {brushedSamples.size > 0 && (
            <span className="pill brand" style={{ marginLeft: 6, fontSize: 10.5, padding: "0 6px" }}>
              {brushedSamples.size}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={sub === "processing"}
          className={`subtab ${sub === "processing" ? "active" : ""}`}
          onClick={() => switchTab("processing")}
        >
          Processing
        </button>
      </div>

      {sub === "qc" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {/* KPI cards */}
          <div className="kpi-grid">
            <button
              type="button"
              className="kpi kpi-btn"
              onClick={() => jumpToSamplesFilter(displayPassed < displayTotal ? "review" : "all")}
              title="Click to inspect re-run candidates"
            >
              <div className="kpi-label">Sample Pass Rate</div>
              <div className="kpi-val">{displayPassRate.toFixed(1)}%</div>
              <div className={`kpi-sub ${passSubCls}`}>
                {displayPassed} / {displayTotal} clinical (≥{qcThresholds.samplePassLociPct}% &amp; ≥
                {qcThresholds.sampleMinDepth}×)
              </div>
            </button>

            <button
              type="button"
              className="kpi kpi-btn"
              onClick={() => jumpToLociFilter({})}
              title="Click to inspect locus coverage and depth"
            >
              <div className="kpi-label">Median Called Depth</div>
              <div className="kpi-val">{qc.medianDepth.toLocaleString()}×</div>
              <div className="kpi-sub">
                {qc.medianLociCovered} / {locusDenom} loci median
              </div>
            </button>

            <button
              type="button"
              className="kpi kpi-btn"
              onClick={() => jumpToSamplesFilter("controls")}
              title="Click to triage negative and positive controls"
            >
              <div className="kpi-label">Controls</div>
              <div className="kpi-val">
                {qc.negTotal === 0 && qc.posTotal === 0
                  ? "None"
                  : `${qc.negClean + qc.posOk} / ${qc.negTotal + qc.posTotal}`}
              </div>
              <div className={`kpi-sub ${controlsFail ? "err" : controlsOk ? "ok" : "warn"}`}>
                {qc.negTotal === 0 && qc.posTotal === 0
                  ? "No controls detected"
                  : qc.posTotal > 0
                    ? `${qc.negClean}/${qc.negTotal} neg · ${qc.posOk}/${qc.posTotal} pos`
                    : qc.negClean === qc.negTotal
                      ? "All negatives clean"
                      : `${qc.negTotal - qc.negClean} contaminated`}
              </div>
            </button>

            {mainPools.length > 1 ? (
              <button
                type="button"
                className="kpi kpi-btn"
                onClick={() => {
                  const dropped = mainPools.find((p) => p.samplesWithDropout > 0);
                  jumpToLociFilter(dropped ? { pool: dropped.pool } : {});
                }}
                title="Click to inspect primer pool performance in Loci"
              >
                <div className="kpi-label">Primer Pools</div>
                <div className="kpi-val" style={{ fontSize: 17, lineHeight: 1.3 }}>
                  {mainPools
                    .slice(0, 2)
                    .map((p) => `${p.pool} ${p.medianDepth.toLocaleString()}×`)
                    .join(" · ")}
                </div>
                <div
                  className={`kpi-sub ${
                    mainPools.some((p) => p.samplesWithDropout > 0) ? "warn" : ""
                  }`}
                >
                  {mainPools.some((p) => p.samplesWithDropout > 0)
                    ? mainPools
                        .filter((p) => p.samplesWithDropout > 0)
                        .map((p) => `${p.pool} absent in ${p.samplesWithDropout} samples`)
                        .join(" · ")
                    : mainPools.map((p) => `${p.pool} ${100 - p.medianDropoutPct}% cov`).join(" · ")}
                </div>
              </button>
            ) : (
              <button
                type="button"
                className="kpi kpi-btn"
                onClick={() => jumpToSamplesFilter("flagged")}
                title="Click to inspect samples with flagged minor alleles"
              >
                <div className="kpi-label">Read Retention</div>
                <div className="kpi-val">{keptRatePct ? `${keptRatePct}%` : "—"}</div>
                <div className="kpi-sub">
                  {qc.flaggedCalls > 0
                    ? `${qc.flaggedCalls.toLocaleString()} minor artifact flags`
                    : "No artifact flags"}
                </div>
              </button>
            )}
          </div>

          {/* Actionable Lab Findings: one causal row per decision */}
          {(rerunSummary.rows.length > 0 ||
            contamNegs.length > 0 ||
            (qc.systemicPoolDropouts && qc.systemicPoolDropouts.length > 0) ||
            (depthSkew && depthSkew.ratio >= 25) ||
            (qc.speciesHits && qc.speciesHits.length > 0) ||
            resistanceFindings.length > 0) && (
            <div className="card action-findings-card">
              {resistanceFindings.map((f) => (
                <div key={f.id} className="action-finding-row">
                  <div className="action-finding-text">
                    <span className={`reason-dot ${f.tone === "bio" ? "bio" : "fail"}`} />
                    <span>
                      <strong>{f.id === "k13-validated" ? "Resistance:" : "Resistance controls:"}</strong> {f.message}
                    </span>
                  </div>
                  <div className="action-finding-btns">
                    <button type="button" className="btn ghost sm" onClick={() => patchView({ ...tabSwitchPatch(viewState, "resistance"), ...f.link }, "push")}>
                      View in Resistance ›
                    </button>
                  </div>
                </div>
              ))}
              {qc.systemicPoolDropouts && qc.systemicPoolDropouts.length > 0 && (
                <div className="action-finding-row">
                  <div className="action-finding-text">
                    <span className="reason-dot warn" />
                    <span>
                      <strong>Pool dropout:</strong>{" "}
                      {qc.systemicPoolDropouts
                        .map((d) => `${d.pool} absent in ${d.count}/${d.total} samples`)
                        .join(", ")}
                      {mainPools.find((p) => !qc.systemicPoolDropouts?.some((d) => d.pool === p.pool))
                        ? ` (${mainPools
                            .filter((p) => !qc.systemicPoolDropouts?.some((d) => d.pool === p.pool))
                            .map((p) => `${p.pool} healthy at ${p.medianDepth.toLocaleString()}×`)
                            .join(", ")})`
                        : ""}
                    </span>
                  </div>
                  <div className="action-finding-btns">
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() =>
                        jumpToLociFilter({ pool: qc.systemicPoolDropouts![0]!.pool })
                      }
                    >
                      View {qc.systemicPoolDropouts[0]!.pool} loci <ArrowRight size={11} />
                    </button>
                  </div>
                </div>
              )}

              {contamNegs.length > 0 && (
                <div className="action-finding-row">
                  <div className="action-finding-text">
                    <span className="reason-dot fail" />
                    <span>
                      <strong>Controls:</strong> {contamNegs.length}/{qc.negTotal} negative controls contaminated
                      {majorContamNegs > 0 || traceContamNegs > 0
                        ? ` (${[
                            majorContamNegs > 0 ? `${majorContamNegs} major` : null,
                            traceContamNegs > 0 ? `${traceContamNegs} trace` : null,
                          ]
                            .filter(Boolean)
                            .join(", ")})`
                        : ""}
                    </span>
                  </div>
                  <div className="action-finding-btns">
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => jumpToSamplesFilter("controls")}
                    >
                      Triage controls <ArrowRight size={11} />
                    </button>
                  </div>
                </div>
              )}

              {rerunSummary.rows.length > 0 && (
                <div className="action-finding-row">
                  <div className="action-finding-text">
                    <span className="reason-dot warn" />
                    <span>
                      <strong>Re-run list:</strong> {rerunSummary.rows.length} clinical sample
                      {rerunSummary.rows.length === 1 ? "" : "s"} (
                      {[
                        rerunSummary.counts["re-prep"] > 0
                          ? `${rerunSummary.counts["re-prep"]} re-prep`
                          : null,
                        rerunSummary.counts["re-pool"] > 0
                          ? `${rerunSummary.counts["re-pool"]} re-pool`
                          : null,
                        rerunSummary.counts["pool-repeat"] > 0
                          ? `${rerunSummary.counts["pool-repeat"]} pool repeat`
                          : null,
                        rerunSummary.counts.partial > 0
                          ? `${rerunSummary.counts.partial} partial`
                          : null,
                        rerunSummary.counts["re-extract"] > 0
                          ? `${rerunSummary.counts["re-extract"]} contam`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                      )
                    </span>
                  </div>
                  <div className="action-finding-btns">
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => jumpToSamplesFilter("review")}
                    >
                      Open list
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => exportRerunListTsv(rerunSummary.rows)}
                    >
                      <Download size={11} /> Export TSV
                    </button>
                  </div>
                </div>
              )}

              {depthSkew && depthSkew.ratio >= 25 && (
                <div className="action-finding-row">
                  <div className="action-finding-text">
                    <span className="reason-dot info" />
                    <span>
                      <strong>Pooling balance:</strong> P90/P10 depth ratio {Math.round(depthSkew.ratio).toLocaleString()}×
                      ({depthSkew.p10.toLocaleString()}× to {depthSkew.p90.toLocaleString()}×) — top 10% of samples used{" "}
                      {depthSkew.top10ReadSharePct}% of reads
                    </span>
                  </div>
                  <div className="action-finding-btns">
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => jumpToSamplesFilter("all")}
                    >
                      Inspect depth <ArrowRight size={11} />
                    </button>
                  </div>
                </div>
              )}

              {qc.speciesHits && qc.speciesHits.length > 0 && (
                <div className="action-finding-row">
                  <div className="action-finding-text">
                    <span className="reason-dot info" />
                    <span>
                      <strong>Non-Pf species detected:</strong>{" "}
                      {qc.speciesHits
                        .slice(0, 3)
                        .map((h) => `${h.locus.split("_")[0]} (${h.samplesCovered})`)
                        .join(" · ")}
                    </span>
                  </div>
                  <div className="action-finding-btns">
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => jumpToLociFilter({ status: "species" })}
                    >
                      View species <ArrowRight size={11} />
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          <PlateQcCard
            runName={run.name}
            samples={qc.samples}
            sampleMeta={run.sampleMeta}
            demuxSummaries={run.demuxSummaries}
            poolNames={poolNames}
            thresholds={qcThresholds}
            brushedSamples={brushedSamples}
            onChangeBrush={(next) => patchView({ brushedSamples: [...next] }, "none")}
            onCommitBrush={(final) => patchView({ brushedSamples: [...final] }, "push")}
            onAttachPlateMap={onAttachPlateMap}
            onEditMetadata={openSampleMetadataEditor}
            onInspectSample={jumpToSample}
            onInspectBrushed={jumpToBrushedSamples}
            onViewUnmapped={() => jumpToSamplesFilter("unmapped")}
            onExportSamples={(rows) => exportSamplesTsv(rows, "brushed")}
          />

          <FunnelCard
            funnel={qc.funnel}
            samples={qc.samples}
            thresholds={qcThresholds}
            onInspectSample={jumpToSample}
          />

          {run.inputSources && run.inputSources.length > 0 && (
            <SourcesCard inputSources={run.inputSources} registry={resolverRegistry} />
          )}
        </div>
      )}

      {sub === "resistance" && (
        <ResistanceTab
          run={run}
          qc={qc}
          qcProfileName={activeQcProfile.name}
          displayMap={sampleDisplayMap}
          viewState={viewState}
          onPatchView={patchView}
          resistance={resistance}
          resistanceStore={resistanceStore}
          resistanceActions={resistanceActions}
          bundle={resistanceBundle}
          busy={busy}
          reannotating={reannotating}
          onReannotate={() => onReannotate?.()}
          onInspectSample={jumpToSample}
          onJumpToLocus={jumpToLocus}
          onViewPools={() => jumpToLociFilter({})}
          groupBy={effectiveGroupBy}
          groupFields={resistanceGroupFields}
          onExport={handleResistanceExport}
          exportKinds={resistanceExportKinds}
          extraExportItems={resistanceExtraExportItems}
          onAssignSampleRoles={onUpdateSampleRoles ? (updates) => onUpdateSampleRoles(run.id, updates) : undefined}
          onOpenMetadataEditor={openSampleMetadataEditor}
        />
      )}

      {sub === "processing" && (
        <RunProgressView
          progress={completedProgress}
          queuedRuns={[]}
          thresholds={qcThresholds}
          completed
          durationMs={run.timingsMs.total}
          timingsMs={run.timingsMs}
          onCancel={() => {}}
          onRemoveQueued={() => {}}
          onClearQueue={() => {}}
        />
      )}

      {sub === "samples" && (
        <SamplesTable
          run={run}
          qc={qc}
          thresholds={qcThresholds}
          query={viewState.sampleQuery}
          onQueryChange={(q) => patchView({ sampleQuery: q }, "replace")}
          filter={viewState.sampleFilter}
          onFilterChange={(f) => patchView({ sampleFilter: f, expandedSample: null }, "push")}
          brushedSamples={brushedSamples}
          sampleResistance={expandedSampleResistance}
          onOpenResistance={openSampleInResistance}
          onChangeBrush={(next) => patchView({ brushedSamples: [...next] }, "none")}
          onCommitBrush={(final) => patchView({ brushedSamples: [...final] }, "push")}
          plotConfig={viewState.samplePlot}
          onChangePlotConfig={(samplePlot) => patchView({ samplePlot }, "replace")}
          expandedSample={viewState.expandedSample}
          onExpandedSampleChange={(s) => patchView({ expandedSample: s }, "push")}
          onJumpToLocus={jumpToLocus}
          onExportSamples={exportSamplesTsv}
          onExportRerunList={exportRerunListTsv}
          onChangeRole={onUpdateSampleRole}
          sampleMode={viewState.sampleMode}
          onSampleModeChange={(sampleMode) =>
            patchView({ sampleMode, ...(sampleMode === "metadata" ? { expandedSample: null } : {}) }, "push")
          }
          onMetadataDirtyChange={(dirty) => {
            metadataDirtyRef.current = dirty;
          }}
          onSaveSampleMeta={
            onUpdateSampleMeta
              ? (mergedMeta, changedCount) => onUpdateSampleMeta(run.id, mergedMeta, changedCount)
              : undefined
          }
          onImportPlateMap={onAttachPlateMap}
        />
      )}

      {sub === "loci" && (
        <LociTable
          run={run}
          loci={qc.loci}
          pools={qc.pools}
          displayMap={sampleDisplayMap}
          thresholds={qcThresholds}
          query={viewState.locusQuery}
          onQueryChange={(q) => patchView({ locusQuery: q }, "replace")}
          poolFilter={viewState.locusPool}
          onPoolFilterChange={(p) => patchView({ locusPool: p }, "push")}
          statusFilter={viewState.locusStatus}
          onStatusFilterChange={(st) => patchView({ locusStatus: st }, "push")}
          brushedLoci={brushedLoci}
          resistanceCodons={resistanceCodonIndex}
          onOpenResistanceMarker={openMarkerInResistance}
          onChangeBrush={(next) => patchView({ brushedLoci: [...next] }, "none")}
          onCommitBrush={(final) => patchView({ brushedLoci: [...final] }, "push")}
          plotConfig={viewState.locusPlot}
          onChangePlotConfig={(locusPlot) => patchView({ locusPlot }, "replace")}
          expandedLocus={viewState.expandedLocus}
          onExpandedLocusChange={(l) => patchView({ expandedLocus: l }, "push")}
          onInspectSample={jumpToSample}
          onViewDroppedInSamples={(samples) => jumpToBrushedSamples(new Set(samples))}
          onExportLoci={exportLociTsv}
        />
      )}

      {exportModalOpen && canOpenExportStudio && onRunProjection && (
        <ExportModal
          run={run}
          hasRichOutputs={hasRichOutputs}
          hasAaCalls={hasAaCalls}
          profiles={exportProfiles}
          initialProfileId={activeExportProfileId}
          seed={exportModalSeed}
          resistanceProfiles={allResistanceProfiles}
          qcSamples={qc.samples}
          brushedSamples={brushedSamples}
          groupBy={effectiveGroupBy}
          onSelectProfile={onSelectExportProfile ?? (() => {})}
          onSaveNewProfile={
            onSaveNewExportProfile ??
            ((name, settings, description) => ({
              id: `temp:${Date.now()}`,
              name,
              description,
              settings,
            }))
          }
          onUpdateProfile={onUpdateExportProfile ?? (() => {})}
          onDeleteProfile={onDeleteExportProfile ?? (() => {})}
          onSaveResistanceProfile={(name, settings) =>
            resistanceActions.saveAsNew(
              resistance.scope === "run" ? { scope: "run", runId: run.id } : { scope: "default" },
              name,
              settings
            )
          }
          onExportPlasmodiumDrugRes={handleExportPlasmodiumDrugRes}
          onRunProjection={onRunProjection}
          onClose={() => {
            setExportModalOpen(false);
            setExportModalSeed(null);
          }}
          onNotify={onNotify}
        />
      )}
    </div>
  );
}
