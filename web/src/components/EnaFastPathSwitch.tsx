import { Zap } from "lucide-react";
import { ENA_FASTQ_HOST } from "../lib/ena/endpoints";

/**
 * The ENA tab's note on download speed: whether this deployment has the AWS Open Data fast path
 * (an SRA proxy), and when it does, the "Fast download via AWS Open Data" switch.
 */
export function EnaFastPathSwitch({
  proxyBaseUrl,
  on,
  onChange,
}: {
  /** `sraProxyBaseUrl()`: `null` when the deployment has no proxy. */
  proxyBaseUrl: string | null;
  on: boolean;
  onChange(on: boolean): void;
}) {
  if (!proxyBaseUrl) {
    return (
      <div className="bs-list-sub" style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <Zap size={12} />
        Fast downloads from AWS Open Data aren't available in this deployment. Runs download as <code>.fastq.gz</code>{" "}
        from <code>{ENA_FASTQ_HOST}</code>, one sample at a time.
      </div>
    );
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
      <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: "var(--fg)", cursor: "pointer" }}>
        <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} />
        <Zap size={13} style={{ color: "var(--brand)" }} />
        Fast download via AWS Open Data
      </label>
      <div className="bs-list-sub" style={{ paddingLeft: 22 }}>
        {on
          ? "Fast downloads are available in this deployment: each paired run downloads as one smaller .sra file from the AWS Open Data mirror, several samples at a time. A run that isn't there, or can't be read, falls back to ENA on its own."
          : `Fast downloads are available in this deployment but switched off: runs download as .fastq.gz from ${ENA_FASTQ_HOST}, one sample at a time.`}
      </div>
    </div>
  );
}
