/**
 * Export run outputs to an S3-compatible bucket prefix: default prefix from the run's input sources,
 * prefix validation, a list-based overwrite check, and the destination itself (presigned PUT per
 * file through the shared transfer session). UI-free; the plug-in file
 * (`export/destinations/s3.ts`) wires in the dialogs, and tests inject a headless UI and `fetch`.
 *
 * Keys stay in the credential session. Presigned PUT URLs are made per attempt and never leave the
 * transfer runner; receipts, notices and errors carry `s3://bucket/key` only.
 */
import { abortError } from "../abort";
import type { ExportFileOption, ExportNotice, ExportTransferUi } from "../cloud/exportTransfer";
import { putToPresignedUrl } from "../cloud/presignedPut";
import { createTransferSession, summariseTransfers } from "../cloud/transferSession";
import { isOriginAllowed } from "../csp/allowed";
import type { RunExportCategory } from "../export/bundle";
import type { ExportDestinationPlugin } from "../export/destinationRegistry";
import { formatBytes } from "../format";
import { containsSecret, isUrlWithQuery } from "../secrets";
import type { RunRecord } from "../../types";
import { S3Error, type S3Client } from "./client";
import { s3CredentialSession, type NeedsReconnectReason, type S3CredentialSession } from "./credentialSession";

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

// ---- destination ----

/** What the chooser hands the destination. Secret-free. */
export interface S3ExportChoice {
  connectionId: string;
  /** Normalized prefix ending in "/". */
  prefix: string;
  /** Opt-in `.tpe1` evidence (only honoured when the run has an evidence cache). */
  includeEvidence: boolean;
}

export interface S3ExportUi {
  /** Picks (and if needed reconnects) the bucket and prefix; `null` means cancelled. */
  choose(run: RunRecord): Promise<S3ExportChoice | null>;
  transfer: ExportTransferUi;
}

export interface S3ExportDestinationDeps {
  ui: S3ExportUi;
  session?: S3CredentialSession;
  /** `fetch` for the PUTs (listing uses the session's client). */
  fetch?: typeof fetch;
  isAllowed?: (url: string) => boolean;
  now?: () => number;
}

/** Stop paging the overwrite check after this many pages and check the remaining keys one by one. */
const MAX_LIST_PAGES = 20;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const isPreselected = (category: RunExportCategory) => category !== "output";

function toBlob(data: Uint8Array, type: string): Blob {
  return new Blob([data as BlobPart], { type });
}

export const exportKey = (prefix: string, relativePath: string) => `${prefix}${relativePath}`;

/**
 * Keys among `keys` that already exist, from one recursive listing of `prefix` (paged). A prefix
 * holding more than `MAX_LIST_PAGES` pages falls back to an exact-key check per remaining key.
 */
export async function findExistingKeys(client: S3Client, prefix: string, keys: readonly string[], signal?: AbortSignal): Promise<string[]> {
  const wanted = new Set(keys);
  const found = new Set<string>();
  let pages = 0;
  let complete = false;
  for await (const page of client.listAllPages({ prefix, recursive: true, signal })) {
    for (const o of page.objects) if (wanted.has(o.key)) found.add(o.key);
    if (!page.isTruncated) complete = true;
    if (++pages >= MAX_LIST_PAGES) break;
  }
  if (!complete) {
    for (const key of keys) {
      if (!found.has(key) && (await client.objectExists(key, { signal }))) found.add(key);
    }
  }
  return keys.filter((k) => found.has(k));
}

const RECONNECT_HINT = "Reconnect the bucket under New run → Cloud storage → S3-compatible bucket, then export again.";

function reconnectReason(err: unknown): NeedsReconnectReason | null {
  if (!(err instanceof S3Error)) return null;
  if (err.diagnosis.kind === "expired") return "expired";
  if (err.diagnosis.code === "InvalidAccessKeyId" || err.diagnosis.code === "SignatureDoesNotMatch") return "rejected";
  return null;
}

