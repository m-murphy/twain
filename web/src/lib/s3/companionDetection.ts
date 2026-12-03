/**
 * Companion sample-sheet detection for a bucket staging: lists the staged folder and its parent,
 * ranks sample-sheet-like objects, downloads candidates through the `s3` resolver (a fresh presigned
 * GET each time) and parses them with the foundation sniffing entry point into `s3-companion`
 * layers with a match count. UI-free; the client, resolver and text fetch are injected.
 */
import { abortError } from "../abort";
import type { RemoteTextResult, RemoteTextTarget } from "../cloud/remoteText";
import { scrubUrls } from "../remote/fetchPlan";
import type { RemoteFetchResolver } from "../remote/resolver";
import { mergeLayers, type SampleSheetLayer } from "../sampleSheetMerge";
import { sampleSheetTextToLayer } from "../../sampleSheet/textLayer";
import type { SampleSheetSniffer } from "../../sampleSheet/types";
import type { S3Client, S3Connection, S3Object } from "./client";
import { companionSearchPrefixes, MAX_COMPANION_BYTES, rankCompanionCandidates, type CompanionCandidate } from "./companionSheets";
import { s3Descriptor } from "./selection";

/** What a bucket staging hands to detection. Secret-free: keys stay in the credential session. */
export interface CompanionSearch {
  connectionId: string;
  connection: S3Connection;
  /** The folder the staging is recorded under (see `stagePrefixFor`). */
  stagePrefix: string;
  stagedSampleIds: string[];
}

export interface CompanionPreview {
  candidate: CompanionCandidate;
  /** `null` when the download failed or the file has no sample rows. */
  layer: SampleSheetLayer | null;
  /** Sheet rows that match a staged sample, out of `total` rows. */
  matched: number;
  total: number;
  /** Redacted reason the candidate could not be used. */
  error?: string;
}

export interface CompanionDeps {
  client: Pick<S3Client, "listObjects">;
  resolver: Pick<RemoteFetchResolver<"s3">, "resolve">;
  fetchText(target: RemoteTextTarget, signal?: AbortSignal): Promise<RemoteTextResult>;
  /** Defaults to the registered sniffers. */
  sniffers?: SampleSheetSniffer[];
}

export interface CompanionDetection {
  candidates: CompanionCandidate[];
  /** Previews of the top candidates, in rank order. */
  previews: CompanionPreview[];
  /** The preview matching the most staged samples (rank breaks ties); `null` when none matches any. */
  best: CompanionPreview | null;
}

export const DEFAULT_MAX_PREVIEWS = 3;
const LIST_PAGE_KEYS = 1000;

/** Lists the staged folder and its parent (one page each) and ranks what looks like a sample sheet. */
export async function listCompanionCandidates(
  search: CompanionSearch,
  deps: Pick<CompanionDeps, "client">,
  signal?: AbortSignal
): Promise<CompanionCandidate[]> {
  const objects: S3Object[] = [];
  let firstError: unknown = null;
  let listedAny = false;
  for (const prefix of companionSearchPrefixes(search.stagePrefix)) {
    if (signal?.aborted) throw abortError("Sample-sheet search cancelled");
    try {
      const page = await deps.client.listObjects({ prefix, maxKeys: LIST_PAGE_KEYS, signal });
      objects.push(...page.objects);
      listedAny = true;
    } catch (err) {
      if (signal?.aborted) throw abortError("Sample-sheet search cancelled");
      // The parent may be outside what the keys may list; the staged folder alone is still useful.
      firstError ??= err;
    }
  }
  if (!listedAny && firstError) throw firstError;
  return rankCompanionCandidates(objects, search.stagePrefix);
}

const folderOf = (search: CompanionSearch, c: CompanionCandidate) =>
  `s3://${search.connection.bucket}/${c.key.slice(0, c.key.length - c.fileName.length)}`;

/** Downloads one candidate through the `s3` resolver and parses it into a proposed-ready layer. */
export async function loadCompanionPreview(
  search: CompanionSearch,
  candidate: CompanionCandidate,
  deps: CompanionDeps,
  signal?: AbortSignal
): Promise<CompanionPreview> {
  const failed = (error: string): CompanionPreview => ({ candidate, layer: null, matched: 0, total: 0, error });
  const descriptor = s3Descriptor(
    { connectionId: search.connectionId, connection: search.connection, prefix: search.stagePrefix },
    { key: candidate.key, size: candidate.size }
  );
  let text: string;
  try {
    const plan = await deps.resolver.resolve(descriptor, { purpose: "download", signal });
    const res = await deps.fetchText({ url: plan.url, name: candidate.fileName }, signal);
    if (res.kind === "too-large") {
      return failed(`${candidate.fileName} is larger than ${MAX_COMPANION_BYTES / (1024 * 1024)} MB, so it is not a sample sheet.`);
    }
    if (res.kind === "failed") return failed(`${candidate.fileName}: ${res.diagnosis.message}`);
    text = res.text;
  } catch (err) {
    if (signal?.aborted) throw abortError("Sample-sheet search cancelled");
    const message = scrubUrls(err instanceof Error ? err.message : String(err));
    return failed(message.includes(candidate.fileName) ? message : `${candidate.fileName}: ${message}`);
  }

  const parsed = sampleSheetTextToLayer(text, candidate.fileName, deps.sniffers);
  if (parsed.rows.length === 0) return failed(`No sample rows found in ${candidate.fileName}.`);
  const counts = mergeLayers([{ ...parsed, kind: "s3-companion" }], search.stagedSampleIds).matchCounts[parsed.id] ?? {
    matched: 0,
    total: parsed.rows.length,
  };
  const layer: SampleSheetLayer = {
    ...parsed,
    kind: "s3-companion",
    label: `${parsed.label} · ${folderOf(search, candidate)} · ${counts.matched}/${counts.total} rows match staged samples`,
    tiedToStaging: true,
    sourceRef: { uri: `s3://${search.connection.bucket}/${candidate.key}`, endpointHost: descriptor.endpointHost },
  };
  return { candidate, layer, ...counts };
}

/** Finds candidates and previews the top `maxPreviews`; the best is the one matching the most staged samples. */
export async function detectCompanionSheets(
  search: CompanionSearch,
  deps: CompanionDeps,
  opts: { signal?: AbortSignal; maxPreviews?: number } = {}
): Promise<CompanionDetection> {
  const candidates = await listCompanionCandidates(search, deps, opts.signal);
  const previews: CompanionPreview[] = [];
  for (const c of candidates.slice(0, opts.maxPreviews ?? DEFAULT_MAX_PREVIEWS)) {
    previews.push(await loadCompanionPreview(search, c, deps, opts.signal));
  }
  let best: CompanionPreview | null = null;
  for (const p of previews) {
    if (p.layer && p.matched > 0 && (!best || p.matched > best.matched)) best = p;
  }
  return { candidates, previews, best };
}
