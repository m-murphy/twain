/**
 * Pure view logic for the ENA run catalog: search, facet filters, sorting, paging, selection, the
 * selection summary (totals, ETA, peak temp storage) and selection warnings. The browser component
 * keeps only state and layout; everything it derives from the catalog goes through here.
 */
import { formatBytes } from "../format";
import type { ChemistryHint } from "../../types";
import type { EnaRun, EnaStageableRun } from "./catalog";

/**
 * A catalog row. `chemistryHint` is the 2-/4-colour chemistry inferred from `instrument_model`;
 * it's optional because the catalog may not infer it, in which case no mixed-chemistry warning fires.
 */
export type CatalogRow = EnaRun & { chemistryHint?: ChemistryHint };

export interface CatalogFilter {
  /** Case-insensitive substring over accessions, sample alias and titles. */
  query: string;
  /** Instrument models to keep; empty keeps all. */
  instruments: readonly string[];
  /** Library strategies to keep; empty keeps all. */
  strategies: readonly string[];
}

/** `input` keeps catalog order (accession order, then ENA's row order). */
export type CatalogSortKey = "input" | "run" | "sample" | "instrument" | "strategy" | "reads" | "size";

export interface CatalogSort {
  key: CatalogSortKey;
  dir: "asc" | "desc";
}

export const EMPTY_FILTER: CatalogFilter = { query: "", instruments: [], strategies: [] };

export function isSelectable(run: EnaRun): run is EnaStageableRun {
  return run.availability === "ok";
}

/** The sample name shown in the catalog (and the base of the staged sample name). */
export function displaySample(run: EnaRun): string {
  return run.sampleAlias || run.sampleTitle || run.runAccession;
}

function searchText(run: EnaRun): string {
  return [
    run.runAccession,
    run.experimentAccession,
    run.sampleAccession,
    run.secondarySampleAccession,
    run.studyAccession,
    run.secondaryStudyAccession,
    run.sampleAlias,
    run.sampleTitle,
    run.studyTitle,
  ]
    .join("\n")
    .toLowerCase();
}

type SortValue = string | number | null;

const SORT_VALUE: Record<Exclude<CatalogSortKey, "input">, (run: EnaRun) => SortValue> = {
  run: (r) => r.runAccession,
  sample: displaySample,
  instrument: (r) => r.instrumentModel,
  strategy: (r) => r.libraryStrategy,
  reads: (r) => r.readCount,
  size: (r) => r.totalBytes,
};

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Compares two sort values ascending, with unknown (null) values always last. */
function compareValues(a: SortValue, b: SortValue, dir: 1 | -1): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  const c = typeof a === "number" && typeof b === "number" ? a - b : collator.compare(String(a), String(b));
  return c * dir;
}

/** Filters then sorts the catalog. The sort is stable, so ties keep catalog order. */
export function viewCatalog<R extends EnaRun>(runs: readonly R[], filter: CatalogFilter, sort: CatalogSort): R[] {
  const query = filter.query.trim().toLowerCase();
  const instruments = new Set(filter.instruments);
  const strategies = new Set(filter.strategies);
  const rows = runs.filter(
    (r) =>
      (instruments.size === 0 || instruments.has(r.instrumentModel)) &&
      (strategies.size === 0 || strategies.has(r.libraryStrategy)) &&
      (query === "" || searchText(r).includes(query))
  );
  if (sort.key === "input") return sort.dir === "asc" ? rows : rows.reverse();
  const value = SORT_VALUE[sort.key];
  const dir = sort.dir === "asc" ? 1 : -1;
  return rows.sort((a, b) => compareValues(value(a), value(b), dir));
}

export interface Facet {
  value: string;
  count: number;
}

function countBy(runs: readonly EnaRun[], key: (r: EnaRun) => string): Facet[] {
  const counts = new Map<string, number>();
  for (const r of runs) counts.set(key(r), (counts.get(key(r)) ?? 0) + 1);
  return [...counts]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => collator.compare(a.value, b.value));
}

