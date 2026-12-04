import { describe, expect, it } from "vitest";
import { dispatchWithResolvers, type PausedState } from "../src/engine/remoteDispatch";
import { CredentialError, type FetchPlan } from "../src/lib/remote/fetchPlan";
import { RemoteFetchError } from "../src/lib/remote/fetchPipeline";
import { buildResolverRegistry } from "../src/lib/remote/resolverRegistry";
import { defineResolver } from "../src/lib/remote/resolver";
import { createEnaResolver } from "../src/lib/remote/resolvers/ena";
import type { EnaRemoteFastq, FastqInput, GDriveRemoteFastq } from "../src/types";
import { DOWNLOAD_ORIGIN_LIMITS, cappedConcurrency } from "../src/engine/originLimiter";

/** Node's macrotask scheduler (the DOM lib this project types against doesn't declare it). */
declare function setImmediate(callback: () => void): unknown;

const d = (name: string): GDriveRemoteFastq => ({ kind: "gdrive", fileId: name, name, size: 1 });
type Item = { sample: string; inputs: FastqInput[] };
const item = (sample: string): Item => ({ sample, inputs: [d(`${sample}_R1.fq.gz`), d(`${sample}_R2.fq.gz`)] });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

/** Fake resolver with a scriptable credential state and a log of hook/resolve calls. */
function fakeResolver() {
  const log: string[] = [];
  const state = { mode: "ok" as "ok" | "gesture" | "expired" | "rejected", failFor: null as string | null };
  const signals: Array<AbortSignal | undefined> = [];
  const resolver = defineResolver({
    kind: "gdrive",
    toInputSource: (desc) => ({ uri: `gdrive://files/${desc.fileId}`, attributes: {} }),
    async refreshBeforeDispatch(ds, ctx) {
      signals.push(ctx.signal);
      log.push(`refresh:${ds.map((x) => x.name).join(",")}`);
      if (state.mode === "gesture") throw new CredentialError("gdrive", "needs-user-gesture", "Reconnect Google Drive");
    },
    async resolve(desc, ctx) {
      signals.push(ctx.signal);
      log.push(`resolve:${desc.name}:${ctx.purpose}`);
      if (state.failFor && desc.name.startsWith(state.failFor) && state.mode !== "ok" && state.mode !== "gesture") {
        throw new CredentialError("gdrive", state.mode, `token ${state.mode} for ${desc.name}`);
      }
      return { url: `https://drive.example/${desc.fileId}?tok=x`, displayName: desc.name } satisfies FetchPlan;
    },
  });
  return { registry: buildResolverRegistry([resolver]), log, state, signals };
}

