/** OPFS storage helpers: streaming gzip, lock-free reads, and Pass-1 `.tpe1` evidence durability. */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  gunzipBytes,
  gunzipToString,
  gzipBytes,
  gzipString,
  inspectTwainStorage,
  readEvidenceBlob,
  readFileHandle,
  readRunOutputText,
  deleteRunTempDownloads,
  sweepOrphanedTwainStorage,
  tempSraWriter,
  verifyRunEvidence,
  writeEvidenceBlob,
} from "../src/storage/opfs";
import { memoryOpfs, type MemoryOpfsOptions } from "./fixtures/memoryOpfs";

afterEach(() => vi.unstubAllGlobals());

describe("OPFS streaming gzip helpers", () => {
  it("compresses and decompresses large text without backpressure stalls", async () => {
    // ~512 KB of TSV-like output: far above CompressionStream's internal buffer, so this
    // would deadlock if the writer awaited each write before the reader drained.
    const row = "Sample_001\tPf3D7_07_v3-403222-403470-1B\tACGTACGTACGTACGTACGTACGTACGT\t142\t0.985\t-42.1\tNA\n";
    const bigText = row.repeat(6_000);
    expect(bigText.length).toBeGreaterThan(450_000);

    const { rawBytes, gz } = await gzipString(bigText);
    expect(rawBytes).toBe(bigText.length);
    expect(gz.byteLength).toBeGreaterThan(100);
    expect(gz.byteLength).toBeLessThan(rawBytes / 10);
    expect(gz[0]).toBe(0x1f);
    expect(gz[1]).toBe(0x8b);

    const restored = await gunzipToString(gz);
    expect(restored).toBe(bigText);
  });

  it("respects byteOffset and byteLength on sliced Uint8Array views", async () => {
    const backing = new TextEncoder().encode("PREFIX_PAYLOAD_DATA_SUFFIX");
    const slice = backing.subarray(7, 19); // "PAYLOAD_DATA"
    const gz = await gzipBytes(slice);
    const out = await gunzipBytes(gz);
    expect(new TextDecoder().decode(out)).toBe("PAYLOAD_DATA");
  });

  it("returns uncompressed bytes unchanged in gunzipBytes", async () => {
    const plain = new TextEncoder().encode("not-gzipped-text");
    const out = await gunzipBytes(plain);
    expect(out).toEqual(plain);
  });
});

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

const EVIDENCE = "twain-pwa/runs/run_1/evidence";

function useOpfs(opts?: MemoryOpfsOptions) {
  const fs = memoryOpfs(opts);
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => fs.root } });
  return fs;
}

const bytes = (n: number, fill = 7) => new Uint8Array(n).fill(fill);

describe("writeEvidenceBlob", () => {
  it("returns the byte length written and leaves only the final .tpe1", async () => {
    const fs = useOpfs();
    const written = await writeEvidenceBlob("run_1", "S 1", bytes(300));
    expect(written).toBe(300);
    expect(fs.list(EVIDENCE)).toEqual(["S%201.tpe1"]);
    expect(await readEvidenceBlob("run_1", "S 1")).toEqual(bytes(300));
  });

  it("replaces evidence from an earlier attempt at the same sample", async () => {
    const fs = useOpfs();
    await writeEvidenceBlob("run_1", "S1", bytes(500, 1));
    await writeEvidenceBlob("run_1", "S1", bytes(200, 2));
    expect(fs.read(`${EVIDENCE}/S1.tpe1`)).toEqual(bytes(200, 2));
    expect(fs.list(EVIDENCE)).toEqual(["S1.tpe1"]);
  });

  it("a crash mid-write leaves no full-name .tpe1 when move() exists", async () => {
    const fs = useOpfs();
    fs.tearNextWrite("S1.tpe1.part");
    await expect(writeEvidenceBlob("run_1", "S1", bytes(400))).rejects.toThrow(/simulated crash/);
    expect(fs.list(EVIDENCE)).toEqual(["S1.tpe1.part"]);
  });

  it("writes the final name directly when move() is missing", async () => {
    const fs = useOpfs({ supportsMove: false });
    expect(await writeEvidenceBlob("run_1", "S1", bytes(64))).toBe(64);
    expect(fs.list(EVIDENCE)).toEqual(["S1.tpe1"]);
  });

  it("works on the main thread, where sync access handles don't exist", async () => {
    const fs = useOpfs({ supportsSyncAccess: false });
    expect(await writeEvidenceBlob("run_1", "S1", bytes(64))).toBe(64);
    expect(fs.read(`${EVIDENCE}/S1.tpe1`)).toEqual(bytes(64));
    expect(fs.list(EVIDENCE)).toEqual(["S1.tpe1"]);
  });
});

