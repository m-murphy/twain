/**
 * Presigned PUT manifest: file name → presigned PUT URL, for exporting a run one file per URL.
 * Pure and UI-free. Accepts TSV/CSV (with or without a header, two columns or one column of URLs),
 * and JSON (an object map, an array of records, or `{ files | uploads | urls: [...] }`).
 *
 * Signed URLs are kept only in `entries[].url`. Errors and `displayUrl` never carry a query string.
 */
import { inspectPresignedUrl } from "./presignedUrl";

export interface PutManifestEntry {
  /** 1-based line (TSV/CSV) or record (JSON) number. */
  line: number;
  /** File name or path as written in the manifest. */
  file: string;
  /** The signed PUT URL. Never display or log it. */
  url: string;
  /** The URL without query string, for display. */
  displayUrl: string;
  /** Content-Type the URL was signed for; "" means send none. */
  contentType?: string;
}

export interface PutManifestError {
  line: number;
  message: string;
}

export interface PutManifestParseResult {
  entries: PutManifestEntry[];
  errors: PutManifestError[];
}

const FILE_ALIASES = new Set(["file", "filename", "file_name", "name", "path", "key", "object", "object_key", "output"]);
const URL_ALIASES = new Set(["url", "put_url", "upload_url", "presigned_url", "signed_url", "link", "href"]);
const TYPE_ALIASES = new Set(["content_type", "contenttype", "mime", "mime_type", "type"]);

const normHeader = (h: string) => h.trim().toLowerCase().replace(/[\s-]+/g, "_");
const looksLikeUrl = (v: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(v.trim());

/** Splits one delimited line, honouring double quotes (`""` escapes a quote). */
function splitLine(line: string, delim: string): string[] {
  const out: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell.trim() === "") {
      quoted = true;
      cell = "";
    } else if (ch === delim) {
      out.push(cell.trim());
      cell = "";
    } else cell += ch;
  }
  out.push(cell.trim());
  return out;
}

class Collector {
  readonly result: PutManifestParseResult = { entries: [], errors: [] };
  private readonly seen = new Set<string>();

  add(line: number, file: string, url: string, contentType?: string): void {
    const trimmedUrl = url.trim();
    if (!trimmedUrl) return this.error(line, `${file || "Row"}: no upload URL.`);
    const info = inspectPresignedUrl(trimmedUrl);
    const name = file.trim() || info.fileName;
    if (!info.host) return this.error(line, `${name || "Row"}: the upload URL isn't a valid URL.`);
    if (!/^https:/i.test(trimmedUrl)) return this.error(line, `${name}: upload URLs must use https:// (${info.displayUrl}).`);
    if (!name) return this.error(line, `No file name for ${info.displayUrl}.`);
    if (this.seen.has(name)) return this.error(line, `${name} is listed more than once; only the first URL is used.`);
    this.seen.add(name);
    const entry: PutManifestEntry = { line, file: name, url: trimmedUrl, displayUrl: info.displayUrl };
    if (contentType !== undefined) entry.contentType = contentType.trim();
    this.result.entries.push(entry);
  }

  error(line: number, message: string): void {
    this.result.errors.push({ line, message });
  }
}

function parseDelimited(text: string, c: Collector): void {
  const lines = text.split(/\r?\n/);
  const firstData = lines.find((l) => l.trim() !== "" && !l.trim().startsWith("#")) ?? "";
  const delim = firstData.includes("\t") ? "\t" : ",";
  let cols: { file: number; url: number; type: number } | null = null;
  let headerSeen = false;

  lines.forEach((raw, i) => {
    const line = i + 1;
    if (raw.trim() === "" || raw.trim().startsWith("#")) return;
    const cells = splitLine(raw, delim);
    if (!headerSeen) {
      headerSeen = true;
      const names = cells.map(normHeader);
      const file = names.findIndex((n) => FILE_ALIASES.has(n));
      const url = names.findIndex((n) => URL_ALIASES.has(n));
      if (url >= 0) {
        cols = { file, url, type: names.findIndex((n) => TYPE_ALIASES.has(n)) };
        return;
      }
    }
    if (cols) {
      const type = cols.type >= 0 ? (cells[cols.type] ?? "") : undefined;
      return c.add(line, cols.file >= 0 ? (cells[cols.file] ?? "") : "", cells[cols.url] ?? "", type);
    }
    // Headerless: the URL is whichever cell looks like one; the file name is the first other cell.
    const urlAt = cells.findIndex(looksLikeUrl);
    if (urlAt < 0) return c.error(line, "No upload URL on this line.");
    const file = cells.find((v, j) => j !== urlAt && v !== "") ?? "";
    c.add(line, file, cells[urlAt]!);
  });
}

