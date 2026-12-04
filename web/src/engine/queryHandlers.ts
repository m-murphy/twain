/**
 * Worker-side handlers for the warm query worker messages. Pure over an injected cache and
 * projection engine, so `worker.ts` wires in OPFS + WASM and tests wire in fakes.
 */
import type { OutputFileRef, RunOutputCache } from "./queryCache";
import type { ResistanceExportFormat } from "../lib/resistanceBundle";

export type { OutputFileRef } from "./queryCache";

export interface ResistanceQueryFiles {
  aaCalls: OutputFileRef;
  aaVariants?: OutputFileRef | null;
  aaHaplotypes?: OutputFileRef | null;
  alleles?: OutputFileRef | null;
  haplotypes?: OutputFileRef | null;
}

export type QueryWorkerPayload =
  | {
      type: "query_resistance_bundle";
      runId: string;
      files: ResistanceQueryFiles;
      policyJson: string;
      universeJson?: string | null;
      cohortJson?: string | null;
    }
  | {
      type: "query_project_alleles";
      runId: string;
      files: { alleles: OutputFileRef; haplotypes: OutputFileRef };
      policyJson: string;
      referenceFasta?: string | null;
      trfMaskFasta?: string | null;
    }
  | {
      type: "query_project_resistance";
      runId: string;
      files: ResistanceQueryFiles;
      policyJson: string;
      format: ResistanceExportFormat;
      universeJson?: string | null;
      cohortJson?: string | null;
    }
  | {
      type: "invalidate_query_cache";
      /** `null`/omitted clears everything. */
      runId?: string | null;
    };

export type QueryMessageType = QueryWorkerPayload["type"];

export const QUERY_MESSAGE_TYPES: ReadonlySet<string> = new Set<QueryMessageType>([
  "query_resistance_bundle",
  "query_project_alleles",
  "query_project_resistance",
  "invalidate_query_cache",
]);

export function isQueryPayload(msg: { type: string }): msg is QueryWorkerPayload {
  return QUERY_MESSAGE_TYPES.has(msg.type);
}

interface WasmProjectOutput {
  primary_tsv: string;
  uncollapsed_tsv: string;
  report_json: string;
  free?(): void;
}

/** The WASM projection entry points the handlers need (same signatures as `@twain-wasm`). */
export interface QueryEngine {
  project_resistance_bundle_wasm(
    aa_calls_tsv: string,
    aa_variants_tsv?: string | null,
    alleles_tsv?: string | null,
    haplotypes_tsv?: string | null,
    policy_json?: string | null,
    universe_json?: string | null,
    cohort_json?: string | null
  ): string;
  project_resistance_export_wasm(
    aa_calls_tsv: string,
    aa_haplotypes_tsv: string | null | undefined,
    aa_variants_tsv: string | null | undefined,
    alleles_tsv: string | null | undefined,
    haplotypes_tsv: string | null | undefined,
    policy_json: string | null | undefined,
    format: string,
    universe_json?: string | null,
    cohort_json?: string | null
  ): WasmProjectOutput;
  project_alleles_tsv(
    alleles_tsv: string,
    haplotypes_tsv: string,
    policy_json?: string | null,
    reference_fasta?: string | null,
    trf_mask_fasta?: string | null
  ): WasmProjectOutput;
}

const METRIC_POLICY_KEYS = [
  "min_aln_identity",
  "min_aln_score",
  "max_log10_tail",
  "max_chimera_score",
  "max_crosstalk_p",
  "max_plate_match_frac",
  "max_damage_delta",
  "max_single_read_ratio",
  "max_stutter_rate",
];

/** `true` when the policy sets any quantitative cutoff (Rust `FilterPolicy::has_metric_thresholds`). */
export function policyNeedsMetrics(policyJson: string): boolean {
  try {
    const p = JSON.parse(policyJson) as Record<string, unknown>;
    return METRIC_POLICY_KEYS.some((k) => p[k] !== undefined && p[k] !== null);
  } catch {
    return false;
  }
}

class FileLoader {
  hits = 0;
  readonly filesRead: string[] = [];
  constructor(
    private readonly cache: RunOutputCache,
    private readonly runId: string
  ) {}
  async load(ref: OutputFileRef): Promise<string>;
  async load(ref: OutputFileRef | null | undefined): Promise<string | null>;
  async load(ref: OutputFileRef | null | undefined): Promise<string | null> {
    if (!ref) return null;
    const { text, hit } = await this.cache.get(this.runId, ref);
    if (hit) this.hits++;
    else this.filesRead.push(ref.opfsKey);
    return text;
  }
}

function projectReply(out: WasmProjectOutput, loader: FileLoader): Record<string, unknown> {
  try {
    return {
      primaryTsv: out.primary_tsv,
      uncollapsedTsv: out.uncollapsed_tsv,
      reportJson: out.report_json,
      cacheHits: loader.hits,
      filesRead: loader.filesRead,
    };
  } finally {
    out.free?.();
  }
}

/** Runs one query message and returns the reply fields (without `id` / `ok`). */
export async function handleQueryMessage(
  msg: QueryWorkerPayload,
  cache: RunOutputCache,
  engine: QueryEngine
): Promise<Record<string, unknown>> {
  if (msg.type === "invalidate_query_cache") {
    cache.invalidate(msg.runId ?? null);
    return {};
  }
  const loader = new FileLoader(cache, msg.runId);

  if (msg.type === "query_project_alleles") {
    const [alleles, haplotypes] = await Promise.all([loader.load(msg.files.alleles), loader.load(msg.files.haplotypes)]);
    const out = engine.project_alleles_tsv(
      alleles,
      haplotypes,
      msg.policyJson,
      msg.referenceFasta ?? null,
      msg.trfMaskFasta ?? null
    );
    return projectReply(out, loader);
  }

  const metrics = policyNeedsMetrics(msg.policyJson);
  const f = msg.files;

  if (msg.type === "query_resistance_bundle") {
    const [aaCalls, aaVariants, alleles, haplotypes] = await Promise.all([
      loader.load(f.aaCalls),
      loader.load(f.aaVariants),
      metrics ? loader.load(f.alleles) : null,
      metrics ? loader.load(f.haplotypes) : null,
    ]);
    const bundleJson = engine.project_resistance_bundle_wasm(
      aaCalls,
      aaVariants,
      alleles,
      haplotypes,
      msg.policyJson,
      msg.universeJson ?? null,
      msg.cohortJson ?? null
    );
    return { bundleJson, cacheHits: loader.hits, filesRead: loader.filesRead };
  }

  const [aaCalls, aaVariants, aaHaplotypes, alleles, haplotypes] = await Promise.all([
    loader.load(f.aaCalls),
    msg.format === "novel" ? loader.load(f.aaVariants) : null,
    msg.format === "resmarker_mhap" ? loader.load(f.aaHaplotypes) : null,
    metrics ? loader.load(f.alleles) : null,
    metrics ? loader.load(f.haplotypes) : null,
  ]);
  const out = engine.project_resistance_export_wasm(
    aaCalls,
    aaHaplotypes,
    aaVariants,
    alleles,
    haplotypes,
    msg.policyJson,
    msg.format,
    msg.universeJson ?? null,
    msg.cohortJson ?? null
  );
  return projectReply(out, loader);
}
