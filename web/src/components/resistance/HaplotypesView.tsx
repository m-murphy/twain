/**
 * Haplotypes (`rv=haplotypes`): curated physically phased within-amplicon windows (`rh=within`)
 * and cross-amplicon multi-locus clinical profiles (`rh=multi`), supporting `Group by`
 * stratification, gene/search/cohort/brush filtering, and `HaplotypeInspector` drill-down.
 */
import { useEffect, useMemo } from "react";
import {
  computeGroupedMultiLocusProfiles,
  computeGroupedPhasedWindows,
  type HaplotypeDiff,
  type MultiLocusProfileRow,
  type PhasedHaplotypeRow,
} from "../../lib/resistance/haplotypes";
import { fmtCi, fmtPct, fmtWsaf } from "../../lib/resistance/format";
import { formatResSelection } from "../../lib/resistance/selection";
import type { MixedConvention, ProfileDenominator } from "../../lib/resistanceProfiles";
import type { ResistanceViewProps } from "./types";

const CONVENTION_LABEL: Record<MixedConvention, string> = {
  carrier: "Carrier prevalence (sole + mixed) / genotyped",
  pure_only: "Sole-haplotype prevalence / genotyped",
  exclude_mixed: "Prevalence excluding mixed windows (sole / single-haplotype)",
};

const DENOMINATOR_NOTE: Record<ProfileDenominator, string> = {
  complete_only: "Denominator: complete_only (Confirmed + Possible + complete Absent; partial Absent & Incomplete excluded)",
  all_resolved: "Denominator: all_resolved (includes partial Absent — biased low; for comparison only)",
};

/** Renders a physically phased haplotype with non-sensitive residues highlighted against baseline. */
export function HaplotypeSequence({ diff }: { diff: HaplotypeDiff }) {
  return (
    <span
      className="hap-seq"
      title={
        diff.isSensitive
          ? `${diff.haplotype} (drug-sensitive baseline)`
          : `${diff.haplotype} (${diff.nonSensitiveCount} non-sensitive ${diff.nonSensitiveCount === 1 ? "residue" : "residues"} vs ${diff.sensitiveHaplotype})`
      }
    >
      {diff.residues.map((r) => (
        <span
          key={r.index}
          className={r.isAlt ? "pos alt" : "pos"}
          title={
            r.position !== null
              ? `${r.sensitiveAa ?? ""}${r.position}${r.aa}${r.isAlt ? " (non-sensitive)" : " (sensitive)"}`
              : undefined
          }
        >
          {r.aa}
        </span>
      ))}
    </span>
  );
}

/** Stacked Sole / Mixed prevalence bar with Wilson 95% CI whisker for within-amplicon haplotypes. */
function WindowPrevalenceBar({ row, small = false }: { row: PhasedHaplotypeRow; small?: boolean }) {
  const n = row.nGenotyped;
  const w = (k: number) => (n > 0 ? `${(k / n) * 100}%` : "0%");
  const tip =
    n > 0
      ? `Carriers ${row.carriersCount} (Sole ${row.soleCount} · Mixed ${row.mixedCount}) / ${n} genotyped · ${row.k}/${row.n}`
      : "Not genotyped in cohort";
  return (
    <span className={`prev-bar ${small ? "sm" : ""}`} title={tip} aria-hidden="true">
      <span className="pure" style={{ width: w(row.soleCount) }} />
      <span className="mixed" style={{ width: w(row.mixedCount) }} />
      {row.ci && n > 0 && (
        <span
          className="prev-ci"
          style={{ left: `${row.ci[0] * 100}%`, width: `${(row.ci[1] - row.ci[0]) * 100}%` }}
        />
      )}
    </span>
  );
}

/**
 * Bounded prevalence range bar for multi-locus profiles: solid Confirmed % with Wilson 95% CI
 * whisker, plus a lighter dashed `.range` extension up to `(Confirmed + Possible) %`.
 */
