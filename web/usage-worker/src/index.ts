/**
 * Cloudflare Worker receiver for twain-web anonymous usage records.
 *
 * - Accepts POST with a single usage record or `{ v: 1, batch: [...] }`.
 * - Never reads IP addresses, User-Agent, Accept-Language, Referer, or cookies.
 * - Reads only Cloudflare's edge `request.cf.country` (2-letter ISO code) for
 *   aggregate country-level counts on `visit` and `run` records.
 * - Validates every categorical fact and numeric total against `allowed-facts.json`
 *   and upserts daily aggregates into D1 (`counts` and `totals`).
 * - Keep `observability.enabled = false` in wrangler.jsonc and never enable Logpush.
 */
import allowed from "./allowed-facts.json";
import { createPayloadFilter } from "./facts";

export interface UsageWorkerEnv {
  DB: D1Database;
}

const filterPayload = createPayloadFilter(allowed);
const MAX_BODY_BYTES = 32_768;

const UPSERT_COUNT =
  "INSERT INTO counts (day, metric, value, n) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (day, metric, value) DO UPDATE SET n = n + excluded.n";
const UPSERT_TOTAL =
  "INSERT INTO totals (day, metric, total, n) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (day, metric) DO UPDATE SET total = total + excluded.total, n = n + excluded.n";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Cache-Control": "no-store",
};

function parseJson(text: string): unknown {
  if (text.length === 0 || text.length > MAX_BODY_BYTES) return null;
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
      if (request.method !== "POST") {
        return new Response(null, { status: 405, headers: CORS_HEADERS });
      }

      const text = await request.text();
      const parsed = parseJson(text);
      const cfCountry = (request as Request & { cf?: { country?: unknown } }).cf?.country;
      const aggregated = filter(parsed, cfCountry);
      if (aggregated === null) {
        return new Response(null, { status: 400, headers: CORS_HEADERS });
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
        await env.DB.batch(statements);
      }

      return new Response(null, { status: 204, headers: CORS_HEADERS });
    },
  };
}

export default createHandler();
