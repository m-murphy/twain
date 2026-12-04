import type { QcProfile } from "../qcThresholds";
import type { BuildInfo } from "../version";
import { finiteNum } from "../../storage/recordFormat";
import { safeFileKey } from "../../storage/opfs";
import { normalizeDemuxSummary, normalizeFunnelTotals } from "../demuxSummary";
import { scrubUrls } from "../remote/fetchPlan";
import { containsSecret, isLocalPath } from "../secrets";
import type { RunImportOrigin, RunOutputIndex, RunRecord } from "../../types";

export const RUN_MANIFEST_FILE = "twain_run.json";
export const RUN_MANIFEST_SCHEMA_VERSION = 1;

export interface RunManifestFile {
  /** Path relative to the export root. */
  path: string;
  bytes: number;
  /** Lowercase hex SHA-256 of the file's bytes. */
  sha256: string;
}

/**
 * The run record as exported: everything except volatile, UI-only and device-local fields
 * (live telemetry, OPFS output index, local run ID, evidence-cache state, export receipts).
 */
export type ManifestRun = Omit<
  RunRecord,
  "id" | "telemetry" | "outputs" | "exports" | "hasEvidenceCache" | "evidenceBytes"
>;

export interface RunManifest {
  schemaVersion: number;
  app: { appVersion: string; engineVersion: string; commit: string };
  /** ISO 8601 timestamp. */
  exportedAt: string;
  includesEvidence: boolean;
  /** Run ID on the exporting device. */
  sourceRunId: string;
  /** QC profile `qc_summary.tsv` was evaluated under. */
  qcProfile: Pick<QcProfile, "id" | "name" | "thresholds">;
  run: ManifestRun;
  /** Every other file in the export, in export order. */
  files: RunManifestFile[];
}

export function toManifestRun(run: RunRecord): ManifestRun {
  const {
    id: _id,
    telemetry: _telemetry,
    outputs: _outputs,
    exports: _exports,
    hasEvidenceCache: _hasEvidenceCache,
    evidenceBytes: _evidenceBytes,
    ...shared
  } = run;
  return shared;
}

export interface BuildRunManifestInput {
  run: RunRecord;
  profile: QcProfile;
  files: RunManifestFile[];
  includesEvidence: boolean;
  exportedAt: Date;
  build: Pick<BuildInfo, "appVersion" | "engineVersion" | "commit">;
}

/**
 * Builds `twain_run.json`. The run is redacted (see `redactManifestRun`) rather than checked, so an
 * export never fails because a sample or file happens to be called something like "token=".
 */
export function buildRunManifest(input: BuildRunManifestInput): RunManifest {
  return {
    schemaVersion: RUN_MANIFEST_SCHEMA_VERSION,
    app: {
      appVersion: input.build.appVersion,
      engineVersion: input.build.engineVersion,
      commit: input.build.commit,
    },
    exportedAt: input.exportedAt.toISOString(),
    includesEvidence: input.includesEvidence,
    sourceRunId: input.run.id,
    qcProfile: {
      id: input.profile.id,
      name: input.profile.name,
      thresholds: input.profile.thresholds,
    },
    run: redactManifestRun(toManifestRun(input.run)),
    files: input.files,
  };
}

const SECRET_KEY =
  /^(access_?token|refresh_?token|id_?token|token|secret|secret_?access_?key|password|credentials?|authorization|api_?key)$/i;
/** Objects keyed by sample name, where a sample may be called anything (even "token"). */
const DATA_KEYED_PATHS: ReadonlySet<string> = new Set(["$.run.sampleMeta"]);

/**
 * Fields that hold URLs, locators or provider references. A value there that carries a credential
 * or names a local path is dropped. Paths use `[]` for any array index.
 */
const LINK_FIELDS = ["$.run.inputSources[].mates[].uri", "$.run.importedFrom.locator"];
const LINK_SUBTREES = ["$.run.inputSources[].attributes.", "$.run.sampleSheetSources[].sourceRef"];
/** File names: an absolute path is cut down to its base name. */
const FILE_NAME_FIELDS = ["$.run.inputSources[].mates[].name"];

const baseName = (path: string) => path.split(/[\\/]/).pop() ?? "";

/** Returns the redacted string, or `undefined` to drop it. */
function redactString(value: string, path: string): string | undefined {
  // Query strings and fragments are where presigned signatures live: strip them everywhere.
  const scrubbed = scrubUrls(value);
  if (LINK_FIELDS.includes(path) || LINK_SUBTREES.some((prefix) => path.startsWith(prefix))) {
    return containsSecret(scrubbed) || isLocalPath(scrubbed) ? undefined : scrubbed;
  }
  if (FILE_NAME_FIELDS.includes(path) && isLocalPath(scrubbed)) return baseName(scrubbed);
  return scrubbed;
}

