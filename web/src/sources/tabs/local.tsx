import { useRef, useState } from "react";
import { FolderOpen, Upload } from "lucide-react";
import { isAbortError } from "../../lib/abort";
import { directoryPicker, readDirectory, type LocalFolderSelection } from "../../lib/localFolder";
import type { FastqSourceTab, FastqSourceTabProps } from "../sourceTab";

type HandleItem = DataTransferItem & { getAsFileSystemHandle?(): Promise<FileSystemHandle | null> };

/**
 * What a drop yields: a directory handle when the browser gives one for a single dropped folder
 * (Chrome, Edge), otherwise the files from walking the dropped entries.
 */
async function readDroppedFiles(dataTransfer: DataTransfer): Promise<File[] | LocalFolderSelection> {
  const items = Array.from(dataTransfer.items ?? []);
  // Both calls must happen synchronously inside the drop event; the items go dead after it.
  const handles = items.map((i) => (i as HandleItem).getAsFileSystemHandle?.());
  const entries = items
    .map((i) => i.webkitGetAsEntry?.())
    .filter((e): e is FileSystemEntry => Boolean(e));
  const looseFiles = Array.from(dataTransfer.files);

  if (handles.length === 1 && handles[0]) {
    const handle = await handles[0].catch(() => null);
    if (handle?.kind === "directory") return readDirectory(handle as FileSystemDirectoryHandle);
  }

  const files: File[] = [];
  async function walkEntry(entry: FileSystemEntry): Promise<void> {
    if (entry.isFile) {
      const f = await new Promise<File>((resolve, reject) =>
        (entry as FileSystemFileEntry).file(resolve, reject)
      );
      files.push(f);
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      let batch: FileSystemEntry[] = [];
      do {
        batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
          reader.readEntries(resolve, reject)
        );
        for (const child of batch) await walkEntry(child);
      } while (batch.length > 0);
    }
  }

  if (entries.length > 0) {
    for (const e of entries) await walkEntry(e);
    return files;
  }
  return looseFiles;
}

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
      if (Array.isArray(dropped)) stage(dropped);
      else stageFolder(dropped);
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
