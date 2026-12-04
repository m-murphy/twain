/**
 * The stored run-checkpoint format: `normalizeRunCheckpoint` validates a checkpoint on write and on
 * read (both the in-memory store and the IndexedDB adapter use it). Pure; nothing here touches
 * IndexedDB.
 */
import type { DemuxMateResult } from "../engine/worker";
import type { ContainerVerification } from "../lib/remote/fetchPlan";
import { isOdpFailureReason } from "../lib/sraTransport";
import { redactUrlForDisplay } from "../lib/remote/presignedLinkStore";
import {
  CHECKPOINT_VERSION,
  checkpointErrorMessage,
  type CheckpointInput,
  type CheckpointPair,
  type CheckpointStatus,
  type CompletedSample,
  type RunCheckpoint,
} from "../lib/runCheckpoint";
import { containsSecret, isLocalPath, isShareableUrl } from "../lib/secrets";
import {
  DEFAULT_RUN_OPTIONS,
  type ChemistryHint,
  type PanelSelection,
  type RemoteFastqFile,
  type RunOptions,
  type SampleMeta,
  type SampleRole,
  type SraBlobChecksum,
} from "../types";
import { sanitizeSampleAttributes } from "../lib/sampleAttributes";
import { normalizeDemuxSummary, normalizeFailedSamples, normalizeSampleSheetSources } from "./recordFormat";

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

/** Copies each of the optional `keys` that is a string (keeps declared fields only). */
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

function isSampleRole(v: unknown): v is SampleRole {
  return v === "sample" || v === "neg" || v === "pos";
}

function isCheckpointStatus(v: unknown): v is CheckpointStatus {
  return v === "queued" || v === "active" || v === "paused";
}

function normalizeCheckpointPair(raw: unknown, i: number): CheckpointPair {
  const r = obj(raw, `pairs[${i}]`);
  const inputSourceHints = safeAttributes(r.inputSourceHints);
  return {
    sample: str(r.sample, `pairs[${i}].sample`),
    r1: normalizeCheckpointInput(r.r1, `pairs[${i}].r1`),
    r2: normalizeCheckpointInput(r.r2, `pairs[${i}].r2`),
    totalBytes: num(r.totalBytes, `pairs[${i}].totalBytes`),
    detectedRole: isSampleRole(r.detectedRole) ? r.detectedRole : "sample",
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

const SRA_BLOB_CHECKSUMS: ReadonlySet<unknown> = new Set<SraBlobChecksum>(["none", "crc32", "md5", "mixed"]);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** A stored `.sra` verification with only its declared fields, or `null` when any is mistyped. */
function normalizeContainer(raw: unknown): ContainerVerification | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  if (!isCount(c.bytes) || !isCount(c.spots)) return null;
  if (typeof c.bytesVerified !== "boolean" || typeof c.md5Verified !== "boolean" || typeof c.crcVerified !== "boolean") return null;
  if (!SRA_BLOB_CHECKSUMS.has(c.blobChecksum)) return null;
  if (typeof c.schema !== "string" || typeof c.qualityColumn !== "string") return null;
  if (c.md5 !== undefined && typeof c.md5 !== "string") return null;
  return {
    bytes: c.bytes,
    ...(typeof c.md5 === "string" ? { md5: c.md5 } : {}),
    bytesVerified: c.bytesVerified,
    md5Verified: c.md5Verified,
    crcVerified: c.crcVerified,
    blobChecksum: c.blobChecksum as SraBlobChecksum,
    spots: c.spots,
    schema: c.schema,
    qualityColumn: c.qualityColumn,
  };
}

/**
 * The transport fields of a completed entry: none (saved before transports), `ena-fastq` (with the
 * reason, when it fell back from ODP), or `aws-odp-sra` with its container. `null` when malformed:
 * the entry is dropped and the sample runs again rather than finishing with provenance that can't be trusted.
 */
function normalizeTransport(c: Record<string, unknown>): Pick<CompletedSample, "transport" | "container" | "fallbackReason"> | null {
  if (c.transport === undefined) return c.container === undefined && c.fallbackReason === undefined ? {} : null;
  if (c.transport === "ena-fastq") {
    if (c.container !== undefined) return null;
    if (c.fallbackReason === undefined) return { transport: "ena-fastq" };
    return isOdpFailureReason(c.fallbackReason) ? { transport: "ena-fastq", fallbackReason: c.fallbackReason } : null;
  }
  if (c.transport !== "aws-odp-sra" || c.fallbackReason !== undefined) return null;
  const container = normalizeContainer(c.container);
  return container ? { transport: "aws-odp-sra", container } : null;
}

function normalizeCompleted(raw: unknown, samples: ReadonlySet<string>): Record<string, CompletedSample> {
  const out: Record<string, CompletedSample> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [sample, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!samples.has(sample) || !v || typeof v !== "object") continue;
    const c = v as Record<string, unknown>;
    if (typeof c.evidenceByteLength !== "number" || !Number.isFinite(c.evidenceByteLength)) continue;
    const transport = normalizeTransport(c);
    if (!transport) continue;
    const mates = normalizeMates(c.mates);
    out[sample] = {
      demux: { ...normalizeDemuxSummary(c.demux), sample },
      evidenceByteLength: c.evidenceByteLength,
      ...(mates ? { mates } : {}),
      ...transport,
    };
  }
  return out;
}

