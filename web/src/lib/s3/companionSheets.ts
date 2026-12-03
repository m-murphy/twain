/**
 * Companion sample-sheet candidates, UI-free: which objects next to a bucket staging look like a
 * sample sheet (Illumina `SampleSheet.csv`, plate maps, `.tsv`/`.csv` tables) and in what order to
 * offer them. Only the staged folder and its parent are searched.
 */
import { CALIBRATION_FILE, COMPACT_FILES } from "../export/bundle";
import type { S3Object } from "./client";
import { isFastqKey } from "./prefixBrowser";

/** Sample sheets are small; bigger tables are almost certainly something else. */
export const MAX_COMPANION_BYTES = 5 * 1024 * 1024;
export const DEFAULT_COMPANION_LIMIT = 20;

export type CompanionReason = "illumina" | "sample-sheet" | "plate-map" | "sheet-like" | "table";

export interface CompanionCandidate {
  key: string;
  fileName: string;
  size: number;
  lastModified?: string;
  /** `prefix`: the staged folder; `parent`: the folder above it. */
  location: "prefix" | "parent";
  reason: CompanionReason;
  score: number;
}

const REASON_SCORE: Record<CompanionReason, number> = {
  illumina: 100,
  "sample-sheet": 85,
  "plate-map": 80,
  "sheet-like": 50,
  table: 0,
};
const LOCATION_BONUS = 10;

/** twain's own export outputs, which are tables but never sample sheets. */
const TWAIN_OUTPUTS = new Set<string>([...COMPACT_FILES, CALIBRATION_FILE].map((n) => n.toLowerCase()));

function dirName(key: string): string {
  return key.slice(0, key.lastIndexOf("/") + 1);
}

/** The staged folder and its parent (just the root when staging from the bucket root). */
export function companionSearchPrefixes(stagePrefix: string): string[] {
  if (!stagePrefix) return [""];
  return [stagePrefix, dirName(stagePrefix.slice(0, -1))];
}

function classify(fileName: string): CompanionReason | null {
  const name = fileName.toLowerCase();
  const ext = name.slice(name.lastIndexOf(".") + 1);
  if (name.startsWith(".") || TWAIN_OUTPUTS.has(name)) return null;
  if (ext !== "tsv" && ext !== "csv" && ext !== "txt") return null;
  let reason: CompanionReason = "table";
  if (name === "samplesheet.csv") reason = "illumina";
  else if (/sample[-_ ]?sheet/.test(name)) reason = "sample-sheet";
  else if (/plate[-_ ]?(map|layout)/.test(name)) reason = "plate-map";
  else if (/sample|plate|layout|metadata|manifest/.test(name)) reason = "sheet-like";
  // A bare .txt is usually a README or checksum list.
  return ext === "txt" && reason === "table" ? null : reason;
}

/**
 * Ranks the objects that look like sample sheets in the staged folder (`stagePrefix`) and its
 * parent: by name (Illumina `SampleSheet.csv`, then sample-sheet and plate-map names, then other
 * sheet-like names, then any `.tsv`/`.csv`), with the staged folder ahead of the parent for the
 * same kind of name, then newest first, then by key.
 */
export function rankCompanionCandidates(
  objects: readonly S3Object[],
  stagePrefix: string,
  opts: { limit?: number; maxBytes?: number } = {}
): CompanionCandidate[] {
  const [own, parent] = companionSearchPrefixes(stagePrefix);
  const maxBytes = opts.maxBytes ?? MAX_COMPANION_BYTES;
  const seen = new Set<string>();
  const out: CompanionCandidate[] = [];
  for (const o of objects) {
    const dir = dirName(o.key);
    const location = dir === own ? "prefix" : parent !== undefined && dir === parent ? "parent" : null;
    if (!location || seen.has(o.key) || isFastqKey(o.key) || o.size <= 0 || o.size > maxBytes) continue;
    const fileName = o.key.slice(dir.length);
    const reason = classify(fileName);
    if (!reason) continue;
    seen.add(o.key);
    out.push({
      key: o.key,
      fileName,
      size: o.size,
      ...(o.lastModified ? { lastModified: o.lastModified } : {}),
      location,
      reason,
      score: REASON_SCORE[reason] + (location === "prefix" ? LOCATION_BONUS : 0),
    });
  }
  const time = (c: CompanionCandidate) => (c.lastModified ? Date.parse(c.lastModified) || 0 : 0);
  out.sort((a, b) => b.score - a.score || time(b) - time(a) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return out.slice(0, opts.limit ?? DEFAULT_COMPANION_LIMIT);
}
