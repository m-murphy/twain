/**
 * The Google Drive tab's selection state, kept pure so it's testable in Node: Picker results become
 * secret-free `gdrive` descriptors, "add more" unions by file id, and staging hands the whole
 * selection to the generic matcher with a run name suggested from the common parent folder.
 */
import type { PickedItem } from "../lib/google/picker";
import type { GDriveRemoteFastq } from "../types";
import type { StagePayload } from "./staging";

export const GDRIVE_SOURCE_LABEL = "Google Drive";

const FASTQ_NAME = /\.(fastq|fq)(\.gz)?$/i;

export function isFastqFileName(name: string): boolean {
  return FASTQ_NAME.test(name);
}

function toDescriptor(item: PickedItem): GDriveRemoteFastq {
  return {
    kind: "gdrive",
    fileId: item.id,
    name: item.name,
    size: item.sizeBytes ?? null,
    ...(item.resourceKey ? { resourceKey: item.resourceKey } : {}),
    ...(item.parentId ? { parentId: item.parentId } : {}),
  };
}

export interface DrivePickResult {
  selection: GDriveRemoteFastq[];
  /** Names of picked files that aren't FASTQs. */
  skipped: string[];
}

/** Appends FASTQ picks to the selection, keeping the first copy of any file picked twice. */
export function addDrivePicks(current: readonly GDriveRemoteFastq[], picks: readonly PickedItem[]): DrivePickResult {
  const selection = [...current];
  const seen = new Set(current.map((d) => d.fileId));
  const skipped: string[] = [];
  for (const item of picks) {
    if (!isFastqFileName(item.name)) {
      skipped.push(item.name);
      continue;
    }
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    selection.push(toDescriptor(item));
  }
  return { selection, skipped };
}

/** The folder every selected file sits in, or `null` when there's none or they differ. */
export function commonDriveParent(selection: readonly GDriveRemoteFastq[]): string | null {
  const parents = new Set(selection.map((d) => d.parentId));
  const [only] = parents;
  return parents.size === 1 && only ? only : null;
}

function sanitizeRunName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
}

/** The staging payload for the whole selection. `folderName` is the common parent's name, when known. */
export function driveStagePayload(selection: readonly GDriveRemoteFastq[], opts: { folderName?: string }): StagePayload {
  const payload: StagePayload = { files: selection, sourceLabel: GDRIVE_SOURCE_LABEL };
  if (!opts.folderName) return payload;
  const runName = sanitizeRunName(opts.folderName);
  if (runName) payload.suggestedRunName = runName;
  payload.inputSourceHints = { parent_name: opts.folderName };
  return payload;
}
