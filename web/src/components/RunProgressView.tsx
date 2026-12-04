import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, Clock, X } from "lucide-react";
import { formatEta } from "../lib/eta";
import { formatBytes, formatDuration, formatRate } from "../lib/format";
import { ENA_FASTQ_SAMPLE_LIMIT } from "../engine/originLimiter";
import { FALLBACK_REASON_LABELS, TRANSPORT_LABELS } from "../lib/sraTransport";
import {
  classifyLiveSample,
  computeLiveNegPairThreshold,
  evaluateLiveAlerts,
} from "../lib/liveQc";
import { median, naturalCompare } from "../lib/qc";
import { resumedChip } from "../lib/runRecovery";
import { inFlightSamples, pausingMessage } from "../lib/runPause";
import { DEFAULT_QC_THRESHOLDS, type QcThresholds } from "../lib/qcThresholds";
import { buildSampleDisplayMap, shortSampleName } from "../lib/sampleNames";
import type {
  ActiveRunProgress,
  LiveRunTelemetry,
  LiveSampleTelemetry,
  QueuedRunSummary,
  RunRecord,
} from "../types";
import { QcDistributionChart, YieldTimeSeries } from "./charts/ProcessingCharts";
import { FunnelCard } from "./FunnelCard";

interface RunProgressViewProps {
  progress: ActiveRunProgress;
  queuedRuns: QueuedRunSummary[];
  thresholds?: QcThresholds;
  completed?: boolean;
  durationMs?: number;
  timingsMs?: RunRecord["timingsMs"];
  onCancel: () => void;
  /** Shown as a Pause button next to Cancel when the run can be paused (new runs and resumes). */
  onPause?: () => void;
  /** Pause was pressed; the run is draining its in-flight samples. */
  pausing?: boolean;
  onRemoveQueued: (queueId: string) => void;
  onClearQueue: () => void;
}

const ROWS_96 = ["A", "B", "C", "D", "E", "F", "G", "H"];
const ROWS_384 = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P"];

type MatrixMetric = "status" | "merge" | "loci" | "depth";
type QcChartMode = "loci" | "depth" | "pools";

const PHASE_ORDER: Array<{ key: ActiveRunProgress["phase"]; label: string }> = [
  { key: "demux", label: "1. Demux" },
  { key: "calibrate", label: "2. Calibrate" },
  { key: "call", label: "3. Call" },
  { key: "annotate", label: "4. QC & Annotate" },
];

function phaseIndex(phase: ActiveRunProgress["phase"]): number {
  if (phase === "demux") return 0;
  if (phase === "calibrate") return 1;
  if (phase === "call") return 2;
  return 3;
}

function phaseBadgeText(phase: ActiveRunProgress["phase"], isRecall?: boolean): string {
  switch (phase) {
    case "demux":
      return "Demux · Pass 1";
    case "calibrate":
      return "Calibrating";
    case "call":
      return isRecall ? "Re-calling · Pass 2" : "Calling · Pass 2";
    case "contam":
      return "Contam check";
    case "annotate":
      return "Annotating";
    case "saving":
      return "Saving outputs";
  }
}

function parseWell(well: string): { row: string; col: number } | null {
  const m = /^([A-P])0?(\d{1,2})$/i.exec(well.trim());
  if (!m) return null;
  return { row: m[1]!.toUpperCase(), col: Number(m[2]) };
}

function tileBackground(
  sample: LiveSampleTelemetry,
  metric: MatrixMetric,
  targetCount: number,
  thresholds: QcThresholds,
  negPairThreshold: number
): string | undefined {
  if (sample.stage === "queued") return undefined;
  if (sample.stage === "demuxing" || sample.stage === "calling") {
    return "var(--brand-soft)";
  }
  const st = classifyLiveSample(sample, targetCount, thresholds, negPairThreshold);
  if (metric === "status") {
    if (st.key === "neg-ok") return "var(--bg-sub)";
    if (st.key === "neg-fail" || st.key === "fail") return "var(--viz-fail)";
    if (st.key === "warn" || st.key === "pos-warn") return "var(--viz-warn)";
    return "var(--viz-pass)";
  }
  if (metric === "merge") {
    if (sample.role === "neg") return st.key === "neg-fail" ? "var(--viz-fail)" : "var(--bg-sub)";
    const rate = sample.mergeRate ?? 0;
    if (rate * 100 < thresholds.sampleLowMergePct) return "var(--viz-fail)";
    if (rate < 0.65) return "var(--viz-warn)";
    const mix = Math.round(28 + Math.min(1, rate) * 70);
    return `color-mix(in srgb, var(--viz-pass) ${mix}%, var(--bg-sub))`;
  }
  if (metric === "loci") {
    if (sample.role === "neg") return st.key === "neg-fail" ? "var(--viz-fail)" : "var(--bg-sub)";
    const loci = sample.stage === "called" ? (sample.lociCalled ?? 0) : (sample.lociWithReads ?? 0);
    const pct = targetCount > 0 ? (loci / targetCount) * 100 : 0;
    if (pct < thresholds.sampleFailLociPct) return "var(--viz-fail)";
    if (pct < thresholds.samplePassLociPct) return "var(--viz-warn)";
    const mix = Math.round(35 + Math.min(100, pct) * 0.65);
    return `color-mix(in srgb, var(--viz-pass) ${mix}%, var(--bg-sub))`;
  }
  if (sample.role === "neg") return st.key === "neg-fail" ? "var(--viz-fail)" : "var(--bg-sub)";
  if (sample.stage !== "called") return "color-mix(in srgb, var(--viz-pass) 25%, var(--bg-sub))";
  const depth = sample.medianDepth ?? 0;
  if (depth < thresholds.sampleMinDepth) return "var(--viz-fail)";
  const logRatio = Math.min(1, Math.max(0, Math.log10(Math.max(1, depth)) / 3.5));
  return `color-mix(in srgb, var(--viz-pass) ${Math.round(24 + logRatio * 74)}%, var(--bg-sub))`;
}

