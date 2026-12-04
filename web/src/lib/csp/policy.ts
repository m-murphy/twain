import { BASE_DIRECTIVES, HEADER_ONLY_DIRECTIVES, OTHER_HEADERS, REMOTE_ORIGINS, type RemoteOrigin } from "./registry";

/** Ordered directive name → sources. */
export type CspPolicy = ReadonlyArray<readonly [string, readonly string[]]>;

const ENV_NAME = "VITE_EXTRA_CONNECT_ORIGINS";
const HOST_PORT = /^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]*[a-z0-9])?(:(\d+))?$/;

function extraOriginProblem(value: string): string | null {
  if (!/^https:/i.test(value)) return "must use HTTPS (https://host[:port])";
  if (!/^https:\/\//i.test(value)) return "is malformed; expected https://host[:port]";
  const rest = value.slice("https://".length);
  if (rest.includes("/")) return "must not include a path; give only https://host[:port]";
  const m = HOST_PORT.exec(rest.toLowerCase());
  if (!m) return "is malformed; expected https://host[:port] or https://*.domain[:port]";
  if (m[6] !== undefined) {
    const port = Number(m[6]);
    if (port < 1 || port > 65535) return "has an invalid port (1-65535)";
  }
  return null;
}

/**
 * Parses `VITE_EXTRA_CONNECT_ORIGINS` (comma- or whitespace-separated) into
 * `connect-src` sources. Throws, naming every bad value, if any is not
 * `https://host[:port]` (wildcard subdomain allowed) with no path.
 */
export function parseExtraConnectOrigins(raw: string | undefined): string[] {
  const values = (raw ?? "").split(/[\s,]+/).filter(Boolean);
  const problems = values
    .map((value) => [value, extraOriginProblem(value)] as const)
    .filter((entry): entry is readonly [string, string] => entry[1] !== null);
  if (problems.length > 0) {
    const detail = problems.map(([value, problem]) => `  "${value}" ${problem}`).join("\n");
    throw new Error(`${ENV_NAME} contains invalid origins:\n${detail}`);
  }
  return values.map((value) => value.toLowerCase());
}

/**
 * Parses a build-time service URL: HTTPS only (plain HTTP is allowed only for
 * `localhost` / `127.0.0.1` to test a local Worker) and no credentials.
 * Throws, naming `envName`, when the value is not acceptable.
 */
function parseServiceUrl(envName: string, trimmed: string, options: { bare?: boolean } = {}): URL {
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${envName} "${trimmed}" is not a valid URL`);
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) {
    throw new Error(`${envName} "${trimmed}" must use HTTPS (plain HTTP is allowed only for localhost)`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`${envName} "${trimmed}" must not include credentials`);
  }
  if (options.bare && (parsed.search !== "" || trimmed.includes("?"))) {
    throw new Error(`${envName} "${trimmed}" must not include a query string`);
  }
  if (options.bare && (parsed.hash !== "" || trimmed.includes("#"))) {
    throw new Error(`${envName} "${trimmed}" must not include a fragment`);
  }
  return parsed;
}

/**
 * Validates `VITE_ANALYTICS_URL` and returns its origin for `connect-src`,
 * or `null` when unset. Throws if non-empty and not an HTTPS URL (plain HTTP
 * is allowed only for `localhost` / `127.0.0.1` to test a local receiver).
 */
export function parseAnalyticsOrigin(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  return parseServiceUrl("VITE_ANALYTICS_URL", trimmed).origin.toLowerCase();
}

/** The SRA proxy's origin (for `connect-src`) and base URL (no trailing slash). */
export interface SraProxyUrl {
  origin: string;
  baseUrl: string;
}

/**
 * Validates `VITE_SRA_PROXY_URL` (the `web/sra-odp-proxy` Worker), or returns
 * `null` when unset. Same rules as `VITE_ANALYTICS_URL`, and additionally no
 * query string or fragment, since run paths are appended to the base URL.
 */
export function parseSraProxyUrl(raw: string | undefined): SraProxyUrl | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  const parsed = parseServiceUrl("VITE_SRA_PROXY_URL", trimmed, { bare: true });
  const origin = parsed.origin.toLowerCase();
  return { origin, baseUrl: `${origin}${parsed.pathname.replace(/\/+$/, "")}` };
}

/** Builds the full policy from the base directives, the registry and the extras. */
export function buildPolicy(
  extraConnectOrigins: readonly string[] = [],
  registry: readonly RemoteOrigin[] = REMOTE_ORIGINS,
): CspPolicy {
  return BASE_DIRECTIVES.map(([name, base]) => {
    const sources = [...base];
    for (const entry of registry) {
      if (entry.directive === name && !sources.includes(entry.source)) sources.push(entry.source);
    }
    if (name === "connect-src") {
      for (const extra of extraConnectOrigins) if (!sources.includes(extra)) sources.push(extra);
    }
    return [name, sources] as const;
  });
}

/** Renders the policy for a response header, or for `<meta>` (header-only directives dropped). */
export function renderPolicy(policy: CspPolicy, delivery: "header" | "meta"): string {
  return policy
    .filter(([name]) => delivery === "header" || !HEADER_ONLY_DIRECTIVES.has(name))
    .map(([name, sources]) => [name, ...sources].join(" "))
    .join("; ");
}

/** The policy's `connect-src` sources. */
export function connectSources(policy: CspPolicy): string[] {
  return [...(policy.find(([name]) => name === "connect-src")?.[1] ?? [])];
}

/** Renders the Cloudflare Pages / Netlify `_headers` file. */
export function renderHeadersFile(policy: CspPolicy): string {
  const headers: Array<readonly [string, string]> = [
    ["Content-Security-Policy", renderPolicy(policy, "header")],
    ...OTHER_HEADERS,
  ];
  return `/*\n${headers.map(([name, value]) => `  ${name}: ${value}`).join("\n")}\n`;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/**
 * Inserts `<meta http-equiv="Content-Security-Policy">` at the top of
 * `<head>`, before any script. If `<head>` opens with `<meta charset>`, the
 * CSP goes right after it so the charset stays within the first 1024 bytes.
 */
export function injectMetaCsp(html: string, metaPolicy: string): string {
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (!head) throw new Error("Cannot inject the CSP <meta>: index.html has no <head> element");
  let at = head.index + head[0].length;
  const charset = /^\s*<meta\s+charset=[^>]*>/i.exec(html.slice(at));
  if (charset) at += charset[0].length;
  const tag = `\n    <meta http-equiv="Content-Security-Policy" content="${escapeAttr(metaPolicy)}">`;
  return html.slice(0, at) + tag + html.slice(at);
}
