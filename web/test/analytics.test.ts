import { describe, expect, it, vi } from "vitest";
import {
  MAX_QUEUED_RECORDS,
  MAX_RETRY_ATTEMPTS,
  NOTICE_DISMISSED_KEY,
  PREFERENCE_KEY,
  QUEUE_STORAGE_KEY,
  UsageAnalytics,
  classifyChemistry,
  classifyExportProfile,
  classifyInputSources,
  classifyPanel,
  classifyPlatform,
  classifyStudioExport,
  computeUsageStatus,
  parseAnalyticsDestination,
  summarizeCompletedRun,
  type UsageEnvironment,
} from "../src/analytics";
import type { PreferenceStorage, PrivacySignals } from "../src/analytics/status";
import type { RunRecord } from "../src/types";

function createMemoryStorage(): PreferenceStorage & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => {
      store.set(k, v);
    },
    removeItem: (k) => {
      store.delete(k);
    },
  };
}

function makeEnv(overrides: Partial<UsageEnvironment> = {}) {
  const storage = overrides.storage ?? createMemoryStorage();
  let online = true;
  let visible = true;
  let nowMs = 1_000_000;
  let signals: PrivacySignals = {};
  const listeners = new Map<string, Array<(ev?: unknown) => void>>();
  const fetchCalls: Array<{ url: string; body: string; init: RequestInit }> = [];
  const beaconCalls: Array<{ url: string; body: string }> = [];
  let fetchStatus = 204;
  let fetchThrows = false;
  let beaconReturns = true;

  const env: UsageEnvironment = {
    destinationUrl: "https://twain-usage.example.workers.dev",
    appVersion: "0.1.0",
    engineVersion: "0.2.0",
    storage,
    getPrivacySignals: () => signals,
    isOnline: () => online,
    isVisible: () => visible,
    isStandalone: () => false,
    now: () => nowMs,
    sendBeacon: (url, body) => {
      beaconCalls.push({ url, body });
      return beaconReturns;
    },
    fetchFn: async (url, init) => {
      if (fetchThrows) throw new Error("network down");
      fetchCalls.push({ url, body: String(init.body ?? ""), init });
      return { ok: fetchStatus >= 200 && fetchStatus < 300, status: fetchStatus };
    },
    addListener: (target, event, handler) => {
      const key = `${target}:${event}`;
      const list = listeners.get(key) ?? [];
      list.push(handler);
      listeners.set(key, list);
      return () => {
        const cur = listeners.get(key) ?? [];
        listeners.set(key, cur.filter((h) => h !== handler));
      };
    },
    ...overrides,
  };

  return {
    env,
    storage,
    fetchCalls,
    beaconCalls,
    setOnline: (v: boolean) => {
      online = v;
    },
    setVisible: (v: boolean) => {
      visible = v;
    },
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
    setSignals: (s: PrivacySignals) => {
      signals = s;
    },
    setFetchStatus: (status: number) => {
      fetchStatus = status;
    },
    setFetchThrows: (throws: boolean) => {
      fetchThrows = throws;
    },
    setBeaconReturns: (val: boolean) => {
      beaconReturns = val;
    },
    trigger: (target: "window" | "document", event: string, ev?: unknown) => {
      for (const h of listeners.get(`${target}:${event}`) ?? []) h(ev);
    },
  };
}

function makeSampleRunRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run-1",
    name: "Plate-01",
    createdAt: 1,
    updatedAt: 2,
    status: "completed",
    panel: {
      id: "preset:d1.1+r1.2",
      label: "MADHatTeR D1.1 + R1.2",
      pools: ["D1.1", "R1.2"],
      targetCount: 214,
      isCustom: false,
    },
    prior: { id: "p1", name: "Prior 1", contentHash: "abc", rowCount: 500 },
    options: {
      chemistry: "auto",
      log10p: 5,
      dbWeight: 1,
      kappa: 0.03,
      minReads: 3,
      minShare: 0.005,
      minParent: 50,
      contamination: true,
      plateMatch: false,
      annotate: true,
      keepEvidence: true,
      workers: 4,
      negativePatterns: ["neg"],
    },
    sampleNames: Array.from({ length: 96 }, (_, i) => `S${i + 1}`),
    sampleMeta: { S1: { sample: "S1", well: "A1" } },
    hasEvidenceCache: true,
    evidenceBytes: 4096,
    demuxSummaries: [],
    callSummaries: [
      {
        sample: "S1",
        pairs: 50_000,
        loci_called: 200,
        total_calls: 15_000,
        minor_calls: 400,
        prior_genomes: null,
        genomes: 100,
        damage: 0,
        detection_share: 0.01,
      },
    ],
    contamSummary: null,
    qc: {
      passRate: 95,
      passedSamples: 90,
      nonNegSamples: 92,
      clinicalPassed: 90,
      clinicalTotal: 92,
      medianDepth: 500,
      medianLociCovered: 205,
      crosstalkRate: 0.001,
      negTotal: 4,
      negClean: 4,
      posTotal: 0,
      posOk: 0,
      flaggedCalls: 12,
      flagBreakdown: {},
      verdict: "pass",
      detectedPlatforms: ["Illumina MiniSeq"],
      funnel: {
        input: 8_000_000,
        kept: 7_400_000,
        noPrimer: 100_000,
        primerDimers: 50_000,
        primerMismatch: 50_000,
        shortOrPhix: 100_000,
        lowQuality: 150_000,
        unmerged: 150_000,
      },
      samples: [],
      loci: [],
    },
    outputs: [],
    timingsMs: { demux: 80_000, calibrate: 5_000, call: 25_000, contam: 2_000, annotate: 8_000, total: 120_000 },
    peakWasmMemoryBytes: 80_000_000,
    recallCount: 0,
    telemetry: {
      detectedChemistry: "2-colour",
      detectedPlatform: "Illumina MiniSeq",
    } as RunRecord["telemetry"],
    inputSources: [
      { sample: "S1", provider: "basespace", mates: [], attributes: {} },
    ],
    ...overrides,
  };
}

describe("usage analytics status & opt-out", () => {
  it("parses valid HTTPS and localhost URLs and rejects invalid ones", () => {
    expect(parseAnalyticsDestination(undefined)).toBeNull();
    expect(parseAnalyticsDestination("  ")).toBeNull();
    expect(parseAnalyticsDestination("https://twain-usage.example.workers.dev/collect")).toEqual({
      url: "https://twain-usage.example.workers.dev/collect",
      origin: "https://twain-usage.example.workers.dev",
    });
    expect(parseAnalyticsDestination("http://localhost:8787")).toEqual({
      url: "http://localhost:8787/",
      origin: "http://localhost:8787",
    });
    expect(parseAnalyticsDestination("http://twain-usage.example.com")).toBe("invalid");
    expect(parseAnalyticsDestination("https://user:pass@twain-usage.example.com")).toBe("invalid");
    expect(parseAnalyticsDestination("not-a-url")).toBe("invalid");
  });

  it("is active by default when configured, and honors GPC, DNT, and opt-out", () => {
    const dest = parseAnalyticsDestination("https://twain-usage.example.workers.dev");
    expect(computeUsageStatus({ destination: dest, signals: {}, optedOut: false }).state).toBe("on");
    expect(computeUsageStatus({ destination: null, signals: {}, optedOut: false })).toMatchObject({
      state: "off",
      reason: "not-configured",
    });
    expect(
      computeUsageStatus({ destination: dest, signals: { globalPrivacyControl: true }, optedOut: false }),
    ).toMatchObject({ state: "off", reason: "global-privacy-control" });
    expect(
      computeUsageStatus({ destination: dest, signals: { doNotTrack: "1" }, optedOut: false }),
    ).toMatchObject({ state: "off", reason: "do-not-track" });
    expect(computeUsageStatus({ destination: dest, signals: {}, optedOut: true })).toMatchObject({
      state: "off",
      reason: "opted-out",
    });
  });

  it("shows first-visit notice while active, hides on dismiss or opt-out, and syncs across tabs", () => {
    const fx = makeEnv();
    const client = new UsageAnalytics(fx.env);
    client.init();
    expect(client.shouldShowNotice()).toBe(true);

    client.dismissNotice();
    expect(client.shouldShowNotice()).toBe(false);
    expect(fx.storage.getItem(NOTICE_DISMISSED_KEY)).toBe("1");

    // Simulate another tab opting out via localStorage + storage event
    fx.storage.setItem(PREFERENCE_KEY, "off");
    fx.trigger("window", "storage", { key: PREFERENCE_KEY });
    expect(client.getStatus()).toMatchObject({ state: "off", reason: "opted-out" });
  });
});

