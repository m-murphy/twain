/**
 * Shared biological genotype glyph cell (Sample × Marker matrix, Controls view, SampleInspector
 * resistance card). Uses the `--geno-*` palette, never QC ok/warn/err; a control mismatch is the
 * one QC signal (`mismatch` → red outline).
 *
 * - `discordant` adds the amber corner tick (overlapping amplicons disagree).
 * - `isWildTypeComposite` (or `state="confirmed-wt"`) renders a confirmed wild-type composite
 *   profile (e.g. `mdr1 NYD (Wild-type)`) in the teal `confirmed-wt` style, not mutant purple.
 * - A `wt` cell showing an amino-acid letter (`K`, `N`, `CVMNK`) rather than the `·` dot gets
 *   `data-letter="true"` for high-contrast letter styling.
 */
import type { ProfileState, ResistanceCall } from "../lib/resistanceBundle";
import {
  GENOTYPE_STATE_LABELS,
  genotypeOfCall,
  genotypeOfProfileState,
  type GenotypeState,
} from "../lib/resistance/genotype";

export type { GenotypeState } from "../lib/resistance/genotype";

/** Visual cell state: a genotype state, or a confirmed wild-type composite profile. */
export type GenotypeCellState = GenotypeState | "confirmed-wt";

export const DISCORDANT_NOTE = "discordant across overlapping amplicons";
const CONFIRMED_WT_LABEL = "Wild-type profile confirmed";

/** `no_call_reason` for display: the TSV placeholder `"."` (and blanks) read as empty. */
export function displayNoCallReason(reason: string | null | undefined): string {
  return reason && reason !== "." ? reason : "";
}

/** Composite profiles whose pattern is the sensitive wild type (`mdr1 NYD (Wild-type)`, `CVMNK`). */
export function isWildTypeCompositeProfile(profileId: string, label?: string): boolean {
  const re = /wild[\s_-]?type|(^|[^a-z])nyd([^a-z]|$)|cvmnk/i;
  return re.test(profileId) || (label !== undefined && re.test(label));
}

export interface GenotypeCellProps {
  state: GenotypeCellState;
  glyph?: string;
  /** Tooltip; defaults to the state label. */
  title?: string;
  size?: "sm" | "md";
  /** Expected-genotype ghost for positive controls (40% opacity). */
  expected?: boolean;
  /** Observed control cell differs from its expected strain genotype. */
  mismatch?: boolean;
  /** Overlapping amplicons disagree on this call (corner tick + tooltip note). */
  discordant?: boolean;
  /** Composite profile whose pattern is the wild type: `confirmed` renders as `confirmed-wt`. */
  isWildTypeComposite?: boolean;
  selected?: boolean;
  onClick?: () => void;
  ariaLabel?: string;
  /** Roving focus (matrix cursor): `0` for the active cell, `-1` otherwise. */
  tabIndex?: number;
}

export function GenotypeCell({
  state,
  glyph = "",
  title,
  size = "md",
  expected,
  mismatch,
  discordant,
  isWildTypeComposite,
  selected,
  onClick,
  ariaLabel,
  tabIndex,
}: GenotypeCellProps) {
  const visualState: GenotypeCellState = isWildTypeComposite && state === "confirmed" ? "confirmed-wt" : state;
  const cls = [
    "geno-cell",
    size === "sm" ? "sm" : "",
    glyph.length > 2 ? "wide" : "",
    expected ? "expected" : "",
    mismatch ? "mismatch" : "",
    discordant ? "discordant" : "",
    selected ? "selected" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const letter = visualState === "wt" && glyph !== "" && glyph !== "·" ? "true" : undefined;
  const baseTip = title ?? (visualState === "confirmed-wt" ? CONFIRMED_WT_LABEL : GENOTYPE_STATE_LABELS[visualState]);
  const tip = discordant && !baseTip.includes(DISCORDANT_NOTE) ? `${baseTip} · ${DISCORDANT_NOTE}` : baseTip;
  if (onClick) {
    return (
      <button
        type="button"
        className={cls}
        data-state={visualState}
        data-letter={letter}
        title={tip}
        aria-label={ariaLabel ?? tip}
        aria-pressed={selected}
        tabIndex={tabIndex}
        onClick={onClick}
      >
        {glyph}
      </button>
    );
  }
  return (
    <span className={cls} data-state={visualState} data-letter={letter} title={tip} aria-label={ariaLabel ?? tip} role="img">
      {glyph}
    </span>
  );
}

export interface CallGenotypeCellProps extends Omit<GenotypeCellProps, "state" | "glyph"> {
  call: ResistanceCall | undefined;
  /** Matrix column for one allele: other non-sensitive alleles render teal. */
  focusAllele?: string;
}

/** Tooltip body for one call: status, genotype, reads, WSAF and no-call reason (`"."` dropped). */
export function callTooltip(call: ResistanceCall): string {
  const reason = displayNoCallReason(call.no_call_reason);
  return `${call.status}${call.genotype && call.genotype !== "." ? ` (${call.genotype})` : ""} · ${call.total_reads} reads${
    call.mutant_wsaf !== null ? ` · WSAF ${call.mutant_wsaf.toFixed(2)}` : ""
  }${reason ? ` · ${reason}` : ""}`;
}

/** `GenotypeCell` for one projected call; the tooltip lists genotype, reads and WSAF. */
export function CallGenotypeCell({ call, focusAllele, title, discordant, ...rest }: CallGenotypeCellProps) {
  const g = genotypeOfCall(call, focusAllele);
  const tip = title ?? (call ? `${call.gene} ${call.aa_position}: ${callTooltip(call)}` : "Not covered");
  return <GenotypeCell state={g.state} glyph={g.glyph} title={tip} discordant={discordant ?? call?.concordance === "discordant"} {...rest} />;
}

export function ProfileGenotypeCell({ state, ...rest }: Omit<GenotypeCellProps, "state" | "glyph"> & { state: ProfileState }) {
  const g = genotypeOfProfileState(state);
  return <GenotypeCell state={g.state} glyph={g.glyph} {...rest} />;
}