describe("verifyRunEvidence", () => {
  it("passes evidence whose files match their recorded byte lengths", async () => {
    useOpfs();
    const a = await writeEvidenceBlob("run_1", "A", bytes(10));
    const b = await writeEvidenceBlob("run_1", "B", bytes(20));
    expect(await verifyRunEvidence("run_1", { A: a, B: b })).toEqual([]);
  });

  it("flags samples whose file is missing or the wrong size", async () => {
    const fs = useOpfs();
    await writeEvidenceBlob("run_1", "ok", bytes(10));
    fs.put(`${EVIDENCE}/short.tpe1`, bytes(5)); // torn write without move()
    fs.put(`${EVIDENCE}/long.tpe1`, bytes(50));
    const bad = await verifyRunEvidence("run_1", { ok: 10, short: 10, long: 10, gone: 10 });
    expect(bad.sort()).toEqual(["gone", "long", "short"]);
  });

  it("flags a sample torn mid-write and deletes the leftover .part", async () => {
    const fs = useOpfs();
    await writeEvidenceBlob("run_1", "A", bytes(10));
    fs.tearNextWrite("B.tpe1.part");
    await writeEvidenceBlob("run_1", "B", bytes(10)).catch(() => {});
    fs.put(`${EVIDENCE}/C.tpe1.part`, bytes(3));
    expect(await verifyRunEvidence("run_1", { A: 10, B: 10 })).toEqual(["B"]);
    expect(fs.list(EVIDENCE)).toEqual(["A.tpe1"]);
  });

  it("flags every expected sample when the run has no evidence directory", async () => {
    useOpfs();
    expect(await verifyRunEvidence("run_x", { A: 1 })).toEqual(["A"]);
    expect(await verifyRunEvidence("run_x", {})).toEqual([]);
  });
});

describe("sweepOrphanedTwainStorage", () => {
  it("keeps run directories passed as extra known run IDs (checkpointed runs) and frees the rest", async () => {
    const fs = useOpfs();
    await writeEvidenceBlob("run_saved", "A", bytes(10));
    await writeEvidenceBlob("run_checkpointed", "A", bytes(20));
    await writeEvidenceBlob("run_orphan", "A", bytes(30));
    const freed = await sweepOrphanedTwainStorage(["run_saved"], [], ["run_checkpointed"]);
    expect(freed).toBe(30);
    expect(fs.list("twain-pwa/runs")).toEqual(["run_checkpointed", "run_saved"]);
  });

  it("keeps a run another tab started or saved after the sweep listed what it knows (asked again before removing)", async () => {
    const fs = useOpfs();
    await writeEvidenceBlob("run_saved_elsewhere", "A", bytes(10));
    await writeEvidenceBlob("run_orphan", "A", bytes(30));
    // The sweep's lists predate the other tab's save; the recheck sees it.
    const freed = await sweepOrphanedTwainStorage([], [], [], async () => ["run_saved_elsewhere"]);
    expect(freed).toBe(30);
    expect(fs.list("twain-pwa/runs")).toEqual(["run_saved_elsewhere"]);
  });
});

describe("inspectTwainStorage", () => {
  it("counts checkpointed runs as paused & interrupted, not orphaned", async () => {
    const fs = useOpfs();
    fs.put("twain-pwa/runs/run_saved/outputs/calls.tsv.gz", bytes(10));
    fs.put("twain-pwa/runs/run_saved/evidence/S1.tpe1", bytes(20));
    fs.put("twain-pwa/runs/run_cp/evidence/S1.tpe1", bytes(300));
    fs.put("twain-pwa/runs/run_cp/temp-fastq/S2_R1.fastq.gz", bytes(5));
    fs.put("twain-pwa/runs/run_gone/evidence/S1.tpe1", bytes(7));
    const info = await inspectTwainStorage(["run_saved"], [], ["run_cp"]);
    expect(info).toMatchObject({
      outputsBytes: 10,
      evidenceBytes: 20,
      checkpointBytes: 305,
      orphanedBytes: 7,
      twainTotalBytes: 342,
    });
  });
});

