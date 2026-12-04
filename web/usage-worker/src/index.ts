/**
 * Cloudflare Worker receiver for twain-web anonymous usage records.
 *
 * - Accepts POST with a single usage record or `{ v: 1, batch: [...] }`.
 * - Enforces `ALLOWED_ORIGINS` (plus localhost when `ALLOW_LOOPBACK = "true"`).
 * - Never reads IP addresses, User-Agent, Accept-Language, Referer, or cookies.
 * - Reads only Cloudflare's edge `request.cf.country` (2-letter ISO code) for
 *   aggregate country-level counts on `visit` and completed `new-run` records.
 * - Validates every categorical fact and numeric total against `allowed-facts.json`
 *   and upserts daily aggregates into D1 (`counts` and `totals`).
 * - Keep `observability.enabled = false` in wrangler.jsonc and never enable Logpush.
 */
import allowed from "./allowed-facts.json";
import { createPayloadFilter } from "./facts";

export interface UsageWorkerEnv {
  DB: D1Database;
  ALLOWED_ORIGINS?: string;
  ALLOW_LOOPBACK?: string;
}

const filterPayload = createPayloadFilter(allowed);
const MAX_BODY_BYTES = 32_768;
const TEXT_ENCODER = new TextEncoder();

const UPSERT_COUNT =
  "INSERT INTO counts (day, metric, value, n) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (day, metric, value) DO UPDATE SET n = n + excluded.n";
const UPSERT_TOTAL =
  "INSERT INTO totals (day, metric, total, n) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (day, metric) DO UPDATE SET total = total + excluded.total, n = n + excluded.n";

function isLoopbackOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    );
  } catch {
    return false;
  }
}

export function resolveAllowedOrigin(
  requestOrigin: string | null,
  env: Pick<UsageWorkerEnv, "ALLOWED_ORIGINS" | "ALLOW_LOOPBACK">,
): { allowed: boolean; corsOrigin: string | null } {
  const configured = (env.ALLOWED_ORIGINS ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  // If ALLOWED_ORIGINS is not configured, fall back to open CORS (dev/test convenience).
  if (configured.length === 0) {
    return { allowed: true, corsOrigin: "*" };
  }

  if (!requestOrigin) {
    return { allowed: false, corsOrigin: null };
  }

  const normalized = requestOrigin.trim().toLowerCase();
  if (configured.includes(normalized)) {
    return { allowed: true, corsOrigin: requestOrigin };
  }
  if (env.ALLOW_LOOPBACK === "true" && isLoopbackOrigin(normalized)) {
    return { allowed: true, corsOrigin: requestOrigin };
  }
  return { allowed: false, corsOrigin: null };
}

function responseHeaders(corsOrigin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "Cache-Control": "no-store",
  };
  if (corsOrigin) {
    headers["Access-Control-Allow-Origin"] = corsOrigin;
    if (corsOrigin !== "*") {
      headers["Vary"] = "Origin";
    }
  }
  return headers;
}

function parseJson(text: string): unknown {
  if (text.length === 0) return null;
  if (TEXT_ENCODER.encode(text).byteLength > MAX_BODY_BYTES) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export function createHandler(
  filter = filterPayload,
  now = () => new Date(),
) {
  return {
    async fetch(request: Request, env: UsageWorkerEnv): Promise<Response> {
      const originCheck = resolveAllowedOrigin(request.headers.get("Origin"), env);
      const headers = responseHeaders(originCheck.corsOrigin);

      if (request.method !== "POST") {
        return new Response(null, { status: 405, headers });
      }

      if (!originCheck.allowed) {
        return new Response(null, { status: 403, headers });
      }

      const contentLength = request.headers.get("Content-Length");
      if (contentLength !== null) {
        const declared = Number(contentLength);
        if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
          return new Response(null, { status: 413, headers });
        }
      }

      const text = await request.text();
      if (TEXT_ENCODER.encode(text).byteLength > MAX_BODY_BYTES) {
        return new Response(null, { status: 413, headers });
      }

      const parsed = parseJson(text);
      const cfCountry = (request as Request & { cf?: { country?: unknown } }).cf?.country;
      const aggregated = filter(parsed, cfCountry);
      if (aggregated === null) {
        return new Response(null, { status: 400, headers });
      }

      const day = now().toISOString().slice(0, 10);
      const statements: D1PreparedStatement[] = [];

      for (const [metric, value, n] of aggregated.counts) {
        statements.push(env.DB.prepare(UPSERT_COUNT).bind(day, metric, value, n));
      }
      if (aggregated.dropped > 0) {
        statements.push(
          env.DB.prepare(UPSERT_COUNT).bind(day, "receiver.dropped", "facts", aggregated.dropped),
        );
      }
      for (const [metric, total, n] of aggregated.totals) {
        statements.push(env.DB.prepare(UPSERT_TOTAL).bind(day, metric, total, n));
      }

      if (statements.length > 0) {
        try {
          await env.DB.batch(statements);
        } catch {
          return new Response(null, { status: 503, headers });
        }
      }

      return new Response(null, { status: 204, headers });
    },
  };
}

export default createHandler();
