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

/** A drop: one folder with its handle, or files (with their paths under a dropped folder, when known). */
export type DroppedFiles =
  | ({ kind: "folder" } & LocalFolderSelection)
  | { kind: "files"; files: File[]; relativePaths: ReadonlyMap<File, string> };

type HandleItem = DataTransferItem & { getAsFileSystemHandle?(): Promise<FileSystemHandle | null> };

/**
 * What a drop yields: a directory handle when the browser gives one for a single dropped folder
 * (Chrome, Edge), otherwise the files from walking the dropped entries, with each file's path
 * under the dropped folder when the browser reports one (Safari, Firefox). Call it from the drop
 * handler before awaiting anything: the items go dead after the event.
 */
export async function readDroppedFiles(dataTransfer: DataTransfer): Promise<DroppedFiles> {
  const items = Array.from(dataTransfer.items ?? []);
  // Both calls must happen synchronously inside the drop event.
  const handles = items.map((i) => (i as HandleItem).getAsFileSystemHandle?.());
  const entries = items.map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => Boolean(e));
  const looseFiles = Array.from(dataTransfer.files);

  if (handles.length === 1 && handles[0]) {
    const handle = await handles[0].catch(() => null);
    if (handle?.kind === "directory") return { kind: "folder", ...(await readDirectory(handle as FileSystemDirectoryHandle)) };
  }

  const files: File[] = [];
  const relativePaths = new Map<File, string>();
  const walkEntry = async (entry: FileSystemEntry): Promise<void> => {
    if (entry.isFile) {
      const f = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      files.push(f);
      // `fullPath` is "/<dropped folder>/<path>"; a dropped loose file has no folder.
      if (entry.fullPath.lastIndexOf("/") > 0) relativePaths.set(f, entry.fullPath.replace(/^\//, ""));
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      let batch: FileSystemEntry[] = [];
      do {
        batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
        for (const child of batch) await walkEntry(child);
      } while (batch.length > 0);
    }
  };

  if (entries.length > 0) {
    for (const e of entries) await walkEntry(e);
    return { kind: "files", files, relativePaths };
  }
  return { kind: "files", files: looseFiles, relativePaths };
}
