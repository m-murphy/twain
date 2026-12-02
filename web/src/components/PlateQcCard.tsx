import { useMemo, useRef, useState } from "react";
import { ArrowRight, Download, Upload } from "lucide-react";
import { triggerDownload } from "../lib/format";
import { median, naturalCompare } from "../lib/qc";
import { DEFAULT_QC_THRESHOLDS, type QcThresholds } from "../lib/qcThresholds";
import { buildSampleSheetTemplate } from "../lib/sampleSheet";
import type { SampleQcRow } from "../types";
import {
  PairwiseBrushPlot,
  SAMPLE_DEFAULT_PAIRS,
  SAMPLE_LEGEND,
  buildSampleAxes,
  samplePointColor,
  samplePointShape,
} from "./PairwiseBrushPlot";

interface PlateQcCardProps {
  runName: string;
  samples: SampleQcRow[];
  poolNames: string[];
  thresholds?: QcThresholds;
  brushedSamples: Set<string>;
  onChangeBrush: (next: Set<string>) => void;
  onCommitBrush?: (final: Set<string>) => void;
  onAttachPlateMap: (file: File) => void;
  onInspectSample: (sample: string) => void;
  onInspectBrushed: (ids: Set<string>) => void;
  onViewUnmapped: () => void;
  onExportSamples: (rows: SampleQcRow[]) => void;
}

const ROWS_96 = ["A", "B", "C", "D", "E", "F", "G", "H"];
const ROWS_384 = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P"];

type Metric = "depth" | "loci" | "pool" | "flags";
type CardMode = "plate" | "pairwise";

function severityRank(s: SampleQcRow): number {
  if (s.status === "neg-fail") return 0;
  if (s.status === "fail") return 1;
  if (s.poolDropouts && s.poolDropouts.length > 0) return 2;
  if (s.status === "pos-warn") return 3;
  if (s.status === "warn") return 4;
  if (s.flagCount > 0) return 5;
  return 6;
}

export function sampleStatusPill(s: SampleQcRow): { label: string; cls: string } {
  const label = s.statusLabel;
  switch (s.status) {
    case "neg-ok":
      return { label: label ?? "Neg OK", cls: "ok" };
    case "neg-fail":
      return { label: label ?? "Neg Contam", cls: "err" };
    case "pos-ok":
      return { label: label ?? (s.strain ? `${s.strain} OK` : "Pos OK"), cls: "ok" };
    case "pos-warn":
      return { label: label ?? "Pos Low", cls: "warn" };
    case "fail":
      return { label: label ?? "Failed", cls: "err" };
    case "warn":
      return { label: label ?? (s.flagCount > 0 ? "Flagged" : "Partial"), cls: "warn" };
    default:
      return { label: label ?? "Pass", cls: "ok" };
  }
}

function wellGlyph(s: SampleQcRow, metric: Metric): string {
  if (s.status === "neg-fail" || s.status === "fail") return "×";
  if (metric === "flags" && s.flagCount > 0) return "!";
  if (metric === "pool" && s.poolDropouts && s.poolDropouts.length > 0) return "!";
  if (s.status === "warn" || s.status === "pos-warn") return "!";
  return "";
}

/** Color-blind-safe sequential + status palette (blue/teal/amber/vermilion — no red-vs-green). */
function wellColor(s: SampleQcRow, metric: Metric, p90Depth: number, t: QcThresholds): string {
  if (s.role === "neg") {
    return s.status === "neg-fail" ? "#dc2626" : "var(--bg-sub)";
  }
  if (metric === "depth") {
    if (s.status === "fail") return "#dc2626";
    const ratio = Math.min(1, s.medianDepth / Math.max(100, p90Depth));
    return `color-mix(in srgb, #2563eb ${Math.round(20 + ratio * 78)}%, var(--bg-sub))`;
  }
  if (metric === "loci") {
    const ratio = s.lociTotal > 0 ? s.lociCalled / s.lociTotal : 0;
    if (ratio < t.sampleFailLociPct / 100) return "#dc2626";
    if (ratio < t.samplePassLociPct / 100) return "#d97706";
    return `color-mix(in srgb, #0d9488 ${Math.round(26 + ratio * 70)}%, var(--bg-sub))`;
  }
  if (metric === "pool") {
    if (s.poolDropouts && s.poolDropouts.length > 0) return "#d97706";
    if (s.status === "fail") return "#dc2626";
    return "color-mix(in srgb, #2563eb 55%, var(--bg-sub))";
  }
  // flags (color-blind-safe: slate-blue for clean, amber for minor flags, vermilion for severe)
  if ((s.severeFlagCount ?? 0) > 0) return "#dc2626";
  if (s.flagCount > 0) return "#d97706";
  return "color-mix(in srgb, #2563eb 34%, var(--bg-sub))";
}

