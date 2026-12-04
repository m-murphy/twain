/**
 * Adapts a picked Drive export folder (or multi-selected files inside a shared folder) to
 * `RunImportSource`, descending only into `evidence/`.
 */
import type { RunImportSource } from "../import/importRun";
import type { PickedItem } from "./picker";
import { downloadDriveFile, FOLDER_MIME_TYPE, listFolderChildren, type DriveFile, type GoogleRestDeps } from "./rest/drive";

const EVIDENCE_DIR = "evidence";

type DriveEntry = Pick<DriveFile, "id" | "name" | "mimeType" | "resourceKey">;

function isFolder(entry: DriveEntry): boolean {
  return entry.mimeType === FOLDER_MIME_TYPE;
}

async function evidenceFiles(rest: GoogleRestDeps, folder: DriveEntry, signal?: AbortSignal): Promise<Map<string, DriveEntry>> {
  const files = new Map<string, DriveEntry>();
  for (const child of await listFolderChildren(rest, { folderId: folder.id, signal })) {
    if (!isFolder(child)) files.set(`${EVIDENCE_DIR}/${child.name}`, child);
  }
  return files;
}

async function exportFiles(rest: GoogleRestDeps, entries: readonly DriveEntry[], signal?: AbortSignal): Promise<Map<string, DriveEntry>> {
  const files = new Map<string, DriveEntry>();
  for (const entry of entries) {
    if (!isFolder(entry)) {
      files.set(entry.name, entry);
    } else if (entry.name === EVIDENCE_DIR) {
      for (const [path, file] of await evidenceFiles(rest, entry, signal)) files.set(path, file);
    }
  }
  return files;
}

function sourceFrom(rest: GoogleRestDeps, locator: string, files: ReadonlyMap<string, DriveEntry>): RunImportSource {
  return {
    provider: "gdrive",
    locator,
    paths: new Set(files.keys()),
    async read(path, signal) {
      const file = files.get(path);
      if (!file) throw new Error(`${path} isn't in the Google Drive folder.`);
      return downloadDriveFile(rest, { fileId: file.id, resourceKey: file.resourceKey, name: path, signal });
    },
  };
}

export async function driveFolderImportSource(
  rest: GoogleRestDeps,
  args: { folderId: string; signal?: AbortSignal }
): Promise<RunImportSource> {
  const children = await listFolderChildren(rest, args);
  return sourceFrom(rest, args.folderId, await exportFiles(rest, children, args.signal));
}

export async function drivePickedImportSource(
  rest: GoogleRestDeps,
  items: readonly PickedItem[],
  signal?: AbortSignal
): Promise<RunImportSource> {
  const files = await exportFiles(rest, items, signal);
  const locator = items.find((i) => i.parentId)?.parentId ?? items[0]?.id ?? "";
  return sourceFrom(rest, locator, files);
}
