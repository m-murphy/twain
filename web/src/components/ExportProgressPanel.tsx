/**
 * Run Detail's destination exports: the plug-in's options dialog, a panel for the running export
 * (overall and per-file progress, Cancel) and, once it finishes with a link, the "Open" link for
 * the result. Destination-neutral.
 */
import { useState } from "react";
import { CheckCircle2, ExternalLink, Loader2, X } from "lucide-react";
import {
  runExportDestination,
  type ExportDestinationPlugin,
  type ExportFileProgress,
  type ExportProgress,
  type RunExportRequest,
} from "../lib/export/destinationRegistry";
import { formatBytes } from "../lib/format";
import type { ExportReceipt } from "../types";

export function summarizeExportProgress(p: ExportProgress | null): { percent: number; detail: string } {
  if (!p) return { percent: 0, detail: "Starting…" };
  const files = `${p.done} of ${p.total} files`;
  if (p.bytesTotal !== undefined && p.bytesDone !== undefined) {
    const percent = p.bytesTotal > 0 ? Math.round((p.bytesDone / p.bytesTotal) * 100) : 0;
    return { percent, detail: `${files} · ${formatBytes(p.bytesDone)} of ${formatBytes(p.bytesTotal)}` };
  }
  return { percent: p.total > 0 ? Math.round((p.done / p.total) * 100) : 0, detail: files };
}

const STATE_LABEL: Record<ExportFileProgress["state"], string> = {
  pending: "waiting",
  active: "uploading",
  done: "done",
  failed: "failed",
};

function FileRow({ file }: { file: ExportFileProgress }) {
  const pct = file.bytesTotal ? Math.round((file.bytesDone / file.bytesTotal) * 100) : file.state === "done" ? 100 : 0;
  return (
    <div className="xfer-file">
      <span className="xfer-file-name">{file.path}</span>
      <span className="xfer-bar small" aria-hidden>
        <span className={`xfer-bar-fill${file.state === "failed" ? " err" : ""}`} style={{ width: `${pct}%` }} />
      </span>
      <span className={`xfer-file-state ${file.state}`}>
        {file.bytesTotal !== null ? `${formatBytes(file.bytesTotal)} · ` : ""}
        {STATE_LABEL[file.state]}
      </span>
    </div>
  );
}

export interface DestinationExportOptions {
  request: Omit<RunExportRequest, "onProgress" | "signal" | "destination">;
  onReceipt(receipt: ExportReceipt): void;
}

interface ActiveExport {
  label: string;
  /** False when the plug-in shows its own progress (`ownsProgressUi`). */
  showPanel: boolean;
  progress: ExportProgress | null;
  controller: AbortController;
}

/**
 * Runs destination exports for Run Detail: mounts a plug-in's `dialog` when it has one (instead
 * of `choose()`), passes progress and a Cancel signal, and keeps the finished receipt's link.
 * Render `ui` once; call `start(plugin)` from the Export menu.
 */
export function useDestinationExport({ request, onReceipt }: DestinationExportOptions) {
  const [dialogFor, setDialogFor] = useState<ExportDestinationPlugin<unknown> | null>(null);
  const [active, setActive] = useState<ActiveExport | null>(null);
  const [result, setResult] = useState<ExportReceipt | null>(null);

  const run = async (plugin: ExportDestinationPlugin<unknown>, chosen?: { destination: unknown }) => {
    const controller = new AbortController();
    setResult(null);
    setActive({ label: plugin.label, showPanel: !plugin.ownsProgressUi, progress: null, controller });
    try {
      const receipt = await runExportDestination(plugin, {
        ...request,
        ...chosen,
        signal: controller.signal,
        onProgress: (progress) => setActive((a) => (a && a.controller === controller ? { ...a, progress } : a)),
      });
      if (receipt) {
        onReceipt(receipt);
        if (receipt.webUrl) setResult(receipt);
      }
    } finally {
      setActive((a) => (a?.controller === controller ? null : a));
    }
  };

  const start = (plugin: ExportDestinationPlugin<unknown>) => {
    if (plugin.dialog) setDialogFor(plugin);
    else void run(plugin);
  };

  const Dialog = dialogFor?.dialog;
  const ui = (
    <>
      {Dialog && dialogFor && (
        <Dialog
          run={request.source.run}
          onDone={(choice) => {
            setDialogFor(null);
            if (choice !== null) void run(dialogFor, { destination: choice });
          }}
        />
      )}
      <ExportProgressPanel
        label={active?.label ?? ""}
        progress={active?.progress ?? null}
        running={active?.showPanel ?? false}
        onCancel={() => active?.controller.abort()}
        result={result}
        onDismiss={() => setResult(null)}
      />
    </>
  );

  return { start, busy: active !== null, ui };
}

export interface ExportProgressPanelProps {
  /** Destination label, e.g. "Save to Google Drive…". */
  label: string;
  /** Set while the export runs. */
  progress: ExportProgress | null;
  running: boolean;
  onCancel(): void;
  /** Set after an export finishes with a link to open. */
  result: ExportReceipt | null;
  onDismiss(): void;
}

export function ExportProgressPanel({ label, progress, running, onCancel, result, onDismiss }: ExportProgressPanelProps) {
  if (!running && result?.webUrl) {
    const failed = result.files.filter((f) => !f.ok).length;
    return (
      <div className={`alert-banner ${result.partial ? "warn" : "info"} xfer-panel`} role="status">
        <CheckCircle2 size={14} />
        <span style={{ flex: 1, minWidth: 0 }}>
          {result.partial ? `Partially exported (${failed} file${failed === 1 ? "" : "s"} failed)` : "Exported"} to{" "}
          {result.destinationLabel}
        </span>
        <a href={result.webUrl} target="_blank" rel="noopener noreferrer">
          {result.provider === "gdrive" ? "Open in Google Drive" : "Open"} <ExternalLink size={11} />
        </a>
        <button type="button" className="btn sm ghost" onClick={onDismiss} aria-label="Dismiss">
          <X size={12} />
        </button>
      </div>
    );
  }
  if (!running) return null;
  const { percent, detail } = summarizeExportProgress(progress);
  return (
    <div className="alert-banner info xfer-panel" role="status" aria-live="polite">
      <div className="xfer-head">
        <Loader2 size={13} className="spin" />
        <strong>{label.replace(/…$/, "")}</strong>
        <span className="xfer-detail">
          {percent}% · {detail}
        </span>
        <button type="button" className="btn sm ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
      <span
        className="xfer-bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <span className="xfer-bar-fill" style={{ width: `${percent}%` }} />
      </span>
      {progress?.files && progress.files.length > 0 && (
        <div className="xfer-files">
          {progress.files.map((f) => (
            <FileRow key={f.path} file={f} />
          ))}
        </div>
      )}
    </div>
  );
}
