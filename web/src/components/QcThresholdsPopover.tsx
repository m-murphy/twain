import { useEffect, useState } from "react";
import { Plus, RotateCcw, Trash2 } from "lucide-react";
import { NumericInput } from "./NumericInput";
import {
  thresholdsEqual,
  type QcProfile,
  type QcThresholds,
} from "../lib/qcThresholds";

interface QcThresholdsPopoverProps {
  profiles: QcProfile[];
  activeProfile: QcProfile;
  thresholds: QcThresholds;
  onSelectProfile: (profileId: string) => void;
  onChangeThresholds: (patch: Partial<QcThresholds>) => void;
  onSaveAsNewProfile: (name: string) => void;
  onDeleteProfile: (profileId: string) => void;
  onResetProfile: () => void;
  /** Dismisses the popover (Escape). */
  onClose?: () => void;
}

const THRESHOLD_HELP: Record<keyof QcThresholds, { title: string; detail: string }> = {
  samplePassLociPct: {
    title: "Sample Pass Loci (%)",
    detail:
      "Minimum % of panel loci called for a clinical sample to pass. Samples between Fail loci and Pass loci are marked Partial (warn).",
  },
  sampleFailLociPct: {
    title: "Sample Fail Loci (%)",
    detail:
      "Clinical samples calling fewer than this % of panel loci are marked Failed (Low loci).",
  },
  sampleMinDepth: {
    title: "Sample Min Median Depth (×)",
    detail:
      "Minimum median called-allele read depth across called loci. Clinical samples below this value fail with Low depth.",
  },
  sampleLowMergePct: {
    title: "Low Merge Rate Highlight (%)",
    detail:
      "Highlights samples whose paired-end merge rate (merged / input pairs) drops below this %, helping spot dimer-heavy or degraded libraries.",
  },
  negMaxLoci: {
    title: "Negative Control Max Loci",
    detail:
      "Maximum loci allowed in a negative control before it is flagged as contaminated (Neg Contam) and fails the run verdict.",
  },
  negMaxPairsPctOfMedian: {
    title: "Negative Pair Limit (% of Run Median)",
    detail:
      "Adaptive read-pair limit for negative controls: this % of the run's median sample merged pairs, clamped between Floor and Cap.",
  },
  negMaxPairsFloor: {
    title: "Negative Pair Limit Floor",
    detail:
      "Minimum merged-pair limit for negative controls, so low-depth sequencing runs still tolerate trace background reads.",
  },
  negMaxPairsCap: {
    title: "Negative Pair Limit Cap",
    detail:
      "Maximum merged-pair limit for negative controls, so deep NovaSeq runs don't permit excessive reads in blanks.",
  },
  posMinLociPct: {
    title: "Positive Control Min Loci (%)",
    detail:
      "Minimum % of panel loci a positive control must call to pass (Pos OK).",
  },
  posMinDepth: {
    title: "Positive Control Min Depth (×)",
    detail:
      "Minimum median called-allele depth required for a positive control to pass.",
  },
  locusWarnDropoutPct: {
    title: "Locus Warning Dropout (%)",
    detail:
      "Flags a locus as Warning when more than this % of passing clinical samples have zero calls at that locus.",
  },
  locusLowDropoutPct: {
    title: "Locus Low Dropout (%)",
    detail:
      "Flags a locus as Low (High dropout) when more than this % of passing clinical samples have zero calls at that locus.",
  },
  locusWarnDepth: {
    title: "Locus Warning Depth (×)",
    detail:
      "Flags a locus as Warning when its median called-allele depth across covered samples falls below this value.",
  },
  locusLowDepth: {
    title: "Locus Low Depth (×)",
    detail:
      "Flags a locus as Low when its median called-allele depth across covered samples falls below this value.",
  },
  poolDropoutMaxPct: {
    title: "Single-Pool Dropout Ceiling (%)",
    detail:
      "Flags a sample for single-pool dropout when a primer pool (≥5 loci) recovers under this % of its loci while another pool succeeds.",
  },
  poolActiveMinPct: {
    title: "Active Pool Reference (%)",
    detail:
      "Minimum % of loci another primer pool in the same sample must recover to confirm the sample amplified and flag a missing pool.",
  },
  runPassRateWarnPct: {
    title: "Run Verdict Warning Pass Rate (%)",
    detail:
      "Sets the overall run verdict to Review Warnings when the clinical sample pass rate falls below this %.",
  },
  runPassRateFailPct: {
    title: "Run Verdict Fail Pass Rate (%)",
    detail:
      "Sets the overall run verdict to QC Failed when the clinical sample pass rate falls below this %.",
  },
};

