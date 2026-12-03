import { useEffect, useRef, useState } from "react";
import { FolderOpen, Upload } from "lucide-react";
import { isAbortError } from "../lib/abort";
import {
  directoryPicker,
  readDirectory,
  readDroppedFiles,
  rebindFromDirectoryHandle,
} from "../lib/localFolder";
import { actionLabel, outstandingRebind, skipLabel, skipUnbound, unmetSteps, type ResumeCardState } from "../lib/resumeCard";
import type { ResumeBindings } from "../lib/runController";
import type { NewRunCheckpoint } from "../lib/runCheckpoint";
import { rebindLocal, rebindSummary, type LocalRebindResult, type ResumePlan, type ResumeRequirement } from "../lib/runRecovery";
import { RebindResult } from "./RebindResult";

type LocalRequirement = Extract<ResumeRequirement, { kind: "local-permission" | "local-reselect" }>;

/** What the last attempt to get the folder back gave. */
type Attempt =
  | { status: "read"; result: LocalRebindResult }
  | { status: "denied" }
  | { status: "unreadable"; error: string };

interface LocalResumeStepProps {
  runId: string;
  checkpoint: NewRunCheckpoint;
  /** The plan's local requirement (permission when a folder handle is stored, else re-select). */
  requirement: LocalRequirement;
  plan: ResumePlan;
  card: ResumeCardState;
  /** Adds this step's result to the card; true when that met the last requirement and the run resumed. */
  onContribute: (c: ResumeBindings) => boolean;
  loadDirHandle?: (runId: string) => Promise<FileSystemDirectoryHandle | undefined>;
  disabled?: boolean;
}

/**
 * The resume card's local-files step: Allow access (stored folder handle), or re-select the folder
 * (picker, file input or drop). Unbound samples stay listed (missing, wrong size) until the user
 * selects again or resumes without them.
 */
