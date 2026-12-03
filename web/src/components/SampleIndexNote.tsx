import type { SampleIndexInfo } from "../lib/indexContext";
import { shortSampleName, type SampleDisplayMap } from "../lib/sampleNames";

interface SampleIndexNoteProps {
  info: SampleIndexInfo;
  displayMap?: SampleDisplayMap;
  onInspectSample?: (sample: string) => void;
}

/** i7/i5 index pair and shared-index partners for one sample (context only, not QC evidence). */
export function SampleIndexNote({ info, displayMap, onInspectSample }: SampleIndexNoteProps) {
  const rows: { label: "i7" | "i5"; seq?: string; id?: string; partners: string[] }[] = [
    { label: "i7", seq: info.i7, id: info.i7Id, partners: info.sharesI7With },
    { label: "i5", seq: info.i5, id: info.i5Id, partners: info.sharesI5With },
  ];
  return (
    <div className="inspector-note" aria-label="Index pair">
      {rows
        .filter((r) => r.seq)
        .map((r) => (
          <div key={r.label} style={{ marginBottom: 2 }}>
            <div>
              <span style={{ fontWeight: 600, color: "var(--fg)" }}>{r.label}</span>{" "}
              <code className="mono">{r.seq}</code>
              {r.id ? <span style={{ color: "var(--fg-3)" }}> ({r.id})</span> : null}
            </div>
            {r.partners.length > 0 && (
              <div style={{ fontSize: 11.5 }}>
                shares {r.label} with{" "}
                {r.partners.map((p, i) => (
                  <span key={p}>
                    {i > 0 ? ", " : ""}
                    {onInspectSample ? (
                      <button
                        type="button"
                        className="btn ghost sm mono"
                        style={{ padding: "0 2px", fontSize: 11.5 }}
                        title={`Inspect ${p}`}
                        onClick={() => onInspectSample(p)}
                      >
                        {shortSampleName(displayMap, p)}
                      </button>
                    ) : (
                      <span className="mono">{shortSampleName(displayMap, p)}</span>
                    )}
                  </span>
                ))}
              </div>
            )}
          </div>
        ))}
    </div>
  );
}
