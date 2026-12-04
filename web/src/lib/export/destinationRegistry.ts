import type { ComponentType } from "react";
import { discoverPlugins } from "../discoverPlugins";
import type { ExportReceipt, RunRecord } from "../../types";
import {
  buildRunExportBundle,
  type RunBundleReader,
  type RunExportEntry,
  type RunExportOptions,
  type RunExportSource,
} from "./bundle";

export interface ExportProgress {
  /** Entries finished so far. */
  done: number;
  total: number;
  /** The entry this update is about (with parallel uploads, not the only one in flight). */
  path: string;
  /** Bytes written across all entries, when the destination tracks bytes. */
  bytesDone?: number;
  /** Total bytes expected; grows as entries of unknown size are read. */
  bytesTotal?: number;
  /** Per-entry progress, in bundle order. */
  files?: ExportFileProgress[];
}

export type ExportFileState = "pending" | "active" | "done" | "failed";

export interface ExportFileProgress {
  path: string;
  bytesDone: number;
  /** `null` until the entry has been read when the builder doesn't know its size. */
  bytesTotal: number | null;
  state: ExportFileState;
}

/** Props for a destination's own options dialog. */
export interface ExportDialogProps<D> {
  run: RunRecord;
  /** The chosen destination, or `null` when cancelled. */
  onDone(choice: D | null): void;
}

export interface ExportContext {
  run: RunRecord;
  onProgress: (p: ExportProgress) => void;
  signal: AbortSignal;
  notify: (msg: string) => void;
  /** Hands a finished file to the browser (Run Detail passes `triggerDownload`). */
  download: (blob: Blob, fileName: string) => void;
}

/**
 * One export destination. Add a module to `./destinations/` whose default export implements
 * this, and the Run Detail Export menu lists it; nothing else needs editing.
 */
export interface ExportDestinationPlugin<D = unknown> {
  id: string;
  label: string;
  /** Sort key in the Export menu; ZIP download is 0. */
  order: number;
  /** One-line description shown when the menu item is hovered. */
  description: string;
  available(run: RunRecord): boolean;
  /**
   * Options dialog Run Detail mounts instead of calling `choose()` (folder picker plus toggles).
   * Lives outside `./destinations/` because plug-in files are `.ts`.
   */
  dialog?: ComponentType<ExportDialogProps<D>>;
  /**
   * The destination shows its own transfer progress and stop control (e.g. a modal with per-file
   * retry), so Run Detail doesn't add its progress panel on top.
   */
  ownsProgressUi?: boolean;
  /** Asks the user where to export (folder picker, prefix, …). `null` means cancelled. */
  choose(run: RunRecord): Promise<D | null> | D | null;
  /** Which files the bundle holds for this destination. */
  bundleOptions(run: RunRecord, destination: D): RunExportOptions;
  /** Writes the bundle's entries in order (manifest last) and returns what the run should remember. */
  export(bundle: RunExportEntry[], destination: D, ctx: ExportContext): Promise<ExportReceipt>;
}

const modules = import.meta.glob<{ default?: ExportDestinationPlugin<unknown> }>("./destinations/*.ts", {
  eager: true,
});

const DESTINATIONS: ExportDestinationPlugin<unknown>[] = discoverPlugins(modules, (d) => d.id, "export destination")
  .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));

/** Every registered destination, in menu order. */
export function listExportDestinations(): ExportDestinationPlugin<unknown>[] {
  return DESTINATIONS;
}

export interface RunExportRequest<D = unknown> {
  source: RunExportSource;
  reader: RunBundleReader;
  notify: (msg: string) => void;
  download: (blob: Blob, fileName: string) => void;
  onProgress?: (p: ExportProgress) => void;
  signal?: AbortSignal;
  /** Already chosen (by the plug-in's `dialog`): skips `choose()`. */
  destination?: D;
}

/**
 * Runs one destination end to end: choose, build the bundle, export. Failures are reported
 * through `notify`; returns the receipt, or `null` when cancelled or failed.
 */
export async function runExportDestination<D>(
  plugin: ExportDestinationPlugin<D>,
  request: RunExportRequest<D>
): Promise<ExportReceipt | null> {
  const { run } = request.source;
  try {
    const destination = request.destination !== undefined ? request.destination : await plugin.choose(run);
    if (destination === null) return null;
    const bundle = buildRunExportBundle(
      request.source,
      plugin.bundleOptions(run, destination),
      request.reader
    );
    return await plugin.export(bundle, destination, {
      run,
      notify: request.notify,
      download: request.download,
      onProgress: request.onProgress ?? (() => {}),
      signal: request.signal ?? new AbortController().signal,
    });
  } catch (err) {
    request.notify(err instanceof Error ? err.message : `${plugin.label} export failed`);
    return null;
  }
}

/** The newest receipt for each non-ZIP provider, in order of first appearance. */
export function latestReceiptsByProvider(exports: ExportReceipt[] | undefined): ExportReceipt[] {
  const latest = new Map<string, ExportReceipt>();
  for (const r of exports ?? []) {
    if (r.provider === "zip") continue;
    const prev = latest.get(r.provider);
    if (!prev || Date.parse(r.exportedAt) >= Date.parse(prev.exportedAt)) latest.set(r.provider, r);
  }
  return [...latest.values()];
}
