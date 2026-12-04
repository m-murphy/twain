/**
 * Warm query worker seam: the real `QueryWorkerClient` talks to a fake `Worker` that runs the real
 * worker-side query handler and cache over a mocked OPFS, with a fake projection engine. Also covers
 * `RunOutputCache` directly and the worker-side handlers against the real WASM projection engine.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as wasm from "../../ts/wasm/twain_wasm.js";
import { RunOutputCache } from "../src/engine/queryCache";
import { handleQueryMessage, type QueryEngine, type QueryWorkerPayload } from "../src/engine/queryHandlers";
import {
  QUERY_WORKER_IDLE_MS,
  disposeQueryWorker,
  invalidateQueryCache,
  queryProjectAlleles,
  queryProjectResistance,
  queryResistanceBundle,
  type QueryRun,
} from "../src/engine/queryWorker";
import { isAbortError } from "../src/lib/abort";
import type { ResistanceBundle } from "../src/lib/resistanceBundle";
import {
  BUILTIN_RESISTANCE_PROFILES,
  DEFAULT_RESISTANCE_SETTINGS,
  resistanceSettingsToFilterPolicyJson,
} from "../src/lib/resistanceProfiles";

/** Mocked OPFS: `${runId}/${opfsKey}` → text, with a read log. */
const opfs = new Map<string, string>();
let opfsReads: string[] = [];
async function readOpfs(runId: string, opfsKey: string): Promise<string> {
  opfsReads.push(`${runId}/${opfsKey}`);
  await new Promise((r) => setTimeout(r, 0));
  const t = opfs.get(`${runId}/${opfsKey}`);
  if (t === undefined) throw new Error(`missing ${opfsKey}`);
  return t;
}

/** Fake projection engine that echoes its inputs so tests can see what reached WASM. */
const engineCalls: Array<{ fn: string; args: unknown[] }> = [];
const engine: QueryEngine = {
  project_resistance_bundle_wasm: (...args) => {
    engineCalls.push({ fn: "bundle", args });
    return JSON.stringify({ schema_version: 2, calls: [], aa: args[0], policy: args[4] });
  },
  project_resistance_export_wasm: (...args) => {
    engineCalls.push({ fn: "export", args });
    return { primary_tsv: `${args[6]}:${args[0]}`, uncollapsed_tsv: "", report_json: '{"output_rows":1}' };
  },
  project_alleles_tsv: (...args) => {
    engineCalls.push({ fn: "alleles", args });
    return { primary_tsv: `A:${args[0]}`, uncollapsed_tsv: `U:${args[1]}`, report_json: '{"output_rows":2}' };
  },
};

let wasmMemoryBytes = 1024;

class FakeWorker {
  static instances: FakeWorker[] = [];
  readonly cache = new RunOutputCache(readOpfs);
  terminated = false;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { message: string }) => void) | null = null;
  constructor() {
    FakeWorker.instances.push(this);
  }
  postMessage(msg: QueryWorkerPayload & { id: number }) {
    if ((msg as { type: string }).type === "cancel") return;
    handleQueryMessage(msg, this.cache, engine).then(
      (fields) => !this.terminated && this.onmessage?.({ data: { id: msg.id, ok: true, ...fields, wasmMemoryBytes } }),
      (e: Error) => !this.terminated && this.onmessage?.({ data: { id: msg.id, ok: false, error: e.message } })
    );
  }
  terminate() {
    this.terminated = true;
  }
}

function makeRun(id: string, files: Record<string, string>, fp = "1"): QueryRun {
  const outputs = Object.entries(files).map(([fileName, text]) => {
    const opfsKey = `${fileName}.gz`;
    opfs.set(`${id}/${opfsKey}`, text);
    return { fileName, opfsKey, rawBytes: text.length, compressedBytes: Number(fp) };
  });
  return { id, outputs };
}

const RICH = {
  "aa_calls.tsv": "AA",
  "aa_variants.tsv": "VAR",
  "aa_haplotypes.tsv": "AAH",
  "alleles.tsv": "ALL",
  "haplotypes.tsv": "HAP",
};

