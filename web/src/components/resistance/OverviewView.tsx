/**
 * Overview & Prevalence (`rv=overview`): drug-class summary cards and the per-allele prevalence
 * table (stacked Pure / Mixed / Other / WT bars with Wilson CI whiskers, all-WT collapse, and
 * small-multiple columns per `Group by` stratum).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import {
  buildDrugClassCards,
  buildPrevalenceTable,
  computeGroupedPrevalence,
  prevalenceRowLabel,
  type AllelePrevalence,
  type DrugClassCardLine,
  type PrevalenceGroup,
  type PrevalenceTableItem,
} from "../../lib/resistance/aggregate";
import { fmtCi, fmtPct, fmtWsaf, NAIVE_FREQ_NOTE } from "../../lib/resistance/format";
import { formatResSelection, resSelectionsMatch } from "../../lib/resistance/selection";
import type { MixedConvention } from "../../lib/resistanceProfiles";
import type { ResistanceViewProps } from "./types";

const CONVENTION_LABEL: Record<MixedConvention, string> = {
  carrier: "Carrier prevalence (pure + mixed) / genotyped",
  pure_only: "Pure-only prevalence / genotyped",
  exclude_mixed: "Prevalence excluding mixed infections (pure / single-allele samples)",
};

const CONVENTION_SUB: Record<MixedConvention, string> = {
  carrier: "Carrier · Wilson 95% CI",
  pure_only: "Pure-only · Wilson 95% CI",
  exclude_mixed: "Excl. mixed · Wilson 95% CI",
};

/** Concise labels for drug-class summary card lines; the full catalog label is kept in `title`. */
const SHORT_CARD_LABELS: Record<string, string> = {
  k13_who_validated_any: "WHO-validated k13 (any)",
  k13_who_candidate_any: "WHO-candidate k13 (any)",
  mdr1_nfd: "mdr1 NFD",
  mdr1_nyd: "mdr1 NYD",
  mdr1_yyy: "mdr1 YYY",
  crt_ppq_any: "crt piperaquine (any)",
  sp_quintuple: "SP quintuple",
  sp_sextuple_581g: "SP sextuple (+581G)",
  sp_sextuple_164l: "SP sextuple (+164L)",
  dhfr_triple: "dhfr triple (IRN)",
  dhfr_quadruple: "dhfr quadruple (IRNL)",
  dhps_double: "dhps double (GE)",
  dhps_triple: "dhps triple (GEG)",
  dhps_west_africa: "dhps West Africa",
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

function cardLineAlleleSelection(line: DrugClassCardLine): string | null {
  if (line.kind !== "allele") return null;
  const [g, pos, allele] = line.key.split(":");
  if (!g || !pos) return null;
  return formatResSelection({ kind: "marker", gene: g, aaPosition: Number(pos), allele: allele ?? null });
}

function CardLine({ line, active = false, onClick }: { line: DrugClassCardLine; active?: boolean; onClick: () => void }) {
  const jumpsToHap = line.kind === "profile" || line.kind === "window";
  const isRange = line.kind === "profile" && line.upper !== undefined && line.upper !== null && line.upper !== line.value;
  const shortLabel = SHORT_CARD_LABELS[line.key] ?? line.label;
  const title = `${line.label} · n = ${line.n}${jumpsToHap ? " · Open in Haplotypes" : ""}`;
  return (
    <button
      type="button"
      className="res-card-line"
      aria-pressed={line.kind === "allele" ? active : undefined}
      style={active ? { background: "var(--brand-soft)", color: "var(--brand)" } : undefined}
      onClick={onClick}
      title={title}
    >
      <span>
        {shortLabel}
        {jumpsToHap && (
          <span aria-hidden="true" style={{ color: "var(--fg-3)", marginLeft: 3, fontSize: 11 }}>
            →
          </span>
        )}
      </span>
      <span className="val" title={isRange ? "Phasing range: Confirmed % to (Confirmed + Possible) %" : undefined}>
        {isRange ? `${fmtPct(line.value)}–${fmtPct(line.upper)}` : fmtPct(line.value)}
        {line.ci && <span className="ci"> {fmtCi(line.ci)}</span>}
      </span>
    </button>
  );
}

export function OverviewView(props: ResistanceViewProps) {
  const { bundle, calls, settings, cohort, prevalence, profilePrevalence, sampleMeta, gene, query, groupBy, expandWt, prefs, selection, onSelect, onPatchView } =
    props;
  const [sortKey, setSortKey] = useState<SortKey>("marker");
  const [desc, setDesc] = useState(false);
  const [expandedWtGenes, setExpandedWtGenes] = useState<ReadonlySet<string>>(() => new Set());
  const tbodyRef = useRef<HTMLTableSectionElement | null>(null);

  useEffect(() => {
    if (expandWt) setExpandedWtGenes(new Set());
  }, [expandWt]);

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
    if (sortKey === "marker" && !desc) return prevalence;
    // Sort within each gene so gene grouping stays intact.
    const geneOrder = new Map<string, number>();
    const rowOrder = new Map<string, number>();
    prevalence.forEach((r, i) => {
      if (!geneOrder.has(r.gene)) geneOrder.set(r.gene, geneOrder.size);
      rowOrder.set(r.key, i);
    });
    if (sortKey === "marker") {
      return [...prevalence].sort(
        (a, b) => geneOrder.get(a.gene)! - geneOrder.get(b.gene)! || rowOrder.get(b.key)! - rowOrder.get(a.key)!
      );
    }
    const val = (r: AllelePrevalence) => (sortKey === "prevalence" ? r.prevalence ?? -1 : sortKey === "genotyped" ? r.nGenotyped : r.meanWsaf ?? -1);
    return [...prevalence].sort(
      (a, b) => geneOrder.get(a.gene)! - geneOrder.get(b.gene)! || (desc ? val(b) - val(a) : val(a) - val(b)) || rowOrder.get(a.key)! - rowOrder.get(b.key)!
    );
  }, [prevalence, sortKey, desc]);

  const collapsedItems = useMemo(
    () => buildPrevalenceTable(sorted, { gene, query, expandWt: false, discordantOnly: props.discordantOnly }),
    [sorted, gene, query, props.discordantOnly]
  );

  const genesWithWtSummary = useMemo(() => {
    const out = new Set<string>();
    for (const item of collapsedItems) {
      if (item.type === "wt-summary") out.add(item.gene);
    }
    return out;
  }, [collapsedItems]);

  const items = useMemo((): PrevalenceTableItem[] => {
    if (expandWt) {
      return buildPrevalenceTable(sorted, { gene, query, expandWt: true, discordantOnly: props.discordantOnly });
    }
    if (expandedWtGenes.size === 0) return collapsedItems;
    const out: PrevalenceTableItem[] = [];
    let activeGene: string | null = null;
    for (const item of collapsedItems) {
      if (item.type === "gene") {
        activeGene = item.gene;
        if (expandedWtGenes.has(item.gene)) {
          const geneRows = sorted.filter((r) => r.gene === item.gene);
          out.push(...buildPrevalenceTable(geneRows, { gene, query, expandWt: true, discordantOnly: props.discordantOnly }));
          continue;
        }
      }
      if (activeGene && expandedWtGenes.has(activeGene)) continue;
      out.push(item);
    }
    return out;
  }, [expandWt, expandedWtGenes, collapsedItems, sorted, gene, query, props.discordantOnly]);

  const totalCodonsByGene = useMemo(() => {
    const markers = new Map<string, Set<string>>();
    for (const r of prevalence) {
      let set = markers.get(r.gene);
      if (!set) {
        set = new Set();
        markers.set(r.gene, set);
      }
      set.add(r.markerKey);
    }
    const counts = new Map<string, number>();
    for (const [g, set] of markers) counts.set(g, set.size);
    return counts;
  }, [prevalence]);

  const matchedCodonsByGene = useMemo(() => {
    const markers = new Map<string, Set<string>>();
    let currentGene: string | null = null;
    for (const item of items) {
      if (item.type === "gene") {
        currentGene = item.gene;
        if (!markers.has(currentGene)) markers.set(currentGene, new Set());
      } else if (item.type === "allele" && currentGene) {
        markers.get(currentGene)!.add(item.row.markerKey);
      } else if (item.type === "wt-summary" && currentGene) {
        const set = markers.get(currentGene)!;
        for (const mk of item.markerKeys) set.add(mk);
      }
    }
    const counts = new Map<string, number>();
    for (const [g, set] of markers) counts.set(g, set.size);
    return counts;
  }, [items]);

  const visibleSelections = useMemo(
    () =>
      items.flatMap((i) =>
        i.type === "allele" ? [formatResSelection({ kind: "marker", gene: i.row.gene, aaPosition: i.row.aaPosition, allele: i.row.allele })] : []
      ),
    [items]
  );
  const { onVisibleSelectionsChange } = props;
  useEffect(() => onVisibleSelectionsChange?.(visibleSelections), [visibleSelections, onVisibleSelectionsChange]);

  useEffect(() => {
    if (!selection) return;
    tbodyRef.current?.querySelector<HTMLElement>("tr.row-selected")?.scrollIntoView?.({ block: "nearest" });
  }, [selection]);

  const selectLine = (line: DrugClassCardLine) => {
    if (line.kind === "profile" || line.kind === "window") {
      onPatchView(
        {
          resView: "haplotypes",
          resHapMode: line.kind === "window" ? "within" : "multi",
          resSelection: `hap:${line.key}`,
          resGene: "all",
          resQuery: "",
          resDiscordantOnly: false,
        },
        "push"
      );
    } else {
      const sel = cardLineAlleleSelection(line);
      if (sel) onSelect(resSelectionsMatch(selection, sel) ? null : sel);
    }
  };

  const expandGeneWt = (g: string) => {
    setExpandedWtGenes((prev) => {
      if (prev.has(g)) return prev;
      const next = new Set(prev);
      next.add(g);
      return next;
    });
  };

  const collapseGeneWt = (g: string) => {
    if (expandWt) {
      const remaining = new Set(genesWithWtSummary);
      remaining.delete(g);
      setExpandedWtGenes(remaining);
      onPatchView({ resExpandWt: false }, "replace");
    } else {
      setExpandedWtGenes((prev) => {
        if (!prev.has(g)) return prev;
        const next = new Set(prev);
        next.delete(g);
        return next;
      });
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
  const ariaSort = (k: SortKey): "ascending" | "descending" | "none" =>
    sortKey === k ? (desc ? "descending" : "ascending") : "none";

  const o = prefs.overview;
  const grouped = groups.length > 0;
  const baseCols = grouped ? 2 + groups.length * 2 : 8;
  const colCount =
    baseCols +
    (o.meanWsaf && !grouped ? 1 : 0) +
    (o.monoclonal && !grouped ? 1 : 0) +
    (o.medianDepth ? 1 : 0) +
    (o.noCall ? 1 : 0) +
    (o.uncallable ? 1 : 0) +
    (o.discordant ? 1 : 0) +
    (o.targets ? 1 : 0);

  const filterActive = query.trim().length > 0 || props.discordantOnly;

  return (
    <div className="res-overview">
      <div className="res-overview-scroll">
        {cards.length > 0 && (
          <div className="res-cards" aria-label="Drug-class summary">
            {cards.map((c) => (
              <section key={c.group} className="res-card" aria-label={c.label}>
                <div className="res-card-title">{c.label}</div>
                {c.lines.length === 0 ? (
                  <span style={{ fontSize: 12, color: "var(--fg-3)" }}>No curated headline markers in scope</span>
                ) : (
                  c.lines.map((l) => {
                    const alleleSel = cardLineAlleleSelection(l);
                    const isActive = alleleSel !== null && resSelectionsMatch(selection, alleleSel);
                    return <CardLine key={l.key} line={l} active={isActive} onClick={() => selectLine(l)} />;
                  })
                )}
                {c.footnote && <div className="res-card-foot">{c.footnote}</div>}
              </section>
            ))}
          </div>
        )}

        <div className="res-legend-strip" aria-label="Prevalence bar legend">
          <span className="res-legend-item" title="Pure mutant (or pure wild-type on sensitive-allele rows)">
            <span className="res-legend-swatch pure" aria-hidden="true" />
            Pure
          </span>
          <span className="res-legend-item" title="Mixed infection carrying this allele alongside wild type">
            <span className="res-legend-swatch mixed" aria-hidden="true" />
            Mixed
          </span>
          <span className="res-legend-item" title="Different non-sensitive allele at this codon">
            <span className="res-legend-swatch other" aria-hidden="true" />
            Other
          </span>
          <span className="res-legend-item" title="Wild type, including synonymous (SYN) calls">
            <span className="res-legend-swatch wt" aria-hidden="true" />
            WT
          </span>
          <span className="res-legend-item" title="Wilson score 95% confidence interval for the active prevalence convention">
            <span
              aria-hidden="true"
              style={{
                display: "inline-block",
                width: 12,
                height: 8,
                borderLeft: "1.5px solid var(--fg)",
                borderRight: "1.5px solid var(--fg)",
                background:
                  "linear-gradient(transparent calc(50% - 0.75px), var(--fg) calc(50% - 0.75px), var(--fg) calc(50% + 0.75px), transparent calc(50% + 0.75px))",
              }}
            />
            Wilson 95% CI
          </span>
        </div>

        <div className="table-wrap fill">
          <table className="data-table compact res-prev-table" aria-label="Per-allele prevalence">
            <thead>
              <tr>
                <th className="sortable" aria-sort={ariaSort("marker")} style={{ minWidth: 170 }}>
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
                    <th
                      className="sortable"
                      aria-sort={ariaSort("prevalence")}
                      style={{ minWidth: 230 }}
                      title={CONVENTION_LABEL[settings.mixedConvention]}
                    >
                      <button type="button" className="th-btn" onClick={() => toggleSort("prevalence")}>
                        Prevalence {sortIcon("prevalence")}
                      </button>
                      <span className="th-sub">{CONVENTION_SUB[settings.mixedConvention]}</span>
                    </th>
                    <th className="num sortable" aria-sort={ariaSort("genotyped")}>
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
                  <th className="num sortable" aria-sort={ariaSort("meanWsaf")} title={NAIVE_FREQ_NOTE}>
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
                {o.targets && <th className="num">Targets</th>}
              </tr>
            </thead>
            <tbody ref={tbodyRef}>
              {items.length === 0 && (
                <tr className="res-inline-empty">
                  <td colSpan={colCount}>
                    No markers match.{" "}
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() =>
                        props.onClearFilters
                          ? props.onClearFilters()
                          : onPatchView({ resGene: "all", resQuery: "", resDiscordantOnly: false }, "push")
                      }
                    >
                      Clear filters
                    </button>
                  </td>
                </tr>
              )}
              {items.map((item) => {
                if (item.type === "gene") {
                  const totalCodons = totalCodonsByGene.get(item.gene) ?? item.codons;
                  const matchedCodons = matchedCodonsByGene.get(item.gene) ?? item.codons;
                  const codonText =
                    filterActive && matchedCodons < totalCodons
                      ? `${matchedCodons} of ${totalCodons} ${totalCodons === 1 ? "codon" : "codons"}`
                      : `${totalCodons} ${totalCodons === 1 ? "codon" : "codons"}`;
                  const isGeneWtExpanded = genesWithWtSummary.has(item.gene) && (expandWt || expandedWtGenes.has(item.gene));
                  return (
                    <tr key={`g:${item.gene}`} className="gene-row">
                      <td colSpan={colCount}>
                        <span className="res-sticky-label">
                          <span className="mono">{item.gene}</span>
                          <span style={{ fontWeight: 400, color: "var(--fg-3)" }}>· {codonText}</span>
                          {isGeneWtExpanded && (
                            <button
                              type="button"
                              className="link-btn"
                              style={{ fontSize: 11, fontWeight: 400, marginLeft: 4 }}
                              onClick={() => collapseGeneWt(item.gene)}
                            >
                              Collapse WT
                            </button>
                          )}
                        </span>
                      </td>
                    </tr>
                  );
                }
                if (item.type === "wt-summary") {
                  const nLabel =
                    item.minGenotyped !== item.maxGenotyped
                      ? `n = ${item.minGenotyped}–${item.maxGenotyped}`
                      : `n = ${item.n}`;
                  return (
                    <tr key={`wt:${item.gene}`} className="wt-row clickable" onClick={() => expandGeneWt(item.gene)}>
                      <td colSpan={colCount}>
                        <span className="res-sticky-label">
                          <button
                            type="button"
                            className="link-btn"
                            style={{ color: "inherit", display: "inline-flex", alignItems: "center", gap: 4 }}
                            aria-expanded={false}
                            onClick={(e) => {
                              e.stopPropagation();
                              expandGeneWt(item.gene);
                            }}
                          >
                            <ChevronRight size={12} aria-hidden="true" />
                            {item.codons} {item.codons === 1 ? "codon" : "codons"} all wild-type ({nLabel})
                          </button>
                        </span>
                      </td>
                    </tr>
                  );
                }
                const r = item.row;
                const rowSel = formatResSelection({ kind: "marker", gene: r.gene, aaPosition: r.aaPosition, allele: r.allele });
                const isSelected = resSelectionsMatch(selection, rowSel);
                return (
                  <tr
                    key={r.key}
                    className={`clickable ${isSelected ? "row-selected" : ""}`}
                    aria-selected={isSelected}
                    tabIndex={0}
                    onClick={() => onSelect(isSelected ? null : rowSel)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onSelect(isSelected ? null : rowSel);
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
                        <td
                          className="num"
                          title={
                            r.alleleRole === "sensitive"
                              ? "Wild-type count is shown in the Pure column for sensitive-allele rows"
                              : undefined
                          }
                        >
                          {r.alleleRole === "sensitive" ? "—" : r.wt}
                        </td>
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
                      <td className="num" title={r.targets.join(", ")}>
                        {r.targets.length}
                      </td>
                    )}
                  </tr>
                );
              })}
              {expandWt && items.length > 0 && (
                <tr
                  className="wt-row clickable"
                  onClick={() => {
                    setExpandedWtGenes(new Set());
                    onPatchView({ resExpandWt: false }, "replace");
                  }}
                >
                  <td colSpan={colCount}>
                    <span className="res-sticky-label">
                      <button
                        type="button"
                        className="link-btn"
                        style={{ color: "inherit", display: "inline-flex", alignItems: "center", gap: 4 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          setExpandedWtGenes(new Set());
                          onPatchView({ resExpandWt: false }, "replace");
                        }}
                      >
                        <ChevronDown size={12} aria-hidden="true" /> Collapse all-wild-type codons
                      </button>
                    </span>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
