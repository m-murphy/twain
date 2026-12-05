import type { RunBundleReader } from "../lib/export/bundle";
import type { TempFileSink, TempFileWriter } from "../lib/remote/fetchPipeline";
const ROOT_DIR = "twain-pwa";

function toBlobPart(input: Uint8Array): BlobPart {
  if (input.buffer instanceof ArrayBuffer) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return input.slice();
}

export async function gzipBytes(input: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === "undefined") return input;
  const stream = new Blob([toBlobPart(input)]).stream().pipeThrough(new CompressionStream("gzip"));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

export async function gunzipBytes(input: Uint8Array): Promise<Uint8Array> {
  // Check gzip magic bytes 0x1f 0x8b
  if (input.length < 2 || input[0] !== 0x1f || input[1] !== 0x8b) return input;
  if (typeof DecompressionStream === "undefined") return input;
  const stream = new Blob([toBlobPart(input)]).stream().pipeThrough(new DecompressionStream("gzip"));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

export async function gzipString(text: string): Promise<{ rawBytes: number; gz: Uint8Array }> {
  const blob = new Blob([text]);
  const rawBytes = blob.size;
  if (typeof CompressionStream === "undefined") {
    return { rawBytes, gz: new Uint8Array(await blob.arrayBuffer()) };
  }
  const stream = blob.stream().pipeThrough(new CompressionStream("gzip"));
  const buf = await new Response(stream).arrayBuffer();
  return { rawBytes, gz: new Uint8Array(buf) };
}

export async function gunzipToString(gz: Uint8Array): Promise<string> {
  const raw = await gunzipBytes(gz);
  return new TextDecoder().decode(raw);
}

async function getDir(segments: string[], create: boolean): Promise<FileSystemDirectoryHandle> {
  if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) {
    throw new Error("Origin Private File System (OPFS) is unavailable in this browser context.");
  }
  let dir = await navigator.storage.getDirectory();
  for (const seg of [ROOT_DIR, ...segments]) {
    dir = await dir.getDirectoryHandle(seg, { create });
  }
  return dir;
}

async function writeFileHandle(handle: FileSystemFileHandle, bytes: Uint8Array): Promise<void> {
  const view = new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);
  if (typeof handle.createSyncAccessHandle === "function") {
    const sync = await handle.createSyncAccessHandle();
    try {
      sync.truncate(0);
      sync.write(view, { at: 0 });
      sync.flush();
    } finally {
      sync.close();
    }
    return;
  }
  const writable = await handle.createWritable();
  await writable.write(view);
  await writable.close();
}

/**
 * Reads a whole OPFS file. Prefers lock-free `getFile().arrayBuffer()`: `createSyncAccessHandle()`
 * takes an exclusive lock, so two concurrent reads of one file throw `NoModificationAllowedError`
 * in Chrome and Safari. Falls back to a sync access handle only when `getFile()` fails.
 */
