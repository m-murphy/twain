/**
 * Docked `HaplotypeInspector` (`sel=hap:<windowOrProfileId>`): handles both curated physically
 * phased within-amplicon windows and cross-amplicon multi-locus profiles / OR rollups.
 *
 * Reuses `InspectorShell` from `../ResistanceInspectors`. Never renders fabricated phased strings
 * for `POSSIBLE` cross-amplicon samples — shows per-locus component WSAFs and phasing rationale only.
 */
import { useMemo, type ReactNode } from "react";
import { ExternalLink, Users } from "lucide-react";
import { DRUG_GROUP_LABELS } from "../../lib/resistance/aggregate";
import { fmtCi, fmtPct, fmtWsaf } from "../../lib/resistance/format";
import {
  buildProfileInspectorModel,
  buildWindowInspectorModel,
  type ProfileInspectorModel,
  type WindowInspectorModel,
} from "../../lib/resistance/haplotypes";
import { formatResSelection, type ResSelection } from "../../lib/resistance/selection";
import type { ProfileState } from "../../lib/resistanceBundle";
import { shortSampleName } from "../../lib/sampleNames";
import { InspectorShell } from "../ResistanceInspectors";
import { HaplotypeSequence } from "./HaplotypesView";
import type { ResistanceInspectorProps } from "./types";

const CONCORDANCE_LABEL: Record<string, string> = {
  single_target: "single target",
  concordant: "concordant",
  partial: "partial",
  discordant: "discordant",
  na: "no call",
};

const PROFILE_STATE_META: Record<ProfileState, { label: string; cls: string }> = {
  CONFIRMED: { label: "Confirmed", cls: "confirmed" },
  POSSIBLE: { label: "Possible", cls: "possible" },
  ABSENT: { label: "Absent", cls: "absent" },
  INCOMPLETE: { label: "Incomplete", cls: "incomplete" },
};

