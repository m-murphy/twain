import { useRef } from "react";
import { Upload } from "lucide-react";
import { parseSampleSheetRows, splitSampleSheetText } from "../../lib/sampleSheet";
import { newLayerId, type SampleSheetLayer } from "../../lib/sampleSheetMerge";
import { listSampleSheetSniffers } from "../registry";
import type { SampleSheetAddActionProps, SampleSheetProducer, SampleSheetSniffer } from "../types";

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

function ManualUploadAction({ addLayers, onError }: SampleSheetAddActionProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const handleFiles = async (files: File[]) => {
    try {
      const layers: SampleSheetLayer[] = [];
      for (const f of files) {
        const layer = sampleSheetTextToLayer(await f.text(), f.name);
        if (layer.rows.length === 0) {
          onError(`No sample rows found in ${f.name}.`);
          continue;
        }
        layers.push(layer);
      }
      if (layers.length > 0) addLayers(layers);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Failed to parse sample sheet.");
    }
  };
  return (
    <>
      <button type="button" className="btn sm" onClick={() => inputRef.current?.click()}>
        <Upload size={13} /> Upload TSV / CSV
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        accept=".tsv,.csv,.txt"
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (files.length > 0) void handleFiles(files);
        }}
      />
    </>
  );
}

export const producer: SampleSheetProducer = {
  kind: "manual-upload",
  label: "Local file",
  order: 0,
  available: () => true,
  addAction: ManualUploadAction,
};
