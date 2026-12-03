import { shortSampleName, type SampleDisplayMap } from "../lib/sampleNames";

interface InspectSampleButtonProps {
  sample: string;
  displayMap?: SampleDisplayMap;
  onInspectSample?: (sample: string) => void;
}

/** A sample's short name as an inline "Inspect <sample>" ghost button, or plain text when inspection isn't wired. */
export function InspectSampleButton({ sample, displayMap, onInspectSample }: InspectSampleButtonProps) {
  const name = shortSampleName(displayMap, sample);
  if (!onInspectSample) return <span className="mono">{name}</span>;
  return (
    <button
      type="button"
      className="btn ghost sm mono"
      style={{ padding: "0 2px", fontSize: 11.5 }}
      title={`Inspect ${sample}`}
      onClick={() => onInspectSample(sample)}
    >
      {name}
    </button>
  );
}
