/**
 * Builds `presigned` remote FASTQ descriptors. The signed URL goes into the main-thread presigned
 * link store; the descriptor keeps only the link id, the redacted display URL and the host.
 */
import type { PresignedLinkStore } from "../remote/presignedLinkStore";
import type { PresignedRemoteFastq } from "../../types";
import { inspectPresignedUrl } from "./presignedUrl";

export interface PresignedLinkInput {
  url: string;
  fileName: string;
  /** Total bytes from the link check, or `null` when unknown. */
  size: number | null;
}

export function presignedDescriptor(store: PresignedLinkStore, link: PresignedLinkInput): PresignedRemoteFastq {
  const { linkId, displayUrl } = store.put(link.url);
  const { host } = inspectPresignedUrl(link.url);
  return {
    kind: "presigned",
    name: link.fileName,
    size: link.size,
    linkId,
    displayUrl,
    sourceAttributes: host ? { host } : {},
  };
}
