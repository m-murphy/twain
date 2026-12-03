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

/** `appProperties` key that tags a folder with the create call that made it. */
const CREATE_ID_KEY = "twainCreateId";

/** Finds the folder a create call tagged with `createId`, if that call reached Drive. */
async function findCreatedFolder(
  deps: GoogleRestDeps,
  args: DriveCreateFolderArgs,
  createId: string,
  signal: AbortSignal | undefined
): Promise<DriveFile | null> {
  const what = `check whether the folder “${args.name}” was created`;
  const params = new URLSearchParams({
    q: `'${args.parentId.replace(/['\\]/g, "\\$&")}' in parents and appProperties has { key='${CREATE_ID_KEY}' and value='${createId}' } and trashed = false`,
    fields: `files(${CREATED_FIELDS})`,
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
    corpora: "allDrives",
  });
  const res = await createGoogleFetch(deps)(`${DRIVE_API}/files?${params}`, { what, signal });
  const json = await readGoogleJson(res, what);
  const files = typeof json === "object" && json !== null ? Reflect.get(json, "files") : undefined;
  return Array.isArray(files) && files.length > 0 ? parseCreatedFile(files[0], what) : null;
}

/**
 * Creates a folder inside `parentId` (My Drive or a shared drive). A read-only parent fails with
 * `forbidden`. A folder-create POST isn't idempotent: after a 5xx or network failure the folder may
 * exist anyway, so the POST carries a random create id in `appProperties` and, before trying again,
 * twain looks for a folder with that id. That avoids empty duplicate folders.
 */
export async function createFolder(
  deps: GoogleRestDeps,
  args: DriveCreateFolderArgs,
  opts: { signal?: AbortSignal } = {}
): Promise<DriveFile> {
  const what = `create the folder “${args.name}”`;
  const url = `${DRIVE_API}/files?supportsAllDrives=true&fields=${encodeURIComponent(CREATED_FIELDS)}`;
  const createId = randomHex(16);
  const body = JSON.stringify({
    name: args.name,
    mimeType: FOLDER_MIME_TYPE,
    parents: [args.parentId],
    appProperties: { [CREATE_ID_KEY]: createId },
  });
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await createGoogleFetch(deps)(url, {
        what,
        method: "POST",
        headers: { "Content-Type": "application/json; charset=UTF-8" },
        body,
        signal: opts.signal,
        noRetry: true,
      });
      return parseCreatedFile(await readGoogleJson(res, what), what);
    } catch (err) {
      const unknownOutcome = err instanceof GoogleApiError && (err.kind === "server" || err.kind === "network") && err.status !== 200;
      if (!unknownOutcome || attempt >= MAX_ATTEMPTS) throw err;
      const existing = await findCreatedFolder(deps, args, createId, opts.signal);
      if (existing) return existing;
      await (deps.retry?.sleep ?? defaultSleep)(backoffMs(attempt, deps.retry?.random ?? Math.random), opts.signal);
    }
  }
}

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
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

// ---------------------------------------------------------------------------------------------
// 10: resumable upload (files of MULTIPART_MAX_BYTES and up)
// (imports kept inside this block so parallel tickets' blocks merge cleanly)
// ---------------------------------------------------------------------------------------------
import { abortError, isAbortError } from "../../abort";
import { backoffMs, defaultSleep, MAX_ATTEMPTS } from "../../remote/fetchPipeline";
import { googleNetworkError, mapGoogleHttpError } from "../errors";

/** Drive requires resumable chunks to be multiples of this. */
const RESUMABLE_CHUNK_UNIT = 256 * 1024;
/** Failed requests in a row (with no new bytes reaching Drive) before a resumable upload gives up. */
export const RESUMABLE_MAX_STALLS = 6;

export interface DriveResumableArgs extends DriveUploadArgs {
  /** Chunk size; a multiple of 256 KiB. Defaults to `RESUMABLE_CHUNK_BYTES`. */
  chunkBytes?: number;
}

/** What one PUT to a session URI told us. */
type SessionAnswer =
  | { kind: "done"; file: DriveFile }
  | { kind: "incomplete"; received: number }
  | { kind: "transient"; status: number | null }
  | { kind: "expired" };

/** `Range: bytes=0-N` → N+1; absent → 0. */
function receivedFromRange(range: string | null): number {
  const match = /^bytes=0-(\d+)$/.exec(range?.trim() ?? "");
  return match ? Number(match[1]) + 1 : 0;
}

async function putToSession(
  deps: GoogleRestDeps,
  sessionUrl: string,
  contentRange: string,
  body: Uint8Array,
  what: string,
  signal: AbortSignal | undefined
): Promise<SessionAnswer> {
  const token = await deps.getToken();
  let res: Response;
  try {
    res = await deps.fetch(sessionUrl, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Range": contentRange },
      body: body as Uint8Array<ArrayBuffer>,
      signal,
    });
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw abortError();
    return { kind: "transient", status: null };
  }
  if (res.status === 200 || res.status === 201) {
    return { kind: "done", file: parseCreatedFile(await readGoogleJson(res, what), what) };
  }
  await res.body?.cancel().catch(() => {});
  if (res.status === 308) return { kind: "incomplete", received: receivedFromRange(res.headers.get("Range")) };
  if (res.status === 404 || res.status === 410) return { kind: "expired" };
  if (res.status === 429 || res.status >= 500) return { kind: "transient", status: res.status };
  throw mapGoogleHttpError(res.status, what);
}

