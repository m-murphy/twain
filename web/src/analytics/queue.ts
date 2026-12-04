/**
 * Offline queue for sanitized usage records.
 *
 * Only stores already-sanitized UsageRecord payloads (never timestamps, IDs,
 * or lab data). Capped at MAX_QUEUED_RECORDS so offline use never bloats
 * localStorage, and cleared immediately if the user opts out.
 */
import type { UsageRecord } from "./payload";
import type { PreferenceStorage } from "./status";

export const QUEUE_STORAGE_KEY = "twain:usage-queue";
export const MAX_QUEUED_RECORDS = 50;
export const MAX_BATCH_SIZE = 25;

function isValidQueuedItem(value: unknown): value is UsageRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.v === 1 &&
    (rec.kind === "visit" || rec.kind === "run" || rec.kind === "session")
  );
}

export function readQueuedRecords(storage: PreferenceStorage | undefined): UsageRecord[] {
  try {
    const raw = storage?.getItem(QUEUE_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidQueuedItem).slice(-MAX_QUEUED_RECORDS);
  } catch {
    return [];
  }
}

export function writeQueuedRecords(
  storage: PreferenceStorage | undefined,
  records: readonly UsageRecord[],
): void {
  try {
    if (!storage) return;
    const trimmed = records.slice(-MAX_QUEUED_RECORDS);
    if (trimmed.length === 0) {
      storage.removeItem(QUEUE_STORAGE_KEY);
    } else {
      storage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(trimmed));
    }
  } catch {
    // Storage quota or private browsing restrictions — fail silently.
  }
}

export function enqueueRecords(
  storage: PreferenceStorage | undefined,
  incoming: readonly UsageRecord[],
): UsageRecord[] {
  const next = [...readQueuedRecords(storage), ...incoming].slice(-MAX_QUEUED_RECORDS);
  writeQueuedRecords(storage, next);
  return next;
}

export function clearQueuedRecords(storage: PreferenceStorage | undefined): void {
  try {
    storage?.removeItem(QUEUE_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}
