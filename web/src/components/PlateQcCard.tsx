import { useMemo, useRef, useState } from "react";
import { Download, Upload } from "lucide-react";
import { usageAnalytics } from "../analytics";
import { triggerDownload } from "../lib/format";
import { median, naturalCompare } from "../lib/qc";
import { DEFAULT_QC_THRESHOLDS, type QcThresholds } from "../lib/qcThresholds";
import { buildSampleDisplayMap, shortSampleName } from "../lib/sampleNames";
import { buildSampleSheetTemplate } from "../lib/sampleSheet";
import { buildIndexContext, flowcellOf } from "../lib/indexContext";
import { plateIndexHighlight, sharedIndexLabel } from "../lib/qcIndexContext";
import { InspectSampleButton } from "./InspectSampleButton";
import type { SampleMeta, SampleQcRow } from "../types";
import {
  SAMPLE_PRESETS,
  STATUS_COLOR_VARS,
  buildSampleAxes,
  samplePointShape,
} from "./charts/scales";
import { ScatterExplorer, type ColorOption } from "./charts/ScatterExplorer";

interface PlateQcCardProps {
  runName: string;
  samples: SampleQcRow[];
  /** Run's sample metadata, so the template carries known wells and indexes. */
  sampleMeta?: Record<string, SampleMeta>;
  /** Per-sample flowcell/run (from demux), so only samples on the same run count as sharing an index. */
  demuxSummaries?: ReadonlyArray<{ sample: string; flowcell_id?: string | null; sequencing_run?: string | null }>;
  poolNames: string[];
  thresholds?: QcThresholds;
  brushedSamples: Set<string>;
  onChangeBrush: (next: Set<string>) => void;
  onCommitBrush?: (final: Set<string>) => void;
  onAttachPlateMap: (file: File) => void;
  onEditMetadata?: () => void;
  onInspectSample: (sample: string) => void;
  onInspectBrushed: (ids: Set<string>) => void;
  onViewUnmapped: () => void;
  onExportSamples: (rows: SampleQcRow[]) => void;
}

const ROWS_96 = ["A", "B", "C", "D", "E", "F", "G", "H"];
const ROWS_384 = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P"];

type Metric = "depth" | "loci" | "pool" | "flags";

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

function wellColor(s: SampleQcRow, metric: Metric, p90Depth: number, t: QcThresholds): string {
  if (s.role === "neg") {
    return s.status === "neg-fail" ? "var(--viz-fail)" : "var(--bg-sub)";
  }
  if (metric === "depth") {
    if (s.status === "fail") return "var(--viz-fail)";
    const ratio = Math.min(1, s.medianDepth / Math.max(100, p90Depth));
    return `color-mix(in srgb, var(--viz-pass) ${Math.round(24 + ratio * 74)}%, var(--bg-sub))`;
  }
  if (metric === "loci") {
    const ratio = s.lociTotal > 0 ? s.lociCalled / s.lociTotal : 0;
    if (ratio < t.sampleFailLociPct / 100) return "var(--viz-fail)";
    if (ratio < t.samplePassLociPct / 100) return "var(--viz-warn)";
    return `color-mix(in srgb, var(--viz-pass) ${Math.round(26 + ratio * 70)}%, var(--bg-sub))`;
  }
  if (metric === "pool") {
    if (s.poolDropouts && s.poolDropouts.length > 0) return "var(--viz-warn)";
    if (s.status === "fail") return "var(--viz-fail)";
    return "color-mix(in srgb, var(--viz-pass) 58%, var(--bg-sub))";
  }
  if ((s.severeFlagCount ?? 0) > 0) return "var(--viz-fail)";
  if (s.flagCount > 0) return "var(--viz-warn)";
  return "color-mix(in srgb, var(--viz-pass) 36%, var(--bg-sub))";
}

function parseWell(well: string): { row: string; col: number } | null {
  const m = /^([A-P])0?(\d{1,2})$/i.exec(well.trim());
  if (!m) return null;
  return { row: m[1]!.toUpperCase(), col: Number(m[2]) };
}

export function buildSampleStatusColorOption(): ColorOption<SampleQcRow> {
  return {
    id: "status",
    label: "QC Status",
    getKey: (s) => {
      if (s.status === "neg-fail" || s.status === "fail") return "fail";
      if (s.status === "warn" || s.status === "pos-warn") return "warn";
      if (s.status === "neg-ok") return "neg-ok";
      return "pass";
    },
    getLabel: (key) => {
      if (key === "fail") return "Fail";
      if (key === "warn") return "Warn";
      if (key === "neg-ok") return "Neg OK";
      return "Pass";
    },
    getColor: (key) => {
      if (key === "fail") return STATUS_COLOR_VARS.fail;
      if (key === "warn") return STATUS_COLOR_VARS.warn;
      if (key === "neg-ok") return STATUS_COLOR_VARS.negOk;
      return STATUS_COLOR_VARS.pass;
    },
    getShape: samplePointShape,
    getPriority: (s) => {
      if (s.status === "neg-fail" || s.status === "fail") return 3;
      if (s.status === "warn" || s.status === "pos-warn") return 2;
      if (s.role !== "sample") return 1;
      return 0;
    },
    order: ["pass", "warn", "fail", "neg-ok"],
  };
}