function pick(record: Record<string, unknown>, aliases: Set<string>): string | undefined {
  for (const [k, v] of Object.entries(record)) {
    if (aliases.has(normHeader(k)) && typeof v === "string") return v;
  }
  return undefined;
}

function parseJson(text: string, c: Collector): void {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return c.error(1, "The manifest isn't valid JSON.");
  }
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    const wrapped = ["files", "uploads", "urls", "entries"].map((k) => obj[k]).find(Array.isArray);
    if (wrapped) data = wrapped;
    else {
      Object.entries(obj).forEach(([file, url], i) => {
        if (typeof url === "string") c.add(i + 1, file, url);
        else c.error(i + 1, `${file}: the value must be an upload URL string.`);
      });
      return;
    }
  }
  if (!Array.isArray(data)) return c.error(1, "Expected a JSON object or array of { file, url } records.");
  data.forEach((item, i) => {
    if (typeof item === "string") return c.add(i + 1, "", item);
    if (!item || typeof item !== "object") return c.error(i + 1, "Expected a { file, url } record.");
    const rec = item as Record<string, unknown>;
    c.add(i + 1, pick(rec, FILE_ALIASES) ?? "", pick(rec, URL_ALIASES) ?? "", pick(rec, TYPE_ALIASES));
  });
}

export function parsePutManifest(text: string): PutManifestParseResult {
  const c = new Collector();
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) parseJson(trimmed, c);
  else parseDelimited(text, c);
  return c.result;
}

export interface PutManifestMatch {
  /** Bundle paths with a URL, in bundle order. */
  matched: Array<{ path: string; entry: PutManifestEntry }>;
  /** Bundle paths no manifest entry names. */
  unmatchedFiles: string[];
  /** Manifest entries that name no bundle file. */
  unmatchedEntries: PutManifestEntry[];
}

function normaliseKey(file: string, runName: string | undefined): string {
  let key = file.trim().replace(/\\/g, "/").replace(/^(\.\/|\/)+/, "");
  if (runName && key.startsWith(`${runName}/`)) key = key.slice(runName.length + 1);
  return key;
}

const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/**
 * Pairs bundle paths with manifest entries: exact relative path first (an optional `<run name>/`
 * prefix is ignored), then a bare file name that names exactly one bundle file.
 */
export function matchPutManifest(
  bundlePaths: readonly string[],
  entries: readonly PutManifestEntry[],
  opts: { runName?: string } = {}
): PutManifestMatch {
  const byPath = new Map<string, PutManifestEntry>();
  const used = new Set<PutManifestEntry>();
  const paths = new Set(bundlePaths);
  for (const entry of entries) {
    const key = normaliseKey(entry.file, opts.runName);
    if (paths.has(key) && !byPath.has(key)) {
      byPath.set(key, entry);
      used.add(entry);
    }
  }
  for (const entry of entries) {
    if (used.has(entry)) continue;
    const key = normaliseKey(entry.file, opts.runName);
    if (key.includes("/")) continue;
    const candidates = bundlePaths.filter((p) => baseName(p) === key && !byPath.has(p));
    if (candidates.length === 1) {
      byPath.set(candidates[0]!, entry);
      used.add(entry);
    }
  }
  return {
    matched: bundlePaths.flatMap((path) => {
      const entry = byPath.get(path);
      return entry ? [{ path, entry }] : [];
    }),
    unmatchedFiles: bundlePaths.filter((p) => !byPath.has(p)),
    unmatchedEntries: entries.filter((e) => !used.has(e)),
  };
}
