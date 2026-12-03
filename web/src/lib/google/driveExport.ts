/**
 * Uploads a run export bundle into a new Drive folder: entries other than the manifest go up at
 * most `concurrency` at a time, then the manifest goes up after every other entry succeeded, so a
 * folder holding `twain_run.json` is complete by construction. Returns the receipt the run keeps.
 *
 * Provider-specific logic for the `gdrive` export destination (`lib/export/destinations/gdrive.ts`).
 */
import { abortError, isAbortError } from "../abort";
import type { ExportContext, ExportFileProgress } from "../export/destinationRegistry";
import type { RunExportEntry } from "../export/bundle";
import type { ExportReceipt, RunRecord } from "../../types";
import { formatBytes } from "../format";
import { describeGoogleError, GoogleApiError } from "./errors";
import {
  createFolder,
  MULTIPART_MAX_BYTES,
  uploadMultipart,
  uploadResumable,
  type DriveFile,
  type GoogleRestDeps,
} from "./rest/drive";

export const DRIVE_EXPORT_CONCURRENCY = 3;

/** Where the user chose to save, and what to include. */
export interface DriveExportChoice {
  /** The picked parent folder. */
  folderId: string;
  folderName: string;
  files: "compact" | "all";
  includeEvidence: boolean;
}

export interface DriveExportDeps {
  rest: GoogleRestDeps;
  now: Date;
  concurrency?: number;
}

