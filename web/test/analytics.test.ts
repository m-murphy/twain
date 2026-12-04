import { describe, expect, it, vi } from "vitest";
import {
  MAX_QUEUED_RECORDS,
  NOTICE_DISMISSED_KEY,
  PREFERENCE_KEY,
  QUEUE_STORAGE_KEY,
  UsageAnalytics,
  classifyExportProfile,
  classifyInputSources,
  classifyPanel,
  classifyPlatform,
  classifyStudioExport,
  computeUsageStatus,
  parseAnalyticsDestination,
  type UsageEnvironment,
} from "../src/analytics";
import type { PreferenceStorage, PrivacySignals } from "../src/analytics/status";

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
  let nowMs = 1_000_000;
  let signals: PrivacySignals = {};
  const listeners = new Map<string, Array<() => void>>();
  const fetchCalls: Array<{ url: string; body: string }> = [];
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
    isStandalone: () => false,
    now: () => nowMs,
    sendBeacon: (url, body) => {
      beaconCalls.push({ url, body });
      return beaconReturns;
    },
    fetchFn: async (url, init) => {
      if (fetchThrows) throw new Error("network down");
      fetchCalls.push({ url, body: String(init.body ?? "") });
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
    trigger: (target: "window" | "document", event: string) => {
      for (const h of listeners.get(`${target}:${event}`) ?? []) h();
    },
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

  it("shows first-visit notice while active and hides on dismiss or opt-out", () => {
    const fx = makeEnv();
    const client = new UsageAnalytics(fx.env);
    expect(client.shouldShowNotice()).toBe(true);

    client.dismissNotice();
    expect(client.shouldShowNotice()).toBe(false);
    expect(fx.storage.getItem(NOTICE_DISMISSED_KEY)).toBe("1");

    const fx2 = makeEnv();
    const client2 = new UsageAnalytics(fx2.env);
    client2.setEnabled(false);
    expect(client2.shouldShowNotice()).toBe(false);
    expect(client2.getStatus()).toMatchObject({ state: "off", reason: "opted-out" });
    expect(fx2.storage.getItem(PREFERENCE_KEY)).toBe("off");
  });
});

describe("offline PWA queue and batch delivery", () => {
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

    // Coming back online flushes queued records in one batch
    fx.setOnline(true);
    fx.trigger("window", "online");
    await vi.waitFor(() => {
      expect(client.getQueuedCount()).toBe(0);
    });
    expect(fx.fetchCalls).toHaveLength(1);
    const sent = JSON.parse(fx.fetchCalls[0]!.body) as { v: number; batch: Array<{ kind: string }> };
    expect(sent.v).toBe(1);
    expect(sent.batch.map((r) => r.kind)).toEqual(["visit", "run"]);
  });

  it("retries network errors, drops 400s, and clears the queue on opt-out", async () => {
    const fx = makeEnv();
    fx.setFetchThrows(true);
    const client = new UsageAnalytics(fx.env);
    client.init();
    await vi.waitFor(() => {
      expect(client.getQueuedCount()).toBe(1);
    });

    // Opting out clears queued records immediately
    client.setEnabled(false);
    expect(client.getQueuedCount()).toBe(0);
    expect(fx.storage.getItem(QUEUE_STORAGE_KEY)).toBeNull();

    // Re-enabling and hitting HTTP 400 drops the invalid payload instead of looping
    client.setEnabled(true);
    fx.setFetchThrows(false);
    fx.setFetchStatus(400);
    client.recordRunEvent({ runKind: "new-run", outcome: "failed", samples: 12 });
    await vi.waitFor(() => {
      expect(fx.fetchCalls).toHaveLength(1);
    });
    expect(client.getQueuedCount()).toBe(0);
  });

  it("caps the offline queue at MAX_QUEUED_RECORDS", async () => {
    const fx = makeEnv();
    fx.setOnline(false);
    const client = new UsageAnalytics(fx.env);
    for (let i = 0; i < MAX_QUEUED_RECORDS + 15; i++) {
      client.recordRunEvent({ runKind: "recall", outcome: "complete", samples: 10 });
    }
    await vi.waitFor(() => {
      expect(client.getQueuedCount()).toBe(MAX_QUEUED_RECORDS);
    });
  });

  it("flushes session via sendBeacon on pagehide and resets accumulator without double-counting", async () => {
    const fx = makeEnv();
    const client = new UsageAnalytics(fx.env);
    client.init();
    await vi.waitFor(() => {
      expect(fx.fetchCalls).toHaveLength(1);
    });

    // Idle flush does nothing
    client.flushSession({ preferBeacon: true });
    expect(fx.beaconCalls).toHaveLength(0);

    client.recordView("run:qc");
    client.recordView("run:resistance");
    client.recordExport("zip", "zip");
    client.recordExport("rerun-list", "download");
    client.recordAction("plate-map-attached");
    fx.advanceMs(95_000);

    fx.trigger("window", "pagehide");
    expect(fx.beaconCalls).toHaveLength(1);
    const payload = JSON.parse(fx.beaconCalls[0]!.body) as {
      kind: string;
      views: string[];
      exports: string[];
      actions: string[];
      totals: { "session.durationSec": number; "session.exports": number };
    };
    expect(payload.kind).toBe("session");
    expect(payload.views).toEqual(["run:qc", "run:resistance"]);
    expect(payload.exports).toEqual(["zip", "rerun-list"]);
    expect(payload.actions).toEqual(["plate-map-attached"]);
    expect(payload.totals["session.durationSec"]).toBe(95);
    expect(payload.totals["session.exports"]).toBe(2);

    // Subsequent pagehide with no new activity sends nothing
    fx.trigger("window", "pagehide");
    expect(fx.beaconCalls).toHaveLength(1);
  });
});

describe("vocabulary classifiers", () => {
  it("classifies panels, platforms, input sources, and export profiles safely", () => {
    expect(classifyPanel({ id: "preset:d1.1+r1.2", pools: ["D1.1", "R1.2"], isCustom: false })).toBe(
      "preset:d1.1+r1.2",
    );
    expect(classifyPanel({ id: "custom:abc", pools: ["MySecretLabPanel"], isCustom: true })).toBe("custom");
    expect(classifyPanel({ id: "custom-combo", pools: ["D1.1"], isCustom: false })).toBe("pool:D1.1");
    expect(classifyPanel({ id: "custom-combo", pools: ["D1.1", "M1.1"], isCustom: false })).toBe("multi-pool");

    expect(classifyPlatform("NextSeq 2000")).toBe("nextseq");
    expect(classifyPlatform("Illumina MiSeq")).toBe("miseq");
    expect(classifyPlatform("NovaSeq X Plus")).toBe("novaseq");
    expect(classifyPlatform("SecretInstrument-42")).toBe("other");
    expect(classifyPlatform(null)).toBe("unknown");

    expect(classifyInputSources([])).toBe("local");
    expect(classifyInputSources(["basespace", "basespace"])).toBe("basespace");
    expect(classifyInputSources(["local", "basespace"])).toBe("mixed");

    expect(classifyExportProfile("builtin:mad4hatter-core", true)).toBe("profile:mad4hatter-core");
    expect(classifyExportProfile("custom:my-lab", false)).toBe("profile:custom");
    expect(classifyStudioExport("resistance", "core")).toBe("studio:resistance");
    expect(classifyStudioExport("alleles", "masked")).toBe("studio:alleles:masked");
  });
});
