/**
 * Provider-neutral run import: read and check `twain_run.json`, copy every listed file into local
 * storage (outputs as run outputs, `.tpe1` into the evidence area) while hashing it, validate the
 * hashes against the manifest, then save a reconstructed run record. Files are written first and
 * the record last; any failure deletes the new run's files, so a failed import leaves nothing behind.
 */
import {
  reconstructRunFromManifest,
  RUN_MANIFEST_FILE,
  sha256Hex,
  validateRunManifest,
  type ManifestFileEvidence,
  type RunManifest,
} from "../export/manifest";
import type { ExportProvider, RunRecord } from "../../types";

/** An export's files, addressed by their path inside the export (`calls.tsv`, `evidence/S1.tpe1`). */
export interface RunImportSource {
  provider: ExportProvider;
  /** Secret-free locator recorded on `importedFrom` (for Drive, the folder ID). */
  locator: string;
  paths: ReadonlySet<string>;
  read(path: string, signal?: AbortSignal): Promise<Uint8Array>;
}

/** Where imported files and the record go (OPFS and IndexedDB in the app). */
export interface RunImportStore {
  writeOutput(runId: string, fileName: string, bytes: Uint8Array): Promise<{ compressedBytes: number }>;
  writeEvidence(runId: string, sample: string, bytes: Uint8Array): Promise<void>;
  deleteRunFiles(runId: string): Promise<void>;
  saveRun(run: RunRecord): Promise<void>;
}

/** The user's answer to "Already imported — open it / import as copy". */
export type DuplicateChoice = "open" | "copy" | "cancel";

export interface ImportProgress {
  done: number;
  total: number;
  path: string;
}

export interface ImportRunOptions {
  store: RunImportStore;
  existingRuns: readonly RunRecord[];
  onDuplicate(existing: RunRecord): Promise<DuplicateChoice>;
  onProgress?(progress: ImportProgress): void;
  signal?: AbortSignal;
  newRunId?: () => string;
  /** Epoch milliseconds. */
  now?: () => number;
}

export type ImportRunResult =
  | { kind: "imported"; run: RunRecord }
  | { kind: "opened"; run: RunRecord }
  | { kind: "cancelled" };

/** An export twain refuses to import; `errors` lists each specific problem. */
export class RunImportError extends Error {
  readonly errors: string[];

  constructor(errors: string[]) {
    super(errors.length === 1 ? errors[0] : `This export can't be imported:\n${errors.join("\n")}`);
    this.name = "RunImportError";
    this.errors = errors;
  }
}

/**
 * A local run this export would duplicate: an earlier import of the same export (same source run
 * and export time), or the exported run itself, on the device that exported it.
 */
export function findDuplicateImport(
  runs: readonly RunRecord[],
  manifest: Pick<RunManifest, "sourceRunId" | "exportedAt">
): RunRecord | undefined {
  return runs.find(
    (r) =>
      r.id === manifest.sourceRunId ||
      (r.importedFrom?.sourceRunId === manifest.sourceRunId && r.importedFrom.exportedAt === manifest.exportedAt)
  );
}

const PROVIDER_LABELS: Record<ExportProvider, string> = {
  zip: "a ZIP export",
  gdrive: "Google Drive",
  s3: "S3",
  presigned: "a presigned URL",
};

/** Where an import came from, for the run's provenance line. */
export function importProviderLabel(provider: ExportProvider): string {
  return PROVIDER_LABELS[provider];
}

/** Why Re-call is disabled for `run`, or `null` when it has the Pass-1 evidence re-calling needs. */
export function recallUnavailableReason(run: RunRecord): string | null {
  if (run.hasEvidenceCache) return null;
  return run.importedFrom
    ? "Imported without Pass-1 evidence; re-call needs an export that includes evidence."
    : "Pass-1 cache was pruned for this run";
}

const EVIDENCE_FILE = /^evidence\/(.+)\.tpe1$/;

async function readManifest(source: RunImportSource, signal?: AbortSignal): Promise<unknown> {
  if (!source.paths.has(RUN_MANIFEST_FILE)) {
    throw new RunImportError([
      `There's no ${RUN_MANIFEST_FILE} here, so this isn't a twain export (or the export didn't finish uploading).`,
    ]);
  }
  const text = new TextDecoder().decode(await source.read(RUN_MANIFEST_FILE, signal));
  try {
    return JSON.parse(text);
  } catch {
    throw new RunImportError([`${RUN_MANIFEST_FILE} isn't valid JSON.`]);
  }
}