export function PlateQcCard({
  runName,
  samples,
  thresholds = DEFAULT_QC_THRESHOLDS,
  brushedSamples,
  onChangeBrush,
  onCommitBrush,
  onAttachPlateMap,
  onEditMetadata,
  sampleMeta,
  demuxSummaries,
  onInspectSample,
  onInspectBrushed,
  onViewUnmapped,
  onExportSamples,
}: PlateQcCardProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [metric, setMetric] = useState<Metric>("depth");
  const [hoveredSample, setHoveredSample] = useState<string | null>(null);
  const [indexHighlight, setIndexHighlight] = useState(false);
  /** The well selected in shared-index mode; the highlight stays on it, while hovering another well previews. */
  const [selectedWellSample, setSelectedWellSample] = useState<string | null>(null);
  const indexContext = useMemo(
    () => buildIndexContext(sampleMeta, flowcellOf(demuxSummaries)),
    [sampleMeta, demuxSummaries]
  );
  const highlightFocus = hoveredSample ?? selectedWellSample;
  const highlighted = useMemo(
    () =>
      indexHighlight && indexContext.hasIndexes
        ? plateIndexHighlight(indexContext, highlightFocus, samples)
        : null,
    [indexHighlight, indexContext, highlightFocus, samples]
  );

  const displayMap = useMemo(
    () => buildSampleDisplayMap(samples.map((s) => s.sample)),
    [samples]
  );

  const plates = useMemo(() => {
    const names = [...new Set(samples.filter((s) => s.well).map((s) => s.plate || "Plate 1"))];
    return names.sort(naturalCompare);
  }, [samples]);

  const hasSpatialMap = plates.length > 0;
  const [selectedPlate, setSelectedPlate] = useState<string>(() => plates[0] ?? "Plate 1");
  const activePlate = plates.includes(selectedPlate) ? selectedPlate : plates[0] ?? "Plate 1";

  const unmappedCount = useMemo(
    () => (hasSpatialMap ? samples.filter((s) => !s.well).length : 0),
    [hasSpatialMap, samples]
  );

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
  const statusColorOpt = useMemo(() => buildSampleStatusColorOption(), []);

  const handleDownloadTemplate = () => {
    const tsv = buildSampleSheetTemplate(
      samples.map((s) => ({ sample: s.sample, detectedRole: s.role, detectedStrain: s.strain })),
      sampleMeta
    );
    triggerDownload(
      new Blob([tsv], { type: "text/tab-separated-values" }),
      `${runName}_plate_map_template.tsv`
    );
    usageAnalytics.recordExport("plate-map-template", "download");
  };

  return (
    <div className="card">
      <div className="card-head">
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <div className="card-title">
            {hasSpatialMap ? "Plate & Sample QC" : "Sample Depth × Loci Coverage"}
          </div>

          {hasSpatialMap && plates.length > 4 && (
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
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {hasSpatialMap && (
            <div className="seg sm" role="group" aria-label="Plate color metric">
              {(
                [
                  ["depth", "Depth"],
                  ["loci", "Loci"],
                  ["pool", "Pool"],
                  ["flags", "Flags"],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={metric === k}
                  className={metric === k ? "active" : ""}
                  onClick={() => setMetric(k)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          {hasSpatialMap && indexContext.hasIndexes && (
            <div className="seg sm" role="group" aria-label="Plate highlight mode">
              <button
                type="button"
                className={indexHighlight ? "active" : ""}
                aria-pressed={indexHighlight}
                onClick={() => {
                  setIndexHighlight((v) => !v);
                  setSelectedWellSample(null);
                }}
                title="Select a well to light up wells sharing its i7 or i5, alongside its physical neighbours (hover previews another well)"
              >
                Shared index
              </button>
            </div>
          )}

          {indexHighlight && selectedWellSample && (
            <span style={{ fontSize: 11.5 }}>
              Inspect{" "}
              <InspectSampleButton
                sample={selectedWellSample}
                displayMap={displayMap}
                onInspectSample={onInspectSample}
              />
            </span>
          )}

          <button
            type="button"
            className="btn ghost sm"
            onClick={() => fileRef.current?.click()}
            title="Upload TSV/CSV with sample, plate, well, role, and optional qPCR density"
          >
            <Upload size={12} /> {hasSpatialMap ? "Add plate map" : "Plate map"}
          </button>
          <button
            type="button"
            className="btn ghost sm"
            onClick={handleDownloadTemplate}
            title="Download pre-populated sample sheet template"
          >
            <Download size={12} /> Template
          </button>
          {onEditMetadata && (
            <button
              type="button"
              className="btn ghost sm"
              onClick={onEditMetadata}
              title="Edit sample roles, strains, plate/well positions, density, and custom Group by fields"
            >
              Edit metadata
            </button>
          )}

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
      </div>

      {/* Side-by-side Plate Map + Focal Scatter (or full-width Scatter when unmapped) */}
      <div className={hasSpatialMap ? "overview-viz-grid" : ""}>
        {hasSpatialMap && (
          <div className="overview-plate-col">
            <div className={showSmallMultiples ? "plate-multiples" : ""}>
              {visiblePlates.map((pName) => {
                const entry = plateMaps.get(pName);
                if (!entry) return null;
                return (
                  <div key={pName} className="plate-box">
                    {showSmallMultiples && (
                      <div className="plate-box-head">
                        <span>{pName}</span>
                        <span className="mono" style={{ color: "var(--fg-2)" }}>
                          {entry.pass}/{entry.total} pass
                        </span>
                      </div>
                    )}
                    <div
                      className={`plate-grid ${is384 ? "plate-384" : ""}`}
                      style={{
                        gridTemplateColumns: `20px repeat(${colCount}, minmax(0, 1fr))`,
                      }}
                    >
                      <div />
                      {Array.from({ length: colCount }, (_, i) => (
                        <div key={i} className="plate-col-hdr mono">
                          {i + 1}
                        </div>
                      ))}
                      {rowLabels.map((row) => (
                        <div key={row} style={{ display: "contents" }}>
                          <div className="plate-row-hdr mono">{row}</div>
                          {Array.from({ length: colCount }, (_, ci) => {
                            const col = ci + 1;
                            const s = entry.wells.get(`${row}${col}`);
                            if (!s) {
                              return <div key={`${row}${col}`} className="well empty" />;
                            }
                            const glyph = wellGlyph(s, metric);
                            const isBrushed = brushedSamples.size > 0 && brushedSamples.has(s.sample);
                            const isHovered = hoveredSample === s.sample;
                            const isFocus = isHovered || (indexHighlight && selectedWellSample === s.sample);
                            const hl = highlighted?.get(s.sample);
                            const isDimmed = highlighted && highlightFocus
                              ? !hl && highlightFocus !== s.sample
                              : brushedSamples.size > 0 && !isBrushed;
                            return (
                              <button
                                key={`${row}${col}`}
                                type="button"
                                className={`well ${s.role === "neg" ? "neg-ring" : ""} ${
                                  s.role === "pos" ? "pos-ring" : ""
                                } ${isFocus ? "selected" : ""} ${hl?.sharedIndex ? "idx-share" : ""} ${
                                  hl?.neighbour ? "idx-neighbour" : ""
                                }`}
                                style={{
                                  background: wellColor(s, metric, p90Depth, thresholds),
                                  opacity: isDimmed ? 0.28 : 1,
                                }}
                                title={`${s.well} · ${shortSampleName(displayMap, s.sample)} · ${sampleStatusPill(s).label}${
                                  hl?.sharedIndex ? ` · ${sharedIndexLabel(hl.sharedIndex)}` : ""
                                }`}
                                onMouseEnter={() => setHoveredSample(s.sample)}
                                onMouseLeave={() => setHoveredSample(null)}
                                onClick={() =>
                                  indexHighlight
                                    ? setSelectedWellSample((cur) => (cur === s.sample ? null : s.sample))
                                    : onInspectSample(s.sample)
                                }
                              >
                                {glyph && <span className="well-glyph">{glyph}</span>}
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

            <div className="plate-legend-row">
              <span className="mono" style={{ fontSize: 11, color: "var(--fg-2)" }}>
                {metric === "depth"
                  ? `0× → ≥${Math.round(p90Depth).toLocaleString()}× (P90)`
                  : metric === "loci"
                    ? `<${thresholds.sampleFailLociPct}% fail · <${thresholds.samplePassLociPct}% warn · ≥${thresholds.samplePassLociPct}% pass`
                    : metric === "pool"
                      ? `Pool dropout (<${thresholds.poolActiveMinPct}% active)`
                      : "Clean · Minor · Severe flags"}
                {" · × Fail · ! Warn · ○ Control"}
              </span>
              {unmappedCount > 0 && (
                <button type="button" className="inline-link" onClick={onViewUnmapped}>
                  +{unmappedCount} unmapped
                </button>
              )}
            </div>
          </div>
        )}

        <div className="overview-scatter-col">
          <ScatterExplorer
            items={samples}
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
            presets={SAMPLE_PRESETS.slice(0, 1)}
            colorOptions={[statusColorOpt]}
            selectedIds={brushedSamples}
            onChangeSelection={onChangeBrush}
            onCommitSelection={onCommitBrush}
            onFocusItem={(s) => onInspectSample(s.sample)}
            hoveredId={hoveredSample}
            onHoverItem={setHoveredSample}
            entityLabel="samples"
            variant="embedded"
            plotHeight={hasSpatialMap ? 280 : 300}
            renderSelectionSummary={(sel) => {
              const medD = Math.round(median(sel.map((s) => s.medianDepth)));
              return `Med ${medD.toLocaleString()}×`;
            }}
            primaryActionLabel="Inspect in Samples →"
            onPrimaryAction={(sel) => onInspectBrushed(new Set(sel.map((s) => s.sample)))}
            onExportSelected={(sel) => onExportSamples(sel)}
          />
        </div>
      </div>
    </div>
  );
}
