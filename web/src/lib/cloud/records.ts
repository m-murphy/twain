/** Narrowing helpers for parsed JSON and other untrusted values. */

/** A plain object (not `null`, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The first of `keys` whose value is an array, e.g. `{ "samples": [...] }`; `undefined` when none is. */
export function firstArrayField(record: Record<string, unknown>, keys: readonly string[]): unknown[] | undefined {
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) return value;
  }
  return undefined;
}
