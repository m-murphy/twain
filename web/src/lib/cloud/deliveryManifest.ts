/**
 * Delivery manifest parser. Pure and UI-free. Turns an uploaded or pasted manifest into pairs of
 * presigned links, sample metadata rows and row-level problems:
 *
 * - TSV / CSV with a header naming the sample and R1/R2 URL columns (common aliases accepted);
 *   extra columns (`well`, `plate`, `role`, `density`, …) become sample metadata via the
 *   sample-sheet rows core.
 * - JSON: an array of `{ sample, r1, r2, … }` objects, or `{ sample_sheet, samples: [...] }`.
 * - Anything else is read as a plain URL list and paired by file name (see `parseUrlList`).
 *
 * A line `# sample_sheet: https://…` (or a JSON `sample_sheet` key) names an optional sample sheet
 * to fetch. Problems carry 1-based row numbers: the file line for TSV/CSV/URL lists, the array
 * entry for JSON. A problem row is left out; every other row still stages.
 */
import { parseFastqName } from "../fastqMatch";
import { parseSampleSheetRows, type SampleSheetRow } from "../sampleSheet";
import { pairParsedLinks, type PlannedPair } from "./presignedStaging";
import { inspectPresignedUrl } from "./presignedUrl";
import { parseUrlList, type ParsedLink, type UrlListParseResult } from "./urlList";

export type ManifestFormat = "tsv" | "csv" | "json" | "url-list";

export type ManifestProblemCode =
  | "insecure"
  | "invalid-url"
  | "duplicate-sample"
  | "duplicate-link"
  | "missing-mate"
  | "missing-sample"
  | "bad-row";

export interface ManifestProblem {
  /** 1-based file line (TSV/CSV/URL list) or array entry (JSON); 0 for whole-file problems. */
  row: number;
  code: ManifestProblemCode;
  /** User-facing text; never contains a signed URL. */
  message: string;
  sample?: string;
}

export interface ManifestSampleSheet {
  /** The (possibly signed) URL. Fetch it; never display it. */
  url: string;
  displayUrl: string;
  fileName: string;
  row: number;
}

export interface DeliveryManifest {
  format: ManifestFormat;
  /** True when sample names come from the manifest rather than file-name pairing. */
  explicitSamples: boolean;
  pairs: PlannedPair[];
  /** Sample metadata from extra columns, for staged samples only. Empty when there are none. */
  metadata: SampleSheetRow[];
  sampleSheet?: ManifestSampleSheet;
  problems: ManifestProblem[];
  /** The URL-list parse, for `url-list` manifests (skipped lines, rejected links). */
  urlList?: UrlListParseResult;
  /** URL list only: R1 or R2 file names without a mate (also reported as `missing-mate`). */
  orphans: string[];
  /** URL list only: FASTQ file names that don't follow any R1/R2 naming rule. */
  unpaired: string[];
}

// ---------------------------------------------------------------------------------------------
// Column vocabulary
// ---------------------------------------------------------------------------------------------

const normKey = (k: string) =>
  k
    .trim()
    .toLowerCase()
    .replace(/[\s.-]+/g, "_")
    .replace(/[^a-z0-9_]/g, "");

const SAMPLE_KEYS = new Set(["sample", "sample_id", "sampleid", "sample_name", "samplename"]);
const R1_KEYS = new Set([
  "r1",
  "r1_url",
  "url_r1",
  "r1url",
  "read1",
  "read_1",
  "read1_url",
  "fastq_1",
  "fastq1",
  "fastq_r1",
  "forward",
  "fwd",
  "forward_url",
]);
const R2_KEYS = new Set([
  "r2",
  "r2_url",
  "url_r2",
  "r2url",
  "read2",
  "read_2",
  "read2_url",
  "fastq_2",
  "fastq2",
  "fastq_r2",
  "reverse",
  "rev",
  "reverse_url",
]);
const SHEET_KEYS = new Set(["sample_sheet", "samplesheet", "sample_sheet_url", "samplesheet_url", "sheet", "sheet_url"]);

type ColumnRole = "sample" | "r1" | "r2" | "meta";

function columnRole(header: string): ColumnRole {
  const k = normKey(header);
  if (SAMPLE_KEYS.has(k)) return "sample";
  if (R1_KEYS.has(k)) return "r1";
  if (R2_KEYS.has(k)) return "r2";
  return "meta";
}

