import type { QcProfile } from "../qcThresholds";
import { BUILD_INFO, type BuildInfo } from "../version";
import { buildRunManifest, RUN_MANIFEST_FILE, sha256Hex, type RunManifestFile } from "./manifest";
import type { DemuxSummary, RunOutputIndex, RunQcSummary, RunRecord } from "../../types";

const QC_SUMMARY_HEADER =
  "sample\trole\tplate\twell\tstatus\tstatus_label\tinput_pairs\tdropped_primer_dimer\tpairs_merged\tpairs_joined\tpairs_dropped_ee\tpairs_dropped_n\tloci_called\tloci_total\tmedian_depth\test_genomes\tmoi\tflag_count\tflags";

/**
 * `qc_summary.tsv` for a QC summary already evaluated under the active QC profile.
 * Records saved before the §C9 demux summary have no Pass-1 counters, so those cells stay blank.
 */
export function buildQcSummaryTsv(qc: RunQcSummary, demuxSummaries: DemuxSummary[]): string {
  const pass1 = new Map<string, (string | number)[]>();
  for (const d of demuxSummaries) {
    pass1.set(
      d.sample,
      [d.dropped_primer_dimer, d.pairs_merged, d.pairs_joined, d.pairs_dropped_ee, d.pairs_dropped_n].map(
        (v) => v ?? ""
      )
    );
  }
  const lines = qc.samples.map((s) =>
    [
      s.sample,
      s.role,
      s.plate ?? "",
      s.well ?? "",
      s.status,
      s.statusLabel ?? "",
      s.inputPairs,
      ...(pass1.get(s.sample) ?? ["", "", "", "", ""]),
      s.lociCalled,
      s.lociTotal,
      s.medianDepth,
      Number.isFinite(s.genomes) ? s.genomes.toFixed(1) : "NA",
      s.role === "neg" ? 0 : s.moi,
      s.flagCount,
      s.flagTypes.join(";"),
    ].join("\t")
  );
  return [QC_SUMMARY_HEADER, ...lines].join("\n") + "\n";
}

export type RunExportCategory = "compact" | "output" | "evidence" | "manifest";

/** One file of a run export, read lazily so destinations can stream entries one at a time. */
export interface RunExportEntry {
  /** Path relative to the export root, e.g. `calls.tsv` or `evidence/S1.tpe1`. */
  relativePath: string;
  contentType: string;
  /** Uncompressed size when known up front; `null` when only reading reveals it. */
  size: number | null;
  category: RunExportCategory;
  read(): Promise<Uint8Array>;
  /**
   * The manifest entry only: the same `twain_run.json`, listing (and so reading and hashing) only
   * the files in `paths`. See `selectExportEntries`.
   */
  forSelection?(paths: ReadonlySet<string>): RunExportEntry;
}

/**
 * The entries the user ticked, in bundle order. A ticked manifest lists only the ticked files, so
 * an unticked file is never read, hashed or named in `twain_run.json`, and the export imports.
 */
export function selectExportEntries(bundle: readonly RunExportEntry[], paths: Iterable<string>): RunExportEntry[] {
  const chosen = new Set(paths);
  return bundle.flatMap((e) => {
    if (!chosen.has(e.relativePath)) return [];
    return [e.forSelection ? e.forSelection(chosen) : e];
  });
}

export interface RunExportOptions {
  files: "compact" | "all";
  includeEvidence: boolean;
  includeManifest: boolean;
}

/** Byte source for a run's saved files (OPFS in the app, in-memory in tests). */
export interface RunBundleReader {
  /** Decompressed bytes of a saved run output. */
  readOutput(opfsKey: string): Promise<Uint8Array>;
  /** Cached Pass-1 evidence (`.tpe1`) for one sample. */
  readEvidence(sample: string): Promise<Uint8Array>;
}

export interface RunExportContext {
  /** Clock for `exportedAt`. */
  now?: () => Date;
  /** Build metadata recorded in the manifest. */
  build?: Pick<BuildInfo, "appVersion" | "engineVersion" | "commit">;
}

export interface RunExportSource {
  run: RunRecord;
  /** QC summary evaluated under `profile`. */
  qc: RunQcSummary;
  profile: QcProfile;
}

export const QC_SUMMARY_FILE = "qc_summary.tsv";
export const CALIBRATION_FILE = "calibration.tsv";

/** Files every destination exports by default, in this order. */
export const COMPACT_FILES = [
  "calls.tsv",
  "haplotypes.tsv",
  "alleles.tsv",
  "aa_calls.tsv",
  "resistance_summary.tsv",
  "allele_data.txt",
  "allele_data_collapsed.txt",
  QC_SUMMARY_FILE,
  "provenance.json",
  "db_bundle.tsv",
] as const;

