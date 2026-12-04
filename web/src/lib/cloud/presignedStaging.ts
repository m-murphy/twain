/**
 * Turns parsed presigned links into staged pairs: pairs R1/R2 with the shared FASTQ name rules,
 * then (after the link check) builds secret-free `presigned` descriptors for pairs whose mates both
 * passed. UI-free.
 */
import { parseFastqName } from "../fastqMatch";
import type { PresignedLinkStore } from "../remote/presignedLinkStore";
import type { ExplicitFastqPair } from "../../sources/staging";
import type { LinkCheckResult } from "./linkCheck";
import { presignedDescriptor } from "./presignedDescriptors";
import type { ParsedLink } from "./urlList";

export interface PlannedPair {
  sample: string;
  r1: ParsedLink;
  r2: ParsedLink;
}

export interface PresignedLinkPlan {
  pairs: PlannedPair[];
  /** File names of R1 or R2 links without a mate. */
  orphans: string[];
  /** FASTQ file names that don't follow any R1/R2 naming rule. */
  unpaired: string[];
}

export function pairParsedLinks(links: readonly ParsedLink[]): PresignedLinkPlan {
  const bySample = new Map<string, { r1?: ParsedLink; r2?: ParsedLink }>();
  const unpaired: string[] = [];
  for (const link of links) {
    const parsed = parseFastqName(link.fileName);
    if (!parsed) {
      unpaired.push(link.fileName);
      continue;
    }
    const slot = bySample.get(parsed.sample) ?? {};
    if (parsed.mate === 1) slot.r1 = link;
    else slot.r2 = link;
    bySample.set(parsed.sample, slot);
  }
  const pairs: PlannedPair[] = [];
  const orphans: string[] = [];
  for (const [sample, slot] of [...bySample].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (slot.r1 && slot.r2) pairs.push({ sample, r1: slot.r1, r2: slot.r2 });
    else orphans.push((slot.r1 ?? slot.r2)!.fileName);
  }
  return { pairs, orphans, unpaired };
}

/** Link-check results keyed by the signed URL. */
export type LinkCheckResults = ReadonlyMap<string, Omit<LinkCheckResult, "id">>;

export interface PresignedStage {
  pairs: ExplicitFastqPair[];
  /** Pairs left out, with the mates that failed (or were never checked). */
  excluded: Array<{ sample: string; files: string[] }>;
}

/**
 * Stages every pair whose mates both passed the link check. Each staged link is put in `store`;
 * the descriptors carry only its link id and redacted URL.
 */
export function buildPresignedStage(
  pairs: readonly PlannedPair[],
  results: LinkCheckResults,
  store: PresignedLinkStore
): PresignedStage {
  const stage: PresignedStage = { pairs: [], excluded: [] };
  for (const pair of pairs) {
    const r1 = results.get(pair.r1.url);
    const r2 = results.get(pair.r2.url);
    const failed = [
      ...(!r1 || r1.diagnosis ? [pair.r1.fileName] : []),
      ...(!r2 || r2.diagnosis ? [pair.r2.fileName] : []),
    ];
    if (failed.length > 0 || !r1 || !r2) {
      stage.excluded.push({ sample: pair.sample, files: failed });
      continue;
    }
    stage.pairs.push({
      sample: pair.sample,
      r1: presignedDescriptor(store, { url: pair.r1.url, fileName: pair.r1.fileName, size: r1.size }),
      r2: presignedDescriptor(store, { url: pair.r2.url, fileName: pair.r2.fileName, size: r2.size }),
    });
  }
  return stage;
}
