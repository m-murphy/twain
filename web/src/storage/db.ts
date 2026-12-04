import { isShareableUrl } from "../lib/secrets";
import { normalizeInputSources } from "../lib/inputSources";
import { sanitizeSampleAttributes } from "../lib/sampleAttributes";
import {
  EXPORT_PROVIDERS,
  type CustomPanelRecord,
  type DemuxSummary,
  type ExportProvider,
  type ExportReceipt,
  type FunnelTotals,
  type PriorDbRecord,
  type RunRecord,
  type SampleMeta,
  type SampleSheetSourceRef,
} from "../types";

function finiteNum(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/**
 * Normalizes `FunnelTotals` from older runs stored in IndexedDB
 * (`{ input, merged, dimers, primerOrTrim, filterDrops, unmerged }` or the 6-stage schema)
 * into the current 7-stage schema.
 */
export function normalizeFunnelTotals(raw: unknown): FunnelTotals {
  const f = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    input: finiteNum(f.input),
    kept: finiteNum(f.kept, finiteNum(f.merged)),
    noPrimer: finiteNum(f.noPrimer, finiteNum(f.primerOrTrim)),
    primerDimers: finiteNum(f.primerDimers, finiteNum(f.dimers)),
    primerMismatch: finiteNum(f.primerMismatch),
    shortOrPhix: finiteNum(f.shortOrPhix),
    lowQuality: finiteNum(f.lowQuality, finiteNum(f.filterDrops)),
    unmerged: finiteNum(f.unmerged),
  };
}

/**
 * Normalizes a persisted `DemuxSummary` so runs saved before the native-demux §C9 schema
 * continue to render, export, and re-call without `undefined` / `NaN` errors.
 */
export function normalizeDemuxSummary(raw: unknown): DemuxSummary {
  const d = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const filteredPairs = finiteNum(d.filtered_pairs);
  return {
    sample: typeof d.sample === "string" ? d.sample : "",
    input_pairs: finiteNum(d.input_pairs),
    dropped_no_fwd_primer: finiteNum(d.dropped_no_fwd_primer),
    dropped_no_rev_primer: finiteNum(d.dropped_no_rev_primer),
    dropped_mismatched_primers: finiteNum(d.dropped_mismatched_primers),
    dropped_ambiguous_primer: finiteNum(d.dropped_ambiguous_primer),
    dropped_primer_dimer: finiteNum(d.dropped_primer_dimer, finiteNum(d.dropped_dimer)),
    demuxed_pairs: finiteNum(d.demuxed_pairs, finiteNum(d.amplicon_pairs, filteredPairs)),
    trimmed_readthrough: finiteNum(d.trimmed_readthrough),
    dropped_short: finiteNum(
      d.dropped_short,
      finiteNum(d.dropped_short_after_trim) + finiteNum(d.filter_dropped_short)
    ),
    dropped_phix: finiteNum(d.dropped_phix, finiteNum(d.filter_dropped_phix)),
    filtered_pairs: filteredPairs,
    loci_with_reads: finiteNum(d.loci_with_reads),
    haplotypes: finiteNum(d.haplotypes),
    pairs_in: finiteNum(d.pairs_in, filteredPairs),
    pairs_merged: finiteNum(d.pairs_merged, finiteNum(d.merged_pairs)),
    pairs_joined: finiteNum(d.pairs_joined),
    pairs_dropped_short: finiteNum(d.pairs_dropped_short),
    pairs_dropped_overlap: finiteNum(d.pairs_dropped_overlap, finiteNum(d.dropped_pairs)),
    pairs_dropped_n: finiteNum(d.pairs_dropped_n, finiteNum(d.filter_dropped_n)),
    pairs_dropped_ee: finiteNum(d.pairs_dropped_ee, finiteNum(d.filter_dropped_ee)),
    evidence_bytes: finiteNum(d.evidence_bytes),
    nextseq_used: Boolean(d.nextseq_used),
    chemistry_source: typeof d.chemistry_source === "string" ? d.chemistry_source : "legacy",
    instrument_id: typeof d.instrument_id === "string" ? d.instrument_id : null,
    platform: typeof d.platform === "string" ? d.platform : null,
    flowcell_id: typeof d.flowcell_id === "string" ? d.flowcell_id : null,
    sequencing_run: typeof d.sequencing_run === "string" ? d.sequencing_run : null,
    multiple_runs_in_file: Boolean(d.multiple_runs_in_file),
  };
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