describe("offline PWA queue, concurrency & unload delivery", () => {
  it("queues sanitized records while offline and flushes in a batch on online", async () => {
    const fx = makeEnv();
    fx.setOnline(false);

    const client = new UsageAnalytics(fx.env);
    client.init();
    client.recordRunEvent({
      runKind: "new-run",
      outcome: "complete",
      source: "local",
      panel: "preset:d1.1+r1.2",
      samples: 96,
      samplesPassed: 92,
      clinicalTotal: 92,
      readPairs: 4_200_000,
      mergedPairs: 3_900_000,
      loci: 214,
      calls: 19_500,
      elapsedSec: 110,
      usedPrior: true,
      usedSampleSheet: true,
      usedPlateMap: true,
      contamination: true,
      annotate: true,
      keepEvidence: true,
    });

    await vi.waitFor(() => {
      expect(client.getQueuedCount()).toBe(2);
    });
    expect(fx.fetchCalls).toHaveLength(0);

    fx.setOnline(true);
    fx.trigger("window", "online");
    await vi.waitFor(() => {
      expect(client.getQueuedCount()).toBe(0);
    });
    expect(fx.fetchCalls).toHaveLength(1);
    expect(fx.fetchCalls[0]!.init.credentials).toBe("omit");
    expect(fx.fetchCalls[0]!.init.referrerPolicy).toBe("no-referrer");
    const sent = JSON.parse(fx.fetchCalls[0]!.body) as { v: number; batch: Array<{ kind: string }> };
    expect(sent.v).toBe(1);
    expect(sent.batch.map((r) => r.kind)).toEqual(["visit", "run"]);
  });

  it("preserves records enqueued mid-flight during flushQueue and never resurrects queue after opt-out", async () => {
    let resolveFirstFetch!: (res: { ok: boolean; status: number }) => void;
    let callCount = 0;
    const fx = makeEnv({
      fetchFn: async (_url, _init) => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise((resolve) => {
            resolveFirstFetch = resolve;
          });
        }
        return { ok: true, status: 204 };
      },
    });
    fx.setOnline(false);
    const client = new UsageAnalytics(fx.env);
    client.recordRunEvent({ runKind: "new-run", outcome: "complete", samples: 10 });
    await vi.waitFor(() => expect(client.getQueuedCount()).toBe(1));

    // Start flushing while online
    fx.setOnline(true);
    const flushPromise = client.flushQueue();
    await vi.waitFor(() => expect(callCount).toBe(1));

    // While fetch #1 is in flight, go offline and enqueue a second record
    fx.setOnline(false);
    client.recordRunEvent({ runKind: "new-run", outcome: "complete", samples: 25 });
    await vi.waitFor(() => expect(client.getQueuedCount()).toBe(2));

    // Finish fetch #1: only record #1 should be removed; record #2 must survive!
    resolveFirstFetch({ ok: true, status: 204 });
    await flushPromise;
    expect(client.getQueuedCount()).toBe(1);
    expect(client.getQueuedRecords()[0]).toMatchObject({ totals: { "run.samples": 25 } });

    // Now test opt-out during an in-flight flush: queue must stay empty!
    let resolveSecondFetch!: (res: { ok: boolean; status: number }) => void;
    const fx2 = makeEnv({
      fetchFn: async () =>
        new Promise((resolve) => {
          resolveSecondFetch = resolve;
        }),
    });
    fx2.setOnline(false);
    const client2 = new UsageAnalytics(fx2.env);
    client2.recordRunEvent({ runKind: "new-run", outcome: "complete", samples: 12 });
    client2.recordRunEvent({ runKind: "new-run", outcome: "complete", samples: 14 });
    await vi.waitFor(() => expect(client2.getQueuedCount()).toBe(2));

    fx2.setOnline(true);
    const flush2 = client2.flushQueue();
    client2.setEnabled(false);
    expect(client2.getQueuedCount()).toBe(0);
    resolveSecondFetch({ ok: false, status: 503 });
    await flush2;
    expect(client2.getQueuedCount()).toBe(0);
    expect(fx2.storage.getItem(QUEUE_STORAGE_KEY)).toBeNull();
  });

  it("caps retries, drops 400s, and respects MAX_QUEUED_RECORDS", async () => {
    const fx = makeEnv();
    fx.setOnline(false);
    const client = new UsageAnalytics(fx.env);
    client.recordRunEvent({ runKind: "new-run", outcome: "complete", samples: 10 });
    await vi.waitFor(() => expect(client.getQueuedCount()).toBe(1));

    // Simulate repeated 503 failures: after MAX_RETRY_ATTEMPTS the stuck item is dropped
    fx.setOnline(true);
    fx.setFetchStatus(503);
    for (let i = 0; i < MAX_RETRY_ATTEMPTS; i++) {
      await client.flushQueue();
    }
    expect(client.getQueuedCount()).toBe(0);

    // 400 drops immediately without queuing
    fx.setFetchStatus(400);
    client.recordRunEvent({ runKind: "new-run", outcome: "failed", samples: 12 });
    await vi.waitFor(() => expect(client.getQueuedCount()).toBe(0));

    // Cap at MAX_QUEUED_RECORDS
    fx.setOnline(false);
    for (let i = 0; i < MAX_QUEUED_RECORDS + 15; i++) {
      client.recordRunEvent({ runKind: "recall", outcome: "complete", samples: 10 });
    }
    await vi.waitFor(() => expect(client.getQueuedCount()).toBe(MAX_QUEUED_RECORDS));
  });

  it("tracks active foreground duration (excluding background time) and uses keepalive fetch on unload without touching offline queue", async () => {
    const fx = makeEnv();
    const client = new UsageAnalytics(fx.env);
    client.init();
    await vi.waitFor(() => expect(fx.fetchCalls).toHaveLength(1));

    // Active for 45 seconds, then hidden -> flushes 45s session via fetch keepalive
    client.recordView("run:qc");
    client.recordExport("resistance-output", "download");
    fx.advanceMs(45_000);
    fx.setVisible(false);
    fx.trigger("document", "visibilitychange");

    expect(fx.fetchCalls).toHaveLength(2);
    expect(fx.fetchCalls[1]!.init.keepalive).toBe(true);
    expect(fx.fetchCalls[1]!.init.credentials).toBe("omit");
    expect(fx.fetchCalls[1]!.init.referrerPolicy).toBe("no-referrer");
    const firstSession = JSON.parse(fx.fetchCalls[1]!.body) as {
      kind: string;
      totals: { "session.durationSec": number; "session.exports": number };
    };
    expect(firstSession.kind).toBe("session");
    expect(firstSession.totals["session.durationSec"]).toBe(45);
    expect(firstSession.totals["session.exports"]).toBe(1);

    // Tab sits hidden in background for 2 hours, then user returns for 5 seconds and hides again
    fx.advanceMs(2 * 60 * 60 * 1000);
    fx.setVisible(true);
    fx.trigger("document", "visibilitychange");
    client.recordView("run:resistance");
    fx.advanceMs(5_000);
    fx.setVisible(false);
    fx.trigger("document", "visibilitychange");

    expect(fx.fetchCalls).toHaveLength(3);
    const secondSession = JSON.parse(fx.fetchCalls[2]!.body) as {
      totals: { "session.durationSec": number };
    };
    // Background 2h must NOT be counted
    expect(secondSession.totals["session.durationSec"]).toBe(5);
  });
});