function redactValue(value: unknown, path: string): unknown {
  if (typeof value === "string") return redactString(value, path);
  if (Array.isArray(value)) {
    return value.map((v) => redactValue(v, `${path}[]`)).filter((v) => v !== undefined);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      const dataKeyed = DATA_KEYED_PATHS.has(path);
      if (!dataKeyed && SECRET_KEY.test(key)) continue;
      const redacted = redactValue(v, dataKeyed ? `${path}.*` : `${path}.${key}`);
      if (redacted !== undefined) out[key] = redacted;
    }
    return out;
  }
  return value;
}

/**
 * Makes a run safe to share. Everywhere: credential-named fields are dropped and URLs lose their
 * query string and fragment. In link fields (input-source URIs and attributes, import locators,
 * sample-sheet source references) a value that still carries a credential, or names a local path,
 * is dropped; an input file name given as an absolute path keeps only its base name. Names, labels
 * and other free text are otherwise kept as written.
 */
export function redactManifestRun(run: ManifestRun): ManifestRun {
  return redactValue(run, "$.run") as ManifestRun;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const view = new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);
  const digest = await crypto.subtle.digest("SHA-256", view);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A file's bytes, or its size and SHA-256 when the caller already hashed it. */
export type ManifestFileEvidence = Uint8Array | { bytes: number; sha256: string };

export type RunManifestValidation =
  | { ok: true; manifest: RunManifest; errors: [] }
  | { ok: false; errors: string[] };

/** The shape of a `twain_run.json` (schema version not checked). */
export function isRunManifestShape(x: unknown): x is RunManifest {
  if (!x || typeof x !== "object") return false;
  const m = x as Record<string, unknown>;
  return (
    typeof m.schemaVersion === "number" &&
    typeof m.exportedAt === "string" &&
    typeof m.sourceRunId === "string" &&
    !!m.app &&
    typeof m.app === "object" &&
    !!m.run &&
    typeof m.run === "object" &&
    Array.isArray(m.files) &&
    m.files.every(
      (f: unknown) =>
        !!f &&
        typeof f === "object" &&
        typeof (f as RunManifestFile).path === "string" &&
        typeof (f as RunManifestFile).bytes === "number" &&
        typeof (f as RunManifestFile).sha256 === "string"
    )
  );
}

/**
 * Checks a parsed `twain_run.json` against the files that came with it. Every file the manifest
 * lists is required, and each must match its recorded size and SHA-256.
 */
