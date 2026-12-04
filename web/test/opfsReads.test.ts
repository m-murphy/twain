import { afterEach, describe, expect, it, vi } from "vitest";
import { gzipString, readFileHandle, readRunOutputText } from "../src/storage/opfs";

/** A file handle whose sync access handle takes an exclusive lock, like Chrome / Safari. */
function lockingHandle(bytes: Uint8Array, opts: { getFileFails?: boolean } = {}) {
  let locked = false;
  const calls = { getFile: 0, sync: 0 };
  const handle = {
    kind: "file",
    async getFile() {
      calls.getFile++;
      if (opts.getFileFails) throw new Error("getFile unsupported");
      return new Blob([bytes as BlobPart]);
    },
    async createSyncAccessHandle() {
      calls.sync++;
      if (locked) throw new DOMException("locked", "NoModificationAllowedError");
      locked = true;
      await new Promise((r) => setTimeout(r, 5));
      return {
        getSize: () => bytes.byteLength,
        read: (buf: Uint8Array) => buf.set(bytes),
        close: () => {
          locked = false;
        },
      };
    },
  };
  return { handle: handle as unknown as FileSystemFileHandle, calls };
}

function stubOpfs(files: Record<string, FileSystemFileHandle>) {
  const dir: Record<string, unknown> = {
    async getDirectoryHandle() {
      return dir;
    },
    async getFileHandle(name: string) {
      const f = files[name];
      if (!f) throw new DOMException("missing", "NotFoundError");
      return f;
    },
  };
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => dir } });
}

afterEach(() => vi.unstubAllGlobals());

describe("lock-free OPFS reads", () => {
  it("reads concurrently through getFile() without taking the exclusive sync lock", async () => {
    const { gz } = await gzipString("sample\tgene\nS1\tcrt\n");
    const { handle, calls } = lockingHandle(gz);
    stubOpfs({ "aa_calls.tsv.gz": handle });
    const texts = await Promise.all(Array.from({ length: 4 }, () => readRunOutputText("run1", "aa_calls.tsv.gz")));
    expect(texts).toEqual(Array(4).fill("sample\tgene\nS1\tcrt\n"));
    expect(calls).toEqual({ getFile: 4, sync: 0 });
  });

  it("falls back to createSyncAccessHandle when getFile() fails", async () => {
    const bytes = new TextEncoder().encode("hello");
    const { handle, calls } = lockingHandle(bytes, { getFileFails: true });
    expect(new TextDecoder().decode(await readFileHandle(handle))).toBe("hello");
    expect(calls).toEqual({ getFile: 1, sync: 1 });
  });
});