const COMPACT_SET = new Set<string>(COMPACT_FILES);

export function evidencePath(sample: string): string {
  return `evidence/${sample}.tpe1`;
}

export function contentTypeFor(path: string): string {
  if (path.endsWith(".json")) return "application/json";
  if (path.endsWith(".tsv")) return "text/tab-separated-values";
  if (path.endsWith(".txt")) return "text/plain";
  return "application/octet-stream";
}

/**
 * Lists the files of a run export in order. Nothing is read until an entry's `read()` is called.
 * With `includeManifest`, `twain_run.json` is always the last entry.
 */
export function buildRunExportBundle(
  source: RunExportSource,
  options: RunExportOptions,
  reader: RunBundleReader,
  context: RunExportContext = {}
): RunExportEntry[] {
  const { run } = source;
  const entries: RunExportEntry[] = [];
  const outputEntry = (out: RunOutputIndex, category: RunExportCategory): RunExportEntry => ({
    relativePath: out.fileName,
    contentType: contentTypeFor(out.fileName),
    size: out.rawBytes,
    category,
    read: () => reader.readOutput(out.opfsKey),
  });
  const qcEntry = (): RunExportEntry => ({
    relativePath: QC_SUMMARY_FILE,
    contentType: contentTypeFor(QC_SUMMARY_FILE),
    size: null,
    category: "compact",
    read: async () => new TextEncoder().encode(buildQcSummaryTsv(source.qc, run.demuxSummaries)),
  });

  if (options.files === "all") {
    for (const out of run.outputs) {
      entries.push(outputEntry(out, COMPACT_SET.has(out.fileName) ? "compact" : "output"));
    }
    entries.push(qcEntry());
  } else {
    const byName = new Map(run.outputs.map((o) => [o.fileName, o]));
    for (const name of COMPACT_FILES) {
      if (name === QC_SUMMARY_FILE) {
        entries.push(qcEntry());
        continue;
      }
      const out = byName.get(name);
      if (out) entries.push(outputEntry(out, "compact"));
    }
  }

  if (options.includeEvidence && run.hasEvidenceCache) {
    const calibration = run.outputs.find((o) => o.fileName === CALIBRATION_FILE);
    if (calibration && !entries.some((e) => e.relativePath === CALIBRATION_FILE)) {
      entries.push(outputEntry(calibration, "evidence"));
    }
    for (const sample of run.sampleNames) {
      const path = evidencePath(sample);
      entries.push({
        relativePath: path,
        contentType: contentTypeFor(path),
        size: null,
        category: "evidence",
        read: () => reader.readEvidence(sample),
      });
    }
  }

  if (!options.includeManifest) return entries;

  // Each file is hashed the first time anyone reads it, so a destination that reads entries in
  // order reads every file exactly once; the manifest only reads what was skipped.
  const hashed = new Map<string, RunManifestFile>();
  const hashing = entries.map((entry) => ({
    ...entry,
    read: async () => {
      const bytes = await entry.read();
      if (!hashed.has(entry.relativePath)) {
        hashed.set(entry.relativePath, {
          path: entry.relativePath,
          bytes: bytes.byteLength,
          sha256: await sha256Hex(bytes),
        });
      }
      return bytes;
    },
  }));

  /**
   * The manifest over `listed`. Evidence counts only when every `.tpe1` file and `calibration.tsv`
   * are listed: re-call needs all of them, and in an "all files" export calibration is an ordinary
   * output a user can untick.
   */
  const manifestOver = (listed: RunExportEntry[]): RunExportEntry => ({
    relativePath: RUN_MANIFEST_FILE,
    contentType: contentTypeFor(RUN_MANIFEST_FILE),
    size: null,
    category: "manifest",
    read: async () => {
      const files: RunManifestFile[] = [];
      for (const entry of listed) {
        if (!hashed.has(entry.relativePath)) await entry.read();
        files.push(hashed.get(entry.relativePath)!);
      }
      const evidence = hashing.filter((e) => e.category === "evidence");
      const manifest = buildRunManifest({
        run,
        profile: source.profile,
        files,
        includesEvidence:
          evidence.length > 0 &&
          evidence.every((e) => listed.includes(e)) &&
          listed.some((e) => e.relativePath === CALIBRATION_FILE),
        exportedAt: (context.now ?? (() => new Date()))(),
        build: context.build ?? BUILD_INFO,
      });
      return new TextEncoder().encode(JSON.stringify(manifest, null, 2) + "\n");
    },
    forSelection: (paths) => manifestOver(hashing.filter((e) => paths.has(e.relativePath))),
  });
  return [...hashing, manifestOver(hashing)];
}
