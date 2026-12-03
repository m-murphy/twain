import { describe, expect, it } from "vitest";
import { dispatchWithResolvers, type PausedState } from "../src/engine/remoteDispatch";
import { CredentialError, type FetchPlan } from "../src/lib/remote/fetchPlan";
import { RemoteFetchError } from "../src/lib/remote/fetchPipeline";
import { buildResolverRegistry } from "../src/lib/remote/resolverRegistry";
import { defineResolver } from "../src/lib/remote/resolver";
import type { FastqInput, GDriveRemoteFastq } from "../src/types";

const d = (name: string): GDriveRemoteFastq => ({ kind: "gdrive", fileId: name, name, size: 1 });
type Item = { sample: string; inputs: FastqInput[] };
const item = (sample: string): Item => ({ sample, inputs: [d(`${sample}_R1.fq.gz`), d(`${sample}_R2.fq.gz`)] });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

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