function ProfileRangeBar({ row, small = false }: { row: MultiLocusProfileRow; small?: boolean }) {
  const lower = row.lower ?? 0;
  const upper = row.upper ?? lower;
  const extra = Math.max(0, upper - lower);
  const tip =
    row.n > 0
      ? `Confirmed ${row.confirmed}/${row.n} (${fmtPct(row.lower)} ${fmtCi(row.lowerCi)})` +
        (row.possible > 0
          ? ` · Possible +${row.possible} → upper ${fmtPct(row.upper)} ${fmtCi(row.upperCi)}`
          : "") +
        ` · Absent ${row.absent}${row.absentPartial > 0 ? ` (+${row.absentPartial} partial)` : ""} · Incomplete ${row.incomplete}`
      : "No completely genotyped cohort samples";
  return (
    <span className={`prev-bar ${small ? "sm" : ""}`} title={tip} aria-hidden="true">
      <span className="pure" style={{ width: `${lower * 100}%` }} />
      {extra > 1e-12 && <span className="range" style={{ width: `${extra * 100}%` }} />}
      {row.lowerCi && row.n > 0 && (
        <span
          className="prev-ci"
          style={{ left: `${row.lowerCi[0] * 100}%`, width: `${(row.lowerCi[1] - row.lowerCi[0]) * 100}%` }}
        />
      )}
    </span>
  );
}