describe("temporary .sra downloads", () => {
  it("streams a run's .sra into runs/<runId>/temp-sra/ and deletes it", async () => {
    const fs = useOpfs();
    const writer = tempSraWriter("run_1", "S 1");
    const sink = await writer.open();
    await sink.write(bytes(3, 1));
    await sink.write(bytes(2, 2));
    const file = await sink.close();
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 1, 1, 2, 2]));
    expect(fs.list("twain-pwa/runs/run_1/temp-sra")).toEqual(["S%201.sra"]);
    await writer.delete();
    expect(fs.list("twain-pwa/runs/run_1/temp-sra")).toEqual([]);
    await expect(writer.delete()).resolves.toBeUndefined();
  });

  it("restarts the file at byte 0 when a retry reopens it", async () => {
    const fs = useOpfs();
    const writer = tempSraWriter("run_1", "S1");
    const first = await writer.open();
    await first.write(bytes(8, 9));
    await first.abort?.();
    const second = await writer.open();
    await second.write(bytes(2, 4));
    await second.close();
    expect(fs.read("twain-pwa/runs/run_1/temp-sra/S1.sra")).toEqual(new Uint8Array([4, 4]));
  });

  it("the run temp sweep deletes temp-sra/ next to temp-fastq/ and keeps the evidence", async () => {
    const fs = useOpfs();
    fs.put("twain-pwa/runs/run_1/temp-sra/S1.sra", bytes(5));
    fs.put("twain-pwa/runs/run_1/temp-fastq/S2_R1.fastq.gz", bytes(5));
    fs.put("twain-pwa/runs/run_1/evidence/S0.tpe1", bytes(5));
    await deleteRunTempDownloads("run_1");
    expect(fs.list("twain-pwa/runs/run_1")).toEqual(["evidence"]);
    await expect(deleteRunTempDownloads("run_missing")).resolves.toBeUndefined();
  });

  it("the orphan sweep frees a leftover .sra in a saved run's directory and in an orphaned one", async () => {
    const fs = useOpfs();
    fs.put("twain-pwa/runs/run_saved/evidence/S1.tpe1", bytes(10));
    fs.put("twain-pwa/runs/run_saved/temp-sra/S2.sra", bytes(40));
    fs.put("twain-pwa/runs/run_cp/temp-sra/S3.sra", bytes(50));
    fs.put("twain-pwa/runs/run_gone/temp-sra/S4.sra", bytes(60));
    const freed = await sweepOrphanedTwainStorage(["run_saved"], [], ["run_cp"]);
    expect(freed).toBe(100);
    expect(fs.list("twain-pwa/runs")).toEqual(["run_cp", "run_saved"]);
    expect(fs.list("twain-pwa/runs/run_saved")).toEqual(["evidence"]);
    // An in-progress (checkpointed) run's download is left alone.
    expect(fs.list("twain-pwa/runs/run_cp/temp-sra")).toEqual(["S3.sra"]);
  });

  it("the orphan sweep never touches the downloads of a saved run that is also in use", async () => {
    // A run saves its record before it lets go of its lease and checkpoint: it can be in both lists.
    const fs = useOpfs();
    fs.put("twain-pwa/runs/run_both/temp-sra/S1.sra", bytes(40));
    fs.put("twain-pwa/runs/run_both/temp-fastq/S2_R1.fastq.gz", bytes(5));
    expect(await sweepOrphanedTwainStorage(["run_both"], [], ["run_both"])).toBe(0);
    expect(fs.list("twain-pwa/runs/run_both")).toEqual(["temp-fastq", "temp-sra"]);
  });

  it("the storage panel counts a saved run's leftover downloads as orphaned scratch", async () => {
    const fs = useOpfs();
    fs.put("twain-pwa/runs/run_saved/evidence/S1.tpe1", bytes(10));
    fs.put("twain-pwa/runs/run_saved/temp-sra/S2.sra", bytes(40));
    fs.put("twain-pwa/runs/run_saved/temp-fastq/S3_R1.fastq.gz", bytes(2));
    fs.put("twain-pwa/runs/run_cp/temp-sra/S3.sra", bytes(50));
    const info = await inspectTwainStorage(["run_saved"], [], ["run_cp"]);
    expect(info).toMatchObject({ evidenceBytes: 10, checkpointBytes: 50, orphanedBytes: 42, twainTotalBytes: 102 });
  });
});
