/** Shared S3 test doubles: a `fetch` that records requests and serves scripted replies, plus S3's XML bodies. */

export type S3Reply = { status: number; body?: string | null } | Response | "network";

export interface RecordedRequest {
  method: string;
  url: URL;
  headers: Headers;
  mode?: RequestMode;
  body?: BodyInit | null;
}

export type S3Responder = (req: RecordedRequest, n: number) => S3Reply | Promise<S3Reply>;

/**
 * A fake `fetch` that records every request. `replies` is either a script served in order (then
 * `fallback` once it runs out) or a function of the request and its 1-based index.
 */
export function fakeS3Fetch(replies: S3Reply[] | S3Responder = [], fallback: S3Reply = { status: 500 }) {
  const requests: RecordedRequest[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const req: RecordedRequest = { method: init?.method ?? "GET", url, headers: new Headers(init?.headers), mode: init?.mode, body: init?.body };
    requests.push(req);
    const reply = typeof replies === "function" ? await replies(req, requests.length) : (replies.shift() ?? fallback);
    if (reply === "network") throw new TypeError("Failed to fetch");
    if (reply instanceof Response) return reply;
    return new Response(reply.body ?? null, { status: reply.status });
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

export type ListedObject = string | { key: string; size?: number };

/** A ListObjectsV2 `ListBucketResult` body. Objects given as bare keys get size 1. */
export function listXml(objects: readonly ListedObject[] = [], opts: { truncated?: boolean; nextToken?: string } = {}): string {
  const contents = objects
    .map((o) => (typeof o === "string" ? { key: o } : o))
    .map((o) => `<Contents><Key>${o.key}</Key><Size>${o.size ?? 1}</Size></Contents>`)
    .join("");
  const token = opts.nextToken ? `<NextContinuationToken>${opts.nextToken}</NextContinuationToken>` : "";
  return `<ListBucketResult><IsTruncated>${opts.truncated ?? false}</IsTruncated>${token}${contents}</ListBucketResult>`;
}

/** An S3 `<Error>` document; `extra` goes inside it (e.g. `<Region>eu-central-1</Region>`). */
export function errorXml(code: string, extra = ""): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>Details for ${code}</Message>${extra}</Error>`;
}
