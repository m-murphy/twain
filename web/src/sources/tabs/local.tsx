import { useRef, useState } from "react";
import { FolderOpen, Upload } from "lucide-react";
import { isAbortError } from "../../lib/abort";
import { directoryPicker, readDirectory, readDroppedFiles, type LocalFolderSelection } from "../../lib/localFolder";
import type { FastqSourceTab, FastqSourceTabProps } from "../sourceTab";

function LocalFilesSourceTab({ onStage, onError }: FastqSourceTabProps) {
  const folderInputRef = useRef<HTMLInputElement>(null);
  const filesInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  const stage = (files: File[]) => onStage({ files, sourceLabel: "Local" });
  const stageFolder = (folder: LocalFolderSelection) =>
    onStage({
      files: folder.files,
      sourceLabel: "Local",
      directoryHandle: folder.handle,
      relativePaths: folder.relativePaths,
    });

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    try {
      const dropped = await readDroppedFiles(e.dataTransfer);
      if (dropped.kind === "folder") stageFolder(dropped);
      else stage(dropped.files);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Failed to read dropped files.");
    }
  };

  const chooseFolder = async () => {
    const pick = directoryPicker();
    if (!pick) {
      folderInputRef.current?.click();
      return;
    }
    try {
      stageFolder(await readDirectory(await pick({ mode: "read" })));
    } catch (err) {
      if (isAbortError(err)) return; // The user closed the picker.
      onError(err instanceof Error ? err.message : "Failed to read the folder.");
    }
  };

  return (
    <div
      className={`dropzone ${dragging ? "dragging" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
    >
      <div style={{ fontWeight: 550, fontSize: 14 }}>
        Drop a FASTQ folder or select paired R1 / R2 files
      </div>
      <div style={{ fontSize: 12.5, color: "var(--fg-2)", marginTop: 3 }}>
        Matches <code>*_R1*.fastq.gz</code> &amp; <code>*_R2*.fastq.gz</code> automatically — streamed in chunks
      </div>

      <div className="dropzone-actions">
        <button type="button" className="btn" onClick={() => void chooseFolder()}>
          <FolderOpen size={14} /> Choose Folder
        </button>
        <button type="button" className="btn" onClick={() => filesInputRef.current?.click()}>
          <Upload size={14} /> Choose Files
        </button>
      </div>

      <input
        ref={folderInputRef}
        type="file"
        multiple
        webkitdirectory=""
        style={{ display: "none" }}
        onChange={(e) => e.target.files && stage(Array.from(e.target.files))}
      />
      <input
        ref={filesInputRef}
        type="file"
        multiple
        accept=".gz,.fastq,.fq"
        style={{ display: "none" }}
        onChange={(e) => e.target.files && stage(Array.from(e.target.files))}
      />
    </div>
  );
}

const tab: FastqSourceTab = {
  id: "local",
  label: "Local Files",
  icon: FolderOpen,
  order: 10,
  available: () => true,
  component: LocalFilesSourceTab,
};

export default tab;
