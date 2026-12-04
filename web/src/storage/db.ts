import { isShareableUrl } from "../lib/secrets";
import { normalizeInputSources } from "../lib/inputSources";
import { sanitizeSampleAttributes } from "../lib/sampleAttributes";
import {
  EXPORT_PROVIDERS,
  type CustomPanelRecord,
  type ExportProvider,
  type ExportReceipt,
  type PriorDbRecord,
  type RunRecord,
  type SampleMeta,
} from "../types";
import {
  finiteNum,
  normalizeDemuxSummary,
  normalizeFailedSamples,
  normalizeFunnelTotals,
  normalizeSampleSheetSources,
} from "./recordFormat";

export { normalizeDemuxSummary, normalizeFunnelTotals } from "./recordFormat";

const EXPORT_PROVIDER_SET: ReadonlySet<string> = new Set(EXPORT_PROVIDERS);

/**
 * Keeps only the declared `ExportReceipt` fields, so nothing a destination stashed by mistake
 * (a token, a signed link) is kept. Returns `null` for anything that isn't a receipt.
 */
export function normalizeExportReceipt(raw: unknown): ExportReceipt | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.provider !== "string" || !EXPORT_PROVIDER_SET.has(r.provider)) return null;
  if (typeof r.destinationId !== "string" || typeof r.exportedAt !== "string") return null;
  const receipt: ExportReceipt = {
    provider: r.provider as ExportProvider,
    destinationId: r.destinationId,
    destinationLabel: typeof r.destinationLabel === "string" ? r.destinationLabel : r.destinationId,
    exportedAt: r.exportedAt,
    includedEvidence: Boolean(r.includedEvidence),
    files: Array.isArray(r.files)
      ? r.files
          .filter((f): f is Record<string, unknown> => !!f && typeof f === "object")
          .map((f) => ({ path: String(f.path ?? ""), bytes: finiteNum(f.bytes), ok: Boolean(f.ok) }))
      : [],
    partial: Boolean(r.partial),
  };
  if (typeof r.webUrl === "string" && isShareableUrl(r.webUrl)) {
    receipt.webUrl = r.webUrl;
  }
  return receipt;
}

/** Sanitizes each sample's stored `attributes` map, dropping it when nothing safe remains. */
function normalizeSampleMeta(raw: unknown): Record<string, SampleMeta> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, SampleMeta> = {};
  for (const [sample, meta] of Object.entries(raw as Record<string, SampleMeta>)) {
    if (!meta || typeof meta !== "object" || !("attributes" in meta)) {
      out[sample] = meta;
      continue;
    }
    const { attributes, ...rest } = meta;
    const clean = sanitizeSampleAttributes(attributes);
    out[sample] = clean ? { ...rest, attributes: clean } : rest;
  }
  return out;
}

/** Migrates legacy IndexedDB `RunRecord` objects safely on read. */
export function normalizeRunRecord(run: RunRecord): RunRecord {
  const demuxSummaries = Array.isArray(run.demuxSummaries)
    ? run.demuxSummaries.map(normalizeDemuxSummary)
    : [];
  const qc = run.qc
    ? {
        ...run.qc,
        funnel: normalizeFunnelTotals(run.qc.funnel),
      }
    : run.qc;
  const sampleMeta = normalizeSampleMeta(run.sampleMeta);
  const sampleSheetSources = normalizeSampleSheetSources(run.sampleSheetSources);
  const { sampleSheetSources: _raw, ...rest } = run;
  const normalized: RunRecord = {
    ...rest,
    sampleMeta,
    demuxSummaries,
    qc,
    ...(sampleSheetSources ? { sampleSheetSources } : {}),
  };
  if (run.exports !== undefined) {
    normalized.exports = Array.isArray(run.exports)
      ? run.exports.map(normalizeExportReceipt).filter((r): r is ExportReceipt => r !== null)
      : [];
  }
  if (run.failedSamples !== undefined) {
    const failedSamples = normalizeFailedSamples(run.failedSamples);
    if (failedSamples) normalized.failedSamples = failedSamples;
    else delete normalized.failedSamples;
  }
  if (run.inputSources !== undefined) {
    const inputSources = normalizeInputSources(run.inputSources);
    if (inputSources) normalized.inputSources = inputSources;
    else delete normalized.inputSources;
  }
  if (run.telemetry && typeof run.telemetry === "object") {
    normalized.telemetry = {
      ...run.telemetry,
      funnel: normalizeFunnelTotals(run.telemetry.funnel),
    };
  }
  return normalized;
}


const DB_NAME = "twain-pwa-db";
/** v2 adds `checkpoints` and `localDirHandles` (both keyed by run ID); the upgrade only adds stores. */
const DB_VERSION = 2;
export const CHECKPOINTS_STORE = "checkpoints";
export const DIR_HANDLES_STORE = "localDirHandles";

let dbPromise: Promise<IDBDatabase> | null = null;

/** Shown while a database upgrade waits for other twain tabs (on an older version) to close. */
export const DB_BLOCKED_MESSAGE =
  "twain is updating its local database. Close other twain tabs (or reload them) to continue.";

