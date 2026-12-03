/**
 * Plain-text ENA accession list for a methods section: one line per study naming its runs, e.g.
 * `PRJNA428490 (SRP128900): SRR11867613, SRR11867614`. Works from catalog runs before staging and
 * from a finished run's input sources.
 */
import type { InputSourceRecord } from "../../types";
import type { EnaRun } from "./catalog";

export interface EnaAccessionEntry {
  run: string;
  study?: string;
  secondaryStudy?: string;
}

const byAccession = new Intl.Collator("en", { numeric: true }).compare;

function studyLabel(study: string, secondary: string | undefined): string {
  return secondary && secondary !== study ? `${study} (${secondary})` : study;
}

/**
 * Groups runs by study in first-seen order; runs inside a study are de-duplicated and sorted.
 * Runs without a study go last on a `Runs:` line.
 */
export function enaAccessionList(entries: readonly EnaAccessionEntry[]): string {
  const studies = new Map<string, { secondary?: string; runs: Set<string> }>();
  const loose = new Set<string>();
  for (const e of entries) {
    if (!e.study) {
      loose.add(e.run);
      continue;
    }
    const group = studies.get(e.study) ?? { runs: new Set<string>() };
    group.secondary ??= e.secondaryStudy || undefined;
    group.runs.add(e.run);
    studies.set(e.study, group);
  }
  const sorted = (runs: Set<string>) => [...runs].sort(byAccession).join(", ");
  const lines = [...studies].map(([study, g]) => `${studyLabel(study, g.secondary)}: ${sorted(g.runs)}`);
  if (loose.size > 0) lines.push(`Runs: ${sorted(loose)}`);
  return lines.join("\n");
}

export function enaAccessionListFromRuns(runs: readonly EnaRun[]): string {
  return enaAccessionList(
    runs.map((r) => ({ run: r.runAccession, study: r.studyAccession, secondaryStudy: r.secondaryStudyAccession }))
  );
}

/** Reads the ENA records of a finished run; other providers and records without a run accession are skipped. */
export function enaAccessionListFromInputSources(records: readonly InputSourceRecord[]): string {
  const entries: EnaAccessionEntry[] = [];
  for (const { provider, attributes: a } of records) {
    const run = a.run_accession;
    if (provider !== "ena" || !run) continue;
    entries.push({ run, study: a.study_accession, secondaryStudy: a.secondary_study_accession });
  }
  return enaAccessionList(entries);
}
