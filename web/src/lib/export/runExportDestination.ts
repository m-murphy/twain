import type { ComponentType } from "react";
import type { ExportReceipt, RunRecord } from "../../types";
import {
  buildRunExportBundle,
  type RunBundleReader,
  type RunExportEntry,
  type RunExportOptions,
  type RunExportSource,
} from "./bundle";

export interface ExportProgress {
  done: number;
  total: number;
  /** The entry this update is about (with parallel uploads, not the only one in flight). */
  path: string;
  bytesDone?: number;
  /** Total bytes expected; grows as entries of unknown size are read. */
  bytesTotal?: number;
  files?: ExportFileProgress[];
}

export type ExportFileState = "pending" | "active" | "done" | "failed";

export interface ExportFileProgress {
  path: string;
  bytesDone: number;
  /** `null` until read when size isn't known up front. */
  bytesTotal: number | null;
  state: ExportFileState;
}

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
  download: (blob: Blob, fileName: string) => void;
}

/**
 * Add a module to `./destinations/` whose default export implements this to register a
 * destination in the Run Detail Export menu.
 */
export interface ExportDestinationPlugin<D = unknown> {
  id: string;
  label: string;
  /** Sort key in the Export menu; ZIP download is 0. */
  order: number;
  description: string;
  available(run: RunRecord): boolean;
  /** Options dialog Run Detail mounts instead of calling `choose()` (lives outside `./destinations/` because plug-ins are `.ts`). */
  dialog?: ComponentType<ExportDialogProps<D>>;
  /** When true, the destination renders its own progress UI and Run Detail omits the default panel. */
  ownsProgressUi?: boolean;
  /** Prompts for where to export; `null` means cancelled. */
  choose(run: RunRecord): Promise<D | null> | D | null;
  bundleOptions(run: RunRecord, destination: D): RunExportOptions;
  /** Writes the bundle's entries in order (manifest last) and returns a receipt to persist. */
  export(bundle: RunExportEntry[], destination: D, ctx: ExportContext): Promise<ExportReceipt>;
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
