/**
 * Sample-sheet layers from a delivery manifest: its metadata columns (`delivery-manifest`) and the
 * optional sample sheet it links to (`s3-companion`). Both sit in the manual precedence tier and
 * are tied to the staging. Source references carry only the query-free URL.
 */
import type { SampleSheetRow } from "../sampleSheet";
import { newLayerId, type SampleSheetLayer } from "../sampleSheetMerge";
import { sampleSheetTextToLayer } from "../../sampleSheet/textLayer";
import type { SampleSheetSniffer } from "../../sampleSheet/types";
import type { ManifestSampleSheet } from "./deliveryManifest";

/** The manifest's metadata rows for staged samples, or `null` when there are none. */
export function manifestMetadataLayer(
  rows: readonly SampleSheetRow[],
  label: string,
  stagedSampleIds: readonly string[]
): SampleSheetLayer | null {
  const staged = new Set(stagedSampleIds);
  const kept = rows.filter((r) => staged.has(r.sample));
  if (kept.length === 0) return null;
  return {
    id: newLayerId(),
    kind: "delivery-manifest",
    label,
    fetchedAt: Date.now(),
    rows: kept,
    rowOrder: false,
    tiedToStaging: true,
  };
}

/** A layer from the fetched sample-sheet text, or `null` when it has no sample rows. */
export function sampleSheetUrlLayer(
  text: string,
  sheet: ManifestSampleSheet,
  sniffers?: SampleSheetSniffer[]
): SampleSheetLayer | null {
  const layer = sampleSheetTextToLayer(text, sheet.fileName, sniffers);
  if (layer.rows.length === 0) return null;
  return { ...layer, kind: "s3-companion", tiedToStaging: true, sourceRef: { url: sheet.displayUrl } };
}
