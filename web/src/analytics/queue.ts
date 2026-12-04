/**
 * Offline queue for sanitized usage records.
 *
 * Only stores already-sanitized UsageRecord payloads paired with an ephemeral
 * local-only queue id and retry count (never sent over the wire). Operations
 * re-read storage before writing so concurrent enqueues or opt-out clears are
 * never overwritten by an in-flight flush.
 */
import type { UsageRecord } from "./payload";
import type { PreferenceStorage } from "./status";

export const QUEUE_STORAGE_KEY = "twain:usage-queue";
export const MAX_QUEUED_RECORDS = 50;
/** Keep batches small so D1 stays well under Free-tier per-invocation query limits. */
export const MAX_BATCH_SIZE = 5;
export const MAX_BATCH_BYTES = 24_000;
export const MAX_RETRY_ATTEMPTS = 8;

export interface QueuedUsageItem {
  readonly id: string;
  readonly attempts: number;
  readonly record: UsageRecord;
}

let localCounter = 0;

function makeQueueId(): string {
  localCounter += 1;
  return `${Date.now().toString(36)}-${localCounter.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function isValidUsageRecord(value: unknown): value is UsageRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.v === 1 &&
    (rec.kind === "visit" || rec.kind === "run" || rec.kind === "session")
  );
}

function normalizeQueueEntry(value: unknown): QueuedUsageItem | null {
  if (isValidUsageRecord(value)) {
    return { id: makeQueueId(), attempts: 0, record: value };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.id === "string" &&
    obj.id.length > 0 &&
    isValidUsageRecord(obj.record)
  ) {
    const attempts =
      typeof obj.attempts === "number" && Number.isInteger(obj.attempts) && obj.attempts >= 0
        ? obj.attempts
        : 0;
    return { id: obj.id, attempts, record: obj.record };
  }
  return null;
}

export function readQueuedItems(storage: PreferenceStorage | undefined): QueuedUsageItem[] {
  try {
    const raw = storage?.getItem(QUEUE_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: QueuedUsageItem[] = [];
    for (const item of parsed) {
      const norm = normalizeQueueEntry(item);
      if (norm) out.push(norm);
    }
    return out.slice(-MAX_QUEUED_RECORDS);
  } catch {
    return [];
  }
}

export function readQueuedRecords(storage: PreferenceStorage | undefined): UsageRecord[] {
  return readQueuedItems(storage).map((item) => item.record);
}

export function writeQueuedItems(
  storage: PreferenceStorage | undefined,
  items: readonly QueuedUsageItem[],
): void {
  try {
    if (!storage) return;
    const trimmed = items.slice(-MAX_QUEUED_RECORDS);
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
): QueuedUsageItem[] {
  const wrapped: QueuedUsageItem[] = incoming.map((record) => ({
    id: makeQueueId(),
    attempts: 0,
    record,
  }));
  const next = [...readQueuedItems(storage), ...wrapped].slice(-MAX_QUEUED_RECORDS);
  writeQueuedItems(storage, next);
  return next;
}

/** Re-reads storage and removes only the specified queue IDs, preserving any newer items. */
export function removeQueuedByIds(
  storage: PreferenceStorage | undefined,
  ids: ReadonlySet<string>,
): QueuedUsageItem[] {
  const current = readQueuedItems(storage);
  const next = current.filter((item) => !ids.has(item.id));
  writeQueuedItems(storage, next);
  return next;
}

/** Re-reads storage, increments retry attempts for specified IDs, and drops items past MAX_RETRY_ATTEMPTS. */
export function recordQueuedFailures(
  storage: PreferenceStorage | undefined,
  ids: ReadonlySet<string>,
): QueuedUsageItem[] {
  const current = readQueuedItems(storage);
  const next: QueuedUsageItem[] = [];
  for (const item of current) {
    if (!ids.has(item.id)) {
      next.push(item);
      continue;
    }
    const attempts = item.attempts + 1;
    if (attempts < MAX_RETRY_ATTEMPTS) {
      next.push({ ...item, attempts });
    }
  }
  writeQueuedItems(storage, next);
  return next;
}

/** Selects the next batch respecting both MAX_BATCH_SIZE and MAX_BATCH_BYTES. */
export function sliceNextBatch(items: readonly QueuedUsageItem[]): QueuedUsageItem[] {
  const batch: QueuedUsageItem[] = [];
  let bytes = 32; // wrapper overhead `{"v":1,"batch":[...]}`
  const encoder = new TextEncoder();
  for (const item of items) {
    if (batch.length >= MAX_BATCH_SIZE) break;
    const itemBytes = encoder.encode(JSON.stringify(item.record)).byteLength + 1;
    if (batch.length > 0 && bytes + itemBytes > MAX_BATCH_BYTES) break;
    batch.push(item);
    bytes += itemBytes;
  }
  return batch;
}

export function clearQueuedRecords(storage: PreferenceStorage | undefined): void {
  try {
    storage?.removeItem(QUEUE_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}