function Stat({ label, value, title }: { label: string; value: ReactNode; title?: string }) {
  return (
    <div className="inspector-stat" title={title}>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function WindowInspectorBody({
  model,
  props,
}: {
  model: WindowInspectorModel;
  props: ResistanceInspectorProps;
}) {
  const { displayMap, onBrushSamples, onInspectSample, onJumpToLocus } = props;
  const win = model.window;

  return (
    <InspectorShell
      label={`Phased window ${win.label}`}
      title={<span className="mono">{win.label}</span>}
      badges={
        <>
          <span className="hap-badge phased">Physically phased</span>
          {win.isDynamic && (
            <span className="tier-badge" data-tier="who_candidate">
              cis double
            </span>
          )}
          <span style={{ fontSize: 11.5, color: "var(--fg-2)" }}>
            {DRUG_GROUP_LABELS[win.drugGroup] ?? win.drugGroup}
          </span>
        </>
      }
      positionLabel={props.positionLabel}
      onPrev={props.onPrev}
      onNext={props.onNext}
      onClose={props.onClose}
    >
      <div className="inspector-summary-strip">
        <Stat label="Genotyped" value={`${win.nGenotyped}/${win.nEligible}`} title="Genotyped / cohort samples" />
        <Stat label="Haplotypes" value={win.rows.length} />
        <Stat label="Baseline" value={<span className="mono">{win.sensitiveHaplotype}</span>} title="Drug-sensitive baseline" />
        <Stat label="Targets" value={win.targets.length} />
        <Stat label="Discordant" value={win.discordant} />
      </div>

      <div>
        <div className="inspector-section-head">
          <span>Observed haplotypes ({win.rows.length})</span>
          <span className="mono" style={{ fontSize: 11, color: "var(--fg-3)" }}>
            {win.gene} {win.positions.join("/")}
          </span>
        </div>
        <div className="inspector-calls-wrap">
          <table className="inspector-calls-table">
            <thead>
              <tr>
                <th>Haplotype</th>
                <th>Prevalence</th>
                <th className="num">Sole</th>
                <th className="num">Max share</th>
              </tr>
            </thead>
            <tbody>
              {win.rows.map((r) => (
                <tr key={r.key}>
                  <td>
                    <HaplotypeSequence diff={r.diff} />
                    {r.alias && (
                      <div style={{ fontSize: 10.5, color: "var(--fg-3)", marginTop: 1 }}>{r.alias}</div>
                    )}
                  </td>
                  <td className="mono" style={{ fontSize: 11 }}>
                    {r.k}/{r.n} · {fmtPct(r.prevalence)}{" "}
                    <span style={{ color: "var(--fg-3)" }}>{fmtCi(r.ci)}</span>
                  </td>
                  <td className="num">{r.soleCount}</td>
                  <td className="num mono" style={{ fontSize: 11 }}>
                    {fmtWsaf(r.maxWsaf)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div>
        <div className="inspector-section-head">
          <span>Targets</span>
          <span style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
            {Object.entries(win.concordance)
              .filter(([, n]) => n > 0)
              .map(([state, n]) => (
                <span key={state} className={`conc-pill ${state === "discordant" ? "discordant" : ""}`}>
                  {CONCORDANCE_LABEL[state] ?? state} {n}
                </span>
              ))}
          </span>
        </div>
        {model.targets.length === 0 ? (
          <div className="inspector-note">
            {win.targets.length > 0 ? (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {win.targets.map((t) => (
                  <button key={t} type="button" className="link-btn mono" style={{ fontSize: 11 }} onClick={() => onJumpToLocus(t)}>
                    {t} <ExternalLink size={10} />
                  </button>
                ))}
              </div>
            ) : (
              "No surviving target breakdown in the cohort."
            )}
          </div>
        ) : (
          <div className="inspector-calls-wrap">
            <table className="inspector-calls-table">
              <thead>
                <tr>
                  <th>Target</th>
                  <th className="num">Samples</th>
                  <th>Reads by haplotype</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {model.targets.map((t) => (
                  <tr key={t.target}>
                    <td className="mono" style={{ fontSize: 11, wordBreak: "break-all" }}>
                      {t.target}
                    </td>
                    <td className="num">{t.samples}</td>
                    <td className="mono" style={{ fontSize: 11 }}>
                      {Object.entries(t.reads)
                        .sort(([, a], [, b]) => b - a)
                        .map(([h, n]) => `${h}:${n.toLocaleString()}`)
                        .join(" ")}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="link-btn"
                        style={{ fontSize: 11.5, whiteSpace: "nowrap" }}
                        onClick={() => onJumpToLocus(t.target)}
                      >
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
          <span>Cohort samples ({model.samples.length})</span>
          {model.nonSensitiveCarriers.length > 0 && (
            <button
              type="button"
              className="btn sm"
              onClick={() => onBrushSamples(model.nonSensitiveCarriers, "push")}
              title="Brush cohort samples carrying a non-sensitive haplotype in this window"
            >
              <Users size={12} /> Brush {model.nonSensitiveCarriers.length}{" "}
              {model.nonSensitiveCarriers.length === 1 ? "carrier" : "carriers"}
            </button>
          )}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {model.samples.map((s) => (
            <div
              key={s.sample}
              style={{
                border: "1px solid var(--bd)",
                borderRadius: 6,
                padding: "7px 9px",
                background: "var(--bg-card)",
                display: "flex",
                flexDirection: "column",
                gap: 4,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="link-btn mono"
                  style={{ fontWeight: 600, fontSize: 12 }}
                  title={`${s.sample} · Open in Samples`}
                  onClick={() => onInspectSample(s.sample)}
                >
                  {shortSampleName(displayMap, s.sample)}
                </button>
                <span className="mono" style={{ fontSize: 10.5, color: "var(--fg-2)" }}>
                  {s.status}
                </span>
                {s.concordance !== "single_target" && s.concordance !== "na" && (
                  <span className={`conc-pill ${s.concordance === "discordant" ? "discordant" : ""}`}>
                    {CONCORDANCE_LABEL[s.concordance] ?? s.concordance}
                  </span>
                )}
                {s.wsafDivergent && <span className="conc-pill discordant">WSAF divergent</span>}
                <span className="mono" style={{ fontSize: 10.5, color: "var(--fg-3)", marginLeft: "auto" }}>
                  {s.totalReads.toLocaleString()} reads
                </span>
              </div>
              {s.haplotypes.length === 0 ? (
                <div style={{ fontSize: 11, color: "var(--fg-3)" }}>
                  {s.status === "NO_CALL" && s.noCallReason && s.noCallReason !== "."
                    ? `No call (${s.noCallReason.replace(/_/g, " ")})`
                    : s.status === "ARTEFACT"
                      ? `Artefact (${s.artefactReads} reads)`
                      : "No surviving haplotypes"}
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                  {s.haplotypes.map((h) => (
                    <div
                      key={h.haplotype}
                      style={{
                        display: "grid",
                        gridTemplateColumns: "minmax(58px, auto) 1fr 38px auto",
                        alignItems: "center",
                        gap: 8,
                        fontSize: 11.5,
                      }}
                    >
                      <HaplotypeSequence diff={h.diff} />
                      <span className="res-wsaf-bar" title={`Within-sample share ${h.wsaf.toFixed(3)}`}>
                        <span style={{ width: `${h.wsaf * 100}%` }} />
                      </span>
                      <span className="mono" style={{ fontSize: 11, textAlign: "right" }}>
                        {h.wsaf.toFixed(2)}
                      </span>
                      <span className="mono" style={{ fontSize: 10.5, color: "var(--fg-3)" }}>
                        {h.reads.toLocaleString()}r
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {s.flags.length > 0 && (
                <div style={{ fontSize: 10.5, color: "var(--fg-3)" }}>Flags: {s.flags.join(", ")}</div>
              )}
            </div>
          ))}
        </div>
      </div>
    </InspectorShell>
  );
}

function ProfileInspectorBody({
  model,
  props,
}: {
  model: ProfileInspectorModel;
  props: ResistanceInspectorProps;
}) {
  const { displayMap, onSelect, onBrushSamples, onInspectSample } = props;
  const p = model.profile;
  const isOr = p.kind === "any";

  return (
    <InspectorShell
      label={`Profile ${p.label}`}
      title={p.label}
      badges={
        <>
          {isOr ? (
            <span className="hap-badge absent">OR rollup</span>
          ) : (
            <span className="hap-badge possible" title="Cross-amplicon (phase inferred)">
              Cross-amplicon (phase inferred)
            </span>
          )}
          <span style={{ fontSize: 11.5, color: "var(--fg-2)" }}>
            {DRUG_GROUP_LABELS[p.drugGroup] ?? p.drugGroup}
          </span>
        </>
      }
      positionLabel={props.positionLabel}
      onPrev={props.onPrev}
      onNext={props.onNext}
      onClose={props.onClose}
    >
      <div className="inspector-note" style={{ display: "flex", flexDirection: "column", gap: 3 }}>
        {p.definition && (
          <div className="mono" style={{ fontSize: 11.5, color: "var(--fg)" }}>
            {p.definition}
          </div>
        )}
        <div>
          Denominator: <strong className="mono">{p.denominatorRule}</strong>
          {!isOr && (
            <>
              {" · "}Pigeonhole:{" "}
              <strong className="mono">
                {model.pigeonholeMinCis !== null ? `w_min_cis ≥ ${model.pigeonholeMinCis}` : "disabled"}
              </strong>
            </>
          )}
        </div>
      </div>

      <div className="inspector-summary-strip">
        <Stat
          label="Prevalence"
          value={p.n > 0 ? `${p.rangeText} ${fmtCi(p.lowerCi)}` : "—"}
          title={
            p.possible > 0
              ? `Confirmed ${fmtPct(p.lower)} ${fmtCi(p.lowerCi)} to Confirmed+Possible ${fmtPct(p.upper)} ${fmtCi(p.upperCi)}`
              : `Confirmed ${fmtPct(p.lower)} ${fmtCi(p.lowerCi)}`
          }
        />
        <Stat label="Denominator" value={`${p.n}/${p.nEligible}`} title={`Active rule: ${p.denominatorRule}`} />
        <Stat label="Confirmed" value={p.confirmed} />
        {!isOr && <Stat label="Possible" value={p.possible} title="Polyclonal phase-ambiguous samples" />}
        <Stat
          label="Absent"
          value={p.absentPartial > 0 && p.denominatorRule === "complete_only" ? `${p.absent} (+${p.absentPartial}p)` : p.absentTotal}
          title={p.absentPartial > 0 ? `${p.absent} complete + ${p.absentPartial} partial absent` : undefined}
        />
        <Stat label="Incomplete" value={p.incomplete} />
      </div>

      <div>
        <div className="inspector-section-head">
          <span>Per-sample phasing ({model.samples.length})</span>
          {p.carriers.length > 0 && (
            <button
              type="button"
              className="btn sm"
              onClick={() => onBrushSamples(p.carriers, "push")}
              title="Brush Confirmed + Possible samples on every tab"
            >
              <Users size={12} /> Brush {p.carriers.length} {p.carriers.length === 1 ? "carrier" : "carriers"}
            </button>
          )}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {model.samples.map((s) => {
            const stMeta = PROFILE_STATE_META[s.state];
            const showBounds =
              !isOr &&
              (s.state === "CONFIRMED" || s.state === "POSSIBLE") &&
              s.wMinCis !== null &&
              s.wMaxCis !== null;
            return (
              <div
                key={s.sample}
                style={{
                  border: "1px solid var(--bd)",
                  borderRadius: 6,
                  padding: "7px 9px",
                  background: "var(--bg-card)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 5,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="link-btn mono"
                    style={{ fontWeight: 600, fontSize: 12 }}
                    title={`${s.sample} · Open in Samples`}
                    onClick={() => onInspectSample(s.sample)}
                  >
                    {shortSampleName(displayMap, s.sample)}
                  </button>
                  <span className={`hap-badge ${stMeta.cls}`}>{stMeta.label}</span>
                  {showBounds && (
                    <span className="mono" style={{ fontSize: 10.5, color: "var(--fg-3)", marginLeft: "auto" }}>
                      w_cis [{s.wMinCis!.toFixed(2)}, {s.wMaxCis!.toFixed(2)}]
                    </span>
                  )}
                </div>

                <div style={{ fontSize: 11.5, color: "var(--fg-2)" }}>{s.reason}</div>

                {s.componentWsafs.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                    {s.componentWsafs.map((c) => {
                      const canJump = c.gene && c.aaPosition !== null;
                      const label = `${c.label}: ${c.wsaf !== null ? c.wsaf.toFixed(2) : "—"}`;
                      const dim = c.wsaf === null || c.wsaf <= 1e-12;
                      return canJump ? (
                        <button
                          key={c.key}
                          type="button"
                          className="pool-chip"
                          style={{
                            fontSize: 10.5,
                            padding: "1px 6px",
                            opacity: dim ? 0.65 : 1,
                          }}
                          title={`Inspect ${s.sample} at ${c.gene} ${c.aaPosition}`}
                          onClick={() =>
                            onSelect(
                              formatResSelection({
                                kind: "cell",
                                sample: s.sample,
                                gene: c.gene,
                                aaPosition: c.aaPosition!,
                              })
                            )
                          }
                        >
                          <span className="mono">{label}</span>
                        </button>
                      ) : (
                        <span
                          key={c.key}
                          className="mono"
                          style={{ fontSize: 10.5, color: "var(--fg-3)", padding: "1px 5px" }}
                        >
                          {label}
                        </span>
                      );
                    })}
                  </div>
                )}

                {s.flags.length > 0 && (
                  <div style={{ fontSize: 10.5, color: "var(--fg-3)" }}>Flags: {s.flags.join(", ")}</div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </InspectorShell>
  );
}

/** Docked HaplotypeInspector resolving either a curated phased window or a multi-locus profile. */
export function HaplotypeInspector(
  props: ResistanceInspectorProps & { selection: Extract<ResSelection, { kind: "hap" }> }
) {
  const { selection, bundle, cohort, settings } = props;

  const windowModel = useMemo(
    () =>
      buildWindowInspectorModel(selection.id, bundle.phased_windows, {
        cohort: cohort.samples,
        convention: settings.mixedConvention,
      }),
    [selection.id, bundle.phased_windows, cohort.samples, settings.mixedConvention]
  );

  const profileModel = useMemo(
    () =>
      windowModel
        ? null
        : buildProfileInspectorModel(selection.id, bundle.sample_profiles, {
            cohort: cohort.samples,
            denominator: settings.profileDenominator,
            pigeonholeMinCis: settings.pigeonholeMinCis,
          }),
    [windowModel, selection.id, bundle.sample_profiles, cohort.samples, settings.profileDenominator, settings.pigeonholeMinCis]
  );

  if (windowModel) return <WindowInspectorBody model={windowModel} props={props} />;
  if (profileModel) return <ProfileInspectorBody model={profileModel} props={props} />;

  return (
    <InspectorShell
      label={`Haplotype ${selection.id}`}
      title={<span className="mono">{selection.id}</span>}
      onClose={props.onClose}
    >
      <div className="inspector-note">
        Haplotype or multi-locus profile <span className="mono">{selection.id}</span> has no evaluations in the current
        cohort. Check the active cohort scope or brush filter.
      </div>
    </InspectorShell>
  );
}