beforeEach(() => {
  vi.stubGlobal("Worker", FakeWorker);
  FakeWorker.instances = [];
  opfs.clear();
  opfsReads = [];
  engineCalls.length = 0;
  wasmMemoryBytes = 1024;
});
afterEach(() => {
  disposeQueryWorker();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("warm singleton query worker", () => {
  it("reuses one worker across resistance bundle, allele and resistance export queries", async () => {
    const run = makeRun("r1", RICH);
    const res = await queryResistanceBundle(run, DEFAULT_RESISTANCE_SETTINGS);
    expect(res.bundle).toMatchObject({ schema_version: 2, aa: "AA", policy: resistanceSettingsToFilterPolicyJson(DEFAULT_RESISTANCE_SETTINGS) });
    const alleles = await queryProjectAlleles(run, { policyJson: '{"collapse":"core"}' });
    expect(alleles).toEqual({ primaryTsv: "A:ALL", uncollapsedTsv: "U:HAP", report: { output_rows: 2 } });
    const tsv = await queryProjectResistance(run, DEFAULT_RESISTANCE_SETTINGS, "allele_prev");
    expect(tsv.primaryTsv).toBe("allele_prev:AA");
    expect(FakeWorker.instances).toHaveLength(1);
  });

  it("serves threshold edits from the warm cache and loads alleles/haplotypes only for metric cutoffs", async () => {
    const run = makeRun("r1", RICH);
    await queryResistanceBundle(run, DEFAULT_RESISTANCE_SETTINGS);
    expect(opfsReads.sort()).toEqual(["r1/aa_calls.tsv.gz", "r1/aa_variants.tsv.gz"]);
    expect(engineCalls[0]!.args.slice(0, 4)).toEqual(["AA", "VAR", null, null]);

    opfsReads = [];
    const edited = await queryResistanceBundle(run, { ...DEFAULT_RESISTANCE_SETTINGS, minReads: 12 });
    expect(opfsReads).toEqual([]);
    expect(edited.cacheHits).toBe(2);

    await queryResistanceBundle(run, { ...DEFAULT_RESISTANCE_SETTINGS, maxStutterRate: 0.1 });
    expect(opfsReads.sort()).toEqual(["r1/alleles.tsv.gz", "r1/haplotypes.tsv.gz"]);
    expect(engineCalls.at(-1)!.args.slice(0, 4)).toEqual(["AA", "VAR", "ALL", "HAP"]);
  });

  it("re-reads after a fingerprint change, a run switch, an explicit invalidation and run deletion", async () => {
    const r1 = makeRun("r1", { "aa_calls.tsv": "v1" });
    await queryResistanceBundle(r1, DEFAULT_RESISTANCE_SETTINGS);

    // Re-annotation rewrote aa_calls.tsv with a new size: fingerprint changes, cache self-heals.
    const r1b = makeRun("r1", { "aa_calls.tsv": "v2-longer" }, "2");
    expect((await queryResistanceBundle(r1b, DEFAULT_RESISTANCE_SETTINGS)).bundle).toMatchObject({ aa: "v2-longer" });

    const r2 = makeRun("r2", { "aa_calls.tsv": "other" });
    await queryResistanceBundle(r2, DEFAULT_RESISTANCE_SETTINGS);
    opfsReads = [];
    await queryResistanceBundle(r1b, DEFAULT_RESISTANCE_SETTINGS);
    expect(opfsReads).toEqual(["r1/aa_calls.tsv.gz"]); // run switch dropped r1

    opfsReads = [];
    await invalidateQueryCache("r1");
    await queryResistanceBundle(r1b, DEFAULT_RESISTANCE_SETTINGS);
    expect(opfsReads).toEqual(["r1/aa_calls.tsv.gz"]);

    opfsReads = [];
    await invalidateQueryCache(null);
    await queryResistanceBundle(r1b, DEFAULT_RESISTANCE_SETTINGS);
    expect(opfsReads).toEqual(["r1/aa_calls.tsv.gz"]);
    expect(FakeWorker.instances).toHaveLength(1);
  });

  it("invalidating with no live worker does not spawn one", async () => {
    await invalidateQueryCache("r1");
    expect(FakeWorker.instances).toHaveLength(0);
  });

  it("latest wins: a newer request on the same channel cancels the older one", async () => {
    const run = makeRun("r1", RICH);
    const first = queryResistanceBundle(run, DEFAULT_RESISTANCE_SETTINGS, { channel: "resistance-tab" });
    const other = queryResistanceBundle(run, DEFAULT_RESISTANCE_SETTINGS, { channel: "export" });
    const second = queryResistanceBundle(run, { ...DEFAULT_RESISTANCE_SETTINGS, minReads: 9 }, { channel: "resistance-tab" });
    await expect(first).rejects.toSatisfy(isAbortError);
    await expect(other).resolves.toBeTruthy();
    await expect(second).resolves.toBeTruthy();
  });

  it("rejects with AbortError when the caller's signal aborts", async () => {
    const run = makeRun("r1", RICH);
    const ctl = new AbortController();
    const p = queryResistanceBundle(run, DEFAULT_RESISTANCE_SETTINGS, { signal: ctl.signal });
    ctl.abort();
    await expect(p).rejects.toSatisfy(isAbortError);
    const pre = new AbortController();
    pre.abort();
    await expect(queryResistanceBundle(run, DEFAULT_RESISTANCE_SETTINGS, { signal: pre.signal })).rejects.toSatisfy(isAbortError);
  });

  it("tears the worker down after 5 idle minutes and respawns on the next query", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const run = makeRun("r1", RICH);
    const p = queryResistanceBundle(run, DEFAULT_RESISTANCE_SETTINGS);
    await vi.advanceTimersByTimeAsync(10);
    await p;
    expect(QUERY_WORKER_IDLE_MS).toBe(300_000);
    await vi.advanceTimersByTimeAsync(QUERY_WORKER_IDLE_MS - 1_000);
    expect(FakeWorker.instances[0]!.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(FakeWorker.instances[0]!.terminated).toBe(true);
    const q = queryResistanceBundle(run, DEFAULT_RESISTANCE_SETTINGS);
    await vi.advanceTimersByTimeAsync(10);
    await q;
    expect(FakeWorker.instances).toHaveLength(2);
  });

  it("recycles the worker once its WASM memory passes the ceiling", async () => {
    const run = makeRun("r1", RICH);
    wasmMemoryBytes = 200 * 1024 * 1024;
    await queryResistanceBundle(run, DEFAULT_RESISTANCE_SETTINGS);
    expect(FakeWorker.instances[0]!.terminated).toBe(true);
    wasmMemoryBytes = 1024;
    await queryResistanceBundle(run, DEFAULT_RESISTANCE_SETTINGS);
    expect(FakeWorker.instances).toHaveLength(2);
  });

  it("reports missing outputs clearly", async () => {
    const legacy = makeRun("old", { "calls.tsv": "x" });
    await expect(queryResistanceBundle(legacy, DEFAULT_RESISTANCE_SETTINGS)).rejects.toThrow(/aa_calls\.tsv/);
    await expect(queryProjectAlleles(legacy, { policyJson: "{}" })).rejects.toThrow(/alleles\.tsv/);
  });
});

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

describe("query handlers with real WASM", () => {
  const AA_CALLS =
    "sample\tgene\tgene_id\taa_position\ttarget\thap_id\tref_codon\tcodon\tref_aa\tsensitive_aa\taa\teffect\tupstream_fs\treads\tshare\taln_status\tflags\tsensitive_effect\n" +
    "S1\tcrt\tPF3D7_0709000\t76\tR1\th1\tAAA\tAAA\tK\tK\tK\tsynonymous\tfalse\t97\t0.97\tok\t\tref\n" +
    "S1\tcrt\tPF3D7_0709000\t76\tR1\th2\tAAA\tACA\tK\tK\tT\tmissense\tfalse\t3\t0.03\tok\t\tmissense\n";

  const files = { aaCalls: { opfsKey: "aa_calls.tsv.gz", fingerprint: "1:1" } };
  const cache = new RunOutputCache(async () => AA_CALLS);
  const [standard, , , raw] = BUILTIN_RESISTANCE_PROFILES.map((p) => resistanceSettingsToFilterPolicyJson(p.settings));

  beforeAll(async () => {
    const fs = (await import("node:fs" as string)) as { readFileSync(p: URL): Uint8Array };
    wasm.initSync({ module: fs.readFileSync(new URL("../../ts/wasm/twain_wasm_bg.wasm", import.meta.url)) });
  });

  it("projects the resistance bundle under each profile's policy", async () => {
    const statusUnder = async (policyJson: string) => {
      const r = await handleQueryMessage({ type: "query_resistance_bundle", runId: "r", files, policyJson }, cache, wasm);
      const bundle = JSON.parse(String(r.bundleJson)) as ResistanceBundle;
      return bundle.calls.find((c) => c.gene === "crt" && c.aa_position === 76)?.status;
    };
    expect(await statusUnder(standard!)).toBe("WT");
    expect(await statusUnder(raw!)).toBe("MIXED");
  });

  it("formats the summary export identically to the legacy summary wrapper", async () => {
    const r = await handleQueryMessage(
      { type: "query_project_resistance", runId: "r", files, policyJson: standard!, format: "summary" },
      cache,
      wasm
    );
    expect(r.primaryTsv).toBe(wasm.project_resistance_tsv(AA_CALLS, standard!).primary_tsv);
  });
});
