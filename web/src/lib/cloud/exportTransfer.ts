/**
 * Contract between a cloud export destination and the shared export dialog
 * (`components/export/ExportTransferDialog.tsx`). UI-free, so destinations stay testable with a
 * headless stand-in: the dialog lets the user pick files, then drives the session the destination
 * builds for that selection (per-file progress, retry failed) and resolves with it.
 */
import { abortError } from "../abort";
import type { RunExportCategory } from "../export/bundle";
import type { ExportContext } from "../export/destinationRegistry";
import type { ExportReceipt } from "../../types";
import type { CorsAccess } from "./corsConfig";
import { plural } from "./plural";
import { summariseTransfers, type TransferItemState, type TransferSession } from "./transferSession";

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

/**
 * Shows `request` through `ui`, wiring each session it builds to the export's cancel signal and
 * progress callback. Throws an abort when the user closed the dialog before anything was sent.
 */
export async function runExportTransfer(
  ui: ExportTransferUi,
  request: ExportTransferRequest,
  ctx: Pick<ExportContext, "signal" | "onProgress">
): Promise<TransferSession> {
  const session = await ui({
    ...request,
    createSession(paths) {
      const s = request.createSession(paths);
      ctx.signal.addEventListener("abort", () => s.cancel(), { once: true });
      s.subscribe(() => {
        const sum = summariseTransfers(s.items());
        const active = s.items().find((i) => i.status === "active");
        ctx.onProgress({ done: sum.done + sum.failed, total: sum.total, path: active?.label ?? "" });
      });
      return s;
    },
  });
  if (!session || session.items().every((i) => i.attempts === 0)) throw abortError("Export cancelled");
  return session;
}

export interface SettledFileTransfers {
  /** Items the user tried to send at least once. */
  attempted: TransferItemState[];
  /** Receipt lines, one per attempted item (`id` is the bundle path). */
  files: ExportReceipt["files"];
  partial: boolean;
  /** "Uploaded 3 files to …" or "Uploaded 2 of 3 files to …; 1 failed". */
  message(where: string): string;
}

/** The outcome of a one-item-per-file session. Throws the first error when nothing was uploaded. */
export function settleFileTransfers(session: TransferSession): SettledFileTransfers {
  const attempted = session.items().filter((i) => i.attempts > 0);
  const sum = summariseTransfers(attempted);
  if (sum.done === 0) throw new Error(attempted.find((i) => i.error)?.error ?? "Nothing was uploaded");
  return {
    attempted,
    files: attempted.map((i) => ({ path: i.id, bytes: i.status === "done" ? (i.bytesSent ?? 0) : 0, ok: i.status === "done" })),
    partial: sum.failed > 0,
    message: (where) =>
      sum.failed === 0
        ? `Uploaded ${plural(sum.done, "file")} to ${where}`
        : `Uploaded ${sum.done} of ${plural(attempted.length, "file")} to ${where}; ${sum.failed} failed`,
  };
}

/** Wraps bytes in a Blob without copying when they already sit in a plain `ArrayBuffer`. */
export function bytesToBlob(data: Uint8Array, type = ""): Blob {
  const part = data.buffer instanceof ArrayBuffer ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : data.slice();
  return new Blob([part], type ? { type } : {});
}
