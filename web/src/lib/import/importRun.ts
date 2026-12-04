/**
 * Provider-neutral run import: read and check `twain_run.json`, copy every listed file into local
 * storage (outputs as run outputs, `.tpe1` into the evidence area) while hashing it, validate the
 * hashes against the manifest, then save a reconstructed run record. Files are written first and
 * the record last; any failure deletes the new run's files, so a failed import leaves nothing behind.
 */
import {
  isRunManifestShape,
  reconstructRunFromManifest,
  RUN_MANIFEST_FILE,
  sha256Hex,
  validateRunManifest,
  type ManifestFileEvidence,
  type RunManifest,
} from "../export/manifest";
import { normalizeRunRecord } from "../../storage/db";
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
  /** Drops the run's evidence only (an import that keeps the compact run without it). */
  deleteRunEvidence?(runId: string): Promise<void>;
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
  /**
   * When the only listed files missing or unreadable are Pass-1 evidence (`evidence/*.tpe1`, say a
   * Drive folder shared under `drive.file` whose evidence files weren't selected), import the
   * compact run read-only instead of failing; the result names what was left out.
   */
  evidenceOptional?: boolean;
}

export type ImportRunResult =
  /** `missingEvidence`: listed evidence files that couldn't be read, so the run was imported without evidence. */
  | { kind: "imported"; run: RunRecord; missingEvidence?: string[] }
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

/** The manifest without its evidence: the run imports read-only. */
function withoutEvidence(manifest: RunManifest): RunManifest {
  return { ...manifest, includesEvidence: false, files: manifest.files.filter((f) => !EVIDENCE_FILE.test(f.path)) };
}

/** Listed evidence paths the source doesn't have (none when the manifest isn't readable yet). */
function missingEvidencePaths(manifest: unknown, source: RunImportSource): string[] {
  const files: unknown = typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "files") : undefined;
  if (!Array.isArray(files)) return [];
  return files.flatMap((f) => {
    const path: unknown = typeof f === "object" && f !== null ? Reflect.get(f, "path") : undefined;
    return typeof path === "string" && EVIDENCE_FILE.test(path) && !source.paths.has(path) ? [path] : [];
  });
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
): Promise<{ hashes: Map<string, ManifestFileEvidence>; compressed: Map<string, number>; unreadableEvidence: string[] }> {
  const hashes = new Map<string, ManifestFileEvidence>();
  const compressed = new Map<string, number>();
  const unreadableEvidence: string[] = [];
  const outputs = new Set(run.outputs.map((o) => o.fileName));
  const total = manifest.files.length;
  opts.onProgress?.({ done: 0, total, path: "" });
  for (const [i, { path }] of manifest.files.entries()) {
    const evidence = EVIDENCE_FILE.exec(path);
    let bytes: Uint8Array;
    try {
      bytes = await source.read(path, opts.signal);
    } catch (err) {
      // Evidence the source lists but won't hand over (no access): the run can come in without it.
      if (!evidence || !opts.evidenceOptional || opts.signal?.aborted) throw err;
      unreadableEvidence.push(path);
      opts.onProgress?.({ done: i + 1, total, path });
      continue;
    }
    hashes.set(path, { bytes: bytes.byteLength, sha256: await sha256Hex(bytes) });
    if (evidence) {
      await opts.store.writeEvidence(run.id, evidence[1]!, bytes);
    } else if (outputs.has(path)) {
      compressed.set(path, (await opts.store.writeOutput(run.id, path, bytes)).compressedBytes);
    }
    opts.onProgress?.({ done: i + 1, total, path });
  }
  return { hashes, compressed, unreadableEvidence };
}

/**
 * Imports one export. A duplicate (see `findDuplicateImport`) asks `onDuplicate` first: "open" returns
 * the existing run, "copy" imports a distinct run named "<name> (copy)". Throws `RunImportError`
 * for an export twain won't accept, and rethrows download or storage failures, in both cases
 * after deleting anything written.
 */
export async function importRun(source: RunImportSource, opts: ImportRunOptions): Promise<ImportRunResult> {
  const raw = await readManifest(source, opts.signal);
  const absentEvidence = opts.evidenceOptional ? missingEvidencePaths(raw, source) : [];
  // Evidence missing from the source: check everything else, and the run comes in without any
  // evidence (re-call needs all of it).
  const manifest = await preflight(absentEvidence.length > 0 && isRunManifestShape(raw) ? withoutEvidence(raw) : raw, source);

  let copy = false;
  const existing = findDuplicateImport(opts.existingRuns, manifest);
  if (existing) {
    const choice = await opts.onDuplicate(existing);
    if (choice === "open") return { kind: "opened", run: existing };
    if (choice === "cancel") return { kind: "cancelled" };
    copy = true;
  }

  // Normalised like a stored record, so the saved run is one the app can always render.
  const run = normalizeRunRecord(
    reconstructRunFromManifest(
      manifest,
      { provider: source.provider, locator: source.locator },
      { newRunId: opts.newRunId, now: opts.now }
    )
  );
  if (copy) run.name = `${run.name} (copy)`;

  try {
    const copied = await copyFiles(manifest, source, run, opts);
    const { compressed, unreadableEvidence } = copied;
    let { hashes } = copied;
    let checkedManifest = manifest;
    const missingEvidence = [...absentEvidence, ...unreadableEvidence];
    if (unreadableEvidence.length > 0) {
      // Some evidence couldn't be downloaded: keep the compact run, drop the evidence that came.
      checkedManifest = withoutEvidence(manifest);
      await opts.store.deleteRunEvidence?.(run.id);
      hashes = new Map([...hashes].filter(([path]) => !EVIDENCE_FILE.test(path)));
    }
    if (missingEvidence.length > 0) {
      run.hasEvidenceCache = false;
      run.evidenceBytes = 0;
    }
    const checked = await validateRunManifest(checkedManifest, hashes);
    if (!checked.ok) throw new RunImportError(checked.errors);
    run.outputs = run.outputs.map((o) => ({ ...o, compressedBytes: compressed.get(o.fileName) ?? o.compressedBytes }));
    await opts.store.saveRun(run);
    return missingEvidence.length > 0 ? { kind: "imported", run, missingEvidence } : { kind: "imported", run };
  } catch (err) {
    // A failed cleanup must not mask the failure the user needs to see.
    await opts.store.deleteRunFiles(run.id).catch((cleanupErr: unknown) => {
      console.warn(`Couldn't delete the files of failed import ${run.id}`, cleanupErr);
    });
    throw err;
  }
}
