import { useRef } from "react";
import { Upload } from "lucide-react";
import type { SampleSheetLayer } from "../../lib/sampleSheetMerge";
import { sampleSheetTextToLayer } from "../textLayer";
import type { SampleSheetAddActionProps, SampleSheetProducer } from "../types";

export { sampleSheetTextToLayer };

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

const producer: SampleSheetProducer = {
  kind: "manual-upload",
  label: "Local file",
  order: 0,
  available: () => true,
  addAction: ManualUploadAction,
};

export default producer;
