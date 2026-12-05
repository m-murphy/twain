/**
 * Docked Resistance inspectors (`.inspector-pane`), dispatched by the `rsel` selection kind.
 *
 * - `marker:` → `MarkerInspector` (this file).
 * - `cell:` → `CellInspector`, `sample:` → `SampleResistanceInspector`
 *   (`resistance/CellSampleInspectors.tsx`).
 * - `hap:` → `HaplotypeInspector` (`resistance/HaplotypeInspector.tsx`).
 * - `control:` → `ControlInspector`, `novel:` → `NovelVariantInspector`
 *   (`resistance/NovelControlInspectors.tsx`).
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronDown, ChevronRight, ChevronUp, ExternalLink, Users, X } from "lucide-react";
import {
  DRUG_GROUP_LABELS,
  isGenotyped,
  markerKeyOf,
  prevalenceRowLabel,
  summarizeMarkerTargets,
  type AllelePrevalence,
} from "../lib/resistance/aggregate";
import { fmtCi, fmtPct, fmtWsaf, NAIVE_FREQ_NOTE } from "../lib/resistance/format";
import { formatResSelection, type ResSelection } from "../lib/resistance/selection";
import type { ResistanceCall } from "../lib/resistanceBundle";
import { shortSampleName } from "../lib/sampleNames";
import { CellInspector, SampleResistanceInspector } from "./resistance/CellSampleInspectors";
import { HaplotypeInspector } from "./resistance/HaplotypeInspector";
import { ControlInspector, NovelVariantInspector } from "./resistance/NovelControlInspectors";
import { TierBadge } from "./resistance/OverviewView";
import type { ResistanceInspectorProps } from "./resistance/types";

const CONCORDANCE_LABEL: Record<string, string> = {
  single_target: "single target",
  concordant: "concordant",
  partial: "partial",
  discordant: "discordant",
  na: "no call",
};

/**
 * Picks the allele row to inspect at a codon. When `allele` is omitted (e.g. from a Matrix header,
 * alert, or Loci link), picks the non-sensitive allele with the highest observed prevalence
 * (`prev > 0`, breaking ties by `pure + mixed`, then catalog order), falling back to the first
 * catalog allele when all non-sensitive alleles are 0%.
 */
function pickMarkerRow(rows: readonly AllelePrevalence[], allele: string | null): AllelePrevalence | undefined {
  if (allele !== null) {
    const exact = rows.find((r) => r.allele === allele);
    if (exact) return exact;
  }
  const nonSens = rows.filter((r) => r.alleleRole !== "sensitive");
  const observed = nonSens.filter((r) => (r.prevalence ?? 0) > 0);
  if (observed.length > 0) {
    return [...observed].sort(
      (a, b) => (b.prevalence ?? 0) - (a.prevalence ?? 0) || b.pure + b.mixed - (a.pure + a.mixed)
    )[0];
  }
  return nonSens[0] ?? rows[0];
}

function sampleStatusLabel(c: ResistanceCall, allele: string, isSens: boolean): string {
  if (c.status === "WT" || c.status === "SYN") return "Wild type";
  const fa = c.allele_freqs[allele] ?? 0;
  const fs = c.allele_freqs[c.sensitive_aa] ?? 0;
  if (isSens) return fs > 0 ? "Mixed" : "Other";
  if (fa > 0) return fs > 0 ? "Mixed" : "Mutant";
  return "Other";
}

function uncoveredSummary(call: ResistanceCall | undefined): string {
  if (!call) return "No reads";
  if (call.status === "ARTEFACT") {
    return call.artefact_reads > 0 ? `Artefact (${call.artefact_reads.toLocaleString()} reads)` : "Artefact";
  }
  if (call.no_call_reason && call.no_call_reason !== ".") {
    return `No call (${call.no_call_reason.replace(/_/g, " ")})`;
  }
  return "No call";
}

