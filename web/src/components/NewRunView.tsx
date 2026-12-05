import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronRight, Layers, Upload } from "lucide-react";
import { canRunBeUsedAsPrior, probeFastqPairs } from "../engine/runner";
import type { FastqMatchResult } from "../lib/fastqMatch";
import type { LocalFolderSelection } from "../lib/localFolder";
import { matchStagePayload, type StagePayload } from "../sources/staging";
import { fastqSourceTabs } from "../sources/sourceTabs";
import { usageAnalytics } from "../analytics";
import { formatBytes, triggerDownload } from "../lib/format";
import { buildSampleSheetTemplate } from "../lib/sampleSheet";
import {
  layersToSourceRefs,
  mergeLayers,
  sliceSampleSheetForSamples,
  type SampleSheetLayer,
} from "../lib/sampleSheetMerge";
import { listSampleSheetProducers } from "../sampleSheet/registry";
import { SampleSheetPanel } from "./SampleSheetPanel";
import { NumericInput } from "./NumericInput";
import { detectWorkerHardware } from "../lib/workers";
import { groupPairsByRun, needsHeaderProbe, splitRunName } from "../lib/runGroups";
import { createLatestOnly } from "../lib/latestOnly";
import { createSingleFlight } from "../lib/singleFlight";
import { fastPathAtSubmit } from "../lib/sraFastPath";
import { sraProxyBaseUrl } from "../lib/sraProxy";
import { enaPairRunAccession } from "../lib/sraTransport";
import {
  buildCustomPanelPayload,
  PANEL_PRESETS,
  resolvePresetPanel,
  validateCustomAmpliconInfo,
  validateCustomReferenceFasta,
  type MergedPanelPayload,
} from "../panels/catalog";
import {
  DEFAULT_RUN_OPTIONS,
  type ChemistryMode,
  type CustomPanelRecord,
  type FastqMeta,
  type MatchedFastqPair,
  type PriorDbRecord,
  type RunOptions,
  type RunRecord,
  type SampleMeta,
  type SampleSheetSourceRef,
} from "../types";

export interface RunSubmission {
  runName: string;
  pairs: MatchedFastqPair[];
  panel: MergedPanelPayload;
  prior: PriorDbRecord | null;
  sampleMeta: Record<string, SampleMeta>;
  /** Sample-sheet layers that supplied `sampleMeta` (filtered to this submission's samples). */
  sampleSheetSources?: SampleSheetSourceRef[];
  options: RunOptions;
  /** The ENA tab's fast-path switch at submit time, for runs with ENA pairs in a deployment with a proxy. */
  sraFastPath?: boolean;
  /** The folder the local pairs were staged from through a directory handle (resumable by permission). */
  localFolder?: Pick<LocalFolderSelection, "handle" | "relativePaths">;
}

interface NewRunViewProps {
  runs: RunRecord[];
  priors: PriorDbRecord[];
  customPanels: CustomPanelRecord[];
  activeRunName: string | null;
  queuedCount: number;
  onUploadPrior: (file: File) => Promise<PriorDbRecord>;
  onBuildPriorFromRuns: (runIds: string[], customName?: string) => Promise<PriorDbRecord>;
  onSaveCustomPanel: (name: string, ampliconInfo: string, referenceFasta: string) => Promise<CustomPanelRecord>;
  /** Queues the runs; resolves `true` once they're queued (`false` when that failed and was reported). */
  onStartRuns: (submissions: RunSubmission[]) => Promise<boolean>;
}