function tileGlyph(
  sample: LiveSampleTelemetry,
  _stKey: ReturnType<typeof classifyLiveSample>["key"]
): { text: string; lightText: boolean } {
  if (sample.role === "neg") return { text: "N", lightText: _stKey === "neg-fail" };
  if (sample.role === "pos") {
    return {
      text: "P",
      lightText: sample.stage !== "queued" && sample.stage !== "demuxing" && sample.stage !== "calling",
    };
  }
  return { text: "", lightText: false };
}

export function selectVisibleWorkerLanes<T extends { phase: string }>(
  workers: readonly T[],
  activeWorkers: number
): T[] {
  if (activeWorkers <= 0 || activeWorkers >= workers.length) return [...workers];
  const busy = workers.filter((w) => w.phase !== "idle");
  const idle = workers.filter((w) => w.phase === "idle");
  const chosen = new Set([...busy, ...idle].slice(0, Math.max(activeWorkers, busy.length)));
  // Preserve original worker lane order so rows never jump around as lanes go idle/busy.
  return workers.filter((w) => chosen.has(w));
}

/** An in-flight sample's transport chip, its live download rate, and why it fell back (ENA runs). */
function SampleTransportLine({ sample }: { sample: LiveSampleTelemetry }) {
  if (!sample.transport) return null;
  return (
    <span className="live-w-transport" style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 10.5, color: "var(--fg-2)" }}>
      <span className={`pill ${sample.transport === "aws-odp-sra" ? "brand" : ""}`} style={{ fontSize: 10, padding: "0 6px" }}>
        {TRANSPORT_LABELS[sample.transport]}
      </span>
      {sample.downloadRate !== undefined && <span className="mono">{formatRate(sample.downloadRate)}</span>}
      {sample.fallbackReason && (
        <span title="This sample's AWS Open Data download failed, so it fell back to ENA">
          fell back: {FALLBACK_REASON_LABELS[sample.fallbackReason]}
        </span>
      )}
    </span>
  );
}

/**
 * The per-origin cap note for ENA runs: ENA's FASTQ host takes one sample at a time, so it is shown
 * only while ENA FASTQ samples are downloading. `null` when it doesn't apply.
 */
function enaCapNote(samples: readonly LiveSampleTelemetry[]): string | null {
  if (!samples.some((s) => s.stage === "demuxing" && s.transport === "ena-fastq")) return null;
  const n = ENA_FASTQ_SAMPLE_LIMIT;
  const odp = samples.some((s) => s.transport === "aws-odp-sra");
  return `ENA .fastq.gz downloads run ${n} ${n === 1 ? "sample" : "samples"} at a time (ENA's per-host limit)${
    odp ? "; AWS Open Data downloads aren't capped." : "."
  }`;
}

