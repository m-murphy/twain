import { afterEach, describe, expect, it, vi } from "vitest";
import { directoryPicker, readDirectory, readDroppedFiles, rebindFromDirectoryHandle } from "../src/lib/localFolder";
import { newRunCheckpoint, type NewRunCheckpoint } from "../src/lib/runCheckpoint";
import { DEFAULT_RUN_OPTIONS, type MatchedFastqPair } from "../src/types";
import { memoryFolder } from "./fixtures/memoryFolder";

const fastq = (name: string, size: number) => new File([new Uint8Array(size)], name, { lastModified: 5 });

describe("readDirectory", () => {
  it("walks the folder recursively and records each file's path under the folder's name", async () => {
    const r1 = fastq("A_R1.fastq.gz", 3);
    const r2 = fastq("A_R2.fastq.gz", 4);
    const folder = memoryFolder("run1", { "lane1/A_R1.fastq.gz": r1, "lane1/A_R2.fastq.gz": r2, "notes.txt": fastq("notes.txt", 1) });
    const read = await readDirectory(folder.handle);
    expect(read.handle).toBe(folder.handle);
    expect(read.files).toHaveLength(3);
    expect(read.relativePaths.get(r1)).toBe("run1/lane1/A_R1.fastq.gz");
    expect(read.relativePaths.get(r2)).toBe("run1/lane1/A_R2.fastq.gz");
  });
});

describe("rebindFromDirectoryHandle", () => {
  /** A checkpoint staged from `folder` with A done and B, C remaining. */
  async function staged(folderFiles: Record<string, File>) {
    const folder = memoryFolder("run1", folderFiles);
    const { relativePaths } = await readDirectory(folder.handle);
    const pathOf = (f: File) => relativePaths.get(f);
    const byName = (n: string) => [...relativePaths.keys()].find((f) => f.name === n)!;
    const pair = (s: string): MatchedFastqPair => ({
      sample: s,
      r1: byName(`${s}_R1.fastq.gz`),
      r2: byName(`${s}_R2.fastq.gz`),
      totalBytes: 0,
      detectedRole: "sample",
    });
    const cp: NewRunCheckpoint = {
      ...newRunCheckpoint({
        runId: "r",
        runName: "r",
        status: "active",
        queueOrder: 1,
        now: 1,
        pairs: ["A", "B", "C"].map(pair),
        panel: { id: "p", label: "P", pools: [], targetCount: 1, isCustom: false },
        prior: null,
        options: DEFAULT_RUN_OPTIONS,
        sampleMeta: {},
        relativePathOf: pathOf,
      }),
      completed: { A: { demux: {} as never, evidenceByteLength: 1 } },
    };
    return { folder, cp };
  }

  const contents = () => ({
    "A_R1.fastq.gz": fastq("A_R1.fastq.gz", 1),
    "A_R2.fastq.gz": fastq("A_R2.fastq.gz", 2),
    "B/B_R1.fastq.gz": fastq("B_R1.fastq.gz", 3),
    "B/B_R2.fastq.gz": fastq("B_R2.fastq.gz", 4),
    "C_R1.fastq.gz": fastq("C_R1.fastq.gz", 5),
    "C_R2.fastq.gz": fastq("C_R2.fastq.gz", 6),
  });

  it("asks for read permission once, walks the folder and binds the remaining samples", async () => {
    const { folder, cp } = await staged(contents());
    // After a reload the browser forgets the grant: the walk sees fresh File objects.
    const fresh = new Map([...folder.files].map(([p, f]) => [p, new File([new Uint8Array(f.size)], f.name)]));
    folder.files = fresh;
    const outcome = await rebindFromDirectoryHandle(folder.handle, cp);
    expect(folder.requests).toBe(1);
    expect(outcome.status).toBe("read");
    if (outcome.status !== "read") return;
    expect([...outcome.result.bound.keys()]).toEqual(["B", "C"]);
    expect(outcome.result.bound.get("B")!.r1).toBe(fresh.get("B/B_R1.fastq.gz"));
    expect(outcome.result.missing).toEqual([]);
  });

  it("doesn't prompt when read permission is still granted", async () => {
    const { folder, cp } = await staged(contents());
    folder.permission = "granted";
    expect((await rebindFromDirectoryHandle(folder.handle, cp)).status).toBe("read");
    expect(folder.requests).toBe(0);
  });

  it("reports a denied permission without reading anything", async () => {
    const { folder, cp } = await staged(contents());
    folder.onRequest = "denied";
    expect(await rebindFromDirectoryHandle(folder.handle, cp)).toEqual({ status: "denied" });
  });

  it("reports a folder that moved, and files that went missing", async () => {
    const { folder, cp } = await staged(contents());
    folder.gone = true;
    expect(await rebindFromDirectoryHandle(folder.handle, cp)).toMatchObject({ status: "unreadable" });

    folder.gone = false;
    folder.files.delete("C_R2.fastq.gz");
    const outcome = await rebindFromDirectoryHandle(folder.handle, cp);
    expect(outcome).toMatchObject({ status: "read", result: { missing: [{ sample: "C", mate: "r2", name: "C_R2.fastq.gz", size: 6 }] } });
  });
});

describe("directoryPicker", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is missing where the browser has no showDirectoryPicker (the folder input stays)", () => {
    vi.stubGlobal("window", {});
    expect(directoryPicker()).toBeNull();
  });

  it("opens the browser's picker in read mode where it exists", async () => {
    const folder = memoryFolder("run1", {});
    const calls: unknown[] = [];
    vi.stubGlobal("window", { showDirectoryPicker: async (opts: unknown) => (calls.push(opts), folder.handle) });
    expect(await directoryPicker()!({ mode: "read" })).toBe(folder.handle);
    expect(calls).toEqual([{ mode: "read" }]);
  });
});

describe("readDroppedFiles", () => {
  /** A folder dropped in a browser without directory handles (Safari, Firefox): entries only. */
  function droppedFolder(name: string, files: Record<string, File>) {
    const fileEntry = (path: string, f: File): FileSystemEntry =>
      ({ isFile: true, isDirectory: false, fullPath: `/${name}/${path}`, file: (ok: (f: File) => void) => ok(f) }) as unknown as FileSystemEntry;
    const dir = {
      isFile: false,
      isDirectory: true,
      fullPath: `/${name}`,
      createReader: () => {
        let done = false;
        return {
          readEntries: (ok: (e: FileSystemEntry[]) => void) => {
            ok(done ? [] : Object.entries(files).map(([p, f]) => fileEntry(p, f)));
            done = true;
          },
        };
      },
    } as unknown as FileSystemEntry;
    return { items: [{ webkitGetAsEntry: () => dir }], files: [] } as unknown as DataTransfer;
  }

  it("keeps each file's path under the dropped folder, so a re-selection matches by path", async () => {
    const a = new File([new Uint8Array(3)], "S1_R1.fastq.gz");
    const b = new File([new Uint8Array(4)], "S1_R1.fastq.gz");
    const dropped = await readDroppedFiles(droppedFolder("run1", { "S1_R1.fastq.gz": a, "old/S1_R1.fastq.gz": b }));
    expect(dropped.files).toEqual([a, b]);
    expect(dropped.relativePaths.get(a)).toBe("run1/S1_R1.fastq.gz");
    expect(dropped.relativePaths.get(b)).toBe("run1/old/S1_R1.fastq.gz");
    expect("handle" in dropped).toBe(false);
  });
});