function parseWell(well: string): { row: string; col: number } | null {
  const m = /^([A-P])0?(\d{1,2})$/i.exec(well.trim());
  if (!m) return null;
  return { row: m[1]!.toUpperCase(), col: Number(m[2]) };
}

export function PlateQcCard({
  runName,
  samples,
  poolNames,
  thresholds = DEFAULT_QC_THRESHOLDS,
  brushedSamples,
  onChangeBrush,
  onCommitBrush,
  onAttachPlateMap,
  onInspectSample,
  onInspectBrushed,
  onViewUnmapped,
  onExportSamples,
}: PlateQcCardProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [metric, setMetric] = useState<Metric>("depth");

  const plates = useMemo(() => {
    const names = [...new Set(samples.filter((s) => s.well).map((s) => s.plate || "Plate 1"))];
    return names.sort(naturalCompare);
  }, [samples]);

  const hasSpatialMap = plates.length > 0;
  const [modeOverride, setModeOverride] = useState<CardMode | null>(null);
  const activeMode: CardMode = hasSpatialMap ? (modeOverride ?? "plate") : "pairwise";

  const [selectedPlate, setSelectedPlate] = useState<string>(() => plates[0] ?? "Plate 1");
  const activePlate = plates.includes(selectedPlate) ? selectedPlate : plates[0] ?? "Plate 1";

  const unmappedCount = useMemo(
    () => (hasSpatialMap ? samples.filter((s) => !s.well).length : 0),
    [hasSpatialMap, samples]
  );

  // Pick highest-severity sample by default
  const defaultSample = useMemo(() => {
    if (samples.length === 0) return "";
    const sorted = [...samples].sort((a, b) => severityRank(a) - severityRank(b));
    return sorted[0]?.sample ?? "";
  }, [samples]);

  const [selectedSampleName, setSelectedSampleName] = useState<string>(defaultSample);
  const selectedSample =
    samples.find((s) => s.sample === selectedSampleName) ??
    samples.find((s) => s.sample === defaultSample) ??
    samples[0] ??
    null;

  const p90Depth = useMemo(() => {
    const nonNeg = samples.filter((s) => s.role !== "neg").map((s) => s.medianDepth);
    if (nonNeg.length === 0) return 1000;
    nonNeg.sort((a, b) => a - b);
    return Math.max(100, nonNeg[Math.floor(nonNeg.length * 0.9)] ?? 1000);
  }, [samples]);

  const is384 = useMemo(() => {
    for (const s of samples) {
      if (!s.well) continue;
      const p = parseWell(s.well);
      if (p && (ROWS_96.indexOf(p.row) === -1 || p.col > 12)) return true;
    }
    return false;
  }, [samples]);

  const plateMaps = useMemo(() => {
    const byPlate = new Map<string, { wells: Map<string, SampleQcRow>; pass: number; total: number }>();
    for (const p of plates) {
      byPlate.set(p, { wells: new Map(), pass: 0, total: 0 });
    }
    for (const s of samples) {
      if (!s.well) continue;
      const pName = s.plate || "Plate 1";
      const entry = byPlate.get(pName);
      if (!entry) continue;
      const parsed = parseWell(s.well);
      const key = parsed ? `${parsed.row}${parsed.col}` : s.well.toUpperCase();
      entry.wells.set(key, s);
      if (s.role !== "neg") {
        entry.total += 1;
        if (s.status === "pass" || s.status === "pos-ok") entry.pass += 1;
      }
    }
    return byPlate;
  }, [plates, samples]);

  const showSmallMultiples = plates.length > 1 && plates.length <= 4 && !is384;
  const visiblePlates = showSmallMultiples ? plates : [activePlate];
  const rowLabels = is384 ? ROWS_384 : ROWS_96;
  const colCount = is384 ? 24 : 12;

  const sampleAxes = useMemo(() => buildSampleAxes(thresholds), [thresholds]);

  const handleDownloadTemplate = () => {
    const tsv = buildSampleSheetTemplate(
      samples.map((s) => ({ sample: s.sample, detectedRole: s.role, detectedStrain: s.strain }))
    );
    triggerDownload(
      new Blob([tsv], { type: "text/tab-separated-values" }),
      `${runName}_plate_map_template.tsv`
    );
  };

  return (
    <div className="card">
      <div className="card-head">
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <div className="card-title">
            {activeMode === "plate" ? "Plate QC Map" : "Sample QC Pairwise Explorer"}
          </div>

          {hasSpatialMap && (
            <div className="seg" role="group" aria-label="Sample QC view mode">
              <button
                type="button"
                aria-pressed={activeMode === "plate"}
                className={activeMode === "plate" ? "active" : ""}
                onClick={() => setModeOverride("plate")}
              >
                Plate Map
              </button>
              <button
                type="button"
                aria-pressed={activeMode === "pairwise"}
                className={activeMode === "pairwise" ? "active" : ""}
                onClick={() => setModeOverride("pairwise")}
              >
                Pairwise
              </button>
            </div>
          )}

          {activeMode === "plate" && plates.length > 4 && (
            <select
              aria-label="Select plate"
              value={activePlate}
              onChange={(e) => setSelectedPlate(e.target.value)}
              style={{ width: "auto", padding: "3px 8px", fontSize: 12 }}
            >
              {plates.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            className="btn sm"
            onClick={() => fileRef.current?.click()}
            title="Upload TSV/CSV with sample, plate, well, role, and optional qPCR density"
          >
            <Upload size={12} /> {hasSpatialMap ? "Replace plate map" : "Attach plate map"}
          </button>

          <button
            type="button"
            className="btn ghost sm"
            onClick={handleDownloadTemplate}
            title="Download a pre-filled TSV template containing this run's sample IDs"
          >
            <Download size={12} /> Template
          </button>

          <input
            ref={fileRef}
            type="file"
            accept=".tsv,.csv,.txt"
            style={{ display: "none" }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onAttachPlateMap(f);
              e.target.value = "";
            }}
          />
        </div>

        {activeMode === "plate" && (
          <div className="seg" role="group" aria-label="Plate color metric">
            <button
              type="button"
              aria-pressed={metric === "depth"}
              className={metric === "depth" ? "active" : ""}
              onClick={() => setMetric("depth")}
            >
              Depth
            </button>
            <button
              type="button"
              aria-pressed={metric === "loci"}
              className={metric === "loci" ? "active" : ""}
              onClick={() => setMetric("loci")}
            >
              Loci
            </button>
            {poolNames.length > 1 && (
              <button
                type="button"
                aria-pressed={metric === "pool"}
                className={metric === "pool" ? "active" : ""}
                onClick={() => setMetric("pool")}
              >
                Pool
              </button>
            )}
            <button
              type="button"
              aria-pressed={metric === "flags"}
              className={metric === "flags" ? "active" : ""}
              onClick={() => setMetric("flags")}
            >
              Flags
            </button>
          </div>
        )}
      </div>

      {activeMode === "pairwise" ? (
        <PairwiseBrushPlot
          items={samples}
          getId={(s) => s.sample}
          getLabel={(s) => (s.well ? `${s.sample} (${s.plate ? `${s.plate} ` : ""}${s.well})` : s.sample)}
          getSublabel={(s) => `${sampleStatusPill(s).label}${s.statusReason ? ` · ${s.statusReason}` : ""}`}
          getColor={samplePointColor}
          getShape={samplePointShape}
          axes={sampleAxes}
          defaultPairs={SAMPLE_DEFAULT_PAIRS}
          selectedIds={brushedSamples}
          onChangeSelection={onChangeBrush}
          onCommitSelection={onCommitBrush}
          onPointClick={(s) => onInspectSample(s.sample)}
          legend={SAMPLE_LEGEND}
          entityLabel="samples"
          renderSelectionSummary={(sel) => {
            const medD = Math.round(median(sel.map((s) => s.medianDepth)));
            const medL = Math.round(
              median(sel.map((s) => (s.lociTotal > 0 ? (s.lociCalled / s.lociTotal) * 100 : 0)))
            );
            const fails = sel.filter((s) => s.status === "fail" || s.status === "neg-fail").length;
            return (
              <>
                Median {medD.toLocaleString()}× · {medL}% loci
                {fails > 0 ? ` · ${fails} failed` : ""}
              </>
            );
          }}
          primaryActionLabel={
            brushedSamples.size > 0
              ? `Inspect ${brushedSamples.size} in Samples & Calls →`
              : undefined
          }
          onPrimaryAction={() => onInspectBrushed(brushedSamples)}
          onExportSelected={onExportSamples}
        />
      ) : (
        <div className="plate-layout">
          <div style={{ minWidth: 0 }}>
            <div className={showSmallMultiples ? "multi-plate-grid" : ""}>
              {visiblePlates.map((plateName) => {
                const pData = plateMaps.get(plateName);
                const wells = pData?.wells ?? new Map<string, SampleQcRow>();
                return (
                  <div key={plateName} className="plate-block">
                    {(showSmallMultiples || plates.length > 1) && (
                      <div className="plate-block-head">
                        <span>{plateName}</span>
                        <span style={{ fontFamily: "var(--f-mono)", color: "var(--fg-2)" }}>
                          {pData ? `${pData.pass}/${pData.total} pass` : ""}
                        </span>
                      </div>
                    )}
                    <div
                      className={`plate-grid ${is384 ? "plate-384" : ""}`}
                      style={
                        is384
                          ? { gridTemplateColumns: `16px repeat(24, minmax(12px, 16px))`, gap: 2 }
                          : undefined
                      }
                    >
                      <div />
                      {Array.from({ length: colCount }, (_, i) => (
                        <div key={i} className="plate-hdr">
                          {i + 1}
                        </div>
                      ))}
                      {rowLabels.map((r) => (
                        <div key={r} style={{ display: "contents" }}>
                          <div className="plate-hdr">{r}</div>
                          {Array.from({ length: colCount }, (_, cIdx) => {
                            const wellId = `${r}${cIdx + 1}`;
                            const s = wells.get(wellId);
                            if (!s) {
                              return <div key={wellId} className="well empty" title={`${wellId} (empty)`} />;
                            }
                            const cls = [
                              "well",
                              selectedSample?.sample === s.sample ? "selected" : "",
                              s.role === "neg" ? "ctl-neg" : "",
                              s.role === "pos" ? "ctl-pos" : "",
                            ]
                              .filter(Boolean)
                              .join(" ");
                            const glyph = wellGlyph(s, metric);
                            const pill = sampleStatusPill(s);
                            return (
                              <button
                                key={wellId}
                                type="button"
                                className={cls}
                                style={{ background: wellColor(s, metric, p90Depth, thresholds) }}
                                aria-label={`${plateName} well ${wellId}, ${s.sample}, ${pill.label}, ${s.medianDepth}x depth, ${s.lociCalled} of ${s.lociTotal} loci`}
                                title={`${plateName} · ${wellId} · ${s.sample} — ${pill.label} (${s.medianDepth}×, ${s.lociCalled}/${s.lociTotal} loci)`}
                                onClick={() => setSelectedSampleName(s.sample)}
                              >
                                {glyph && <span className="well-glyph" aria-hidden="true">{glyph}</span>}
                              </button>
                            );
                          })}
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Numeric color legend + non-color glyph legend + unmapped link */}
            <div className="plate-legend-row">
              {metric === "depth" && (
                <span className="legend-scale">
                  <span>0×</span>
                  <span className="legend-grad depth" />
                  <span>≥{p90Depth.toLocaleString()}× (P90)</span>
                </span>
              )}
              {metric === "loci" && (
                <span className="legend-scale">
                  <span>&lt;{thresholds.sampleFailLociPct}%</span>
                  <span className="legend-grad loci" />
                  <span>100%</span>
                </span>
              )}
              {metric === "pool" && (
                <span>Blue = all pools ok · Amber (!) = single-pool dropout</span>
              )}
              {metric === "flags" && (
                <span>Blue = clean · Amber (!) = minor flags · Red (×) = severe contam</span>
              )}
              <span>·</span>
              <span>× Fail · ! Warn · ○ Ring = Control</span>
              {unmappedCount > 0 && (
                <>
                  <span>·</span>
                  <button
                    type="button"
                    className="inline-link"
                    onClick={onViewUnmapped}
                  >
                    {unmappedCount} sample{unmappedCount === 1 ? "" : "s"} not on plate map →
                  </button>
                </>
              )}
            </div>
          </div>

          {selectedSample && (
            <div className="detail-panel">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <span style={{ fontWeight: 600, fontSize: 13 }}>
                  {selectedSample.well
                    ? `${selectedSample.plate ? `${selectedSample.plate} · ` : ""}Well ${selectedSample.well}`
                    : "Sample"}
                </span>
                <span className={`pill ${sampleStatusPill(selectedSample).cls}`}>
                  {sampleStatusPill(selectedSample).label}
                </span>
              </div>
              <div style={{ fontFamily: "var(--f-mono)", fontSize: 11.5, color: "var(--fg-2)", wordBreak: "break-all" }}>
                {selectedSample.sample}
              </div>
              {selectedSample.statusReason && (
                <div style={{ fontSize: 11.5, color: "var(--fg-2)", lineHeight: 1.35 }}>
                  {selectedSample.statusReason}
                </div>
              )}
              <div className="kv-row">
                <span>Median depth</span>
                <span>{selectedSample.medianDepth.toLocaleString()}×</span>
              </div>
              <div className="kv-row">
                <span>Loci called</span>
                <span>
                  {selectedSample.lociCalled} / {selectedSample.lociTotal}
                </span>
              </div>
              <div className="kv-row">
                <span title="Estimated template genomes input to PCR, inferred from read duplicate structure">
                  Est. genomes
                </span>
                <span>
                  {selectedSample.genomes > 0 && Number.isFinite(selectedSample.genomes)
                    ? Math.round(selectedSample.genomes).toLocaleString()
                    : "—"}
                </span>
              </div>
              <div className="kv-row">
                <span title="2nd-highest clean (unflagged) allele count across called loci">
                  MOI (2nd-max)
                </span>
                <span>{selectedSample.role === "neg" ? "—" : selectedSample.moi || "—"}</span>
              </div>
              <div className="kv-row">
                <span>Flags</span>
                <span>
                  {selectedSample.flagCount > 0
                    ? `${selectedSample.flagCount} (${selectedSample.flagTypes.join(", ")})`
                    : "None"}
                </span>
              </div>
              {selectedSample.poolCoverage && Object.keys(selectedSample.poolCoverage).length > 1 && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 2 }}>
                  {Object.entries(selectedSample.poolCoverage).map(([pool, cov]) => {
                    const pct = cov.total > 0 ? Math.round((cov.called / cov.total) * 100) : 0;
                    const dropped = selectedSample.poolDropouts?.includes(pool);
                    return (
                      <span
                        key={pool}
                        className={`pill ${dropped ? "err" : pct < thresholds.poolActiveMinPct ? "warn" : ""}`}
                        style={{ fontSize: 10.5, padding: "1px 6px" }}
                        title={`Pool ${pool}: ${cov.called}/${cov.total} loci (${pct}%), ${cov.depth}× median depth`}
                      >
                        {pool}: {pct}%
                      </span>
                    );
                  })}
                </div>
              )}
              <button
                type="button"
                className="btn sm"
                style={{ justifyContent: "center", marginTop: 4 }}
                onClick={() => onInspectSample(selectedSample.sample)}
              >
                Open calls <ArrowRight size={12} />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