const blockedListeners = new Set<(message: string) => void>();

/** Called when opening the database is blocked by another tab; returns an unsubscribe function. */
export function onDbBlocked(listener: (message: string) => void): () => void {
  blockedListeners.add(listener);
  return () => blockedListeners.delete(listener);
}

/** Closes this tab's connection; the next `openDb()` opens a fresh one. */
export function closeDb(): void {
  const open = dbPromise;
  dbPromise = null;
  void open?.then((db) => db.close(), () => undefined);
}

/**
 * The app database (shared with the checkpoint adapter in `idbCheckpointStore.ts`). The connection
 * closes itself when another tab needs a newer version, so this tab never blocks an upgrade; a
 * failed open isn't cached, so the next call tries again; and an open blocked by an older tab tells
 * `onDbBlocked` listeners (it completes on its own once that tab closes).
 */
export function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const opening: Promise<IDBDatabase> = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("runs")) {
        const s = db.createObjectStore("runs", { keyPath: "id" });
        s.createIndex("createdAt", "createdAt");
      }
      if (!db.objectStoreNames.contains("priors")) {
        const s = db.createObjectStore("priors", { keyPath: "id" });
        s.createIndex("contentHash", "contentHash", { unique: false });
      }
      if (!db.objectStoreNames.contains("customPanels")) {
        db.createObjectStore("customPanels", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(CHECKPOINTS_STORE)) {
        db.createObjectStore(CHECKPOINTS_STORE);
      }
      if (!db.objectStoreNames.contains(DIR_HANDLES_STORE)) {
        db.createObjectStore(DIR_HANDLES_STORE);
      }
    };
    req.onblocked = () => {
      for (const listener of blockedListeners) listener(DB_BLOCKED_MESSAGE);
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        if (dbPromise === opening) dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      if (dbPromise === opening) dbPromise = null;
      reject(req.error ?? new Error("Failed to open IndexedDB"));
    };
  });
  dbPromise = opening;
  return opening;
}

/**
 * Resolves with the request's result once its transaction has committed (not merely once the
 * request succeeded), so a write is durable before the caller moves on. Several requests of one
 * transaction can each be awaited.
 */
export function txDone<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = req.transaction;
    req.addEventListener("success", () => {
      if (!tx) resolve(req.result);
    });
    req.addEventListener("error", () => reject(req.error ?? new Error("IndexedDB request failed")));
    if (!tx) return;
    tx.addEventListener("complete", () => resolve(req.result));
    tx.addEventListener("abort", () => reject(tx.error ?? req.error ?? new Error("IndexedDB transaction aborted")));
  });
}

export async function listRuns(): Promise<RunRecord[]> {
  const db = await openDb();
  const tx = db.transaction("runs", "readonly");
  const all = await txDone<RunRecord[]>(tx.objectStore("runs").getAll());
  return all.map(normalizeRunRecord).sort((a, b) => b.createdAt - a.createdAt);
}

/** IDs of saved run records (cheap: keys only). */
export async function listRunIds(): Promise<string[]> {
  const db = await openDb();
  const tx = db.transaction("runs", "readonly");
  const keys = await txDone(tx.objectStore("runs").getAllKeys());
  return keys.map(String);
}

/**
 * Saves a run record and resolves only once it's on disk (`durability: "strict"` where the browser
 * supports it): the runner removes the checkpoint and drops evidence right after.
 */
export async function saveRun(run: RunRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("runs", "readwrite", { durability: "strict" });
  await txDone(tx.objectStore("runs").put(run));
}

export async function deleteRunRecord(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("runs", "readwrite");
  await txDone(tx.objectStore("runs").delete(id));
}

export async function listPriors(): Promise<PriorDbRecord[]> {
  const db = await openDb();
  const tx = db.transaction("priors", "readonly");
  const all = await txDone<PriorDbRecord[]>(tx.objectStore("priors").getAll());
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

export async function savePriorRecord(prior: PriorDbRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("priors", "readwrite");
  await txDone(tx.objectStore("priors").put(prior));
}

export async function deletePriorRecord(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("priors", "readwrite");
  await txDone(tx.objectStore("priors").delete(id));
}

export async function listCustomPanels(): Promise<CustomPanelRecord[]> {
  const db = await openDb();
  const tx = db.transaction("customPanels", "readonly");
  const all = await txDone<CustomPanelRecord[]>(tx.objectStore("customPanels").getAll());
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

export async function saveCustomPanelRecord(panel: CustomPanelRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("customPanels", "readwrite");
  await txDone(tx.objectStore("customPanels").put(panel));
}

export async function deleteCustomPanelRecord(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("customPanels", "readwrite");
  await txDone(tx.objectStore("customPanels").delete(id));
}

export async function clearAllTwainDb(): Promise<void> {
  const db = await openDb();
  const stores = ["runs", "priors", "customPanels", CHECKPOINTS_STORE, DIR_HANDLES_STORE];
  const tx = db.transaction(stores, "readwrite");
  await Promise.all(stores.map((name) => txDone(tx.objectStore(name).clear())));
}
