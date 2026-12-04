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
  readonly scalarFields: Readonly<Record<string, readonly string[]>>;
  readonly arrayFields: Readonly<Record<string, readonly string[]>>;
}

export const MAX_BATCH_RECORDS = 10;
export const MAX_ARRAY_ITEMS_PER_FIELD = 32;

const RECORD_KINDS = new Set(["visit", "run", "session"]);
const COUNTRY_RE = /^[A-Z]{2}$/;

const NEW_RUN_TOTAL_KEYS = new Set([
  "run.samples",
  "run.samplesPassed",
  "run.failedSamples",
  "run.readPairs",
  "run.mergedPairs",
  "run.loci",
  "run.calls",
  "run.elapsedSec",
]);
const RECALL_TOTAL_KEYS = new Set(["recall.elapsedSec"]);
const REANNOTATE_TOTAL_KEYS = new Set(["reannotate.elapsedSec"]);
const SESSION_TOTAL_KEYS = new Set(["session.durationSec", "session.exports"]);

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPrimitive(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

/** Normalizes Cloudflare's `request.cf.country` to a 2-letter ISO code or `"unknown"`. */
export function normalizeCountry(raw: unknown): string {
  if (typeof raw !== "string") return "unknown";
  const upper = raw.trim().toUpperCase();
  if (upper === "XX" || upper === "T1") return "unknown";
  return COUNTRY_RE.test(upper) ? upper : "unknown";
}

export interface AggregatedPayload {
  readonly counts: ReadonlyArray<readonly [metric: string, value: string, n: number]>;
  readonly totals: ReadonlyArray<readonly [metric: string, total: number, n: number]>;
  readonly dropped: number;
  readonly recordCount: number;
}

function allowedTotalKeysFor(item: Readonly<Record<string, unknown>>): ReadonlySet<string> | null {
  if (item.kind === "session") return SESSION_TOTAL_KEYS;
  if (item.kind === "run" && item.outcome === "complete") {
    if (item.runKind === "new-run") return NEW_RUN_TOTAL_KEYS;
    if (item.runKind === "recall") return RECALL_TOTAL_KEYS;
    if (item.runKind === "reannotate") return REANNOTATE_TOTAL_KEYS;
  }
  return null;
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
  const scalarFieldsByKind = new Map(
    Object.entries(allowed.scalarFields).map(([kind, list]) => [kind, new Set(list)]),
  );
  const arrayFieldsByKind = new Map(
    Object.entries(allowed.arrayFields).map(([kind, list]) => [kind, new Set(list)]),
  );

  const isAllowedValue = (metric: string, value: string): boolean =>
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

      const scalarFields = scalarFieldsByKind.get(item.kind) ?? new Set<string>();
      const arrayFields = arrayFieldsByKind.get(item.kind) ?? new Set<string>();

      // Flat, non-recursive validation: scalar fields must be primitives, array fields
      // must be arrays of primitives and are deduplicated per record.
      for (const [key, rawVal] of Object.entries(item)) {
        if (key === "totals") continue;

        if (scalarFields.has(key)) {
          if (isPrimitive(rawVal) && isAllowedValue(key, String(rawVal))) {
            addCount(key, String(rawVal), 1);
          } else {
            dropped += 1;
          }
          continue;
        }

        if (arrayFields.has(key)) {
          if (!Array.isArray(rawVal)) {
            dropped += 1;
            continue;
          }
          const seenForField = new Set<string>();
          let acceptedForField = 0;
          for (const elem of rawVal) {
            if (
              acceptedForField < MAX_ARRAY_ITEMS_PER_FIELD &&
              isPrimitive(elem) &&
              isAllowedValue(key, String(elem))
            ) {
              const s = String(elem);
              if (!seenForField.has(s)) {
                seenForField.add(s);
                acceptedForField += 1;
                addCount(key, s, 1);
              }
            } else {
              dropped += 1;
            }
          }
          continue;
        }

        // Unknown key for this record kind.
        dropped += 1;
      }

      if (item.kind === "visit") {
        addCount("geo.visit_country", country, 1);
      } else if (item.kind === "run" && item.runKind === "new-run" && item.outcome === "complete") {
        addCount("geo.run_country", country, 1);
      }

      if (item.totals !== undefined) {
        if (!isRecord(item.totals)) {
          dropped += 1;
        } else {
          const permittedKeys = allowedTotalKeysFor(item);
          for (const [metric, rawVal] of Object.entries(item.totals)) {
            const cap = totalCaps.get(metric);
            if (
              permittedKeys?.has(metric) &&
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
