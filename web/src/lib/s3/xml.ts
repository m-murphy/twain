/**
 * Small purpose-built extractor for the two S3 XML documents twain reads (`ListBucketResult` and
 * `Error`). No `DOMParser`, so it runs on the main thread, in workers and under Node tests.
 * S3 XML is flat and namespaced only by a default `xmlns`, which this ignores.
 */

export interface S3Object {
  key: string;
  /** Bytes. */
  size: number;
  lastModified?: string;
  etag?: string;
}

export interface ListObjectsPage {
  objects: S3Object[];
  /** Folder-like prefixes (only with a delimiter), each ending in the delimiter. */
  commonPrefixes: string[];
  isTruncated: boolean;
  nextContinuationToken?: string;
}

/** The fields twain reads from an S3 `<Error>` document. */
export interface S3ErrorDocument {
  code?: string;
  message?: string;
  region?: string;
  endpoint?: string;
  serverTime?: string;
  requestTime?: string;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeXmlText(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === "#") {
      const code = entity[1] === "x" || entity[1] === "X" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[entity] ?? match;
  });
}

/** Raw inner text of every `<tag>…</tag>` (or `""` for `<tag/>`) in `xml`, in document order. */
function elements(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</${tag}\\s*>)`, "g");
  return Array.from(xml.matchAll(re), (m) => m[1] ?? "");
}

function text(xml: string, tag: string): string | undefined {
  const first = elements(xml, tag)[0];
  return first === undefined ? undefined : decodeXmlText(first);
}

/** Parses a `ListObjectsV2` response. Throws if the body is not a `ListBucketResult`. */
export function parseListBucketResult(xml: string): ListObjectsPage {
  const root = elements(xml, "ListBucketResult")[0];
  if (root === undefined) throw new Error("Not a ListBucketResult document");
  const urlEncoded = text(root, "EncodingType") === "url";
  const name = (raw: string) => (urlEncoded ? decodeURIComponent(raw.replace(/\+/g, " ")) : raw);

  const objects = elements(root, "Contents").map((block): S3Object => {
    const size = Number(text(block, "Size") ?? "0");
    const object: S3Object = { key: name(text(block, "Key") ?? ""), size: Number.isFinite(size) ? size : 0 };
    const lastModified = text(block, "LastModified");
    const etag = text(block, "ETag");
    if (lastModified) object.lastModified = lastModified;
    if (etag) object.etag = etag;
    return object;
  });
  const commonPrefixes = elements(root, "CommonPrefixes")
    .map((block) => text(block, "Prefix"))
    .filter((p): p is string => p !== undefined)
    .map(name);
  // Ignore nested `<Prefix>` values: only the top-level fields below are read from `root`.
  const withoutBlocks = root.replace(/<(Contents|CommonPrefixes)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/g, "");
  const page: ListObjectsPage = {
    objects,
    commonPrefixes,
    isTruncated: text(withoutBlocks, "IsTruncated") === "true",
  };
  const token = text(withoutBlocks, "NextContinuationToken");
  if (token) page.nextContinuationToken = token;
  return page;
}

/** Parses an S3 `<Error>` document, or returns undefined when the body is not one. */
export function parseErrorDocument(xml: string): S3ErrorDocument | undefined {
  const root = elements(xml, "Error")[0];
  if (root === undefined) return undefined;
  const doc: S3ErrorDocument = {};
  const fields = [
    ["code", "Code"],
    ["message", "Message"],
    ["region", "Region"],
    ["endpoint", "Endpoint"],
    ["serverTime", "ServerTime"],
    ["requestTime", "RequestTime"],
  ] as const;
  for (const [field, tag] of fields) {
    const value = text(root, tag);
    if (value !== undefined) doc[field] = value.trim();
  }
  return doc;
}