/** `<runName>_twain_<YYYYMMDD-HHmm>`, in local time. */
export function driveExportFolderName(runName: string, at: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${runName}_twain_${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}`;
}

/** Whether the dialog can offer "Include Pass-1 evidence", and how big it is or why it can't. */
export type DriveEvidenceOption =
  | { available: true; bytes: number; sizeLabel: string }
  | { available: false; reason: string };

export function driveEvidenceOption(run: RunRecord): DriveEvidenceOption {
  if (run.hasEvidenceCache) {
    return { available: true, bytes: run.evidenceBytes, sizeLabel: formatBytes(run.evidenceBytes) };
  }
  return {
    available: false,
    reason: run.options.keepEvidence
      ? "This run's Pass-1 evidence was cleared from this device, so it can't be exported."
      : "This run didn't keep Pass-1 evidence (Keep evidence was off), so there's none to export.",
  };
}

/** The folder link stored on the receipt: no query string, so it survives receipt normalisation. */
export function driveFolderUrl(folderId: string): string {
  return `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`;
}

function cancelled(signal: AbortSignal): void {
  if (signal.aborted) throw abortError("Export cancelled");
}

async function createExportFolder(deps: DriveExportDeps, choice: DriveExportChoice, name: string, signal: AbortSignal): Promise<DriveFile> {
  try {
    return await createFolder(deps.rest, { name, parentId: choice.folderId }, { signal });
  } catch (err) {
    if (err instanceof GoogleApiError && (err.kind === "forbidden" || err.kind === "not_found")) {
      throw new Error(
        `You can't add files to “${choice.folderName}” in Google Drive: it's read-only for you or no longer shared with twain. Pick a folder you can edit.`
      );
    }
    throw err;
  }
}

/** `evidence/S1.tpe1` → `{ dir: "evidence", name: "S1.tpe1" }`; a bare name has `dir: ""`. */
function splitPath(relativePath: string): { dir: string; name: string } {
  const slash = relativePath.lastIndexOf("/");
  return slash < 0 ? { dir: "", name: relativePath } : { dir: relativePath.slice(0, slash), name: relativePath.slice(slash + 1) };
}

/** Runs `task` over `items` with at most `limit` in flight; the first rejection stops new work. */
async function forEachLimited<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await task(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export async function uploadBundleToDrive(
  bundle: readonly RunExportEntry[],
  choice: DriveExportChoice,
  ctx: ExportContext,
  deps: DriveExportDeps
): Promise<ExportReceipt> {
  const { signal } = ctx;
  cancelled(signal);
  const folderName = driveExportFolderName(ctx.run.name, deps.now);
  const folder = await createExportFolder(deps, choice, folderName, signal);

  const files: ExportFileProgress[] = bundle.map((e) => ({
    path: e.relativePath,
    bytesDone: 0,
    bytesTotal: e.size,
    state: "pending",
  }));
  const errors: string[] = [];

  // Subfolders (`evidence/`) are created once, when their first file starts.
  const subfolders = new Map<string, Promise<DriveFile>>();
  const subfolder = (dir: string): Promise<DriveFile> => {
    let made = subfolders.get(dir);
    if (!made) {
      const { dir: parentDir, name } = splitPath(dir);
      made = (parentDir ? subfolder(parentDir) : Promise.resolve(folder)).then((parent) =>
        createFolder(deps.rest, { name, parentId: parent.id }, { signal })
      );
      subfolders.set(dir, made);
    }
    return made;
  };
  /** Reports progress; `path` is the file this update is about ("" before any file starts). */
  const emit = (path = "") => {
    const done = files.filter((f) => f.state === "done" || f.state === "failed").length;
    ctx.onProgress({
      done,
      total: files.length,
      path,
      bytesDone: files.reduce((n, f) => n + f.bytesDone, 0),
      bytesTotal: files.reduce((n, f) => n + (f.bytesTotal ?? 0), 0),
      files: files.map((f) => ({ ...f })),
    });
  };

  const uploadEntry = async (index: number) => {
    cancelled(signal);
    const entry = bundle[index]!;
    const file = files[index]!;
    const report = () => emit(file.path);
    file.state = "active";
    report();
    try {
      const { dir, name } = splitPath(entry.relativePath);
      const parentId = dir ? (await subfolder(dir)).id : folder.id;
      // One file's bytes at a time per worker; evidence is never concatenated.
      const bytes = await entry.read();
      file.bytesTotal = bytes.byteLength;
      report();
      const send = bytes.byteLength >= MULTIPART_MAX_BYTES ? uploadResumable : uploadMultipart;
      await send(deps.rest, {
        name,
        parentId,
        contentType: entry.contentType,
        bytes,
        signal,
        onProgress: (n) => {
          file.bytesDone = n;
          report();
        },
      });
      file.state = "done";
    } catch (err) {
      if (isAbortError(err) || signal.aborted) throw abortError("Export cancelled");
      file.state = "failed";
      errors.push(describeGoogleError(err));
    }
    report();
  };

  const indices = bundle.map((_, i) => i);
  const manifestIndex = bundle.at(-1)?.category === "manifest" ? bundle.length - 1 : -1;
  const contentIndices = manifestIndex < 0 ? indices : indices.slice(0, -1);

  emit();
  await forEachLimited(contentIndices, deps.concurrency ?? DRIVE_EXPORT_CONCURRENCY, uploadEntry);
  if (contentIndices.length > 0 && contentIndices.every((i) => files[i]!.state === "failed")) {
    throw new Error(errors[0] ?? "Couldn't upload any files to Google Drive.");
  }
  if (manifestIndex >= 0) {
    if (errors.length === 0) await uploadEntry(manifestIndex);
    else {
      files[manifestIndex]!.state = "failed";
      emit(files[manifestIndex]!.path);
    }
  }

  const okCount = files.filter((f) => f.state === "done").length;
  const partial = okCount < files.length;
  const label = `${choice.folderName}/${folder.name || folderName}`;
  ctx.notify(
    partial
      ? `Partially saved to Google Drive: ${okCount} of ${files.length} files in ${label}. ${errors[0] ?? ""}`.trim()
      : `Saved ${files.length} files to Google Drive: ${label}`
  );
  return {
    provider: "gdrive",
    destinationId: folder.id,
    destinationLabel: `Google Drive (${label})`,
    webUrl: driveFolderUrl(folder.id),
    exportedAt: deps.now.toISOString(),
    includedEvidence: bundle.some((e, i) => e.category === "evidence" && files[i]!.state === "done"),
    files: files.map((f) => ({ path: f.path, bytes: f.bytesDone, ok: f.state === "done" })),
    partial,
  };
}
