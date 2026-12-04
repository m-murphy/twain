/**
 * Shared biological genotype glyph cell (Sample × Marker matrix, Controls view, SampleInspector
 * resistance card). Uses the `--geno-*` palette, never QC ok/warn/err; a control mismatch is the
 * one QC signal (`mismatch` → red outline).
 */
import type { ProfileState, ResistanceCall } from "../lib/resistanceBundle";
import {
  GENOTYPE_STATE_LABELS,
  genotypeOfCall,
  genotypeOfProfileState,
  type GenotypeState,
} from "../lib/resistance/genotype";

export type { GenotypeState } from "../lib/resistance/genotype";

export interface GenotypeCellProps {
  state: GenotypeState;
  glyph?: string;
  /** Tooltip; defaults to the state label. */
  title?: string;
  size?: "sm" | "md";
  /** Expected-genotype ghost for positive controls (40% opacity). */
  expected?: boolean;
  /** Observed control cell differs from its expected strain genotype. */
  mismatch?: boolean;
  selected?: boolean;
  onClick?: () => void;
  ariaLabel?: string;
}

export function GenotypeCell({ state, glyph = "", title, size = "md", expected, mismatch, selected, onClick, ariaLabel }: GenotypeCellProps) {
  const cls = [
    "geno-cell",
    size === "sm" ? "sm" : "",
    glyph.length > 2 ? "wide" : "",
    expected ? "expected" : "",
    mismatch ? "mismatch" : "",
    selected ? "selected" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const tip = title ?? GENOTYPE_STATE_LABELS[state];
  if (onClick) {
    return (
      <button type="button" className={cls} data-state={state} title={tip} aria-label={ariaLabel ?? tip} aria-pressed={selected} onClick={onClick}>
        {glyph}
      </button>
    );
  }
  return (
    <span className={cls} data-state={state} title={tip} aria-label={ariaLabel ?? tip} role="img">
      {glyph}
    </span>
  );
}

export interface CallGenotypeCellProps extends Omit<GenotypeCellProps, "state" | "glyph"> {
  call: ResistanceCall | undefined;
  /** Matrix column for one allele: other non-sensitive alleles render teal. */
  focusAllele?: string;
}

/** `GenotypeCell` for one projected call; the tooltip lists genotype, reads and WSAF. */
export function CallGenotypeCell({ call, focusAllele, title, ...rest }: CallGenotypeCellProps) {
  const g = genotypeOfCall(call, focusAllele);
  const tip =
    title ??
    (call
      ? `${call.gene} ${call.aa_position}: ${call.status}${call.genotype && call.genotype !== "." ? ` (${call.genotype})` : ""} · ${call.total_reads} reads${
          call.mutant_wsaf !== null ? ` · WSAF ${call.mutant_wsaf.toFixed(2)}` : ""
        }${call.no_call_reason ? ` · ${call.no_call_reason}` : ""}`
      : "Not covered");
  return <GenotypeCell state={g.state} glyph={g.glyph} title={tip} {...rest} />;
}

export function ProfileGenotypeCell({ state, ...rest }: Omit<GenotypeCellProps, "state" | "glyph"> & { state: ProfileState }) {
  const g = genotypeOfProfileState(state);
  return <GenotypeCell state={g.state} glyph={g.glyph} {...rest} />;
}
