/**
 * Runtime access to the SRA proxy (`web/sra-odp-proxy`) configured at build time with
 * `VITE_SRA_PROXY_URL`. The main thread reads this to plan the AWS Open Data fast path;
 * workers receive fully built URLs in fetch plans and never read it.
 */
import { parseSraProxyUrl } from "./csp/policy";

/**
 * The proxy base URL (no trailing slash), or `null` when the build has no proxy and the
 * fast path is off. The build already rejects invalid values; one that slips through
 * (for example a stubbed env in tests) counts as unconfigured.
 */
export function sraProxyBaseUrl(raw: string | undefined = import.meta.env.VITE_SRA_PROXY_URL): string | null {
  try {
    return parseSraProxyUrl(raw)?.baseUrl ?? null;
  } catch {
    return null;
  }
}

/** The proxy URL serving a run's `.sra` file from the AWS Open Data bucket. */
export function sraProxyRunUrl(baseUrl: string, runAccession: string): string {
  return `${baseUrl}/sra/${encodeURIComponent(runAccession)}`;
}
