import type { ComponentType } from "react";
import type { SampleSheetRow } from "../lib/sampleSheet";
import type { SampleSheetLayer, SampleSheetLayerKind } from "../lib/sampleSheetMerge";
import type { MatchedFastqPair } from "../types";

/** Props every producer's "Add from …" control receives from the sample-sheet panel. */
export interface SampleSheetAddActionProps {
  stagedSampleIds: string[];
  addLayers: (layers: SampleSheetLayer[]) => void;
  onError: (message: string) => void;
}

/** Context for automatic producers when FASTQs are staged. */
export interface SampleSheetStagingContext {
  stagedSampleIds: string[];
  /** The staged pairs, so producers can read source-specific details (e.g. BaseSpace dataset and app session IDs). */
  pairs: readonly MatchedFastqPair[];
  /** Plug-in ID of the FASTQ source that staged the files (e.g. "local", "basespace"). */
  matchSource: string | null;
  /** Shows a layer as proposed (Accept / Drop); it doesn't affect the merge until accepted. */
  proposeLayer: (layer: SampleSheetLayer) => void;
  signal: AbortSignal;
}

/**
 * A sample-sheet layer producer plug-in. Each module in `src/sampleSheet/producers/` default-exports
 * a `SampleSheetProducer`; the panel discovers them with `import.meta.glob`.
 */
export interface SampleSheetProducer {
  kind: SampleSheetLayerKind;
  label: string;
  /** Sort key for the "Add from …" controls (lower first). */
  order: number;
  available: () => boolean;
  /** Renders an "Add from …" control that resolves to one or more layers. */
  addAction?: ComponentType<SampleSheetAddActionProps>;
  /** Automatic discovery when FASTQs are staged; call `ctx.proposeLayer` for anything found. */
  onStaged?: (ctx: SampleSheetStagingContext) => void | Promise<void>;
  /**
   * Re-reads a layer this producer made from its source; the panel shows "Refresh" when present and
   * replaces the layer in place with the result. Called from a click, so it may prompt sign-in.
   */
  refresh?: (layer: SampleSheetLayer, ctx: SampleSheetRefreshContext) => Promise<SampleSheetLayer[]>;
}

export interface SampleSheetRefreshContext {
  stagedSampleIds: string[];
}

/** What a sniffer extracts from a sheet it recognises. */
export interface SniffedSampleSheet {
  rows: SampleSheetRow[];
  rowOrder: boolean;
  label?: string;
  sheetVersion?: string;
}

/**
 * File-sniffing hook for the manual-upload producer. Each module in `src/sampleSheet/sniffers/`
 * default-exports a `SampleSheetSniffer`; the first sniffer (by `order`) that returns non-null wins,
 * otherwise the generic TSV/CSV/grid parser runs.
 */
export interface SampleSheetSniffer {
  id: string;
  order?: number;
  sniff: (text: string, fileName: string) => SniffedSampleSheet | null;
}