export async function readFileHandle(handle: FileSystemFileHandle): Promise<Uint8Array> {
  try {
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch (err) {
    if (typeof handle.createSyncAccessHandle !== "function") throw err;
    const sync = await handle.createSyncAccessHandle();
    try {
      const buf = new Uint8Array(sync.getSize());
      sync.read(buf, { at: 0 });
      return buf;
    } finally {
      sync.close();
    }
  }
}

export function safeFileKey(name: string): string {
  return encodeURIComponent(name);
}

const EVIDENCE_SUFFIX = ".tpe1";
const PART_SUFFIX = ".part";

/** `FileSystemFileHandle.move(newName)`, which TypeScript's DOM lib doesn't declare yet. */
type MovableFileHandle = FileSystemFileHandle & { move?: (newName: string) => Promise<void> };

/**
 * Writes one sample's Pass-1 evidence and returns its byte length. Where the browser has
 * `FileSystemFileHandle.move()`, the bytes go to `<sample>.tpe1.part` first (flushed and closed)
 * and are then renamed, so a crash mid-write never leaves a short file under the final name.
 * Elsewhere the final name is written directly; `verifyRunEvidence` catches a torn write there.
 */
export async function writeEvidenceBlob(runId: string, sample: string, bytes: Uint8Array): Promise<number> {
  const dir = await getDir(["runs", runId, "evidence"], true);
  const finalName = `${safeFileKey(sample)}${EVIDENCE_SUFFIX}`;
  const partName = `${finalName}${PART_SUFFIX}`;
  const part = (await dir.getFileHandle(partName, { create: true })) as MovableFileHandle;
  if (typeof part.move === "function") {
    await writeFileHandle(part, bytes);
    await dir.removeEntry(finalName).catch(() => {});
    await part.move(finalName);
  } else {
    await dir.removeEntry(partName).catch(() => {});
    await writeFileHandle(await dir.getFileHandle(finalName, { create: true }), bytes);
  }
  return bytes.byteLength;
}

/**
 * Checks a run's evidence against the byte lengths recorded when each sample finished. Returns
 * the samples whose `.tpe1` is missing or the wrong size (they need Pass 1 again), and deletes
 * any leftover `.part` files from writes that never finished.
 */
export async function verifyRunEvidence(runId: string, expected: Record<string, number>): Promise<string[]> {
  let dir: FileSystemDirectoryHandle | null = null;
  try {
    dir = await getDir(["runs", runId, "evidence"], false);
  } catch {
    // no evidence directory: every expected sample is missing
  }
  if (!dir) return Object.keys(expected);

  const sizes = new Map<string, number>();
  const parts: string[] = [];
  // @ts-expect-error FileSystemDirectoryHandle.values() is standard in modern browsers
  for await (const entry of dir.values() as AsyncIterable<FileSystemHandle>) {
    if (entry.kind !== "file") continue;
    if (entry.name.endsWith(PART_SUFFIX)) {
      parts.push(entry.name);
    } else if (entry.name.endsWith(EVIDENCE_SUFFIX)) {
      const f = await (entry as FileSystemFileHandle).getFile().catch(() => null);
      if (f) sizes.set(entry.name, f.size);
    }
  }
  for (const name of parts) await dir.removeEntry(name).catch(() => {});

  return Object.entries(expected)
    .filter(([sample, len]) => sizes.get(`${safeFileKey(sample)}${EVIDENCE_SUFFIX}`) !== len)
    .map(([sample]) => sample);
}

export async function readEvidenceBlob(runId: string, sample: string): Promise<Uint8Array> {
  const dir = await getDir(["runs", runId, "evidence"], false);
  const handle = await dir.getFileHandle(`${safeFileKey(sample)}.tpe1`);
  return readFileHandle(handle);
}

export async function ensureRunOutputsDir(runId: string): Promise<void> {
  await getDir(["runs", runId, "outputs"], true);
}

export async function writeRunOutputText(
  runId: string,
  fileName: string,
  text: string
): Promise<{ opfsKey: string; rawBytes: number; compressedBytes: number }> {
  const { rawBytes, gz } = await gzipString(text);
  const dir = await getDir(["runs", runId, "outputs"], true);
  const opfsKey = `${safeFileKey(fileName)}.gz`;
  const handle = await dir.getFileHandle(opfsKey, { create: true });
  await writeFileHandle(handle, gz);
  return { opfsKey, rawBytes, compressedBytes: gz.byteLength };
}

export async function readRunOutputText(runId: string, opfsKey: string): Promise<string> {
  const dir = await getDir(["runs", runId, "outputs"], false);
  const handle = await dir.getFileHandle(opfsKey);
  const gz = await readFileHandle(handle);
  return gunzipToString(gz);
}

export async function readRunOutputBytes(runId: string, opfsKey: string): Promise<Uint8Array> {
  const dir = await getDir(["runs", runId, "outputs"], false);
  const handle = await dir.getFileHandle(opfsKey);
  const gz = await readFileHandle(handle);
  return gunzipBytes(gz);
}

export async function writePriorSnapshot(contentHash: string, text: string): Promise<{ compressedBytes: number }> {
  const { gz } = await gzipString(text);
  const dir = await getDir(["priors"], true);
  const handle = await dir.getFileHandle(`${contentHash}.tsv.gz`, { create: true });
  await writeFileHandle(handle, gz);
  return { compressedBytes: gz.byteLength };
}

export async function readPriorSnapshotText(contentHash: string): Promise<string> {
  const dir = await getDir(["priors"], false);
  const handle = await dir.getFileHandle(`${contentHash}.tsv.gz`);
  const gz = await readFileHandle(handle);
  return gunzipToString(gz);
}

export async function deletePriorSnapshot(contentHash: string): Promise<void> {
  try {
    const dir = await getDir(["priors"], false);
    await dir.removeEntry(`${contentHash}.tsv.gz`);
  } catch {
    // already absent
  }
}

export async function deleteRunEvidence(runId: string): Promise<void> {
  try {
    const dir = await getDir(["runs", runId], false);
    await dir.removeEntry("evidence", { recursive: true });
  } catch {
    // already absent
  }
}

export async function deleteRunFiles(runId: string): Promise<void> {
  try {
    const dir = await getDir(["runs"], false);
    await dir.removeEntry(runId, { recursive: true });
  } catch {
    // already absent
  }
}

export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.storage?.persist) return false;
  try {
    const already = await navigator.storage.persisted?.();
    if (already) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export interface TwainStorageBreakdown {
  outputsBytes: number;
  evidenceBytes: number;
  priorsBytes: number;
  /** Whole run directories of paused and interrupted (checkpointed, unsaved) runs. */
  checkpointBytes: number;
  orphanedBytes: number;
  twainTotalBytes: number;
  originUsageBytes: number;
  quotaBytes: number;
  persisted: boolean;
}

async function sumDirectoryBytes(dir: FileSystemDirectoryHandle): Promise<number> {
  let total = 0;
  // @ts-expect-error FileSystemDirectoryHandle.values() is standard in modern browsers
  for await (const handle of dir.values() as AsyncIterable<FileSystemHandle>) {
    if (handle.kind === "file") {
      try {
        const f = await (handle as FileSystemFileHandle).getFile();
        total += f.size;
      } catch {
        // ignore transient locked file
      }
    } else if (handle.kind === "directory") {
      total += await sumDirectoryBytes(handle as FileSystemDirectoryHandle);
    }
  }
  return total;
}

/**
 * Measures ONLY `twain-pwa/` OPFS storage (split into outputs, Pass-1 evidence, checkpointed runs,
 * prior DBs, and orphaned scratch from crashed/cancelled runs), alongside the browser origin estimate.
 */
export async function inspectTwainStorage(
  knownRunIds: string[],
  knownPriorHashes: string[],
  checkpointRunIds: string[] = []
): Promise<TwainStorageBreakdown> {
  const base = await getStorageInfo();
  const knownRuns = new Set(knownRunIds);
  const checkpointRuns = new Set(checkpointRunIds);
  const knownPriors = new Set(knownPriorHashes.map((h) => `${h}.tsv.gz`));

  let outputsBytes = 0;
  let evidenceBytes = 0;
  let priorsBytes = 0;
  let checkpointBytes = 0;
  let orphanedBytes = 0;

  try {
    const root = await getDir([], false);
    try {
      const runsDir = await root.getDirectoryHandle("runs", { create: false });
      // @ts-expect-error values() async iterator
      for await (const entry of runsDir.values() as AsyncIterable<FileSystemHandle>) {
        if (entry.kind !== "directory") {
          const f = await (entry as FileSystemFileHandle).getFile().catch(() => null);
          orphanedBytes += f?.size ?? 0;
          continue;
        }
        const runDir = entry as FileSystemDirectoryHandle;
        if (!knownRuns.has(runDir.name) && checkpointRuns.has(runDir.name)) {
          checkpointBytes += await sumDirectoryBytes(runDir);
          continue;
        }
        if (!knownRuns.has(runDir.name)) {
          orphanedBytes += await sumDirectoryBytes(runDir);
          continue;
        }
        try {
          const outDir = await runDir.getDirectoryHandle("outputs", { create: false });
          outputsBytes += await sumDirectoryBytes(outDir);
        } catch {
          // none
        }
        try {
          const evDir = await runDir.getDirectoryHandle("evidence", { create: false });
          evidenceBytes += await sumDirectoryBytes(evDir);
        } catch {
          // none
        }
        // A saved run downloads nothing: any temp download left in it is scratch from a crash.
        for (const name of RUN_TEMP_DIRS) {
          try {
            orphanedBytes += await sumDirectoryBytes(await runDir.getDirectoryHandle(name, { create: false }));
          } catch {
            // none
          }
        }
      }
    } catch {
      // no runs dir yet
    }

    try {
      const priorsDir = await root.getDirectoryHandle("priors", { create: false });
      // @ts-expect-error values() async iterator
      for await (const entry of priorsDir.values() as AsyncIterable<FileSystemHandle>) {
        if (entry.kind !== "file") continue;
        const f = await (entry as FileSystemFileHandle).getFile().catch(() => null);
        const sz = f?.size ?? 0;
        if (knownPriors.has(entry.name)) {
          priorsBytes += sz;
        } else {
          orphanedBytes += sz;
        }
      }
    } catch {
      // no priors dir yet
    }
  } catch {
    // twain-pwa root doesn't exist yet -> 0 bytes
  }

  const twainTotalBytes = outputsBytes + evidenceBytes + priorsBytes + checkpointBytes + orphanedBytes;
  return {
    outputsBytes,
    evidenceBytes,
    priorsBytes,
    checkpointBytes,
    orphanedBytes,
    twainTotalBytes,
    originUsageBytes: base.usageBytes,
    quotaBytes: base.quotaBytes,
    persisted: base.persisted,
  };
}

/**
 * Removes entries under `twain-pwa/runs/` and `twain-pwa/priors/` not referenced by IndexedDB.
 * `extraKnownRunIds` keeps run directories that have no saved run record yet (checkpointed runs).
 * `stillInUse`, when given, is asked once more after the directories are listed and before any is
 * removed, so a run another tab started (or saved) meanwhile is kept.
 */
export async function sweepOrphanedTwainStorage(
  knownRunIds: string[],
  knownPriorHashes: string[],
  extraKnownRunIds: string[] = [],
  stillInUse?: () => Promise<Iterable<string>>
): Promise<number> {
  const knownRuns = new Set([...knownRunIds, ...extraKnownRunIds]);
  const knownPriors = new Set(knownPriorHashes.map((h) => `${h}.tsv.gz`));
  let freed = 0;

  try {
    const root = await getDir([], false);
    try {
      const runsDir = await root.getDirectoryHandle("runs", { create: false });
      // Saved runs keep no temp downloads: a run downloads only under its lease and checkpoint
      // (`extraKnownRunIds`, read before the saved IDs), and no job downloads into a saved run's ID,
      // so a saved run that isn't also in use can't be downloading.
      const extra = new Set(extraKnownRunIds);
      for (const runId of knownRunIds) {
        if (extra.has(runId)) continue;
        const runDir = await runsDir.getDirectoryHandle(runId, { create: false }).catch(() => null);
        if (!runDir) continue;
        for (const name of RUN_TEMP_DIRS) {
          const tempDir = await runDir.getDirectoryHandle(name, { create: false }).catch(() => null);
          if (!tempDir) continue;
          const bytes = await sumDirectoryBytes(tempDir);
          await runDir.removeEntry(name, { recursive: true });
          freed += bytes;
        }
      }
      const toRemove: Array<{ name: string; bytes: number; dir: boolean }> = [];
      // @ts-expect-error values() async iterator
      for await (const entry of runsDir.values() as AsyncIterable<FileSystemHandle>) {
        if (entry.kind === "directory" && !knownRuns.has(entry.name)) {
          toRemove.push({ name: entry.name, bytes: await sumDirectoryBytes(entry as FileSystemDirectoryHandle), dir: true });
        } else if (entry.kind === "file") {
          const f = await (entry as FileSystemFileHandle).getFile().catch(() => null);
          toRemove.push({ name: entry.name, bytes: f?.size ?? 0, dir: false });
        }
      }
      const keep = new Set(stillInUse ? await stillInUse() : []);
      for (const { name, bytes, dir } of toRemove) {
        if (dir && keep.has(name)) continue;
        await runsDir.removeEntry(name, { recursive: true });
        freed += bytes;
      }
    } catch {
      // no runs dir
    }

    try {
      const priorsDir = await root.getDirectoryHandle("priors", { create: false });
      const toRemove: string[] = [];
      // @ts-expect-error values() async iterator
      for await (const entry of priorsDir.values() as AsyncIterable<FileSystemHandle>) {
        if (entry.kind === "file" && !knownPriors.has(entry.name)) {
          const f = await (entry as FileSystemFileHandle).getFile().catch(() => null);
          freed += f?.size ?? 0;
          toRemove.push(entry.name);
        }
      }
      for (const name of toRemove) {
        await priorsDir.removeEntry(name);
      }
    } catch {
      // no priors dir
    }
  } catch {
    // nothing to sweep
  }
  return freed;
}

/** Run subdirectories holding in-flight downloads; never reused, so any sweep may delete them. */
export const RUN_TEMP_DIRS = ["temp-fastq", "temp-sra"] as const;
type RunTempDir = (typeof RUN_TEMP_DIRS)[number];

/**
 * One temporary download file under `runs/<runId>/<tempDir>/`, used by the remote fetch pipeline to
 * stream a download to disk without holding it in RAM. `open()` truncates and (re)starts the file;
 * `close()` returns a disk-backed `File` the worker reads back with `FileReaderSync`.
 */
function tempDownloadWriter(runId: string, tempDir: RunTempDir, fileName: string): TempFileWriter {
  return {
    async open() {
      const dir = await getDir(["runs", runId, tempDir], true);
      const handle = await dir.getFileHandle(fileName, { create: true });
      if (typeof handle.createSyncAccessHandle === "function") {
        const sync = await handle.createSyncAccessHandle();
        sync.truncate(0);
        let offset = 0;
        let open = true;
        return {
          write(chunk) {
            const view = new Uint8Array(chunk.buffer as ArrayBuffer, chunk.byteOffset, chunk.byteLength);
            sync.write(view, { at: offset });
            offset += chunk.byteLength;
          },
          async close() {
            if (open) {
              open = false;
              sync.flush();
              sync.close();
            }
            return handle.getFile();
          },
          abort() {
            if (open) {
              open = false;
              sync.close();
            }
          },
        } satisfies TempFileSink;
      }
      const writable = await handle.createWritable();
      return {
        async write(chunk) {
          await writable.write(toBlobPart(chunk));
        },
        async close() {
          await writable.close();
          return handle.getFile();
        },
        async abort() {
          await writable.abort().catch(() => {});
        },
      };
    },
    async delete() {
      try {
        const dir = await getDir(["runs", runId, tempDir], false);
        await dir.removeEntry(fileName);
      } catch {
        // already removed
      }
    },
  };
}

/** The temp-FASTQ slot for one mate: `runs/<runId>/temp-fastq/<sample>_R<mate>.fastq.gz`. */
export function tempFastqWriter(runId: string, sample: string, mate: 1 | 2): TempFileWriter {
  return tempDownloadWriter(runId, "temp-fastq", `${safeFileKey(sample)}_R${mate}.fastq.gz`);
}

/** The temp slot for one sample's AWS ODP `.sra`: `runs/<runId>/temp-sra/<sample>.sra`. */
export function tempSraWriter(runId: string, sample: string): TempFileWriter {
  return tempDownloadWriter(runId, "temp-sra", `${safeFileKey(sample)}.sra`);
}

export async function deleteTempFastq(runId: string, sample: string, mate: 1 | 2): Promise<void> {
  await tempFastqWriter(runId, sample, mate).delete();
}

/** Names of the run directories under `runs/` (saved, checkpointed or orphaned). */
export async function listRunDirIds(): Promise<string[]> {
  const ids: string[] = [];
  try {
    const runsDir = await getDir(["runs"], false);
    // @ts-expect-error values() async iterator
    for await (const entry of runsDir.values() as AsyncIterable<FileSystemHandle>) {
      if (entry.kind === "directory") ids.push(entry.name);
    }
  } catch {
    // no runs yet
  }
  return ids;
}

/** Deletes a run's in-flight downloads (`temp-fastq/` and `temp-sra/`), keeping its evidence and outputs. */
export async function deleteRunTempDownloads(runId: string): Promise<void> {
  let runDir: FileSystemDirectoryHandle;
  try {
    runDir = await getDir(["runs", runId], false);
  } catch {
    return; // no run directory
  }
  for (const name of RUN_TEMP_DIRS) await runDir.removeEntry(name, { recursive: true }).catch(() => {});
}

/** Deletes the entire `twain-pwa/` OPFS directory (does not touch other apps on the origin). */
export async function clearAllTwainOpfs(): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return;
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(ROOT_DIR, { recursive: true });
  } catch {
    // already absent
  }
}

export async function getStorageInfo(): Promise<{
  usageBytes: number;
  quotaBytes: number;
  persisted: boolean;
}> {
  if (typeof navigator === "undefined" || !navigator.storage?.estimate) {
    return { usageBytes: 0, quotaBytes: 0, persisted: false };
  }
  const [est, persisted] = await Promise.all([
    navigator.storage.estimate().catch(() => ({ usage: 0, quota: 0 })),
    navigator.storage.persisted?.().catch(() => false) ?? Promise.resolve(false),
  ]);
  return {
    usageBytes: est.usage ?? 0,
    quotaBytes: est.quota ?? 0,
    persisted: Boolean(persisted),
  };
}

/** Reads a run's saved outputs and evidence cache for the run export bundle builder. */
export function opfsRunBundleReader(runId: string): RunBundleReader {
  return {
    readOutput: (opfsKey) => readRunOutputBytes(runId, opfsKey),
    readEvidence: (sample) => readEvidenceBlob(runId, sample),
  };
}