describe("dispatchWithResolvers", () => {
  it("calls the refresh hook before each dispatch and passes only plans (and local files) to the worker", async () => {
    const { registry, log } = fakeResolver();
    const local = new File(["x"], "L_R1.fq.gz");
    const seen: Array<Array<File | FetchPlan>> = [];
    const results = await dispatchWithResolvers({
      items: [item("A"), { sample: "B", inputs: [local, d("B_R2.fq.gz")] }],
      concurrency: 1,
      registry,
      purpose: "download",
      inputsOf: (it) => it.inputs,
      run: async (it, ctx) => {
        seen.push(ctx.inputs);
        return it.sample;
      },
    });
    expect(results).toEqual([
      { ok: true, value: "A" },
      { ok: true, value: "B" },
    ]);
    expect(log).toEqual([
      "refresh:A_R1.fq.gz,A_R2.fq.gz",
      "resolve:A_R1.fq.gz:download",
      "resolve:A_R2.fq.gz:download",
      "refresh:B_R2.fq.gz",
      "resolve:B_R2.fq.gz:download",
    ]);
    expect(seen[1]![0]).toBe(local);
    expect((seen[0]![0] as FetchPlan).url).toContain("A_R1");
    for (const inputs of seen) for (const x of inputs) expect(x).not.toHaveProperty("kind");
  });

  it("resolves fresh plans through the same hook + resolver path", async () => {
    const { registry, log } = fakeResolver();
    await dispatchWithResolvers({
      items: [item("A")],
      concurrency: 1,
      registry,
      purpose: "download",
      inputsOf: (it) => it.inputs,
      run: async (_it, ctx) => {
        log.length = 0;
        const fresh = await ctx.freshPlan(1);
        expect(fresh.displayName).toBe("A_R2.fq.gz");
      },
    });
    expect(log).toEqual(["refresh:A_R2.fq.gz", "resolve:A_R2.fq.gz:download"]);
  });

  it("pauses on needs-user-gesture, lets in-flight samples finish, and resume() completes the queue without duplicates", async () => {
    const { registry, state } = fakeResolver();
    const gates = new Map<string, ReturnType<typeof deferred>>();
    const ran: string[] = [];
    let paused: PausedState | null = null;
    const pauseEvents: Array<PausedState | null> = [];
    const items = ["A", "B", "C", "D", "E"].map(item);
    for (const it of items) gates.set(it.sample, deferred());

    const done = dispatchWithResolvers({
      items,
      concurrency: 2,
      registry,
      purpose: "download",
      inputsOf: (it) => it.inputs,
      onPause: (p) => {
        paused = p;
        pauseEvents.push(p);
      },
      run: async (it) => {
        ran.push(it.sample);
        await gates.get(it.sample)!.promise;
        return it.sample;
      },
    });
    await tick();
    expect(ran).toEqual(["A", "B"]);

    // Credentials now need a user gesture; A finishes, so the next dispatch (C) pauses.
    state.mode = "gesture";
    gates.get("A")!.resolve();
    await tick();
    await tick();
    expect(paused).not.toBeNull();
    expect(paused!.providerKind).toBe("gdrive");
    expect(paused!.message).toMatch(/Reconnect Google Drive/);
    // What reconnecting must make readable: the paused sample's descriptors from that provider.
    expect(paused!.descriptors).toEqual(items[2]!.inputs);
    expect(ran).toEqual(["A", "B"]); // nothing new dispatched

    // In-flight B still completes while paused.
    gates.get("B")!.resolve();
    await tick();
    expect(ran).toEqual(["A", "B"]);

    state.mode = "ok";
    for (const g of gates.values()) g.resolve();
    paused!.resume();
    const results = await done;
    expect(results.map((r) => (r.ok ? r.value : "fail"))).toEqual(["A", "B", "C", "D", "E"]);
    expect([...ran].sort()).toEqual(["A", "B", "C", "D", "E"]);
    expect(pauseEvents.at(-1)).toBeNull();
  });

  it("re-runs the refresh hook on resume and stays paused if it still needs a gesture", async () => {
    const { registry, state, log } = fakeResolver();
    state.mode = "gesture";
    let paused: PausedState | null = null;
    const done = dispatchWithResolvers({
      items: [item("A")],
      concurrency: 1,
      registry,
      purpose: "download",
      inputsOf: (it) => it.inputs,
      onPause: (p) => (paused = p),
      run: async (it) => it.sample,
    });
    await tick();
    expect(paused).not.toBeNull();
    const refreshes = () => log.filter((l) => l.startsWith("refresh")).length;
    expect(refreshes()).toBe(1);
    paused!.resume();
    await tick();
    expect(refreshes()).toBe(2);
    expect(paused).not.toBeNull();
    state.mode = "ok";
    paused!.resume();
    expect(await done).toEqual([{ ok: true, value: "A" }]);
  });

  for (const reason of ["expired", "rejected"] as const) {
    it(`fails only the affected sample on ${reason}`, async () => {
      const { registry, state } = fakeResolver();
      state.mode = reason;
      state.failFor = "B";
      const results = await dispatchWithResolvers({
        items: ["A", "B", "C"].map(item),
        concurrency: 2,
        registry,
        purpose: "download",
        inputsOf: (it) => it.inputs,
        run: async (it) => it.sample,
      });
      expect(results[0]).toEqual({ ok: true, value: "A" });
      expect(results[2]).toEqual({ ok: true, value: "C" });
      expect(results[1]!.ok).toBe(false);
      expect((results[1] as { error: Error }).error.message).toMatch(new RegExp(`token ${reason} for B`));
    });
  }

  it("treats errors the caller marks as sample failures as per-sample, and rethrows others", async () => {
    const { registry } = fakeResolver();
    const results = await dispatchWithResolvers({
      items: ["A", "B"].map(item),
      concurrency: 1,
      registry,
      purpose: "download",
      inputsOf: (it) => it.inputs,
      isSampleFailure: (e) => e instanceof Error && e.message === "404",
      run: async (it) => {
        if (it.sample === "A") throw new Error("404");
        return it.sample;
      },
    });
    expect(results.map((r) => r.ok)).toEqual([false, true]);
    await expect(
      dispatchWithResolvers({
        items: ["A"].map(item),
        concurrency: 1,
        registry,
        purpose: "download",
        inputsOf: (it) => it.inputs,
        run: async () => {
          throw new Error("wasm crashed");
        },
      })
    ).rejects.toThrow("wasm crashed");
  });

  it("cancel aborts resolvers and workers, including while paused", async () => {
    const { registry, signals, state } = fakeResolver();
    const ac = new AbortController();
    const workerSignals: AbortSignal[] = [];
    const gate = deferred();
    const done = dispatchWithResolvers({
      items: ["A", "B"].map(item),
      concurrency: 1,
      registry,
      purpose: "download",
      signal: ac.signal,
      inputsOf: (it) => it.inputs,
      run: async (_it, ctx) => {
        workerSignals.push(ctx.signal);
        state.mode = "gesture";
        await gate.promise;
      },
    });
    await tick();
    gate.resolve();
    await tick();
    await tick();
    ac.abort();
    await expect(done).rejects.toMatchObject({ name: "AbortError" });
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((s) => s?.aborted)).toBe(true);
    expect(workerSignals.every((s) => s.aborted)).toBe(true);
  });

  it("soft stop dispatches nothing new, lets in-flight items finish, and returns the rest as not run", async () => {
    const { registry } = fakeResolver();
    const gates = new Map<string, ReturnType<typeof deferred>>();
    const ran: string[] = [];
    const items = ["A", "B", "C", "D", "E"].map(item);
    for (const it of items) gates.set(it.sample, deferred());
    const stop = new AbortController();
    let settled = false;
    const done = dispatchWithResolvers({
      items,
      concurrency: 2,
      registry,
      purpose: "download",
      stopSignal: stop.signal,
      inputsOf: (it) => it.inputs,
      run: async (it) => {
        ran.push(it.sample);
        await gates.get(it.sample)!.promise;
        return it.sample;
      },
    }).finally(() => (settled = true));
    await tick();
    gates.get("A")!.resolve();
    await tick();
    await tick();
    expect(ran).toEqual(["A", "B", "C"]);

    stop.abort();
    await tick();
    expect(settled).toBe(false); // B and C still in flight
    gates.get("B")!.resolve();
    gates.get("C")!.resolve();
    const results = await done;
    expect(ran).toEqual(["A", "B", "C"]);
    expect(results).toEqual([
      { ok: true, value: "A" },
      { ok: true, value: "B" },
      { ok: true, value: "C" },
      { ok: false, notRun: true },
      { ok: false, notRun: true },
    ]);
  });

  it("soft stop before the first dispatch runs nothing", async () => {
    const { registry, log } = fakeResolver();
    const stop = new AbortController();
    stop.abort();
    const results = await dispatchWithResolvers({
      items: ["A", "B"].map(item),
      concurrency: 2,
      registry,
      purpose: "download",
      stopSignal: stop.signal,
      inputsOf: (it) => it.inputs,
      run: async (it) => it.sample,
    });
    expect(results).toEqual([
      { ok: false, notRun: true },
      { ok: false, notRun: true },
    ]);
    expect(log).toEqual([]);
  });

  it("soft stop during a credential pause returns instead of waiting for resume()", async () => {
    const { registry, state } = fakeResolver();
    const stop = new AbortController();
    const pauseEvents: Array<PausedState | null> = [];
    const done = dispatchWithResolvers({
      items: ["A", "B", "C"].map(item),
      concurrency: 1,
      registry,
      purpose: "download",
      stopSignal: stop.signal,
      onPause: (p) => pauseEvents.push(p),
      inputsOf: (it) => it.inputs,
      run: async (it) => {
        state.mode = "gesture";
        return it.sample;
      },
    });
    await tick();
    await tick();
    expect(pauseEvents.at(-1)).not.toBeNull();
    stop.abort();
    const results = await done;
    expect(results).toEqual([
      { ok: true, value: "A" },
      { ok: false, notRun: true },
      { ok: false, notRun: true },
    ]);
    expect(pauseEvents.at(-1)).toBeNull();
  });

  it("reports an unregistered kind by naming the missing resolver", async () => {
    const results = dispatchWithResolvers({
      items: [item("A")],
      concurrency: 1,
      registry: buildResolverRegistry([]),
      purpose: "probe",
      inputsOf: (it) => it.inputs,
      run: async () => 1,
    });
    const [r] = await results;
    expect(r!.ok).toBe(false);
    expect((r as { error: Error }).error.message).toMatch(/No resolver for `gdrive`/);
  });
});

