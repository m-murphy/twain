/**
 * Bucket-browser selection, UI-free: text/glob filtering, recursive FASTQ listing, R1/R2 pairing
 * with pre-stage totals, run-name suggestion, and secret-free `s3` descriptors for staging.
 */
import { abortError } from "../abort";
import { parseFastqName } from "../fastqMatch";
import type { S3RemoteFastq } from "../../types";
import type { ExplicitFastqPair } from "../../sources/staging";
import type { S3Client, S3Connection, S3Object } from "./client";
import { describeConnection } from "./connectionProfiles";
import { DEFAULT_MAX_LISTED, isFastqKey } from "./prefixBrowser";

const GLOB_CHARS = /[*?[]/;

function baseName(key: string): string {
  return key.slice(key.lastIndexOf("/") + 1);
}

function dirName(key: string): string {
  return key.slice(0, key.lastIndexOf("/") + 1);
}

function globToRegExp(glob: string): RegExp {
  let src = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        src += ".*";
        i++;
      } else src += "[^/]*";
    } else if (c === "?") src += "[^/]";
    else if (c === "[") {
      const end = glob.indexOf("]", i + 2);
      if (end === -1) src += "\\[";
      else {
        const body = glob.slice(i + 1, end).replace(/\\/g, "\\\\");
        src += `[${body.startsWith("!") ? `^${body.slice(1)}` : body}]`;
        i = end;
      }
    } else src += c.replace(/[.+^${}()|\\\]]/g, "\\$&");
  }
  return new RegExp(`^${src}$`, "i");
}

/**
 * Filters objects by a pattern matched below `prefix`. Plain text is a case-insensitive substring of
 * the relative path. A glob (`*`, `?`, `[...]`) is matched against the file name, or against the
 * relative path when it contains a `/` (`*` stays within one folder, `**` crosses folders).
 */
export function filterObjects(objects: readonly S3Object[], pattern: string, prefix: string): S3Object[] {
  const p = pattern.trim();
  if (!p) return [...objects];
  const rel = (key: string) => (key.startsWith(prefix) ? key.slice(prefix.length) : key);
  if (!GLOB_CHARS.test(p)) {
    const needle = p.toLowerCase();
    return objects.filter((o) => rel(o.key).toLowerCase().includes(needle));
  }
  const re = globToRegExp(p);
  const onPath = p.includes("/");
  return objects.filter((o) => re.test(onPath ? rel(o.key) : baseName(o.key)));
}

export interface S3PlannedPair {
  sample: string;
  r1: S3Object;
  r2: S3Object;
}

export interface S3SelectionPlan {
  /** Sorted by sample. */
  pairs: S3PlannedPair[];
  /** Keys of R1 or R2 FASTQs without a mate in the same folder. */
  orphans: string[];
  /** Keys of FASTQs whose names follow no R1/R2 rule. */
  unpaired: string[];
  /** Keys left out because the same sample name was already paired (in an earlier folder). */
  duplicates: string[];
  pairedBytes: number;
  /** FASTQ objects considered (non-FASTQ keys are ignored). */
  fastqCount: number;
}

