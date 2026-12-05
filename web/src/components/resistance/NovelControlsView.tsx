/**
 * Novel (`rv=novel`) and Controls (`rv=controls`) sub-views, chosen by `novelMode`.
 *
 * - Novel variants: `bundle.novel_variants` (already filtered by the calling profile in Rust),
 *   scoped to the active categories and cohort by `buildNovelVariantRows`. Rows select `novel:`.
 * - Controls: positive controls vs curated strain genotypes and negative-control leaks from
 *   `buildControlsView`. Rows select `control:SAMPLE`. Controls never enter prevalence denominators.
 */
import { Fragment, useEffect, useMemo, useState } from "react";
import { fmtPct } from "../../lib/resistance/format";
import {
  buildControlsView,
  buildNovelVariantRows,
  CONTROL_KEY_COLUMNS,
  controlCheckCells,
  controlTargetLabel,
  NOVEL_MIN_MAX_SHARE,
  NOVEL_MIN_SAMPLES,
  type ControlCheck,
  type NegativeControlRow,
  type PositiveControlRow,
  type PositiveControlVerdict,
} from "../../lib/resistance/novelControls";
import { formatResSelection } from "../../lib/resistance/selection";
import { shortSampleName } from "../../lib/sampleNames";
import { GenotypeCell } from "../GenotypeCell";
import type { ResistanceViewProps } from "./types";

const VERDICT_PILL: Record<PositiveControlVerdict, string> = {
  match: "ok",
  mismatch: "err",
  unexpected_mixed: "err",
  no_call: "warn",
  unknown_strain: "",
};

/** Observed cell with its expected-genotype ghost underneath. */
export function ControlCheckCell({ check }: { check: ControlCheck | undefined }) {
  if (!check) return <span style={{ color: "var(--fg-3)" }}>—</span>;
  const cells = controlCheckCells(check);
  const label = controlTargetLabel(check.targetKey);
  const tip = `${label}: observed ${check.observed === "." ? "no call" : check.observed}${
    check.expected !== null ? ` · expected ${check.expected}` : ""
  } · ${check.totalReads} reads`;
  return (
    <span className="res-ctrl-cell">
      <GenotypeCell state={cells.observed.state} glyph={cells.observed.glyph} mismatch={cells.mismatch} size="sm" title={tip} />
      {cells.expected && <GenotypeCell state={cells.expected.state} glyph={cells.expected.glyph} expected size="sm" title={`Expected ${check.expected}`} />}
    </span>
  );
}

