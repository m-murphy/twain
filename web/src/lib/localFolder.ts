/**
 * Local folders staged through a directory handle (Chrome, Edge). The handle is what makes a local
 * run resumable with one click: it survives a reload in IndexedDB, and re-granting read permission
 * and walking it again gives back the folder's files without a file dialog.
 */
import type { NewRunCheckpoint } from "./runCheckpoint";
import { rebindLocal, type LocalRebindResult } from "./runRecovery";

/** A folder the user staged through a directory handle, with each file's path inside it. */
export interface LocalFolderSelection {
  handle: FileSystemDirectoryHandle;
  files: File[];
  /** Path of each file, starting with the folder's name (the same shape as `webkitRelativePath`). */
  relativePaths: ReadonlyMap<File, string>;
}

type PermissionHandle = FileSystemHandle & {
  queryPermission?(desc: { mode: "read" }): Promise<PermissionState>;
  requestPermission?(desc: { mode: "read" }): Promise<PermissionState>;
};

/** `showDirectoryPicker` when the browser has it (Chrome, Edge). */
export function directoryPicker(): ((opts: { mode: "read" }) => Promise<FileSystemDirectoryHandle>) | null {
  const w = (typeof window === "undefined" ? undefined : window) as
    | (Window & { showDirectoryPicker?: (opts: { mode: "read" }) => Promise<FileSystemDirectoryHandle> })
    | undefined;
  return typeof w?.showDirectoryPicker === "function" ? w.showDirectoryPicker.bind(w) : null;
}

/** Every file under `handle`, recursively, with its path under the folder's name. */
export async function readDirectory(handle: FileSystemDirectoryHandle): Promise<LocalFolderSelection> {
  const files: File[] = [];
  const relativePaths = new Map<File, string>();
  const walk = async (dir: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
    for await (const entry of (dir as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
      const path = `${prefix}/${entry.name}`;
      if (entry.kind === "directory") {
        await walk(entry as FileSystemDirectoryHandle, path);
      } else {
        const file = await (entry as FileSystemFileHandle).getFile();
        files.push(file);
        relativePaths.set(file, path);
      }
    }
  };
  await walk(handle, handle.name);
  return { handle, files, relativePaths };
}

/**
 * Read permission for a stored handle: granted already, or asked for now. Call it inside the click
 * that asked to resume: the browser only shows the prompt during a user gesture.
 */
export async function requestReadPermission(handle: FileSystemDirectoryHandle): Promise<boolean> {
  const h = handle as PermissionHandle;
  if ((await h.queryPermission?.({ mode: "read" })) === "granted") return true;
  if (!h.requestPermission) return false;
  return (await h.requestPermission({ mode: "read" })) === "granted";
}

export type HandleRebindOutcome =
  | { status: "read"; result: LocalRebindResult }
  /** The user (or the browser) refused read access. */
  | { status: "denied" }
  /** The folder couldn't be read: it moved, or was deleted. */
  | { status: "unreadable"; error: string };

/** Re-grants read access to a checkpoint's stored folder, walks it, and matches its remaining samples. */
export async function rebindFromDirectoryHandle(
  handle: FileSystemDirectoryHandle,
  cp: NewRunCheckpoint
): Promise<HandleRebindOutcome> {
  let granted: boolean;
  try {
    granted = await requestReadPermission(handle);
  } catch {
    granted = false;
  }
  if (!granted) return { status: "denied" };
  let folder: LocalFolderSelection;
  try {
    folder = await readDirectory(handle);
  } catch (err) {
    return { status: "unreadable", error: err instanceof Error ? err.message : String(err) };
  }
  return { status: "read", result: rebindLocal(cp, folder.files, (f) => folder.relativePaths.get(f)) };
}
