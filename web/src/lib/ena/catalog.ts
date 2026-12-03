/**
 * ENA run catalog: resolves pasted accessions through the ENA Portal API `filereport` endpoint and
 * normalises each row into an `EnaRun` with mate URLs and an availability verdict.
 *
 * Every network call goes through an injectable `fetch` (defaulting to the global one), so tests
 * replay recorded responses. Requests are plain GETs with no custom headers, so the browser sends
 * them without a CORS preflight.
 */
import { abortError, isAbortError, throwIfAborted } from "../abort";
import type { ChemistryHint } from "../../types";
import { classifyAccessions, type EnaAccession, type EnaAccessionKind } from "./accessions";
import { chemistryHintForInstrument } from "./chemistry";

export const ENA_FILEREPORT_URL = "https://www.ebi.ac.uk/ena/portal/api/filereport";
export const ENA_FASTQ_HOST = "ftp.sra.ebi.ac.uk";

export const FILEREPORT_FIELDS = [
  "run_accession",
  "study_accession",
  "secondary_study_accession",
  "sample_accession",
  "secondary_sample_accession",
  "experiment_accession",
  "sample_alias",
  "sample_title",
  "study_title",
  "instrument_platform",
  "instrument_model",
  "library_layout",
  "library_strategy",
  "library_source",
  "read_count",
  "base_count",
  "fastq_ftp",
  "fastq_bytes",
  "fastq_md5",
  "first_public",
] as const;

type FilereportField = (typeof FILEREPORT_FIELDS)[number];
/** One `filereport` row; a field missing from the response reads as "". */
type FilereportRow = (field: FilereportField) => string;

export interface EnaFastqFile {
  /** Public HTTPS URL on `ftp.sra.ebi.ac.uk`. */
  url: string;
  bytes: number | null;
  md5: string | null;
}

export type EnaAvailability = "ok" | "single-end" | "no-public-fastq" | "unexpected-files";

interface EnaRunFields {
  runAccession: string;
  studyAccession: string;
  secondaryStudyAccession: string;
  sampleAccession: string;
  secondarySampleAccession: string;
  experimentAccession: string;
  sampleAlias: string;
  sampleTitle: string;
  studyTitle: string;
  instrumentPlatform: string;
  instrumentModel: string;
  libraryLayout: string;
  libraryStrategy: string;
  librarySource: string;
  readCount: number | null;
  baseCount: number | null;
  firstPublic: string;
  /** Sum of every listed FASTQ file's size, including files that can't be staged. */
  totalBytes: number;
  /** When ENA answered the `filereport` query that listed this run, as an ISO 8601 UTC timestamp. */
  queriedAt: string;
  /** Inferred from `instrumentModel`; absent when the instrument isn't in the chemistry table. */
  chemistryHint?: ChemistryHint;
}

/** A run that can be staged: exactly one `_1` and one `_2` mate on the ENA FASTQ host. */
export interface EnaStageableRun extends EnaRunFields {
  availability: "ok";
  mates: readonly [EnaFastqFile, EnaFastqFile];
}

/** A run shown in the catalog with the reason it can't be staged. */
export interface EnaUnavailableRun extends EnaRunFields {
  availability: Exclude<EnaAvailability, "ok">;
  reason: string;
}

export type EnaRun = EnaStageableRun | EnaUnavailableRun;

export type EnaAccessionErrorReason = "invalid-accession" | "no-public-reads" | "unsupported-kind" | "network" | "http";

export interface EnaAccessionError {
  accession: string;
  reason: EnaAccessionErrorReason;
  message: string;
}

export interface EnaCatalog {
  /** Runs across every resolved accession, de-duplicated by run accession, in input order. */
  runs: EnaRun[];
  /** Accessions that were recognised but could not be resolved. */
  errors: EnaAccessionError[];
  /** Tokens that aren't a supported accession, as typed. */
  invalid: string[];
}

export interface ResolveEnaOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Accession kinds to resolve. Others are reported as `unsupported-kind`. Defaults to runs only. */
  kinds?: readonly EnaAccessionKind[];
  /** Clock for each run's `queriedAt`. Defaults to the current time. */
  now?: () => Date;
}