export function NewRunView({
  runs,
  priors,
  customPanels,
  activeRunName,
  queuedCount,
  onUploadPrior,
  onBuildPriorFromRuns,
  onSaveCustomPanel,
  onStartRuns,
}: NewRunViewProps) {
  const priorInputRef = useRef<HTMLInputElement>(null);

  const [sourceMode, setSourceMode] = useState<string>(
    () => (fastqSourceTabs.find((t) => t.autoSelect?.()) ?? fastqSourceTabs[0])?.id ?? "local"
  );
  const [match, setMatch] = useState<FastqMatchResult | null>(null);
  /** Plug-in id and label of the source tab the staged pairs came from. */
  const [matchSource, setMatchSource] = useState<{ id: string; label: string } | null>(null);
  /** The staged files' folder handle and paths, when the source gave one. */
  const [stagedFolder, setStagedFolder] = useState<Pick<LocalFolderSelection, "handle" | "relativePaths"> | null>(null);
  const [probedMeta, setProbedMeta] = useState<Record<string, FastqMeta> | null>(null);
  const [probing, setProbing] = useState(false);
  const [splitByRun, setSplitByRun] = useState(true);
  const [panelChoice, setPanelChoice] = useState<string>(PANEL_PRESETS[0]!.id);
  const [priorId, setPriorId] = useState<string>(priors[0]?.id ?? "none");
  const [advOpen, setAdvOpen] = useState(false);
  const [runName, setRunName] = useState(() => `RUN_${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`);
  const [runNameManual, setRunNameManual] = useState(false);
  const [options, setOptions] = useState<RunOptions>({ ...DEFAULT_RUN_OPTIONS });
  const [workersManual, setWorkersManual] = useState(false);
  const [sheetLayers, setSheetLayers] = useState<SampleSheetLayer[]>([]);
  const stagingAbortRef = useRef<AbortController | null>(null);
  const probeAbortRef = useRef<AbortController | null>(null);
  const probeGateRef = useRef(createLatestOnly());
  const [customAmpFile, setCustomAmpFile] = useState<File | null>(null);
  const [customFastaFile, setCustomFastaFile] = useState<File | null>(null);
  const [customPanelName, setCustomPanelName] = useState("Custom Panel");
  const [error, setError] = useState<string | null>(null);
  const [uploadingPrior, setUploadingPrior] = useState(false);
  const [selectedPriorRunIds, setSelectedPriorRunIds] = useState<string[]>([]);
  const [buildingPrior, setBuildingPrior] = useState(false);

  const stagedSampleIds = useMemo(() => match?.pairs.map((p) => p.sample) ?? [], [match]);
  // Layers keep their raw rows, so restaging re-resolves every layer against the new sample IDs.
  const sheetMerge = useMemo(() => mergeLayers(sheetLayers, stagedSampleIds), [sheetLayers, stagedSampleIds]);

  useEffect(
    () => () => {
      stagingAbortRef.current?.abort();
      probeAbortRef.current?.abort();
    },
    []
  );

  const eligiblePriorRuns = useMemo(() => runs.filter(canRunBeUsedAsPrior), [runs]);
  const usingPreviousRuns = priorId === "__from_runs__";
  const selectedPrior = usingPreviousRuns ? null : priors.find((p) => p.id === priorId) ?? null;
  const hasLargePrior = Boolean(selectedPrior && selectedPrior.byteSize >= 15 * 1024 * 1024);

  const togglePriorRun = (id: string) => {
    setSelectedPriorRunIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };
  const hwInfo = useMemo(() => detectWorkerHardware({ hasLargePrior }), [hasLargePrior]);
  const effectiveWorkers = workersManual ? options.workers : hwInfo.recommended;

  // Group matched pairs by detected sequencing run, or by archive instrument model when headers have none
  const runGroups = useMemo(
    () => (match && probedMeta ? groupPairsByRun(match.pairs, probedMeta, { chemistry: options.chemistry }) : []),
    [match, probedMeta, options.chemistry]
  );

  const distinctDetectedRuns = runGroups.filter((g) => g.kind !== "unknown");
  const hasMultipleRuns = runGroups.length > 1 && distinctDetectedRuns.length >= 1;
  const willSplit = hasMultipleRuns && splitByRun;

  const selfLeakWarning =
    selectedPrior && runName.trim() && selectedPrior.runs.some((r) => r.toLowerCase() === runName.trim().toLowerCase());

  const proposeSheetLayer = (layer: SampleSheetLayer) =>
    setSheetLayers((prev) => [...prev.filter((l) => l.id !== layer.id), { ...layer, proposed: true }]);

  const runAutomaticSheetProducers = (pairs: MatchedFastqPair[], source: string) => {
    stagingAbortRef.current?.abort();
    const ac = new AbortController();
    stagingAbortRef.current = ac;
    for (const p of listSampleSheetProducers()) {
      if (!p.onStaged || !p.available()) continue;
      void Promise.resolve(
        p.onStaged({
          stagedSampleIds: pairs.map((pair) => pair.sample),
          pairs,
          matchSource: source,
          proposeLayer: (layer) => {
            if (!ac.signal.aborted) proposeSheetLayer(layer);
          },
          signal: ac.signal,
        })
      ).catch(() => {
        // Automatic discovery is best-effort; manual layers still work.
      });
    }
  };

  const stageMatchedResult = (res: FastqMatchResult, source: { id: string; label: string }, suggestedName?: string) => {
    setMatch(res);
    setMatchSource(source);
    // Drop layers that describe the previous staging; manual layers re-resolve automatically.
    setSheetLayers((prev) => prev.filter((l) => !l.tiedToStaging));
    runAutomaticSheetProducers(res.pairs, source.id);
    if (suggestedName && !runNameManual) {
      setRunName(suggestedName);
    }
    probeAbortRef.current?.abort();
    // A newer staging may start before this probe settles: only the latest one updates the view.
    const probe = probeGateRef.current.begin();
    const toProbe = res.pairs.filter(needsHeaderProbe);
    if (toProbe.length === 0) {
      probeAbortRef.current = null;
      setProbedMeta({});
      setProbing(false);
      return;
    }
    const probeAc = new AbortController();
    probeAbortRef.current = probeAc;
    setProbedMeta({});
    setProbing(true);
    void probeFastqPairs(toProbe, effectiveWorkers, undefined, probeAc.signal)
      .then((metaMap) => {
        if (!probe.isCurrent()) return;
        setProbedMeta(metaMap);
        // If exactly 1 canonical flowcell/run was detected and user hasn't typed a custom run name, suggest it
        const runs = [...new Set(Object.values(metaMap).map((m) => m.sequencing_run).filter((r): r is string => Boolean(r)))];
        if (runs.length === 1 && !runNameManual && !suggestedName) {
          const clean = runs[0]!.replace(/:/g, "_");
          setRunName(clean);
        }
      })
      .catch(() => {
        // Non-fatal: demux itself still runs per-file detection in Rust
      })
      .finally(() => {
        if (probe.isCurrent()) setProbing(false);
      });
  };

  /** The one staging callback every FASTQ source tab uses. */
  const handleStage = (sourceId: string, payload: StagePayload) => {
    setError(null);
    const res = matchStagePayload(payload, options.negativePatterns);
    if (res.pairs.length === 0) {
      setError(
        sourceId === "local"
          ? "No paired *_R1 / *_R2 FASTQ files were found in your selection."
          : `No paired *_R1 / *_R2 FASTQ files were found in the ${payload.sourceLabel} selection.`
      );
      return;
    }
    stageMatchedResult(res, { id: sourceId, label: payload.sourceLabel }, payload.suggestedRunName);
    setStagedFolder(
      payload.directoryHandle && payload.relativePaths
        ? { handle: payload.directoryHandle, relativePaths: payload.relativePaths }
        : null
    );
    const panelId = payload.suggestedPanelId;
    if (panelId && PANEL_PRESETS.some((p) => p.id === panelId)) setPanelChoice(panelId);
  };

  const handlePriorUpload = async (file: File) => {
    setUploadingPrior(true);
    setError(null);
    try {
      const saved = await onUploadPrior(file);
      setPriorId(saved.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to import prior DB.");
    } finally {
      setUploadingPrior(false);
    }
  };

  const handleDownloadTemplate = () => {
    if (!match) return;
    const tsv = buildSampleSheetTemplate(match.pairs, sheetMerge.metaBySample);
    triggerDownload(new Blob([tsv], { type: "text/tab-separated-values" }), `${runName || "run"}_sample_sheet.tsv`);
    usageAnalytics.recordExport("sample-sheet-template", "download");
  };

  // Start is single-flight: a second click while the first is still queueing the runs is ignored.
  const submitFlightRef = useRef(createSingleFlight());
  const [submitting, setSubmitting] = useState(false);
  const handleSubmit = () =>
    submitFlightRef.current.run(async () => {
      setSubmitting(true);
      try {
        await submitRuns();
      } finally {
        setSubmitting(false);
      }
    });

  const submitRuns = async () => {
    setError(null);
    if (!match || match.pairs.length === 0) {
      setError("Select paired FASTQ files first.");
      return;
    }
    // Cancel any background header probe so its workers and HTTP connections are freed for demux.
    probeAbortRef.current?.abort();
    probeAbortRef.current = null;
    setProbing(false);

    let panelPayload: MergedPanelPayload;
    try {
      if (panelChoice === "custom-upload") {
        if (!customAmpFile || !customFastaFile) {
          setError("Upload both amplicon_info.tsv and reference.fasta for a custom panel.");
          return;
        }
        const [ampText, fastaText] = await Promise.all([customAmpFile.text(), customFastaFile.text()]);
        const norm = validateCustomAmpliconInfo(ampText, customPanelName.trim() || "Custom Panel");
        validateCustomReferenceFasta(fastaText, Object.keys(norm.locusToPool));
        const saved = await onSaveCustomPanel(customPanelName.trim() || "Custom Panel", ampText, fastaText);
        panelPayload = buildCustomPanelPayload(saved);
      } else if (panelChoice.startsWith("custom:")) {
        const found = customPanels.find((p) => p.id === panelChoice);
        if (!found) {
          setError("Selected custom panel was not found.");
          return;
        }
        panelPayload = buildCustomPanelPayload(found);
      } else {
        panelPayload = resolvePresetPanel(panelChoice);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid panel files.");
      return;
    }

    let resolvedPrior: PriorDbRecord | null = selectedPrior;
    if (usingPreviousRuns) {
      if (selectedPriorRunIds.length === 0) {
        setError("Select at least one previous run to use as an allele prior.");
        return;
      }
      setBuildingPrior(true);
      try {
        resolvedPrior = await onBuildPriorFromRuns(selectedPriorRunIds);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to build prior from selected runs.");
        return;
      } finally {
        setBuildingPrior(false);
      }
    }

    const resolvedOpts: RunOptions = {
      ...options,
      workers: effectiveWorkers,
    };
    // Detected lab controls (e.g. `DS2-DC1-*` dilution series) get their role unless the sheet set one.
    const withDetectedRoles = (
      meta: Record<string, SampleMeta>,
      pairs: readonly MatchedFastqPair[]
    ): Record<string, SampleMeta> => {
      let out = meta;
      for (const pair of pairs) {
        if (pair.detectedRole === "sample" || meta[pair.sample]?.role) continue;
        if (out === meta) out = { ...meta };
        out[pair.sample] = { ...(meta[pair.sample] ?? { sample: pair.sample }), sample: pair.sample, role: pair.detectedRole };
      }
      return out;
    };
    const allMeta = withDetectedRoles(sheetMerge.metaBySample, match.pairs);
    const allSources = layersToSourceRefs(sheetLayers, sheetMerge);
    // The fast-path switch as it is now is recorded on runs that have ENA pairs (resumes keep it).
    const fastPath = fastPathAtSubmit(sraProxyBaseUrl());
    const fastPathFor = (pairs: readonly MatchedFastqPair[]) =>
      fastPath !== undefined && pairs.some((p) => enaPairRunAccession(p) !== null) ? { sraFastPath: fastPath } : {};

    const submissions: RunSubmission[] = willSplit
      ? runGroups.map((g, i) => {
          const slice = sliceSampleSheetForSamples(
            sheetMerge,
            sheetLayers,
            g.pairs.map((p) => p.sample)
          );
          const suggestedName = splitRunName(g, i, runName);
          return {
            runName: suggestedName,
            pairs: g.pairs,
            panel: panelPayload,
            prior: resolvedPrior,
            sampleMeta: withDetectedRoles(slice.sampleMeta, g.pairs),
            sampleSheetSources: slice.sampleSheetSources,
            options: resolvedOpts,
            ...fastPathFor(g.pairs),
            ...(stagedFolder ? { localFolder: stagedFolder } : {}),
          };
        })
      : [
          {
            runName: runName.trim() || "RUN",
            pairs: match.pairs,
            panel: panelPayload,
            prior: resolvedPrior,
            sampleMeta: allMeta,
            sampleSheetSources: allSources,
            options: resolvedOpts,
            ...fastPathFor(match.pairs),
            ...(stagedFolder ? { localFolder: stagedFolder } : {}),
          },
        ];

    // Staging stays until the runs are safely queued, so a failed submission loses nothing.
    if (!(await onStartRuns(submissions))) return;

    // If we queued behind an active run (or submitted multiple split runs), reset staged files
    if (activeRunName || submissions.length > 1) {
      probeGateRef.current.begin(); // a probe still running belongs to the staging just cleared
      setProbing(false);
      setMatch(null);
      setMatchSource(null);
      setStagedFolder(null);
      setProbedMeta(null);
      stagingAbortRef.current?.abort();
      setSheetLayers([]);
      setRunNameManual(false);
      setRunName(`RUN_${new Date().toISOString().slice(0, 10).replace(/-/g, "")}_${queuedCount + submissions.length + 1}`);
    }
  };

  // Rough wall-time estimate (~5.5 MB gz / sec / worker across typical MADHatTeR samples)
  const estSeconds = match
    ? Math.max(2, Math.round(match.totalBytes / (5.5e6 * Math.max(1, effectiveWorkers)) + match.pairs.length * 0.12))
    : null;

  const hwHint = hwInfo.deviceMemoryGb
    ? `Auto ${hwInfo.recommended} (${hwInfo.cpuCores}c · ${hwInfo.deviceMemoryGb}GB)`
    : `Auto ${hwInfo.recommended} (${hwInfo.cpuCores} cores)`;

  return (
    <div className="centered-form">
      <div>
        <div className="page-title">New Run</div>
        <div className="page-sub">
          Call amplicon haplotypes locally in your browser — raw FASTQs never leave this device.
        </div>
      </div>

      {/* Source switcher (tabs come from the src/sources/tabs/ plug-in directory) */}
      <div className="source-tabs" role="tablist" aria-label="FASTQ source">
        {fastqSourceTabs.map((t) => {
          const Icon = t.icon;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={sourceMode === t.id}
              className={`source-tab ${sourceMode === t.id ? "active" : ""}`}
              onClick={() => setSourceMode(t.id)}
            >
              {Icon && <Icon size={13} />} {t.label}
            </button>
          );
        })}
      </div>

      {fastqSourceTabs
        .filter((t) => t.id === sourceMode)
        .map((t) => {
          const Tab = t.component;
          return (
            <Tab
              key={t.id}
              onStage={(payload) => handleStage(t.id, payload)}
              onError={setError}
              stagedCount={matchSource?.id === t.id && match ? match.pairs.length : 0}
            />
          );
        })}

      {match && (
        <div className="staged-summary">
          <span className="pill ok">
            ✓ {match.pairs.length} paired sample{match.pairs.length === 1 ? "" : "s"} ·{" "}
            {formatBytes(match.totalBytes)}
            {matchSource && matchSource.id !== "local" ? ` · ${matchSource.label}` : ""}
            {match.negCount > 0 ? ` · ${match.negCount} neg` : ""}
            {match.posCount > 0 ? ` · ${match.posCount} pos` : ""}
          </span>
          {probing && (
            <span style={{ fontSize: 11.5, color: "var(--fg-2)" }}>
              Detecting sequencing chemistry &amp; run IDs…
            </span>
          )}
          {!probing && runGroups.length === 1 && runGroups[0] && (
            <span className="pill brand">
              {runGroups[0].platforms.size > 0
                ? [...runGroups[0].platforms].join(" / ")
                : "Chemistry auto"}
              {" · "}
              {runGroups[0].twoColourCount > 0 && runGroups[0].fourColourCount > 0
                ? "Mixed 2c/4c"
                : runGroups[0].twoColourCount > 0
                  ? "2-colour (poly-G trim)"
                  : "4-colour"}
              {runGroups[0].kind === "run" ? ` · ${runGroups[0].label}` : ""}
            </span>
          )}
          {match.orphans.length > 0 && (
            <span style={{ fontSize: 11.5, color: "var(--warn)" }}>
              {match.orphans.length} unpaired file{match.orphans.length === 1 ? "" : "s"} skipped ({match.orphans.slice(0, 2).join(", ")})
            </span>
          )}
        </div>
      )}

      {/* Multi-run detection callout (for clean per-run calibration) */}
      {!probing && hasMultipleRuns && (
        <div className="alert-banner info" style={{ flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, fontWeight: 600 }}>
            <Layers size={15} />
            {runGroups.length} sequencing runs detected across these FASTQs
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 12, color: "var(--fg)" }}>
            {runGroups.map((g) => (
              <div key={g.key} style={{ fontFamily: "var(--f-mono)", fontSize: 11.5 }}>
                • {g.label} — {g.pairs.length} samples (
                {g.platforms.size > 0 ? [...g.platforms].join("/") : "unknown"},{" "}
                {g.twoColourCount >= g.fourColourCount ? "2-colour" : "4-colour"})
              </div>
            ))}
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--fg)", cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={splitByRun}
              onChange={(e) => setSplitByRun(e.target.checked)}
            />
            Calibrate each sequencing run separately (queues {runGroups.length} runs — recommended)
          </label>
          {!splitByRun && (
            <div style={{ fontSize: 11.5, color: "var(--warn)" }}>
              Combining multiple flowcells into a single calibration fits one shared error model across different runs.
            </div>
          )}
        </div>
      )}

      <div className="form-grid-2">
        <div className="field">
          <label>
            Panel <span className="hint">Embedded</span>
          </label>
          <select value={panelChoice} onChange={(e) => setPanelChoice(e.target.value)}>
            <optgroup label="MADHatTeR &amp; PfPHAST (Embedded)">
              {PANEL_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </optgroup>
            {customPanels.length > 0 && (
              <optgroup label="Saved Custom Panels">
                {customPanels.map((cp) => (
                  <option key={cp.id} value={cp.id}>
                    {cp.name} ({cp.targetCount} loci)
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="Custom">
              <option value="custom-upload">+ Upload amplicon_info + FASTA…</option>
            </optgroup>
          </select>
        </div>

        <div className="field">
          <label>
            Allele Prior <span className="hint">Optional db.tsv or runs</span>
          </label>
          <select
            value={priorId}
            disabled={uploadingPrior || buildingPrior}
            onChange={(e) => {
              const val = e.target.value;
              if (val === "__upload__") {
                priorInputRef.current?.click();
              } else {
                setPriorId(val);
                if (val === "__from_runs__" && selectedPriorRunIds.length === 0 && eligiblePriorRuns.length > 0) {
                  // Pre-select runs matching the currently chosen panel (or the most recent run)
                  const matching = eligiblePriorRuns.filter((r) => r.panel.id === panelChoice);
                  setSelectedPriorRunIds(
                    (matching.length > 0 ? matching : [eligiblePriorRuns[0]!]).map((r) => r.id)
                  );
                }
              }
            }}
          >
            <option value="none">None (neutral prior)</option>
            {eligiblePriorRuns.length > 0 && (
              <option value="__from_runs__">
                Use previous runs as prior ({eligiblePriorRuns.length} available)…
              </option>
            )}
            {priors.length > 0 && (
              <optgroup label="Saved Prior Snapshots">
                {priors.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.rowCount.toLocaleString()} alleles)
                  </option>
                ))}
              </optgroup>
            )}
            <option value="__upload__">+ Upload db.tsv snapshot…</option>
          </select>
          <input
            ref={priorInputRef}
            type="file"
            accept=".tsv,.txt"
            style={{ display: "none" }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handlePriorUpload(f);
              e.target.value = "";
            }}
          />
        </div>
      </div>

      {usingPreviousRuns && eligiblePriorRuns.length > 0 && (
        <div className="adv-panel" style={{ marginTop: 0, gap: 8 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={{ fontSize: 12, fontWeight: 600 }}>
              Select runs to compile into an allele prior ({selectedPriorRunIds.length} selected)
            </span>
            <div style={{ display: "flex", gap: 8, fontSize: 11.5 }}>
              <button
                type="button"
                className="inline-link"
                onClick={() => setSelectedPriorRunIds(eligiblePriorRuns.map((r) => r.id))}
              >
                Select all
              </button>
              <button
                type="button"
                className="inline-link"
                onClick={() => setSelectedPriorRunIds([])}
              >
                Clear
              </button>
            </div>
          </div>
          <div className="prior-run-picker">
            {eligiblePriorRuns.map((r) => {
              const checked = selectedPriorRunIds.includes(r.id);
              const differentPanel = panelChoice !== "custom-upload" && r.panel.id !== panelChoice;
              return (
                <label key={r.id} className={`prior-run-row ${checked ? "checked" : ""}`}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => togglePriorRun(r.id)}
                  />
                  <span style={{ fontWeight: 500, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {r.name}
                  </span>
                  <span className="pill" style={{ fontSize: 10.5, padding: "1px 6px" }}>
                    {r.sampleNames.length} samples
                  </span>
                  <span
                    className={`pill ${differentPanel ? "warn" : ""}`}
                    style={{ fontSize: 10.5, padding: "1px 6px" }}
                    title={differentPanel ? "Different panel from the one currently selected" : r.panel.label}
                  >
                    {r.panel.label}
                  </span>
                </label>
              );
            })}
          </div>
          <div style={{ fontSize: 11.5, color: "var(--fg-2)" }}>
            Compiled from Level-1 haplotype evidence (controls automatically excluded) using <code>twain</code>&apos;s exact prior-odds model.
          </div>
        </div>
      )}

      {panelChoice === "custom-upload" && (
        <div className="adv-panel" style={{ marginTop: 0 }}>
          <div className="field">
            <label>Panel name</label>
            <input
              type="text"
              value={customPanelName}
              onChange={(e) => setCustomPanelName(e.target.value)}
            />
          </div>
          <div className="form-grid-2">
            <div className="field">
              <label>amplicon_info.tsv</label>
              <input
                type="file"
                accept=".tsv,.txt"
                onChange={(e) => setCustomAmpFile(e.target.files?.[0] ?? null)}
              />
            </div>
            <div className="field">
              <label>reference.fasta</label>
              <input
                type="file"
                accept=".fasta,.fa,.fna"
                onChange={(e) => setCustomFastaFile(e.target.files?.[0] ?? null)}
              />
            </div>
          </div>
        </div>
      )}

      {selfLeakWarning && (
        <div className="alert-banner warn">
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            <strong>{runName}</strong> appears in this prior snapshot&apos;s <code># runs:</code> list.
            Avoid calling a run with a prior built from itself.
          </div>
        </div>
      )}

      <div>
        <button
          type="button"
          className="btn ghost sm"
          style={{ paddingLeft: 0 }}
          onClick={() => setAdvOpen((v) => !v)}
        >
          {advOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          Advanced options &amp; plate map
        </button>

        {advOpen && (
          <div className="adv-panel">
            <div className="form-grid-2">
              <div className="field">
                <label>Run name</label>
                <input
                  type="text"
                  value={runName}
                  onChange={(e) => {
                    setRunNameManual(true);
                    setRunName(e.target.value);
                  }}
                />
              </div>
            </div>

            <SampleSheetPanel
              layers={sheetLayers}
              merge={sheetMerge}
              stagedSampleIds={stagedSampleIds}
              onAddLayers={(added) => setSheetLayers((prev) => [...prev, ...added])}
              onRemoveLayer={(id) => setSheetLayers((prev) => prev.filter((l) => l.id !== id))}
              onReplaceLayer={(id, replacements) =>
                setSheetLayers((prev) => prev.flatMap((l) => (l.id === id ? replacements : [l])))
              }
              onAcceptLayer={(id) =>
                setSheetLayers((prev) => prev.map((l) => (l.id === id ? { ...l, proposed: false } : l)))
              }
              onDownloadTemplate={match ? handleDownloadTemplate : undefined}
              onError={setError}
            />

            <div className="form-grid-2">
              <div className="field">
                <label>log10p threshold</label>
                <NumericInput
                  min={0}
                  step="0.5"
                  value={options.log10p}
                  emptyFallback={DEFAULT_RUN_OPTIONS.log10p}
                  onChange={(log10p) => setOptions((prev) => ({ ...prev, log10p }))}
                />
              </div>
              <div className="field">
                <label>Prior weight (db_weight)</label>
                <NumericInput
                  min={0}
                  step="0.1"
                  value={options.dbWeight}
                  emptyFallback={DEFAULT_RUN_OPTIONS.dbWeight}
                  onChange={(dbWeight) => setOptions((prev) => ({ ...prev, dbWeight }))}
                />
              </div>
              <div className="field">
                <label>
                  Web Workers <span className="hint">{hwHint}</span>
                </label>
                <NumericInput
                  min={1}
                  max={hwInfo.maxAllowed}
                  integer
                  value={effectiveWorkers}
                  emptyFallback={effectiveWorkers}
                  onChange={(workers) => {
                    setWorkersManual(true);
                    setOptions((prev) => ({ ...prev, workers }));
                  }}
                />
              </div>
              <div className="field">
                <label>Jackpot kappa</label>
                <NumericInput
                  min={0}
                  step="0.01"
                  value={options.kappa}
                  emptyFallback={DEFAULT_RUN_OPTIONS.kappa}
                  onChange={(kappa) => setOptions((prev) => ({ ...prev, kappa }))}
                />
              </div>
            </div>

            <div className="field">
              <label>
                Sequencing chemistry <span className="hint">Per-file in twain</span>
              </label>
              <select
                value={options.chemistry}
                onChange={(e) => setOptions({ ...options, chemistry: e.target.value as ChemistryMode })}
              >
                <option value="auto">Auto-detect per file (recommended)</option>
                <option value="2colour">Force 2-colour (NextSeq / NovaSeq poly-G trim)</option>
                <option value="4colour">Force 4-colour (MiSeq / HiSeq / AVITI)</option>
              </select>
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: "var(--fg-2)", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={options.contamination}
                onChange={(e) => setOptions({ ...options, contamination: e.target.checked })}
              />
              Run plate-level contamination detection (<code>cross_talk</code>)
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: "var(--fg-2)", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={options.keepEvidence}
                onChange={(e) => setOptions({ ...options, keepEvidence: e.target.checked })}
              />
              Keep compact Pass-1 cache (~0.4 MB/sample) for instant re-calling
            </label>
          </div>
        )}
      </div>

      {error && (
        <div className="alert-banner err">
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
          <div>{error}</div>
        </div>
      )}

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          paddingTop: 12,
          borderTop: "1px solid var(--bd)",
          flexWrap: "wrap",
        }}
      >
        <div style={{ fontSize: 12, color: "var(--fg-2)" }}>
          {activeRunName
            ? `${activeRunName} is running${queuedCount > 0 ? ` (+${queuedCount} queued)` : ""} — new runs start automatically in order`
            : match
              ? `Est. ~${estSeconds && estSeconds >= 60 ? `${Math.round(estSeconds / 60)} min` : `${estSeconds}s`} · ${Math.min(effectiveWorkers, match.pairs.length)} worker${Math.min(effectiveWorkers, match.pairs.length) === 1 ? "" : "s"}`
              : ""}
        </div>
        <button
          type="button"
          className="btn primary"
          disabled={!match || uploadingPrior || buildingPrior || submitting}
          onClick={() => void handleSubmit()}
        >
          {buildingPrior
            ? "Building Prior…"
            : willSplit
              ? activeRunName
                ? `Add ${runGroups.length} Runs to Queue →`
                : `Queue ${runGroups.length} Runs →`
              : activeRunName
                ? "Add to Queue →"
                : "Run Analysis →"}
        </button>
      </div>
    </div>
  );
}
