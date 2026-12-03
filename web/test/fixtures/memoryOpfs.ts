/**
 * In-memory Origin Private File System for tests (Node has no `navigator.storage.getDirectory`).
 * Covers the subset `src/storage/opfs.ts` uses: directory/file handles, sync access handles,
 * writable streams, `removeEntry`, `values()` and, when enabled, `FileSystemFileHandle.move()`.
 */

export interface MemoryOpfsOptions {
  /** Expose `FileSystemFileHandle.move()` (Chrome 110+). Default true. */
  supportsMove?: boolean;
  /** Expose `createSyncAccessHandle()` (dedicated workers). Default true. */
  supportsSyncAccess?: boolean;
}

export interface MemoryOpfs {
  root: FileSystemDirectoryHandle;
  /** Makes the next write to a file with this name store half its bytes and throw, like a tab dying mid-write. */
  tearNextWrite(fileName: string): void;
  /** Bytes of the file at `path` (slash-separated, from the origin root), or undefined. */
  read(path: string): Uint8Array | undefined;
  /** Creates or replaces the file at `path`, making parent directories. */
  put(path: string, bytes: Uint8Array): void;
  /** Entry names directly under the directory at `path`, sorted; `[]` if it doesn't exist. */
  list(path: string): string[];
}

class MemFile {
  bytes = new Uint8Array(0);
  constructor(public name: string, public parent: MemDir) {}
}

class MemDir {
  entries = new Map<string, MemFile | MemDir>();
  constructor(public name: string) {}
}

function notFound(name: string): DOMException {
  return new DOMException(`${name} not found`, "NotFoundError");
}

export function memoryOpfs(opts: MemoryOpfsOptions = {}): MemoryOpfs {
  const supportsMove = opts.supportsMove ?? true;
  const supportsSync = opts.supportsSyncAccess ?? true;
  const torn = new Set<string>();
  const rootDir = new MemDir("");

  const writeAt = (file: MemFile, data: Uint8Array, at: number) => {
    let chunk = data;
    const tear = torn.delete(file.name);
    if (tear) chunk = data.subarray(0, Math.floor(data.byteLength / 2));
    const next = new Uint8Array(Math.max(file.bytes.byteLength, at + chunk.byteLength));
    next.set(file.bytes);
    next.set(chunk, at);
    file.bytes = next;
    if (tear) throw new Error(`simulated crash writing ${file.name}`);
    return chunk.byteLength;
  };

  const fileHandle = (file: MemFile): FileSystemFileHandle => {
    const h: Record<string, unknown> = {
      kind: "file",
      get name() {
        return file.name;
      },
      async getFile() {
        return new File([file.bytes.slice()], file.name);
      },
      async createWritable() {
        let buf = new Uint8Array(0);
        return {
          async write(data: BufferSource | Blob) {
            const bytes =
              data instanceof Blob
                ? new Uint8Array(await data.arrayBuffer())
                : new Uint8Array(ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data);
            const tmp = new MemFile(file.name, file.parent);
            tmp.bytes = buf;
            try {
              writeAt(tmp, bytes, buf.byteLength);
            } finally {
              buf = tmp.bytes;
            }
          },
          async close() {
            file.bytes = buf;
          },
          async abort() {},
        };
      },
    };
    if (supportsSync) {
      h.createSyncAccessHandle = async () => ({
        truncate(n: number) {
          file.bytes = file.bytes.slice(0, n);
        },
        write(view: Uint8Array, o?: { at?: number }) {
          return writeAt(file, new Uint8Array(view), o?.at ?? 0);
        },
        read(buf: Uint8Array, o?: { at?: number }) {
          const src = file.bytes.subarray(o?.at ?? 0, (o?.at ?? 0) + buf.byteLength);
          buf.set(src);
          return src.byteLength;
        },
        getSize: () => file.bytes.byteLength,
        flush() {},
        close() {},
      });
    }
    if (supportsMove) {
      h.move = async (newName: string) => {
        if (typeof newName !== "string") throw new TypeError("memoryOpfs: only move(newName) is supported");
        const dir = file.parent;
        if (dir.entries.get(file.name) !== file) throw notFound(file.name);
        dir.entries.delete(file.name);
        file.name = newName;
        dir.entries.set(newName, file);
      };
    }
    return h as unknown as FileSystemFileHandle;
  };

  const dirHandle = (dir: MemDir): FileSystemDirectoryHandle => {
    const h = {
      kind: "directory",
      name: dir.name,
      async getDirectoryHandle(name: string, o?: { create?: boolean }) {
        let e = dir.entries.get(name);
        if (!e) {
          if (!o?.create) throw notFound(name);
          e = new MemDir(name);
          dir.entries.set(name, e);
        }
        if (!(e instanceof MemDir)) throw new DOMException(name, "TypeMismatchError");
        return dirHandle(e);
      },
      async getFileHandle(name: string, o?: { create?: boolean }) {
        let e = dir.entries.get(name);
        if (!e) {
          if (!o?.create) throw notFound(name);
          e = new MemFile(name, dir);
          dir.entries.set(name, e);
        }
        if (!(e instanceof MemFile)) throw new DOMException(name, "TypeMismatchError");
        return fileHandle(e);
      },
      async removeEntry(name: string, o?: { recursive?: boolean }) {
        const e = dir.entries.get(name);
        if (!e) throw notFound(name);
        if (e instanceof MemDir && e.entries.size > 0 && !o?.recursive) {
          throw new DOMException(name, "InvalidModificationError");
        }
        dir.entries.delete(name);
      },
      async *values() {
        for (const e of [...dir.entries.values()]) yield e instanceof MemDir ? dirHandle(e) : fileHandle(e);
      },
    };
    return h as unknown as FileSystemDirectoryHandle;
  };

  const walk = (path: string, create: boolean): { dir: MemDir; leaf: string } | undefined => {
    const parts = path.split("/").filter(Boolean);
    const leaf = parts.pop() ?? "";
    let dir = rootDir;
    for (const p of parts) {
      let e = dir.entries.get(p);
      if (!e && create) {
        e = new MemDir(p);
        dir.entries.set(p, e);
      }
      if (!(e instanceof MemDir)) return undefined;
      dir = e;
    }
    return { dir, leaf };
  };

  return {
    root: dirHandle(rootDir),
    tearNextWrite: (name) => void torn.add(name),
    read(path) {
      const w = walk(path, false);
      const e = w?.dir.entries.get(w.leaf);
      return e instanceof MemFile ? e.bytes.slice() : undefined;
    },
    put(path, bytes) {
      const w = walk(path, true)!;
      const f = new MemFile(w.leaf, w.dir);
      f.bytes = bytes.slice();
      w.dir.entries.set(w.leaf, f);
    },
    list(path) {
      const parts = path.split("/").filter(Boolean);
      let dir: MemDir | undefined = rootDir;
      for (const p of parts) {
        const e: MemFile | MemDir | undefined = dir.entries.get(p);
        dir = e instanceof MemDir ? e : undefined;
        if (!dir) return [];
      }
      return [...dir.entries.keys()].sort();
    },
  };
}