function NovelTable(props: ResistanceViewProps) {
  const { bundle, cohort, settings, gene, query, qcSamples, displayMap, selection, onSelect, onVisibleSelectionsChange, onPatchView, onClearFilters, hasControlsDefined } =
    props;
  const [showLowSupport, setShowLowSupport] = useState(false);
  const positiveControls = useMemo(() => new Set(qcSamples.filter((s) => s.role === "pos").map((s) => s.sample)), [qcSamples]);
  const rows = useMemo(
    () =>
      buildNovelVariantRows(bundle.novel_variants, {
        cohort: cohort.samples,
        positiveControls,
        categories: settings.categories,
        minReads: settings.minReads,
        minSharePct: settings.minSharePct,
        showLowSupport,
        gene,
        query,
      }),
    [bundle.novel_variants, cohort.samples, positiveControls, settings.categories, settings.minReads, settings.minSharePct, showLowSupport, gene, query]
  );
  const visible = useMemo(
    () => rows.map((r) => formatResSelection({ kind: "novel", gene: r.gene, aaPosition: r.aaPosition, aa: r.aa })),
    [rows]
  );
  useEffect(() => {
    onVisibleSelectionsChange?.(visible);
  }, [visible, onVisibleSelectionsChange]);
  const filtered = gene !== "all" || query.trim().length > 0;
  const clearFilters = () => (onClearFilters ? onClearFilters() : onPatchView({ resGene: "all", resQuery: "" }, "push"));
  const csp = !settings.categories.includes("vaccine_antigen");

  return (
    <>
      <div className="res-subbar">
        <span style={{ color: "var(--fg-2)" }}>
          {rows.length} {rows.length === 1 ? "variant" : "variants"} · nonsyn, stop, frameshift, codon indel
          {csp ? " · csp excluded (vaccine antigen)" : ""}
        </span>
        <label className="res-check" title={`By default a variant needs ≥${NOVEL_MIN_SAMPLES} cohort samples or a max share ≥${NOVEL_MIN_MAX_SHARE * 100}%`}>
          <input type="checkbox" checked={showLowSupport} onChange={(e) => setShowLowSupport(e.target.checked)} /> Show low-support singletons
        </label>
      </div>
      <div className="table-wrap fill">
        <table className="data-table compact" aria-label="Novel coding variants">
          <thead>
            <tr>
              <th>Gene</th>
              <th>Change</th>
              <th>Effect</th>
              <th className="num" title="Cohort samples carrying the variant">
                Samples
              </th>
              <th className="num">Max share</th>
              <th className="num">Total reads</th>
              <th title="Also seen in a positive control: often a strain marker or an artefact">In controls</th>
              <th>Flags seen</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr className="res-inline-empty">
                <td colSpan={8}>
                  {filtered ? (
                    <>
                      No novel variants match the active filter.{" "}
                      <button type="button" className="link-btn" onClick={clearFilters}>
                        Clear filters
                      </button>
                    </>
                  ) : (
                    "No novel coding variants pass the calling profile in this scope."
                  )}
                  {!showLowSupport && (
                    <>
                      {" "}
                      <button type="button" className="link-btn" onClick={() => setShowLowSupport(true)}>
                        Show low-support singletons
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ) : (
              rows.map((r, i) => {
                const sel = visible[i]!;
                const isSelected = selection === sel;
                return (
                  <tr
                    key={r.key}
                    className={`clickable ${isSelected ? "row-selected" : ""}`}
                    aria-selected={isSelected}
                    onClick={() => onSelect(isSelected ? null : sel)}
                    title={r.carriers.map((c) => shortSampleName(displayMap, c.sample)).join(", ")}
                  >
                    <td>
                      <span className="mono" style={{ fontWeight: 600 }}>
                        {r.gene}
                      </span>
                      {r.inK13Propeller && (
                        <span className="pill brand" style={{ marginLeft: 6 }} title="k13 propeller domain (codons 440–680)">
                          propeller
                        </span>
                      )}
                    </td>
                    <td className="mono">
                      {r.change}
                      {r.endPosition !== undefined && (
                        <span
                          className="pill"
                          style={{ marginLeft: 6, fontFamily: "var(--f-sans)" }}
                          title={`In-frame deletion of codons ${r.aaPosition}–${r.endPosition} (${r.endPosition - r.aaPosition + 1} codons)`}
                        >
                          {r.endPosition - r.aaPosition + 1} codons
                        </span>
                      )}
                    </td>
                    <td>
                      <span className="res-effect" data-effect={r.effect}>
                        {r.effect.replace("_", " ")}
                      </span>
                    </td>
                    <td className="num">{r.samples}</td>
                    <td className="num">{fmtPct(r.maxShare)}</td>
                    <td className="num">{r.totalReads.toLocaleString()}</td>
                    <td>
                      {r.inControls ? (
                        <span title="Also seen in a positive control">✓</span>
                      ) : hasControlsDefined === false ? (
                        <span style={{ color: "var(--fg-3)", fontSize: 11 }} title="No controls defined in this run">
                          No controls
                        </span>
                      ) : null}
                    </td>
                    <td className="mono" style={{ fontSize: 11, color: "var(--fg-2)" }}>
                      {r.flags.join(", ")}
                      {r.lowSupport && <span className="pill" style={{ marginLeft: r.flags.length ? 6 : 0 }}>low support</span>}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

function ControlsTable(props: ResistanceViewProps) {
  const { bundle, qcSamples, sampleMeta, displayMap, selection, onSelect, onVisibleSelectionsChange, onAssignControls } = props;
  const view = useMemo(
    () =>
      buildControlsView({
        qcSamples,
        sampleMeta,
        validations: bundle.control_validations,
        leaks: bundle.negative_control_leaks,
        calls: bundle.calls,
      }),
    [qcSamples, sampleMeta, bundle.control_validations, bundle.negative_control_leaks, bundle.calls]
  );
  const visible = useMemo(
    () => [...view.positives, ...view.negatives].map((r) => formatResSelection({ kind: "control", sample: r.sample })),
    [view]
  );
  useEffect(() => {
    onVisibleSelectionsChange?.(visible);
  }, [visible, onVisibleSelectionsChange]);

  const colCount = 4 + CONTROL_KEY_COLUMNS.length;
  const rowProps = (sample: string) => {
    const sel = formatResSelection({ kind: "control", sample });
    const isSelected = selection === sel;
    return {
      className: `clickable ${isSelected ? "row-selected" : ""}`,
      "aria-selected": isSelected,
      onClick: () => onSelect(isSelected ? null : sel),
    };
  };
  const sampleCell = (sample: string) => (
    <td className="mono" title={sample} style={{ maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
      {shortSampleName(displayMap, sample)}
    </td>
  );

  const posRow = (p: PositiveControlRow) => {
    const byKey = new Map(p.checks.map((c) => [c.targetKey, c]));
    return (
      <tr key={`p:${p.sample}`} {...rowProps(p.sample)}>
        {sampleCell(p.sample)}
        <td>Positive</td>
        <td>
          {p.isMixture ? (
            <span title={p.strainNote}>
              <span className="pill brand">Mixture</span>
              {p.strain && (
                <span className="mono" style={{ marginLeft: 6 }}>
                  {p.strain}
                </span>
              )}
            </span>
          ) : (
            p.strain ?? <span style={{ color: "var(--fg-3)" }}>—</span>
          )}
        </td>
        <td>
          <span className={`pill ${p.isMixture && p.verdict === "unknown_strain" ? "" : VERDICT_PILL[p.verdict]}`} title={p.isMixture ? p.strainNote : p.verdictText}>
            {p.isMixture && p.verdict === "unknown_strain" ? "Mixture — observed only" : p.verdictText}
          </span>
        </td>
        {CONTROL_KEY_COLUMNS.map((k) => (
          <td key={k} className="res-ctrl-td">
            <ControlCheckCell check={byKey.get(k)} />
          </td>
        ))}
      </tr>
    );
  };
  const negRow = (n: NegativeControlRow) => {
    const leakAt = new Map(n.leaks.map((l) => [`${l.gene}:${l.aa_position}`, l]));
    return (
      <tr key={`n:${n.sample}`} {...rowProps(n.sample)}>
        {sampleCell(n.sample)}
        <td>Negative</td>
        <td />
        <td>
          <span className={`pill ${n.verdict === "leak" ? "err" : "ok"}`}>{n.verdictText}</span>
        </td>
        {CONTROL_KEY_COLUMNS.map((k) => {
          const l = leakAt.get(k);
          return (
            <td key={k} className="res-ctrl-td">
              {l ? <GenotypeCell state="mut" glyph={l.genotype} mismatch size="sm" title={`${controlTargetLabel(k)}: ${l.total_reads} reads (${l.genotype})`} /> : null}
            </td>
          );
        })}
      </tr>
    );
  };

  if (view.summary.posTotal === 0 && view.summary.negTotal === 0) {
    return (
      <div className="res-empty-card">
        <strong>No controls in this run</strong>
        <span>Assign positive controls (with a strain) and negative controls to validate calls against expected genotypes and check for contamination.</span>
        {onAssignControls && (
          <button type="button" className="btn sm primary" onClick={() => onAssignControls()}>
            Assign controls…
          </button>
        )}
      </div>
    );
  }

  return (
    <>
      <div className="res-subbar">
        <span style={{ color: "var(--fg-2)" }}>
          {view.summary.posChecked > 0
            ? `${view.summary.posOk}/${view.summary.posChecked} positive controls match${view.summary.posObserved > 0 ? ` (+${view.summary.posObserved} observed only)` : ""}`
            : view.summary.posObserved > 0
              ? `${view.summary.posObserved} positive control${view.summary.posObserved === 1 ? "" : "s"} (observed only — mixture)`
              : "0 positive controls"}{" "}
          · {view.summary.negOk}/{view.summary.negTotal} negative controls clean · Controls never enter prevalence denominators.
        </span>
      </div>
      <div className="table-wrap fill">
        <table className="data-table compact res-controls-table" aria-label="Control validation">
          <thead>
            <tr>
              <th>Sample</th>
              <th>Role</th>
              <th>Strain</th>
              <th>Verdict</th>
              {CONTROL_KEY_COLUMNS.map((k) => (
                <th key={k} className="res-ctrl-th" title={k.includes(":") ? undefined : "Phased haplotype window"}>
                  {controlTargetLabel(k)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[
                ["Positive controls", view.positives.map(posRow)] as const,
                ["Negative controls", view.negatives.map(negRow)] as const,
              ].map(([label, rows]) =>
                rows.length === 0 ? null : (
                  <Fragment key={label}>
                    <tr className="gene-row">
                      <td colSpan={colCount}>
                        {label} ({rows.length})
                      </td>
                    </tr>
                    {rows}
                  </Fragment>
                )
              )}
          </tbody>
        </table>
      </div>
    </>
  );
}

/** Novel coding variants (`rv=novel`). */
export function NovelView(props: ResistanceViewProps) {
  return (
    <div className="res-overview">
      <NovelTable {...props} />
    </div>
  );
}

/** Positive / negative control validation (`rv=controls`). */
export function ControlsView(props: ResistanceViewProps) {
  return (
    <div className="res-overview">
      <ControlsTable {...props} />
    </div>
  );
}

/** Renders the Novel or Controls view for `props.novelMode`. */
export function NovelControlsView(props: ResistanceViewProps) {
  return props.novelMode === "controls" ? <ControlsView {...props} /> : <NovelView {...props} />;
}
