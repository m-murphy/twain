import type { DemuxSummary } from "../types";

type CounterKey = {
  [K in keyof DemuxSummary]: DemuxSummary[K] extends number ? K : never;
}[keyof DemuxSummary];
type NullableStringKey = "instrument_id" | "platform" | "flowcell_id" | "sequencing_run";

/** §C9 counter keys, in WASM emission order. */
const COUNTER_KEYS = [
  "input_pairs",
  "dropped_no_fwd_primer",
  "dropped_no_rev_primer",
  "dropped_mismatched_primers",
  "dropped_ambiguous_primer",
  "dropped_primer_dimer",
  "demuxed_pairs",
  "trimmed_readthrough",
  "dropped_short",
  "dropped_phix",
  "filtered_pairs",
  "loci_with_reads",
  "haplotypes",
  "pairs_in",
  "pairs_merged",
  "pairs_joined",
  "pairs_dropped_short",
  "pairs_dropped_overlap",
  "pairs_dropped_n",
  "pairs_dropped_ee",
  "evidence_bytes",
] as const satisfies readonly CounterKey[];

const NULLABLE_STRING_KEYS = [
  "instrument_id",
  "platform",
  "flowcell_id",
  "sequencing_run",
] as const satisfies readonly NullableStringKey[];

/**
 * Parse and validate the WASM demux summary JSON (§C9) for one sample.
 * Local copy of the twain-ts logic (twain-web imports the WASM directly, not twain-ts).
 * Throws naming the sample and key when any field is missing or has the wrong type.
 */
export function parseDemuxSummary(sample: string, json: string): DemuxSummary {
  const raw: unknown = JSON.parse(json);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`demux summary for ${sample}: expected a JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  const fail = (key: string, want: string): never => {
    throw new Error(
      `demux summary for ${sample}: "${key}" must be ${want}, got ${JSON.stringify(obj[key])}`
    );
  };

  const counters = {} as Record<CounterKey, number>;
  for (const key of COUNTER_KEYS) {
    const v = obj[key];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) fail(key, "a non-negative integer");
    counters[key] = v as number;
  }
  const strings = {} as Record<NullableStringKey, string | null>;
  for (const key of NULLABLE_STRING_KEYS) {
    const v = obj[key];
    if (v !== null && typeof v !== "string") fail(key, "a string or null");
    strings[key] = v as string | null;
  }
  for (const key of ["nextseq_used", "multiple_runs_in_file"]) {
    if (typeof obj[key] !== "boolean") fail(key, "a boolean");
  }
  if (typeof obj.chemistry_source !== "string") fail("chemistry_source", "a string");

  return {
    sample,
    ...counters,
    nextseq_used: obj.nextseq_used as boolean,
    chemistry_source: obj.chemistry_source as string,
    ...strings,
    multiple_runs_in_file: obj.multiple_runs_in_file as boolean,
  };
}
