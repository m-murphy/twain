/**
 * Sample × Marker matrix (`rv=matrix`). Placeholder for Ticket 06.
 *
 * Ticket 06 builds the full matrix here: pinned controls with expected-genotype ghosts
 * (`<CallGenotypeCell expected>` / `mismatch`), key-marker vs all-in-scope columns
 * (`prefs.matrix`), composite profile columns (`bundle.sample_profiles` + `ProfileGenotypeCell`),
 * sorting, `Group by` section rows, keyboard cell cursor, and row-header brushing via
 * `onBrushSamples`. Cell clicks select `cell:SAMPLE|gene:pos` (CellInspector), row headers
 * `sample:SAMPLE`, column headers `marker:gene:pos`.
 */
import { GenotypeCell } from "../GenotypeCell";
import type { ResistanceViewProps } from "./types";

export function MatrixView({ calls, cohort }: ResistanceViewProps) {
  const markers = new Set(calls.filter((c) => cohort.samples.has(c.sample)).map((c) => `${c.gene}:${c.aa_position}`));
  return (
    <div className="card empty-state" role="status">
      <h3>Sample × Marker matrix</h3>
      <p>
        {cohort.samples.size} cohort samples × {markers.size} codons. The genotype matrix is not built yet; use Overview &amp; Prevalence
        for now.
      </p>
      <div style={{ display: "flex", gap: 6 }} aria-label="Genotype legend">
        <GenotypeCell state="wt" glyph="·" />
        <GenotypeCell state="mut" glyph="T" />
        <GenotypeCell state="mixed" glyph="K/T" />
        <GenotypeCell state="poly" glyph="T+" />
        <GenotypeCell state="other" glyph="N" />
        <GenotypeCell state="nocall" />
        <GenotypeCell state="uncallable" glyph="fs" />
      </div>
    </div>
  );
}