function NumField({
  fieldKey,
  label,
  value,
  unit,
  min = 0,
  max = 100000,
  step = 1,
  onChange,
  onHover,
}: {
  fieldKey: keyof QcThresholds;
  label: string;
  value: number;
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  onChange: (n: number) => void;
  onHover: (k: keyof QcThresholds | null) => void;
}) {
  return (
    <label
      className="qc-num-field"
      onMouseEnter={() => onHover(fieldKey)}
      onFocus={() => onHover(fieldKey)}
    >
      <span className="qc-num-label">{label}</span>
      <div className="qc-num-input-wrap">
        <NumericInput
          value={value}
          min={min}
          max={max}
          step={step}
          commitOn="blur"
          onChange={onChange}
        />
        {unit && <span className="qc-unit">{unit}</span>}
      </div>
    </label>
  );
}

export function QcThresholdsPopover({
  profiles,
  activeProfile,
  thresholds,
  onSelectProfile,
  onChangeThresholds,
  onSaveAsNewProfile,
  onDeleteProfile,
  onResetProfile,
  onClose,
}: QcThresholdsPopoverProps) {
  const [savingNew, setSavingNew] = useState(false);
  const [newName, setNewName] = useState("");
  const [hoveredKey, setHoveredKey] = useState<keyof QcThresholds | null>(null);

  const isModifiedBuiltIn =
    Boolean(activeProfile.builtIn) && !thresholdsEqual(thresholds, activeProfile.thresholds);

  const builtIns = profiles.filter((p) => p.builtIn);
  const customs = profiles.filter((p) => !p.builtIn);

  const handleSaveNew = () => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    onSaveAsNewProfile(trimmed);
    setNewName("");
    setSavingNew(false);
  };

  const activeHelp = hoveredKey ? THRESHOLD_HELP[hoveredKey] : null;

  useEffect(() => {
    if (!onClose) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // Escape inside the "save as" name field cancels naming first.
      if (savingNew) {
        e.preventDefault();
        setSavingNew(false);
        return;
      }
      e.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, savingNew]);

  return (
    <div
      className="popover qc-thresh-popover"
      role="dialog"
      aria-label="QC threshold profiles"
      onMouseLeave={() => setHoveredKey(null)}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <div style={{ fontWeight: 600, fontSize: 13 }}>QC Threshold Profiles</div>
        <span style={{ fontSize: 11, color: "var(--fg-3)" }}>Applied globally · Live</span>
      </div>

      {/* Profile picker + actions */}
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <select
          aria-label="Active QC threshold profile"
          value={activeProfile.id}
          onChange={(e) => onSelectProfile(e.target.value)}
          style={{ flex: 1, padding: "5px 8px", fontSize: 12.5 }}
        >
          <optgroup label="Built-in Presets">
            {builtIns.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.id === activeProfile.id && isModifiedBuiltIn ? " (modified)" : ""}
              </option>
            ))}
          </optgroup>
          {customs.length > 0 && (
            <optgroup label="Saved Configurations">
              {customs.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </optgroup>
          )}
        </select>

        {!savingNew && (
          <button
            type="button"
            className="btn sm"
            title="Save current thresholds as a new reusable profile"
            onClick={() => {
              setNewName(isModifiedBuiltIn ? `${activeProfile.name} Custom` : "");
              setSavingNew(true);
            }}
          >
            <Plus size={12} /> Save as
          </button>
        )}

        {isModifiedBuiltIn && (
          <button
            type="button"
            className="btn ghost sm"
            title="Reset to built-in preset values"
            onClick={onResetProfile}
          >
            <RotateCcw size={12} />
          </button>
        )}

        {!activeProfile.builtIn && (
          <button
            type="button"
            className="btn danger sm"
            title={`Delete profile '${activeProfile.name}'`}
            onClick={() => onDeleteProfile(activeProfile.id)}
          >
            <Trash2 size={12} />
          </button>
        )}
      </div>

      {activeProfile.description && !savingNew && (
        <div style={{ fontSize: 11.5, color: "var(--fg-2)", marginTop: -4 }}>
          {activeProfile.description}
        </div>
      )}

      {savingNew && (
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <input
            type="text"
            placeholder="Profile name (e.g. DBS Surveillance)…"
            value={newName}
            autoFocus
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleSaveNew();
              if (e.key === "Escape") setSavingNew(false);
            }}
            style={{ flex: 1, padding: "5px 8px", fontSize: 12 }}
          />
          <button type="button" className="btn primary sm" disabled={!newName.trim()} onClick={handleSaveNew}>
            Save
          </button>
          <button type="button" className="btn ghost sm" onClick={() => setSavingNew(false)}>
            Cancel
          </button>
        </div>
      )}

      {/* Scrollable threshold sections */}
      <div className="qc-thresh-sections">
        <div className="qc-thresh-group">
          <div className="qc-thresh-group-title">Samples</div>
          <div className="qc-thresh-grid">
            <NumField
              fieldKey="samplePassLociPct"
              label="Pass loci ≥"
              value={thresholds.samplePassLociPct}
              unit="%"
              min={1}
              max={100}
              onChange={(v) => onChangeThresholds({ samplePassLociPct: v })}
              onHover={setHoveredKey}
            />
            <NumField
              fieldKey="sampleFailLociPct"
              label="Fail loci <"
              value={thresholds.sampleFailLociPct}
              unit="%"
              min={0}
              max={100}
              onChange={(v) => onChangeThresholds({ sampleFailLociPct: v })}
              onHover={setHoveredKey}
            />
            <NumField
              fieldKey="sampleMinDepth"
              label="Min depth ≥"
              value={thresholds.sampleMinDepth}
              unit="×"
              min={1}
              max={10000}
              onChange={(v) => onChangeThresholds({ sampleMinDepth: v })}
              onHover={setHoveredKey}
            />
            <NumField
              fieldKey="sampleLowMergePct"
              label="Low merge <"
              value={thresholds.sampleLowMergePct}
              unit="%"
              min={0}
              max={100}
              onChange={(v) => onChangeThresholds({ sampleLowMergePct: v })}
              onHover={setHoveredKey}
            />
          </div>
        </div>

        <div className="qc-thresh-group">
          <div className="qc-thresh-group-title">Controls</div>
          <div className="qc-thresh-grid">
            <NumField
              fieldKey="negMaxLoci"
              label="Neg max loci ≤"
              value={thresholds.negMaxLoci}
              min={0}
              max={100}
              onChange={(v) => onChangeThresholds({ negMaxLoci: v })}
              onHover={setHoveredKey}
            />
            <NumField
              fieldKey="negMaxPairsPctOfMedian"
              label="Neg pair % med"
              value={thresholds.negMaxPairsPctOfMedian}
              unit="%"
              min={0.1}
              max={50}
              step={0.1}
              onChange={(v) => onChangeThresholds({ negMaxPairsPctOfMedian: v })}
              onHover={setHoveredKey}
            />
            <NumField
              fieldKey="negMaxPairsFloor"
              label="Neg pair floor"
              value={thresholds.negMaxPairsFloor}
              min={0}
              max={50000}
              step={10}
              onChange={(v) => onChangeThresholds({ negMaxPairsFloor: v })}
              onHover={setHoveredKey}
            />
            <NumField
              fieldKey="negMaxPairsCap"
              label="Neg pair cap"
              value={thresholds.negMaxPairsCap}
              min={10}
              max={100000}
              step={50}
              onChange={(v) => onChangeThresholds({ negMaxPairsCap: v })}
              onHover={setHoveredKey}
            />
            <NumField
              fieldKey="posMinLociPct"
              label="Pos min loci ≥"
              value={thresholds.posMinLociPct}
              unit="%"
              min={0}
              max={100}
              onChange={(v) => onChangeThresholds({ posMinLociPct: v })}
              onHover={setHoveredKey}
            />
            <NumField
              fieldKey="posMinDepth"
              label="Pos min depth ≥"
              value={thresholds.posMinDepth}
              unit="×"
              min={1}
              max={10000}
              onChange={(v) => onChangeThresholds({ posMinDepth: v })}
              onHover={setHoveredKey}
            />
          </div>
        </div>

        <div className="qc-thresh-group">
          <div className="qc-thresh-group-title">Loci &amp; Primer Pools</div>
          <div className="qc-thresh-grid">
            <NumField
              fieldKey="locusWarnDropoutPct"
              label="Warn dropout >"
              value={thresholds.locusWarnDropoutPct}
              unit="%"
              min={0}
              max={100}
              onChange={(v) => onChangeThresholds({ locusWarnDropoutPct: v })}
              onHover={setHoveredKey}
            />
            <NumField
              fieldKey="locusLowDropoutPct"
              label="Low dropout >"
              value={thresholds.locusLowDropoutPct}
              unit="%"
              min={0}
              max={100}
              onChange={(v) => onChangeThresholds({ locusLowDropoutPct: v })}
              onHover={setHoveredKey}
            />
            <NumField
              fieldKey="locusWarnDepth"
              label="Warn depth <"
              value={thresholds.locusWarnDepth}
              unit="×"
              min={1}
              max={10000}
              onChange={(v) => onChangeThresholds({ locusWarnDepth: v })}
              onHover={setHoveredKey}
            />
            <NumField
              fieldKey="locusLowDepth"
              label="Low depth <"
              value={thresholds.locusLowDepth}
              unit="×"
              min={1}
              max={10000}
              onChange={(v) => onChangeThresholds({ locusLowDepth: v })}
              onHover={setHoveredKey}
            />
            <NumField
              fieldKey="poolDropoutMaxPct"
              label="Pool drop <"
              value={thresholds.poolDropoutMaxPct}
              unit="%"
              min={0}
              max={50}
              onChange={(v) => onChangeThresholds({ poolDropoutMaxPct: v })}
              onHover={setHoveredKey}
            />
            <NumField
              fieldKey="poolActiveMinPct"
              label="Active pool ≥"
              value={thresholds.poolActiveMinPct}
              unit="%"
              min={10}
              max={100}
              onChange={(v) => onChangeThresholds({ poolActiveMinPct: v })}
              onHover={setHoveredKey}
            />
          </div>
        </div>

        <div className="qc-thresh-group">
          <div className="qc-thresh-group-title">Run Verdict</div>
          <div className="qc-thresh-grid">
            <NumField
              fieldKey="runPassRateWarnPct"
              label="Warn pass rate <"
              value={thresholds.runPassRateWarnPct}
              unit="%"
              min={0}
              max={100}
              onChange={(v) => onChangeThresholds({ runPassRateWarnPct: v })}
              onHover={setHoveredKey}
            />
            <NumField
              fieldKey="runPassRateFailPct"
              label="Fail pass rate <"
              value={thresholds.runPassRateFailPct}
              unit="%"
              min={0}
              max={100}
              onChange={(v) => onChangeThresholds({ runPassRateFailPct: v })}
              onHover={setHoveredKey}
            />
          </div>
        </div>
      </div>

      {/* Instant hover / focus explanation box */}
      <div className="qc-thresh-help">
        {activeHelp ? (
          <>
            <div style={{ fontWeight: 600, color: "var(--fg)", marginBottom: 2 }}>
              {activeHelp.title}
            </div>
            <div>{activeHelp.detail}</div>
          </>
        ) : (
          <div style={{ color: "var(--fg-3)" }}>
            Hover or focus any threshold above to see how it affects QC flags. Changes apply live without re-calling.
          </div>
        )}
      </div>
    </div>
  );
}
