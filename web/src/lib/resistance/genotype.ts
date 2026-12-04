/** Pure mapping from projected calls / profile states to biological genotype cell states + glyphs. */
import type { ProfileState, ResistanceCall } from "../resistanceBundle";

export type GenotypeState =
  | "wt"
  | "mut"
  | "mixed"
  | "poly"
  | "other"
  | "nocall"
  | "uncallable"
  | "confirmed"
  | "possible"
  | "absent"
  | "incomplete";

export interface GenotypeGlyph {
  state: GenotypeState;
  /** Amino-acid letters or symbol, so meaning never rests on hue alone. */
  glyph: string;
}

/** Alleles by descending share, then letter. */
function ordered(freqs: Record<string, number>): string[] {
  return Object.entries(freqs)
    .sort(([a, fa], [b, fb]) => fb - fa || a.localeCompare(b))
    .map(([a]) => a);
}

/**
 * Cell state for one call. With `focusAllele` (a matrix column for one allele), a pure mutant
 * carrying a different non-sensitive allele renders as `other`.
 */
export function genotypeOfCall(call: ResistanceCall | undefined, focusAllele?: string): GenotypeGlyph {
  if (!call) return { state: "nocall", glyph: "" };
  const alleles = ordered(call.allele_freqs);
  switch (call.status) {
    case "WT":
    case "SYN":
      return { state: "wt", glyph: "·" };
    case "MUT": {
      const aa = alleles[0] ?? "?";
      return { state: focusAllele && aa !== focusAllele ? "other" : "mut", glyph: aa };
    }
    case "MIXED": {
      const sens = call.sensitive_aa;
      const rest = alleles.filter((a) => a !== sens);
      return { state: "mixed", glyph: [sens, ...rest].join("/") };
    }
    case "POLY_MUT":
      return { state: "poly", glyph: `${alleles[0] ?? "?"}+` };
    case "ARTEFACT":
      return { state: "uncallable", glyph: "fs" };
    default:
      return { state: "nocall", glyph: "" };
  }
}

export function genotypeOfProfileState(state: ProfileState): GenotypeGlyph {
  switch (state) {
    case "CONFIRMED":
      return { state: "confirmed", glyph: "✓" };
    case "POSSIBLE":
      return { state: "possible", glyph: "?" };
    case "ABSENT":
      return { state: "absent", glyph: "·" };
    default:
      return { state: "incomplete", glyph: "" };
  }
}

export const GENOTYPE_STATE_LABELS: Record<GenotypeState, string> = {
  wt: "Wild type (sensitive)",
  mut: "Pure mutant",
  mixed: "Mixed (sensitive + mutant)",
  poly: "Poly-mutant (≥2 non-sensitive alleles, no sensitive reads)",
  other: "Other non-sensitive allele",
  nocall: "No call",
  uncallable: "Uncallable (frameshift / indel / stop)",
  confirmed: "Profile confirmed",
  possible: "Profile possible (phase ambiguous)",
  absent: "Profile absent",
  incomplete: "Profile incomplete (missing loci)",
};