/** Distinct instrument models and library strategies, with run counts, for the filter menus. */
export function catalogFacets(runs: readonly EnaRun[]): { instruments: Facet[]; strategies: Facet[] } {
  return {
    instruments: countBy(runs, (r) => r.instrumentModel),
    strategies: countBy(runs, (r) => r.libraryStrategy),
  };
}

export interface CatalogStudy {
  accession: string;
  title: string;
  runCount: number;
}

/** The studies the catalog spans, in catalog order, for the study header. */
export function catalogStudies(runs: readonly EnaRun[]): CatalogStudy[] {
  const studies = new Map<string, CatalogStudy>();
  for (const r of runs) {
    const study = studies.get(r.studyAccession);
    if (study) study.runCount++;
    else studies.set(r.studyAccession, { accession: r.studyAccession, title: r.studyTitle, runCount: 1 });
  }
  return [...studies.values()];
}

/** Catalogs at most this size start with every stageable run selected; larger ones start empty. */
export const DEFAULT_SELECT_ALL_LIMIT = 100;

export function defaultSelection(runs: readonly EnaRun[]): Set<string> {
  const selectable = runs.filter(isSelectable);
  if (selectable.length > DEFAULT_SELECT_ALL_LIMIT) return new Set();
  return new Set(selectable.map((r) => r.runAccession));
}

/** Adds every selectable run in `visible` to the selection. */
export function selectVisible(selected: ReadonlySet<string>, visible: readonly EnaRun[]): Set<string> {
  const next = new Set(selected);
  for (const r of visible) if (isSelectable(r)) next.add(r.runAccession);
  return next;
}

/** Removes every run in `visible` from the selection, keeping selected runs that are filtered out. */
export function clearVisible(selected: ReadonlySet<string>, visible: readonly EnaRun[]): Set<string> {
  const next = new Set(selected);
  for (const r of visible) next.delete(r.runAccession);
  return next;
}

/** Flips one run; an unselectable run is never added. */
export function toggleRun(selected: ReadonlySet<string>, run: EnaRun): Set<string> {
  const next = new Set(selected);
  if (next.has(run.runAccession)) next.delete(run.runAccession);
  else if (isSelectable(run)) next.add(run.runAccession);
  return next;
}

export interface CatalogPage<T> {
  rows: T[];
  /** Zero-based page actually shown (clamped into range). */
  page: number;
  pageCount: number;
  /** Index of the first row of the page within the full list. */
  start: number;
}

export function pageOf<T>(rows: readonly T[], page: number, pageSize: number): CatalogPage<T> {
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const clamped = Math.min(Math.max(0, page), pageCount - 1);
  const start = clamped * pageSize;
  return { rows: rows.slice(start, start + pageSize), page: clamped, pageCount, start };
}

/**
 * Samples downloading at once from ENA. `ftp.sra.ebi.ac.uk` is HTTP/1.1, so a page gets about 6
 * connections to it and each sample opens 2.
 */
export const ENA_IN_FLIGHT_SAMPLES = 3;
/** Assumed download throughput per in-flight sample (both mates together). */
export const ENA_DOWNLOAD_BYTES_PER_SEC = 4 * 1024 * 1024;
/** Demux throughput per worker on compressed FASTQ, the same prior as the run ETA tracker. */
export const DEMUX_BYTES_PER_SEC = 5.5 * 1024 * 1024;

export interface SelectionSummaryOptions {
  /** Samples in flight at once. Defaults to `ENA_IN_FLIGHT_SAMPLES`. */
  concurrency?: number;
  downloadBytesPerSec?: number;
  demuxBytesPerSec?: number;
  /** `navigator.storage.estimate()` result, when the browser offers one. */
  storage?: { quota: number; usage: number };
}

