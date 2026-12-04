/**
 * Builds the universe / cohort inputs sent with `queryResistanceBundle`.
 *
 * Only stable per-sample context goes to the worker (role, strain, plate, project, attributes),
 * which Rust needs for control validation. QC verdicts and the brush are applied in JS by
 * `aggregate.ts`, so changing either never triggers a re-projection.
 */
import type { ResistanceCohortConfig, ResistanceSampleContext, ResistanceUniverse } from "../resistanceBundle";
import type { SampleMeta, SampleQcRow } from "../../types";

export type BundleSampleInput = Pick<SampleQcRow, "sample" | "role"> & { strain?: string };

export interface ResistanceQueryInputs {
  universe: ResistanceUniverse;
  cohort: ResistanceCohortConfig;
  /** Stable string identity of the inputs (re-project only when it changes). */
  key: string;
}

const ROLE: Record<SampleQcRow["role"], ResistanceSampleContext["role"]> = {
  sample: "clinical",
  pos: "positive",
  neg: "negative",
};

export function buildResistanceQueryInputs(
  samples: readonly BundleSampleInput[],
  sampleMeta: Readonly<Record<string, SampleMeta | undefined>>
): ResistanceQueryInputs {
  const ctx: Record<string, ResistanceSampleContext> = {};
  for (const s of samples) {
    const meta = sampleMeta[s.sample];
    const entry: ResistanceSampleContext = { role: ROLE[s.role] };
    const strain = s.strain || meta?.strain;
    if (strain) entry.strain = strain;
    if (meta?.plate) entry.plate = meta.plate;
    if (meta?.well) entry.well = meta.well;
    if (meta?.project) entry.project = meta.project;
    if (meta?.attributes && Object.keys(meta.attributes).length > 0) entry.attributes = { ...meta.attributes };
    ctx[s.sample] = entry;
  }
  const universe: ResistanceUniverse = { samples: samples.map((s) => s.sample), markers: [] };
  const cohort: ResistanceCohortConfig = {
    samples: ctx,
    stratify_by: null,
    exclude_qc_fail: false,
    controls: "separate",
    scope: "all",
  };
  return { universe, cohort, key: JSON.stringify([universe.samples, ctx]) };
}

/** `rich_annotate.markers_schema_version` from a run's `provenance.json`; `null` when absent or unreadable. */
export function markersSchemaVersionFromProvenance(text: string): number | null {
  try {
    const v = (JSON.parse(text) as { rich_annotate?: { markers_schema_version?: unknown } } | null)?.rich_annotate
      ?.markers_schema_version;
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}
