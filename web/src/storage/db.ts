import { containsSecret, isLocalPath, isShareableUrl } from "../lib/secrets";
import { normalizeInputSources } from "../lib/inputSources";
import { redactUrlForDisplay } from "../lib/remote/presignedLinkStore";
import {
  CHECKPOINT_VERSION,
  type CheckpointInput,
  type CheckpointPair,
  type CompletedSample,
  type RunCheckpoint,
} from "../lib/runCheckpoint";
import type { DemuxMateResult } from "../engine/worker";
import {
  DEFAULT_RUN_OPTIONS,
  EXPORT_PROVIDERS,
  type ChemistryHint,
  type CustomPanelRecord,
  type DemuxSummary,
  type ExportProvider,
  type ExportReceipt,
  type FunnelTotals,
  type PanelSelection,
  type PriorDbRecord,
  type RemoteFastqFile,
  type RunOptions,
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
  const sampleMeta = run.sampleMeta && typeof run.sampleMeta === "object" ? run.sampleMeta : {};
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

/** Thrown when a stored run checkpoint isn't one of the known shapes; it is listed as unreadable. */
export class CheckpointFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckpointFormatError";
  }
}

function bad(message: string): never {
  throw new CheckpointFormatError(message);
}

function obj(v: unknown, what: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) bad(`${what} is not an object`);
  return v as Record<string, unknown>;
}

function str(v: unknown, what: string): string {
  if (typeof v !== "string") bad(`${what} is not a string`);
  return v;
}

function num(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) bad(`${what} is not a number`);
  return v;
}

function optStr(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** String-valued attributes with anything secret-looking dropped. */
function safeAttributes(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === "string" && !containsSecret(k) && !containsSecret(val)) out[k] = val;
  }
  return out;
}

/** Copies the optional `key` when it's a string (keeps declared fields only). */
function pickStr<K extends string>(src: Record<string, unknown>, ...keys: K[]): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const k of keys) if (typeof src[k] === "string") out[k] = src[k] as string;
  return out;
}

/**
 * Normalises one stored pair mate. Keeps only the declared fields of each descriptor kind, so a
 * legacy `accessToken` or anything else a source stashed never survives, and rejects `File`s.
 */
function normalizeCheckpointInput(raw: unknown, what: string): CheckpointInput {
  if (typeof Blob !== "undefined" && raw instanceof Blob) bad(`${what} is a File; checkpoints store fingerprints only`);
  const r = obj(raw, what);
  const kind = r.kind;
  if (kind === "local") {
    const relativePath = optStr(r.relativePath);
    return {
      kind: "local",
      name: str(r.name, `${what}.name`),
      size: num(r.size, `${what}.size`),
      lastModified: num(r.lastModified, `${what}.lastModified`),
      ...(relativePath && !isLocalPath(relativePath) ? { relativePath } : {}),
    };
  }
  const size = r.size === null ? null : num(r.size, `${what}.size`);
  const chemistryHint: ChemistryHint | undefined =
    r.chemistryHint === "2colour" || r.chemistryHint === "4colour" ? r.chemistryHint : undefined;
  const sourceAttributes = safeAttributes(r.sourceAttributes);
  const common = {
    name: str(r.name, `${what}.name`),
    size,
    ...(typeof r.expectedMd5 === "string" ? { expectedMd5: r.expectedMd5 } : {}),
    ...(chemistryHint ? { chemistryHint } : {}),
    ...(sourceAttributes ? { sourceAttributes } : {}),
  };
  let out: RemoteFastqFile;
  switch (kind) {
    case "basespace":
      out = {
        kind,
        ...common,
        fileId: str(r.fileId, `${what}.fileId`),
        apiBase: str(r.apiBase, `${what}.apiBase`),
        ...pickStr(r, "projectId", "datasetId", "appSessionId"),
      };
      break;
    case "presigned":
      out = {
        kind,
        ...common,
        linkId: str(r.linkId, `${what}.linkId`),
        displayUrl: redactUrlForDisplay(str(r.displayUrl, `${what}.displayUrl`)),
      };
      break;
    case "s3": {
      const addressing = r.addressing === "path" || r.addressing === "virtual" ? r.addressing : bad(`${what}.addressing`);
      out = {
        kind,
        ...common,
        connectionId: str(r.connectionId, `${what}.connectionId`),
        endpointHost: str(r.endpointHost, `${what}.endpointHost`),
        bucket: str(r.bucket, `${what}.bucket`),
        key: str(r.key, `${what}.key`),
        region: str(r.region, `${what}.region`),
        addressing,
      };
      break;
    }
    case "gdrive":
      out = { kind, ...common, fileId: str(r.fileId, `${what}.fileId`), ...pickStr(r, "resourceKey", "parentId") };
      break;
    case "ena": {
      const url = str(r.url, `${what}.url`);
      if (!isShareableUrl(url)) bad(`${what}.url is not a public link`);
      const mate = r.mate === 1 || r.mate === 2 ? r.mate : bad(`${what}.mate`);
      out = { kind, ...common, url, runAccession: str(r.runAccession, `${what}.runAccession`), mate };
      break;
    }
    default:
      bad(`${what} has unknown kind ${JSON.stringify(kind)}`);
  }
  if (containsSecret(JSON.stringify(out))) bad(`${what} carries a credential`);
  return out;
}

