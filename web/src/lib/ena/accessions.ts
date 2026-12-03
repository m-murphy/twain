/**
 * ENA / INSDC accession classifier. Splits free text into tokens and classifies each one with the
 * regex families the ENA Portal API advertises. Taxon IDs and submission accessions (`ERA…`) are
 * rejected on purpose: ENA accepts them, but one such query can return millions of runs.
 */

export type EnaAccessionKind = "study" | "experiment" | "sample" | "run";

export interface EnaAccession {
  accession: string;
  kind: EnaAccessionKind;
}

export interface ClassifiedAccessions {
  /** Recognised accessions, normalised and de-duplicated, in input order. */
  accessions: EnaAccession[];
  /** Tokens that are not a supported accession, as typed. */
  invalid: string[];
}

const FAMILIES: ReadonlyArray<readonly [EnaAccessionKind, RegExp]> = [
  ["study", /^PRJ[A-Z]{2}\d+$/],
  ["study", /^[EDS]RP\d{6,}$/],
  ["experiment", /^[EDS]RX\d{6,}$/],
  ["sample", /^(SAMEA?\d{6,}|SAM[ND]\d{8})$/],
  ["sample", /^[EDS]RS\d{6,}$/],
  ["run", /^[EDS]RR\d{6,}$/],
];

/** Upper-cases a token and strips a trailing version suffix (`SRR123456.1` → `SRR123456`). */
function normalise(token: string): string {
  return token.toUpperCase().replace(/\.\d+$/, "");
}

export function classifyAccession(token: string): EnaAccession | null {
  const accession = normalise(token.trim());
  for (const [kind, re] of FAMILIES) {
    if (re.test(accession)) return { accession, kind };
  }
  return null;
}

/** NCBI-only IDs that ENA doesn't mirror, with what to paste instead. */
const UNSUPPORTED_HINTS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /^GSE\d+$/,
    "is a GEO series, which ENA doesn't index. Paste the BioProject (PRJNA…) or SRA study (SRP…) linked from its GEO page instead.",
  ],
  [
    /^GSM\d+$/,
    "is a GEO sample, which ENA doesn't index. Paste the SRA experiment (SRX…), run (SRR…) or BioSample (SAMN…) linked from its GEO page instead.",
  ],
  [
    /^(GDS|GPL)\d+$/,
    "is a GEO dataset or platform, which ENA doesn't index. Paste the BioProject (PRJNA…) or SRA study (SRP…) of the GEO series instead.",
  ],
];

/** Why a token that isn't a supported accession was rejected, when there's a known better input; else null. */
export function unsupportedAccessionHint(token: string): string | null {
  const id = token.trim().toUpperCase();
  const hint = UNSUPPORTED_HINTS.find(([re]) => re.test(id))?.[1];
  return hint ? `${token.trim()} ${hint}` : null;
}

/** Classifies comma-, whitespace- or newline-separated accessions. */
export function classifyAccessions(text: string): ClassifiedAccessions {
  const accessions: EnaAccession[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const token of text.split(/[\s,;]+/)) {
    if (!token) continue;
    const hit = classifyAccession(token);
    if (!hit) {
      if (!invalid.includes(token)) invalid.push(token);
      continue;
    }
    if (seen.has(hit.accession)) continue;
    seen.add(hit.accession);
    accessions.push(hit);
  }
  return { accessions, invalid };
}
