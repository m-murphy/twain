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

// ---------------------------------------------------------------------------------------------
// 05: file metadata + media request for the `gdrive` FASTQ resolver
// (imports kept inside this block so parallel tickets' blocks merge cleanly)
// ---------------------------------------------------------------------------------------------
import { GoogleApiError } from "../errors";
import { createGoogleFetch, DRIVE_API, readGoogleJson, type GoogleRestDeps } from "./http";

/** Fields `getDriveFile` asks for. */
const DRIVE_FILE_FIELDS = "id,name,mimeType,size,md5Checksum,resourceKey,parents,driveId";

export interface DriveFileRef {
  fileId: string;
  /** Required by Drive for some link-shared files. */
  resourceKey?: string;
}

function resourceKeyHeader({ fileId, resourceKey }: DriveFileRef): Record<string, string> {
  return resourceKey ? { "X-Goog-Drive-Resource-Keys": `${fileId}/${resourceKey}` } : {};
}

/** The `alt=media` download request for one file. The caller owns the token. */
export function driveMediaRequest(args: DriveFileRef & { token: string }): DriveMediaRequest {
  return {
    url: `${DRIVE_API}/files/${encodeURIComponent(args.fileId)}?alt=media&supportsAllDrives=true`,
    headers: { Authorization: `Bearer ${args.token}`, ...resourceKeyHeader(args) },
  };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** Validates a `files.get` body; `null` when it isn't a file. */
function parseDriveFile(value: unknown): DriveFile | null {
  if (typeof value !== "object" || value === null) return null;
  const get = (key: string): unknown => Reflect.get(value, key);
  const id = optionalString(get("id"));
  if (!id) return null;
  const file: DriveFile = { id, name: optionalString(get("name")) ?? id, mimeType: optionalString(get("mimeType")) ?? "" };
  const size = get("size");
  if (typeof size === "string" && /^\d+$/.test(size)) file.size = size;
  const md5 = optionalString(get("md5Checksum"));
  if (md5) file.md5Checksum = md5;
  const resourceKey = optionalString(get("resourceKey"));
  if (resourceKey) file.resourceKey = resourceKey;
  const parents = get("parents");
  if (Array.isArray(parents)) {
    const ids = parents.filter((p): p is string => typeof p === "string" && p !== "");
    if (ids.length > 0) file.parents = ids;
  }
  const driveId = optionalString(get("driveId"));
  if (driveId) file.driveId = driveId;
  return file;
}

/** `files.get` metadata (size, MD5, parents) for a picked file, in My Drive or a shared drive. */
export async function getDriveFile(deps: GoogleRestDeps, ref: DriveFileRef & { signal?: AbortSignal }): Promise<DriveFile> {
  const what = "read the Drive file details";
  const params = new URLSearchParams({ fields: DRIVE_FILE_FIELDS, supportsAllDrives: "true" });
  const res = await createGoogleFetch(deps)(`${DRIVE_API}/files/${encodeURIComponent(ref.fileId)}?${params}`, {
    what,
    headers: resourceKeyHeader(ref),
    signal: ref.signal,
  });
  const file = parseDriveFile(await readGoogleJson(res, what));
  if (!file) {
    throw new GoogleApiError({ kind: "server", status: res.status, message: `Couldn't ${what}: Google returned an unreadable response.` });
  }
  return file;
}

// ---------------------------------------------------------------------------------------------
// 09: create folder + multipart upload (run export destination)
// (imports kept inside this block so parallel tickets' blocks merge cleanly)
// ---------------------------------------------------------------------------------------------
import { DRIVE_UPLOAD_API } from "./http";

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