export async function validateRunManifest(
  manifest: unknown,
  files: ReadonlyMap<string, ManifestFileEvidence>
): Promise<RunManifestValidation> {
  if (manifest && typeof manifest === "object") {
    const version = (manifest as { schemaVersion?: unknown }).schemaVersion;
    if (typeof version === "number" && version !== RUN_MANIFEST_SCHEMA_VERSION) {
      return {
        ok: false,
        errors: [
          `Unsupported twain_run.json schema version ${version} (this version of twain reads version ${RUN_MANIFEST_SCHEMA_VERSION}).`,
        ],
      };
    }
  }
  if (!isRunManifestShape(manifest)) {
    return { ok: false, errors: ["twain_run.json is not a twain run manifest (missing schemaVersion, run or files)."] };
  }
  const runErrors = manifestRunErrors(manifest.run);
  if (runErrors.length > 0) return { ok: false, errors: runErrors };

  const errors: string[] = [];
  for (const expected of manifest.files) {
    const found = files.get(expected.path);
    if (!found) {
      errors.push(`Missing file listed in twain_run.json: ${expected.path}`);
      continue;
    }
    const bytes = found instanceof Uint8Array ? found.byteLength : found.bytes;
    if (bytes !== expected.bytes) {
      errors.push(`${expected.path}: expected ${expected.bytes} bytes, found ${bytes}.`);
      continue;
    }
    const sha256 = found instanceof Uint8Array ? await sha256Hex(found) : found.sha256.toLowerCase();
    if (sha256 !== expected.sha256.toLowerCase()) {
      errors.push(`${expected.path}: SHA-256 does not match twain_run.json (file changed or corrupted).`);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, manifest, errors: [] };
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const TIMING_KEYS = ["demux", "calibrate", "call", "contam", "annotate", "total"] as const;

/**
 * Structural problems with `manifest.run` that would break the app once the record is saved
 * (the sidebar re-evaluates every run's QC on render). Empty when the run is usable.
 */
export function manifestRunErrors(run: unknown): string[] {
  const bad = (field: string) => `twain_run.json: run.${field} is missing or malformed.`;
  if (!isObject(run)) return [bad("(record)")];
  const errors: string[] = [];
  if (typeof run.name !== "string") errors.push(bad("name"));
  if (typeof run.createdAt !== "number" || !Number.isFinite(run.createdAt)) errors.push(bad("createdAt"));
  if (run.status !== "completed" && run.status !== "failed") errors.push(bad("status"));
  const panel = run.panel;
  if (!isObject(panel) || typeof panel.id !== "string" || typeof panel.label !== "string" || !isStringArray(panel.pools)) {
    errors.push(bad("panel"));
  }
  if (run.prior !== null && run.prior !== undefined && !isObject(run.prior)) errors.push(bad("prior"));
  if (!isObject(run.options)) errors.push(bad("options"));
  else if (!isStringArray(run.options.negativePatterns)) errors.push(bad("options.negativePatterns"));
  if (!isStringArray(run.sampleNames)) errors.push(bad("sampleNames"));
  if (run.sampleMeta !== undefined && !isObject(run.sampleMeta)) errors.push(bad("sampleMeta"));
  if (!Array.isArray(run.demuxSummaries)) errors.push(bad("demuxSummaries"));
  if (!Array.isArray(run.callSummaries)) errors.push(bad("callSummaries"));
  if (run.contamSummary !== null && run.contamSummary !== undefined && !isObject(run.contamSummary)) {
    errors.push(bad("contamSummary"));
  }
  const qc = run.qc;
  if (!isObject(qc)) errors.push(bad("qc"));
  else {
    if (!Array.isArray(qc.samples) || !qc.samples.every((s) => isObject(s) && typeof s.sample === "string")) {
      errors.push(bad("qc.samples"));
    }
    if (qc.loci !== undefined && !(Array.isArray(qc.loci) && qc.loci.every(isObject))) errors.push(bad("qc.loci"));
    if (qc.pools !== undefined && !(Array.isArray(qc.pools) && qc.pools.every(isObject))) errors.push(bad("qc.pools"));
  }
  const timings = run.timingsMs;
  if (!isObject(timings) || !TIMING_KEYS.every((k) => typeof timings[k] === "number")) errors.push(bad("timingsMs"));
  return errors;
}

/** Copies only the declared, portable `RunRecord` fields out of an untrusted manifest run. */
function pickManifestRun(run: ManifestRun): Omit<RunRecord, "id" | "updatedAt" | "outputs" | "hasEvidenceCache" | "evidenceBytes"> {
  const qc = run.qc as RunRecord["qc"] & { loci?: unknown };
  const picked: Omit<RunRecord, "id" | "updatedAt" | "outputs" | "hasEvidenceCache" | "evidenceBytes"> = {
    name: run.name,
    createdAt: run.createdAt,
    status: run.status,
    panel: run.panel,
    prior: run.prior ?? null,
    options: run.options,
    sampleNames: run.sampleNames,
    sampleMeta: run.sampleMeta,
    demuxSummaries: run.demuxSummaries.map(normalizeDemuxSummary),
    callSummaries: run.callSummaries,
    contamSummary: run.contamSummary ?? null,
    qc: { ...qc, funnel: normalizeFunnelTotals(qc.funnel), loci: Array.isArray(qc.loci) ? qc.loci : [] },
    timingsMs: run.timingsMs,
    peakWasmMemoryBytes: finiteNum(run.peakWasmMemoryBytes),
    recallCount: finiteNum(run.recallCount),
  };
  if (run.sampleSheetSources !== undefined) picked.sampleSheetSources = run.sampleSheetSources;
  if (run.failedSamples !== undefined) picked.failedSamples = run.failedSamples;
  if (run.inputSources !== undefined) picked.inputSources = run.inputSources;
  return picked;
}

export interface ReconstructOptions {
  newRunId?: () => string;
  /** Epoch milliseconds for `updatedAt`. */
  now?: () => number;
}

function defaultRunId(): string {
  return `run_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

const EVIDENCE_PREFIX = "evidence/";
const NOT_OUTPUTS = new Set(["qc_summary.tsv"]);

/**
 * Rebuilds a local run record from a validated manifest: a fresh local ID, `importedFrom`, and an
 * output index the importer fills by writing each listed output to OPFS under its `opfsKey`.
 * Only the declared portable fields are copied (never `id`, `exports` or `telemetry`); the importer
 * then passes the record through `normalizeRunRecord` like any stored record (this module stays
 * importable from the worker, so it doesn't import storage). Throws on a malformed `run`.
 */
export function reconstructRunFromManifest(
  manifest: RunManifest,
  origin: Pick<RunImportOrigin, "provider" | "locator">,
  options: ReconstructOptions = {}
): RunRecord {
  const runErrors = manifestRunErrors(manifest.run);
  if (runErrors.length > 0) throw new Error(runErrors.join("\n"));
  const outputs: RunOutputIndex[] = [];
  let evidenceBytes = 0;
  let evidenceFiles = 0;
  for (const f of manifest.files) {
    if (f.path.startsWith(EVIDENCE_PREFIX)) {
      evidenceBytes += f.bytes;
      evidenceFiles += 1;
    } else if (!NOT_OUTPUTS.has(f.path)) {
      outputs.push({ fileName: f.path, opfsKey: `${safeFileKey(f.path)}.gz`, rawBytes: f.bytes, compressedBytes: 0 });
    }
  }
  return {
    ...pickManifestRun(manifest.run),
    id: (options.newRunId ?? defaultRunId)(),
    updatedAt: (options.now ?? Date.now)(),
    outputs,
    hasEvidenceCache: manifest.includesEvidence && evidenceFiles > 0,
    evidenceBytes,
    importedFrom: {
      provider: origin.provider,
      locator: origin.locator,
      exportedAt: manifest.exportedAt,
      sourceAppVersion: manifest.app.appVersion,
      sourceRunId: manifest.sourceRunId,
    },
  };
}
