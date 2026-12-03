/** Helpers shared by every ENA Portal API call: TSV parsing and the unreachable-ENA message. */
import { isOriginAllowed } from "../csp/allowed";

/**
 * Parses an ENA Portal API TSV body into one record per row, keyed by the header line. Cells are
 * trimmed; a cell missing from a short row reads as "".
 */
export function parseEnaTsv(text: string): Record<string, string>[] {
  const [header, ...lines] = text.split(/\r?\n/).filter((l) => l.length > 0);
  if (!header) return [];
  const cols = header.split("\t").map((c) => c.trim());
  return lines.map((line) => {
    const cells = line.split("\t");
    return Object.fromEntries(cols.map((c, i) => [c, (cells[i] ?? "").trim()]));
  });
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/**
 * Explains a fetch to ENA that failed before any response: the browser blocked it (an extension,
 * a content blocker, the page's Content Security Policy) or the network is down. When the CSP
 * `connect-src` doesn't allow the URL's origin, says so and how a self-hosted copy fixes it.
 * `connectSrc` defaults to the deployed policy.
 */
export function enaUnreachableMessage(url: string, connectSrc?: readonly string[]): string {
  const origin = originOf(url);
  const base =
    "The browser blocked access to ENA, or the network is unavailable. " +
    `Check your connection and any extension or content blocker that might block ${origin}.`;
  const allowed = connectSrc === undefined ? isOriginAllowed(url) : isOriginAllowed(url, connectSrc);
  if (allowed) return base;
  return (
    `${base} This copy of twain's Content Security Policy doesn't allow ${origin}; ` +
    "if you host twain yourself, add it to VITE_EXTRA_CONNECT_ORIGINS and rebuild."
  );
}
