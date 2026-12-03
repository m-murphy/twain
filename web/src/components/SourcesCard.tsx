import { useMemo, useState } from "react";
import { Copy } from "lucide-react";
import { INPUT_PROVIDER_LABELS, inputSourceLinks, summarizeInputSources } from "../lib/inputSources";
import { formatBytes } from "../lib/format";
import type { ResolverRegistry } from "../lib/remote/resolverRegistry";
import type { InputSourceRecord } from "../types";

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
