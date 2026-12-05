/**
 * Matrix drill-downs and cross-tab resistance surfaces:
 *
 * - `CellInspector` (`rsel=cell:SAMPLE|gene:pos`): one call's allele counts, WSAF, reads, no-call
 *   reason, per-target breakdown, plain-English flags, control expectation, and jump links.
 * - `SampleResistanceInspector` (`rsel=sample:SAMPLE`): the per-sample resistance profile.
 * - `SampleResistanceCard`: the compact card shared by the drill-down and `SampleInspector`.
 * - `ResistanceCodonsLine`: `Resistance codons: crt 72–76, 97 ›` inside `LocusInspector`.
 */
import { useMemo, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import { markerKeyOf } from "../../lib/resistance/aggregate";
import { fmtWsaf, NAIVE_FREQ_NOTE } from "../../lib/resistance/format";
import { genotypeOfCall, GENOTYPE_STATE_LABELS } from "../../lib/resistance/genotype";
import { codonRanges, parseTargetBreakdown, summarizeSampleResistance, type SampleResistanceSummary, type TargetCodon } from "../../lib/resistance/matrix";
import { formatResSelection, type ResSelection } from "../../lib/resistance/selection";
import { shortSampleName } from "../../lib/sampleNames";
import { GenotypeCell, isWildTypeCompositeProfile, ProfileGenotypeCell } from "../GenotypeCell";
import { InspectorShell } from "../ResistanceInspectors";
import type { ResistanceInspectorProps } from "./types";

const NO_CALL_REASON_TEXT: Record<string, string> = {
  no_coverage: "No reads covered this codon.",
  alignment_status: "Reads covering the codon failed alignment status checks.",
  all_filtered: "Every read at this codon was removed by the calling filters (flags, metrics or share thresholds).",
  upstream_fs: "Reads carry a frameshift upstream of the codon, so the codon can't be read in frame.",
  low_depth: "Too few surviving reads to meet the minimum locus depth.",
  discordant: "Overlapping targets disagree, so no consensus call was made.",
};

const FLAG_TEXT: Record<string, string> = {
  wsaf_divergent: "Overlapping targets report different within-sample allele frequencies.",
  target_uncallable: "At least one target covering this codon produced no callable reads.",
  weighted: "Targets were combined with read-depth weighting.",
  upstream_fs: "Some reads were dropped for an upstream frameshift.",
  unlisted_allele: "Carries an allele not in the curated catalog.",
  syn_minor: "A synonymous minor codon was observed.",
  pigeonhole: "Phase inferred from allele frequencies (pigeonhole bound).",
};

export function plainFlag(flag: string): string {
  const [head, rest] = flag.split(":", 2);
  if (head === "panel_partial_coverage" && rest) return `The panel covers ${rest} of the catalog markers for this profile.`;
  return FLAG_TEXT[flag] ?? flag.replace(/_/g, " ");
}

export function plainNoCallReason(reason: string): string {
  return NO_CALL_REASON_TEXT[reason] ?? reason.replace(/_/g, " ");
}

function Stat({ label, value, title }: { label: string; value: ReactNode; title?: string }) {
  return (
    <div className="inspector-stat" title={title}>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

const CONCORDANCE_LABEL: Record<string, string> = {
  single_target: "single target",
  concordant: "concordant",
  partial: "partial",
  discordant: "discordant",
  na: "no call",
};

export function CellInspector(props: ResistanceInspectorProps & { selection: Extract<ResSelection, { kind: "cell" }> }) {
  const { selection, calls, bundle, displayMap, onSelect, onInspectSample, onJumpToLocus } = props;
  const call = useMemo(
    () => calls.find((c) => c.sample === selection.sample && c.gene === selection.gene && c.aa_position === selection.aaPosition),
    [calls, selection.sample, selection.gene, selection.aaPosition]
  );
  const validation = bundle.control_validations.find(
    (v) => v.sample === selection.sample && v.kind === "marker" && v.target_key === markerKeyOf(selection.gene, selection.aaPosition)
  );
  const name = shortSampleName(displayMap, selection.sample);
  const markerLabel = `${selection.gene} ${call ? call.sensitive_aa : ""}${selection.aaPosition}`;
  const g = genotypeOfCall(call);
  const markerSel = formatResSelection({ kind: "marker", gene: selection.gene, aaPosition: selection.aaPosition, allele: null });
  const sampleSel = formatResSelection({ kind: "sample", sample: selection.sample });

  const links = (
    <div className="res-insp-links">
      <button type="button" className="link-btn" onClick={() => onInspectSample(selection.sample)}>
        Inspect sample <ExternalLink size={10} />
      </button>
      <button type="button" className="link-btn" onClick={() => onSelect(markerSel)}>
        Marker {markerLabel} ›
      </button>
      <button type="button" className="link-btn" onClick={() => onSelect(sampleSel)}>
        Resistance profile ›
      </button>
    </div>
  );

  if (!call) {
    return (
      <InspectorShell
        label={`${name} · ${markerLabel}`}
        title={`${name} · ${markerLabel}`}
        positionLabel={props.positionLabel}
        onBack={props.onBack}
        backLabel={props.backLabel}
        onPrev={props.onPrev}
        onNext={props.onNext}
        onClose={props.onClose}
      >
        <div className="inspector-note">
          No call for {selection.sample} at {selection.gene}:{selection.aaPosition} under the current settings. The codon may be outside the active marker categories.
        </div>
        {links}
      </InspectorShell>
    );
  }

  const alleles = Object.entries(call.allele_reads).sort(([a, ra], [b, rb]) => rb - ra || a.localeCompare(b));
  const targets = parseTargetBreakdown(call.target_breakdown);
  const reason = call.no_call_reason && call.no_call_reason !== "." ? call.no_call_reason : "";

  return (
    <InspectorShell
      label={`${name} · ${markerLabel}`}
      title={
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <GenotypeCell
            state={g.state}
            glyph={g.glyph}
            discordant={call.concordance === "discordant"}
            mismatch={validation ? validation.verdict === "mismatch" || validation.verdict === "mixed_unexpected" : false}
          />
          <span className="mono">{name}</span>
          <span style={{ color: "var(--fg-2)" }}>·</span>
          <span className="mono">{markerLabel}</span>
        </span>
      }
      badges={
        <>
          <span className="pill">{GENOTYPE_STATE_LABELS[g.state]}</span>
          <span className={`conc-pill ${call.concordance === "discordant" ? "discordant" : ""}`}>{CONCORDANCE_LABEL[call.concordance] ?? call.concordance}</span>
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
        <Stat label="Call" value={`${call.status}${call.genotype && call.genotype !== "." ? ` ${call.genotype}` : ""}`} />
        <Stat label="Reads" value={call.total_reads.toLocaleString()} title="Surviving reads at this codon" />
        <Stat label="No-call reads" value={call.no_call_reads.toLocaleString()} title="Reads at the codon dropped by filters" />
        <Stat label="Artefact" value={call.artefact_reads.toLocaleString()} title="Indel / frameshift / stop reads" />
        <Stat label="Mutant WSAF" value={fmtWsaf(call.mutant_wsaf)} title={NAIVE_FREQ_NOTE} />
        <Stat label="Targets" value={call.n_targets} />
      </div>

      {reason && (
        <div className="inspector-note">
          <strong>No call: </strong>
          {plainNoCallReason(reason)} <span className="mono" style={{ color: "var(--fg-3)" }}>({reason})</span>
        </div>
      )}

      {validation && (
        <div className={`inspector-note ${validation.verdict === "match" ? "" : "res-insp-mismatch"}`}>
          Positive control <strong>{validation.strain}</strong>: expected <span className="mono">{validation.expected}</span>, observed{" "}
          <span className="mono">{validation.observed}</span> · {validation.verdict.replace(/_/g, " ")}
        </div>
      )}

      <div>
        <div className="inspector-section-head">
          <span>Allele counts</span>
          <span className="mono" style={{ fontSize: 11, color: "var(--fg-3)" }}>
            sensitive {call.sensitive_aa}
          </span>
        </div>
        {alleles.length === 0 ? (
          <div className="inspector-note">No surviving reads.</div>
        ) : (
          <div className="res-sample-list">
            {alleles.map(([aa, reads]) => {
              const share = call.allele_freqs[aa] ?? 0;
              return (
                <div key={aa} className="res-sample-row">
                  <span className="mono" style={{ fontWeight: 700 }}>
                    {aa}
                    {aa === call.sensitive_aa ? " (sens)" : ""}
                  </span>
                  <span className="res-wsaf-bar" title={`${aa} share ${share.toFixed(3)}`}>
                    <span style={{ width: `${share * 100}%` }} />
                  </span>
                  <span className="mono" style={{ fontSize: 11, textAlign: "right" }}>
                    {share.toFixed(2)}
                  </span>
                  <span className="counts">{reads.toLocaleString()} reads</span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div>
        <div className="inspector-section-head">
          <span>Per-target breakdown</span>
        </div>
        {targets.length === 0 ? (
          <div className="inspector-note">No target evidence recorded.</div>
        ) : (
          <div className="inspector-calls-wrap">
            <table className="inspector-calls-table">
              <thead>
                <tr>
                  <th>Target</th>
                  <th>Reads by allele</th>
                  <th className="num">Total</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {targets.map((t) => (
                  <tr key={t.target}>
                    <td className="mono" style={{ fontSize: 11, wordBreak: "break-all" }}>
                      {t.target}
                    </td>
                    <td className="mono" style={{ fontSize: 11 }}>
                      {t.noCallReason ? (
                        <span title={plainNoCallReason(t.noCallReason)}>no call · {t.noCallReason.replace(/_/g, " ")}</span>
                      ) : (
                        Object.entries(t.reads)
                          .map(([aa, n]) => `${aa}:${n.toLocaleString()}`)
                          .join(" ")
                      )}
                    </td>
                    <td className="num">{t.totalReads.toLocaleString()}</td>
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

      {call.flags.length > 0 && (
        <div>
          <div className="inspector-section-head">
            <span>Flags</span>
          </div>
          <ul className="res-insp-flags">
            {call.flags.map((f) => {
              const label = plainFlag(f);
              return (
                <li key={f}>
                  {label}
                  {label.toLowerCase() !== f.toLowerCase() && <> <span className="mono">{f}</span></>}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {links}
    </InspectorShell>
  );
}

/** Compact resistance status for one sample (matrix row drill-down and `SampleInspector`). */
export function SampleResistanceCard({
  summary,
  heading,
  action,
  onSelectMarker,
  onSelectProfile,
}: {
  summary: SampleResistanceSummary | "loading";
  heading?: ReactNode;
  action?: ReactNode;
  onSelectMarker?: (gene: string, aaPosition: number) => void;
  onSelectProfile?: (profileId: string) => void;
}) {
  if (summary === "loading") {
    return (
      <div className="res-sample-card" aria-busy="true">
        <div className="inspector-section-head">
          <span>{heading ?? "Resistance"}</span>
          {action}
        </div>
        <div className="inspector-note">Projecting resistance calls…</div>
      </div>
    );
  }
  return (
    <div className="res-sample-card">
      <div className="inspector-section-head">
        <span>{heading ?? `Resistance (${summary.nKeyMarkers} key markers)`}</span>
        {action}
      </div>
      <div className="res-sample-card-genes">
        {summary.genes.map((g) => (
          <span key={g.gene} className="res-sample-card-gene">
            <span className="res-sample-card-gene-name">{g.gene}</span>
            {g.cells.map((c) => {
              const title = `${c.gene} ${c.call?.sensitive_aa ?? ""}${c.aaPosition}: ${c.call ? c.call.status : "not covered"}${
                c.call?.genotype && c.call.genotype !== "." ? ` (${c.call.genotype})` : ""
              }`;
              return (
                <GenotypeCell
                  key={c.key}
                  size="sm"
                  state={c.glyph.state}
                  glyph={c.glyph.glyph}
                  title={title}
                  onClick={onSelectMarker ? () => onSelectMarker(c.gene, c.aaPosition) : undefined}
                />
              );
            })}
          </span>
        ))}
        {summary.composites.map((p) => (
          <span key={p.profileId} className="res-sample-card-gene">
            <span className="res-sample-card-gene-name">{p.label}</span>
            <ProfileGenotypeCell
              size="sm"
              state={p.glyph.state === "confirmed" ? "CONFIRMED" : "POSSIBLE"}
              isWildTypeComposite={isWildTypeCompositeProfile(p.profileId, p.label)}
              title={`${p.label}: ${p.glyph.state}`}
              onClick={onSelectProfile ? () => onSelectProfile(p.profileId) : undefined}
            />
          </span>
        ))}
      </div>
      <div className="res-sample-card-foot">
        {summary.noCall} no-call · {summary.discordant} discordant
      </div>
    </div>
  );
}

export function SampleResistanceInspector(props: ResistanceInspectorProps & { selection: Extract<ResSelection, { kind: "sample" }> }) {
  const { selection, calls, bundle, displayMap, onSelect, onInspectSample } = props;
  const summary = useMemo(
    () => summarizeSampleResistance({ calls, profiles: bundle.sample_profiles, sample: selection.sample }),
    [calls, bundle.sample_profiles, selection.sample]
  );
  const allCalls = useMemo(
    () =>
      calls
        .filter((c) => c.sample === selection.sample && c.status !== "WT" && c.status !== "SYN" && c.status !== "NO_CALL")
        .sort((a, b) => a.gene.localeCompare(b.gene) || a.aa_position - b.aa_position),
    [calls, selection.sample]
  );
  const profiles = bundle.sample_profiles.filter((p) => p.sample === selection.sample);
  const name = shortSampleName(displayMap, selection.sample);
  const inCohort = props.cohort.samples.has(selection.sample);
  const profileSel = (id: string) => formatResSelection({ kind: "hap", id, focus: selection.sample });
  const pills: ReactNode[] = [];
  if (!inCohort) pills.push(<span key="cohort" className="pill">not in cohort</span>);

  return (
    <InspectorShell
      label={`Resistance profile ${name}`}
      title={<span className="mono">{name}</span>}
      badges={
        <>
          {pills}
          <button
            type="button"
            className="link-btn"
            style={{ fontSize: 11.5, whiteSpace: "nowrap" }}
            title={`Open ${name} in the Samples tab`}
            onClick={() => onInspectSample(selection.sample)}
          >
            Open in Samples <ExternalLink size={10} />
          </button>
        </>
      }
      positionLabel={props.positionLabel}
      onBack={props.onBack}
      backLabel={props.backLabel}
      onPrev={props.onPrev}
      onNext={props.onNext}
      onClose={props.onClose}
    >
      {summary ? (
        <SampleResistanceCard
          summary={summary}
          onSelectMarker={(gene, aaPosition) => onSelect(formatResSelection({ kind: "cell", sample: selection.sample, gene, aaPosition }))}
          onSelectProfile={(id) => onSelect(profileSel(id))}
        />
      ) : (
        <div className="inspector-note">No key-marker calls for this sample under the current settings.</div>
      )}

      <div>
        <div className="inspector-section-head">
          <span>Non-sensitive calls ({allCalls.length})</span>
        </div>
        {allCalls.length === 0 ? (
          <div className="inspector-note">Every genotyped codon in scope is wild type.</div>
        ) : (
          <div className="res-sample-list">
            {allCalls.map((c) => {
              const gl = genotypeOfCall(c);
              return (
                <div key={`${c.gene}:${c.aa_position}`} className="res-sample-row compact">
                  <span style={{ display: "inline-flex", alignItems: "baseline", gap: 8, minWidth: 0 }}>
                    <button
                      type="button"
                      className="link-btn mono"
                      style={{ textAlign: "left", whiteSpace: "nowrap" }}
                      onClick={() => onSelect(formatResSelection({ kind: "cell", sample: c.sample, gene: c.gene, aaPosition: c.aa_position }))}
                    >
                      {c.gene} {c.sensitive_aa}
                      {c.aa_position}
                    </button>
                    <span className="mono" style={{ fontSize: 10.5, color: "var(--fg-3)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {c.status} · {c.total_reads} reads
                    </span>
                  </span>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <span className="mono" style={{ fontSize: 11 }} title={NAIVE_FREQ_NOTE}>
                      {fmtWsaf(c.mutant_wsaf)}
                    </span>
                    <GenotypeCell size="sm" state={gl.state} glyph={gl.glyph} discordant={c.concordance === "discordant"} />
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {profiles.length > 0 && (
        <div>
          <div className="inspector-section-head">
            <span>Composite profiles</span>
          </div>
          <div className="res-sample-list">
            {profiles.map((p) => (
              <div key={p.profile_id} className="res-sample-row compact">
                <span style={{ display: "inline-flex", alignItems: "baseline", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
                  <button type="button" className="link-btn" style={{ textAlign: "left" }} onClick={() => onSelect(profileSel(p.profile_id))}>
                    {p.label}
                  </button>
                  <span className="mono" style={{ fontSize: 10.5, color: "var(--fg-3)" }}>
                    {p.state.toLowerCase()}
                    {p.missing_units.length > 0 ? ` · missing ${p.missing_units.join(", ")}` : ""}
                  </span>
                </span>
                <ProfileGenotypeCell size="sm" state={p.state} isWildTypeComposite={isWildTypeCompositeProfile(p.profile_id, p.label)} />
              </div>
            ))}
          </div>
        </div>
      )}
    </InspectorShell>
  );
}

/** `Resistance codons: crt 72–76, 97 ›` for targets covering curated codons. */
export function ResistanceCodonsLine({ codons, onOpenMarker }: { codons: readonly TargetCodon[]; onOpenMarker: (gene: string, aaPosition: number) => void }) {
  if (codons.length === 0) return null;
  const groups = codonRanges(codons);
  return (
    <div className="res-codons-line">
      <span>Resistance codons:</span>
      {groups.map((g, gi) => (
        <span key={g.gene}>
          <span className="mono">{g.gene}</span>{" "}
          {g.ranges.map((r, ri) => (
            <span key={r.label}>
              <button type="button" className="link-btn mono" title={`Open ${g.gene} ${r.start} in Resistance`} onClick={() => onOpenMarker(g.gene, r.start)}>
                {r.label}
              </button>
              {ri < g.ranges.length - 1 ? ", " : ""}
            </span>
          ))}
          {gi < groups.length - 1 ? "; " : ""}
        </span>
      ))}
      <span aria-hidden="true">›</span>
    </div>
  );
}