export function RunProgressView({
  progress,
  queuedRuns,
  thresholds = DEFAULT_QC_THRESHOLDS,
  completed = false,
  durationMs,
  timingsMs,
  onCancel,
  onPause,
  pausing = false,
  onRemoveQueued,
  onClearQueue,
}: RunProgressViewProps) {
  const statusMessage = pausing ? pausingMessage(inFlightSamples(progress)) : progress.message;
  const pauseButton = onPause && (
    <button type="button" className="btn sm" onClick={onPause} disabled={pausing}>
      {pausing ? "Pausing…" : "Pause"}
    </button>
  );
  const curIdx = completed ? PHASE_ORDER.length : phaseIndex(progress.phase);
  const [now, setNow] = useState(() => Date.now());
  const [metric, setMetric] = useState<MatrixMetric>("status");
  const [qcChartMode, setQcChartMode] = useState<QcChartMode>("loci");
  const [pinnedSample, setPinnedSample] = useState<string | null>(null);
  const [selectedPlate, setSelectedPlate] = useState<string>("");

  useEffect(() => {
    if (completed) return;
    const tm = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tm);
  }, [completed]);

  useEffect(() => {
    setPinnedSample(null);
    setMetric("status");
    setQcChartMode("loci");
    setSelectedPlate("");
  }, [progress.runId]);

  const elapsedMs =
    completed && typeof durationMs === "number" ? durationMs : Math.max(0, now - progress.startedAt);
  const telemetry: LiveRunTelemetry | undefined = progress.telemetry;

  const displayMap = useMemo(
    () => buildSampleDisplayMap((telemetry?.samples ?? []).map((s) => s.sample)),
    [telemetry?.samples]
  );

  const plates = useMemo(() => {
    if (!telemetry) return [];
    const names = [...new Set(telemetry.samples.filter((s) => s.well).map((s) => s.plate || "Plate 1"))];
    return names.sort(naturalCompare);
  }, [telemetry]);

  const hasSpatialMap = plates.length > 0;
  const activePlate = plates.includes(selectedPlate) ? selectedPlate : plates[0] ?? "Plate 1";

  const plateLayout = useMemo(() => {
    if (!telemetry || !hasSpatialMap) return null;
    const onPlate = telemetry.samples.filter((s) => s.well && (s.plate || "Plate 1") === activePlate);
    const byCoord = new Map<string, LiveSampleTelemetry>();
    let is384 = false;
    for (const s of onPlate) {
      const p = parseWell(s.well!);
      if (!p) continue;
      if (ROWS_96.indexOf(p.row) === -1 || p.col > 12) is384 = true;
      byCoord.set(`${p.row}${p.col}`, s);
    }
    const rows = is384 ? ROWS_384 : ROWS_96;
    const cols = Array.from({ length: is384 ? 24 : 12 }, (_, i) => i + 1);
    const unmapped = telemetry.samples.filter((s) => !s.well);
    return { rows, cols, byCoord, is384, unmapped };
  }, [telemetry, hasSpatialMap, activePlate]);

  const derived = useMemo(() => {
    if (!telemetry) return null;
    const negPairThreshold = computeLiveNegPairThreshold(telemetry.samples, thresholds);
    const inCallPhase = progress.phase === "call" || progress.phase === "contam" || progress.phase === "annotate" || progress.phase === "saving";
    const hasCalled = telemetry.callDone > 0;
    const alerts = evaluateLiveAlerts(telemetry, thresholds);

    const clinicalDone = telemetry.samples.filter(
      (s) => s.role !== "neg" && (s.stage === "demuxed" || s.stage === "calling" || s.stage === "called")
    );
    const clinicalCalled = telemetry.samples.filter((s) => s.role !== "neg" && s.stage === "called");
    const clinicalPass = clinicalDone.filter((s) => {
      const st = classifyLiveSample(s, telemetry.targetCount, thresholds, negPairThreshold);
      return st.key === "pass" || st.key === "pos-ok";
    });

    const lociVals = clinicalDone.map((s) =>
      hasCalled && s.stage === "called" ? (s.lociCalled ?? 0) : (s.lociWithReads ?? 0)
    );
    const medLoci = lociVals.length > 0 ? Math.round(median(lociVals)) : 0;
    const medDepth =
      clinicalCalled.length > 0 ? Math.round(median(clinicalCalled.map((s) => s.medianDepth ?? 0))) : 0;

    const allNtcs = telemetry.samples.filter((s) => s.role === "neg");
    const doneNtcs = allNtcs.filter((s) => s.stage === "demuxed" || s.stage === "calling" || s.stage === "called");
    const cleanNtcs = doneNtcs.filter(
      (s) => classifyLiveSample(s, telemetry.targetCount, thresholds, negPairThreshold).key === "neg-ok"
    );

    const mergeRatePct =
      telemetry.funnel.input > 0 ? (telemetry.funnel.kept / telemetry.funnel.input) * 100 : 0;

    const inspected =
      (pinnedSample ? telemetry.samples.find((s) => s.sample === pinnedSample) : null) ??
      (telemetry.lastCompletedSample
        ? telemetry.samples.find((s) => s.sample === telemetry.lastCompletedSample)
        : null) ??
      telemetry.samples.find((s) => s.stage === "demuxing" || s.stage === "calling") ??
      telemetry.samples[0] ??
      null;

    const avgMbps =
      telemetry.trace.length > 0
        ? median(telemetry.trace.map((p) => p.mbps).filter((v) => v > 0))
        : 0;

    return {
      negPairThreshold,
      inCallPhase,
      hasCalled,
      alerts,
      clinDoneCount: clinicalDone.length,
      passPct: clinicalDone.length > 0 ? Math.round((clinicalPass.length / clinicalDone.length) * 100) : 0,
      medLoci,
      medDepth,
      allNtcsCount: allNtcs.length,
      doneNtcsCount: doneNtcs.length,
      cleanNtcsCount: cleanNtcs.length,
      mergeRatePct,
      inspected,
      hasMultiPools: telemetry.poolNames.length > 1,
      avgMbps,
    };
  }, [telemetry, thresholds, progress.phase, pinnedSample]);

  if (!telemetry || !derived) {
    return (
      <div className="live-dash">
        <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
            <div>
              <div className="page-title">{progress.runName}</div>
              <div className="page-sub">
                {progress.panelLabel} · {progress.priorLabel}
              </div>
            </div>
            <span className="pill brand mono">{progress.percent}%</span>
          </div>
          <div className="prog-track">
            <div className="prog-fill" style={{ width: `${progress.percent}%` }} />
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 10, fontSize: 12.5, color: "var(--fg-2)" }}>
            <span>{statusMessage}</span>
            <span className="mono">{formatEta(progress.etaSeconds)}</span>
          </div>
          {!completed && (
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              {pauseButton}
              <button className="btn sm" onClick={onCancel}>
                Cancel Current
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  const activeChartMode: QcChartMode =
    qcChartMode === "pools" && (!derived.hasMultiPools || !derived.hasCalled)
      ? "loci"
      : qcChartMode === "depth" && !derived.hasCalled
        ? "loci"
        : qcChartMode;

  const activeMetric: MatrixMetric = metric === "depth" && !derived.hasCalled ? "status" : metric;
  const totalSamples = telemetry.samples.length;

  const stepSubText = (key: ActiveRunProgress["phase"], idx: number): string => {
    if (completed && timingsMs) {
      if (key === "demux") return formatDuration(timingsMs.demux);
      if (key === "calibrate") return formatDuration(timingsMs.calibrate);
      if (key === "call") return formatDuration(timingsMs.call);
      return formatDuration(timingsMs.contam + timingsMs.annotate);
    }
    if (key === "demux") return telemetry.isRecall ? "cached" : `${telemetry.demuxDone}/${totalSamples}`;
    if (key === "calibrate") return idx < curIdx ? "done" : idx === curIdx ? "fit…" : "wait";
    if (key === "call") return `${telemetry.callDone}/${totalSamples}`;
    return idx < curIdx ? "done" : idx === curIdx ? progress.phase : "wait";
  };

  const inspected = derived.inspected;
  const inspectedStatus = inspected
    ? classifyLiveSample(inspected, telemetry.targetCount, thresholds, derived.negPairThreshold)
    : null;

  const matrixCard = (
    <div className="card live-matrix-card">
      <div className="card-head">
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span className="card-title">
            {completed
              ? hasSpatialMap
                ? "Plate Processing Status"
                : "Sample Status"
              : hasSpatialMap
                ? "Live Plate Activity"
                : "Live Sample Matrix"}
          </span>
          <span className="mono" style={{ fontSize: 11.5, color: "var(--fg-2)" }}>
            {derived.inCallPhase
              ? `${telemetry.callDone}/${totalSamples} called`
              : `${telemetry.demuxDone}/${totalSamples} demuxed`}
          </span>
          {plates.length > 1 && (
            <select
              aria-label="Select plate"
              value={activePlate}
              onChange={(e) => setSelectedPlate(e.target.value)}
              style={{ width: "auto", padding: "2px 7px", fontSize: 11.5 }}
            >
              {plates.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="seg sm" role="group" aria-label="Color matrix by">
          <button
            type="button"
            className={activeMetric === "status" ? "active" : ""}
            onClick={() => setMetric("status")}
          >
            Status
          </button>
          <button
            type="button"
            className={activeMetric === "merge" ? "active" : ""}
            onClick={() => setMetric("merge")}
          >
            Merge %
          </button>
          <button
            type="button"
            className={activeMetric === "loci" ? "active" : ""}
            onClick={() => setMetric("loci")}
          >
            Loci
          </button>
          {derived.hasCalled && (
            <button
              type="button"
              className={activeMetric === "depth" ? "active" : ""}
              onClick={() => setMetric("depth")}
            >
              Depth
            </button>
          )}
        </div>
      </div>

      {hasSpatialMap && plateLayout ? (
        <div className="live-plate-wrap">
          <div
            className={`live-plate-grid ${plateLayout.is384 ? "plate-384" : ""}`}
            style={{
              gridTemplateColumns: `18px repeat(${plateLayout.cols.length}, minmax(0, 1fr))`,
            }}
          >
            <div />
            {plateLayout.cols.map((c) => (
              <div key={c} className="live-plate-col mono">
                {c}
              </div>
            ))}
            {plateLayout.rows.map((r) => (
              <div key={r} style={{ display: "contents" }}>
                <div className="live-plate-row mono">{r}</div>
                {plateLayout.cols.map((c) => {
                  const s = plateLayout.byCoord.get(`${r}${c}`);
                  if (!s) {
                    return <div key={`${r}${c}`} className="live-well empty" />;
                  }
                  const st = classifyLiveSample(s, telemetry.targetCount, thresholds, derived.negPairThreshold);
                  const bg = tileBackground(s, activeMetric, telemetry.targetCount, thresholds, derived.negPairThreshold);
                  const glyph = tileGlyph(s, st.key);
                  const fillPct =
                    s.stage === "demuxing"
                      ? s.totalBytes > 0
                        ? Math.round((s.bytesRead / s.totalBytes) * 100)
                        : 50
                      : s.stage === "calling"
                        ? 65
                        : 0;
                  const isSelected = inspected?.sample === s.sample;
                  return (
                    <button
                      key={`${r}${c}`}
                      type="button"
                      className={`live-well ${s.stage === "queued" ? "queued" : ""} ${
                        s.stage === "demuxing" || s.stage === "calling" ? "active" : ""
                      } ${s.role === "neg" ? "neg-ring" : ""} ${isSelected ? "selected" : ""}`}
                      style={bg ? { background: bg } : undefined}
                      title={`${s.well} · ${s.sample} (${st.label})`}
                      onMouseEnter={() => setPinnedSample(s.sample)}
                      onClick={() => setPinnedSample(s.sample)}
                    >
                      {fillPct > 0 && <span className="live-well-fill" style={{ height: `${fillPct}%` }} />}
                      {glyph.text && (
                        <span
                          className="live-well-glyph"
                          style={{ color: glyph.lightText ? "#fff" : "var(--fg-2)" }}
                        >
                          {glyph.text}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
          {plateLayout.unmapped.length > 0 && (
            <div style={{ fontSize: 11, color: "var(--fg-3)", marginTop: 4 }}>
              +{plateLayout.unmapped.length} unmapped {plateLayout.unmapped.length === 1 ? "sample" : "samples"}
            </div>
          )}
        </div>
      ) : (
        <div className="live-channel-grid">
          {telemetry.samples.map((s, idx) => {
            const st = classifyLiveSample(s, telemetry.targetCount, thresholds, derived.negPairThreshold);
            const bg = tileBackground(s, activeMetric, telemetry.targetCount, thresholds, derived.negPairThreshold);
            const glyph = tileGlyph(s, st.key);
            const fillPct =
              s.stage === "demuxing"
                ? s.totalBytes > 0
                  ? Math.round((s.bytesRead / s.totalBytes) * 100)
                  : 50
                : s.stage === "calling"
                  ? 65
                  : 0;
            const isSelected = inspected?.sample === s.sample;
            const displayGlyph = glyph.text || (totalSamples <= 48 ? String(idx + 1) : "");
            return (
              <button
                key={s.sample}
                type="button"
                className={`live-channel-tile ${s.stage === "queued" ? "queued" : ""} ${
                  s.stage === "demuxing" || s.stage === "calling" ? "active" : ""
                } ${s.role === "neg" ? "neg-ring" : ""} ${isSelected ? "selected" : ""}`}
                style={bg ? { background: bg } : undefined}
                title={`${s.sample} (${st.label})`}
                onMouseEnter={() => setPinnedSample(s.sample)}
                onClick={() => setPinnedSample(s.sample)}
              >
                {fillPct > 0 && <span className="live-well-fill" style={{ height: `${fillPct}%` }} />}
                {displayGlyph && (
                  <span
                    className="live-well-glyph mono"
                    style={{
                      color: glyph.text
                        ? glyph.lightText
                          ? "#fff"
                          : "var(--fg-2)"
                        : s.stage === "queued" || s.stage === "demuxing" || s.stage === "calling"
                          ? "var(--fg-3)"
                          : "#fff",
                    }}
                  >
                    {displayGlyph}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Legend */}
      <div className="live-matrix-legend">
        <div className="live-legend-items">
          {activeMetric === "status" ? (
            <>
              {!completed && (
                <span className="live-lg-item"><span className="live-lg-dot active-dot" />Active</span>
              )}
              <span className="live-lg-item"><span className="live-lg-dot" style={{ background: "var(--viz-pass)" }} />Pass</span>
              <span className="live-lg-item"><span className="live-lg-dot" style={{ background: "var(--viz-warn)" }} />Partial</span>
              <span className="live-lg-item"><span className="live-lg-dot" style={{ background: "var(--viz-fail)" }} />Fail / Contam</span>
            </>
          ) : activeMetric === "merge" ? (
            <>
              <span className="live-lg-item"><span className="live-lg-dot" style={{ background: "var(--viz-pass)" }} />≥65%</span>
              <span className="live-lg-item"><span className="live-lg-dot" style={{ background: "var(--viz-warn)" }} />{thresholds.sampleLowMergePct}–65%</span>
              <span className="live-lg-item"><span className="live-lg-dot" style={{ background: "var(--viz-fail)" }} />&lt;{thresholds.sampleLowMergePct}%</span>
            </>
          ) : activeMetric === "loci" ? (
            <>
              <span className="live-lg-item"><span className="live-lg-dot" style={{ background: "var(--viz-pass)" }} />≥{thresholds.samplePassLociPct}%</span>
              <span className="live-lg-item"><span className="live-lg-dot" style={{ background: "var(--viz-warn)" }} />{thresholds.sampleFailLociPct}–{thresholds.samplePassLociPct}%</span>
              <span className="live-lg-item"><span className="live-lg-dot" style={{ background: "var(--viz-fail)" }} />&lt;{thresholds.sampleFailLociPct}%</span>
            </>
          ) : (
            <>
              <span className="live-lg-item"><span className="live-lg-dot" style={{ background: "var(--viz-pass)" }} />≥{thresholds.sampleMinDepth}×</span>
              <span className="live-lg-item"><span className="live-lg-dot" style={{ background: "var(--viz-fail)" }} />&lt;{thresholds.sampleMinDepth}×</span>
            </>
          )}
        </div>
        <span className="mono" style={{ fontSize: 10.5, color: "var(--fg-3)" }}>
          N = NTC · P = Pos · Hover to inspect
        </span>
      </div>

      {/* Inspector Strip */}
      {inspected && inspectedStatus && (
        <div className="live-inspector">
          <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, flexWrap: "wrap" }}>
            {inspected.well && (
              <span className="mono" style={{ fontWeight: 700, fontSize: 11.5 }}>
                {inspected.well}
              </span>
            )}
            <span style={{ fontWeight: 600, fontSize: 12, overflow: "hidden", textOverflow: "ellipsis" }}>
              {inspected.sample}
            </span>
            <span className={`pill ${inspectedStatus.cls === "muted" ? "" : inspectedStatus.cls}`}>
              {inspectedStatus.label}
            </span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2, minWidth: 0 }}>
            <span className="mono" style={{ fontSize: 11, color: "var(--fg-2)" }}>
              {inspected.stage === "queued" && (inspected.totalBytes > 0 ? `${formatBytes(inspected.totalBytes)} queued` : "Queued")}
              {inspected.stage === "demuxing" &&
                `W${(inspected.workerIdx ?? 0) + 1} · ${formatBytes(inspected.bytesRead)} / ${formatBytes(inspected.totalBytes)}`}
              {inspected.stage === "calling" &&
                `W${(inspected.workerIdx ?? 0) + 1} · calling ${inspected.lociWithReads ?? 0} loci…`}
              {inspected.stage === "demuxed" &&
                `${(inspected.inputPairs ?? 0).toLocaleString()} pairs · ${((inspected.mergeRate ?? 0) * 100).toFixed(1)}% kept · ${inspected.lociWithReads ?? 0}/${telemetry.targetCount} loci`}
              {inspected.stage === "called" &&
                `${inspected.lociCalled ?? 0}/${telemetry.targetCount} called · ${(inspected.medianDepth ?? 0).toLocaleString()}× depth · ${Math.round(inspected.genomes ?? 0).toLocaleString()} genomes`}
            </span>
            {inspected.transport && (inspected.stage === "demuxing" || inspected.fallbackReason) && (
              <SampleTransportLine sample={inspected} />
            )}
            {(inspected.chemistry || inspected.chemistrySource) && (
              <span className="mono" style={{ fontSize: 11, color: "var(--fg-2)" }}>
                Chemistry: {inspected.chemistry ?? "pending"}
                {inspected.chemistrySource ? ` · ${inspected.chemistrySource}` : ""}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );

  const phasesOrWorkersCard =
    completed && timingsMs ? (
      <div className="card">
        <div className="card-head">
          <span className="card-title">Phase Timings</span>
          <span className="mono" style={{ fontSize: 11.5, color: "var(--fg-2)" }}>
            {formatDuration(timingsMs.total)} total
          </span>
        </div>
        <div className="live-worker-list">
          {(
            [
              { label: "Demux & Merge", ms: timingsMs.demux },
              { label: "Calibrate", ms: timingsMs.calibrate },
              { label: "Allele Calling", ms: timingsMs.call },
              { label: "Contam Check", ms: timingsMs.contam },
              { label: "Annotate", ms: timingsMs.annotate },
            ] as const
          ).map((phase) => {
            const pct =
              timingsMs.total > 0 ? Math.min(100, Math.round((phase.ms / timingsMs.total) * 100)) : 0;
            return (
              <div key={phase.label} className="live-worker-row">
                <span className="mono live-w-sample" style={{ gridColumn: "span 2" }} title={phase.label}>
                  {phase.label}
                </span>
                <div className="live-w-track">
                  <div
                    className="live-w-fill"
                    style={{ width: `${phase.ms > 0 ? Math.max(3, pct) : 0}%` }}
                  />
                </div>
                <span className="mono live-w-pct">{formatDuration(phase.ms)}</span>
              </div>
            );
          })}
        </div>
      </div>
    ) : (() => {
      const pooledCount = telemetry.workers.length;
      // ENA runs know each sample's transport: the cap applies only while ENA FASTQ samples download.
      const knowsTransports = telemetry.samples.some((s) => s.transport);
      const capNote = progress.phase === "demux" && knowsTransports ? enaCapNote(telemetry.samples) : null;
      const cappedWorkers = !knowsTransports && progress.activeWorkers > 0 && progress.activeWorkers < pooledCount;
      const sampleByName = new Map(telemetry.samples.map((s) => [s.sample, s]));
      const visibleWorkers = selectVisibleWorkerLanes(telemetry.workers, progress.activeWorkers);
      return (
      <div className="card">
        <div className="card-head">
          <span className="card-title">Active Worker Lanes</span>
          <span
            className="mono"
            style={{ fontSize: 11.5, color: "var(--fg-2)" }}
            title={
              cappedWorkers
                ? `Download concurrency is capped to ${progress.activeWorkers} during streaming; all ${pooledCount} pooled threads run during calling.`
                : undefined
            }
          >
            {progress.activeWorkers} {progress.activeWorkers === 1 ? "thread" : "threads"}
            {cappedWorkers ? ` (${pooledCount} pooled)` : ""}
          </span>
        </div>
        {capNote && (
          <div style={{ fontSize: 11.5, color: "var(--fg-2)", marginBottom: 8 }}>{capNote}</div>
        )}
        <div className="live-worker-list">
          {visibleWorkers.map((w) => {
            const pct = Math.round(w.progress * 100);
            const fullLabel = w.sample
              ? w.well
                ? `${w.well} ${w.sample}`
                : w.sample
              : w.phase === "idle"
                ? "Idle"
                : w.phase;
            const shortLabel = w.sample
              ? w.well
                ? `${w.well} ${shortSampleName(displayMap, w.sample)}`
                : shortSampleName(displayMap, w.sample)
              : fullLabel;
            return (
              <div key={w.workerIdx} className="live-worker-row">
                <span className="mono live-w-id">W{w.workerIdx + 1}</span>
                <span className="mono live-w-sample" title={fullLabel}>
                  {shortLabel}
                </span>
                <div className="live-w-track">
                  <div
                    className="live-w-fill"
                    style={{ width: `${w.phase === "idle" ? 0 : Math.max(4, pct)}%` }}
                  />
                </div>
                <span className="mono live-w-pct">
                  {w.phase === "idle" ? "—" : w.phase === "demux" ? `${pct}%` : w.phase}
                </span>
                {w.phase === "demux" && w.sample && sampleByName.get(w.sample)?.transport && (
                  <span style={{ gridColumn: "2 / -1" }}>
                    <SampleTransportLine sample={sampleByName.get(w.sample)!} />
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>
      );
    })();

  const yieldCard = (
    <div className="card">
      <div className="card-head">
        <span className="card-title">Yield &amp; Throughput</span>
        <div className="live-legend-items" style={{ fontSize: 11, gap: 10 }}>
          <span className="live-lg-item"><span className="live-lg-dot" style={{ background: "var(--viz-violet)" }} />Input</span>
          <span className="live-lg-item"><span className="live-lg-dot" style={{ background: "var(--viz-pass)" }} />Kept</span>
          <span className="live-lg-item"><span className="live-lg-dot" style={{ background: "var(--viz-teal)" }} />MB/s</span>
        </div>
      </div>
      <YieldTimeSeries trace={telemetry.trace} durationMs={completed ? elapsedMs : undefined} completed={completed} />
    </div>
  );

  return (
    <div className="live-dash">
      {/* Shared Run Shell Header + Tab Bar while LIVE (in completed mode, RunDetailView renders this once) */}
      {!completed && (
        <>
          <div className="run-header-wrap">
            <div className="run-header-top">
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                <span className="live-pulse-dot" />
                <span className="page-title">{progress.runName}</span>
                <span className="pill brand">{phaseBadgeText(progress.phase, telemetry.isRecall)}</span>
                {resumedChip(progress.resumed) && <span className="pill">{resumedChip(progress.resumed)}</span>}
              </div>
              <div className="actions-wrap">
                <span className="mono" style={{ fontSize: 12, color: "var(--fg-2)" }}>
                  {formatDuration(elapsedMs)} · {formatEta(progress.etaSeconds)}
                </span>
                {pauseButton}
                <button type="button" className="btn sm" onClick={onCancel}>
                  Cancel
                </button>
              </div>
            </div>
            <div className="run-meta-line">
              <span>{totalSamples} {totalSamples === 1 ? "sample" : "samples"}</span>
              <span>·</span>
              <span>{progress.panelLabel} ({telemetry.targetCount} loci)</span>
              <span>·</span>
              <span>Prior: {progress.priorLabel}</span>
              {telemetry.detectedChemistry && (
                <>
                  <span>·</span>
                  <span>
                    {telemetry.detectedChemistry}
                    {telemetry.detectedPlatform ? ` (${telemetry.detectedPlatform})` : ""}
                  </span>
                </>
              )}
              <span>·</span>
              <span>{progress.activeWorkers} {progress.activeWorkers === 1 ? "worker" : "workers"}</span>
            </div>
          </div>

          <div className="subtabs" role="tablist" aria-label="Run views">
            <button type="button" role="tab" className="subtab" disabled title="Available when processing completes">
              Overview &amp; QC
            </button>
            <button type="button" role="tab" className="subtab" disabled title="Available when processing completes">
              Samples &amp; Calls ({totalSamples})
            </button>
            <button type="button" role="tab" className="subtab" disabled title="Available when processing completes">
              Loci ({telemetry.targetCount})
            </button>
            <button type="button" role="tab" className="subtab" disabled title="Available when processing completes">
              Resistance
            </button>
            <button type="button" role="tab" aria-selected className="subtab active">
              Processing
            </button>
          </div>

          {/* Live progress & stepper strip */}
          <div className="card live-progress-strip">
            <div className="live-prog-row">
              <div className="prog-track" style={{ flex: 1 }}>
                <div className="prog-fill live-prog-shimmer" style={{ width: `${progress.percent}%` }} />
              </div>
              <span className="mono" style={{ fontSize: 12.5, fontWeight: 650, color: "var(--brand)", minWidth: 38, textAlign: "right" }}>
                {progress.percent}%
              </span>
            </div>

            <div className="stepper live-stepper">
              {PHASE_ORDER.map((step, i) => (
                <div
                  key={step.key}
                  className={`step-pill live-step-pill ${i < curIdx ? "done" : i === curIdx ? "now" : ""}`}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                    {i < curIdx && <Check size={12} style={{ color: "var(--ok)" }} />}
                    {step.label}
                  </span>
                  <span className="mono live-step-sub">{stepSubText(step.key, i)}</span>
                </div>
              ))}
            </div>

            <div style={{ fontSize: 12, color: "var(--fg-2)", display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <span>{statusMessage}</span>
              {progress.peakWasmBytes > 0 && (
                <span className="mono" style={{ color: "var(--fg-3)", fontSize: 11.5 }}>
                  Peak {formatBytes(progress.peakWasmBytes)} memory
                </span>
              )}
            </div>

            {telemetry.fastPathOff && (
              <div className="live-alert warn" role="status">
                <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                  <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                  <span>
                    Fast downloads are off for the rest of this run: the SRA proxy didn't respond, so the remaining samples
                    download from ENA.
                  </span>
                </div>
              </div>
            )}

            {derived.alerts.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {derived.alerts.map((alert) => (
                  <div key={alert.id} className={`live-alert ${alert.severity}`}>
                    <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                      <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                      <span>{alert.text}</span>
                    </div>
                    {alert.id === "wrong-panel" && (
                      <button type="button" className="btn sm" onClick={onCancel} style={{ flexShrink: 0 }}>
                        Stop Run
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      {/* Completed Processing view: execution telemetry (stats, phase timings, yield/throughput) */}
      {completed ? (
        <>
          <div className="kpi-grid kpi-grid-3">
            <div className="kpi">
              <div className="kpi-label">Kept Read Pairs</div>
              <div className="kpi-val">{telemetry.funnel.kept.toLocaleString()}</div>
              <div className="kpi-sub">
                {telemetry.funnel.input > 0
                  ? `${derived.mergeRatePct.toFixed(1)}% of ${telemetry.funnel.input.toLocaleString()} input`
                  : "No input pairs recorded"}
              </div>
            </div>

            <div className="kpi">
              <div className="kpi-label">Throughput</div>
              <div className="kpi-val">
                {derived.avgMbps > 0
                  ? `${derived.avgMbps.toFixed(1)} MB/s`
                  : `${totalSamples} ${totalSamples === 1 ? "sample" : "samples"}`}
              </div>
              <div className="kpi-sub">
                {progress.activeWorkers} {progress.activeWorkers === 1 ? "worker" : "workers"}
                {telemetry.detectedChemistry ? ` · ${telemetry.detectedChemistry}` : ""}
              </div>
            </div>

            <div className="kpi">
              <div className="kpi-label">Peak Memory</div>
              <div className="kpi-val">
                {progress.peakWasmBytes > 0 ? formatBytes(progress.peakWasmBytes) : "—"}
              </div>
              <div className="kpi-sub">
                {telemetry.detectedPlatform ?? "Local browser engine"}
              </div>
            </div>
          </div>

          <div className="live-bottom-grid">
            {phasesOrWorkersCard}
            {yieldCard}
          </div>
        </>
      ) : (
        <>
          <div className="kpi-grid">
            <div className="kpi">
              <div className="kpi-label">Throughput</div>
              <div className="kpi-val">
                {progress.phase === "demux" && progress.demuxRateMBps
                  ? `${progress.demuxRateMBps.toFixed(1)} MB/s`
                  : `${derived.inCallPhase ? telemetry.callDone : telemetry.demuxDone} / ${totalSamples}`}
              </div>
              {progress.phase === "demux" && (telemetry.downloadRate ?? 0) > 0 && (
                <div className="kpi-sub mono" title="Bytes downloaded per second across the run, over the last few seconds">
                  {formatRate(telemetry.downloadRate!)} download
                </div>
              )}
              <div className="kpi-sub">
                {phaseBadgeText(progress.phase, telemetry.isRecall)}
                {progress.peakWasmBytes > 0 ? ` · ${formatBytes(progress.peakWasmBytes)} mem` : ""}
              </div>
            </div>

            <div className="kpi">
              <div className="kpi-label">Kept Read Pairs</div>
              <div
                className={`kpi-val ${
                  telemetry.funnel.input > 0 && derived.mergeRatePct < thresholds.sampleLowMergePct ? "err" : ""
                }`}
              >
                {telemetry.funnel.kept.toLocaleString()}
              </div>
              <div className="kpi-sub">
                {telemetry.funnel.input > 0 ? `${derived.mergeRatePct.toFixed(1)}% merge rate` : "Streaming FASTQs…"}
              </div>
            </div>

            <div className="kpi">
              <div className="kpi-label">{derived.hasCalled ? "Median Loci Called" : "Median Loci (Pass 1)"}</div>
              <div
                className={`kpi-val ${
                  derived.clinDoneCount > 0 && (derived.medLoci / telemetry.targetCount) * 100 < thresholds.sampleFailLociPct
                    ? "err"
                    : derived.clinDoneCount > 0 && (derived.medLoci / telemetry.targetCount) * 100 < thresholds.samplePassLociPct
                      ? "warn"
                      : ""
                }`}
              >
                {derived.clinDoneCount > 0 ? `${derived.medLoci} / ${telemetry.targetCount}` : "—"}
              </div>
              <div className="kpi-sub">
                {derived.clinDoneCount > 0
                  ? `${derived.passPct}% passing${derived.hasCalled ? ` · ${derived.medDepth.toLocaleString()}× depth` : ""}`
                  : "Awaiting first sample"}
              </div>
            </div>

            <div className="kpi">
              <div className="kpi-label">{derived.allNtcsCount > 0 ? "Controls" : "Clinical Pass"}</div>
              {derived.allNtcsCount > 0 ? (
                <>
                  <div
                    className={`kpi-val ${
                      derived.doneNtcsCount > 0 && derived.cleanNtcsCount < derived.doneNtcsCount ? "err" : "ok"
                    }`}
                  >
                    {derived.cleanNtcsCount} / {derived.allNtcsCount}
                  </div>
                  <div className="kpi-sub">
                    {derived.doneNtcsCount === 0
                      ? "Awaiting negative controls"
                      : `${derived.cleanNtcsCount}/${derived.doneNtcsCount} neg clean`}
                  </div>
                </>
              ) : (
                <>
                  <div className="kpi-val">{derived.clinDoneCount > 0 ? `${derived.passPct}%` : "—"}</div>
                  <div className="kpi-sub">
                    {derived.clinDoneCount} of {totalSamples} {totalSamples === 1 ? "sample" : "samples"}
                  </div>
                </>
              )}
            </div>
          </div>

          {hasSpatialMap ? (
            <div className="live-main-grid">
              {matrixCard}
              <div className="live-right-col">
                {phasesOrWorkersCard}
                {yieldCard}
              </div>
            </div>
          ) : (
            <>
              {matrixCard}
              <div className="live-bottom-grid">
                {phasesOrWorkersCard}
                {yieldCard}
              </div>
            </>
          )}

          <div className="live-bottom-grid">
            <FunnelCard
              funnel={telemetry.funnel}
              thresholds={thresholds}
              title="Live Read-Loss Funnel"
            />

            <div className="card">
              <div className="card-head">
                <span className="card-title">
                  {activeChartMode === "pools"
                    ? "Live Pool Balance"
                    : activeChartMode === "depth"
                      ? "Sample Depth Distribution"
                      : derived.hasCalled
                        ? "Loci Called per Sample"
                        : "Loci Covered (Pass 1)"}
                </span>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span className="mono" style={{ fontSize: 11.5, color: "var(--fg-2)" }}>
                    {activeChartMode === "depth"
                      ? `Med ${derived.medDepth.toLocaleString()}×`
                      : activeChartMode === "loci" && derived.clinDoneCount > 0
                        ? `Med ${derived.medLoci}/${telemetry.targetCount}`
                        : ""}
                  </span>
                  {derived.hasCalled && (
                    <div className="seg sm" role="group" aria-label="QC distribution chart">
                      <button
                        type="button"
                        className={activeChartMode === "loci" ? "active" : ""}
                        onClick={() => setQcChartMode("loci")}
                      >
                        Loci
                      </button>
                      <button
                        type="button"
                        className={activeChartMode === "depth" ? "active" : ""}
                        onClick={() => setQcChartMode("depth")}
                      >
                        Depth
                      </button>
                      {derived.hasMultiPools && (
                        <button
                          type="button"
                          className={activeChartMode === "pools" ? "active" : ""}
                          onClick={() => setQcChartMode("pools")}
                        >
                          Pools
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
              <QcDistributionChart
                mode={activeChartMode}
                samples={telemetry.samples}
                targetCount={telemetry.targetCount}
                poolStats={telemetry.poolStats}
                thresholds={thresholds}
                inCallPhase={derived.inCallPhase}
              />
            </div>
          </div>
        </>
      )}

      {/* Queued Runs */}
      {queuedRuns.length > 0 && (
        <div className="card">
          <div className="card-head">
            <div className="card-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Clock size={14} style={{ color: "var(--fg-2)" }} />
              Up next ({queuedRuns.length} queued)
            </div>
            <button type="button" className="btn ghost sm" onClick={onClearQueue}>
              Clear queue
            </button>
          </div>
          {queuedRuns.map((q, idx) => (
            <div key={q.queueId} className="lib-row">
              <div>
                <div style={{ fontWeight: 550, fontSize: 13 }}>
                  <span className="mono" style={{ color: "var(--fg-3)", marginRight: 6, fontSize: 11.5 }}>
                    #{idx + 1}
                  </span>
                  {q.kind === "recall" ? `Re-call: ${q.runName}` : q.runName}
                </div>
                <div style={{ fontSize: 11.5, color: "var(--fg-2)" }}>
                  {q.sampleCount} {q.sampleCount === 1 ? "sample" : "samples"} · {q.panelLabel} · {q.priorLabel}
                </div>
              </div>
              <button
                type="button"
                className="btn ghost sm"
                title="Remove from queue"
                onClick={() => onRemoveQueued(q.queueId)}
              >
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
