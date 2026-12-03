/**
 * Main-thread, memory-only store for presigned URLs. A signed URL is a bearer credential, so it is
 * never put in a descriptor, IndexedDB, or a worker message: descriptors carry only `linkId` and a
 * redacted display URL, and the `presigned` resolver looks the signed URL up here.
 */

/** Removes the query string and fragment from a URL (or URL-like string). */
export function redactUrlForDisplay(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url.replace(/[?#].*$/s, "");
  }
}

export interface PresignedLinkStore {
  put(signedUrl: string): { linkId: string; displayUrl: string };
  get(linkId: string): string | undefined;
  delete(linkId: string): void;
  clear(): void;
}

function newLinkId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `link_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export function createPresignedLinkStore(): PresignedLinkStore {
  const links = new Map<string, string>();
  return {
    put(signedUrl) {
      const linkId = newLinkId();
      links.set(linkId, signedUrl);
      return { linkId, displayUrl: redactUrlForDisplay(signedUrl) };
    },
    get: (linkId) => links.get(linkId),
    delete: (linkId) => void links.delete(linkId),
    clear: () => links.clear(),
  };
}

/** The app-wide store, filled by the presigned source tab and read by the `presigned` resolver. */
export const presignedLinkStore: PresignedLinkStore = createPresignedLinkStore();
