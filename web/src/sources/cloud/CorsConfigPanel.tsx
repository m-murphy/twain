import { useState } from "react";
import { Check, Copy } from "lucide-react";
import {
  CORS_PROVIDER_LABELS,
  generateCorsConfig,
  type CorsAccess,
  type CorsProvider,
} from "../../lib/cloud/corsConfig";

export interface CorsConfigPanelProps {
  /** Provider to show first (the likely one for the failing host). */
  provider: CorsProvider;
  access?: CorsAccess;
  /** Defaults to the page origin. */
  origin?: string;
  bucket?: string;
}

const PROVIDERS = Object.keys(CORS_PROVIDER_LABELS) as CorsProvider[];

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn sm ghost"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? "Copied" : "Copy"}
    </button>
  );
}

/** Provider-specific, copy-paste bucket CORS configuration pre-filled with the twain origin. */
export function CorsConfigPanel({ provider, access = "read-only", origin, bucket }: CorsConfigPanelProps) {
  const [selected, setSelected] = useState<CorsProvider>(provider);
  const config = generateCorsConfig({
    provider: selected,
    access,
    origin: origin ?? globalThis.location?.origin ?? "https://twain.eppi.center",
    bucket,
  });
  return (
    <div className="cloud-cors">
      <div className="cloud-cors-head">
        <span style={{ fontWeight: 550 }}>
          {access === "read-only" ? "Read-only" : "Read-write"} CORS configuration for {config.origin}
        </span>
        <div className="cloud-segmented" role="tablist" aria-label="Storage provider">
          {PROVIDERS.map((p) => (
            <button
              key={p}
              type="button"
              role="tab"
              aria-selected={selected === p}
              className={selected === p ? "active" : ""}
              onClick={() => setSelected(p)}
            >
              {CORS_PROVIDER_LABELS[p]}
            </button>
          ))}
        </div>
      </div>
      <div className="cloud-hint">{config.instructions}</div>
      {config.snippets.map((s) => (
        <div key={s.label} className="cloud-snippet">
          <div className="cloud-snippet-head">
            <span>
              {s.label}
              {s.fileName ? <code> {s.fileName}</code> : null}
            </span>
            <CopyButton text={s.text} />
          </div>
          <pre>{s.text}</pre>
        </div>
      ))}
    </div>
  );
}