export function LocalResumeStep({
  runId,
  checkpoint: cp,
  requirement,
  plan,
  card,
  onContribute,
  loadDirHandle,
  disabled,
}: LocalResumeStepProps) {
  const [dirHandle, setDirHandle] = useState<FileSystemDirectoryHandle | undefined>(undefined);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [working, setWorking] = useState(false);
  const [dragging, setDragging] = useState(false);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const filesInputRef = useRef<HTMLInputElement>(null);
  const needsPermission = requirement.kind === "local-permission";
  const unmet = unmetSteps(plan, card).find((r): r is LocalRequirement => r.kind === requirement.kind);

  // Load the handle ahead of the click, so the permission prompt is asked inside the user gesture.
  useEffect(() => {
    let live = true;
    if (!needsPermission || !loadDirHandle) return;
    loadDirHandle(runId)
      .then((h) => live && setDirHandle(h))
      .catch(() => live && setDirHandle(undefined));
    return () => {
      live = false;
    };
  }, [needsPermission, loadDirHandle, runId]);

  /** Contributes what a selection bound; keeps the result on screen unless that resumed the run. */
  const bind = (result: LocalRebindResult) => {
    if (onContribute({ inputs: result.bound })) setAttempt(null);
    else setAttempt({ status: "read", result });
  };

  const allowAccess = async () => {
    setWorking(true);
    try {
      const handle = dirHandle ?? (await loadDirHandle?.(runId));
      const outcome = handle
        ? await rebindFromDirectoryHandle(handle, cp)
        : ({ status: "unreadable", error: "the folder's handle is no longer stored" } as const);
      if (outcome.status === "read") bind(outcome.result);
      else setAttempt(outcome);
    } finally {
      setWorking(false);
    }
  };

  const reselect = (files: readonly File[], relativePaths?: ReadonlyMap<File, string>) =>
    bind(
      rebindLocal(
        cp,
        files,
        relativePaths
          ? (f) => relativePaths.get(f) ?? ((f as File & { webkitRelativePath?: string }).webkitRelativePath || undefined)
          : undefined
      )
    );

  const chooseFolder = async () => {
    const pick = directoryPicker();
    if (!pick) {
      folderInputRef.current?.click();
      return;
    }
    setWorking(true);
    try {
      const folder = await readDirectory(await pick({ mode: "read" }));
      reselect(folder.files, folder.relativePaths);
    } catch (err) {
      if (!isAbortError(err)) setAttempt({ status: "unreadable", error: err instanceof Error ? err.message : String(err) });
    } finally {
      setWorking(false);
    }
  };

  const drop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (disabled || working) return;
    const reading = readDroppedFiles(e.dataTransfer);
    setWorking(true);
    try {
      const dropped = await reading;
      reselect(dropped.files, dropped.relativePaths);
    } catch (err) {
      setAttempt({ status: "unreadable", error: err instanceof Error ? err.message : String(err) });
    } finally {
      setWorking(false);
    }
  };

  if (!unmet) return null;
  // Re-select is the fallback after a denied or moved folder, and the only way without a handle.
  const offerReselect = !needsPermission || attempt !== null;
  const shown = attempt?.status === "read" ? outstandingRebind(attempt.result, card) : null;
  const othersLeft = unmetSteps(plan, card).length > 1;
  const busy = disabled || working;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {needsPermission && (
        <div>
          <button type="button" className="btn primary sm" disabled={busy} onClick={() => void allowAccess()}>
            {working && !attempt ? "Reading folder…" : actionLabel(requirement, plan, card)}
          </button>
        </div>
      )}

      {attempt && (
        <div className="alert-banner warn" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {attempt.status === "denied" && <div>twain wasn't allowed to read the folder.</div>}
          {attempt.status === "unreadable" && <div>twain couldn't read the folder ({attempt.error}). It may have moved.</div>}
          {shown && <RebindResult summary={rebindSummary(shown)} />}
          <div>
            Your finished samples are kept.{" "}
            {shown ? "Select the folder again to find the rest, or resume without them." : "Re-select the folder below."}
          </div>
          {shown && (
            <div>
              <button
                type="button"
                className="btn sm"
                disabled={busy}
                onClick={() => onContribute(skipUnbound(plan, card, unmet.kind))}
              >
                {skipLabel(unmet.samples.length, !othersLeft)}
              </button>
            </div>
          )}
        </div>
      )}

      {offerReselect && (
        <div
          className={`dropzone ${dragging ? "dragging" : ""}`}
          style={{ padding: 14 }}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => void drop(e)}
        >
          <div style={{ fontWeight: 550, fontSize: 13 }}>
            {actionLabel({ kind: "local-reselect", samples: unmet.samples }, plan, card)}
          </div>
          <div style={{ fontSize: 12, color: "var(--fg-2)", marginTop: 3 }}>
            Drop the folder here or choose it. Files are matched by name and size; samples already done don't need theirs.
          </div>
          <div className="dropzone-actions">
            <button type="button" className="btn primary sm" disabled={busy} onClick={() => void chooseFolder()}>
              <FolderOpen size={14} /> {working ? "Reading…" : "Re-select folder"}
            </button>
            <button type="button" className="btn sm" disabled={busy} onClick={() => filesInputRef.current?.click()}>
              <Upload size={14} /> Choose files
            </button>
          </div>
          <input
            ref={folderInputRef}
            type="file"
            multiple
            webkitdirectory=""
            style={{ display: "none" }}
            onChange={(e) => {
              if (e.target.files) reselect(Array.from(e.target.files));
              e.target.value = "";
            }}
          />
          <input
            ref={filesInputRef}
            type="file"
            multiple
            accept=".gz,.fastq,.fq"
            style={{ display: "none" }}
            onChange={(e) => {
              if (e.target.files) reselect(Array.from(e.target.files));
              e.target.value = "";
            }}
          />
        </div>
      )}
    </div>
  );
}