/** Starts a resumable session and returns its URI. The POST creates no file, so retrying it is safe. */
async function openResumableSession(deps: GoogleRestDeps, args: DriveUploadArgs, what: string): Promise<string> {
  const url = `${DRIVE_UPLOAD_API}/files?uploadType=resumable&supportsAllDrives=true&fields=${encodeURIComponent(CREATED_FIELDS)}`;
  const res = await createGoogleFetch(deps)(url, {
    what,
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": args.contentType,
      "X-Upload-Content-Length": String(args.bytes.byteLength),
    },
    body: JSON.stringify({ name: args.name, parents: [args.parentId], mimeType: args.contentType }),
    signal: args.signal,
  });
  await res.body?.cancel().catch(() => {});
  const location = res.headers.get("Location");
  if (!location) {
    throw new GoogleApiError({ kind: "server", status: res.status, message: `Couldn't ${what}: Google didn't start an upload session.` });
  }
  return location;
}

/**
 * Uploads one file through a Drive resumable session in `chunkBytes` pieces. After a network
 * failure, 429 or 5xx it asks the session how much arrived (`Content-Range: bytes *` + `/total`)
 * and carries on from there instead of starting over; an expired session starts a new one.
 * Chunks are views into `bytes`, so nothing is copied.
 */
export async function uploadResumable(deps: GoogleRestDeps, args: DriveResumableArgs): Promise<DriveFile> {
  const chunk = args.chunkBytes ?? RESUMABLE_CHUNK_BYTES;
  if (chunk <= 0 || chunk % RESUMABLE_CHUNK_UNIT !== 0) {
    throw new RangeError(`Resumable chunk size must be a positive multiple of 256 KiB (got ${chunk}).`);
  }
  const what = `upload ${args.name}`;
  const total = args.bytes.byteLength;
  const sleep = deps.retry?.sleep ?? defaultSleep;
  const random = deps.retry?.random ?? Math.random;

  let sessionUrl = await openResumableSession(deps, args, what);
  let offset = 0;
  let stalls = 0;
  let lastStatus: number | null = null;
  // Set after a failure: ask the session what it has before sending more.
  let probe = false;
  args.onProgress?.(0);

  for (;;) {
    if (args.signal?.aborted) throw abortError();
    const end = Math.min(offset + chunk, total);
    const answer: SessionAnswer = probe
      ? await putToSession(deps, sessionUrl, `bytes */${total}`, new Uint8Array(0), what, args.signal)
      : await putToSession(deps, sessionUrl, `bytes ${offset}-${end - 1}/${total}`, args.bytes.subarray(offset, end), what, args.signal);

    if (answer.kind === "done") {
      args.onProgress?.(total);
      return answer.file;
    }
    if (answer.kind === "incomplete" && (probe || answer.received > offset)) {
      if (answer.received > offset) stalls = 0;
      offset = answer.received;
      probe = false;
      args.onProgress?.(offset);
      continue;
    }

    // No progress: a failed request, an expired session, or a 308 that didn't move the offset.
    stalls++;
    if (answer.kind === "transient") lastStatus = answer.status;
    if (stalls >= RESUMABLE_MAX_STALLS) {
      throw lastStatus === null ? googleNetworkError(what) : mapGoogleHttpError(lastStatus, what);
    }
    await sleep(backoffMs(stalls, random), args.signal);
    if (answer.kind === "expired") {
      sessionUrl = await openResumableSession(deps, args, what);
      offset = 0;
      probe = false;
      args.onProgress?.(0);
    } else {
      probe = answer.kind === "transient";
    }
  }
}

// ---------------------------------------------------------------------------------------------
// 11: list children of a twain-created folder + download (run import)
// ---------------------------------------------------------------------------------------------

/** Drive's `files.list` page-size ceiling. */
const LIST_PAGE_SIZE = 1000;

/**
 * Every non-trashed child of a folder (all pages), in My Drive or a shared drive. Under the
 * `drive.file` scope this sees folders twain created or the user picked, and files twain created.
 */
export async function listFolderChildren(
  deps: GoogleRestDeps,
  args: { folderId: string; signal?: AbortSignal }
): Promise<DriveFile[]> {
  const what = "list the files in the Drive folder";
  const files: DriveFile[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({
      q: `'${args.folderId.replace(/['\\]/g, "\\$&")}' in parents and trashed = false`,
      fields: `nextPageToken,files(${DRIVE_FILE_FIELDS})`,
      pageSize: String(LIST_PAGE_SIZE),
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const res = await createGoogleFetch(deps)(`${DRIVE_API}/files?${params}`, { what, signal: args.signal });
    const json = await readGoogleJson(res, what);
    const get = (key: string): unknown => (typeof json === "object" && json !== null ? Reflect.get(json, key) : undefined);
    const page = get("files");
    if (Array.isArray(page)) {
      for (const raw of page) {
        const file = parseDriveFile(raw);
        if (file) files.push(file);
      }
    }
    const next = get("nextPageToken");
    pageToken = typeof next === "string" && next ? next : undefined;
  } while (pageToken);
  return files;
}

/** Downloads a file's bytes (`alt=media`), retrying transient failures. */
export async function downloadDriveFile(
  deps: GoogleRestDeps,
  ref: DriveFileRef & { name?: string; signal?: AbortSignal }
): Promise<Uint8Array> {
  const what = `download ${ref.name ?? "the Drive file"}`;
  const url = `${DRIVE_API}/files/${encodeURIComponent(ref.fileId)}?alt=media&supportsAllDrives=true`;
  const res = await createGoogleFetch(deps)(url, { what, headers: resourceKeyHeader(ref), signal: ref.signal });
  try {
    return new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    if (ref.signal?.aborted || isAbortError(err)) throw abortError();
    throw googleNetworkError(what);
  }
}
