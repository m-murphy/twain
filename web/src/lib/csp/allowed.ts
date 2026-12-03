import { connectSrc as deployedConnectSrc } from "virtual:twain-csp";

const SOURCE = /^https:\/\/(\*\.)?([^/:]+)(?::(\d+))?(\/.*)?$/i;

function matchesSource(url: URL, source: string, selfOrigin: string | undefined): boolean {
  if (source === "'self'") return selfOrigin !== undefined && url.origin === selfOrigin;
  const m = SOURCE.exec(source);
  if (!m) return false;
  const [, wildcard, host, port, path] = m;
  const domain = host!.toLowerCase();
  const urlHost = url.hostname.toLowerCase();
  if (wildcard ? !urlHost.endsWith(`.${domain}`) : urlHost !== domain) return false;
  // URL.port is "" for the scheme's default port; a source without a port only matches that.
  if ((port ?? "") !== url.port && !(port === "443" && url.port === "")) return false;
  if (path && path !== "/") {
    return path.endsWith("/") ? url.pathname.startsWith(path) : url.pathname === path;
  }
  return true;
}

/**
 * Whether the page's CSP `connect-src` would allow a fetch to `url`, using
 * CSP host-source semantics: `*.example.com` matches any subdomain depth but
 * not the apex, a source without a port matches only port 443, and plain
 * `http:` (or any non-HTTPS scheme) is always rejected. Defaults to the
 * deployed policy (registry plus `VITE_EXTRA_CONNECT_ORIGINS`).
 */
export function isOriginAllowed(
  url: string,
  connectSrc: readonly string[] = deployedConnectSrc,
  selfOrigin: string | undefined = globalThis.location?.origin,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  return connectSrc.some((source) => matchesSource(parsed, source, selfOrigin));
}