/** A gdrive resolver whose `resolve` throws the scripted errors in turn, then returns a plan. */
function flakyRegistry(failures: Record<string, unknown[]>) {
  const calls: string[] = [];
  const resolver = defineResolver({
    kind: "gdrive",
    toInputSource: () => ({ attributes: {} }),
    async resolve(desc) {
      calls.push(desc.name);
      const next = failures[desc.name]?.shift();
      if (next !== undefined) throw next;
      return { url: `https://drive.example/${desc.fileId}`, displayName: desc.name };
    },
  });
  return { registry: buildResolverRegistry([resolver]), calls };
}

const transient = (name: string, status: number) =>
  new RemoteFetchError({
    plan: { url: "https://api.example/x", displayName: name },
    failure: "http",
    status,
    detail: `HTTP ${status}`,
    retryable: true,
  });

describe("dispatchWithResolvers: resolver failures", () => {
  it("retries 429/5xx/network presign failures with backoff, then dispatches", async () => {
    const { registry, calls } = flakyRegistry({
      "A_R1.fq.gz": [transient("A_R1.fq.gz", 429), transient("A_R1.fq.gz", 503)],
    });
    const sleeps: number[] = [];
    const results = await dispatchWithResolvers({
      items: [item("A")],
      concurrency: 1,
      registry,
      purpose: "download",
      retry: { sleep: async (ms) => void sleeps.push(ms), random: () => 0 },
      inputsOf: (it) => it.inputs,
      run: async (it) => it.sample,
    });
    expect(results).toEqual([{ ok: true, value: "A" }]);
    expect(calls).toEqual(["A_R1.fq.gz", "A_R1.fq.gz", "A_R1.fq.gz", "A_R2.fq.gz"]);
    expect(sleeps).toHaveLength(2);
  });

  it("fails only that sample once presign retries run out", async () => {
    const { registry, calls } = flakyRegistry({
      "A_R1.fq.gz": [500, 502, 503, 504].map((s) => transient("A_R1.fq.gz", s)),
    });
    const results = await dispatchWithResolvers({
      items: [item("A"), item("B")],
      concurrency: 1,
      registry,
      purpose: "download",
      retry: { sleep: async () => {} },
      inputsOf: (it) => it.inputs,
      run: async (it) => it.sample,
    });
    expect(results[1]).toEqual({ ok: true, value: "B" });
    expect(results[0]!.ok).toBe(false);
    expect((results[0] as { error: Error }).error.message).toMatch(/A_R1\.fq\.gz.*gave up after 3 attempts/);
    expect(calls.filter((c) => c === "A_R1.fq.gz")).toHaveLength(3);
  });

  it("fails only that sample, without retrying, on a 404 or any other resolver error", async () => {
    const notFound = new RemoteFetchError({
      plan: { url: "https://api.example/x", displayName: "A_R1.fq.gz" },
      failure: "http",
      status: 404,
      detail: "HTTP 404",
      retryable: false,
    });
    const { registry, calls } = flakyRegistry({
      "A_R1.fq.gz": [notFound],
      "B_R2.fq.gz": [new Error("BaseSpace did not return a download URL")],
    });
    const results = await dispatchWithResolvers({
      items: [item("A"), item("B"), item("C")],
      concurrency: 1,
      registry,
      purpose: "download",
      retry: { sleep: async () => {} },
      inputsOf: (it) => it.inputs,
      run: async (it) => it.sample,
    });
    expect(results.map((r) => r.ok)).toEqual([false, false, true]);
    expect((results[1] as { error: Error }).error.message).toMatch(/download URL/);
    expect(calls.filter((c) => c === "A_R1.fq.gz")).toHaveLength(1);
  });

  it("retries transient failures when a worker asks for a fresh plan", async () => {
    const failures: Record<string, unknown[]> = { "A_R2.fq.gz": [] };
    const { registry, calls } = flakyRegistry(failures);
    const results = await dispatchWithResolvers({
      items: [item("A")],
      concurrency: 1,
      registry,
      purpose: "download",
      retry: { sleep: async () => {} },
      inputsOf: (it) => it.inputs,
      run: async (_it, ctx) => {
        // The mid-run re-plan hits a 503 first.
        failures["A_R2.fq.gz"]!.push(transient("A_R2.fq.gz", 503));
        return (await ctx.freshPlan(1)).displayName;
      },
    });
    expect(results).toEqual([{ ok: true, value: "A_R2.fq.gz" }]);
    expect(calls.filter((c) => c === "A_R2.fq.gz")).toHaveLength(3);
  });
});

