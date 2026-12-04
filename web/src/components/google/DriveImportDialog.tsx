/**
 * "Import run from Google Drive…": connect, pick a twain export folder (or, for a folder shared
 * from another account, select the files inside it), then download, validate and save the run.
 * A duplicate of an earlier import asks "open it / import as copy".
 */
import { useEffect, useRef, useState } from "react";
import { FolderOpen, Files, Loader2 } from "lucide-react";
import { isAbortError } from "../../lib/abort";
import { driveFolderImportSource, drivePickedImportSource } from "../../lib/google/driveImport";
import { describeGoogleError } from "../../lib/google/errors";
import { pick, type PickMode } from "../../lib/google/picker";
import { googleAccessToken, googleRestDeps, TRANSFER_TOKEN_VALIDITY_SECONDS } from "../../lib/google/restDeps";
import { browserRunImportStore } from "../../lib/import/browserStore";
import { importRun, RunImportError, type DuplicateChoice, type ImportProgress } from "../../lib/import/importRun";
import type { RunRecord } from "../../types";
import { GoogleConnect } from "./GoogleConnect";

export interface DriveImportDialogProps {
  existingRuns: readonly RunRecord[];
  /** `note`: why the run came in read-only although its export had evidence. */
  onImported(run: RunRecord, note?: string): void;
  onOpenExisting(run: RunRecord): void;
  onClose(): void;
}

/** The notice for a run imported without the evidence files its export lists. */
export function missingEvidenceNote(count: number): string {
  return (
    `${count} Pass-1 evidence file${count === 1 ? " wasn't" : "s weren't"} readable, so the run was imported read-only ` +
    "(re-call is off). To re-call it, import again and select every .tpe1 file inside the export's evidence folder."
  );
}

/** Long enough for a large evidence download to finish. */
const getDriveToken = () => googleAccessToken(TRANSFER_TOKEN_VALIDITY_SECONDS);
const rest = googleRestDeps(TRANSFER_TOKEN_VALIDITY_SECONDS);

interface PendingDuplicate {
  existing: RunRecord;
  answer(choice: DuplicateChoice): void;
}

export function DriveImportDialog({ existingRuns, onImported, onOpenExisting, onClose }: DriveImportDialogProps) {
  const [working, setWorking] = useState(false);
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [duplicate, setDuplicate] = useState<PendingDuplicate | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const close = () => {
    abortRef.current?.abort();
    duplicate?.answer("cancel");
    onClose();
  };

  // Escape closes the dialog (and cancels an import in progress), like the Close button.
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const handleImport = async (mode: Extract<PickMode, "exportFolder" | "exportFiles">) => {
    setErrors([]);
    setProgress(null);
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const picked = await pick(mode, { token: await getDriveToken() });
      if (!picked?.length) return;
      setWorking(true);
      const source =
        mode === "exportFolder"
          ? await driveFolderImportSource(rest, { folderId: picked[0]!.id, signal: ac.signal })
          : await drivePickedImportSource(rest, picked, ac.signal);
      if (mode === "exportFolder" && source.paths.size === 0) {
        setErrors([
          "twain can't see any files in that folder. If it was shared from another Google account, use “Select files instead…” and select every file in it, including the evidence folder.",
        ]);
        return;
      }
      const result = await importRun(source, {
        store: browserRunImportStore,
        existingRuns,
        signal: ac.signal,
        onProgress: setProgress,
        // A shared folder's evidence files may be out of reach (not selected under drive.file):
        // bring in the compact run read-only rather than nothing.
        evidenceOptional: true,
        onDuplicate: (existing) =>
          new Promise<DuplicateChoice>((resolve) =>
            setDuplicate({
              existing,
              answer: (choice) => {
                setDuplicate(null);
                resolve(choice);
              },
            })
          ),
      });
      if (result.kind === "imported") {
        onImported(result.run, result.missingEvidence ? missingEvidenceNote(result.missingEvidence.length) : undefined);
      }
      else if (result.kind === "opened") onOpenExisting(result.run);
    } catch (err) {
      if (ac.signal.aborted || isAbortError(err)) return;
      setErrors(err instanceof RunImportError ? err.errors : [describeGoogleError(err)]);
    } finally {
      setWorking(false);
      if (abortRef.current === ac) abortRef.current = null;
    }
  };

  return (
    <div className="modal-backdrop" role="presentation" onClick={working ? undefined : close}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="drive-import-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="card-head">
          <span id="drive-import-title" className="card-title">
            Import run from Google Drive
          </span>
        </div>
        <GoogleConnect
          title="Connect Google Drive"
          description="twain reads a folder made by “Save to Google Drive…” on another device and adds the run to this library. It can only see what you pick."
        >
          {() => (
            <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 12.5 }}>
              {duplicate ? (
                <div className="alert-banner" role="alert" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <span>
                    {duplicate.existing.importedFrom ? "Already imported as" : "This run is already in your library as"}{" "}
                    <strong>{duplicate.existing.name}</strong>. Open it, or import this export again as a
                    separate copy?
                  </span>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button type="button" className="btn sm primary" onClick={() => duplicate.answer("open")}>
                      Open it
                    </button>
                    <button type="button" className="btn sm" onClick={() => duplicate.answer("copy")}>
                      Import as copy
                    </button>
                    <button type="button" className="btn sm ghost" onClick={() => duplicate.answer("cancel")}>
                      Cancel
                    </button>
                  </div>
                </div>
              ) : working ? (
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <Loader2 size={13} className="spin" />
                  {progress && progress.total > 0
                    ? `Downloading ${progress.done} of ${progress.total} files${progress.path ? ` (${progress.path})` : ""}…`
                    : "Reading the export…"}
                </div>
              ) : (
                <>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <button type="button" className="btn sm primary" onClick={() => void handleImport("exportFolder")}>
                      <FolderOpen size={12} /> Choose export folder…
                    </button>
                    <button type="button" className="btn sm" onClick={() => void handleImport("exportFiles")}>
                      <Files size={12} /> Select files instead…
                    </button>
                  </div>
                  <div style={{ color: "var(--fg-2)", lineHeight: 1.5 }}>
                    Pick the <code>&lt;run&gt;_twain_&lt;date&gt;</code> folder. For a folder shared from another account, open it
                    with “Select files instead…” and select every file; then open its <code>evidence</code> folder and select
                    every <code>.tpe1</code> file in it too (twain can only read files you select). Runs exported with Pass-1
                    evidence can be re-called here; without the evidence files the run is imported read-only.
                  </div>
                </>
              )}
              {errors.length > 0 && (
                <div className="alert-banner err" role="alert">
                  {errors.length === 1 ? (
                    errors[0]
                  ) : (
                    <>
                      This export can't be imported:
                      <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                        {errors.map((e) => (
                          <li key={e}>{e}</li>
                        ))}
                      </ul>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </GoogleConnect>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button type="button" className="btn sm ghost" onClick={close}>
            {working ? "Cancel import" : "Close"}
          </button>
        </div>
      </div>
    </div>
  );
}