/** Inspector chrome shared by every Resistance inspector. */
export function InspectorShell({
  label,
  title,
  badges,
  positionLabel,
  onBack,
  backLabel,
  onPrev,
  onNext,
  onClose,
  children,
}: {
  label: string;
  title: ReactNode;
  badges?: ReactNode;
  positionLabel?: string;
  onBack?: () => void;
  backLabel?: string;
  onPrev?: () => void;
  onNext?: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <aside className="inspector-pane" aria-label={label}>
      <div className="inspector-head">
        <div style={{ minWidth: 0, flex: 1 }}>
          {onBack && (
            <div style={{ marginBottom: 4 }}>
              <button
                type="button"
                className="link-btn"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  fontSize: 11.5,
                  color: "var(--fg-2)",
                  maxWidth: "100%",
                }}
                title={backLabel ? `Back to ${backLabel}` : "Back"}
                onClick={onBack}
              >
                <ArrowLeft size={12} aria-hidden="true" style={{ flexShrink: 0 }} />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {backLabel ? `Back to ${backLabel}` : "Back"}
                </span>
              </button>
            </div>
          )}
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            {badges}
            {positionLabel && (
              <span className="mono" style={{ fontSize: 11, color: "var(--fg-3)", marginLeft: "auto" }}>
                {positionLabel}
              </span>
            )}
          </div>
          <div className="inspector-title-id" style={{ marginTop: 5 }}>
            {title}
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
          {onPrev && (
            <button type="button" className="btn ghost sm" style={{ padding: 4 }} title="Previous row" aria-label="Previous row" onClick={onPrev}>
              <ChevronUp size={14} />
            </button>
          )}
          {onNext && (
            <button type="button" className="btn ghost sm" style={{ padding: 4 }} title="Next row" aria-label="Next row" onClick={onNext}>
              <ChevronDown size={14} />
            </button>
          )}
          <button type="button" className="btn ghost sm" style={{ padding: 4 }} title="Close inspector (Esc)" aria-label="Close inspector" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
      </div>
      <div className="inspector-body">{children}</div>
    </aside>
  );
}

