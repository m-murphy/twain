import type { Plugin } from "vite";
import {
  buildPolicy,
  connectSources,
  injectMetaCsp,
  parseAnalyticsOrigin,
  parseExtraConnectOrigins,
  parseSraProxyUrl,
  renderHeadersFile,
  renderPolicy,
} from "../src/lib/csp/policy";

const VIRTUAL_ID = "virtual:twain-csp";
const RESOLVED_ID = `\0${VIRTUAL_ID}`;

/**
 * Generates the CSP from the remote origin registry. In production builds it
 * emits `_headers` and injects the `<meta>` CSP at the top of `<head>` (after
 * `<meta charset>`, before any script). The dev server gets no meta CSP (HMR needs inline scripts and
 * `ws:`). In every mode it serves `virtual:twain-csp` with the deployed
 * `connect-src` for `isOriginAllowed`. The analytics and SRA proxy origins
 * are appended to `connect-src` when configured. Invalid
 * `VITE_EXTRA_CONNECT_ORIGINS`, `VITE_ANALYTICS_URL` or `VITE_SRA_PROXY_URL`
 * values throw here, which fails the build.
 */
export function twainCspPlugin(
  options: { extraConnectOrigins?: string; analyticsUrl?: string; sraProxyUrl?: string } = {},
): Plugin {
  const extras = parseExtraConnectOrigins(options.extraConnectOrigins);
  const analyticsOrigin = parseAnalyticsOrigin(options.analyticsUrl);
  const sraProxyOrigin = parseSraProxyUrl(options.sraProxyUrl)?.origin ?? null;
  const services = [analyticsOrigin, sraProxyOrigin].filter((origin): origin is string => origin !== null);
  const policy = buildPolicy([...extras, ...services]);
  return {
    name: "twain-csp",
    resolveId(id) {
      return id === VIRTUAL_ID ? RESOLVED_ID : undefined;
    },
    load(id) {
      if (id !== RESOLVED_ID) return undefined;
      return `export const connectSrc = Object.freeze(${JSON.stringify(connectSources(policy))});\n`;
    },
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        if (ctx.server) return html;
        return injectMetaCsp(html, renderPolicy(policy, "meta"));
      },
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "_headers", source: renderHeadersFile(policy) });
    },
  };
}