const SAMPLE_ROLES = new Set(["sample", "neg", "pos"]);

function normalizeCheckpointPair(raw: unknown, i: number): CheckpointPair {
  const r = obj(raw, `pairs[${i}]`);
  const inputSourceHints = safeAttributes(r.inputSourceHints);
  return {
    sample: str(r.sample, `pairs[${i}].sample`),
    r1: normalizeCheckpointInput(r.r1, `pairs[${i}].r1`),
    r2: normalizeCheckpointInput(r.r2, `pairs[${i}].r2`),
    totalBytes: num(r.totalBytes, `pairs[${i}].totalBytes`),
    detectedRole: SAMPLE_ROLES.has(r.detectedRole as string) ? (r.detectedRole as CheckpointPair["detectedRole"]) : "sample",
    ...(r.chemistryHint === "2colour" || r.chemistryHint === "4colour" ? { chemistryHint: r.chemistryHint } : {}),
    ...(inputSourceHints ? { inputSourceHints } : {}),
  };
}

function normalizeMates(raw: unknown): DemuxMateResult[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((m): DemuxMateResult[] => {
    if (!m || typeof m !== "object") return [];
    const x = m as Record<string, unknown>;
    if ((x.mate !== 1 && x.mate !== 2) || typeof x.bytes !== "number") return [];
    return [
      {
        mate: x.mate,
        remote: Boolean(x.remote),
        bytes: x.bytes,
        ...(typeof x.md5 === "string" ? { md5: x.md5 } : {}),
        bytesVerified: Boolean(x.bytesVerified),
        md5Verified: Boolean(x.md5Verified),
      },
    ];
  });
}

function normalizeCompleted(raw: unknown, samples: ReadonlySet<string>): Record<string, CompletedSample> {
  const out: Record<string, CompletedSample> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [sample, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!samples.has(sample) || !v || typeof v !== "object") continue;
    const c = v as Record<string, unknown>;
    if (typeof c.evidenceByteLength !== "number" || !Number.isFinite(c.evidenceByteLength)) continue;
    const mates = normalizeMates(c.mates);
    out[sample] = {
      demux: { ...normalizeDemuxSummary(c.demux), sample },
      evidenceByteLength: c.evidenceByteLength,
      ...(mates ? { mates } : {}),
    };
  }
  return out;
}

/** Keeps the declared `RunOptions` fields, falling back to defaults for missing or mistyped ones. */
function normalizeRunOptions(raw: unknown): RunOptions {
  const r = obj(raw, "options");
  const out = { ...DEFAULT_RUN_OPTIONS } as Record<string, unknown>;
  for (const [k, def] of Object.entries(DEFAULT_RUN_OPTIONS)) {
    const v = r[k];
    if (Array.isArray(def)) {
      if (Array.isArray(v)) out[k] = v.filter((x) => typeof x === "string");
    } else if (typeof v === typeof def) {
      out[k] = v;
    }
  }
  return out as unknown as RunOptions;
}

function normalizePanelSelection(raw: unknown): PanelSelection {
  const r = obj(raw, "panel");
  if (!Array.isArray(r.pools)) bad("panel.pools is not a list");
  return {
    id: str(r.id, "panel.id"),
    label: str(r.label, "panel.label"),
    pools: r.pools.filter((p): p is string => typeof p === "string"),
    targetCount: num(r.targetCount, "panel.targetCount"),
    isCustom: Boolean(r.isCustom),
  };
}

function normalizeSampleMetaMap(raw: unknown): Record<string, SampleMeta> {
  const out: Record<string, SampleMeta> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v && typeof v === "object" && typeof (v as SampleMeta).sample === "string") out[k] = v as SampleMeta;
  }
  return out;
}

const CHECKPOINT_STATUSES = new Set(["queued", "active", "paused"]);