export function HaplotypesView(props: ResistanceViewProps) {
  const {
    bundle,
    settings,
    cohort,
    sampleMeta,
    gene,
    query,
    groupBy,
    hapMode,
    discordantOnly,
    selection,
    onSelect,
    onPatchView,
    onVisibleSelectionsChange,
  } = props;

  const groupedWindows = useMemo(
    () =>
      computeGroupedPhasedWindows(bundle.phased_windows, {
        cohort: cohort.samples,
        convention: settings.mixedConvention,
        categories: settings.categories,
        gene,
        query,
        discordantOnly,
        groupBy,
        sampleMeta,
      }),
    [bundle.phased_windows, cohort.samples, settings.mixedConvention, settings.categories, gene, query, discordantOnly, groupBy, sampleMeta]
  );

  const groupedProfiles = useMemo(
    () =>
      computeGroupedMultiLocusProfiles(bundle.sample_profiles, {
        cohort: cohort.samples,
        denominator: settings.profileDenominator,
        categories: settings.categories,
        gene,
        query,
        groupBy,
        sampleMeta,
      }),
    [bundle.sample_profiles, cohort.samples, settings.profileDenominator, settings.categories, gene, query, groupBy, sampleMeta]
  );

  const visibleSelections = useMemo(() => {
    if (hapMode === "within") {
      return groupedWindows.overall.map((w) => formatResSelection({ kind: "hap", id: w.id }));
    }
    return groupedProfiles.overall.map((p) => formatResSelection({ kind: "hap", id: p.profileId }));
  }, [hapMode, groupedWindows.overall, groupedProfiles.overall]);

  useEffect(() => onVisibleSelectionsChange?.(visibleSelections), [visibleSelections, onVisibleSelectionsChange]);

  const hasActiveFilter = gene !== "all" || query.trim().length > 0 || discordantOnly;
  const clearFilters = () => onPatchView({ resGene: "all", resQuery: "" }, "push");

  const modeBar = (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
      <div className="seg sm" role="group" aria-label="Haplotype mode">
        <button
          type="button"
          className={hapMode === "within" ? "active" : ""}
          aria-pressed={hapMode === "within"}
          onClick={() => onPatchView({ resHapMode: "within" }, "push")}
        >
          Within-amplicon ({groupedWindows.overall.length})
        </button>
        <button
          type="button"
          className={hapMode === "multi" ? "active" : ""}
          aria-pressed={hapMode === "multi"}
          onClick={() => onPatchView({ resHapMode: "multi" }, "push")}
        >
          Multi-locus profiles ({groupedProfiles.overall.length})
        </button>
      </div>
      <span style={{ fontSize: 11.5, color: "var(--fg-3)" }}>
        {hapMode === "within"
          ? `${CONVENTION_LABEL[settings.mixedConvention]} · Chimera-filtered`
          : `${DENOMINATOR_NOTE[settings.profileDenominator]} · Pigeonhole ${
              settings.pigeonholeMinCis !== null ? `w_min_cis ≥ ${settings.pigeonholeMinCis}` : "disabled"
            }`}
      </span>
    </div>
  );

  if (hapMode === "within") {
    const groups = groupedWindows.groups;
    const grouped = groups.length > 0;
    const colCount = grouped ? 3 + groups.length * 2 : 7;

    return (
      <div className="res-overview">
        {modeBar}
        <div className="table-wrap fill">
          <table className="data-table compact res-prev-table" aria-label="Curated physically phased haplotypes">
            <thead>
              <tr>
                <th style={{ minWidth: 180 }}>Window</th>
                <th style={{ minWidth: 110 }}>Haplotype</th>
                <th style={{ minWidth: 170 }}>Name</th>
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
                      Carriers
                      <span className="th-sub">{CONVENTION_LABEL[settings.mixedConvention]} · Wilson 95% CI</span>
                    </th>
                    <th className="num" title="Cohort samples where this is the only surviving haplotype in the window">
                      Sole
                    </th>
                    <th className="num" title="Highest within-sample read share observed in the cohort">
                      Max share
                    </th>
                    <th style={{ minWidth: 120 }} title="Deduplicated amplicon targets covering this window">
                      Targets
                    </th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              {groupedWindows.overall.length === 0 && (
                <tr className="res-inline-empty">
                  <td colSpan={colCount}>
                    {hasActiveFilter ? (
                      <>
                        No curated phased windows match the active filter.{" "}
                        <button type="button" className="link-btn" onClick={clearFilters}>
                          Clear filters
                        </button>
                      </>
                    ) : (
                      "No curated physically phased windows amplified in this cohort."
                    )}
                  </td>
                </tr>
              )}
              {groupedWindows.overall.map((win) => {
                const sel = formatResSelection({ kind: "hap", id: win.id });
                const isSelected = selection === sel;
                return [
                  <tr
                    key={`wh:${win.id}`}
                    className={`gene-row clickable ${isSelected ? "row-selected" : ""}`}
                    aria-selected={isSelected}
                    onClick={() => onSelect(isSelected ? null : sel)}
                  >
                    <td colSpan={colCount}>
                      <span className="mono">{win.label}</span>{" "}
                      <span className="hap-badge phased" style={{ marginLeft: 4 }}>
                        Physically phased
                      </span>
                      {win.isDynamic && (
                        <span className="tier-badge" data-tier="who_candidate" style={{ marginLeft: 6 }}>
                          cis double
                        </span>
                      )}
                      <span style={{ fontWeight: 400, color: "var(--fg-3)", marginLeft: 8 }}>
                        baseline <span className="mono">{win.sensitiveHaplotype}</span> · genotyped {win.nGenotyped}/{win.nEligible}
                        {win.discordant > 0 ? ` · ${win.discordant} discordant` : ""}
                      </span>
                    </td>
                  </tr>,
                  ...win.rows.map((row, idx) => (
                    <tr
                      key={row.key}
                      className={`clickable ${isSelected ? "row-selected" : ""}`}
                      aria-selected={isSelected}
                      tabIndex={idx === 0 ? 0 : -1}
                      onClick={() => onSelect(isSelected ? null : sel)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelect(isSelected ? null : sel);
                        }
                      }}
                    >
                      <td>
                        {idx === 0 ? (
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                            <span className="mono" style={{ fontWeight: 600 }}>
                              {win.label}
                            </span>
                            <span className="hap-badge phased">Physically phased</span>
                          </span>
                        ) : (
                          <span style={{ color: "var(--fg-3)", fontSize: 11 }}>↳</span>
                        )}
                      </td>
                      <td>
                        <HaplotypeSequence diff={row.diff} />
                        {row.isSensitive && (
                          <span style={{ fontSize: 10.5, color: "var(--fg-3)", marginLeft: 6 }}>sensitive</span>
                        )}
                      </td>
                      <td style={{ fontSize: 12, color: row.alias ? "var(--fg)" : "var(--fg-3)" }}>
                        {row.alias ?? "—"}
                      </td>
                      {grouped ? (
                        groups.map((g) => {
                          const gr = g.byKey.get(row.key);
                          const gWinN = g.genotypedByWindow.get(win.id) ?? 0;
                          return [
                            <td key={`${g.value}:p`}>
                              {gr && gr.n > 0 ? (
                                <span className="res-prev-cell">
                                  <WindowPrevalenceBar row={gr} small />
                                  <span className="label">{fmtPct(gr.prevalence)}</span>
                                </span>
                              ) : gWinN > 0 ? (
                                <span className="mono" style={{ fontSize: 11.5, color: "var(--fg-3)" }}>
                                  0%
                                </span>
                              ) : (
                                <span title="Not genotyped in this stratum" style={{ color: "var(--fg-3)" }}>
                                  —
                                </span>
                              )}
                            </td>,
                            <td key={`${g.value}:n`} className="num" title="Genotyped in stratum">
                              {gWinN}
                            </td>,
                          ];
                        })
                      ) : (
                        <>
                          <td>
                            {row.n > 0 ? (
                              <span className="res-prev-cell">
                                <WindowPrevalenceBar row={row} />
                                <span className="label">
                                  {row.k}/{row.n} · {fmtPct(row.prevalence)} <span className="ci">{fmtCi(row.ci)}</span>
                                </span>
                              </span>
                            ) : (
                              <span title="Not genotyped in cohort" style={{ color: "var(--fg-3)" }}>
                                —
                              </span>
                            )}
                          </td>
                          <td className="num" title={`${row.soleCount} sole / ${row.mixedCount} mixed`}>
                            {row.soleCount}
                          </td>
                          <td className="num mono" style={{ fontSize: 11.5 }}>
                            {fmtWsaf(row.maxWsaf)}
                          </td>
                          <td className="mono" style={{ fontSize: 11, color: "var(--fg-2)" }} title={row.targets.join(", ")}>
                            {row.targets.length > 0 ? row.targets.join(", ") : "—"}
                          </td>
                        </>
                      )}
                    </tr>
                  )),
                ];
              })}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  // ---- Multi-locus profiles (`rh=multi`) -----------------------------------
  const groups = groupedProfiles.groups;
  const grouped = groups.length > 0;
  const colCount = grouped ? 2 + groups.length * 2 : 7;

  return (
    <div className="res-overview">
      {modeBar}
      <div className="table-wrap fill">
        <table className="data-table compact res-prev-table" aria-label="Cross-amplicon multi-locus profiles">
          <thead>
            <tr>
              <th style={{ minWidth: 230 }}>Profile</th>
              <th style={{ minWidth: 120 }}>Phasing</th>
              {grouped ? (
                groups.map((g) => (
                  <th key={g.value} colSpan={2} title={`${g.value}: ${g.n} cohort samples`}>
                    {g.value}
                    <span className="th-sub">n = {g.n}</span>
                  </th>
                ))
              ) : (
                <>
                  <th className="num" title="Confirmed cis phase (monoclonal, 1 mixed unit, or pigeonhole bound met)">
                    Confirmed
                  </th>
                  <th className="num" title="Polyclonal phase-ambiguous samples — never assigned a fabricated phased string">
                    Possible
                  </th>
                  <th
                    className="num"
                    title={
                      settings.profileDenominator === "complete_only"
                        ? "Completely genotyped Absent samples (partial Absent excluded from complete_only denominator)"
                        : "Absent samples"
                    }
                  >
                    Absent
                  </th>
                  <th className="num" title="Missing >=1 phasing unit; excluded from denominator">
                    Incomplete
                  </th>
                  <th style={{ minWidth: 270 }} title={DENOMINATOR_NOTE[settings.profileDenominator]}>
                    Prevalence ({settings.profileDenominator})
                    <span className="th-sub">Confirmed % [Wilson 95% CI] → (Confirmed + Possible) %</span>
                  </th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {groupedProfiles.overall.length === 0 && (
              <tr className="res-inline-empty">
                <td colSpan={colCount}>
                  {hasActiveFilter ? (
                    <>
                      No multi-locus profiles match the active filter.{" "}
                      <button type="button" className="link-btn" onClick={clearFilters}>
                        Clear filters
                      </button>
                    </>
                  ) : (
                    "No curated multi-locus profiles evaluated for this cohort."
                  )}
                </td>
              </tr>
            )}
            {groupedProfiles.overall.map((row) => {
              const sel = formatResSelection({ kind: "hap", id: row.profileId });
              const isSelected = selection === sel;
              const isOr = row.kind === "any";
              const hasRange = row.possible > 0 && row.n > 0;
              return (
                <tr
                  key={row.profileId}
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
                  <td>
                    <div style={{ fontWeight: 600 }}>{row.label}</div>
                    {row.definition && (
                      <div className="mono" style={{ fontSize: 11, color: "var(--fg-2)", marginTop: 1 }}>
                        {row.definition}
                      </div>
                    )}
                  </td>
                  <td>
                    {isOr ? (
                      <span className="hap-badge absent" title="Disjunction rollup: carrier if any listed allele is present">
                        OR rollup
                      </span>
                    ) : (
                      <span className="hap-badge possible" title="Cross-amplicon (phase inferred)">
                        Cross-amplicon
                      </span>
                    )}
                  </td>
                  {grouped ? (
                    groups.map((g) => {
                      const gr = g.byId.get(row.profileId);
                      return [
                        <td key={`${g.value}:p`}>
                          {gr && gr.n > 0 ? (
                            <span className="res-prev-cell">
                              <ProfileRangeBar row={gr} small />
                              <span className="label">{gr.rangeText}</span>
                            </span>
                          ) : (
                            <span title="No complete evaluations in this stratum" style={{ color: "var(--fg-3)" }}>
                              —
                            </span>
                          )}
                        </td>,
                        <td key={`${g.value}:n`} className="num" title={`Denominator (${settings.profileDenominator})`}>
                          {gr?.n ?? 0}
                        </td>,
                      ];
                    })
                  ) : (
                    <>
                      <td
                        className="num"
                        title={
                          row.confirmedPartial > 0
                            ? `${row.confirmed} complete + ${row.confirmedPartial} partial carriers${
                                settings.profileDenominator === "complete_only" ? " (partial excluded from complete_only)" : ""
                              }`
                            : undefined
                        }
                      >
                        <span className="hap-badge confirmed">{row.confirmed}</span>
                        {row.confirmedPartial > 0 && settings.profileDenominator === "complete_only" && (
                          <span style={{ fontSize: 10, color: "var(--fg-3)", marginLeft: 4 }}>+{row.confirmedPartial}p</span>
                        )}
                      </td>
                      <td className="num">
                        {isOr ? (
                          <span style={{ color: "var(--fg-3)" }}>—</span>
                        ) : (
                          <span className={row.possible > 0 ? "hap-badge possible" : "mono"} style={row.possible === 0 ? { color: "var(--fg-3)" } : undefined}>
                            {row.possible}
                          </span>
                        )}
                      </td>
                      <td
                        className="num"
                        title={
                          row.absentPartial > 0
                            ? `${row.absent} complete absent + ${row.absentPartial} partial absent (${
                                settings.profileDenominator === "complete_only" ? "excluded from denominator" : "included in all_resolved"
                              })`
                            : `${row.absent} complete absent`
                        }
                      >
                        {settings.profileDenominator === "all_resolved" ? row.absentTotal : row.absent}
                        {row.absentPartial > 0 && settings.profileDenominator === "complete_only" && (
                          <span style={{ fontSize: 10, color: "var(--fg-3)", marginLeft: 4 }}>+{row.absentPartial}p</span>
                        )}
                      </td>
                      <td className="num" style={{ color: "var(--fg-2)" }}>
                        {row.incomplete}
                      </td>
                      <td>
                        {row.n > 0 ? (
                          <span className="res-prev-cell">
                            <ProfileRangeBar row={row} />
                            <span className="label">
                              {hasRange ? (
                                <>
                                  {fmtPct(row.lower)}–{fmtPct(row.upper)}{" "}
                                  <span className="ci" title={`Confirmed CI ${fmtCi(row.lowerCi)} · Upper CI ${fmtCi(row.upperCi)} · n = ${row.n} (${row.denominatorRule})`}>
                                    {fmtCi(row.lowerCi)} · n={row.n}
                                  </span>
                                </>
                              ) : (
                                <>
                                  {fmtPct(row.lower)}{" "}
                                  <span className="ci" title={`Wilson 95% CI · n = ${row.n} (${row.denominatorRule})`}>
                                    {fmtCi(row.lowerCi)} · n={row.n}
                                  </span>
                                </>
                              )}
                            </span>
                          </span>
                        ) : (
                          <span title={`0 complete evaluations (${row.incomplete} incomplete)`} style={{ color: "var(--fg-3)" }}>
                            — (n=0)
                          </span>
                        )}
                      </td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
