/**
 * Prefix navigation for the S3 bucket browser, UI-free: jump-to-prefix parsing (plain prefixes and
 * `s3://bucket/prefix/` URIs), breadcrumbs, and a one-level listing that follows continuation
 * tokens with a running count.
 */
import { abortError } from "../abort";
import type { S3Client, S3Object } from "./client";

export type PrefixInputResult = { ok: true; prefix: string } | { ok: false; error: string };

/** Folder-form prefix: no leading slash, single slashes, trailing slash unless it is the root (""). */
export function normalizePrefix(raw: string): string {
  const parts = raw.split("/").filter((p) => p.length > 0);
  return parts.length ? `${parts.join("/")}/` : "";
}

/** Parses a typed or pasted prefix, or an `s3://bucket/prefix/` URI for the connected bucket. */
export function parsePrefixInput(input: string, bucket: string): PrefixInputResult {
  const text = input.trim();
  const uri = /^s3:\/\/([^/]+)(\/.*)?$/i.exec(text);
  if (uri) {
    const uriBucket = uri[1]!;
    if (uriBucket !== bucket) {
      return { ok: false, error: `That URI is for bucket "${uriBucket}", but this connection is to "${bucket}". Connect to that bucket first.` };
    }
    return { ok: true, prefix: normalizePrefix(uri[2] ?? "") };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    return { ok: false, error: "Enter a prefix such as runs/2026-11/ or an s3://bucket/prefix/ URI." };
  }
  return { ok: true, prefix: normalizePrefix(text) };
}

export interface Breadcrumb {
  label: string;
  prefix: string;
}

export function breadcrumbsFor(bucket: string, prefix: string): Breadcrumb[] {
  const crumbs: Breadcrumb[] = [{ label: bucket, prefix: "" }];
  let acc = "";
  for (const part of prefix.split("/").filter(Boolean)) {
    acc += `${part}/`;
    crumbs.push({ label: part, prefix: acc });
  }
  return crumbs;
}

/** Whether an object key names a FASTQ file (`.fastq`/`.fq`, optionally gzipped). */
export function isFastqKey(key: string): boolean {
  return /\.(?:fastq|fq)(?:\.gz)?$/i.test(key);
}

/** A folder or object key relative to its parent prefix. */
export function prefixLabel(key: string, parent: string): string {
  return key.startsWith(parent) ? key.slice(parent.length) : key;
}

export interface PrefixListing {
  prefix: string;
  /** Child folder prefixes (full keys ending in "/"), in listing order. */
  folders: string[];
  /** Objects directly under the prefix, without the folder-marker object equal to the prefix. */
  objects: S3Object[];
  pages: number;
  /** False when the listing stopped at `maxObjects` before the last page. */
  complete: boolean;
}

export interface ListPrefixOptions {
  signal?: AbortSignal;
  /** Called after every page with the listing so far. */
  onProgress?: (listing: PrefixListing) => void;
  /** Stop after this many objects plus folders (the UI keeps a large folder responsive). */
  maxObjects?: number;
}

export const DEFAULT_MAX_LISTED = 50_000;

/** Lists one level under `prefix`, following every continuation token. */
export async function listPrefix(client: S3Client, prefix: string, opts: ListPrefixOptions = {}): Promise<PrefixListing> {
  const max = opts.maxObjects ?? DEFAULT_MAX_LISTED;
  const listing: PrefixListing = { prefix, folders: [], objects: [], pages: 0, complete: false };
  let continuationToken: string | undefined;
  for (;;) {
    if (opts.signal?.aborted) throw abortError("Listing cancelled");
    const page = await client.listObjects({ prefix, recursive: false, continuationToken, signal: opts.signal });
    listing.pages++;
    listing.folders.push(...page.commonPrefixes);
    listing.objects.push(...page.objects.filter((o) => o.key !== prefix));
    continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
    listing.complete = !continuationToken;
    opts.onProgress?.({ ...listing, folders: [...listing.folders], objects: [...listing.objects] });
    if (listing.complete || listing.objects.length + listing.folders.length >= max) return listing;
  }
}