export function createS3ExportDestination(deps: S3ExportDestinationDeps): ExportDestinationPlugin<S3ExportChoice> {
  const session = deps.session ?? s3CredentialSession;
  const now = deps.now ?? Date.now;
  const isAllowed = deps.isAllowed ?? ((url: string) => isOriginAllowed(url));

  return {
    id: "s3",
    label: "S3-compatible bucket…",
    order: 30,
    description:
      "Upload the run's files to a folder (prefix) in an Amazon S3, Cloudflare R2, Google Cloud Storage, MinIO or other S3-compatible bucket, with the keys you connect in this tab.",
    available: () => true,
    choose: (run) => deps.ui.choose(run),
    bundleOptions: (run, choice) => ({
      files: "all",
      includeEvidence: choice.includeEvidence && run.hasEvidenceCache,
      includeManifest: true,
    }),
    async export(bundle, choice, ctx) {
      const info = session.get(choice.connectionId);
      const client = session.getClient(choice.connectionId);
      const status = session.status(choice.connectionId);
      if (!info || !client) throw new Error(`The bucket isn't connected in this tab. ${RECONNECT_HINT}`);
      if (status.state === "expired" || status.state === "needs-reconnect") {
        throw new Error(`The keys for ${info.connection.bucket} have expired or were rejected. ${RECONNECT_HINT}`);
      }
      const { bucket } = info.connection;
      const label = `s3://${bucket}/${choice.prefix}`;
      const keyOf = (path: string) => exportKey(choice.prefix, path);

      const notices: ExportNotice[] = [];
      try {
        const existing = await findExistingKeys(client, choice.prefix, bundle.map((e) => keyOf(e.relativePath)), ctx.signal);
        if (existing.length > 0) {
          notices.push({
            id: "overwrite",
            tone: "warn",
            title: `${plural(existing.length, "file")} already exist${existing.length === 1 ? "s" : ""} at ${label} and will be overwritten if selected.`,
            items: existing,
          });
        }
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        const reason = reconnectReason(err);
        if (reason) {
          session.markNeedsReconnect(choice.connectionId, reason);
          throw new Error(`${err instanceof Error ? err.message : "The keys were rejected."} ${RECONNECT_HINT}`);
        }
        const why = err instanceof S3Error ? err.message : "the listing failed.";
        notices.push({
          id: "overwrite-unchecked",
          tone: "warn",
          title: `Couldn't check for existing files at ${label} (${why.replace(/\.$/, "")}). Files with the same names will be overwritten.`,
          items: [],
        });
      }

      const byPath = new Map(bundle.map((e) => [e.relativePath, e]));
      const files: ExportFileOption[] = bundle.map((e) => ({
        path: e.relativePath,
        size: e.size,
        category: e.category,
        selected: isPreselected(e.category),
      }));

      const transferSession = await deps.ui.transfer({
        title: "Upload run files to an S3-compatible bucket",
        destinationLabel: label,
        files,
        notices,
        corsAccess: "read-write",
        actionLabel: "Upload files",
        createSession(paths) {
          const items = paths.flatMap((path) => {
            const entry = byPath.get(path);
            return entry ? [{ id: path, label: keyOf(path), bytes: entry.size, entry }] : [];
          });
          const s = createTransferSession(items, async (item, { signal, report }) => {
            report("Reading");
            const data = await item.entry.read();
            signal.throwIfAborted();
            let url: string;
            try {
              // Signed per attempt, so a retry never reuses a stale signature.
              url = await client.presignPutObject(item.label);
            } catch (err) {
              return { ok: false, error: err instanceof Error ? err.message : "Couldn't sign the upload." };
            }
            report(`Uploading ${formatBytes(data.byteLength)}`);
            const outcome = await putToPresignedUrl(
              url,
              toBlob(data, item.entry.contentType),
              { subject: item.label, contentType: item.entry.contentType },
              { fetch: deps.fetch, isAllowed, now, signal }
            );
            if (!outcome.ok && outcome.diagnosis?.code === "expired") session.markNeedsReconnect(choice.connectionId, "expired");
            return outcome;
          });
          const onAbort = () => s.cancel();
          ctx.signal.addEventListener("abort", onAbort, { once: true });
          s.subscribe(() => {
            const sum = summariseTransfers(s.items());
            const active = s.items().find((i) => i.status === "active");
            ctx.onProgress({ done: sum.done + sum.failed, total: sum.total, path: active?.label ?? "" });
          });
          return s;
        },
      });

      const attempted = transferSession?.items().filter((i) => i.attempts > 0) ?? [];
      if (attempted.length === 0) throw abortError("Export cancelled");
      const sum = summariseTransfers(attempted);
      if (sum.done === 0) throw new Error(attempted.find((i) => i.error)?.error ?? "Nothing was uploaded");
      ctx.notify(
        sum.failed === 0
          ? `Uploaded ${plural(sum.done, "file")} to ${label}`
          : `Uploaded ${sum.done} of ${plural(attempted.length, "file")} to ${label}; ${sum.failed} failed`
      );
      const okPaths = new Set(attempted.filter((i) => i.status === "done").map((i) => i.id));
      return {
        provider: "s3",
        destinationId: "s3",
        destinationLabel: label,
        exportedAt: new Date(now()).toISOString(),
        includedEvidence: bundle.some((e) => e.category === "evidence" && okPaths.has(e.relativePath)),
        files: attempted.map((i) => ({ path: i.id, bytes: i.status === "done" ? (i.bytesSent ?? 0) : 0, ok: i.status === "done" })),
        partial: sum.failed > 0,
      };
    },
  };
}
