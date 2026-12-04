import { isShareableUrl } from "../lib/secrets";
import { normalizeInputSources } from "../lib/inputSources";
import { sanitizeSampleAttributes } from "../lib/sampleAttributes";
import { normalizeDemuxSummary, normalizeFunnelTotals } from "../lib/demuxSummary";
import {
  EXPORT_PROVIDERS,
  type CustomPanelRecord,
  type ExportProvider,
  type ExportReceipt,
  type PriorDbRecord,
  type RunRecord,
  type SampleMeta,
  type SampleSheetSourceRef,
} from "../types";

export { normalizeDemuxSummary, normalizeFunnelTotals };

function finiteNum(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function normalizeSampleSheetSources(raw: unknown): SampleSheetSourceRef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter(
    (s): s is SampleSheetSourceRef =>
      Boolean(s) &&
      typeof s === "object" &&
      typeof (s as SampleSheetSourceRef).kind === "string" &&
      typeof (s as SampleSheetSourceRef).label === "string"
  ).map((s) => ({ ...s, rowsMatched: finiteNum(s.rowsMatched) }));
}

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

/** Keeps well-formed `{ sample, error }` entries; anything that isn't a list becomes absent. */
function normalizeFailedSamples(raw: unknown): NonNullable<RunRecord["failedSamples"]> | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((f) => {
    if (!f || typeof f !== "object") return [];
    const { sample, error } = f as Record<string, unknown>;
    return typeof sample === "string" && typeof error === "string" ? [{ sample, error }] : [];
  });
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
const DB_VERSION = 1;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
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
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB"));
  });
  return dbPromise;
}

function txDone<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

export async function listRuns(): Promise<RunRecord[]> {
  const db = await openDb();
  const tx = db.transaction("runs", "readonly");
  const all = await txDone<RunRecord[]>(tx.objectStore("runs").getAll());
  return all.map(normalizeRunRecord).sort((a, b) => b.createdAt - a.createdAt);
}

export async function saveRun(run: RunRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("runs", "readwrite");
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
  const tx = db.transaction(["runs", "priors", "customPanels"], "readwrite");
  await Promise.all([
    txDone(tx.objectStore("runs").clear()),
    txDone(tx.objectStore("priors").clear()),
    txDone(tx.objectStore("customPanels").clear()),
  ]);
}