describe("dispatchWithResolvers: per-origin concurrency cap", () => {
  const ENA = "https://ftp.sra.ebi.ac.uk";
  const enaMate = (acc: string, mate: 1 | 2): EnaRemoteFastq => ({
    kind: "ena",
    name: `${acc}_${mate}.fastq.gz`,
    url: `${ENA}/vol1/fastq/${acc.slice(0, 6)}/${acc}/${acc}_${mate}.fastq.gz`,
    runAccession: acc,
    mate,
    size: 10,
  });
  const enaItem = (acc: string): Item => ({ sample: acc, inputs: [enaMate(acc, 1), enaMate(acc, 2)] });
  const local = (s: string): Item => ({
    sample: s,
    inputs: [new File(["x"], `${s}_R1.fq.gz`), new File(["x"], `${s}_R2.fq.gz`)],
  });
  const registry = buildResolverRegistry([createEnaResolver()]);
  const accs = Array.from({ length: 8 }, (_, i) => `SRR10000${i}`);

  /** Runs every item through a worker that holds each sample for a few ticks, tracking peaks. */
  async function peaks(items: Item[], extra: { concurrency: number; originLimits?: Record<string, number> }) {
    let ena = 0;
    let all = 0;
    const peak = { ena: 0, all: 0 };
    const results = await dispatchWithResolvers({
      items,
      registry,
      purpose: "download",
      ...extra,
      inputsOf: (it) => it.inputs,
      run: async (it, ctx) => {
        const isEna = ctx.inputs.some((x) => !(x instanceof File) && x.url.startsWith(ENA));
        all += 1;
        if (isEna) ena += 1;
        peak.all = Math.max(peak.all, all);
        peak.ena = Math.max(peak.ena, ena);
        for (let i = 0; i < 3; i++) await tick();
        all -= 1;
        if (isEna) ena -= 1;
        return it.sample;
      },
    });
    return { results, peak };
  }

  it("keeps at most `limit` samples from a capped origin in flight, and completes them all", async () => {
    const { results, peak } = await peaks(accs.map(enaItem), { concurrency: 6, originLimits: { [ENA]: 3 } });
    expect(results.map((r) => (r.ok ? r.value : null))).toEqual(accs);
    expect(peak.ena).toBe(3);
  });

  it("is unlimited by default", async () => {
    const { peak } = await peaks(accs.map(enaItem), { concurrency: 6 });
    expect(peak.ena).toBe(6);
  });

  it("doesn't cap local inputs or other origins", async () => {
    const items = [...accs.slice(0, 4).map(enaItem), local("L1"), local("L2"), local("L3")];
    const { results, peak } = await peaks(items, { concurrency: 6, originLimits: { [ENA]: 2 } });
    expect(results.every((r) => r.ok)).toBe(true);
    expect(peak.ena).toBe(2);
    expect(peak.all).toBeGreaterThan(2);
  });

  it("takes a prebuilt plan's origin slot (an ODP sample on the proxy), never the ENA slot, and re-plans it as itself", async () => {
    const PROXY = "https://sra-proxy.example.workers.dev";
    const odpItem = (acc: string) => ({ sample: acc, inputs: [{ url: `${PROXY}/sra/${acc}`, displayName: `${acc}.sra` }] });
    const items = [...accs.slice(0, 4).map(odpItem), ...accs.slice(4).map(enaItem)];
    let ena = 0;
    let proxy = 0;
    const peak = { ena: 0, proxy: 0 };
    const fresh: FetchPlan[] = [];
    const results = await dispatchWithResolvers<{ sample: string; inputs: Array<FastqInput | FetchPlan> }, string>({
      items,
      registry,
      purpose: "download",
      concurrency: 8,
      originLimits: { [ENA]: 1 },
      inputsOf: (it) => it.inputs,
      run: async (it, ctx) => {
        const onProxy = ctx.inputs.every((x) => !(x instanceof File) && x.url.startsWith(PROXY));
        if (onProxy) fresh.push(await ctx.freshPlan(0));
        if (onProxy) proxy += 1;
        else ena += 1;
        peak.ena = Math.max(peak.ena, ena);
        peak.proxy = Math.max(peak.proxy, proxy);
        for (let i = 0; i < 3; i++) await tick();
        if (onProxy) proxy -= 1;
        else ena -= 1;
        return it.sample;
      },
    });
    expect(results.every((r) => r.ok)).toBe(true);
    expect(peak).toEqual({ ena: 1, proxy: 4 });
    expect(fresh.map((p) => p.url)).toEqual(accs.slice(0, 4).map((a) => `${PROXY}/sra/${a}`));
  });

  describe("requeue with fallback", () => {
    const PROXY = "https://sra-proxy.example.workers.dev";
    type OdpItem = { sample: string; fellBack: boolean };
    const inputsOf = (it: OdpItem): Array<FastqInput | FetchPlan> =>
      it.fellBack ? enaItem(it.sample).inputs : [{ url: `${PROXY}/sra/${it.sample}`, displayName: `${it.sample}.sra` }];
    const onProxy = (inputs: ReadonlyArray<File | FetchPlan>) => inputs.length === 1 && !(inputs[0] instanceof File) && inputs[0]!.url.startsWith(PROXY);

    it("puts a failed item back at the front under its new inputs, and it takes the ENA slot only then", async () => {
      const items = accs.slice(0, 3).map((sample) => ({ sample, fellBack: false }));
      const runs: string[] = [];
      const fallbacks: string[] = [];
      const results = await dispatchWithResolvers<OdpItem, string>({
        items,
        registry,
        purpose: "download",
        concurrency: 1,
        originLimits: { [ENA]: 1 },
        inputsOf,
        requeueWithFallback: (it, err) => {
          if (it.fellBack) return false;
          fallbacks.push(`${it.sample}:${(err as Error).message}`);
          it.fellBack = true;
          return true;
        },
        run: async (it, ctx) => {
          const via = onProxy(ctx.inputs) ? "odp" : "ena";
          runs.push(`${it.sample}:${via}`);
          if (it.sample === accs[0] && via === "odp") throw new Error("HTTP 404");
          return `${it.sample}:${via}`;
        },
      });
      expect(runs).toEqual([`${accs[0]}:odp`, `${accs[0]}:ena`, `${accs[1]}:odp`, `${accs[2]}:odp`]);
      expect(fallbacks).toEqual([`${accs[0]}:HTTP 404`]);
      expect(results).toEqual([
        { ok: true, value: `${accs[0]}:ena` },
        { ok: true, value: `${accs[1]}:odp` },
        { ok: true, value: `${accs[2]}:odp` },
      ]);
    });

    it("an item the hook declines fails as before (or rethrows when it isn't a sample failure)", async () => {
      const results = await dispatchWithResolvers<OdpItem, string>({
        items: [{ sample: accs[0]!, fellBack: true }],
        registry,
        purpose: "download",
        concurrency: 1,
        inputsOf,
        requeueWithFallback: () => false,
        isSampleFailure: () => true,
        run: async () => {
          throw new Error("ENA 404");
        },
      });
      expect(results).toEqual([{ ok: false, error: new Error("ENA 404") }]);
    });

    it("a requeued item after Pause comes back notRun, and an abort is never requeued", async () => {
      const stop = new AbortController();
      const asked: string[] = [];
      const results = await dispatchWithResolvers<OdpItem, string>({
        items: [{ sample: accs[0]!, fellBack: false }],
        registry,
        purpose: "download",
        concurrency: 1,
        stopSignal: stop.signal,
        inputsOf,
        requeueWithFallback: (it) => {
          asked.push(it.sample);
          it.fellBack = true;
          return true;
        },
        run: async () => {
          stop.abort();
          throw new Error("proxy down");
        },
      });
      expect(results).toEqual([{ ok: false, notRun: true }]);
      expect(asked).toEqual([accs[0]]);

      const ac = new AbortController();
      const asked2: string[] = [];
      const run = dispatchWithResolvers<OdpItem, string>({
        items: [{ sample: accs[1]!, fellBack: false }],
        registry,
        purpose: "download",
        concurrency: 1,
        signal: ac.signal,
        inputsOf,
        requeueWithFallback: (it) => (asked2.push(it.sample), true),
        run: async () => {
          ac.abort();
          throw new Error("aborted mid-download");
        },
      });
      await expect(run).rejects.toMatchObject({ name: "AbortError" });
      expect(asked2).toEqual([]);
    });
  });

  it("rejects with AbortError when cancelled while a slot waits for its origin", async () => {
    const ac = new AbortController();
    const gate = deferred();
    const run = dispatchWithResolvers({
      items: accs.slice(0, 3).map(enaItem),
      concurrency: 3,
      registry,
      purpose: "download",
      originLimits: { [ENA]: 1 },
      signal: ac.signal,
      inputsOf: (it) => it.inputs,
      run: async () => {
        await gate.promise;
        return 1;
      },
    });
    await tick();
    ac.abort();
    gate.resolve();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
  });

  it("Pause wakes slots parked on a full origin: they start nothing and their items come back notRun", async () => {
    const stop = new AbortController();
    const gates = new Map(accs.map((a) => [a, deferred()]));
    const started: string[] = [];
    let settled = false;
    const run = dispatchWithResolvers({
      items: accs.map(enaItem),
      concurrency: 8,
      registry,
      purpose: "download",
      originLimits: { [ENA]: 2 },
      stopSignal: stop.signal,
      inputsOf: (it) => it.inputs,
      run: async (it) => {
        started.push(it.sample);
        await gates.get(it.sample)!.promise;
        return it.sample;
      },
    }).finally(() => (settled = true));
    for (let i = 0; i < 5; i++) await tick();
    // Two in flight, six slots parked in the origin limiter.
    expect(started).toEqual(accs.slice(0, 2));

    stop.abort();
    for (let i = 0; i < 5; i++) await tick();
    // Freeing the origin after Pause doesn't let a parked slot start a download.
    gates.get(accs[0]!)!.resolve();
    for (let i = 0; i < 5; i++) await tick();
    expect(started).toEqual(accs.slice(0, 2));
    expect(settled).toBe(false); // still waiting on the second in-flight sample
    gates.get(accs[1]!)!.resolve();
    const results = await run;
    expect(started).toEqual(accs.slice(0, 2));
    expect(results.slice(0, 2)).toEqual([
      { ok: true, value: accs[0] },
      { ok: true, value: accs[1] },
    ]);
    expect(results.slice(2)).toEqual(Array(6).fill({ ok: false, notRun: true }));
  });

  it("Pause settles as soon as in-flight work ends, without draining parked slots one by one", async () => {
    const stop = new AbortController();
    const gate = deferred();
    const started: string[] = [];
    const run = dispatchWithResolvers({
      items: accs.map(enaItem),
      concurrency: 8,
      registry,
      purpose: "download",
      originLimits: { [ENA]: 3 },
      stopSignal: stop.signal,
      inputsOf: (it) => it.inputs,
      run: async (it) => {
        started.push(it.sample);
        await gate.promise;
        return it.sample;
      },
    });
    for (let i = 0; i < 5; i++) await tick();
    expect(started).toHaveLength(3);
    stop.abort();
    gate.resolve();
    const results = await run;
    expect(started).toHaveLength(3);
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect(results.filter((r) => !r.ok && r.notRun)).toHaveLength(5);
  });
});

