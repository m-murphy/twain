/**
 * Pasted presigned-URL list parser. Pure and UI-free. Accepts anything from a clean one-URL-per-line
 * list to a pasted delivery email: every `http(s)://` token on every line is considered, comments
 * and prose are skipped, non-FASTQ links (checksums, reports) are skipped by name, and plain
 * `http://` links are rejected. Skipped and rejected entries carry redacted URLs only.
 */
import { inspectPresignedUrl } from "./presignedUrl";

const FASTQ_NAME = /\.(fastq|fq)(\.gz)?$/i;
const URL_TOKEN = /\bhttps?:\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>]+$/;
const COMMENT = /^\s*(#|\/\/)/;

export interface ParsedLink {
  /** 1-based line number in the pasted text. */
  line: number;
  /** The full signed URL. Hand it to the presigned link store; never display it. */
  url: string;
  fileName: string;
  displayUrl: string;
}

export type SkipReason = "comment" | "no-url" | "not-fastq";

export interface SkippedLine {
  line: number;
  reason: SkipReason;
  /** File name for `not-fastq` entries. */
  label?: string;
}

export type RejectReason = "insecure" | "duplicate" | "invalid";

export interface RejectedLink {
  line: number;
  reason: RejectReason;
  label: string;
  displayUrl: string;
}

export interface UrlListParseResult {
  links: ParsedLink[];
  /** Comments, prose lines and non-FASTQ links. Blank lines are counted but not listed. */
  skipped: SkippedLine[];
  /** Everything skipped, including blank lines. */
  skippedCount: number;
  rejected: RejectedLink[];
}

export function parseUrlList(text: string): UrlListParseResult {
  const result: UrlListParseResult = { links: [], skipped: [], skippedCount: 0, rejected: [] };
  const seen = new Set<string>();
  const skip = (entry: SkippedLine) => {
    result.skipped.push(entry);
    result.skippedCount++;
  };

  text.split(/\r?\n/).forEach((raw, i) => {
    const line = i + 1;
    if (raw.trim() === "") {
      result.skippedCount++;
      return;
    }
    if (COMMENT.test(raw)) return skip({ line, reason: "comment" });
    const tokens = raw.match(URL_TOKEN) ?? [];
    if (tokens.length === 0) return skip({ line, reason: "no-url" });

    for (const token of tokens) {
      const url = token.replace(TRAILING_PUNCTUATION, "");
      const info = inspectPresignedUrl(url);
      const label = info.fileName || info.displayUrl;
      if (!info.host) {
        result.rejected.push({ line, reason: "invalid", label, displayUrl: info.displayUrl });
      } else if (!FASTQ_NAME.test(info.fileName)) {
        skip({ line, reason: "not-fastq", label });
      } else if (!/^https:/i.test(url)) {
        result.rejected.push({ line, reason: "insecure", label, displayUrl: info.displayUrl });
      } else if (seen.has(url)) {
        result.rejected.push({ line, reason: "duplicate", label, displayUrl: info.displayUrl });
      } else {
        seen.add(url);
        result.links.push({ line, url, fileName: info.fileName, displayUrl: info.displayUrl });
      }
    }
  });
  return result;
}
