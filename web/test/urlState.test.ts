import { describe, expect, it } from "vitest";
import {
  DEFAULT_RUN_VIEW,
  appStateEquals,
  parseAppLocation,
  routeEquals,
  serializeAppHash,
  type AppUrlState,
} from "../src/lib/urlState";

describe("URL hash & history state routing", () => {
  it("serializes default run view cleanly without noisy query params", () => {
    const state: AppUrlState = {
      route: { kind: "run", runId: "run_123" },
      runView: { ...DEFAULT_RUN_VIEW },
    };
    const hash = serializeAppHash(state);
    expect(hash).toBe("#/run/run_123");
    const parsed = parseAppLocation(hash, { depth: 0 });
    expect(parsed.hasExplicitHash).toBe(true);
    expect(appStateEquals(parsed.state, state)).toBe(true);
  });

  it("round-trips drill-down tabs, filters, expanded sample/locus, and brushed selections", () => {
    const state: AppUrlState = {
      route: { kind: "run", runId: "run_demo_01" },
      runView: {
        ...DEFAULT_RUN_VIEW,
        tab: "samples",
        sampleFilter: "pool-dropout",
        sampleQuery: "SiteA_MH_07",
        expandedSample: "SiteA_MH_07_A1",
        brushedSamples: ["SiteA_MH_07_A1", "SiteA_MH_07_B2"],
        locusPool: "R1.2",
        locusStatus: "low",
        expandedLocus: "Pf3D7_07_v3-403222-403470-1B",
        brushedLoci: ["Pf3D7_07_v3-403222-403470-1B"],
      },
    };
    const hash = serializeAppHash(state);
    expect(hash).toContain("tab=samples");
    expect(hash).toContain("filter=pool-dropout");
    expect(hash).toContain("sample=SiteA_MH_07_A1");

    const parsed = parseAppLocation(hash, {
      brushedSamples: state.runView.brushedSamples,
      brushedLoci: state.runView.brushedLoci,
      depth: 3,
    });
    expect(parsed.depth).toBe(3);
    expect(appStateEquals(parsed.state, state)).toBe(true);
  });

  it("falls back safely on empty or unknown hashes", () => {
    const empty = parseAppLocation("", null);
    expect(empty.hasExplicitHash).toBe(false);
    expect(empty.state.route.kind).toBe("new-run");

    const lib = parseAppLocation("#/library", { depth: 2 });
    expect(lib.hasExplicitHash).toBe(true);
    expect(lib.state.route.kind).toBe("library");
    expect(lib.depth).toBe(2);

    // Backwards-compatible alias: tab=dashboard -> tab=processing
    const legacy = parseAppLocation("#/run/run_123?tab=dashboard", null);
    expect(legacy.state.runView.tab).toBe("processing");

    // Plot config round-trip
    const withPlot: AppUrlState = {
      route: { kind: "run", runId: "run_123" },
      runView: {
        ...DEFAULT_RUN_VIEW,
        tab: "loci",
        locusPlot: { x: "medianDepth", y: "uniqueAlleles", colorBy: "pool", domainMode: "full" },
      },
    };
    const plotHash = serializeAppHash(withPlot);
    const parsedPlot = parseAppLocation(plotHash, null);
    expect(appStateEquals(parsedPlot.state, withPlot)).toBe(true);
  });
});

describe("New Run deep-link params", () => {
  it("keeps New Run query params through parse and serialise", () => {
    const hash = "#/new?source=ena&acc=PRJNA1252738&runs=SRR33216419+SRR33216516";
    const parsed = parseAppLocation(hash, null);
    expect(parsed.hasExplicitHash).toBe(true);
    expect(parsed.state.route).toEqual({
      kind: "new-run",
      params: { source: "ena", acc: "PRJNA1252738", runs: "SRR33216419 SRR33216516" },
    });
    expect(serializeAppHash(parsed.state)).toBe(hash);
  });

  it("serialises a bare New Run route without a query", () => {
    expect(serializeAppHash({ route: { kind: "new-run" }, runView: { ...DEFAULT_RUN_VIEW } })).toBe("#/new");
    expect(parseAppLocation("#/new", null).state.route).toEqual({ kind: "new-run" });
  });

  it("treats New Run routes with different params as different states", () => {
    const plain = parseAppLocation("#/new", null).state;
    const linked = parseAppLocation("#/new?source=ena&acc=SRR33216419", null).state;
    const other = parseAppLocation("#/new?source=ena&acc=SRR33216516", null).state;
    expect(appStateEquals(plain, linked)).toBe(false);
    expect(appStateEquals(linked, other)).toBe(false);
    expect(appStateEquals(linked, parseAppLocation("#/new?acc=SRR33216419&source=ena", null).state)).toBe(true);
  });
});

describe("checkpoint route", () => {
  it("round-trips a paused or interrupted run's resume card", () => {
    const state = { route: { kind: "checkpoint" as const, runId: "run_1 x" }, runView: { ...DEFAULT_RUN_VIEW } };
    const hash = serializeAppHash(state);
    expect(hash).toBe("#/checkpoint/run_1%20x");
    const parsed = parseAppLocation(hash, null);
    expect(parsed.state.route).toEqual({ kind: "checkpoint", runId: "run_1 x" });
    expect(appStateEquals(parsed.state, state)).toBe(true);
    expect(routeEquals({ kind: "checkpoint", runId: "a" }, { kind: "checkpoint", runId: "b" })).toBe(false);
  });
});