const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
const finite = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

/** Keeps the declared `RunOptions` fields, falling back to defaults for missing or mistyped ones. */
function normalizeRunOptions(raw: unknown): RunOptions {
  const r = obj(raw, "options");
  const d = DEFAULT_RUN_OPTIONS;
  return {
    chemistry: r.chemistry === "auto" || r.chemistry === "2colour" || r.chemistry === "4colour" ? r.chemistry : d.chemistry,
    log10p: finite(r.log10p, d.log10p),
    dbWeight: finite(r.dbWeight, d.dbWeight),
    kappa: finite(r.kappa, d.kappa),
    minReads: finite(r.minReads, d.minReads),
    minShare: finite(r.minShare, d.minShare),
    minParent: finite(r.minParent, d.minParent),
    contamination: bool(r.contamination, d.contamination),
    plateMatch: bool(r.plateMatch, d.plateMatch),
    annotate: bool(r.annotate, d.annotate),
    keepEvidence: bool(r.keepEvidence, d.keepEvidence),
    workers: finite(r.workers, d.workers),
    negativePatterns: Array.isArray(r.negativePatterns)
      ? r.negativePatterns.filter((x): x is string => typeof x === "string")
      : [...d.negativePatterns],
  };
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

/** One sample's metadata: the declared fields only, each kept when it has the right type. */
function normalizeSampleMeta(raw: unknown): SampleMeta | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = obj(raw, "sampleMeta");
  if (typeof r.sample !== "string") return null;
  return {
    sample: r.sample,
    ...pickStr(r, "plate", "well", "strain", "i7", "i5", "i7Id", "i5Id", "project", "sheetSampleId"),
    ...(isSampleRole(r.role) ? { role: r.role } : {}),
    ...(typeof r.density === "number" && Number.isFinite(r.density) ? { density: r.density } : {}),
    ...attributesOf(r.attributes),
  };
}

/** The sample sheet's extra study columns, sanitized like a saved run's; omitted when none survive. */
function attributesOf(raw: unknown): Pick<SampleMeta, "attributes"> {
  const clean = sanitizeSampleAttributes(raw);
  return clean ? { attributes: clean } : {};
}

function normalizeSampleMetaMap(raw: unknown): Record<string, SampleMeta> {
  const out: Record<string, SampleMeta> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw)) {
    const meta = normalizeSampleMeta(v);
    if (meta) out[k] = meta;
  }
  return out;
}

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
  const status = r.status;
  if (!isCheckpointStatus(status)) bad(`unknown status ${JSON.stringify(status)}`);
  const createdAt = num(r.createdAt, "createdAt");
  const base = {
    version: CHECKPOINT_VERSION as typeof CHECKPOINT_VERSION,
    runId,
    runName: str(r.runName, "runName"),
    status,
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
    ...(typeof r.sraFastPath === "boolean" ? { sraFastPath: r.sraFastPath } : {}),
    ...(typeof r.lastError === "string" && r.lastError ? { lastError: checkpointErrorMessage(r.lastError) } : {}),
  };
}
