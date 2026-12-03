import type { QcProfile } from "../qcThresholds";
import type { BuildInfo } from "../version";
import { safeFileKey } from "../../storage/opfs";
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

const DEVICE_LOCAL_FIELDS = [
  "id",
  "telemetry",
  "outputs",
  "exports",
  "hasEvidenceCache",
  "evidenceBytes",
] as const;

export function toManifestRun(run: RunRecord): ManifestRun {
  const copy: Record<string, unknown> = { ...run };
  for (const field of DEVICE_LOCAL_FIELDS) delete copy[field];
  return copy as unknown as ManifestRun;
}

export interface BuildRunManifestInput {
  run: RunRecord;
  profile: QcProfile;
  files: RunManifestFile[];
  includesEvidence: boolean;
  exportedAt: Date;
  build: Pick<BuildInfo, "appVersion" | "engineVersion" | "commit">;
}

/** Builds and checks `twain_run.json`. Throws if any value looks like a secret or a local path. */
export function buildRunManifest(input: BuildRunManifestInput): RunManifest {
  const manifest: RunManifest = {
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
    run: toManifestRun(input.run),
    files: input.files,
  };
  assertSecretFree(manifest);
  return manifest;
}

const SECRET_VALUE =
  /X-Amz-Signature|X-Amz-Credential|X-Goog-Signature|X-Goog-Credential|Signature=|access_token|refresh_token|token=|Authorization|Bearer\s/i;
const SECRET_KEY =
  /^(access_?token|refresh_?token|id_?token|token|secret|secret_?access_?key|password|credentials?|authorization|api_?key)$/i;
/** Objects keyed by sample name, where a sample may be called anything (even "token"). */
const DATA_KEYED_PATHS: ReadonlySet<string> = new Set(["$.run.sampleMeta"]);
const URL_WITH_QUERY = /^[a-z][a-z0-9+.-]*:\/\/[^?#\s]*[?#]/i;
const LOCAL_PATH = /^(\/|~\/|[A-Za-z]:[\\/]|\\\\|file:)/i;

/**
 * Throws if a value contains something that must never be shared in an export:
 * tokens, credentials, presigned query strings, or absolute local paths.
 */
export function assertSecretFree(
  value: unknown,
  where = "$",
  dataKeyedPaths: ReadonlySet<string> = DATA_KEYED_PATHS
): void {
  if (typeof value === "string") {
    if (SECRET_VALUE.test(value) || URL_WITH_QUERY.test(value)) {
      throw new Error(`twain_run.json: refusing to export a credential or signed URL at ${where}`);
    }
    if (LOCAL_PATH.test(value)) {
      throw new Error(`twain_run.json: refusing to export an absolute local path at ${where}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertSecretFree(v, `${where}[${i}]`, dataKeyedPaths));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, v] of Object.entries(value)) {
      if (!dataKeyedPaths.has(where) && SECRET_KEY.test(key)) {
        throw new Error(`twain_run.json: refusing to export a credential field at ${where}.${key}`);
      }
      assertSecretFree(v, `${where}.${key}`, dataKeyedPaths);
    }
  }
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

function isRunManifestShape(x: unknown): x is RunManifest {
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
 */
export function reconstructRunFromManifest(
  manifest: RunManifest,
  origin: Pick<RunImportOrigin, "provider" | "locator">,
  options: ReconstructOptions = {}
): RunRecord {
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
    ...manifest.run,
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