export function filereportUrl(accession: string): string {
  const params = new URLSearchParams({
    accession,
    result: "read_run",
    format: "tsv",
    fields: FILEREPORT_FIELDS.join(","),
  });
  return `${ENA_FILEREPORT_URL}?${params}`;
}

/** Rewrites an ENA `fastq_ftp` value to HTTPS. Returns null for any host but `ftp.sra.ebi.ac.uk`. */
export function enaFastqHttpsUrl(raw: string): string | null {
  const bare = raw.trim().replace(/^(ftp|https?):\/\//i, "");
  const slash = bare.indexOf("/");
  if (slash <= 0) return null;
  if (bare.slice(0, slash).toLowerCase() !== ENA_FASTQ_HOST) return null;
  return `https://${ENA_FASTQ_HOST}${bare.slice(slash)}`;
}

/** True for an HTTPS URL on the ENA FASTQ host (what the resolver is allowed to fetch). */
export function isEnaFastqUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname.toLowerCase() === ENA_FASTQ_HOST && u.port === "";
  } catch {
    return false;
  }
}

function parseFilereportTsv(text: string): FilereportRow[] {
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  const header = lines[0]?.split("\t") ?? [];
  const column = new Map(header.map((name, i) => [name, i]));
  return lines.slice(1).map((line) => {
    const cells = line.split("\t");
    return (field) => {
      const i = column.get(field);
      return i === undefined ? "" : (cells[i] ?? "").trim();
    };
  });
}

function toCount(value: string): number | null {
  if (!/^\d+$/.test(value.trim())) return null;
  return Number(value.trim());
}

function splitList(value: string): string[] {
  return value.split(";").map((s) => s.trim());
}

type MateSlot = 1 | 2 | "orphan";

function mateSlot(url: string): MateSlot {
  const base = url.slice(url.lastIndexOf("/") + 1);
  const m = /_([12])\.f(?:ast)?q(?:\.gz)?$/i.exec(base);
  if (!m) return "orphan";
  return m[1] === "1" ? 1 : 2;
}

type Availability =
  | { availability: "ok"; mates: readonly [EnaFastqFile, EnaFastqFile] }
  | { availability: Exclude<EnaAvailability, "ok">; reason: string };

function availabilityOf(row: FilereportRow): Availability {
  const urls = splitList(row("fastq_ftp")).filter(Boolean);
  if (urls.length === 0) {
    return { availability: "no-public-fastq", reason: "ENA lists no public FASTQ files for this run." };
  }
  const bytes = splitList(row("fastq_bytes"));
  const md5s = splitList(row("fastq_md5"));
  const files: Array<{ slot: MateSlot; file: EnaFastqFile }> = [];
  for (const [i, raw] of urls.entries()) {
    const url = enaFastqHttpsUrl(raw);
    if (!url) {
      return { availability: "unexpected-files", reason: `A FASTQ file is not hosted on ${ENA_FASTQ_HOST}.` };
    }
    files.push({ slot: mateSlot(url), file: { url, bytes: toCount(bytes[i] ?? ""), md5: md5s[i] || null } });
  }
  const r1 = files.filter((f) => f.slot === 1);
  const r2 = files.filter((f) => f.slot === 2);
  const orphans = files.filter((f) => f.slot === "orphan");
  if (r1.length === 0 && r2.length === 0 && orphans.length === 1) {
    return { availability: "single-end", reason: "Single-end run. twain needs paired reads." };
  }
  // A paired run may also list one unsuffixed file of unpaired reads, which is ignored.
  if (r1.length === 1 && r2.length === 1 && orphans.length <= 1) {
    return { availability: "ok", mates: [r1[0]!.file, r2[0]!.file] };
  }
  return {
    availability: "unexpected-files",
    reason: `Expected one _1 and one _2 FASTQ file, but ENA lists ${urls.length} file${urls.length === 1 ? "" : "s"}.`,
  };
}