const ENA_ORIGIN = "https://ftp.sra.ebi.ac.uk";

describe("cappedConcurrency", () => {
  it("caps an all-ENA_ORIGIN run at one sample", () => {
    expect(cappedConcurrency([[ENA_ORIGIN, ENA_ORIGIN], [ENA_ORIGIN, ENA_ORIGIN]], 8, DOWNLOAD_ORIGIN_LIMITS)).toBe(1);
    expect(cappedConcurrency([[ENA_ORIGIN, ENA_ORIGIN]], 1, DOWNLOAD_ORIGIN_LIMITS)).toBe(1);
  });

  it("leaves local, unknown-origin and mixed runs at the full pool", () => {
    expect(cappedConcurrency([[null, null]], 8, DOWNLOAD_ORIGIN_LIMITS)).toBe(8);
    expect(cappedConcurrency([[ENA_ORIGIN, ENA_ORIGIN], [null, null]], 8, DOWNLOAD_ORIGIN_LIMITS)).toBe(8);
    expect(cappedConcurrency([["https://other.example", null]], 8, DOWNLOAD_ORIGIN_LIMITS)).toBe(8);
  });

  it("adds the limits of every capped origin a run uses", () => {
    const limits = { [ENA_ORIGIN]: 3, "https://slow.example": 2 };
    expect(cappedConcurrency([[ENA_ORIGIN, ENA_ORIGIN], ["https://slow.example", null]], 8, limits)).toBe(5);
  });
});
