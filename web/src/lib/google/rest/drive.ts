/**
 * Google Drive v3 REST client. Every function takes `GoogleRestDeps` (injected `fetch` and token
 * getter) and goes through `createGoogleFetch`. Tokens never leave this module and `session.ts`.
 *
 * Call groups, appended by later tickets (append; don't reorganise):
 * - metadata + media request for the `gdrive` FASTQ resolver (05)
 * - create folder + multipart upload (09), resumable upload (10)
 * - list children of a twain-created folder + download (11)
 */
import { GoogleApiError } from "../errors";
import { createGoogleFetch, DRIVE_API, DRIVE_UPLOAD_API, readGoogleJson, type GoogleRestDeps } from "./http";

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

// ---------------------------------------------------------------------------------------------
// Ticket 09: create folder + multipart upload (run export destination).
// ---------------------------------------------------------------------------------------------

/** The fields twain asks for on files it creates. */
const CREATED_FIELDS = "id,name,mimeType,size,parents,driveId";

function parseCreatedFile(json: unknown, what: string): DriveFile {
  const get = (key: string): unknown => (typeof json === "object" && json !== null ? Reflect.get(json, key) : undefined);
  const id = get("id");
  if (typeof id !== "string" || !id) {
    throw new GoogleApiError({ kind: "server", status: 200, message: `Couldn't ${what}: Google returned no file id.` });
  }
  const name = get("name");
  const mimeType = get("mimeType");
  const size = get("size");
  const driveId = get("driveId");
  const parents = get("parents");
  return {
    id,
    name: typeof name === "string" ? name : "",
    mimeType: typeof mimeType === "string" ? mimeType : "",
    ...(typeof size === "string" ? { size } : {}),
    ...(typeof driveId === "string" ? { driveId } : {}),
    ...(Array.isArray(parents) ? { parents: parents.filter((p): p is string => typeof p === "string") } : {}),
  };
}

/** Creates a folder inside `parentId` (My Drive or a shared drive). A read-only parent fails with `forbidden`. */
export async function createFolder(
  deps: GoogleRestDeps,
  args: DriveCreateFolderArgs,
  opts: { signal?: AbortSignal } = {}
): Promise<DriveFile> {
  const what = `create the folder “${args.name}”`;
  const url = `${DRIVE_API}/files?supportsAllDrives=true&fields=${encodeURIComponent(CREATED_FIELDS)}`;
  const res = await createGoogleFetch(deps)(url, {
    what,
    method: "POST",
    headers: { "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify({ name: args.name, mimeType: FOLDER_MIME_TYPE, parents: [args.parentId] }),
    signal: opts.signal,
  });
  return parseCreatedFile(await readGoogleJson(res, what), what);
}

/** Builds a `multipart/related` body: JSON metadata part, then the media part. */
export function buildMultipartBody(
  metadata: Record<string, unknown>,
  contentType: string,
  bytes: Uint8Array,
  boundary: string
): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const head = enc.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`
  );
  const tail = enc.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(head.length + bytes.length + tail.length);
  body.set(head, 0);
  body.set(bytes, head.length);
  body.set(tail, head.length + bytes.length);
  return body;
}

function randomBoundary(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `twain_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Uploads one small file (under `MULTIPART_MAX_BYTES`) in a single multipart request. `fetch`
 * reports no upload progress, so `onProgress` fires at 0 and at the full size.
 */
export async function uploadMultipart(deps: GoogleRestDeps, args: DriveUploadArgs): Promise<DriveFile> {
  const what = `upload ${args.name}`;
  const boundary = randomBoundary();
  const body = buildMultipartBody(
    { name: args.name, parents: [args.parentId], mimeType: args.contentType },
    args.contentType,
    args.bytes,
    boundary
  );
  args.onProgress?.(0);
  const url = `${DRIVE_UPLOAD_API}/files?uploadType=multipart&supportsAllDrives=true&fields=${encodeURIComponent(CREATED_FIELDS)}`;
  const res = await createGoogleFetch(deps)(url, {
    what,
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
    signal: args.signal,
  });
  const file = parseCreatedFile(await readGoogleJson(res, what), what);
  args.onProgress?.(args.bytes.byteLength);
  return file;
}