const SHEET_DIRECTIVE = /^\s*(?:#|\/\/)\s*([A-Za-z_ -]+?)\s*[:=]\s*(\S+)\s*$/;
const COMMENT = /^\s*(#|\/\/)/;

// ---------------------------------------------------------------------------------------------
// Shared row builder (TSV, CSV and JSON)
// ---------------------------------------------------------------------------------------------

interface RawRow {
  row: number;
  sample: string;
  r1: string;
  r2: string;
  meta: Array<[string, string]>;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function sampleFromName(fileName: string): string | undefined {
  return parseFastqName(fileName)?.sample;
}

interface LinkCheck {
  link?: ParsedLink;
  problem?: Omit<ManifestProblem, "row">;
}

function readLink(row: number, raw: string, mate: "R1" | "R2", sample: string | undefined): LinkCheck {
  const url = raw.trim();
  const info = inspectPresignedUrl(url);
  const where = sample ? ` for ${sample}` : "";
  if (!info.host || !/^https?:\/\//i.test(url)) {
    return { problem: { code: "invalid-url", message: `The ${mate} value${where} is not a URL.`, ...(sample ? { sample } : {}) } };
  }
  if (!/^https:/i.test(url)) {
    return {
      problem: {
        code: "insecure",
        message: `The ${mate} link${where} uses plain http://; twain only downloads over HTTPS (${info.displayUrl}).`,
        ...(sample ? { sample } : {}),
      },
    };
  }
  return { link: { line: row, url, fileName: info.fileName, displayUrl: info.displayUrl } };
}

function buildFromRows(rows: RawRow[], metaHeaders: string[], problems: ManifestProblem[]) {
  const pairs: PlannedPair[] = [];
  const firstRowOf = new Map<string, number>();
  const seenUrls = new Map<string, number>();
  const metaCells: string[][] = [];

  for (const r of rows) {
    const r1Raw = r.r1.trim();
    const r2Raw = r.r2.trim();
    const named = r.sample.trim();
    if (!r1Raw && !r2Raw) {
      problems.push({ row: r.row, code: "bad-row", message: "No R1 or R2 link in this row.", ...(named ? { sample: named } : {}) });
      continue;
    }
    if (!r1Raw || !r2Raw) {
      const missing = r1Raw ? "R2" : "R1";
      problems.push({
        row: r.row,
        code: "missing-mate",
        message: `Missing the ${missing} link${named ? ` for ${named}` : ""}; ask your provider for the other read.`,
        ...(named ? { sample: named } : {}),
      });
      continue;
    }
    const a = readLink(r.row, r1Raw, "R1", named || undefined);
    const b = readLink(r.row, r2Raw, "R2", named || undefined);
    const bad = [a.problem, b.problem].filter((p): p is NonNullable<typeof p> => Boolean(p));
    if (bad.length > 0 || !a.link || !b.link) {
      for (const p of bad) problems.push({ row: r.row, ...p });
      continue;
    }
    const sample = named || sampleFromName(a.link.fileName);
    if (!sample) {
      problems.push({
        row: r.row,
        code: "missing-sample",
        message: `No sample name, and none can be read from ${a.link.fileName}. Add a sample column.`,
      });
      continue;
    }
    if (a.link.url === b.link.url) {
      problems.push({ row: r.row, code: "bad-row", message: `R1 and R2 are the same link for ${sample}.`, sample });
      continue;
    }
    const first = firstRowOf.get(sample);
    if (first !== undefined) {
      problems.push({
        row: r.row,
        code: "duplicate-sample",
        message: `Sample ${sample} already appears on row ${first}; this row is ignored.`,
        sample,
      });
      continue;
    }
    const reused = seenUrls.get(a.link.url) ?? seenUrls.get(b.link.url);
    if (reused !== undefined) {
      problems.push({
        row: r.row,
        code: "duplicate-link",
        message: `A link for ${sample} is already used on row ${reused}; this row is ignored.`,
        sample,
      });
      continue;
    }
    firstRowOf.set(sample, r.row);
    seenUrls.set(a.link.url, r.row);
    seenUrls.set(b.link.url, r.row);
    pairs.push({ sample, r1: a.link, r2: b.link });
    if (metaHeaders.length > 0) {
      const values = new Map(r.meta);
      metaCells.push([sample, ...metaHeaders.map((h) => values.get(h) ?? "")]);
    }
  }

  const metadata =
    metaHeaders.length > 0
      ? parseSampleSheetRows([["sample", ...metaHeaders], ...metaCells]).filter((row) => Object.keys(row).length > 1)
      : [];
  return { pairs, metadata };
}

function readSheet(row: number, raw: string, problems: ManifestProblem[]): ManifestSampleSheet | undefined {
  const url = raw.trim();
  if (!url) return undefined;
  const info = inspectPresignedUrl(url);
  if (!info.host || !/^https?:\/\//i.test(url)) {
    problems.push({ row, code: "invalid-url", message: "The sample-sheet value is not a URL." });
    return undefined;
  }
  if (!/^https:/i.test(url)) {
    problems.push({
      row,
      code: "insecure",
      message: `The sample-sheet link uses plain http://; twain only downloads over HTTPS (${info.displayUrl}).`,
    });
    return undefined;
  }
  return { url, displayUrl: info.displayUrl, fileName: info.fileName || "sample sheet", row };
}

// ---------------------------------------------------------------------------------------------
// TSV / CSV
// ---------------------------------------------------------------------------------------------

/** Splits one delimited line; double quotes group, `""` inside quotes is a literal quote. */
function splitLine(line: string, delim: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (ch === delim && !quoted) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

interface Line {
  row: number;
  text: string;
}

/** The table parse, or `null` when the first data line isn't a header naming R1 and R2 columns. */
function parseTable(lines: Line[], sheetLine: Line | undefined): DeliveryManifest | null {
  const header = lines[0];
  if (!header) return null;
  const delim = header.text.includes("\t") ? "\t" : header.text.includes(",") ? "," : null;
  if (!delim) return null;
  const heads = splitLine(header.text, delim);
  const roles = heads.map(columnRole);
  const iR1 = roles.indexOf("r1");
  const iR2 = roles.indexOf("r2");
  if (iR1 < 0 || iR2 < 0) return null;
  const iSample = roles.indexOf("sample");
  const metaCols = heads.flatMap((h, i) => (roles[i] === "meta" && h.trim() ? [i] : []));
  const metaHeaders = metaCols.map((i) => heads[i]!.trim());

  const problems: ManifestProblem[] = [];
  const sampleSheet = sheetLine ? readSheet(sheetLine.row, sheetLine.text, problems) : undefined;
  const rows: RawRow[] = [];
  for (const line of lines.slice(1)) {
    const cells = splitLine(line.text, delim);
    if (cells.length > heads.length && cells.slice(heads.length).some((c) => c !== "")) {
      problems.push({
        row: line.row,
        code: "bad-row",
        message: `This row has ${plural(cells.length, "column")} but the header has ${heads.length}.`,
      });
      continue;
    }
    rows.push({
      row: line.row,
      sample: iSample >= 0 ? (cells[iSample] ?? "") : "",
      r1: cells[iR1] ?? "",
      r2: cells[iR2] ?? "",
      meta: metaCols.map((i, j) => [metaHeaders[j]!, cells[i] ?? ""]),
    });
  }
  const { pairs, metadata } = buildFromRows(rows, metaHeaders, problems);
  return {
    format: delim === "\t" ? "tsv" : "csv",
    explicitSamples: iSample >= 0,
    pairs,
    metadata,
    ...(sampleSheet ? { sampleSheet } : {}),
    problems: problems.sort((a, b) => a.row - b.row),
    orphans: [],
    unpaired: [],
  };
}

// ---------------------------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------------------------

function cellText(v: unknown): string | null {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return null;
}

function parseJson(text: string): DeliveryManifest {
  const problems: ManifestProblem[] = [];
  const empty = (): DeliveryManifest => ({
    format: "json",
    explicitSamples: true,
    pairs: [],
    metadata: [],
    problems,
    orphans: [],
    unpaired: [],
  });
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    problems.push({ row: 0, code: "bad-row", message: "The manifest is not valid JSON." });
    return empty();
  }
  let entries: unknown;
  let sheetRaw: unknown;
  if (Array.isArray(data)) {
    entries = data;
  } else if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    const keyOf = (keys: Set<string>) => Object.keys(obj).find((k) => keys.has(normKey(k)));
    const sheetKey = keyOf(SHEET_KEYS);
    sheetRaw = sheetKey ? obj[sheetKey] : undefined;
    entries = obj.samples ?? obj.files ?? obj.pairs;
  }
  if (!Array.isArray(entries)) {
    problems.push({
      row: 0,
      code: "bad-row",
      message: 'Expected a JSON array of { "sample", "r1", "r2" } objects, or an object with a "samples" array.',
    });
    return empty();
  }
  const sampleSheet = typeof sheetRaw === "string" ? readSheet(0, sheetRaw, problems) : undefined;

  const metaHeaders: string[] = [];
  const rows: RawRow[] = [];
  entries.forEach((entry, i) => {
    const row = i + 1;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push({ row, code: "bad-row", message: "This entry is not an object." });
      return;
    }
    const raw: RawRow = { row, sample: "", r1: "", r2: "", meta: [] };
    let bad = false;
    for (const [key, value] of Object.entries(entry as Record<string, unknown>)) {
      const text = cellText(value);
      const role = columnRole(key);
      if (text === null) {
        if (role !== "meta") bad = true;
        continue;
      }
      if (role === "meta") {
        if (!metaHeaders.includes(key)) metaHeaders.push(key);
        raw.meta.push([key, text]);
      } else {
        raw[role] = text;
      }
    }
    if (bad) {
      problems.push({ row, code: "bad-row", message: "The sample, R1 and R2 values must be text." });
      return;
    }
    rows.push(raw);
  });
  const { pairs, metadata } = buildFromRows(rows, metaHeaders, problems);
  return {
    format: "json",
    explicitSamples: true,
    pairs,
    metadata,
    ...(sampleSheet ? { sampleSheet } : {}),
    problems: problems.sort((a, b) => a.row - b.row),
    orphans: [],
    unpaired: [],
  };
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

function parseUrlListManifest(text: string, sheetLine: Line | undefined): DeliveryManifest {
  const problems: ManifestProblem[] = [];
  const sampleSheet = sheetLine ? readSheet(sheetLine.row, sheetLine.text, problems) : undefined;
  const urlList = parseUrlList(text);
  const plan = pairParsedLinks(urlList.links);
  for (const r of urlList.rejected) {
    if (r.reason === "insecure") {
      problems.push({
        row: r.line,
        code: "insecure",
        message: `${r.label} uses plain http://; twain only downloads over HTTPS.`,
      });
    } else if (r.reason === "invalid") {
      problems.push({ row: r.line, code: "invalid-url", message: `Couldn't read the link ${r.label}.` });
    } else {
      problems.push({ row: r.line, code: "duplicate-link", message: `${r.label} is listed twice; the repeat is ignored.` });
    }
  }
  const lineOf = new Map(urlList.links.map((l) => [l.fileName, l.line]));
  for (const name of plan.orphans) {
    problems.push({
      row: lineOf.get(name) ?? 0,
      code: "missing-mate",
      message: `${name} has no mate; ask your provider for the other read.`,
    });
  }
  return {
    format: "url-list",
    explicitSamples: false,
    pairs: plan.pairs,
    metadata: [],
    ...(sampleSheet ? { sampleSheet } : {}),
    problems: problems.sort((a, b) => a.row - b.row),
    urlList,
    orphans: plan.orphans,
    unpaired: plan.unpaired,
  };
}

export function parseDeliveryManifest(text: string): DeliveryManifest {
  const body = text.replace(/^﻿/, "");
  if (/^\s*[[{]/.test(body)) return parseJson(body);

  const lines: Line[] = [];
  let sheetLine: Line | undefined;
  body.split(/\r?\n/).forEach((raw, i) => {
    const row = i + 1;
    if (raw.trim() === "") return;
    if (COMMENT.test(raw)) {
      const m = SHEET_DIRECTIVE.exec(raw);
      if (m && SHEET_KEYS.has(normKey(m[1]!)) && !sheetLine) sheetLine = { row, text: m[2]! };
      return;
    }
    lines.push({ row, text: raw });
  });
  return parseTable(lines, sheetLine) ?? parseUrlListManifest(body, sheetLine);
}

// ---------------------------------------------------------------------------------------------
// Template
// ---------------------------------------------------------------------------------------------

export const DELIVERY_MANIFEST_TEMPLATE_NAME = "twain_delivery_manifest.tsv";

/** A TSV manifest template: the recognised columns, example rows and the sample-sheet line. */
export function buildDeliveryManifestTemplate(): string {
  const base = "https://my-bucket.s3.amazonaws.com/run-42";
  const link = (name: string) => `${base}/${name}?X-Amz-...`;
  return [
    "# twain delivery manifest. One row per sample; r1_url and r2_url are HTTPS links (presigned links are fine).",
    "# Also accepted for the link columns: fastq_1/fastq_2, read1/read2, R1/R2, forward/reverse.",
    "# well, plate, role (sample/neg/pos/…) and density are optional sample metadata. Delete columns you don't need.",
    "# Optional: to fetch a sample sheet too, add a line like  # sample_sheet: https://…/sample_sheet.tsv",
    "sample\tr1_url\tr2_url\twell\tplate\trole\tdensity",
    `S1\t${link("S1_R1.fastq.gz")}\t${link("S1_R2.fastq.gz")}\tA1\tPlate 1\t\t1200`,
    `S2\t${link("S2_R1.fastq.gz")}\t${link("S2_R2.fastq.gz")}\tB1\tPlate 1\t\t850`,
    `NTC\t${link("NTC_R1.fastq.gz")}\t${link("NTC_R2.fastq.gz")}\tH12\tPlate 1\tneg\t`,
    "",
  ].join("\n");
}
