/**
 * Export run outputs to an S3-compatible bucket prefix: default prefix from the run's input sources,
 * prefix validation, a list-based overwrite check, and the destination itself (presigned PUT per
 * file through the shared transfer session). UI-free; the plug-in file
 * (`export/destinations/s3.ts`) wires in the dialogs, and tests inject a headless UI and `fetch`.
 *
 * Keys stay in the credential session. Presigned PUT URLs are made per attempt and never leave the
 * transfer runner; receipts, notices and errors carry `s3://bucket/key` only.
 */
import { containsSecret, isUrlWithQuery } from "../secrets";
import type { RunRecord } from "../../types";

/** The bucket a destination writes to, as `describeConnection` reports its host. */
export interface S3ExportTarget {
  bucket: string;
  endpointHost: string;
}

const S3_URI = /^s3:\/\/([^/]+)\/(.*)$/;

/** Folder part of a key, with a trailing slash ("" at the bucket root). */
function folderOf(key: string): string {
  const i = key.lastIndexOf("/");
  return i < 0 ? "" : key.slice(0, i + 1);
}

function withTrailingSlash(prefix: string): string {
  return prefix === "" || prefix.endsWith("/") ? prefix : `${prefix}/`;
}

/** Longest shared folder (ending in "/") of the given folders. */
function commonFolder(folders: readonly string[]): string {
  let common = folders[0] ?? "";
  for (const f of folders.slice(1)) {
    let i = 0;
    while (i < common.length && i < f.length && common[i] === f[i]) i++;
    common = common.slice(0, i);
  }
  return folderOf(common);
}

/**
 * The folder the run's FASTQs came from in this bucket, or `null` when none of its input sources
 * are `s3://` objects in this bucket on this endpoint.
 */
export function sourcePrefixFor(run: RunRecord, target: S3ExportTarget): string | null {
  const folders: string[] = [];
  for (const source of run.inputSources ?? []) {
    if (source.provider !== "s3") continue;
    const host = source.attributes.endpoint_host;
    if (host !== undefined && host.toLowerCase() !== target.endpointHost.toLowerCase()) continue;
    for (const mate of source.mates) {
      const m = mate.uri ? S3_URI.exec(mate.uri) : null;
      if (!m || m[1] !== target.bucket) continue;
      const prefix = source.attributes.prefix;
      folders.push(prefix !== undefined ? withTrailingSlash(prefix.replace(/^\/+/, "")) : folderOf(m[2]!));
    }
  }
  return folders.length > 0 ? commonFolder(folders) : null;
}

/** Run name as one key segment (no folder separators). */
export function runFolderName(run: RunRecord): string {
  const name = run.name.trim().replace(/[/\\]+/g, "_");
  return name || run.id;
}

/** `<source prefix>twain/<run name>/` when the run came from this bucket, else `null`. */
export function defaultExportPrefix(run: RunRecord, target: S3ExportTarget): string | null {
  const source = sourcePrefixFor(run, target);
  return source === null ? null : `${source}twain/${runFolderName(run)}/`;
}

export type PrefixResult = { ok: true; prefix: string } | { ok: false; error: string };

/** Validates a user-entered destination prefix (an `s3://bucket/…` paste is accepted). */
export function normalizeExportPrefix(input: string, bucket: string): PrefixResult {
  let value = input.trim();
  if (containsSecret(value) || isUrlWithQuery(value) || value.includes("?")) {
    return { ok: false, error: "A prefix can't contain a query string or secret; enter the folder path only." };
  }
  const uri = /^s3:\/\/([^/\s]+)(\/.*)?$/i.exec(value);
  if (uri) {
    if (uri[1] !== bucket) return { ok: false, error: `That prefix is in bucket ${uri[1]}, but this connection is to ${bucket}.` };
    value = uri[2] ?? "";
  }
  const segments = value.split("/").filter((s) => s !== "");
  if (segments.length === 0) return { ok: false, error: "Enter a destination prefix (a folder in the bucket)." };
  if (segments.some((s) => s === "." || s === "..")) return { ok: false, error: 'A prefix can\'t contain "." or ".." folders.' };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return { ok: false, error: "A prefix can't contain control characters." };
  return { ok: true, prefix: `${segments.join("/")}/` };
}
