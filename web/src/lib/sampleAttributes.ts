import type { SampleMeta } from "../types";

/** Most extra study-metadata columns kept per sheet. */
export const MAX_ATTRIBUTE_COLUMNS = 32;
/** Longest attribute value kept, in characters. */
export const MAX_ATTRIBUTE_VALUE_LENGTH = 128;
const MAX_ATTRIBUTE_KEY_LENGTH = 64;

const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const SECRET_LIKE = /(?:token|secret|password|passwd|api[_-]?key|auth|bearer|credential)/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

const clean = (raw: string) => raw.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();

/**
 * The attribute key for a sheet header cell, or `null` when the header must be dropped: empty,
 * a prototype key, or secret-like (`token`, `password`, `api_key` …).
 */
export function attributeKeyFromHeader(raw: string): string | null {
  const key = clean(raw).slice(0, MAX_ATTRIBUTE_KEY_LENGTH);
  if (!key || PROTOTYPE_KEYS.has(key) || PROTOTYPE_KEYS.has(key.toLowerCase())) return null;
  if (SECRET_LIKE.test(key)) return null;
  return key;
}

/** A cleaned attribute value (control chars and runs of whitespace collapsed, capped), or `undefined` when empty. */
export function sanitizeAttributeValue(raw: string): string | undefined {
  const v = clean(raw).slice(0, MAX_ATTRIBUTE_VALUE_LENGTH);
  return v || undefined;
}

/**
 * Picks the attribute columns of a sheet header: each `[columnIndex, key]` for headers that pass
 * `attributeKeyFromHeader`, skipping `excluded` columns and case-insensitive duplicate keys
 * (first wins), capped at `MAX_ATTRIBUTE_COLUMNS`.
 */
export function attributeColumns(header: readonly string[], excluded: ReadonlySet<number>): Array<[number, string]> {
  const out: Array<[number, string]> = [];
  const seen = new Set<string>();
  header.forEach((cell, i) => {
    if (excluded.has(i) || out.length >= MAX_ATTRIBUTE_COLUMNS) return;
    const key = attributeKeyFromHeader(cell);
    if (!key || seen.has(key.toLowerCase())) return;
    seen.add(key.toLowerCase());
    out.push([i, key]);
  });
  return out;
}

/**
 * Sanitizes a stored or untrusted attribute map: keeps plain string values under safe keys, applies
 * the same caps as sheet parsing, and returns `undefined` when nothing survives.
 */
export function sanitizeSampleAttributes(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  let n = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (n >= MAX_ATTRIBUTE_COLUMNS) break;
    if (typeof v !== "string") continue;
    const key = attributeKeyFromHeader(k);
    const value = sanitizeAttributeValue(v);
    if (!key || value === undefined || seen.has(key.toLowerCase())) continue;
    seen.add(key.toLowerCase());
    out[key] = value;
    n++;
  }
  return n > 0 ? out : undefined;
}

/** A categorical metadata field a cohort can be grouped by. */
export interface StratifiableField {
  /** `plate`, `project`, or `attributes.<key>`. */
  id: string;
  /** Display label: the field or attribute key. */
  label: string;
  source: "builtin" | "attribute";
  /** Distinct non-empty values, sorted. */
  values: string[];
  /** Samples with a non-empty value. */
  coverage: number;
}

export const MIN_STRATA = 2;
export const MAX_STRATA = 30;

/** The value of a stratifiable field (`plate`, `project`, `attributes.<key>`) for one sample, if set. */
export function stratumValue(meta: SampleMeta | undefined, fieldId: string): string | undefined {
  if (!meta) return undefined;
  if (fieldId === "plate") return meta.plate || undefined;
  if (fieldId === "project") return meta.project || undefined;
  if (fieldId.startsWith("attributes.")) {
    const key = fieldId.slice("attributes.".length);
    return Object.hasOwn(meta.attributes ?? {}, key) ? meta.attributes![key] || undefined : undefined;
  }
  return undefined;
}

/**
 * Categorical fields a cohort can be stratified by: `plate` and `project`, then attribute keys,
 * each kept only with 2–30 distinct non-empty values. Attribute keys sort by coverage (desc), then key.
 */
export function getStratifiableFields(metas: Iterable<SampleMeta>): StratifiableField[] {
  const list = [...metas];
  const collect = (get: (m: SampleMeta) => string | undefined) => {
    const values = new Set<string>();
    let coverage = 0;
    for (const m of list) {
      const v = get(m);
      if (!v) continue;
      values.add(v);
      coverage++;
    }
    return { values: [...values].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })), coverage };
  };
  const keep = (f: { values: string[] }) => f.values.length >= MIN_STRATA && f.values.length <= MAX_STRATA;

  const builtins: StratifiableField[] = (["plate", "project"] as const)
    .map((id) => ({ id, label: id, source: "builtin" as const, ...collect((m) => m[id]) }))
    .filter(keep);

  const keys = new Set<string>();
  for (const m of list) for (const k of Object.keys(m.attributes ?? {})) keys.add(k);
  const attributes: StratifiableField[] = [...keys]
    .map((key) => ({
      id: `attributes.${key}`,
      label: key,
      source: "attribute" as const,
      ...collect((m) => (Object.hasOwn(m.attributes ?? {}, key) ? m.attributes![key] : undefined)),
    }))
    .filter(keep)
    .sort((a, b) => b.coverage - a.coverage || a.label.localeCompare(b.label));

  return [...builtins, ...attributes];
}
