/**
 * Google Drive v3 REST client. Every function takes `GoogleRestDeps` (injected `fetch` and token
 * getter) and goes through `createGoogleFetch`. Tokens never leave this module and `session.ts`.
 *
 * Call groups, appended by later tickets (append; don't reorganise):
 * - metadata + media request for the `gdrive` FASTQ resolver (05)
 * - create folder + multipart upload (09), resumable upload (10)
 * - list children of a twain-created folder + download (11)
 */
export type { GoogleRestDeps } from "./http";
export { DRIVE_API, DRIVE_UPLOAD_API } from "./http";

export const FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";
export const SPREADSHEET_MIME_TYPE = "application/vnd.google-apps.spreadsheet";

/** Multipart uploads are for files under this size; larger ones use resumable sessions. */
export const MULTIPART_MAX_BYTES = 5 * 1024 * 1024;
/** Resumable chunks must be multiples of 256 KiB; twain uses 8 MiB. */
export const RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024;

/** The `files.get` / `files.list` fields twain reads. Drive returns `size` as a decimal string. */
export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  md5Checksum?: string;
  resourceKey?: string;
  parents?: string[];
  driveId?: string;
  capabilities?: { canAddChildren?: boolean; canEdit?: boolean };
}

/** A main-thread fetch instruction for `alt=media` (the resolver turns it into a `FetchPlan`). */
export interface DriveMediaRequest {
  url: string;
  headers: Record<string, string>;
}

export interface DriveFileList {
  files: DriveFile[];
  nextPageToken?: string;
}

export interface DriveCreateFolderArgs {
  name: string;
  parentId: string;
}

export interface DriveUploadArgs {
  name: string;
  parentId: string;
  contentType: string;
  bytes: Uint8Array;
  signal?: AbortSignal;
  /** Bytes sent so far for this file. */
  onProgress?(bytesDone: number): void;
}
