/**
 * The Google Drive FASTQ source: opens the Google Picker (FASTQ mode), keeps the tab's own running
 * selection so "Add more" and "Clear" work, and re-stages the whole selection through the generic
 * staging path on every change.
 */
import { useState } from "react";
import { CheckCircle2, FolderOpen, Loader2, Plus, X } from "lucide-react";
import { describeGoogleError } from "../../lib/google/errors";
import { pick } from "../../lib/google/picker";
import { getDriveFile } from "../../lib/google/rest/drive";
import { googleSession } from "../../lib/google/session";
import { isCredentialError } from "../../lib/remote/fetchPlan";
import { GDRIVE_MIN_TOKEN_VALIDITY_SECONDS } from "../../lib/remote/resolvers/gdrive";
import { addDrivePicks, commonDriveParent, driveStagePayload } from "../../sources/gdriveSelection";
import type { FastqSourceTabProps } from "../../sources/sourceTab";
import type { GDriveRemoteFastq } from "../../types";
import { formatBytes } from "../../lib/format";

/** A token for the Picker, reconnecting inside the click when the session needs it. */
async function pickerToken(): Promise<string> {
  try {
    return await googleSession.getAccessToken({ minValiditySeconds: GDRIVE_MIN_TOKEN_VALIDITY_SECONDS });
  } catch (err) {
    if (!isCredentialError(err)) throw err;
    await googleSession.connect();
    return googleSession.getAccessToken({ minValiditySeconds: GDRIVE_MIN_TOKEN_VALIDITY_SECONDS });
  }
}

/**
 * The common parent folder's name, for the run-name suggestion. Best-effort: with `drive.file`,
 * Google only answers for folders twain was granted, so a failure just means no suggestion.
 */
async function folderNameOf(selection: readonly GDriveRemoteFastq[]): Promise<string | undefined> {
  const parentId = commonDriveParent(selection);
  if (!parentId) return undefined;
  try {
    const folder = await getDriveFile(
      {
        fetch: globalThis.fetch.bind(globalThis),
        getToken: () => googleSession.getAccessToken({ minValiditySeconds: 60 }),
      },
      { fileId: parentId }
    );
    return folder.name;
  } catch {
    return undefined;
  }
}

export function DriveFastqPicker({ onStage, onError, stagedCount }: FastqSourceTabProps) {
  const [selection, setSelection] = useState<GDriveRemoteFastq[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const handlePick = async () => {
    setBusy(true);
    onError(null);
    try {
      const picks = await pick("fastq", { token: await pickerToken() });
      if (!picks) return;
      const next = addDrivePicks(selection, picks);
      setSkipped(next.skipped);
      if (next.selection.length === selection.length) {
        if (next.skipped.length > 0) onError("None of the picked files are FASTQs (.fastq, .fq, .fastq.gz, .fq.gz).");
        return;
      }
      setSelection(next.selection);
      onStage(driveStagePayload(next.selection, { folderName: await folderNameOf(next.selection) }));
    } catch (err) {
      onError(describeGoogleError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleClear = () => {
    setSelection([]);
    setSkipped([]);
    onError(null);
  };

  const totalBytes = selection.reduce((sum, d) => sum + (d.size ?? 0), 0);
  const hasSelection = selection.length > 0;

  return (
    <>
      <div style={{ fontSize: 12.5, color: "var(--fg-2)", lineHeight: 1.5 }}>
        Pick paired <code>.fastq.gz</code> files in My Drive, a shared drive, or Shared with me. Open a run folder and
        select every FASTQ in it; twain pairs R1/R2 and streams each pair into local WebAssembly when the run starts.
      </div>
      {hasSelection && (
        <div style={{ fontSize: 12, color: "var(--fg-2)" }}>
          {selection.length} Drive file{selection.length === 1 ? "" : "s"} selected · {formatBytes(totalBytes)}
        </div>
      )}
      {skipped.length > 0 && (
        <div className="alert-banner warn" style={{ marginTop: 4 }}>
          Skipped {skipped.length} non-FASTQ file{skipped.length === 1 ? "" : "s"} ({skipped.slice(0, 2).join(", ")}
          {skipped.length > 2 ? ", …" : ""})
        </div>
      )}
      <div className="bs-footer">
        <div style={{ fontSize: 11.5, color: "var(--fg-2)" }}>
          {stagedCount > 0 ? (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5, color: "var(--ok)" }}>
              <CheckCircle2 size={13} /> {stagedCount} paired samples staged below
            </span>
          ) : (
            "Raw reads go from Google straight to this browser and are deleted after demux."
          )}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          {hasSelection && (
            <button type="button" className="btn ghost" disabled={busy} onClick={handleClear}>
              <X size={14} /> Clear
            </button>
          )}
          <button type="button" className="btn primary" disabled={busy} onClick={() => void handlePick()}>
            {busy ? <Loader2 size={14} className="spin" /> : hasSelection ? <Plus size={14} /> : <FolderOpen size={14} />}
            {busy ? "Waiting for Google…" : hasSelection ? "Add more from Drive" : "Pick FASTQs in Google Drive"}
          </button>
        </div>
      </div>
    </>
  );
}