export interface SelectionSummary {
  runCount: number;
  /** Bytes of the staged mates. */
  totalBytes: number;
  /** Download plus demux time with `concurrency` samples in flight. */
  etaSeconds: number;
  /**
   * Temp storage needed when the largest samples are in flight together. Temp FASTQs exist only
   * while their sample is in flight, so this is the figure to compare with free storage.
   */
  peakTempBytes: number;
  quotaWarning: string | null;
}

function mateBytes(run: EnaStageableRun): number {
  return (run.mates[0].bytes ?? 0) + (run.mates[1].bytes ?? 0);
}

export function summariseSelection(runs: readonly EnaRun[], opts: SelectionSummaryOptions): SelectionSummary {
  const sizes = runs.filter(isSelectable).map(mateBytes);
  const totalBytes = sizes.reduce((a, b) => a + b, 0);
  const inFlight = Math.max(1, Math.min(opts.concurrency ?? ENA_IN_FLIGHT_SAMPLES, sizes.length));
  const download = opts.downloadBytesPerSec ?? ENA_DOWNLOAD_BYTES_PER_SEC;
  const demux = opts.demuxBytesPerSec ?? DEMUX_BYTES_PER_SEC;
  const etaSeconds = (totalBytes / download + totalBytes / demux) / inFlight;
  const peakTempBytes = [...sizes]
    .sort((a, b) => b - a)
    .slice(0, inFlight)
    .reduce((a, b) => a + b, 0);
  let quotaWarning: string | null = null;
  if (opts.storage) {
    const free = Math.max(0, opts.storage.quota - opts.storage.usage);
    if (peakTempBytes > free) {
      quotaWarning =
        `Downloading ${inFlight} sample${inFlight === 1 ? "" : "s"} at once needs up to ${formatBytes(peakTempBytes)} ` +
        `of temporary browser storage, but only ${formatBytes(free)} is free. Free up space or select smaller runs.`;
    }
  }
  return { runCount: sizes.length, totalBytes, etaSeconds, peakTempBytes, quotaWarning };
}

export type SelectionWarningKind = "mixed-study" | "mixed-chemistry" | "non-amplicon";

export interface SelectionWarning {
  kind: SelectionWarningKind;
  message: string;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** True when a library strategy is something other than AMPLICON (WGS, Targeted-Capture, …). */
export function isNonAmplicon(run: EnaRun): boolean {
  return run.libraryStrategy !== "" && run.libraryStrategy.toUpperCase() !== "AMPLICON";
}

export function selectionWarnings(runs: readonly CatalogRow[]): SelectionWarning[] {
  const warnings: SelectionWarning[] = [];
  const studies = [...new Set(runs.map((r) => r.studyAccession).filter(Boolean))];
  if (studies.length > 1) {
    warnings.push({
      kind: "mixed-study",
      message: `The selection spans ${studies.length} studies (${studies.join(", ")}). Check that these cohorts belong in one run.`,
    });
  }
  const twoColour = runs.filter((r) => r.chemistryHint === "2colour");
  const fourColour = runs.filter((r) => r.chemistryHint === "4colour");
  if (twoColour.length > 0 && fourColour.length > 0) {
    warnings.push({
      kind: "mixed-chemistry",
      message:
        `The selection mixes ${plural(twoColour.length, "2-colour run")} and ${plural(fourColour.length, "4-colour run")}. ` +
        "Consider analysing each chemistry separately.",
    });
  }
  const nonAmplicon = runs.filter(isNonAmplicon);
  if (nonAmplicon.length > 0) {
    const strategies = [...new Set(nonAmplicon.map((r) => r.libraryStrategy))].join(", ");
    warnings.push({
      kind: "non-amplicon",
      message: `${plural(nonAmplicon.length, "run")} ${nonAmplicon.length === 1 ? "isn't" : "aren't"} amplicon sequencing (${strategies}). twain expects amplicon reads.`,
    });
  }
  return warnings;
}
