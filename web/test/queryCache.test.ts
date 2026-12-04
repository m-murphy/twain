import { describe, expect, it } from "vitest";
import { RunOutputCache } from "../src/engine/queryCache";

function fakeOpfs(files: Record<string, string>) {
  const reads: string[] = [];
  let release: (() => void) | null = null;
  let gate: Promise<void> | null = null;
  return {
    reads,
    files,
    hold() {
      gate = new Promise((r) => (release = r));
    },
    release() {
      release?.();
      gate = null;
    },
    async read(runId: string, opfsKey: string) {
      reads.push(`${runId}/${opfsKey}`);
      if (gate) await gate;
      const t = files[`${runId}/${opfsKey}`];
      if (t === undefined) throw new Error(`missing ${opfsKey}`);
      return t;
    },
  };
}

const ref = (opfsKey: string, fingerprint = "10:5") => ({ opfsKey, fingerprint });

describe("RunOutputCache", () => {
  it("serves repeat reads from memory and reports hits", async () => {
    const opfs = fakeOpfs({ "r1/a.gz": "AAA" });
    const cache = new RunOutputCache(opfs.read);
    expect(await cache.get("r1", ref("a.gz"))).toEqual({ text: "AAA", hit: false });
    expect(await cache.get("r1", ref("a.gz"))).toEqual({ text: "AAA", hit: true });
    expect(opfs.reads).toEqual(["r1/a.gz"]);
  });

  it("re-reads when the output fingerprint changes (self-healing after a missed invalidation)", async () => {
    const opfs = fakeOpfs({ "r1/a.gz": "old" });
    const cache = new RunOutputCache(opfs.read);
    await cache.get("r1", ref("a.gz", "3:1"));
    opfs.files["r1/a.gz"] = "newer";
    expect(await cache.get("r1", ref("a.gz", "5:2"))).toEqual({ text: "newer", hit: false });
  });

  it("keeps only one run: switching runs drops the previous run's files", async () => {
    const opfs = fakeOpfs({ "r1/a.gz": "1", "r2/a.gz": "2" });
    const cache = new RunOutputCache(opfs.read);
    await cache.get("r1", ref("a.gz"));
    await cache.get("r2", ref("a.gz"));
    expect(cache.stats()).toEqual({ runId: "r2", files: 1, totalChars: 1 });
    await cache.get("r1", ref("a.gz"));
    expect(opfs.reads).toEqual(["r1/a.gz", "r2/a.gz", "r1/a.gz"]);
  });

  it("invalidates one run or everything", async () => {
    const opfs = fakeOpfs({ "r1/a.gz": "1" });
    const cache = new RunOutputCache(opfs.read);
    await cache.get("r1", ref("a.gz"));
    cache.invalidate("other");
    expect((await cache.get("r1", ref("a.gz"))).hit).toBe(true);
    cache.invalidate("r1");
    expect((await cache.get("r1", ref("a.gz"))).hit).toBe(false);
    cache.invalidate(null);
    expect(cache.stats().files).toBe(0);
  });

  it("evicts least-recently-used files past the character cap", async () => {
    const opfs = fakeOpfs({ "r/a": "aaaa", "r/b": "bbbb", "r/c": "cccc" });
    const cache = new RunOutputCache(opfs.read, 10);
    await cache.get("r", ref("a"));
    await cache.get("r", ref("b"));
    await cache.get("r", ref("a")); // a is now most recent
    await cache.get("r", ref("c")); // evicts b
    expect(cache.stats()).toEqual({ runId: "r", files: 2, totalChars: 8 });
    expect((await cache.get("r", ref("a"))).hit).toBe(true);
    expect((await cache.get("r", ref("b"))).hit).toBe(false);
  });

  it("de-duplicates concurrent reads of the same file (single flight)", async () => {
    const opfs = fakeOpfs({ "r/a": "x" });
    const cache = new RunOutputCache(opfs.read);
    opfs.hold();
    const p = Promise.all([cache.get("r", ref("a")), cache.get("r", ref("a")), cache.get("r", ref("a"))]);
    opfs.release();
    expect((await p).map((x) => x.text)).toEqual(["x", "x", "x"]);
    expect(opfs.reads).toEqual(["r/a"]);
  });

  it("does not cache a read that finished after its run was invalidated", async () => {
    const opfs = fakeOpfs({ "r/a": "stale" });
    const cache = new RunOutputCache(opfs.read);
    opfs.hold();
    const p = cache.get("r", ref("a"));
    cache.invalidate("r");
    opfs.release();
    await p;
    opfs.files["r/a"] = "fresh";
    expect(await cache.get("r", ref("a"))).toEqual({ text: "fresh", hit: false });
  });
});
