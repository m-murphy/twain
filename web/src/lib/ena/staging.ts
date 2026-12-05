/**
 * ENA staging adapter (pure): turns catalog runs into a New Run stage payload of explicit pairs.
 * Archive filenames (`SRR…_1.fastq.gz`) carry no sample identity, so pairs are named from archive
 * metadata instead of going through filename-based pairing.
 */
import type { ExplicitFastqPair, StagePayload } from "../../sources/staging";
import type { EnaRemoteFastq, SampleRole } from "../../types";
import type { EnaFastqFile, EnaRun, EnaStageableRun } from "./catalog";
import { INSTRUMENT_MODEL_ATTRIBUTE } from "./endpoints";

export const ENA_SOURCE_LABEL = "ENA";

/**
 * Same character rule as sample-sheet ID matching (`[^A-Za-z0-9_-]` → `-`), with runs of `-`
 * collapsed and trimmed. The result also passes the demux sample-name validator.
 */
function sanitise(name: string): string {
  return name
    .replace(/[^A-Za-z0-9_-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** `sample_alias`, then `sample_title`, then `run_accession`, whichever sanitises to non-empty. */
function baseName(run: EnaRun): string {
  for (const candidate of [run.sampleAlias, run.sampleTitle]) {
    const clean = sanitise(candidate);
    if (clean) return clean;
  }
  return sanitise(run.runAccession);
}

/**
 * Names each run, appending `_<run_accession>` to every member of a colliding group so the result
 * doesn't depend on selection order.
 */
function sampleNames(runs: readonly EnaRun[]): string[] {
  const bases = runs.map(baseName);
  const counts = new Map<string, number>();
  for (const b of bases) counts.set(b, (counts.get(b) ?? 0) + 1);
  return bases.map((b, i) => ((counts.get(b) ?? 0) > 1 ? `${b}_${runs[i]!.runAccession}` : b));
}

function sourceAttributes(run: EnaRun): Record<string, string> {
  const attrs: Record<string, string> = {
    study_accession: run.studyAccession,
    secondary_study_accession: run.secondaryStudyAccession,
    run_accession: run.runAccession,
    sample_accession: run.sampleAccession,
    secondary_sample_accession: run.secondarySampleAccession,
    experiment_accession: run.experimentAccession,
    [INSTRUMENT_MODEL_ATTRIBUTE]: run.instrumentModel,
    ena_query_time: run.queriedAt,
  };
  return Object.fromEntries(Object.entries(attrs).filter(([, v]) => v !== ""));
}

function descriptor(run: EnaRun, file: EnaFastqFile, mate: 1 | 2): EnaRemoteFastq {
  const d: EnaRemoteFastq = {
    kind: "ena",
    name: file.url.slice(file.url.lastIndexOf("/") + 1),
    url: file.url,
    runAccession: run.runAccession,
    mate,
    size: file.bytes,
    sourceAttributes: sourceAttributes(run),
  };
  if (file.md5) d.expectedMd5 = file.md5;
  if (run.chemistryHint) d.chemistryHint = run.chemistryHint;
  return d;
}

/** The study accession, or `ENA_<first run>_+N` (N other runs) when the selection spans studies. */
function suggestedRunName(runs: readonly EnaRun[]): string | undefined {
  const studies = [...new Set(runs.map((r) => r.studyAccession).filter(Boolean))];
  const first = runs[0];
  if (studies.length === 0 || !first) return undefined;
  return studies.length === 1 ? studies[0] : `ENA_${first.runAccession}_+${runs.length - 1}`;
}

export interface EnaStageOptions {
  /** Adds each run's ENA `read_count` to its pair's input-source hints (set when the build has an SRA proxy). */
  readCount?: boolean;
  /** Known roles by run accession (e.g. curated controls); a run listed here stages with that role. */
  runRoles?: Readonly<Record<string, SampleRole>>;
}

/** Stages every `ok` run as an explicit pair; unavailable runs are skipped. */
export function enaStagePayload(runs: readonly EnaRun[], opts: EnaStageOptions = {}): StagePayload {
  const ok = runs.filter((r): r is EnaStageableRun => r.availability === "ok");
  const names = sampleNames(ok);
  const pairs: ExplicitFastqPair[] = ok.map((run, i) => {
    const pair: ExplicitFastqPair = {
      sample: names[i]!,
      r1: descriptor(run, run.mates[0], 1),
      r2: descriptor(run, run.mates[1], 2),
    };
    if (run.chemistryHint) pair.chemistryHint = run.chemistryHint;
    const role = opts.runRoles?.[run.runAccession];
    if (role) pair.role = role;
    // ENA's spot count: an AWS ODP `.sra` of this run must hold exactly this many.
    if (opts.readCount && run.readCount !== null) pair.inputSourceHints = { read_count: String(run.readCount) };
    return pair;
  });
  const payload: StagePayload = { pairs, sourceLabel: ENA_SOURCE_LABEL };
  const runName = suggestedRunName(ok);
  if (runName) payload.suggestedRunName = runName;
  return payload;
}
