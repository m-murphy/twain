/**
 * Pure fact and numeric-total extraction and allowlist validation.
 *
 * Shared between the Cloudflare Worker and the web app's schema tests so
 * every real record is verified against the exact filter running in production.
 */

export interface AllowedFacts {
  readonly values: Readonly<Record<string, readonly string[]>>;
  readonly patterns: Readonly<Record<string, string>>;
  readonly totals: Readonly<Record<string, number>>;
}

export type Fact = readonly [metric: string, value: string];
export type TotalObservation = readonly [metric: string, amount: number];

export const MAX_FACTS_PER_RECORD = 200;
export const MAX_BATCH_RECORDS = 25;

const RECORD_KINDS = new Set(["visit", "run", "session"]);
const COUNTRY_RE = /^[A-Z]{2}$/;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalizes Cloudflare's `request.cf.country` to a 2-letter ISO code or `"unknown"`. */
export function normalizeCountry(raw: unknown): string {
  if (typeof raw !== "string") return "unknown";
  const upper = raw.trim().toUpperCase();
  if (upper === "XX" || upper === "T1") return "unknown";
  return COUNTRY_RE.test(upper) ? upper : "unknown";
}

export interface AggregatedPayload {
  /** Map key: `${metric}\0${value}` -> count increment. */
  readonly counts: ReadonlyArray<readonly [metric: string, value: string, n: number]>;
  /** Aggregated numeric totals: [metric, totalSum, observationCount]. */
  readonly totals: ReadonlyArray<readonly [metric: string, total: number, n: number]>;
  /** Number of disallowed/invalid facts or totals dropped across the payload. */
  readonly dropped: number;
  /** Number of valid records processed. */
  readonly recordCount: number;
}

function collectCategoricalFacts(
  value: unknown,
  path: string,
  out: Fact[],
): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectCategoricalFacts(item, path, out);
    }
  } else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (path === "" && key === "totals") continue;
      collectCategoricalFacts(item, path === "" ? key : `${path}.${key}`, out);
    }
  } else {
    out.push([path, String(value)]);
  }
}

export function createPayloadFilter(
  allowed: AllowedFacts,
): (payload: unknown, country?: unknown) => AggregatedPayload | null {
  const values = new Map(
    Object.entries(allowed.values).map(([metric, list]) => [metric, new Set(list)]),
  );
  const patterns = new Map(
    Object.entries(allowed.patterns).map(([metric, pattern]) => [metric, new RegExp(pattern)]),
  );
  const totalCaps = new Map(Object.entries(allowed.totals));

  const isAllowedFact = ([metric, value]: Fact): boolean =>
    values.get(metric)?.has(value) === true || patterns.get(metric)?.test(value) === true;

  return (payload: unknown, rawCountry?: unknown): AggregatedPayload | null => {
    if (!isRecord(payload)) return null;

    let records: unknown[];
    if (Array.isArray(payload.batch)) {
      if (payload.batch.length === 0 || payload.batch.length > MAX_BATCH_RECORDS) return null;
      records = payload.batch;
    } else if (typeof payload.kind === "string" && RECORD_KINDS.has(payload.kind)) {
      records = [payload];
    } else {
      return null;
    }

    const country = normalizeCountry(rawCountry);
    const countMap = new Map<string, [string, string, number]>();
    const totalMap = new Map<string, [number, number]>();
    let dropped = 0;
    let recordCount = 0;

    const addCount = (metric: string, value: string, n = 1) => {
      const key = `${metric}\0${value}`;
      const existing = countMap.get(key);
      if (existing) {
        existing[2] += n;
      } else {
        countMap.set(key, [metric, value, n]);
      }
    };

    const addTotal = (metric: string, amount: number) => {
      const existing = totalMap.get(metric);
      if (existing) {
        existing[0] += amount;
        existing[1] += 1;
      } else {
        totalMap.set(metric, [amount, 1]);
      }
    };

    for (const item of records) {
      if (!isRecord(item) || typeof item.kind !== "string" || !RECORD_KINDS.has(item.kind)) {
        dropped += 1;
        continue;
      }
      recordCount += 1;

      const rawFacts: Fact[] = [];
      collectCategoricalFacts(item, "", rawFacts);
      let keptForRecord = 0;
      for (const fact of rawFacts) {
        if (keptForRecord < MAX_FACTS_PER_RECORD && isAllowedFact(fact)) {
          addCount(fact[0], fact[1], 1);
          keptForRecord += 1;
        } else {
          dropped += 1;
        }
      }

      if (item.kind === "visit") {
        addCount("geo.visit_country", country, 1);
      } else if (item.kind === "run") {
        addCount("geo.run_country", country, 1);
      }

      if (item.totals !== undefined) {
        if (!isRecord(item.totals)) {
          dropped += 1;
        } else {
          for (const [metric, rawVal] of Object.entries(item.totals)) {
            const cap = totalCaps.get(metric);
            if (
              cap !== undefined &&
              typeof rawVal === "number" &&
              Number.isInteger(rawVal) &&
              rawVal >= 0 &&
              rawVal <= cap
            ) {
              addTotal(metric, rawVal);
            } else {
              dropped += 1;
            }
          }
        }
      }
    }

    if (recordCount === 0) return null;

    return {
      counts: [...countMap.values()],
      totals: [...totalMap.entries()].map(([metric, [sum, n]]) => [metric, sum, n] as const),
      dropped,
      recordCount,
    };
  };
}
