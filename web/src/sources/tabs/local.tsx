import { useRef, useState } from "react";
import { FolderOpen, Upload } from "lucide-react";
import type { FastqSourceTab, FastqSourceTabProps } from "../sourceTab";

async function readDroppedFiles(dataTransfer: DataTransfer): Promise<File[]> {
  const items = Array.from(dataTransfer.items ?? []);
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

  const entries = items
    .map((i) => i.webkitGetAsEntry?.())
    .filter((e): e is FileSystemEntry => Boolean(e));

  if (entries.length > 0) {
    for (const e of entries) await walkEntry(e);
    return files;
  }
  return Array.from(dataTransfer.files);
}

function LocalFilesSourceTab({ onStage, onError }: FastqSourceTabProps) {
  const folderInputRef = useRef<HTMLInputElement>(null);
  const filesInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  const stage = (files: File[]) => onStage({ files, sourceLabel: "Local" });

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    try {
      stage(await readDroppedFiles(e.dataTransfer));
    } catch (err) {
      onError(err instanceof Error ? err.message : "Failed to read dropped files.");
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
        <button type="button" className="btn" onClick={() => folderInputRef.current?.click()}>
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