describe("summarizeCompletedRun & vocabulary classifiers", () => {
  it("normalizes hyphenated detectedChemistry and emits throughput totals only for completed new runs", () => {
    const run = makeSampleRunRecord();

    const newRun = summarizeCompletedRun(run, "new-run", "0.1.0", "0.2.0");
    expect(newRun.chemistry).toBe("2colour");
    expect(newRun.platform).toBe("miniseq");
    expect(newRun.source).toBe("basespace");
    expect(newRun.totals).toEqual({
      "run.samples": 96,
      "run.samplesPassed": 90,
      "run.failedSamples": 0,
      "run.readPairs": 8_000_000,
      "run.mergedPairs": 7_400_000,
      "run.loci": 214,
      "run.calls": 15_000,
      "run.elapsedSec": 120,
    });

    // Re-call must NOT double-count samples/readPairs/calls and must use actual recall duration
    const recall = summarizeCompletedRun(run, "recall", "0.1.0", "0.2.0", 9);
    expect(recall.runKind).toBe("recall");
    expect(recall.totals).toEqual({ "recall.elapsedSec": 9 });

    // Re-annotate must NOT double-count samples/readPairs/calls
    const reannotate = summarizeCompletedRun(run, "reannotate", "0.1.0", "0.2.0", 4);
    expect(reannotate.runKind).toBe("reannotate");
    expect(reannotate.totals).toEqual({ "reannotate.elapsedSec": 4 });
  });

  it("classifies chemistry, platforms (MiniSeq/HiSeq/iSeq/AVITI/MGI), panels, sources, and exports safely", () => {
    expect(classifyChemistry("2-colour")).toBe("2colour");
    expect(classifyChemistry("4-colour")).toBe("4colour");
    expect(classifyChemistry("2colour")).toBe("2colour");
    expect(classifyChemistry("unknown-chem")).toBe("unknown");

    expect(classifyPlatform("Illumina MiniSeq")).toBe("miniseq");
    expect(classifyPlatform("HiSeq 2500")).toBe("hiseq");
    expect(classifyPlatform("iSeq 100")).toBe("iseq");
    expect(classifyPlatform("NextSeq 2000")).toBe("nextseq");
    expect(classifyPlatform("Illumina MiSeq")).toBe("miseq");
    expect(classifyPlatform("NovaSeq X Plus")).toBe("novaseq");
    expect(classifyPlatform("Element AVITI")).toBe("aviti");
    expect(classifyPlatform("MGI DNBSEQ-G400")).toBe("mgi");
    expect(classifyPlatform("SecretInstrument-42")).toBe("other");
    expect(classifyPlatform(null)).toBe("unknown");

    expect(classifyPanel({ id: "preset:d1.1+r1.2", pools: ["D1.1", "R1.2"], isCustom: false })).toBe(
      "preset:d1.1+r1.2",
    );
    expect(classifyPanel({ id: "custom:abc", pools: ["MySecretLabPanel"], isCustom: true })).toBe("custom");
    expect(classifyPanel({ id: "custom-combo", pools: ["D1.1"], isCustom: false })).toBe("pool:D1.1");
    expect(classifyPanel({ id: "custom-combo", pools: ["D1.1", "M1.1"], isCustom: false })).toBe("multi-pool");

    expect(classifyInputSources([])).toBe("local");
    expect(classifyInputSources(["basespace", "basespace"])).toBe("basespace");
    expect(classifyInputSources(["local", "basespace"])).toBe("mixed");

    expect(classifyExportProfile("builtin:mad4hatter-core", true)).toBe("profile:mad4hatter-core");
    expect(classifyExportProfile("custom:my-lab", false)).toBe("profile:custom");
    expect(classifyStudioExport("resistance", "core")).toBe("studio:resistance");
    expect(classifyStudioExport("alleles", "masked")).toBe("studio:alleles:masked");
  });
});