function normaliseRow(row: FilereportRow, queriedAt: string): EnaRun {
  const fields: EnaRunFields = {
    runAccession: row("run_accession"),
    studyAccession: row("study_accession"),
    secondaryStudyAccession: row("secondary_study_accession"),
    sampleAccession: row("sample_accession"),
    secondarySampleAccession: row("secondary_sample_accession"),
    experimentAccession: row("experiment_accession"),
    sampleAlias: row("sample_alias"),
    sampleTitle: row("sample_title"),
    studyTitle: row("study_title"),
    instrumentPlatform: row("instrument_platform"),
    instrumentModel: row("instrument_model"),
    libraryLayout: row("library_layout"),
    libraryStrategy: row("library_strategy"),
    librarySource: row("library_source"),
    readCount: toCount(row("read_count")),
    baseCount: toCount(row("base_count")),
    firstPublic: row("first_public"),
    totalBytes: splitList(row("fastq_bytes")).reduce((acc, b) => acc + (toCount(b) ?? 0), 0),
    queriedAt,
  };
  const hint = chemistryHintForInstrument(fields.instrumentModel);
  if (hint) fields.chemistryHint = hint;
  const avail = availabilityOf(row);
  return avail.availability === "ok"
    ? { ...fields, availability: "ok", mates: avail.mates }
    : { ...fields, availability: avail.availability, reason: avail.reason };
}

/** The first sentence of an ENA 400 body, without the long list of supported accession regexes. */
function firstSentence(body: string): string {
  const text = body.trim();
  const end = text.search(/\.(\s|$)/);
  return end >= 0 ? text.slice(0, end + 1) : text;
}

type FilereportResult = { ok: true; runs: EnaRun[] } | { ok: false; error: EnaAccessionError };

async function fetchFilereport(
  { accession }: EnaAccession,
  doFetch: typeof fetch,
  signal: AbortSignal | undefined,
  now: () => Date
): Promise<FilereportResult> {
  const fail = (reason: EnaAccessionErrorReason, message: string): FilereportResult => ({
    ok: false,
    error: { accession, reason, message },
  });
  let res: Response;
  let body: string;
  try {
    res = await doFetch(filereportUrl(accession), { signal });
    body = await res.text();
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw abortError();
    return fail(
      "network",
      `${accession}: couldn't reach ENA. The browser blocked the request or the network is unavailable.`
    );
  }
  if (res.status === 400) {
    return fail("invalid-accession", `${accession}: ENA rejected this accession. ${firstSentence(body)}`);
  }
  if (!res.ok) {
    return fail("http", `${accession}: ENA returned HTTP ${res.status}. Try again in a moment.`);
  }
  const rows = parseFilereportTsv(body);
  if (rows.length === 0) {
    return fail("no-public-reads", `${accession}: ENA has no public reads for this accession.`);
  }
  const queriedAt = now().toISOString();
  return { ok: true, runs: rows.map((row) => normaliseRow(row, queriedAt)) };
}

const KIND_LABEL: Record<EnaAccessionKind, string> = {
  study: "a study",
  experiment: "an experiment",
  sample: "a sample",
  run: "a run",
};

/** Resolves pasted accession text into a run catalog plus per-accession errors. */
export async function resolveEnaAccessions(text: string, opts: ResolveEnaOptions = {}): Promise<EnaCatalog> {
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const kinds = new Set<EnaAccessionKind>(opts.kinds ?? ["run"]);
  const { accessions, invalid } = classifyAccessions(text);
  const runs: EnaRun[] = [];
  const errors: EnaAccessionError[] = [];
  const seenRuns = new Set<string>();
  for (const acc of accessions) {
    throwIfAborted(opts.signal);
    if (!kinds.has(acc.kind)) {
      errors.push({
        accession: acc.accession,
        reason: "unsupported-kind",
        message: `${acc.accession} is ${KIND_LABEL[acc.kind]} accession. Paste run accessions (SRR…, ERR…, DRR…) instead.`,
      });
      continue;
    }
    const result = await fetchFilereport(acc, doFetch, opts.signal, opts.now ?? (() => new Date()));
    if (!result.ok) {
      errors.push(result.error);
      continue;
    }
    for (const run of result.runs) {
      if (seenRuns.has(run.runAccession)) continue;
      seenRuns.add(run.runAccession);
      runs.push(run);
    }
  }
  return { runs, errors, invalid };
}
