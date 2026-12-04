import type { SampleSheetRow } from "../lib/sampleSheet";
import { layersToSourceRefs, mergeLayers, type SampleSheetLayer } from "../lib/sampleSheetMerge";
import type { RunRecord, SampleMeta, SampleSheetSourceRef } from "../types";
import { sampleSheetTextToLayer } from "./textLayer";

export interface AttachedSampleSheet {
  sampleMeta: Record<string, SampleMeta>;
  sampleSheetSources: SampleSheetSourceRef[];
  /** Rows of the attached file that matched the run's samples. */
  matchedRows: number;
  /** Fields where the file disagreed with the run's existing metadata (existing values kept). */
  conflicts: number;
  hasDensities: boolean;
  /** Study-metadata attribute keys the file added that the run had on no sample before (sorted). */
  attributeKeys: string[];
}

/**
 * Run Detail "attach plate map": the run's existing metadata is a manual-tier layer added first,
 * and the uploaded file is merged behind it, so it fills gaps without replacing known values.
 */
export function attachSampleSheetToRun(
  run: Pick<RunRecord, "sampleNames" | "sampleMeta" | "sampleSheetSources">,
  text: string,
  fileName: string
): AttachedSampleSheet {
  const existingRows: SampleSheetRow[] = Object.entries(run.sampleMeta ?? {}).map(([sample, meta]) => {
    const { sample: _s, sheetSampleId: _id, ...rest } = meta;
    return { ...rest, sample };
  });
  const existing: SampleSheetLayer = {
    id: "existing",
    kind: "manual-upload",
    label: "Existing metadata",
    rows: existingRows,
    rowOrder: false,
  };
  const added = sampleSheetTextToLayer(text, fileName);
  const staged = [...new Set([...run.sampleNames, ...Object.keys(run.sampleMeta ?? {})])];
  const merge = mergeLayers([existing, added], staged);
  const matchedRows = merge.matchCounts[added.id]?.matched ?? 0;
  if (matchedRows === 0) {
    return {
      sampleMeta: run.sampleMeta,
      sampleSheetSources: run.sampleSheetSources ?? [],
      matchedRows: 0,
      conflicts: 0,
      hasDensities: false,
      attributeKeys: [],
    };
  }

  const sampleMeta: Record<string, SampleMeta> = {};
  for (const [sample, meta] of Object.entries(merge.metaBySample)) {
    const prior = run.sampleMeta?.[sample];
    const next: SampleMeta = { ...meta };
    // The existing layer's "sheet ID" is the run's own sample ID; keep the original sheet ID instead.
    if (merge.provenance[sample]?.sheetSampleId === existing.id) {
      if (prior?.sheetSampleId) next.sheetSampleId = prior.sheetSampleId;
      else delete next.sheetSampleId;
    }
    sampleMeta[sample] = next;
  }
  const addedSamples = new Set(merge.rowTargets[added.id]?.flat() ?? []);
  const priorKeys = new Set(Object.values(run.sampleMeta ?? {}).flatMap((m) => Object.keys(m.attributes ?? {})));
  const attributeKeys = new Set<string>();
  for (const prov of Object.values(merge.attributeProvenance)) {
    for (const [key, layerId] of Object.entries(prov)) {
      if (layerId === added.id && !priorKeys.has(key)) attributeKeys.add(key);
    }
  }
  const touchesAdded = (c: { values: Array<{ layerId: string }> }) => c.values.some((v) => v.layerId === added.id);
  return {
    sampleMeta,
    sampleSheetSources: [...(run.sampleSheetSources ?? []), ...layersToSourceRefs([added], merge)],
    matchedRows,
    conflicts: merge.conflicts.filter(touchesAdded).length + merge.attributeConflicts.filter(touchesAdded).length,
    hasDensities: [...addedSamples].some((s) => merge.provenance[s]?.density === added.id),
    attributeKeys: [...attributeKeys].sort(),
  };
}