function Stat({ label, value, title }: { label: string; value: ReactNode; title?: string }) {
  return (
    <div className="inspector-stat" title={title}>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

export function MarkerInspector(props: ResistanceInspectorProps & { selection: Extract<ResSelection, { kind: "marker" }> }) {
  const { selection, prevalence, calls, cohort, displayMap, onSelect, onBrushSamples, onJumpToLocus, onViewInMatrix } = props;
  const markerKey = markerKeyOf(selection.gene, selection.aaPosition);
  const [showUncovered, setShowUncovered] = useState(false);

  useEffect(() => {
    setShowUncovered(false);
  }, [markerKey]);

  const rows = useMemo(() => prevalence.filter((r) => r.markerKey === markerKey), [prevalence, markerKey]);
  const row: AllelePrevalence | undefined = useMemo(() => pickMarkerRow(rows, selection.allele), [rows, selection.allele]);
  const markerCalls = useMemo(
    () => calls.filter((c) => c.gene === selection.gene && c.aa_position === selection.aaPosition && cohort.samples.has(c.sample)),
    [calls, selection.gene, selection.aaPosition, cohort.samples]
  );
  const targets = useMemo(() => summarizeMarkerTargets(markerCalls), [markerCalls]);

  const uncovered = useMemo(() => {
    const bySample = new Map<string, ResistanceCall>();
    for (const c of markerCalls) bySample.set(c.sample, c);
    const list: Array<{ sample: string; call: ResistanceCall | undefined }> = [];
    for (const sample of cohort.samples) {
      const call = bySample.get(sample);
      if (!call || !isGenotyped(call.status)) list.push({ sample, call });
    }
    return list.sort((a, b) =>
      shortSampleName(displayMap, a.sample).localeCompare(shortSampleName(displayMap, b.sample), undefined, { numeric: true })
    );
  }, [markerCalls, cohort.samples, displayMap]);

  const label = `${selection.gene} ${selection.aaPosition}${selection.allele ? selection.allele : ""}`;
  if (!row) {
    return (
      <InspectorShell
        label={`Marker ${label}`}
        title={label}
        onBack={props.onBack}
        backLabel={props.backLabel}
        onClose={props.onClose}
      >
        <div className="inspector-note">
          {selection.gene}:{selection.aaPosition}
          {selection.allele ? `:${selection.allele}` : ""} isn't in the current scope. Check the marker categories in the calling profile, or the
          gene filter.
        </div>
        {onViewInMatrix && (
          <div className="res-insp-links">
            <button type="button" className="link-btn" onClick={() => onViewInMatrix(selection.gene)}>
              View in Matrix ›
            </button>
          </div>
        )}
      </InspectorShell>
    );
  }

  const allele = row.allele;
  const isSens = row.alleleRole === "sensitive";
  const samples = markerCalls
    .filter((c) => isGenotyped(c.status))
    .map((c) => ({ call: c, wsaf: c.allele_freqs[allele] ?? 0 }))
    .sort((a, b) => b.wsaf - a.wsaf || b.call.total_reads - a.call.total_reads);
  const carriers = row.carriers;

  return (
    <InspectorShell
      label={`Marker ${prevalenceRowLabel(row)}`}
      title={<span className="mono">{prevalenceRowLabel(row)}</span>}
      badges={
        <>
          <TierBadge tier={row.tier} />
          <span style={{ fontSize: 11.5, color: "var(--fg-2)" }}>{DRUG_GROUP_LABELS[row.drugGroup] ?? row.drugGroup}</span>
          {row.direction &&
            !(DRUG_GROUP_LABELS[row.drugGroup] ?? row.drugGroup).toLowerCase().endsWith(row.direction.replace(/_/g, " ").toLowerCase()) && (
              <span style={{ fontSize: 11, color: "var(--fg-3)" }}>{row.direction.replace(/_/g, " ")}</span>
            )}
        </>
      }
      positionLabel={props.positionLabel}
      onBack={props.onBack}
      backLabel={props.backLabel}
      onPrev={props.onPrev}
      onNext={props.onNext}
      onClose={props.onClose}
    >
      <div className="inspector-summary-strip">
        <Stat label="Genotyped" value={`${row.nGenotyped}/${row.nEligible}`} title="Genotyped / cohort samples" />
        <Stat label="Prevalence" value={`${fmtPct(row.prevalence)} ${fmtCi(row.ci)}`} title={`${row.k}/${row.n}, Wilson 95% CI`} />
        <Stat label="Pure" value={row.pure} />
        <Stat label="Mixed" value={row.mixed} />
        <Stat label="Mean WSAF" value={fmtWsaf(row.meanWsaf)} title={NAIVE_FREQ_NOTE} />
        <Stat label="Median depth" value={row.medianDepth ?? "—"} />
      </div>

      {rows.length > 1 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }} role="group" aria-label="Alleles at this codon">
          {rows.map((r) => (
            <button
              key={r.key}
              type="button"
              className={`pool-chip ${r.key === row.key ? "active" : ""}`}
              aria-pressed={r.key === row.key}
              onClick={() => onSelect(formatResSelection({ kind: "marker", gene: r.gene, aaPosition: r.aaPosition, allele: r.allele }))}
            >
              <span className="mono">{r.alleleRole === "sensitive" ? `${r.allele} (sens)` : r.allele}</span>
              <span className="pool-chip-meta">{fmtPct(r.prevalence)}</span>
            </button>
          ))}
        </div>
      )}

      {onViewInMatrix && (
        <div className="res-insp-links">
          <button type="button" className="link-btn" onClick={() => onViewInMatrix(row.gene)}>
            View in Matrix ›
          </button>
        </div>
      )}

      <div>
        <div className="inspector-section-head">
          <span>Targets</span>
          <span style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
            {Object.entries(targets.concordance)
              .filter(([, n]) => n > 0)
              .map(([state, n]) => (
                <span key={state} className={`conc-pill ${state === "discordant" ? "discordant" : ""}`}>
                  {CONCORDANCE_LABEL[state]} {n}
                </span>
              ))}
          </span>
        </div>
        {targets.targets.length === 0 ? (
          <div className="inspector-note">No surviving reads at any target in the cohort.</div>
        ) : (
          <div className="inspector-calls-wrap">
            <table className="inspector-calls-table">
              <thead>
                <tr>
                  <th>Target</th>
                  <th className="num">Samples</th>
                  <th>Reads by allele</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {targets.targets.map((t) => (
                  <tr key={t.target}>
                    <td className="mono" style={{ fontSize: 11, wordBreak: "break-all" }}>
                      {t.target}
                    </td>
                    <td className="num">{t.samples}</td>
                    <td className="mono" style={{ fontSize: 11 }}>
                      {Object.entries(t.reads)
                        .sort(([, a], [, b]) => b - a)
                        .map(([aa, n]) => `${aa}:${n.toLocaleString()}`)
                        .join(" ")}
                    </td>
                    <td className="action-col">
                      <button type="button" className="link-btn" style={{ fontSize: 11.5, whiteSpace: "nowrap" }} onClick={() => onJumpToLocus(t.target)}>
                        Open in Loci <ExternalLink size={10} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div>
        <div className="inspector-section-head">
          <span>
            Samples by {allele} share ({samples.length})
          </span>
          {carriers.length > 0 && (
            <button
              type="button"
              className="btn sm"
              onClick={() => onBrushSamples(carriers, "push")}
              title="Filter Resistance views to these carriers"
            >
              <Users size={12} /> Brush {carriers.length} {carriers.length === 1 ? "carrier" : "carriers"}
            </button>
          )}
        </div>
        <div className="res-sample-list">
          {samples.map(({ call: c, wsaf }) => {
            const statusText = sampleStatusLabel(c, allele, isSens);
            const countsText =
              c.aa_counts && c.aa_counts !== "."
                ? c.aa_counts
                : Object.entries(c.allele_reads)
                    .map(([a, n]) => `${a}:${n}`)
                    .join(";");
            return (
              <div key={c.sample} className="res-sample-row">
                <button
                  type="button"
                  className="link-btn mono"
                  style={{ textAlign: "left", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  title={`${c.sample} · ${statusText}`}
                  onClick={() => onSelect(formatResSelection({ kind: "cell", sample: c.sample, gene: c.gene, aaPosition: c.aa_position }))}
                >
                  {shortSampleName(displayMap, c.sample)}
                </button>
                <span className="res-wsaf-bar" title={`${allele} share ${wsaf.toFixed(3)}`}>
                  <span style={{ width: `${wsaf * 100}%` }} />
                </span>
                <span className="mono" style={{ fontSize: 11, textAlign: "right" }}>
                  {wsaf.toFixed(2)}
                </span>
                <span className="counts" style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <span>
                    {statusText} · {countsText} · {c.total_reads.toLocaleString()} reads
                  </span>
                  {c.concordance === "discordant" && (
                    <span className="conc-pill discordant" title="Overlapping amplicons disagree at this codon">
                      discordant
                    </span>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {uncovered.length > 0 && (
        <div>
          <button
            type="button"
            className="inspector-collapse-toggle"
            aria-expanded={showUncovered}
            onClick={() => setShowUncovered((v) => !v)}
          >
            {showUncovered ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
            Not genotyped ({uncovered.length})
          </button>
          {showUncovered && (
            <div className="res-sample-list" style={{ marginTop: 4 }}>
              {uncovered.map(({ sample, call }) => {
                const reason = uncoveredSummary(call);
                return (
                  <div key={sample} className="res-sample-row compact">
                    <button
                      type="button"
                      className="link-btn mono"
                      style={{ textAlign: "left", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                      title={`${sample} · ${reason}`}
                      onClick={() =>
                        onSelect(formatResSelection({ kind: "cell", sample, gene: selection.gene, aaPosition: selection.aaPosition }))
                      }
                    >
                      {shortSampleName(displayMap, sample)}
                    </button>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11, color: "var(--fg-3)", whiteSpace: "nowrap" }}>
                      {call?.concordance === "discordant" && (
                        <span className="conc-pill discordant" title="Overlapping amplicons disagree at this codon">
                          discordant
                        </span>
                      )}
                      <span>{reason}</span>
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </InspectorShell>
  );
}

/** Routes the parsed selection to its inspector. */
export function ResistanceInspector(props: ResistanceInspectorProps) {
  const sel = props.selection;
  switch (sel.kind) {
    case "marker":
      return <MarkerInspector {...props} selection={sel} />;
    case "cell":
      return <CellInspector {...props} selection={sel} />;
    case "sample":
      return <SampleResistanceInspector {...props} selection={sel} />;
    case "hap":
      return <HaplotypeInspector {...props} selection={sel} />;
    case "control":
      return <ControlInspector {...props} selection={sel} />;
    case "novel":
      return <NovelVariantInspector {...props} selection={sel} />;
  }
}
