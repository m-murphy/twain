/**
 * FASTQ source tab plug-in contract. One module per source lives in `src/sources/tabs/<id>.tsx`
 * and default-exports a `FastqSourceTab`; New Run renders its source switcher from that directory.
 */
import type { ComponentType } from "react";
import type { StagePayload } from "./staging";

export interface FastqSourceTabProps {
  /** Stage files (paired by name) or explicit pairs. */
  onStage(payload: StagePayload): void;
  /** Report (or clear, with `null`) a source error in New Run's error banner. */
  onError(message: string | null): void;
  /** Number of pairs currently staged from this tab (0 when another source is staged). */
  stagedCount: number;
}

export interface FastqSourceTab {
  id: string;
  label: string;
  icon?: ComponentType<{ size?: number }>;
  order: number;
  available(): boolean;
  /** Select this tab on first render (for example when returning from an OAuth redirect). */
  autoSelect?(): boolean;
  component: ComponentType<FastqSourceTabProps>;
}
