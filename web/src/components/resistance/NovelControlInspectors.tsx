/**
 * Docked inspectors for the Novel & Controls sub-view:
 * - `NovelVariantInspector` (`rsel=novel:gene:pos:aa`): every carrying sample with share and reads.
 * - `ControlInspector` (`rsel=control:SAMPLE`): expected vs observed alleles and per-target counts.
 */
import { useMemo, type ReactNode } from "react";
import { ExternalLink, Users } from "lucide-react";
import { fmtPct } from "../../lib/resistance/format";
import { buildControlsView, buildNovelVariantRows, controlTargetLabel, novelKey } from "../../lib/resistance/novelControls";
import { formatResSelection, type ResSelection } from "../../lib/resistance/selection";
import { shortSampleName } from "../../lib/sampleNames";
import { InspectorShell } from "../ResistanceInspectors";
import { ControlCheckCell } from "./NovelControlsView";
import type { ResistanceInspectorProps } from "./types";

function Stat({ label, value, title }: { label: string; value: ReactNode; title?: string }) {
  return (
    <div className="inspector-stat" title={title}>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function positiveControlSet(bundle: ResistanceInspectorProps["bundle"], qcSamples: ResistanceInspectorProps["qcSamples"]): Set<string> {
  const out = new Set(bundle.control_validations.map((v) => v.sample));
  for (const s of qcSamples ?? []) if (s.role === "pos") out.add(s.sample);
  return out;
}

export function NovelVariantInspector(props: ResistanceInspectorProps & { selection: Extract<ResSelection, { kind: "novel" }> }) {
  const { selection, bundle, cohort, settings, displayMap, qcSamples, onBrushSamples, onInspectSample, onJumpToLocus } = props;
  const positives = useMemo(() => positiveControlSet(bundle, qcSamples), [bundle, qcSamples]);
  const key = novelKey(selection.gene, selection.aaPosition, selection.aa);
  const controlRoles = useMemo(() => {
    const out = new Map<string, "pos" | "neg">();
    for (const s of qcSamples ?? []) if (s.role === "pos" || s.role === "neg") out.set(s.sample, s.role);
    return out;
  }, [qcSamples]);
  // Grouped multi-codon deletions (`aa = "-<end>"`) only exist after `buildNovelVariantRows` groups
  // the gene's per-codon calls, so build every row for the gene and pick ours by key.
  const row = useMemo(
    () =>
      buildNovelVariantRows(
        bundle.novel_variants.filter((v) => v.gene === selection.gene),
        {
          cohort: cohort.samples,
          positiveControls: positives,
          categories: settings.categories,
          minReads: settings.minReads,
          minSharePct: settings.minSharePct,
          showLowSupport: true,
        }
      ).find((r) => r.key === key),
    [bundle.novel_variants, selection, cohort.samples, positives, settings.categories, settings.minReads, settings.minSharePct, key]
  );
  // Carriers outside the cohort (controls, QC-excluded samples), shown separately and never counted.
  const outside = useMemo(() => {
    const positions = new Set(row?.positions ?? [selection.aaPosition]);
    const matches = (aa: string, pos: number) =>
      row?.isDeletion ? aa === "-" && positions.has(pos) : pos === selection.aaPosition && aa === selection.aa;
    return bundle.novel_variants.filter((v) => v.gene === selection.gene && matches(v.aa, v.aa_position) && !cohort.samples.has(v.sample));
  }, [bundle.novel_variants, selection, cohort.samples, row]);
  const title = `${selection.gene} ${row?.change ?? `${selection.aaPosition}${selection.aa}`}`;

  if (!row) {
    return (
      <InspectorShell
        label={`Novel variant ${title}`}
        title={<span className="mono">{title}</span>}
        onBack={props.onBack}
        backLabel={props.backLabel}
        onClose={props.onClose}
      >
        <div className="inspector-note">
          This variant has no cohort carriers under the current calling profile, categories or cohort scope.
        </div>
      </InspectorShell>
    );
  }
  const targets = [...new Set(row.carriers.flatMap((c) => c.targets))].sort();

  return (
    <InspectorShell
      label={`Novel variant ${title}`}
      title={<span className="mono">{title}</span>}
      badges={
        <>
          <span className="res-effect" data-effect={row.effect}>
            {row.effect.replace("_", " ")}
          </span>
          {row.inK13Propeller && <span className="pill brand">k13 propeller</span>}
          {row.endPosition !== undefined && (
            <span className="pill" title={`In-frame deletion of codons ${row.aaPosition}–${row.endPosition}`}>
              {row.endPosition - row.aaPosition + 1} codons
            </span>
          )}
          {row.inControls && (
            <span className="pill" title="Also seen in a positive control: often a strain marker or an artefact">
              In controls
            </span>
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
        <Stat label="Samples" value={row.samples} title="Cohort carriers" />
        <Stat label="Max share" value={fmtPct(row.maxShare)} />
        <Stat label="Total reads" value={row.totalReads.toLocaleString()} />
        <Stat label="Flags" value={row.flags.length ? row.flags.join(", ") : "none"} />
      </div>

      {targets.length > 0 && (
        <div>
          <div className="inspector-section-head">
            <span>Targets</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            {targets.map((t) => (
              <button key={t} type="button" className="link-btn mono" style={{ fontSize: 11, textAlign: "left", wordBreak: "break-all" }} onClick={() => onJumpToLocus(t)}>
                {t} <ExternalLink size={10} />
              </button>
            ))}
          </div>
        </div>
      )}

      <div>
        <div className="inspector-section-head">
          <span>Carriers by share ({row.carriers.length})</span>
          <button type="button" className="btn sm" onClick={() => onBrushSamples(row.carriers.map((c) => c.sample), "push")} title="Brush these samples on every tab">
            <Users size={12} /> Brush {row.carriers.length}
          </button>
        </div>
        <div className="res-sample-list">
          {row.carriers.map((c) => (
            <div key={c.sample} className="res-sample-row">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, minWidth: 0 }}>
                <button
                  type="button"
                  className="link-btn mono"
                  style={{ textAlign: "left", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  title={`Inspect ${c.sample} in Samples`}
                  onClick={() => onInspectSample(c.sample)}
                >
                  {shortSampleName(displayMap, c.sample)}
                </button>
                {controlRoles.has(c.sample) && (
                  <span className="pill warn" title={controlRoles.get(c.sample) === "pos" ? "Positive control" : "Negative control"}>
                    Control
                  </span>
                )}
              </span>
              <span className="res-wsaf-bar" title={`Share ${c.share.toFixed(3)}`}>
                <span style={{ width: `${c.share * 100}%` }} />
              </span>
              <span className="mono" style={{ fontSize: 11, textAlign: "right" }}>
                {c.share.toFixed(2)}
              </span>
              <span className="counts">
                {c.reads} reads{c.targets.length > 1 ? ` · ${c.targets.length} targets` : ""}
                {c.flags.length > 0 ? ` · ${c.flags.join(", ")}` : ""}
              </span>
            </div>
          ))}
        </div>
      </div>

      {outside.length > 0 && (
        <div>
          <div className="inspector-section-head">
            <span>Outside the cohort ({new Set(outside.map((v) => v.sample)).size})</span>
          </div>
          <div className="inspector-note">
            {[...new Set(outside.map((v) => v.sample))]
              .map(
                (s) =>
                  `${shortSampleName(displayMap, s)}${
                    controlRoles.get(s) === "neg" ? " (negative control)" : positives.has(s) ? " (positive control)" : ""
                  }`
              )
              .join(", ")}
          </div>
        </div>
      )}
    </InspectorShell>
  );
}

export function ControlInspector(props: ResistanceInspectorProps & { selection: Extract<ResSelection, { kind: "control" }> }) {
  const { selection, bundle, run, displayMap, onSelect, onInspectSample } = props;
  const sample = selection.sample;
  const { qcSamples } = props;
  const view = useMemo(() => {
    // Without QC rows, infer the role from the bundle's own control evidence.
    const qc = qcSamples?.find((s) => s.sample === sample);
    const role = qc?.role ?? (bundle.negative_control_leaks.some((l) => l.sample === sample) ? "neg" : "pos");
    return buildControlsView({
      qcSamples: [{ sample, role, strain: qc?.strain }],
      sampleMeta: run.sampleMeta,
      validations: bundle.control_validations,
      leaks: bundle.negative_control_leaks,
      calls: bundle.calls,
    });
  }, [qcSamples, bundle, run.sampleMeta, sample]);
  const callsByKey = useMemo(
    () => new Map(bundle.calls.filter((c) => c.sample === sample).map((c) => [`${c.gene}:${c.aa_position}`, c])),
    [bundle.calls, sample]
  );
  const pos = view.positives[0];
  const neg = view.negatives[0];
  const name = shortSampleName(displayMap, sample);
  const shell = (badges: ReactNode, children: ReactNode) => (
    <InspectorShell
      label={`Control ${sample}`}
      title={<span className="mono">{name}</span>}
      badges={badges}
      positionLabel={props.positionLabel}
      onBack={props.onBack}
      backLabel={props.backLabel}
      onPrev={props.onPrev}
      onNext={props.onNext}
      onClose={props.onClose}
    >
      {children}
      <div>
        <button type="button" className="link-btn" onClick={() => onInspectSample(sample)}>
          Inspect sample <ExternalLink size={10} />
        </button>
      </div>
    </InspectorShell>
  );

  if (neg) {
    return shell(
      <>
        <span className="pill">Negative control</span>
        <span className={`pill ${neg.verdict === "leak" ? "err" : "ok"}`}>{neg.verdictText}</span>
      </>,
      neg.leaks.length === 0 ? (
        <div className="inspector-note">No surviving reads at any resistance codon under the active calling profile.</div>
      ) : (
        <div className="inspector-calls-wrap">
          <table className="inspector-calls-table">
            <thead>
              <tr>
                <th>Codon</th>
                <th>Observed</th>
                <th className="num">Reads</th>
                <th>Per target</th>
              </tr>
            </thead>
            <tbody>
              {neg.leaks.map((l) => {
                const c = callsByKey.get(`${l.gene}:${l.aa_position}`);
                return (
                  <tr key={`${l.gene}:${l.aa_position}`}>
                    <td className="mono">
                      {l.gene} {l.aa_position}
                    </td>
                    <td className="mono">{l.genotype}</td>
                    <td className="num">{l.total_reads}</td>
                    <td className="mono" style={{ fontSize: 11, wordBreak: "break-all" }}>
                      {c?.target_breakdown && c.target_breakdown !== "." ? c.target_breakdown : c?.aa_counts ?? ""}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )
    );
  }

  if (!pos) {
    return shell(null, <div className="inspector-note">{sample} isn't a control in this run.</div>);
  }

  const counts = {
    match: pos.checks.filter((c) => c.verdict === "match").length,
    mismatch: pos.mismatches.length,
    mixed: pos.checks.filter((c) => c.verdict === "unexpected_mixed").length,
  };
  const pill = pos.verdict === "match" ? "ok" : pos.verdict === "no_call" ? "warn" : pos.verdict === "unknown_strain" ? "" : "err";
  return shell(
    <>
      <span className="pill">Positive control</span>
      {pos.isMixture && <span className="pill brand">Mixture</span>}
      {pos.strain && <span className="pill brand">{pos.strain}</span>}
      <span className={`pill ${pos.isMixture && pos.verdict === "unknown_strain" ? "" : pill}`}>
        {pos.isMixture && pos.verdict === "unknown_strain" ? "Observed only" : pos.verdictText}
      </span>
    </>,
    <>
      {pos.strainKnown ? (
        <div className="inspector-summary-strip">
          <Stat label="Checked" value={pos.checks.length} />
          <Stat label="Match" value={counts.match} />
          <Stat label="Mismatch" value={counts.mismatch} />
          <Stat label="Unexpected mixed" value={counts.mixed} />
          <Stat label="No call" value={pos.noCalls} />
        </div>
      ) : pos.isMixture ? (
        <div className="inspector-note">{pos.strainNote ?? "Polyclonal mixture control."} Observed calls only.</div>
      ) : (
        <div className="inspector-note">
          {pos.strain ? `${pos.strain} has no curated expected genotype.` : "Strain unknown."} Set the strain in the sample sheet (3D7, NF54, Dd2, W2, HB3,
          7G8, K1, V1/S, GB4 or FCR3) to validate this control. Observed calls only.
        </div>
      )}
      <div className="inspector-calls-wrap">
        <table className="inspector-calls-table">
          <thead>
            <tr>
              <th>Target</th>
              <th>Cell</th>
              {pos.strainKnown && <th>Expected</th>}
              <th>Observed</th>
              <th className="num">Reads</th>
              <th>Per target</th>
            </tr>
          </thead>
          <tbody>
            {pos.checks.map((chk) => {
              const c = chk.kind === "marker" ? callsByKey.get(chk.targetKey) : undefined;
              const bad = chk.verdict === "mismatch" || chk.verdict === "unexpected_mixed";
              const [gene, p] = chk.targetKey.split(":");
              return (
                <tr key={chk.targetKey}>
                  <td className="mono">
                    {c ? (
                      <button
                        type="button"
                        className="link-btn mono"
                        onClick={() => onSelect(formatResSelection({ kind: "cell", sample, gene: gene!, aaPosition: Number(p) }))}
                      >
                        {controlTargetLabel(chk.targetKey)}
                      </button>
                    ) : (
                      controlTargetLabel(chk.targetKey)
                    )}
                  </td>
                  <td>
                    <ControlCheckCell check={chk} />
                  </td>
                  {pos.strainKnown && <td className="mono">{chk.expected}</td>}
                  <td>
                    <span className="mono">{chk.observed === "." ? "no call" : chk.observed}</span>
                    {bad && (
                      <span className="pill err" style={{ marginLeft: 6 }}>
                        {chk.verdict === "mismatch" ? "Mismatch" : "Unexpected mixed"}
                      </span>
                    )}
                  </td>
                  <td className="num">{chk.totalReads}</td>
                  <td className="mono" style={{ fontSize: 11, wordBreak: "break-all", color: "var(--fg-2)" }}>
                    {c ? (c.target_breakdown && c.target_breakdown !== "." ? c.target_breakdown : c.aa_counts) : ""}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
