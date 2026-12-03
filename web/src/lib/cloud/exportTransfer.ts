/**
 * Contract between a cloud export destination and the shared export dialog
 * (`components/export/ExportTransferDialog.tsx`). UI-free, so destinations stay testable with a
 * headless stand-in: the dialog lets the user pick files, then drives the session the destination
 * builds for that selection (per-file progress, retry failed) and resolves with it.
 */
import type { CorsAccess } from "./corsConfig";
import type { RunExportCategory } from "../export/bundle";
import type { TransferSession } from "./transferSession";

export interface ExportFileOption {
  path: string;
  /** Size when known before reading. */
  size: number | null;
  category: RunExportCategory;
  /** Pre-selected in the file list. */
  selected: boolean;
  /** Why the file can't be exported (shown instead of a checkbox). */
  disabledReason?: string;
}

export interface ExportNotice {
  id: string;
  tone: "info" | "warn";
  title: string;
  /** Secret-free lines (names, query-free URLs). */
  items: string[];
}

export interface ExportTransferRequest {
  title: string;
  /** Where the files go, secret-free (`host/path`, `s3://bucket/prefix/`). */
  destinationLabel: string;
  files: ExportFileOption[];
  notices: ExportNotice[];
  /** CORS guidance shown with a CORS-blocked failure. Exports need "read-write". */
  corsAccess: CorsAccess;
  /** Label for the start button, e.g. "Upload ZIP". */
  actionLabel: string;
  /** Builds the uploads for the chosen files. Called once when the user starts. */
  createSession(selectedPaths: string[]): TransferSession;
}

/** Shows the request and resolves with the session once the user closes; `null` if they cancel before starting. */
export type ExportTransferUi = (request: ExportTransferRequest) => Promise<TransferSession | null>;
