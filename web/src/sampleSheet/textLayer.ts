import { parseSampleSheetRows, splitSampleSheetText } from "../lib/sampleSheet";
import { newLayerId, type SampleSheetLayer } from "../lib/sampleSheetMerge";
import { listSampleSheetSniffers } from "./sniffersRegistry";
import type { SampleSheetSniffer } from "./types";

/**
 * Builds a `manual-upload` layer from sheet text. Sniffer plug-ins get first refusal (e.g. Illumina
 * SampleSheets); otherwise the generic long-format / grid parser runs, with the file name (minus
 * extension) as the fallback plate name.
 */
export function sampleSheetTextToLayer(
  text: string,
  fileName: string,
  sniffers: SampleSheetSniffer[] = listSampleSheetSniffers()
): SampleSheetLayer {
  const base = { id: newLayerId(), kind: "manual-upload" as const, label: fileName, fetchedAt: Date.now() };
  for (const s of sniffers) {
    const hit = s.sniff(text, fileName);
    if (hit) {
      return {
        ...base,
        label: hit.label ?? fileName,
        rows: hit.rows,
        rowOrder: hit.rowOrder,
        ...(hit.sheetVersion ? { sheetVersion: hit.sheetVersion } : {}),
      };
    }
  }
  const fallbackPlateName = fileName.replace(/\.[^.]+$/, "") || undefined;
  return { ...base, rows: parseSampleSheetRows(splitSampleSheetText(text), { fallbackPlateName }), rowOrder: false };
}