/**
 * Validates a stored run checkpoint on write and on read. Drops secret fields, re-redacts presigned
 * display URLs, and throws `CheckpointFormatError` for anything that isn't a known shape (including
 * a `File`), so a bad record is listed as unreadable instead of breaking startup.
 */
export function normalizeRunCheckpoint(raw: unknown): RunCheckpoint {
  const r = obj(raw, "checkpoint");
  if (r.version !== CHECKPOINT_VERSION) bad(`unsupported checkpoint version ${JSON.stringify(r.version)}`);
  const runId = str(r.runId, "runId");
  if (!runId) bad("runId is empty");
  if (!CHECKPOINT_STATUSES.has(r.status as string)) bad(`unknown status ${JSON.stringify(r.status)}`);
  const createdAt = num(r.createdAt, "createdAt");
  const base = {
    version: CHECKPOINT_VERSION as typeof CHECKPOINT_VERSION,
    runId,
    runName: str(r.runName, "runName"),
    status: r.status as RunCheckpoint["status"],
    queueOrder: typeof r.queueOrder === "number" && Number.isFinite(r.queueOrder) ? r.queueOrder : createdAt,
    createdAt,
    updatedAt: num(r.updatedAt, "updatedAt"),
  };
  if (r.job === "recall") {
    return {
      ...base,
      job: "recall",
      targetRunId: str(r.targetRunId, "targetRunId"),
      priorId: r.priorId === null ? null : str(r.priorId, "priorId"),
      options: normalizeRunOptions(r.options),
    };
  }
  if (r.job !== "new-run") bad(`unknown job ${JSON.stringify(r.job)}`);
  if (r.stage !== "demux" && r.stage !== "pass2") bad(`unknown stage ${JSON.stringify(r.stage)}`);
  if (!Array.isArray(r.pairs)) bad("pairs is not a list");
  const pairs = r.pairs.map(normalizeCheckpointPair);
  const samples = new Set(pairs.map((p) => p.sample));
  let prior: { id: string; name: string; contentHash: string } | null = null;
  if (r.prior !== null && r.prior !== undefined) {
    const p = obj(r.prior, "prior");
    prior = { id: str(p.id, "prior.id"), name: str(p.name, "prior.name"), contentHash: str(p.contentHash, "prior.contentHash") };
  }
  const sampleSheetSources = normalizeSampleSheetSources(r.sampleSheetSources);
  return {
    ...base,
    job: "new-run",
    stage: r.stage,
    panel: normalizePanelSelection(r.panel),
    prior,
    options: normalizeRunOptions(r.options),
    sampleMeta: normalizeSampleMetaMap(r.sampleMeta),
    ...(sampleSheetSources && sampleSheetSources.length > 0 ? { sampleSheetSources } : {}),
    pairs,
    completed: normalizeCompleted(r.completed, samples),
    failedSamples: normalizeFailedSamples(r.failedSamples) ?? [],
    demuxElapsedMs: typeof r.demuxElapsedMs === "number" && Number.isFinite(r.demuxElapsedMs) ? r.demuxElapsedMs : 0,
    ...(r.localSource === "directory-handle" || r.localSource === "files" ? { localSource: r.localSource } : {}),
  };
}

const DB_NAME = "twain-pwa-db";
/** v2 adds `checkpoints` and `localDirHandles` (both keyed by run ID); the upgrade only adds stores. */
const DB_VERSION = 2;
export const CHECKPOINTS_STORE = "checkpoints";
export const DIR_HANDLES_STORE = "localDirHandles";

let dbPromise: Promise<IDBDatabase> | null = null;

/** The app database (shared with the checkpoint adapter in `idbCheckpointStore.ts`). */
export function openDb(): Promise<IDBDatabase> {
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
      if (!db.objectStoreNames.contains(CHECKPOINTS_STORE)) {
        db.createObjectStore(CHECKPOINTS_STORE);
      }
      if (!db.objectStoreNames.contains(DIR_HANDLES_STORE)) {
        db.createObjectStore(DIR_HANDLES_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB"));
  });
  return dbPromise;
}

export function txDone<T>(req: IDBRequest<T>): Promise<T> {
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

/** IDs of saved run records (cheap: keys only). */
export async function listRunIds(): Promise<string[]> {
  const db = await openDb();
  const tx = db.transaction("runs", "readonly");
  const keys = await txDone(tx.objectStore("runs").getAllKeys());
  return keys.map(String);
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
  const stores = ["runs", "priors", "customPanels", CHECKPOINTS_STORE, DIR_HANDLES_STORE];
  const tx = db.transaction(stores, "readwrite");
  await Promise.all(stores.map((name) => txDone(tx.objectStore(name).clear())));
}
