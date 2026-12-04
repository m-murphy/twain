/**
 * Docked Resistance inspectors (`.inspector-pane`), dispatched by the `rsel` selection kind.
 *
 * - `marker:` → `MarkerInspector` (this ticket).
 * - `cell:` → `CellInspector`, `sample:` → `SampleResistanceInspector`
 *   (`resistance/CellSampleInspectors.tsx`), `hap:` → HaplotypeInspector (Ticket 07),
 *   `control:` → `ControlInspector` and `novel:` → `NovelVariantInspector`
 *   (`resistance/NovelControlInspectors.tsx`). Pending ones render `PendingInspector`.
 */
import { useMemo, type ReactNode } from "react";
import { ChevronDown, ChevronUp, ExternalLink, Users, X } from "lucide-react";
import {
  DRUG_GROUP_LABELS,
  markerKeyOf,
  prevalenceRowLabel,
  summarizeMarkerTargets,
  type AllelePrevalence,
} from "../lib/resistance/aggregate";
import { fmtCi, fmtPct, fmtWsaf, NAIVE_FREQ_NOTE } from "../lib/resistance/format";
import { formatResSelection, type ResSelection } from "../lib/resistance/selection";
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

/** Inspector chrome shared by every Resistance inspector. */
export function InspectorShell({
  label,
  title,
  badges,
  positionLabel,
  onPrev,
  onNext,
  onClose,
  children,
}: {
  label: string;
  title: ReactNode;
  badges?: ReactNode;
  positionLabel?: string;
  onPrev?: () => void;
  onNext?: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <aside className="inspector-pane" aria-label={label}>
      <div className="inspector-head">
        <div style={{ minWidth: 0, flex: 1 }}>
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
  const { selection, prevalence, calls, cohort, displayMap, onSelect, onBrushSamples, onJumpToLocus } = props;
  const markerKey = markerKeyOf(selection.gene, selection.aaPosition);
  const rows = useMemo(() => prevalence.filter((r) => r.markerKey === markerKey), [prevalence, markerKey]);
  const row: AllelePrevalence | undefined =
    rows.find((r) => r.allele === selection.allele) ?? rows.find((r) => r.alleleRole !== "sensitive") ?? rows[0];
  const markerCalls = useMemo(
    () => calls.filter((c) => c.gene === selection.gene && c.aa_position === selection.aaPosition && cohort.samples.has(c.sample)),
    [calls, selection.gene, selection.aaPosition, cohort.samples]
  );
  const targets = useMemo(() => summarizeMarkerTargets(markerCalls), [markerCalls]);

  const label = `${selection.gene} ${selection.aaPosition}${selection.allele ? selection.allele : ""}`;
  if (!row) {
    return (
      <InspectorShell label={`Marker ${label}`} title={label} onClose={props.onClose}>
        <div className="inspector-note">
          {selection.gene}:{selection.aaPosition}
          {selection.allele ? `:${selection.allele}` : ""} isn't in the current scope. Check the marker categories in the calling profile, or the
          gene filter.
        </div>
      </InspectorShell>
    );
  }

  const allele = row.allele;
  const samples = markerCalls
    .filter((c) => c.status !== "NO_CALL" && c.status !== "ARTEFACT")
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
          {row.direction && <span style={{ fontSize: 11, color: "var(--fg-3)" }}>{row.direction.replace(/_/g, " ")}</span>}
        </>
      }
      positionLabel={props.positionLabel}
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
                    <td>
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
            <button type="button" className="btn sm" onClick={() => onBrushSamples(carriers, "push")} title="Brush these samples on every tab">
              <Users size={12} /> Brush {carriers.length} {carriers.length === 1 ? "carrier" : "carriers"}
            </button>
          )}
        </div>
        <div className="res-sample-list">
          {samples.map(({ call: c, wsaf }) => (
            <div key={c.sample} className="res-sample-row">
              <button
                type="button"
                className="link-btn mono"
                style={{ textAlign: "left", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                title={`${c.sample} · ${c.status}`}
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
              <span className="counts">
                {c.status} · {c.aa_counts && c.aa_counts !== "." ? c.aa_counts : Object.entries(c.allele_reads).map(([a, n]) => `${a}:${n}`).join(";")} ·{" "}
                {c.total_reads} reads
              </span>
            </div>
          ))}
        </div>
      </div>
    </InspectorShell>
  );
}

/** Placeholder for inspectors delivered by later tickets. */
function PendingInspector({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <InspectorShell label={title} title={title} onClose={onClose}>
      <div className="inspector-note">This inspector isn't built yet.</div>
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
