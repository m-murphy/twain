import type { CallStatus, ResistanceCall } from "../src/lib/resistanceBundle";

/** A projected call with sensible defaults (sensitive `K`, one target, drug_resistance / cq_aq). */
export function call(
  sample: string,
  marker: string,
  status: CallStatus,
  freqs: Record<string, number> = {},
  extra: Partial<ResistanceCall> = {}
): ResistanceCall {
  const [gene, pos] = marker.split(":") as [string, string];
  const sens = extra.sensitive_aa ?? "K";
  const total = Object.keys(freqs).length > 0 ? 100 : 0;
  return {
    sample,
    gene,
    gene_id: gene,
    plasmodb_id: gene,
    aa_position: Number(pos),
    ref_aa: sens,
    sensitive_aa: sens,
    genotype: ".",
    status,
    aa_counts: ".",
    allele_freqs: freqs,
    allele_reads: Object.fromEntries(Object.entries(freqs).map(([a, f]) => [a, Math.round(f * total)])),
    total_reads: total,
    artefact_reads: 0,
    no_call_reads: 0,
    pre_filter_reads: total,
    mutant_wsaf: total > 0 ? 1 - (freqs[sens] ?? 0) : null,
    n_targets: 1,
    targets: ["T1"],
    concordant: true,
    concordance: total > 0 ? "single_target" : "na",
    max_delta_wsaf: null,
    wsaf_divergent: false,
    no_call_reason: "",
    target_breakdown: "",
    flags: [],
    category: "drug_resistance",
    group: "cq_aq",
    tier: ".",
    ...extra,
  };
}
