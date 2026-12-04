import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Bookmark,
  Check,
  ChevronRight,
  Copy,
  Download,
  Loader2,
  Plus,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import type { ExportColumnSpec, ExportReportJson, ProjectRunOptions, ProjectRunResult } from "../engine/runner";
import {
  ALLELE_COLUMN_CATALOG,
  BUILTIN_EXPORT_PROFILES,
  COMPACT_ALLELE_COLUMNS,
  COMPACT_RESISTANCE_COLUMNS,
  CORE_ALLELE_COLUMNS,
  CORE_UNCOLLAPSED_COLUMNS,
  DEFAULT_RESISTANCE_COLUMNS,
  EXACT_ALLELE_COLUMNS,
  MAD4HATTER_MASKED_COLUMNS,
  MAD4HATTER_MASKED_UNCOLLAPSED_COLUMNS,
  RESISTANCE_COLUMN_CATALOG,
  RICH_ALLELE_COLUMNS,
  buildExportProfileFilename,
  columnCatalogFor,
  defaultColumnsFor,
  exportSettingsEqual,
  exportSettingsToProjectOptions,
  isStandardAlleleColumnSet,
  normalizeExportSettings,
  summarizeExportSettings,
  type ExportCollapseId,
  type ExportDatasetId,
  type ExportGranularity,
  type ExportProfile,
  type ExportProfileSettings,
} from "../lib/exportProfiles";
import { classifyStudioExport, usageAnalytics } from "../analytics";
import { triggerDownload } from "../lib/format";
import type { RunRecord } from "../types";

export interface ExportModalProps {
  run: RunRecord;
  hasAaCalls: boolean;
  profiles: ExportProfile[];
  initialProfileId: string;
  onSelectProfile: (profileId: string) => void;
  onSaveNewProfile: (name: string, settings: ExportProfileSettings, description?: string) => ExportProfile;
  onUpdateProfile: (
    id: string,
    patch: { name?: string; description?: string; settings?: ExportProfileSettings }
  ) => void;
  onDeleteProfile: (id: string) => void;
  onRunProjection: (opts: ProjectRunOptions) => Promise<ProjectRunResult>;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

interface CollapseSpec {
  id: ExportCollapseId;
  title: string;
  detail: string;
}

const COLLAPSE_SPECS: CollapseSpec[] = [
  {
    id: "core",
    title: "Core (repeat-collapsed, unmasked)",
    detail:
      "Reverts pure HP (≥5 bp) & STR (p=2–6) length indels to reference length while keeping SNPs and clean unmasked DNA.",
  },
  {
    id: "exact",
    title: "Exact ASVs (uncollapsed, unmasked)",
    detail:
      "No repeat collapsing; keeps real biological length variants (rely on twain's stutter filter below to drop PCR slippage).",
  },
  {
    id: "masked",
    title: "Masked (MAD4HatTeR TRF + HP)",
    detail:
      "Parallel TRF (p=1–3) + homopolymer (>5 bp) N-masking emitting genuine asv_masked & pseudocigar_masked for legacy MAD4HatTeR parity.",
  },
];

type MetricKey =
  | "maxChimeraScore"
  | "maxCrosstalkP"
  | "maxPlateMatchPct"
  | "maxDamageDelta"
  | "maxSingleReadRatio"
  | "maxStutterRate";

interface ArtifactRuleSpec {
  flag: string;
  title: string;
  detail: string;
  defaultRuleHint: string;
  metricKey?: MetricKey;
  metricLabel?: string;
  metricOp?: ">" | "≥";
  metricDefault?: number;
  metricStep?: number;
  metricMin?: number;
  metricMax?: number;
  metricUnit?: string;
}

const ARTIFACT_RULES: ArtifactRuleSpec[] = [
  {
    flag: "chimera",
    title: "PCR Chimera",
    detail: "Two-parent recombinant haplotype formed during PCR amplification.",
    defaultRuleHint: "score > 0",
    metricKey: "maxChimeraScore",
    metricLabel: "Drop if score",
    metricOp: ">",
    metricDefault: 0,
    metricStep: 0.1,
    metricMin: 0,
    metricMax: 100,
  },
  {
    flag: "cross_talk",
    title: "Index Cross-Talk",
    detail: "Allele major elsewhere on plate consistent with index hopping.",
    defaultRuleHint: "p > 0.001",
    metricKey: "maxCrosstalkP",
    metricLabel: "Drop if p",
    metricOp: ">",
    metricDefault: 0.001,
    metricStep: 0.001,
    metricMin: 0,
    metricMax: 1,
  },
  {
    flag: "matches_plate_sample",
    title: "Plate Sample Match",
    detail: "Minor alleles matching another sample's major haplotypes across the plate.",
    defaultRuleHint: "≥ 80% loci",
    metricKey: "maxPlateMatchPct",
    metricLabel: "Drop if match",
    metricOp: "≥",
    metricDefault: 80,
    metricStep: 5,
    metricMin: 0,
    metricMax: 100,
    metricUnit: "%",
  },
  {
    flag: "stutter",
    title: "Polymerase Stutter",
    detail: "1-edit HP/STR stutter from a parent haplotype (typically kept in Core/Masked modes since repeats collapse).",
    defaultRuleHint: "stutter & <25%",
    metricKey: "maxStutterRate",
    metricLabel: "Drop if rate",
    metricOp: ">",
    metricDefault: 0.005,
    metricStep: 0.001,
    metricMin: 0,
    metricMax: 1,
  },
  {
    flag: "damage",
    title: "DNA Damage",
    detail: "C→T deamination / template damage inflating Pass-2 tail probability.",
    defaultRuleHint: "Δ ≥ 0.5",
    metricKey: "maxDamageDelta",
    metricLabel: "Drop if Δ",
    metricOp: "≥",
    metricDefault: 0.5,
    metricStep: 0.1,
    metricMin: 0,
    metricMax: 50,
  },
  {
    flag: "single_read_site",
    title: "Single-Read Site",
    detail: "Variant occurring only in non-overlapping single-coverage read region.",
    defaultRuleHint: "ratio > 2.0",
    metricKey: "maxSingleReadRatio",
    metricLabel: "Drop if ratio",
    metricOp: ">",
    metricDefault: 2.0,
    metricStep: 0.5,
    metricMin: 0,
    metricMax: 100,
  },
  {
    flag: "low_confidence",
    title: "Low Confidence",
    detail: "Borderline Pass-2 statistical support near the calling threshold.",
    defaultRuleHint: "caller flag",
  },
];

type RuleQuickPreset = "default" | "strict" | "none";

function rulePresetPatch(
  preset: RuleQuickPreset,
  collapse: ExportCollapseId
): Partial<ExportProfileSettings> {
  const dropFlags: string[] = [];
  if (preset !== "none") {
    dropFlags.push("chimera", "cross_talk");
    if (collapse === "exact") dropFlags.push("stutter");
  }
  const clearMetrics: Partial<ExportProfileSettings> = {
    minAlnIdentityPct: null,
    minAlnScore: null,
    maxLog10Tail: null,
    maxChimeraScore: null,
    maxCrosstalkP: null,
    maxPlateMatchPct: null,
    maxDamageDelta: null,
    maxSingleReadRatio: null,
    maxStutterRate: null,
  };
  if (preset === "strict") {
    return {
      ...clearMetrics,
      dropFlags,
      dropUncollapsedStutter: collapse !== "exact",
      minReads: 10,
      minSharePct: 1,
      minLocusReads: 100,
      keepJunction: false,
      keepLowScore: false,
    };
  }
  if (preset === "none") {
    return {
      ...clearMetrics,
      dropFlags: [],
      dropUncollapsedStutter: false,
      minReads: 0,
      minSharePct: 0,
      minLocusReads: 0,
      keepJunction: true,
      keepLowScore: true,
    };
  }
  return {
    ...clearMetrics,
    dropFlags,
    dropUncollapsedStutter: collapse !== "exact",
    minReads: 0,
    minSharePct: 0,
    minLocusReads: 0,
    keepJunction: false,
    keepLowScore: false,
  };
}

function parsePreviewTsv(tsv: string, maxRows = 5): { headers: string[]; rows: string[][]; totalRows: number } {
  const lines = tsv.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length === 0) return { headers: [], rows: [], totalRows: 0 };
  const headers = lines[0]!.split("\t");
  const totalRows = Math.max(0, lines.length - 1);
  const rows = lines.slice(1, 1 + maxRows).map((l) => l.split("\t"));
  return { headers, rows, totalRows };
}

