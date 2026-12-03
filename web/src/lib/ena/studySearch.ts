/**
 * Keyword search for public paired amplicon studies through the ENA Portal API `search` endpoint.
 * Two GETs: `result=study` matches every keyword word against study title or description, then
 * one `result=read_run` query restricted to paired AMPLICON runs of those studies supplies the run
 * counts and sizes. Studies without such runs are dropped.
 */
import { abortError, isAbortError } from "../abort";
import { enaUnreachableMessage, parseEnaTsv } from "./portalApi";

export const ENA_SEARCH_URL = "https://www.ebi.ac.uk/ena/portal/api/search";
/** Studies looked at per search; the result list is a starting point, not an exhaustive index. */
export const STUDY_SEARCH_LIMIT = 25;

export interface EnaStudyHit {
  accession: string;
  secondaryAccession: string;
  title: string;
  /** Public paired AMPLICON runs. */
  runCount: number;
  /** Their FASTQ bytes, both mates. */
  totalBytes: number;
}

export interface EnaStudySearchOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

async function searchTsv(params: Record<string, string>, opts: EnaStudySearchOptions): Promise<Record<string, string>[]> {
  const url = `${ENA_SEARCH_URL}?${new URLSearchParams({ ...params, format: "tsv" })}`;
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  let res: Response;
  try {
    res = await doFetch(url, { signal: opts.signal });
  } catch (err) {
    if (opts.signal?.aborted || isAbortError(err)) throw abortError();
    throw new Error(`ENA search failed: ${enaUnreachableMessage(url)}`);
  }
  if (!res.ok) throw new Error(`ENA search failed (HTTP ${res.status}). Try again in a moment.`);
  return parseEnaTsv(await res.text());
}

/** Keyword words, stripped of anything that could close or widen an ENA query string. */
function keywordWords(keyword: string): string[] {
  return keyword
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}._-]/gu, ""))
    .filter((w) => w.length > 0);
}

export async function searchEnaStudies(keyword: string, opts: EnaStudySearchOptions = {}): Promise<EnaStudyHit[]> {
  const words = keywordWords(keyword);
  if (words.length === 0) return [];
  const studyQuery = words.map((w) => `(study_title="*${w}*" OR study_description="*${w}*")`).join(" AND ");
  const studyRows = await searchTsv(
    {
      result: "study",
      query: studyQuery,
      fields: "study_accession,secondary_study_accession,study_title",
      limit: String(STUDY_SEARCH_LIMIT),
    },
    opts
  );
  // A row without a study accession can't be queried or linked, so it is skipped.
  const studies = studyRows.flatMap((s) =>
    s.study_accession
      ? [{ accession: s.study_accession, secondaryAccession: s.secondary_study_accession ?? "", title: s.study_title ?? "" }]
      : []
  );
  if (studies.length === 0) return [];

  const studyFilter = studies.map((s) => `study_accession="${s.accession}"`).join(" OR ");
  const runs = await searchTsv(
    {
      result: "read_run",
      query: `library_strategy="AMPLICON" AND library_layout="PAIRED" AND (${studyFilter})`,
      fields: "study_accession,fastq_bytes",
      limit: "0",
    },
    opts
  );
  const totals = new Map<string, { runCount: number; totalBytes: number }>();
  for (const r of runs) {
    const study = r.study_accession;
    if (!study) continue;
    const t = totals.get(study) ?? { runCount: 0, totalBytes: 0 };
    t.runCount++;
    for (const b of (r.fastq_bytes ?? "").split(";")) t.totalBytes += Number(b) || 0;
    totals.set(study, t);
  }
  return studies.flatMap((s) => {
    const t = totals.get(s.accession);
    if (!t) return [];
    return [{ ...s, ...t }];
  });
}
