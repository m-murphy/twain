/**
 * Overview & Prevalence (`rv=overview`): drug-class summary cards and the per-allele prevalence
 * table (stacked Pure / Mixed / Other / WT bars with Wilson CI whiskers, all-WT collapse, and
 * small-multiple columns per `Group by` stratum).
 */
import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import {
  buildDrugClassCards,
  buildPrevalenceTable,
  computeGroupedPrevalence,
  prevalenceRowLabel,
  type AllelePrevalence,
  type DrugClassCardLine,
  type PrevalenceGroup,
} from "../../lib/resistance/aggregate";
import { fmtCi, fmtPct, fmtWsaf, NAIVE_FREQ_NOTE } from "../../lib/resistance/format";
import { formatResSelection } from "../../lib/resistance/selection";
import type { MixedConvention } from "../../lib/resistanceProfiles";
import type { ResistanceViewProps } from "./types";

const CONVENTION_LABEL: Record<MixedConvention, string> = {
  carrier: "Carrier prevalence (pure + mixed) / genotyped",
  pure_only: "Pure-only prevalence / genotyped",
  exclude_mixed: "Prevalence excluding mixed infections (pure / single-allele samples)",
};

const TIER_LABEL: Record<string, string> = {
  who_validated: "WHO validated",
  who_candidate: "WHO candidate",
  associated: "Associated",
  benign: "Benign",
  exploratory: "Exploratory",
};

type SortKey = "marker" | "prevalence" | "genotyped" | "meanWsaf";

export function TierBadge({ tier }: { tier: string | null }) {
  const t = tier ?? "unlisted";
  return (
    <span className="tier-badge" data-tier={t}>
      {TIER_LABEL[t] ?? "Unlisted"}
    </span>
  );
}

/** Stacked Pure / Mixed / Other / WT bar with the convention's Wilson CI whisker. */
export function PrevalenceBar({ row, small = false }: { row: AllelePrevalence; small?: boolean }) {
  const n = row.nGenotyped;
  const w = (k: number) => (n > 0 ? `${(k / n) * 100}%` : "0%");
  const tip =
    n > 0
      ? `Pure ${row.pure} · Mixed ${row.mixed} · Other allele ${row.other} · WT ${row.wt} (incl. SYN) · Genotyped ${n} · ${row.k}/${row.n}`
      : "Not genotyped in cohort";
  return (
    <span className={`prev-bar ${small ? "sm" : ""}`} title={tip} aria-hidden="true">
      {row.alleleRole === "sensitive" ? (
        <>
          <span className="pure" style={{ width: w(row.pure) }} />
          <span className="mixed" style={{ width: w(row.mixed) }} />
        </>
      ) : (
        <>
          <span className="pure" style={{ width: w(row.pure) }} />
          <span className="mixed" style={{ width: w(row.mixed) }} />
          <span className="other" style={{ width: w(row.other) }} />
        </>
      )}
      {row.ci && n > 0 && <span className="prev-ci" style={{ left: `${row.ci[0] * 100}%`, width: `${(row.ci[1] - row.ci[0]) * 100}%` }} />}
    </span>
  );
}

function rowTitle(r: AllelePrevalence): string {
  if (r.alleleRole === "sensitive") {
    const drugs = r.direction ? ` (${r.direction.replace(/_/g, " ")})` : "";
    return `${r.sensitiveAa}${r.aaPosition}, sensitive allele${drugs}`;
  }
  return `${r.sensitiveAa}${r.aaPosition}${r.allele}`;
}

function CardLine({ line, onClick }: { line: DrugClassCardLine; onClick: () => void }) {
  const isRange = line.kind === "profile" && line.upper !== undefined && line.upper !== line.value;
  return (
    <button type="button" className="res-card-line" onClick={onClick} title={`n = ${line.n}`}>
      <span>{line.label}</span>
      <span className="val">
        {fmtPct(line.value)}
        {isRange ? (
          <span className="ci" title="Phasing range: Confirmed % to (Confirmed + Possible) %">
            {" "}
            ({fmtPct(line.value)}–{fmtPct(line.upper)})
          </span>
        ) : (
          line.ci && <span className="ci"> {fmtCi(line.ci)}</span>
        )}
      </span>
    </button>
  );
}