function truncateCell(s: string, maxLen = 28): string {
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1)}…`;
}

export function ExportModal({
  run,
  hasAaCalls,
  profiles,
  initialProfileId,
  onSelectProfile,
  onSaveNewProfile,
  onUpdateProfile,
  onDeleteProfile,
  onRunProjection,
  onClose,
  onNotify,
}: ExportModalProps) {
  const initial: ExportProfile =
    profiles.find((p) => p.id === initialProfileId) ?? profiles[0] ?? BUILTIN_EXPORT_PROFILES[0]!;
  const [selectedId, setSelectedId] = useState<string>(initial.id);
  const [draftSettings, setDraftSettings] = useState<ExportProfileSettings>(() =>
    normalizeExportSettings(initial.settings)
  );
  const [draftName, setDraftName] = useState<string>(initial.name);
  const [draftDesc, setDraftDesc] = useState<string>(initial.description ?? "");

  const [saveAsOpen, setSaveAsOpen] = useState(false);
  const [saveAsName, setSaveAsName] = useState("");
  const [saveAsDesc, setSaveAsDesc] = useState("");
  const saveAsInputRef = useRef<HTMLInputElement>(null);

  const [previewing, setPreviewing] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewResult, setPreviewResult] = useState<{ key: string; result: ProjectRunResult } | null>(null);
  const reqIdRef = useRef(0);
  const onRunProjectionRef = useRef(onRunProjection);
  onRunProjectionRef.current = onRunProjection;

  const selectedProfile: ExportProfile = useMemo(
    () => profiles.find((p) => p.id === selectedId) ?? profiles[0] ?? BUILTIN_EXPORT_PROFILES[0]!,
    [profiles, selectedId]
  );

  const customProfiles = useMemo(() => profiles.filter((p) => !p.builtIn), [profiles]);
  const builtInProfiles = useMemo(() => profiles.filter((p) => p.builtIn), [profiles]);

  const isAlleles = draftSettings.dataset === "alleles";
  const isMasked = isAlleles && draftSettings.collapse === "masked";
  const supportsGranularity = isAlleles && draftSettings.collapse !== "exact";
  const isUncollapsed = supportsGranularity && draftSettings.granularity === "uncollapsed";

  const settingsChanged = !exportSettingsEqual(draftSettings, selectedProfile.settings);
  const metaChanged =
    !selectedProfile.builtIn &&
    (draftName.trim() !== selectedProfile.name || draftDesc.trim() !== (selectedProfile.description ?? ""));
  const isDirty = settingsChanged || metaChanged;

  const projectOpts = useMemo(() => exportSettingsToProjectOptions(draftSettings), [draftSettings]);
  const optionsKey = useMemo(() => JSON.stringify(projectOpts), [projectOpts]);

  const effectiveProfileName = selectedProfile.builtIn ? selectedProfile.name : draftName.trim() || selectedProfile.name;
  const outputFilename = buildExportProfileFilename(
    run.name,
    effectiveProfileName,
    draftSettings,
    !selectedProfile.builtIn || settingsChanged
  );

  const catalog = useMemo(
    () => columnCatalogFor(draftSettings.dataset, draftSettings.collapse),
    [draftSettings.dataset, draftSettings.collapse]
  );
  const catalogBySource = useMemo(() => new Map(catalog.map((c) => [c.source, c])), [catalog]);
  const selectedColumnSources = useMemo(
    () => new Set(draftSettings.columns.map((c) => c.source)),
    [draftSettings.columns]
  );

  const activeSupportCount = useMemo(() => {
    let n = 0;
    if (draftSettings.minAlnIdentityPct !== null) n += 1;
    if (draftSettings.minAlnScore !== null) n += 1;
    if (draftSettings.maxLog10Tail !== null) n += 1;
    if (draftSettings.keepJunction) n += 1;
    if (draftSettings.keepLowScore) n += 1;
    return n;
  }, [
    draftSettings.minAlnIdentityPct,
    draftSettings.minAlnScore,
    draftSettings.maxLog10Tail,
    draftSettings.keepJunction,
    draftSettings.keepLowScore,
  ]);

  const uncollapsedMissingRawDistinguisher =
    isAlleles &&
    isUncollapsed &&
    !selectedColumnSources.has("asv") &&
    !selectedColumnSources.has("pseudocigar") &&
    !selectedColumnSources.has("hap_id") &&
    !selectedColumnSources.has("repeat_variants");

  function loadProfileIntoEditor(profile: ExportProfile) {
    setSelectedId(profile.id);
    onSelectProfile(profile.id);
    setDraftSettings(normalizeExportSettings(profile.settings));
    setDraftName(profile.name);
    setDraftDesc(profile.description ?? "");
    setSaveAsOpen(false);
  }

  function updateDraft(patch: Partial<ExportProfileSettings>) {
    setDraftSettings((prev) => normalizeExportSettings({ ...prev, ...patch }));
  }

  function handleChangeDataset(next: ExportDatasetId) {
    if (next === "resistance" && !hasAaCalls) return;
    if (next === draftSettings.dataset) return;
    const nextCollapse: ExportCollapseId = next === "resistance" ? "core" : draftSettings.collapse;
    const nextGran: ExportGranularity = next === "resistance" ? "collapsed" : draftSettings.granularity;
    updateDraft({
      dataset: next,
      collapse: nextCollapse,
      granularity: nextGran,
      columns: defaultColumnsFor(next, nextCollapse, nextGran),
    });
  }

  function handleChangeCollapse(next: ExportCollapseId) {
    setDraftSettings((prev) => {
      const nextGran: ExportGranularity = next === "exact" ? "collapsed" : prev.granularity;
      const nextPatch: Partial<ExportProfileSettings> = { collapse: next, granularity: nextGran };
      // If on one of the standard allele column sets, switch cleanly to the honest column set for the new mode.
      if (isStandardAlleleColumnSet(prev.columns)) {
        nextPatch.columns = defaultColumnsFor("alleles", next, nextGran);
      }
      if (next === "exact" && prev.maxStutterRate === null && prev.dropFlags.includes("chimera") && !prev.dropFlags.includes("stutter")) {
        nextPatch.dropFlags = [...prev.dropFlags, "stutter"].sort();
      } else if (next !== "exact" && prev.dropFlags.includes("stutter") && prev.dropFlags.includes("chimera")) {
        nextPatch.dropFlags = prev.dropFlags.filter((f) => f !== "stutter");
      }
      return normalizeExportSettings({ ...prev, ...nextPatch });
    });
  }

  function handleChangeGranularity(next: ExportGranularity) {
    setDraftSettings((prev) => {
      const patch: Partial<ExportProfileSettings> = { granularity: next };
      if (isStandardAlleleColumnSet(prev.columns)) {
        patch.columns = defaultColumnsFor("alleles", prev.collapse, next);
      }
      return normalizeExportSettings({ ...prev, ...patch });
    });
  }

  function setArtifactMode(rule: ArtifactRuleSpec, mode: "keep" | "flag" | "custom") {
    setDraftSettings((prev) => {
      const nextFlags = prev.dropFlags.filter((f) => f !== rule.flag);
      const patch: Partial<ExportProfileSettings> = { dropFlags: nextFlags };
      if (rule.metricKey) {
        patch[rule.metricKey] = null;
      }
      if (rule.flag === "stutter") {
        patch.dropUncollapsedStutter = mode !== "keep" && prev.collapse !== "exact";
      }
      if (mode === "flag") {
        patch.dropFlags = [...nextFlags, rule.flag].sort();
      } else if (mode === "custom" && rule.metricKey) {
        patch[rule.metricKey] = rule.metricDefault ?? 0;
      }
      return normalizeExportSettings({ ...prev, ...patch });
    });
  }

  function addColumn(source: string) {
    if (selectedColumnSources.has(source)) return;
    updateDraft({ columns: [...draftSettings.columns, { source }] });
  }

  function removeColumn(index: number) {
    if (draftSettings.columns.length <= 1) return;
    updateDraft({ columns: draftSettings.columns.filter((_, i) => i !== index) });
  }

  function moveColumn(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= draftSettings.columns.length) return;
    const next = [...draftSettings.columns];
    const [item] = next.splice(index, 1);
    if (!item) return;
    next.splice(target, 0, item);
    updateDraft({ columns: next });
  }

  function renameColumnHeader(index: number, header: string) {
    const next: ExportColumnSpec[] = draftSettings.columns.map((c, i) => {
      if (i !== index) return c;
      const trimmed = header.trim();
      return trimmed && trimmed !== c.source ? { source: c.source, header: trimmed } : { source: c.source };
    });
    updateDraft({ columns: next });
  }

  function openSaveAs(suggestedName?: string, suggestedDesc?: string) {
    setSaveAsName(suggestedName ?? `${effectiveProfileName} (Copy)`);
    setSaveAsDesc(suggestedDesc ?? draftDesc);
    setSaveAsOpen(true);
    window.setTimeout(() => saveAsInputRef.current?.focus(), 0);
  }

  function handleConfirmSaveAs() {
    const cleanName = saveAsName.trim();
    if (!cleanName) return;
    const created = onSaveNewProfile(cleanName, draftSettings, saveAsDesc.trim() || undefined);
    setSelectedId(created.id);
    setDraftName(created.name);
    setDraftDesc(created.description ?? "");
    setSaveAsOpen(false);
    onNotify(`Saved export profile "${created.name}"`);
  }

  function handleSaveCurrentCustom() {
    if (selectedProfile.builtIn) return;
    const cleanName = draftName.trim();
    if (!cleanName) {
      onNotify("Export profile name cannot be empty");
      return;
    }
    onUpdateProfile(selectedProfile.id, {
      name: cleanName,
      description: draftDesc.trim() || undefined,
      settings: draftSettings,
    });
    onNotify(`Updated export profile "${cleanName}"`);
  }

  function handleDeleteCurrentCustom() {
    if (selectedProfile.builtIn) return;
    const deletedName = selectedProfile.name;
    const fallback = profiles.find((p) => p.id !== selectedProfile.id) ?? builtInProfiles[0];
    onDeleteProfile(selectedProfile.id);
    if (fallback) {
      loadProfileIntoEditor(fallback);
    }
    onNotify(`Deleted export profile "${deletedName}"`);
  }

  function handleReset() {
    setDraftSettings(normalizeExportSettings(selectedProfile.settings));
    setDraftName(selectedProfile.name);
    setDraftDesc(selectedProfile.description ?? "");
  }

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (saveAsOpen) setSaveAsOpen(false);
        else onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, saveAsOpen]);

  // Live debounced preview for ALL modes (including Masked!)
  useEffect(() => {
    if (draftSettings.dataset === "resistance" && !hasAaCalls) {
      setPreviewing(false);
      setPreviewError("This run has no resistance marker calls (aa_calls.tsv).");
      return;
    }
    const myReq = ++reqIdRef.current;
    setPreviewing(true);
    setPreviewError(null);
    const timer = window.setTimeout(() => {
      onRunProjectionRef
        .current(projectOpts)
        .then((res) => {
          if (reqIdRef.current !== myReq) return;
          setPreviewResult({ key: optionsKey, result: res });
          setPreviewing(false);
        })
        .catch((err) => {
          if (reqIdRef.current !== myReq) return;
          setPreviewError(err instanceof Error ? err.message : String(err));
          setPreviewing(false);
        });
    }, 180);
    return () => window.clearTimeout(timer);
  }, [draftSettings.dataset, hasAaCalls, projectOpts, optionsKey]);

  async function handleDownload() {
    setDownloading(true);
    setPreviewError(null);
    try {
      const result =
        previewResult && previewResult.key === optionsKey
          ? previewResult.result
          : await onRunProjectionRef.current(projectOpts);
      setPreviewResult({ key: optionsKey, result });
      const text = isUncollapsed ? result.uncollapsedTsv : result.primaryTsv;
      const rowCount = parsePreviewTsv(text, 0).totalRows;
      const blob = new Blob([text], { type: "text/tab-separated-values;charset=utf-8" });
      triggerDownload(blob, outputFilename);
      usageAnalytics.recordExport(
        classifyStudioExport(draftSettings.dataset, draftSettings.collapse),
        "download",
      );
      onNotify(`Downloaded ${outputFilename} (${rowCount.toLocaleString()} rows)`);
      onClose();
    } catch (err) {
      usageAnalytics.recordError("export-failed");
      const msg = err instanceof Error ? err.message : String(err);
      setPreviewError(msg);
      onNotify(`Export failed: ${msg}`);
    } finally {
      setDownloading(false);
    }
  }

  const currentResult = previewResult && previewResult.key === optionsKey ? previewResult.result : null;
  const currentReport: ExportReportJson | null = currentResult?.report ?? null;
  const previewTable = useMemo(() => {
    if (!currentResult) return null;
    const tsv = isUncollapsed ? currentResult.uncollapsedTsv : currentResult.primaryTsv;
    return parsePreviewTsv(tsv, 5);
  }, [currentResult, isUncollapsed]);

  const availableGroups = useMemo(() => {
    const groups = new Map<string, typeof catalog>();
    for (const entry of catalog) {
      if (selectedColumnSources.has(entry.source)) continue;
      const list = groups.get(entry.group) ?? [];
      list.push(entry);
      groups.set(entry.group, list);
    }
    return Array.from(groups.entries());
  }, [catalog, selectedColumnSources]);

  const groupKindLabel = isMasked ? "masked" : "Core";

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="modal-dialog export-studio-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-modal-title"
      >
        <div className="modal-header">
          <div>
            <h2 id="export-modal-title" style={{ display: "flex", alignItems: "center", gap: 8, margin: 0, fontSize: 16 }}>
              <SlidersHorizontal size={16} style={{ color: "var(--brand)" }} />
              Export Studio
            </h2>
            <div style={{ fontSize: 12, color: "var(--fg-2)", marginTop: 2 }}>
              {run.name} · Choose table &amp; normalization, filter calls, select columns, and save reusable named exports.
            </div>
          </div>
          <button type="button" className="btn ghost sm" aria-label="Close export studio" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="export-studio-body">
          {/* Left sidebar: Named exports */}
          <aside className="export-sidebar" aria-label="Export profiles">
            <button
              type="button"
              className="btn sm"
              style={{ width: "100%", justifyContent: "center" }}
              onClick={() => openSaveAs("My Custom Export", "")}
            >
              <Plus size={13} /> Save Current as New…
            </button>

            {customProfiles.length > 0 && (
              <div className="export-profile-group">
                <div className="export-profile-group-title">Your Saved Exports</div>
                {customProfiles.map((p) => {
                  const active = p.id === selectedProfile.id;
                  const unavailable = p.settings.dataset === "resistance" && !hasAaCalls;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`export-profile-item ${active ? "active" : ""}`}
                      onClick={() => loadProfileIntoEditor(p)}
                    >
                      <div className="export-profile-item-top">
                        <Bookmark size={12} style={{ color: "var(--brand)", flexShrink: 0 }} />
                        <span className="export-profile-item-name">{p.name}</span>
                      </div>
                      <div className="export-profile-item-sub">
                        {unavailable ? "No resistance markers on panel" : summarizeExportSettings(p.settings)}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="export-profile-group">
              <div className="export-profile-group-title">Built-in Exports</div>
              {builtInProfiles.map((p) => {
                const active = p.id === selectedProfile.id;
                const unavailable = p.settings.dataset === "resistance" && !hasAaCalls;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`export-profile-item ${active ? "active" : ""}`}
                    onClick={() => loadProfileIntoEditor(p)}
                  >
                    <div className="export-profile-item-top">
                      <span className="export-profile-item-name">{p.name}</span>
                    </div>
                    <div className="export-profile-item-sub">
                      {unavailable ? "No resistance markers on panel" : summarizeExportSettings(p.settings)}
                    </div>
                  </button>
                );
              })}
            </div>
          </aside>

          {/* Right pane: Unified pipeline-ordered editor */}
          <div className="export-editor-pane">
            {/* Profile identity & save controls */}
            <div className="export-profile-header">
              {selectedProfile.builtIn ? (
                <div style={{ flex: 1, minWidth: 200 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 14.5 }}>{selectedProfile.name}</strong>
                    <span className="pill">Built-in</span>
                    {isDirty && <span className="pill brand">Modified</span>}
                  </div>
                  {selectedProfile.description && (
                    <div style={{ fontSize: 12, color: "var(--fg-2)", marginTop: 3 }}>
                      {selectedProfile.description}
                    </div>
                  )}
                </div>
              ) : (
                <div style={{ flex: 1, minWidth: 220, display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <input
                      type="text"
                      aria-label="Export profile name"
                      className="export-title-input"
                      value={draftName}
                      onChange={(e) => setDraftName(e.target.value)}
                      placeholder="Export name…"
                    />
                    {isDirty && <span className="pill brand">Unsaved</span>}
                  </div>
                  <input
                    type="text"
                    aria-label="Export profile description"
                    className="export-desc-input"
                    value={draftDesc}
                    onChange={(e) => setDraftDesc(e.target.value)}
                    placeholder="Optional description…"
                  />
                </div>
              )}

              <div className="export-profile-actions">
                {!selectedProfile.builtIn && (
                  <button
                    type="button"
                    className={`btn sm ${isDirty ? "primary" : ""}`}
                    disabled={!isDirty || !draftName.trim()}
                    onClick={handleSaveCurrentCustom}
                  >
                    <Save size={12} /> Save
                  </button>
                )}
                <button type="button" className="btn sm" onClick={() => openSaveAs()}>
                  <Copy size={12} /> Save as New…
                </button>
                {isDirty && (
                  <button type="button" className="btn sm" title="Revert changes" onClick={handleReset}>
                    <RotateCcw size={12} /> Reset
                  </button>
                )}
                {!selectedProfile.builtIn && (
                  <button
                    type="button"
                    className="btn danger sm"
                    title="Delete this custom export profile"
                    aria-label="Delete export profile"
                    onClick={handleDeleteCurrentCustom}
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            </div>

            {saveAsOpen && (
              <div className="export-saveas-box">
                <div style={{ fontSize: 12, fontWeight: 600 }}>Save current settings as a named export</div>
                <div className="export-saveas-row">
                  <input
                    ref={saveAsInputRef}
                    type="text"
                    placeholder="Export name (e.g. Lab Strict Alleles)"
                    value={saveAsName}
                    onChange={(e) => setSaveAsName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleConfirmSaveAs();
                    }}
                  />
                  <input
                    type="text"
                    placeholder="Optional description"
                    value={saveAsDesc}
                    onChange={(e) => setSaveAsDesc(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleConfirmSaveAs();
                    }}
                  />
                  <button
                    type="button"
                    className="btn primary sm"
                    disabled={!saveAsName.trim()}
                    onClick={handleConfirmSaveAs}
                  >
                    <Check size={12} /> Save
                  </button>
                  <button type="button" className="btn sm" onClick={() => setSaveAsOpen(false)}>
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {/* Step 1: Table & Allele Normalization */}
            <section className="export-section">
              <div className="export-section-head">
                <span className="export-section-title">1. Table &amp; Allele Normalization</span>
                <span className="export-section-hint">What each row represents before filtering</span>
              </div>
              <div className="export-format-grid">
                <button
                  type="button"
                  className={`export-choice-card ${isAlleles ? "active" : ""}`}
                  onClick={() => handleChangeDataset("alleles")}
                >
                  <div className="export-choice-top">
                    <strong>Allele / Haplotype Table</strong>
                    {isAlleles && <Check size={14} style={{ color: "var(--brand)", flexShrink: 0 }} />}
                  </div>
                  <p className="export-choice-desc">
                    Per-sample, per-locus haplotypes with configurable repeat collapsing or optional N-masking, filters, and columns.
                  </p>
                </button>

                <button
                  type="button"
                  disabled={!hasAaCalls}
                  className={`export-choice-card ${!isAlleles ? "active" : ""}`}
                  onClick={() => handleChangeDataset("resistance")}
                >
                  <div className="export-choice-top">
                    <strong>Drug Resistance Summary</strong>
                    {!isAlleles && <Check size={14} style={{ color: "var(--brand)", flexShrink: 0 }} />}
                  </div>
                  <p className="export-choice-desc">
                    {hasAaCalls
                      ? "Per-sample, per-codon genotypes (WT / MUT / MIXED / NO_CALL), mutant WSAF, and multi-amplicon concordance."
                      : "No resistance markers are covered by this run's panel."}
                  </p>
                </button>
              </div>

              {isAlleles && (
                <div className="export-collapse-grid">
                  {COLLAPSE_SPECS.map((spec) => {
                    const active = draftSettings.collapse === spec.id;
                    return (
                      <button
                        key={spec.id}
                        type="button"
                        className={`export-choice-card ${active ? "active" : ""}`}
                        onClick={() => handleChangeCollapse(spec.id)}
                      >
                        <div className="export-choice-top">
                          <strong>{spec.title}</strong>
                          {active && <Check size={14} style={{ color: "var(--brand)", flexShrink: 0 }} />}
                        </div>
                        <p className="export-choice-desc">{spec.detail}</p>
                      </button>
                    );
                  })}
                </div>
              )}

              {isMasked && (
                <div className="export-mask-options">
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={draftSettings.maskTandemRepeats}
                      onChange={(e) => updateDraft({ maskTandemRepeats: e.target.checked })}
                    />
                    <span>Mask tandem repeats (TRF, periods 1–3)</span>
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                    <span>Homopolymer mask &gt;</span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      step={1}
                      placeholder="off"
                      style={{
                        width: 58,
                        padding: "3px 6px",
                        border: "1px solid var(--bd-strong)",
                        borderRadius: 4,
                        fontFamily: "var(--f-mono)",
                        fontSize: 12,
                        background: "var(--bg-card)",
                        color: "var(--fg)",
                      }}
                      value={draftSettings.homopolymerThreshold ?? ""}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const num = Number(raw);
                        updateDraft({
                          homopolymerThreshold: raw === "" || !Number.isFinite(num) || num <= 0 ? null : Math.floor(num),
                        });
                      }}
                    />
                    <span style={{ color: "var(--fg-2)" }}>bp (blank = off)</span>
                  </label>
                </div>
              )}

              {supportsGranularity && (
                <div className="export-table-toggle" role="radiogroup" aria-label="Output row granularity">
                  <span style={{ fontSize: 11.5, color: "var(--fg-2)", fontWeight: 550 }}>Output rows:</span>
                  <button
                    type="button"
                    className={`btn sm ${draftSettings.granularity === "collapsed" ? "primary" : ""}`}
                    onClick={() => handleChangeGranularity("collapsed")}
                  >
                    Collapsed (sum reads per {groupKindLabel} group)
                  </button>
                  <button
                    type="button"
                    className={`btn sm ${draftSettings.granularity === "uncollapsed" ? "primary" : ""}`}
                    onClick={() => handleChangeGranularity("uncollapsed")}
                  >
                    Uncollapsed (1 row per raw ASV with its {groupKindLabel} mapping)
                  </button>
                </div>
              )}
            </section>

            {/* Step 2: Row Filtering */}
            <section className="export-section">
              <div className="export-section-head">
                <span className="export-section-title">2. Row Filtering</span>
                <div className="export-preset-strip" role="group" aria-label="Quick filter presets">
                  <span style={{ fontSize: 11, color: "var(--fg-3)", marginRight: 2 }}>Fill rules:</span>
                  {(["default", "strict", "none"] as const).map((p) => (
                    <button
                      key={p}
                      type="button"
                      className="btn sm"
                      onClick={() => updateDraft(rulePresetPatch(p, draftSettings.collapse))}
                    >
                      {p === "default" ? "Default" : p === "strict" ? "Strict" : "Unfiltered"}
                    </button>
                  ))}
                </div>
              </div>

              <div className="export-filter-box">
                {/* 2A. Depth & Abundance */}
                <div>
                  <div className="export-sublabel">
                    Depth &amp; Abundance Cutoffs{" "}
                    <span style={{ fontWeight: 400, color: "var(--fg-3)" }}>
                      (applied after {isAlleles && draftSettings.collapse !== "exact" ? `${groupKindLabel} grouping` : "aggregation"})
                    </span>
                  </div>
                  <div className="export-num-grid">
                    <label className="export-num-field">
                      <span>Min allele reads</span>
                      <div className="export-num-input">
                        <input
                          type="number"
                          min={0}
                          max={1000000}
                          step={1}
                          value={draftSettings.minReads}
                          onChange={(e) => updateDraft({ minReads: Math.max(0, Number(e.target.value) || 0) })}
                        />
                        <span className="export-unit">reads</span>
                      </div>
                      <small>0 = off. Drops alleles with fewer supporting reads.</small>
                    </label>

                    <label className="export-num-field">
                      <span>Min allele share</span>
                      <div className="export-num-input">
                        <input
                          type="number"
                          min={0}
                          max={100}
                          step={0.1}
                          value={draftSettings.minSharePct}
                          onChange={(e) =>
                            updateDraft({ minSharePct: Math.max(0, Math.min(100, Number(e.target.value) || 0)) })
                          }
                        />
                        <span className="export-unit">%</span>
                      </div>
                      <small>0 = off. Drops minor alleles below this % of locus reads.</small>
                    </label>

                    <label className="export-num-field">
                      <span>Min locus depth</span>
                      <div className="export-num-input">
                        <input
                          type="number"
                          min={0}
                          max={1000000}
                          step={10}
                          value={draftSettings.minLocusReads}
                          onChange={(e) => updateDraft({ minLocusReads: Math.max(0, Number(e.target.value) || 0) })}
                        />
                        <span className="export-unit">reads</span>
                      </div>
                      <small>
                        {isAlleles
                          ? "0 = off. Drops sample×locus below total surviving reads."
                          : "0 = off. Marks marker NO_CALL below total surviving reads."}
                      </small>
                    </label>
                  </div>
                </div>

                {/* 2B. Artifact & Contamination Rules */}
                <div>
                  <div className="export-sublabel">
                    Artifact &amp; Contamination Filters{" "}
                    <span style={{ fontWeight: 400, color: "var(--fg-3)" }}>
                      (applied per call before grouping{isAlleles ? "; use caller default or a custom cutoff" : ""})
                    </span>
                  </div>
                  <div className="export-artifact-list">
                    {ARTIFACT_RULES.map((rule) => {
                      const hasCustomMetric = Boolean(
                        isAlleles && rule.metricKey && draftSettings[rule.metricKey] !== null
                      );
                      const hasFlag = draftSettings.dropFlags.includes(rule.flag);
                      const mode: "keep" | "flag" | "custom" = hasCustomMetric
                        ? "custom"
                        : hasFlag
                          ? "flag"
                          : "keep";
                      const metricVal = rule.metricKey ? draftSettings[rule.metricKey] : null;
                      return (
                        <div
                          key={rule.flag}
                          className={`export-artifact-row ${mode !== "keep" ? "active" : ""}`}
                        >
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                              <strong style={{ fontSize: 12 }}>{rule.title}</strong>
                              <code style={{ fontSize: 10.5, color: "var(--fg-3)" }}>{rule.flag}</code>
                            </div>
                            <div style={{ fontSize: 11, color: "var(--fg-2)", lineHeight: 1.3 }}>{rule.detail}</div>
                          </div>

                          <div className="export-artifact-controls">
                            <div className="export-seg" role="group" aria-label={`${rule.title} filter mode`}>
                              <button
                                type="button"
                                className={mode === "keep" ? "active" : ""}
                                onClick={() => setArtifactMode(rule, "keep")}
                              >
                                Keep
                              </button>
                              <button
                                type="button"
                                className={mode === "flag" ? "active" : ""}
                                title={`Drop rows flagged with ${rule.flag} (${rule.defaultRuleHint})`}
                                onClick={() => setArtifactMode(rule, "flag")}
                              >
                                Default ({rule.defaultRuleHint})
                              </button>
                              {isAlleles && rule.metricKey && (
                                <button
                                  type="button"
                                  className={mode === "custom" ? "active" : ""}
                                  onClick={() => setArtifactMode(rule, "custom")}
                                >
                                  Cutoff
                                </button>
                              )}
                            </div>

                            {mode === "custom" && rule.metricKey && (
                              <div className="export-inline-cutoff">
                                <span>
                                  {rule.metricLabel} {rule.metricOp}
                                </span>
                                <input
                                  type="number"
                                  min={rule.metricMin}
                                  max={rule.metricMax}
                                  step={rule.metricStep}
                                  value={metricVal ?? rule.metricDefault ?? 0}
                                  onChange={(e) => {
                                    const v = Number(e.target.value);
                                    if (Number.isFinite(v)) {
                                      updateDraft({ [rule.metricKey!]: v } as Partial<ExportProfileSettings>);
                                    }
                                  }}
                                />
                                {rule.metricUnit && <span>{rule.metricUnit}</span>}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* 2C. Advanced: Alignment & Statistical Support (collapsible) */}
                <details className="export-advanced-details" open={activeSupportCount > 0}>
                  <summary className="export-advanced-summary">
                    <ChevronRight size={13} className="export-advanced-chev" />
                    <span>Alignment &amp; Call Support</span>
                    <span className={`pill ${activeSupportCount > 0 ? "brand" : ""}`} style={{ marginLeft: 4 }}>
                      {activeSupportCount > 0 ? `${activeSupportCount} active` : "default"}
                    </span>
                  </summary>
                  <div className="export-advanced-body">
                    {isAlleles && (
                      <div className="export-num-grid">
                        <label className="export-num-field">
                          <span>Min alignment identity</span>
                          <div className="export-num-input">
                            <input
                              type="number"
                              min={0}
                              max={100}
                              step={1}
                              placeholder="off"
                              value={draftSettings.minAlnIdentityPct ?? ""}
                              onChange={(e) =>
                                updateDraft({
                                  minAlnIdentityPct: e.target.value === "" ? null : Number(e.target.value),
                                })
                              }
                            />
                            <span className="export-unit">%</span>
                          </div>
                          <small>Drops haplotypes below this reference identity %.</small>
                        </label>

                        <label className="export-num-field">
                          <span>Min alignment score</span>
                          <div className="export-num-input">
                            <input
                              type="number"
                              min={-1000}
                              max={10000}
                              step={5}
                              placeholder="off (60)"
                              value={draftSettings.minAlnScore ?? ""}
                              onChange={(e) =>
                                updateDraft({
                                  minAlnScore: e.target.value === "" ? null : Number(e.target.value),
                                })
                              }
                            />
                            <span className="export-unit">pts</span>
                          </div>
                          <small>Raises the alignment score floor above 60.</small>
                        </label>

                        <label className="export-num-field">
                          <span>Max log10 tail</span>
                          <div className="export-num-input">
                            <input
                              type="number"
                              min={-1000}
                              max={0}
                              step={1}
                              placeholder="off"
                              value={draftSettings.maxLog10Tail ?? ""}
                              onChange={(e) =>
                                updateDraft({
                                  maxLog10Tail: e.target.value === "" ? null : Number(e.target.value),
                                })
                              }
                            />
                            <span className="export-unit">log10</span>
                          </div>
                          <small>More negative is stricter (e.g. −10 keeps tail ≤ −10).</small>
                        </label>
                      </div>
                    )}

                    <label
                      className="export-check-row"
                      style={{ borderTop: isAlleles ? undefined : "none", paddingTop: isAlleles ? undefined : 0 }}
                    >
                      <input
                        type="checkbox"
                        checked={draftSettings.keepJunction}
                        onChange={(e) => updateDraft({ keepJunction: e.target.checked })}
                      />
                      <div>
                        <div style={{ fontSize: 12.5, fontWeight: 550 }}>Include unmerged (junction) read pairs</div>
                        <div style={{ fontSize: 11.5, color: "var(--fg-2)", lineHeight: 1.35 }}>
                          Keep read pairs joined with an <code>NNNNNNNNNN</code> gap between non-overlapping mates.
                        </div>
                      </div>
                    </label>

                    <label className="export-check-row">
                      <input
                        type="checkbox"
                        checked={draftSettings.keepLowScore}
                        onChange={(e) => updateDraft({ keepLowScore: e.target.checked })}
                      />
                      <div>
                        <div style={{ fontSize: 12.5, fontWeight: 550 }}>Include low-score &amp; unaligned rows</div>
                        <div style={{ fontSize: 11.5, color: "var(--fg-2)", lineHeight: 1.35 }}>
                          Keep rows with <code>low_score</code>, <code>junction_unaligned</code>,{" "}
                          <code>unalignable</code>, or <code>no_reference</code> alignment status.
                        </div>
                      </div>
                    </label>
                  </div>
                </details>
              </div>
            </section>

            {/* Step 3: Columns & Headers */}
            <section className="export-section">
              <div className="export-section-head">
                <span className="export-section-title">
                  3. Columns &amp; Headers ({draftSettings.columns.length} selected)
                </span>
                <div className="export-preset-strip">
                  <span style={{ fontSize: 11, color: "var(--fg-3)", marginRight: 2 }}>Column sets:</span>
                  {isAlleles ? (
                    <>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() =>
                          updateDraft({
                            columns: (isMasked
                              ? isUncollapsed
                                ? MAD4HATTER_MASKED_UNCOLLAPSED_COLUMNS
                                : MAD4HATTER_MASKED_COLUMNS
                              : draftSettings.collapse === "exact"
                                ? EXACT_ALLELE_COLUMNS
                                : isUncollapsed
                                  ? CORE_UNCOLLAPSED_COLUMNS
                                  : CORE_ALLELE_COLUMNS
                            ).map((c) => ({ ...c })),
                          })
                        }
                      >
                        Standard
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => updateDraft({ columns: COMPACT_ALLELE_COLUMNS.map((c) => ({ ...c })) })}
                      >
                        Compact ID
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => updateDraft({ columns: RICH_ALLELE_COLUMNS.map((c) => ({ ...c })) })}
                      >
                        Rich
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() =>
                          updateDraft({ columns: ALLELE_COLUMN_CATALOG.map((c) => ({ source: c.source })) })
                        }
                      >
                        All ({ALLELE_COLUMN_CATALOG.length})
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => updateDraft({ columns: DEFAULT_RESISTANCE_COLUMNS.map((c) => ({ ...c })) })}
                      >
                        All ({RESISTANCE_COLUMN_CATALOG.length})
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => updateDraft({ columns: COMPACT_RESISTANCE_COLUMNS.map((c) => ({ ...c })) })}
                      >
                        Compact
                      </button>
                    </>
                  )}
                </div>
              </div>

              <div className="export-columns-box">
                {uncollapsedMissingRawDistinguisher && (
                  <div className="export-col-tip">
                    <span>
                      <strong>Uncollapsed {groupKindLabel} rows:</strong> without <code>asv</code> or{" "}
                      <code>hap_id</code>, repeat variants sharing a {groupKindLabel} allele will look identical.
                    </span>
                    <button type="button" className="btn sm" onClick={() => addColumn("asv")}>
                      <Plus size={11} /> Add asv
                    </button>
                  </div>
                )}

                <div className="export-selected-cols">
                  {draftSettings.columns.map((col, idx) => {
                    const info = catalogBySource.get(col.source);
                    return (
                      <div key={col.source} className="export-col-row" title={info?.detail}>
                        <div className="export-col-move">
                          <button
                            type="button"
                            className="export-icon-btn"
                            disabled={idx === 0}
                            aria-label={`Move ${col.source} up`}
                            onClick={() => moveColumn(idx, -1)}
                          >
                            <ArrowUp size={11} />
                          </button>
                          <button
                            type="button"
                            className="export-icon-btn"
                            disabled={idx === draftSettings.columns.length - 1}
                            aria-label={`Move ${col.source} down`}
                            onClick={() => moveColumn(idx, 1)}
                          >
                            <ArrowDown size={11} />
                          </button>
                        </div>
                        <code className="export-col-source">{col.source}</code>
                        <span style={{ fontSize: 11, color: "var(--fg-3)" }}>as</span>
                        <input
                          type="text"
                          className="export-col-alias"
                          aria-label={`Output header for ${col.source}`}
                          value={col.header ?? ""}
                          placeholder={col.source}
                          onChange={(e) => renameColumnHeader(idx, e.target.value)}
                        />
                        <button
                          type="button"
                          className="export-icon-btn danger"
                          disabled={draftSettings.columns.length <= 1}
                          aria-label={`Remove ${col.source}`}
                          onClick={() => removeColumn(idx)}
                        >
                          <X size={11} />
                        </button>
                      </div>
                    );
                  })}
                </div>

                {availableGroups.length > 0 && (
                  <div className="export-avail-cols">
                    <div className="export-sublabel" style={{ marginBottom: 4 }}>
                      Add Columns (click to include)
                    </div>
                    {availableGroups.map(([group, entries]) => (
                      <div key={group} className="export-avail-group">
                        <span className="export-avail-group-label">{group}:</span>
                        <div className="export-avail-chips">
                          {entries.map((entry) => (
                            <button
                              key={entry.source}
                              type="button"
                              className="export-add-col-chip"
                              title={entry.detail}
                              onClick={() => addColumn(entry.source)}
                            >
                              <Plus size={10} /> {entry.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>

            {/* Step 4: Live Filter Impact & Output Preview */}
            <section className="export-impact-bar">
              {previewError ? (
                <div style={{ display: "flex", alignItems: "center", gap: 7, color: "var(--err)", fontSize: 12 }}>
                  <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                  <span>{previewError}</span>
                </div>
              ) : previewing || !currentReport || !previewTable ? (
                <div style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12, color: "var(--fg-2)" }}>
                  <Loader2 size={13} className="spin" />
                  <span>Previewing output &amp; filter impact…</span>
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                      <span style={{ fontSize: 12, fontWeight: 600 }}>
                        Output Preview:{" "}
                        <span className="mono">{currentReport.input_rows.toLocaleString()}</span> input →{" "}
                        <span className="mono" style={{ color: "var(--brand)" }}>
                          {previewTable.totalRows.toLocaleString()}
                        </span>{" "}
                        {isUncollapsed ? "uncollapsed rows" : "output rows"}
                        {isUncollapsed && (
                          <span style={{ fontWeight: 400, color: "var(--fg-2)" }}>
                            {" "}
                            (across {currentReport.output_rows.toLocaleString()} {groupKindLabel} allele groups)
                          </span>
                        )}
                      </span>
                      {!isUncollapsed && currentReport.surviving_pre_collapse_rows > currentReport.collapsed_rows && (
                        <span className="mono" style={{ fontSize: 11, color: "var(--fg-2)" }}>
                          {(currentReport.surviving_pre_collapse_rows - currentReport.collapsed_rows).toLocaleString()}{" "}
                          merged by collapsing
                        </span>
                      )}
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                      {currentReport.dropped_aln_status > 0 && (
                        <span className="pill warn">alignment: −{currentReport.dropped_aln_status.toLocaleString()}</span>
                      )}
                      {Object.entries(currentReport.dropped_by_flag).map(([flag, count]) => (
                        <span key={`flag:${flag}`} className="pill warn">
                          {flag}: −{count.toLocaleString()}
                        </span>
                      ))}
                      {Object.entries(currentReport.dropped_by_metric ?? {}).map(([metric, count]) => (
                        <span key={`metric:${metric}`} className="pill brand">
                          {metric}: −{count.toLocaleString()}
                        </span>
                      ))}
                      {currentReport.dropped_min_reads > 0 && (
                        <span className="pill">min reads: −{currentReport.dropped_min_reads.toLocaleString()}</span>
                      )}
                      {currentReport.dropped_min_share > 0 && (
                        <span className="pill">min share: −{currentReport.dropped_min_share.toLocaleString()}</span>
                      )}
                      {currentReport.dropped_min_locus_reads > 0 && (
                        <span className="pill">
                          min locus depth: −{currentReport.dropped_min_locus_reads.toLocaleString()}
                        </span>
                      )}
                      {currentReport.dropped_aln_status === 0 &&
                        Object.keys(currentReport.dropped_by_flag).length === 0 &&
                        Object.keys(currentReport.dropped_by_metric ?? {}).length === 0 &&
                        currentReport.dropped_min_reads === 0 &&
                        currentReport.dropped_min_share === 0 &&
                        currentReport.dropped_min_locus_reads === 0 && (
                          <span className="pill ok">No rows dropped by active filters</span>
                        )}
                    </div>
                  </div>

                  {previewTable.headers.length > 0 && (
                    <div className="export-preview-table-wrap">
                      <table className="export-preview-table">
                        <thead>
                          <tr>
                            {previewTable.headers.map((h, i) => (
                              <th key={`${h}-${i}`}>{h}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {previewTable.rows.length === 0 ? (
                            <tr>
                              <td colSpan={previewTable.headers.length} style={{ color: "var(--fg-3)", fontStyle: "italic" }}>
                                No rows survive the current filters.
                              </td>
                            </tr>
                          ) : (
                            previewTable.rows.map((r, ri) => (
                              <tr key={ri}>
                                {previewTable.headers.map((_, ci) => (
                                  <td key={ci} title={r[ci] ?? ""}>
                                    {truncateCell(r[ci] ?? "")}
                                  </td>
                                ))}
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>
        </div>

        <div className="modal-footer">
          <code className="export-filename-preview" title={outputFilename}>
            {outputFilename}
          </code>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={downloading || (draftSettings.dataset === "resistance" && !hasAaCalls)}
              onClick={() => void handleDownload()}
            >
              {downloading ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
              {downloading ? "Exporting…" : `Download ${effectiveProfileName}`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
