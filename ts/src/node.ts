/**
 * Node.js helpers for `teaparty-ts`: true `fs.readSync` chunked FASTQ streaming,
 * disk-backed `FsEvidenceStore` (mirroring browser OPFS), and automatic `.wasm` loading.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDirectRunner, initWasm } from "./direct.js";
import type { ChunkReader, EvidenceStore, TeapartyRunner } from "./types.js";

/** Loads `teaparty_wasm_bg.wasm` from disk and initializes the WASM module in Node.js. */
export async function initNodeWasm(): Promise<void> {
  const wasmBytes = await fsp.readFile(new URL("../wasm/teaparty_wasm_bg.wasm", import.meta.url));
  await initWasm(wasmBytes);
}

export interface FileChunkStats {
  chunks: number;
  bytes: number;
}

/**
 * Opens a local `.fastq` or `.fastq.gz` file as a synchronous streaming `ChunkReader`
 * backed by `fs.readSync` (never loads the entire FASTQ into RAM).
 */
export function openFastqChunkSource(filePath: string, stats?: FileChunkStats): ChunkReader {
  let fd: number | null = fs.openSync(filePath, "r");
  return {
    readChunk(offset: number, length: number): Uint8Array {
      if (fd === null) return new Uint8Array(0);
      const buf = Buffer.allocUnsafe(length);
      const n = fs.readSync(fd, buf, 0, length, offset);
      if (n > 0 && stats) {
        stats.chunks += 1;
        stats.bytes += n;
      }
      return n === 0 ? new Uint8Array(0) : new Uint8Array(buf.buffer, buf.byteOffset, n);
    },
    close(): void {
      if (fd !== null) {
        fs.closeSync(fd);
        fd = null;
      }
    },
  };
}

/** Disk-backed `EvidenceStore` for Node.js (mirrors browser OPFS scratch storage). */
export class FsEvidenceStore implements EvidenceStore {
  private dir: string | null;
  private readonly ownDir: boolean;

  constructor(dir?: string) {
    this.dir = dir ?? null;
    this.ownDir = dir === undefined;
  }

  private async ensureDir(): Promise<string> {
    if (!this.dir) {
      this.dir = await fsp.mkdtemp(path.join(os.tmpdir(), "teaparty-ts-"));
    } else {
      await fsp.mkdir(this.dir, { recursive: true });
    }
    return this.dir;
  }

  private static filename(sample: string): string {
    return `${encodeURIComponent(sample)}.tpe1`;
  }

  async write(sample: string, bytes: Uint8Array): Promise<void> {
    const dir = await this.ensureDir();
    await fsp.writeFile(path.join(dir, FsEvidenceStore.filename(sample)), bytes);
  }

  async read(sample: string): Promise<Uint8Array> {
    const dir = await this.ensureDir();
    const buf = await fsp.readFile(path.join(dir, FsEvidenceStore.filename(sample)));
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  async remove(sample: string): Promise<void> {
    if (!this.dir) return;
    await fsp.rm(path.join(this.dir, FsEvidenceStore.filename(sample)), { force: true });
  }

  async clear(): Promise<void> {
    if (!this.dir) return;
    if (this.ownDir) {
      await fsp.rm(this.dir, { recursive: true, force: true });
      this.dir = null;
    } else {
      const entries = await fsp.readdir(this.dir);
      await Promise.all(
        entries
          .filter((e) => e.endsWith(".tpe1"))
          .map((e) => fsp.rm(path.join(this.dir!, e), { force: true }))
      );
    }
  }
}

export interface NodeRunnerOptions {
  /** Scratch store for Pass-1 blobs. Defaults to a self-cleaning tempdir `FsEvidenceStore`. */
  store?: EvidenceStore;
}

/** Creates a Node.js `TeapartyRunner` pre-configured with local `.wasm` loading and disk scratch storage. */
export async function createNodeRunner(options: NodeRunnerOptions = {}): Promise<TeapartyRunner> {
  await initNodeWasm();
  return createDirectRunner({ store: options.store ?? new FsEvidenceStore() });
}