export function OverviewView(props: ResistanceViewProps) {
  const { bundle, calls, settings, cohort, prevalence, profilePrevalence, sampleMeta, gene, query, groupBy, expandWt, prefs, selection, onSelect, onPatchView } =
    props;
  const [sortKey, setSortKey] = useState<SortKey>("marker");
  const [desc, setDesc] = useState(false);

  const cards = useMemo(
    () =>
      buildDrugClassCards(prevalence, profilePrevalence, {
        phasedWindows: bundle.phased_windows,
        cohort: cohort.samples,
        convention: settings.mixedConvention,
      }),
    [prevalence, profilePrevalence, bundle.phased_windows, cohort.samples, settings.mixedConvention]
  );

  const groups: PrevalenceGroup[] = useMemo(() => {
    if (!groupBy) return [];
    return computeGroupedPrevalence(calls, {
      cohort: cohort.samples,
      convention: settings.mixedConvention,
      categories: settings.categories,
      groupBy,
      sampleMeta,
    }).groups;
  }, [calls, cohort.samples, settings.mixedConvention, settings.categories, groupBy, sampleMeta]);

  const sorted = useMemo(() => {
    if (sortKey === "marker") return prevalence;
    const val = (r: AllelePrevalence) => (sortKey === "prevalence" ? r.prevalence ?? -1 : sortKey === "genotyped" ? r.nGenotyped : r.meanWsaf ?? -1);
    // Sort within each gene so gene grouping stays intact.
    const geneOrder = new Map<string, number>();
    prevalence.forEach((r) => geneOrder.has(r.gene) || geneOrder.set(r.gene, geneOrder.size));
    return [...prevalence].sort((a, b) => geneOrder.get(a.gene)! - geneOrder.get(b.gene)! || (desc ? val(b) - val(a) : val(a) - val(b)));
  }, [prevalence, sortKey, desc]);

  const items = useMemo(
    () => buildPrevalenceTable(sorted, { gene, query, expandWt, discordantOnly: props.discordantOnly }),
    [sorted, gene, query, expandWt, props.discordantOnly]
  );

  const visibleSelections = useMemo(
    () =>
      items.flatMap((i) =>
        i.type === "allele" ? [formatResSelection({ kind: "marker", gene: i.row.gene, aaPosition: i.row.aaPosition, allele: i.row.allele })] : []
      ),
    [items]
  );
  const { onVisibleSelectionsChange } = props;
  useEffect(() => onVisibleSelectionsChange?.(visibleSelections), [visibleSelections, onVisibleSelectionsChange]);

  const selectLine = (line: DrugClassCardLine) => {
    if (line.kind === "profile") {
      onSelect(`hap:${line.key}`);
      props.onSwitchView("haplotypes");
      onPatchView({ resHapMode: "multi" }, "replace");
    } else if (line.kind === "window") {
      onSelect(`hap:${line.key}`);
      props.onSwitchView("haplotypes");
      onPatchView({ resHapMode: "within" }, "replace");
    } else {
      const [g, pos, allele] = line.key.split(":");
      onSelect(formatResSelection({ kind: "marker", gene: g!, aaPosition: Number(pos), allele: allele ?? null }));
    }
  };

  const toggleSort = (k: SortKey) => {
    if (sortKey === k) setDesc((d) => !d);
    else {
      setSortKey(k);
      setDesc(k !== "marker");
    }
  };
  const sortIcon = (k: SortKey) => (
    <span className={`sort-slot ${sortKey === k ? "on" : ""}`} aria-hidden="true">
      {sortKey === k ? (desc ? "↓" : "↑") : "↕"}
    </span>
  );

  const o = prefs.overview;
  const grouped = groups.length > 0;
  const extraCols =
    (grouped ? groups.length * 2 : 5) + (o.meanWsaf && !grouped ? 1 : 0) + (o.monoclonal && !grouped ? 1 : 0) +
    (o.medianDepth ? 1 : 0) + (o.noCall ? 1 : 0) + (o.uncallable ? 1 : 0) + (o.discordant ? 1 : 0) + (o.targets ? 1 : 0);
  const colCount = 3 + extraCols;

  return (
    <div className="res-overview">
      {cards.length > 0 && (
        <div className="res-cards" aria-label="Drug-class summary">
          {cards.map((c) => (
            <section key={c.group} className="res-card" aria-label={c.label}>
              <div className="res-card-title">{c.label}</div>
              {c.lines.length === 0 ? (
                <span style={{ fontSize: 12, color: "var(--fg-3)" }}>No curated headline markers in scope</span>
              ) : (
                c.lines.map((l) => <CardLine key={l.key} line={l} onClick={() => selectLine(l)} />)
              )}
              {c.footnote && <div className="res-card-foot">{c.footnote}</div>}
            </section>
          ))}
        </div>
      )}

      <div className="table-wrap fill">
        <table className="data-table compact res-prev-table" aria-label="Per-allele prevalence">
          <thead>
            <tr>
              <th style={{ minWidth: 170 }}>
                <button type="button" className="th-btn" onClick={() => toggleSort("marker")}>
                  Marker {sortIcon("marker")}
                </button>
              </th>
              <th>Tier</th>
              {grouped ? (
                groups.map((g) => (
                  <th key={g.value} colSpan={2} title={`${g.value}: ${g.n} cohort samples`}>
                    {g.value}
                    <span className="th-sub">n = {g.n}</span>
                  </th>
                ))
              ) : (
                <>
                  <th style={{ minWidth: 250 }} title={CONVENTION_LABEL[settings.mixedConvention]}>
                    <button type="button" className="th-btn" onClick={() => toggleSort("prevalence")}>
                      Prevalence {sortIcon("prevalence")}
                    </button>
                    <span className="th-sub">{CONVENTION_LABEL[settings.mixedConvention]} · Wilson 95% CI</span>
                  </th>
                  <th className="num">
                    <button type="button" className="th-btn" onClick={() => toggleSort("genotyped")}>
                      Genotyped {sortIcon("genotyped")}
                    </button>
                  </th>
                  <th className="num">Pure</th>
                  <th className="num">Mixed</th>
                  <th className="num" title="Genotyped samples carrying a different non-sensitive allele at this codon">
                    Other
                  </th>
                  <th className="num" title="Wild type, including synonymous (SYN) calls">
                    WT
                  </th>
                </>
              )}
              {o.meanWsaf && !grouped && (
                <th className="num" title={NAIVE_FREQ_NOTE}>
                  <button type="button" className="th-btn" onClick={() => toggleSort("meanWsaf")}>
                    Mean WSAF {sortIcon("meanWsaf")}
                  </button>
                  <span className="th-sub">naive</span>
                </th>
              )}
              {o.monoclonal && !grouped && (
                <th className="num" title={`${NAIVE_FREQ_NOTE} Monoclonal = no MIXED / POLY_MUT call at any marker (panel proxy).`}>
                  Monoclonal-only
                  <span className="th-sub">naive</span>
                </th>
              )}
              {o.medianDepth && <th className="num">Median depth</th>}
              {o.noCall && <th className="num">No call</th>}
              {o.uncallable && (
                <th className="num" title="Artefact calls (frameshift, indel, stop, upstream frameshift) excluded from Genotyped">
                  Uncallable
                </th>
              )}
              {o.discordant && <th className="num">Discordant</th>}
              {o.targets && <th>Targets</th>}
            </tr>
          </thead>
          <tbody>
            {items.length === 0 && (
              <tr className="res-inline-empty">
                <td colSpan={colCount}>
                  No markers match.{" "}
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => onPatchView({ resGene: "all", resQuery: "" }, "push")}
                  >
                    Clear filters
                  </button>
                </td>
              </tr>
            )}
            {items.map((item) => {
              if (item.type === "gene") {
                return (
                  <tr key={`g:${item.gene}`} className="gene-row">
                    <td colSpan={colCount}>
                      <span className="mono">{item.gene}</span>{" "}
                      <span style={{ fontWeight: 400, color: "var(--fg-3)" }}>· {item.codons} codons</span>
                    </td>
                  </tr>
                );
              }
              if (item.type === "wt-summary") {
                return (
                  <tr key={`wt:${item.gene}`} className="wt-row clickable" onClick={() => onPatchView({ resExpandWt: true }, "replace")}>
                    <td colSpan={colCount}>
                      <ChevronRight size={12} style={{ verticalAlign: -2 }} /> {item.codons} {item.codons === 1 ? "codon" : "codons"} all wild-type (n ={" "}
                      {item.n})
                    </td>
                  </tr>
                );
              }
              const r = item.row;
              const sel = formatResSelection({ kind: "marker", gene: r.gene, aaPosition: r.aaPosition, allele: r.allele });
              const isSelected = selection === sel;
              return (
                <tr
                  key={r.key}
                  className={`clickable ${isSelected ? "row-selected" : ""}`}
                  aria-selected={isSelected}
                  tabIndex={0}
                  onClick={() => onSelect(isSelected ? null : sel)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelect(isSelected ? null : sel);
                    }
                  }}
                >
                  <td title={rowTitle(r)}>
                    <span className="mono" style={{ fontWeight: 600 }}>
                      {prevalenceRowLabel(r)}
                    </span>
                    {r.alleleRole === "sensitive" && <span style={{ fontSize: 11, color: "var(--fg-3)" }}> sensitive</span>}
                  </td>
                  <td>
                    <TierBadge tier={r.tier} />
                  </td>
                  {grouped ? (
                    groups.map((g) => {
                      const gr = g.byKey.get(r.key);
                      return [
                        <td key={`${g.value}:p`}>
                          {gr && gr.nGenotyped > 0 ? (
                            <span className="res-prev-cell">
                              <PrevalenceBar row={gr} small />
                              <span className="label">{fmtPct(gr.prevalence)}</span>
                            </span>
                          ) : (
                            <span title="Not genotyped in this stratum" style={{ color: "var(--fg-3)" }}>
                              —
                            </span>
                          )}
                        </td>,
                        <td key={`${g.value}:n`} className="num" title="Genotyped">
                          {gr?.nGenotyped ?? 0}
                        </td>,
                      ];
                    })
                  ) : (
                    <>
                      <td>
                        {r.n > 0 ? (
                          <span className="res-prev-cell">
                            <PrevalenceBar row={r} />
                            <span className="label">
                              {fmtPct(r.prevalence)} <span className="ci">{fmtCi(r.ci)}</span>
                            </span>
                          </span>
                        ) : (
                          <span title="Not genotyped in cohort" style={{ color: "var(--fg-3)" }}>
                            —
                          </span>
                        )}
                      </td>
                      <td className="num" title={`${r.nGenotyped} of ${r.nEligible} cohort samples (call rate ${fmtPct(r.nEligible ? r.nGenotyped / r.nEligible : null)})`}>
                        {r.nGenotyped}
                      </td>
                      <td className="num">{r.pure}</td>
                      <td className="num">{r.mixed}</td>
                      <td className="num">{r.other}</td>
                      <td className="num">{r.wt}</td>
                    </>
                  )}
                  {o.meanWsaf && !grouped && <td className="num">{fmtWsaf(r.meanWsaf)}</td>}
                  {o.monoclonal && !grouped && (
                    <td className="num" title={`n = ${r.nMono} monoclonal samples`}>
                      {fmtPct(r.monoclonalFreq)}
                    </td>
                  )}
                  {o.medianDepth && <td className="num">{r.medianDepth ?? "—"}</td>}
                  {o.noCall && <td className="num">{r.nNoCall}</td>}
                  {o.uncallable && <td className="num">{r.nArtefact}</td>}
                  {o.discordant && <td className="num">{r.discordant}</td>}
                  {o.targets && (
                    <td className="mono" style={{ fontSize: 11 }}>
                      {r.targets.length}
                    </td>
                  )}
                </tr>
              );
            })}
            {expandWt && items.length > 0 && (
              <tr className="wt-row clickable" onClick={() => onPatchView({ resExpandWt: false }, "replace")}>
                <td colSpan={colCount}>
                  <ChevronDown size={12} style={{ verticalAlign: -2 }} /> Collapse all-wild-type codons
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