/**
 * Checks schema version, shape and that every listed file exists, before downloading anything:
 * present files stand in with the manifest's own size and hash.
 */
async function preflight(manifest: unknown, source: RunImportSource): Promise<RunManifest> {
  const claimed = new Map<string, ManifestFileEvidence>();
  const files: unknown = typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "files") : undefined;
  if (Array.isArray(files)) {
    for (const f of files) {
      const path: unknown = typeof f === "object" && f !== null ? Reflect.get(f, "path") : undefined;
      if (typeof path === "string" && source.paths.has(path)) {
        claimed.set(path, { bytes: Number(Reflect.get(f, "bytes")), sha256: String(Reflect.get(f, "sha256")) });
      }
    }
  }
  const res = await validateRunManifest(manifest, claimed);
  if (!res.ok) throw new RunImportError(res.errors);
  return res.manifest;
}

/**
 * Downloads every listed file, storing the run's outputs and `.tpe1` evidence under `run.id`, and
 * returns each file's size and hash. Other files (`qc_summary.tsv`) are only checked.
 */
async function copyFiles(
  manifest: RunManifest,
  source: RunImportSource,
  run: RunRecord,
  opts: ImportRunOptions
): Promise<{ hashes: Map<string, ManifestFileEvidence>; compressed: Map<string, number> }> {
  const hashes = new Map<string, ManifestFileEvidence>();
  const compressed = new Map<string, number>();
  const outputs = new Set(run.outputs.map((o) => o.fileName));
  const total = manifest.files.length;
  opts.onProgress?.({ done: 0, total, path: "" });
  for (const [i, { path }] of manifest.files.entries()) {
    const bytes = await source.read(path, opts.signal);
    hashes.set(path, { bytes: bytes.byteLength, sha256: await sha256Hex(bytes) });
    const evidence = EVIDENCE_FILE.exec(path);
    if (evidence) {
      await opts.store.writeEvidence(run.id, evidence[1]!, bytes);
    } else if (outputs.has(path)) {
      compressed.set(path, (await opts.store.writeOutput(run.id, path, bytes)).compressedBytes);
    }
    opts.onProgress?.({ done: i + 1, total, path });
  }
  return { hashes, compressed };
}

/**
 * Imports one export. A duplicate (see `findDuplicateImport`) asks `onDuplicate` first: "open" returns
 * the existing run, "copy" imports a distinct run named "<name> (copy)". Throws `RunImportError`
 * for an export twain won't accept, and rethrows download or storage failures, in both cases
 * after deleting anything written.
 */
export async function importRun(source: RunImportSource, opts: ImportRunOptions): Promise<ImportRunResult> {
  const manifest = await preflight(await readManifest(source, opts.signal), source);

  let copy = false;
  const existing = findDuplicateImport(opts.existingRuns, manifest);
  if (existing) {
    const choice = await opts.onDuplicate(existing);
    if (choice === "open") return { kind: "opened", run: existing };
    if (choice === "cancel") return { kind: "cancelled" };
    copy = true;
  }

  const run = reconstructRunFromManifest(
    manifest,
    { provider: source.provider, locator: source.locator },
    { newRunId: opts.newRunId, now: opts.now }
  );
  if (copy) run.name = `${run.name} (copy)`;

  try {
    const { hashes, compressed } = await copyFiles(manifest, source, run, opts);
    const checked = await validateRunManifest(manifest, hashes);
    if (!checked.ok) throw new RunImportError(checked.errors);
    run.outputs = run.outputs.map((o) => ({ ...o, compressedBytes: compressed.get(o.fileName) ?? o.compressedBytes }));
    await opts.store.saveRun(run);
    return { kind: "imported", run };
  } catch (err) {
    // A failed cleanup must not mask the failure the user needs to see.
    await opts.store.deleteRunFiles(run.id).catch((cleanupErr: unknown) => {
      console.warn(`Couldn't delete the files of failed import ${run.id}`, cleanupErr);
    });
    throw err;
  }
}
