import { useMemo, useState } from "react";
import { Copy } from "lucide-react";
import {
  INPUT_PROVIDER_LABELS,
  inputSourceLinks,
  summarizeInputSources,
  summarizeTransports,
  type RunTransports,
} from "../lib/inputSources";
import { formatBytes } from "../lib/format";
import { FALLBACK_REASON_LABELS, TRANSPORT_LABELS } from "../lib/sraTransport";
import type { ResolverRegistry } from "../lib/remote/resolverRegistry";
import type { InputSourceRecord, SraBlobChecksum } from "../types";

/**
 * The `.sra`'s blob-checksum check, named by its kind: `crcVerified` (provenance's `crc_verified`)
 * means every blob's CRC-32 or MD5 matched; `kind` (`sra_blob_checksum`) says which.
 */
export function blobChecksumLabel(crcVerified: boolean, kind: SraBlobChecksum | undefined): { label: string; title: string } {
  if (crcVerified) {
    const label = kind === "crc32" ? "CRC-32 ✓" : kind === "md5" ? "MD5 ✓" : "blob checksums ✓";
    return { label, title: "Every blob's checksum matched" };
  }
  if (kind === "mixed") return { label: "some blobs without checksums", title: "Not every column of the archive stores blob checksums" };
  return { label: "no blob checksums", title: "The archive carries no blob checksums (common for recent runs)" };
}

/** Links beyond this many are summarised as "+N more"; per-sample links stay in the inspector. */
const MAX_LINKS = 6;

/** Run Detail summary of where the run's FASTQs came from, generic across providers. */
export function SourcesCard({
  inputSources,
  registry,
}: {
  inputSources: readonly InputSourceRecord[];
  registry: Pick<ResolverRegistry, "presentInputSource" | "citeInputSources">;
}) {
  const rows = useMemo(() => summarizeInputSources(inputSources), [inputSources]);
  const links = useMemo(() => inputSourceLinks(inputSources, registry), [inputSources, registry]);
  const citations = useMemo(() => registry.citeInputSources(inputSources), [inputSources, registry]);
  const transports = useMemo(() => summarizeTransports(inputSources), [inputSources]);
  const [copied, setCopied] = useState<string | null>(null);
  const copy = (provider: string, text: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopied(provider);
        window.setTimeout(() => setCopied((c) => (c === provider ? null : c)), 2000);
      })
      .catch(() => {});
  };

  return (
    <div className="card">
      <div className="card-head">
        <div className="card-title">Sources</div>
        <span style={{ fontSize: 12, color: "var(--fg-2)" }}>
          Where this run's FASTQs came from (also recorded in provenance.json)
        </span>
      </div>
      <table className="data-table compact">
        <thead>
          <tr>
            <th>Provider</th>
            <th className="num">Samples</th>
            <th className="num">Bytes</th>
            <th className="num">Size verified</th>
            <th className="num">MD5 verified</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.provider}>
              <td>{INPUT_PROVIDER_LABELS[r.provider]}</td>
              <td className="num">{r.samples.toLocaleString()}</td>
              <td className="num" title={r.unknownBytes > 0 ? `${r.unknownBytes} file size(s) unknown` : undefined}>
                {formatBytes(r.bytes)}
                {r.unknownBytes > 0 ? "+" : ""}
              </td>
              <td className="num">
                {r.bytesVerified}/{r.mates}
              </td>
              <td className="num">
                {r.md5Verified}/{r.mates}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {transports && <TransportsSection transports={transports} />}
      {links.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px", marginTop: 10, fontSize: 12 }}>
          {links.slice(0, MAX_LINKS).map((l) => (
            <a key={l.href} href={l.href} target="_blank" rel="noopener noreferrer">
              {l.label}
            </a>
          ))}
          {links.length > MAX_LINKS && (
            <span style={{ color: "var(--fg-3)" }}>+{links.length - MAX_LINKS} more in the sample inspector</span>
          )}
        </div>
      )}
      {citations.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px", marginTop: 8, fontSize: 12 }}>
          {citations.map((c) => (
            <button
              key={c.provider}
              type="button"
              className="inline-link"
              title={c.text}
              onClick={() => copy(c.provider, c.text)}
            >
              <Copy size={12} /> {copied === c.provider ? "Copied" : c.label}
              {citations.length > 1 ? ` (${INPUT_PROVIDER_LABELS[c.provider]})` : ""}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const subtle = { color: "var(--fg-2)" } as const;

/** ENA runs: how each sample's reads arrived (AWS Open Data `.sra` or ENA FASTQ) and why any fell back. */
function TransportsSection({ transports }: { transports: RunTransports }) {
  const fellBack = transports.fallbacks.reduce((n, f) => n + f.samples, 0);
  return (
    <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 6, fontSize: 12 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px" }}>
        <span style={{ fontWeight: 600 }}>Transport</span>
        {transports.byTransport.map((t) => (
          <span key={t.transport}>
            {TRANSPORT_LABELS[t.transport]}: {t.samples.toLocaleString()} {t.samples === 1 ? "sample" : "samples"}
          </span>
        ))}
      </div>
      {fellBack > 0 && (
        <div style={subtle}>
          {fellBack.toLocaleString()} fell back to ENA:{" "}
          {transports.fallbacks.map((f) => `${FALLBACK_REASON_LABELS[f.reason]} ×${f.samples}`).join(", ")}
        </div>
      )}
      <details>
        <summary style={{ cursor: "pointer", ...subtle }}>Per-sample transport</summary>
        <table className="data-table compact" style={{ marginTop: 6 }}>
          <thead>
            <tr>
              <th>Sample</th>
              <th>Transport</th>
              <th>File</th>
              <th className="num">Size</th>
              <th>MD5 (streamed)</th>
              <th>Verified</th>
              <th>Fell back because</th>
            </tr>
          </thead>
          <tbody>
            {transports.samples.map((s) => {
              const c = s.container;
              return (
                <tr key={s.sample}>
                  <td>{s.sample}</td>
                  <td>{TRANSPORT_LABELS[s.transport]}</td>
                  <td className="mono">
                    {c?.uri ? (
                      <a href={c.uri} target="_blank" rel="noopener noreferrer" title="The .sra in the AWS Open Data bucket">
                        {c.name}
                      </a>
                    ) : (
                      (c?.name ?? "–")
                    )}
                  </td>
                  <td className="num">{c && c.bytes !== null ? formatBytes(c.bytes) : "–"}</td>
                  <td className="mono" title={c?.md5 ? "Computed while streaming; AWS Open Data publishes no MD5 to check it against" : undefined}>
                    {c?.md5 ?? "–"}
                  </td>
                  <td>
                    {c ? (
                      <>
                        <span title="Bytes received equal the response's Content-Length">{c.bytesVerified ? "size ✓" : "size –"}</span>
                        {" · "}
                        <span title={blobChecksumLabel(c.crcVerified, s.blobChecksum).title}>
                          {blobChecksumLabel(c.crcVerified, s.blobChecksum).label}
                        </span>
                      </>
                    ) : (
                      "–"
                    )}
                  </td>
                  <td>{s.fallbackReason ? FALLBACK_REASON_LABELS[s.fallbackReason] : "–"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </details>
    </div>
  );
}
