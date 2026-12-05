/**
 * Cloudflare Worker that lets twain-web read public NCBI SRA run files from the
 * AWS Open Data bucket, which serves no CORS headers.
 *
 * - Serves only `GET|HEAD /sra/{ACC}` for `ACC` matching `^[SED]RR\d{1,12}$`, and
 *   fetches only `https://sra-pub-run-odp.s3.amazonaws.com/sra/{ACC}/{ACC}`.
 *   Redirects are never followed, so no other host is reachable.
 * - Forwards only a syntax-checked single-range `Range` header upstream.
 * - Streams the body through without buffering and with caching disabled.
 * - Enforces `ALLOWED_ORIGINS` (plus localhost when `ALLOW_LOOPBACK = "true"`).
 *   Requests without `Origin` (curl) are served: the data is public.
 */

export interface SraProxyEnv {
  ALLOWED_ORIGINS?: string;
  ALLOW_LOOPBACK?: string;
}

/**
 * `cache: "no-store"` bypasses Cloudflare's cache for the subrequest. The runtime supports it
 * from compatibility date 2024-11-11; the default `workers-types` entrypoint omits it.
 */
export type UpstreamInit = RequestInit & { cache?: "no-store" };

export type UpstreamFetch = (input: string, init: UpstreamInit) => Promise<Response>;

const ODP_BASE = "https://sra-pub-run-odp.s3.amazonaws.com/sra";
const DEFAULT_ALLOWED_ORIGINS = "https://twain.eppi.center";
// Keep in step with `ODP_RUN_ACCESSION` in `web/src/lib/sraTransport.ts` (the planner never asks for others).
const ACCESSION = /^[SED]RR\d{1,12}$/;
const RANGE = /^bytes=(?:(\d{1,15})-(\d{1,15})?|-(\d{1,15}))$/;
const LOOPBACK_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/;
const PASSTHROUGH_STATUSES = new Set([200, 206, 304, 404, 416]);
const PASSTHROUGH_HEADERS = ["Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified"];
const EXPOSED_HEADERS = "Content-Length, Content-Range, Accept-Ranges, ETag";
const PREFLIGHT_MAX_AGE = "86400";

function isAllowedOrigin(origin: string, env: SraProxyEnv): boolean {
  const configured = (env.ALLOWED_ORIGINS ?? DEFAULT_ALLOWED_ORIGINS)
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (configured.includes(origin.toLowerCase())) return true;
  return env.ALLOW_LOOPBACK === "true" && LOOPBACK_ORIGIN.test(origin);
}

function corsHeaders(origin: string | null): Headers {
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
    headers.set("Access-Control-Expose-Headers", EXPOSED_HEADERS);
  }
  return headers;
}

function text(status: number, body: string, headers: Headers): Response {
  headers.set("Content-Type", "text/plain; charset=utf-8");
  return new Response(body, { status, headers });
}

/** A single `bytes=a-b`, `bytes=a-` or `bytes=-n` range, or `null` when malformed. */
function validRange(value: string): string | null {
  const m = RANGE.exec(value.trim());
  if (!m) return null;
  const [, start, end, suffix] = m;
  if (suffix !== undefined) return Number(suffix) > 0 ? `bytes=-${suffix}` : null;
  if (end !== undefined && Number(end) < Number(start)) return null;
  return `bytes=${start}-${end ?? ""}`;
}

function upstreamStatus(status: number): number {
  if (PASSTHROUGH_STATUSES.has(status)) return status;
  if (status === 403) return 404;
  if (status === 504) return 504;
  return 502;
}

export function createHandler(upstreamFetch: UpstreamFetch = (input, init) => fetch(input, init as RequestInit)) {
  return {
    async fetch(request: Request, env: SraProxyEnv): Promise<Response> {
      const origin = request.headers.get("Origin");
      if (origin !== null && !isAllowedOrigin(origin, env)) {
        return new Response("Origin not allowed", { status: 403, headers: { "Cache-Control": "no-store" } });
      }
      const headers = corsHeaders(origin);
      const method = request.method.toUpperCase();

      if (method === "OPTIONS") {
        headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
        headers.set("Access-Control-Allow-Headers", "Range");
        headers.set("Access-Control-Max-Age", PREFLIGHT_MAX_AGE);
        return new Response(null, { status: 204, headers });
      }
      if (method !== "GET" && method !== "HEAD") {
        headers.set("Allow", "GET, HEAD, OPTIONS");
        return text(405, "Method not allowed", headers);
      }

      const url = new URL(request.url);
      if (url.pathname === "/health") return text(200, "ok", headers);
      if (!url.pathname.startsWith("/sra/")) return text(404, "Not found", headers);

      const accession = url.pathname.slice("/sra/".length);
      if (request.url.includes("?") || !ACCESSION.test(accession)) {
        return text(400, "Expected /sra/{SRR|ERR|DRR accession} with no query string", headers);
      }

      const upstreamHeaders = new Headers();
      const rangeHeader = request.headers.get("Range");
      if (rangeHeader !== null) {
        const range = validRange(rangeHeader);
        if (range === null) return text(400, "Range must be a single bytes=a-b, bytes=a- or bytes=-n range", headers);
        upstreamHeaders.set("Range", range);
      }

      let upstream: Response;
      try {
        upstream = await upstreamFetch(`${ODP_BASE}/${accession}/${accession}`, {
          method,
          headers: upstreamHeaders,
          redirect: "manual",
          cache: "no-store",
        });
      } catch {
        return text(502, "Upstream request failed", headers);
      }

      const status = upstreamStatus(upstream.status);
      if (!PASSTHROUGH_STATUSES.has(upstream.status) || status === 404) {
        await upstream.body?.cancel().catch(() => {});
        const message =
          status === 404
            ? `${accession} is not in the AWS Open Data SRA bucket`
            : `Upstream returned ${upstream.status}`;
        return text(status, message, headers);
      }

      for (const name of PASSTHROUGH_HEADERS) {
        const value = upstream.headers.get(name);
        if (value !== null) headers.set(name, value);
      }
      headers.set("Content-Type", "application/octet-stream");
      const body = method === "HEAD" || status === 304 ? null : upstream.body;
      if (body === null) await upstream.body?.cancel().catch(() => {});
      return new Response(body, { status, headers });
    },
  };
}

export default createHandler();