/** Pairs selected FASTQs by name within each folder. Samples must be unique across folders. */
export function planS3Selection(objects: readonly S3Object[]): S3SelectionPlan {
  const plan: S3SelectionPlan = { pairs: [], orphans: [], unpaired: [], duplicates: [], pairedBytes: 0, fastqCount: 0 };
  const slots = new Map<string, { sample: string; r1?: S3Object; r2?: S3Object; extra: string[] }>();
  const sorted = objects.filter((o) => isFastqKey(o.key)).sort((a, b) => a.key.localeCompare(b.key));
  plan.fastqCount = sorted.length;
  for (const o of sorted) {
    const parsed = parseFastqName(baseName(o.key));
    if (!parsed) {
      plan.unpaired.push(o.key);
      continue;
    }
    const id = `${dirName(o.key)}\n${parsed.sample}`;
    const slot = slots.get(id) ?? { sample: parsed.sample, extra: [] };
    const mate = parsed.mate === 1 ? "r1" : "r2";
    if (slot[mate]) slot.extra.push(o.key);
    else slot[mate] = o;
    slots.set(id, slot);
  }
  const seen = new Set<string>();
  for (const slot of slots.values()) {
    if (!slot.r1 || !slot.r2) {
      plan.orphans.push((slot.r1 ?? slot.r2)!.key);
      plan.duplicates.push(...slot.extra);
      continue;
    }
    if (seen.has(slot.sample)) {
      plan.duplicates.push(slot.r1.key, slot.r2.key, ...slot.extra);
      continue;
    }
    seen.add(slot.sample);
    plan.duplicates.push(...slot.extra);
    plan.pairs.push({ sample: slot.sample, r1: slot.r1, r2: slot.r2 });
    plan.pairedBytes += slot.r1.size + slot.r2.size;
  }
  plan.pairs.sort((a, b) => a.sample.localeCompare(b.sample));
  plan.orphans.sort();
  plan.duplicates.sort();
  return plan;
}

/** The prefix's last path segment, or undefined at the bucket root. */
export function suggestRunName(prefix: string): string | undefined {
  const parts = prefix.split("/").filter(Boolean);
  return parts[parts.length - 1];
}

export interface S3StageContext {
  connectionId: string;
  connection: S3Connection;
  /** The browsed prefix the selection was made from (recorded as the `prefix` input-source attribute). */
  prefix: string;
}

/** A secret-free `s3` descriptor for one object. Throws `S3ConfigError` for an invalid connection. */
export function s3Descriptor(ctx: S3StageContext, o: S3Object): S3RemoteFastq {
  const { endpointHost, addressing, region } = describeConnection(ctx.connection);
  return {
    kind: "s3",
    name: baseName(o.key),
    size: o.size,
    connectionId: ctx.connectionId,
    endpointHost,
    bucket: ctx.connection.bucket,
    key: o.key,
    region,
    addressing,
    sourceAttributes: { prefix: ctx.prefix },
  };
}

export function buildS3StagePairs(plan: S3SelectionPlan, ctx: S3StageContext): ExplicitFastqPair[] {
  return plan.pairs.map((p) => ({ sample: p.sample, r1: s3Descriptor(ctx, p.r1), r2: s3Descriptor(ctx, p.r2) }));
}

export interface RecursiveListing {
  /** FASTQ objects at any depth under the prefix. */
  objects: S3Object[];
  /** False when the scan stopped at `maxObjects`. */
  complete: boolean;
}

/** Lists every FASTQ object under `prefix` at any depth (no delimiter), following continuation tokens. */
export async function listFastqsRecursive(
  client: S3Client,
  prefix: string,
  opts: { signal?: AbortSignal; onProgress?: (scanned: number) => void; maxObjects?: number } = {}
): Promise<RecursiveListing> {
  const max = opts.maxObjects ?? DEFAULT_MAX_LISTED;
  const objects: S3Object[] = [];
  let scanned = 0;
  for await (const page of client.listAllPages({ prefix, recursive: true, signal: opts.signal })) {
    if (opts.signal?.aborted) throw abortError("Listing cancelled");
    scanned += page.objects.length;
    objects.push(...page.objects.filter((o) => isFastqKey(o.key)));
    opts.onProgress?.(scanned);
    if (scanned >= max && page.isTruncated) return { objects, complete: false };
  }
  return { objects, complete: true };
}

/**
 * The prefix a staging is recorded under (and named after): the browsed prefix when every selected
 * key is below it, otherwise the deepest folder the keys share.
 */
export function stagePrefixFor(browsedPrefix: string, keys: readonly string[]): string {
  if (keys.every((k) => k.startsWith(browsedPrefix))) return browsedPrefix;
  let common = dirName(keys[0] ?? "");
  for (const k of keys) {
    while (common && !k.startsWith(common)) common = dirName(common.slice(0, -1));
  }
  return common;
}
