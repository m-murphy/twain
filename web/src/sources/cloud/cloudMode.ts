/**
 * Cloud storage mode plug-in contract. The "Cloud storage" source tab renders one sub-mode per
 * module in `src/sources/cloud/modes/*.tsx` (each default-exports a `CloudStorageMode`), so a new
 * mode such as "S3-compatible bucket" is one new file beside "Presigned links".
 */
import type { ComponentType } from "react";
import type { FastqSourceTabProps } from "../sourceTab";

export interface CloudStorageMode {
  id: string;
  label: string;
  order: number;
  available(): boolean;
  /** Receives the tab's props unchanged; stage with `sourceLabel: CLOUD_SOURCE_LABEL`. */
  component: ComponentType<FastqSourceTabProps>;
}

/** Staged-summary label for every cloud storage mode. */
export const CLOUD_SOURCE_LABEL = "Cloud storage";
