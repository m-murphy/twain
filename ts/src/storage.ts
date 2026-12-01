import type { EvidenceStore } from "./types.js";

/** In-memory `EvidenceStore` (ideal for small plates, unit tests, and Node without tempfiles). */
export class MemoryEvidenceStore implements EvidenceStore {
  private readonly map = new Map<string, Uint8Array>();

  async write(sample: string, bytes: Uint8Array): Promise<void> {
    this.map.set(sample, bytes);
  }

  async read(sample: string): Promise<Uint8Array> {
    const bytes = this.map.get(sample);
    if (!bytes) {
      throw new Error(`No Pass-1 evidence found in MemoryEvidenceStore for sample '${sample}'`);
    }
    return bytes;
  }

  async remove(sample: string): Promise<void> {
    this.map.delete(sample);
  }

  async clear(): Promise<void> {
    this.map.clear();
  }
}

/**
 * Browser OPFS (`Origin Private File System`) `EvidenceStore` for large local-first plates.
 * Uses synchronous `createSyncAccessHandle()` when running inside a Web Worker, falling back
 * to async `createWritable()` / `getFile()` on the main thread.
 */
export class OpfsEvidenceStore implements EvidenceStore {
  private readonly namespace: string;

  constructor(namespace = "teaparty-ts") {
    this.namespace = namespace;
  }

  private async dir(): Promise<FileSystemDirectoryHandle> {
    if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) {
      throw new Error("Origin Private File System (navigator.storage.getDirectory) is unavailable");
    }
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(this.namespace, { create: true });
  }

  private static filename(sample: string): string {
    return `${encodeURIComponent(sample)}.tpe1`;
  }

  async write(sample: string, bytes: Uint8Array): Promise<void> {
    const d = await this.dir();
    const handle = await d.getFileHandle(OpfsEvidenceStore.filename(sample), { create: true });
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

  async read(sample: string): Promise<Uint8Array> {
    const d = await this.dir();
    const handle = await d.getFileHandle(OpfsEvidenceStore.filename(sample));
    if (typeof handle.createSyncAccessHandle === "function") {
      const sync = await handle.createSyncAccessHandle();
      try {
        const buf = new Uint8Array(sync.getSize());
        sync.read(buf, { at: 0 });
        return buf;
      } finally {
        sync.close();
      }
    }
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
  }

  async remove(sample: string): Promise<void> {
    const d = await this.dir();
    try {
      await d.removeEntry(OpfsEvidenceStore.filename(sample));
    } catch {
      // ignore missing entry
    }
  }

  async clear(): Promise<void> {
    if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return;
    const root = await navigator.storage.getDirectory();
    try {
      await root.removeEntry(this.namespace, { recursive: true });
    } catch {
      // ignore missing directory
    }
  }
}
