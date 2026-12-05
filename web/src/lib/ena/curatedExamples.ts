/**
 * Curated public datasets offered as one-click examples in the ENA tab. Adding a workshop dataset
 * is one entry here. Only list studies an embedded panel preset can analyse: the default set is
 * MAD4HatTeR-compatible studies only. Bump `CURATED_EXAMPLES_VERSION` when an entry changes.
 */

import type { SampleRole } from "../../types";

export const CURATED_EXAMPLES_VERSION = 1;

export interface CuratedRun {
  run: string;
  /** ENA `sample_alias`, the name the run stages under. */
  sampleAlias: string;
  /** "control" marks a lab control (for example a parasite mixture at a known density). */
  role: "sample" | "control";
}

export interface CuratedExample {
  id: string;
  label: string;
  description: string;
  /** The study the runs belong to, for display and links. */
  study: string;
  /** The runs the card loads. */
  runs: readonly CuratedRun[];
  /** Approximate FASTQ download (both mates) for `runs`. */
  approxBytes: number;
  /** `PANEL_PRESETS` id to preselect in New Run. */
  panelHint?: string;
  /** Loads the whole study instead of the subset. */
  full?: { accessions: readonly string[]; runCount: number; approxBytes: number };
}

/*
 * PRJNA1252738 workshop subset, chosen from the ENA filereport on 2026-12-03. The BioProject has
 * 291 paired MiSeq runs: 95 AMPLICON runs ("MAD4HatTeR amplicon data") and 196 Targeted-Capture
 * runs from the DR23K MIP assay, which twain can't analyse. The subset is AMPLICON runs only:
 * eight field samples (AG-07-*) with 160k-300k read pairs each, plus the DS2-DC1 polyclonal
 * mixture control at four parasite densities (10, 100, 1k, 10k). No run in the study is named as
 * a negative control. The panel hint comes from matching the first 38k reads of SRR33216419
 * against embedded primers: D1.1 (166 of 170 forward primers seen), R1.2 (44 of 47) and R2.1
 * (31 of 31), so the full pooled MAD4HatTeR preset.
 */
const PRJNA1252738_WORKSHOP: readonly CuratedRun[] = [
  { run: "SRR33216516", sampleAlias: "AG-07-001", role: "sample" },
  { run: "SRR33216419", sampleAlias: "AG-07-006", role: "sample" },
  { run: "SRR33216374", sampleAlias: "AG-07-010", role: "sample" },
  { run: "SRR33216486", sampleAlias: "AG-07-011", role: "sample" },
  { run: "SRR33216294", sampleAlias: "AG-07-016", role: "sample" },
  { run: "SRR33216276", sampleAlias: "AG-07-021", role: "sample" },
  { run: "SRR33216339", sampleAlias: "AG-07-027", role: "sample" },
  { run: "SRR33216337", sampleAlias: "AG-07-029", role: "sample" },
  { run: "SRR33216365", sampleAlias: "DS2-DC1-10", role: "control" },
  { run: "SRR33216364", sampleAlias: "DS2-DC1-100", role: "control" },
  { run: "SRR33216357", sampleAlias: "DS2-DC1-1K", role: "control" },
  { run: "SRR33216360", sampleAlias: "DS2-DC1-10k", role: "control" },
];

export const CURATED_EXAMPLES: readonly CuratedExample[] = [
  {
    id: "prjna1252738-workshop",
    label: "MAD4HatTeR workshop set",
    description:
      "8 field samples and a 4-density mixture control from a MAD4HatTeR drug-resistance study (MiSeq).",
    study: "PRJNA1252738",
    runs: PRJNA1252738_WORKSHOP,
    approxBytes: 385_774_762,
    panelHint: "preset:d1.1+r1.2+r2.1",
    full: { accessions: ["PRJNA1252738"], runCount: 291, approxBytes: 9_961_873_046 },
  },
];

/**
 * Staging roles for an example's runs: each `control` run maps to `"pos"` (a lab mixture at a
 * known density), so it never stages as a clinical sample. Field samples are left to name rules.
 */
export function curatedRunRoles(runs: readonly CuratedRun[]): Record<string, SampleRole> {
  return Object.fromEntries(runs.filter((r) => r.role === "control").map((r) => [r.run, "pos" as const]));
}
