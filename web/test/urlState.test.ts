import { describe, expect, it } from "vitest";
import {
  DEFAULT_RUN_VIEW,
  appStateEquals,
  parseAppLocation,
  routeEquals,
  serializeAppHash,
  tabSwitchPatch,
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

describe("Resistance view URL state", () => {
  const run = (runView: Partial<AppUrlState["runView"]>): AppUrlState => ({
    route: { kind: "run", runId: "r1" },
    runView: { ...DEFAULT_RUN_VIEW, ...runView },
  });

  it("defaults all resistance fields and omits them from a clean hash", () => {
    expect(DEFAULT_RUN_VIEW).toMatchObject({
      resView: "overview",
      resGene: "all",
      resQuery: "",
      resSelection: null,
      resGroupBy: null,
      resExpandWt: false,
      resHapMode: "within",
      resNovelMode: "novel",
    });
    expect(serializeAppHash(run({ tab: "resistance" }))).toBe("#/run/r1?tab=resistance");
  });

  it("round-trips every resistance param", () => {
    const state = run({
      tab: "resistance",
      resView: "haplotypes",
      resGene: "crt",
      resQuery: "k13 580",
      resSelection: "marker:crt:76:T",
      resGroupBy: "site",
      resExpandWt: true,
      resHapMode: "multi",
      resDiscordantOnly: true,
    });
    const hash = serializeAppHash(state);
    const params = new URLSearchParams(hash.split("?")[1]);
    expect(Object.fromEntries(params)).toEqual({
      tab: "resistance",
      rv: "haplotypes",
      rg: "crt",
      rq: "k13 580",
      rsel: "marker:crt:76:T",
      rgb: "site",
      rwt: "1",
      rh: "multi",
      rdisc: "1",
    });
    const parsed = parseAppLocation(hash, null);
    expect(parsed.state.runView).toMatchObject(state.runView);
    expect(appStateEquals(parsed.state, state)).toBe(true);
  });

  it("treats differing resistance fields as unequal", () => {
    expect(appStateEquals(run({ resDiscordantOnly: true }), run({}))).toBe(false);
    expect(appStateEquals(run({ resView: "controls" }), run({ resView: "novel" }))).toBe(false);
    expect(appStateEquals(run({ resGene: "crt" }), run({}))).toBe(false);
    expect(appStateEquals(run({ resExpandWt: true }), run({}))).toBe(false);
    expect(appStateEquals(run({ resSelection: "sample:S01" }), run({}))).toBe(false);
  });

  it("defaults resDiscordantOnly to false and parses only rdisc=1", () => {
    expect(DEFAULT_RUN_VIEW.resDiscordantOnly).toBe(false);
    expect(parseAppLocation("#/run/r1?tab=resistance&rdisc=1", null).state.runView.resDiscordantOnly).toBe(true);
    expect(parseAppLocation("#/run/r1?tab=resistance&rdisc=true", null).state.runView.resDiscordantOnly).toBe(false);
    expect(serializeAppHash(run({ tab: "resistance" }))).not.toContain("rdisc");
  });

  it("treats Controls as its own view and upgrades legacy rv=novel&rn=controls links", () => {
    const controls = run({ tab: "resistance", resView: "controls" });
    expect(serializeAppHash(controls)).toBe("#/run/r1?tab=resistance&rv=controls");
    expect(parseAppLocation("#/run/r1?tab=resistance&rv=controls", null).state.runView.resView).toBe("controls");

    const legacy = parseAppLocation("#/run/r1?tab=resistance&rv=novel&rn=controls", null).state;
    expect(legacy.runView).toMatchObject({ resView: "controls", resNovelMode: "novel" });
    expect(appStateEquals(legacy, controls)).toBe(true);
    expect(parseAppLocation("#/run/r1?tab=resistance&rv=novel&rn=novel", null).state.runView.resView).toBe("novel");
    // `rn` alone never changes a non-novel view.
    expect(parseAppLocation("#/run/r1?tab=resistance&rv=matrix&rn=controls", null).state.runView.resView).toBe("matrix");

    // An in-memory legacy patch serializes as the Controls view and round-trips equal.
    const patched = run({ tab: "resistance", resView: "novel", resNovelMode: "controls" });
    expect(serializeAppHash(patched)).toBe("#/run/r1?tab=resistance&rv=controls");
    expect(appStateEquals(parseAppLocation(serializeAppHash(patched), null).state, patched)).toBe(true);
  });

  it("falls back to defaults on invalid enum values", () => {
    const parsed = parseAppLocation("#/run/r1?tab=resistance&rv=bogus&rh=xx&rn=yy&rwt=maybe", null);
    expect(parsed.state.runView).toMatchObject({
      resView: "overview",
      resHapMode: "within",
      resNovelMode: "novel",
      resExpandWt: false,
    });
  });

  it("keeps resistance filters across tab switches but clears the selection on leave", () => {
    const view = run({
      tab: "resistance",
      resView: "matrix",
      resGene: "dhps",
      resGroupBy: "arm",
      resSelection: "cell:S01|crt:76",
      expandedSample: "S01",
    }).runView;
    const away = { ...view, ...tabSwitchPatch(view, "samples") };
    expect(away).toMatchObject({ tab: "samples", resView: "matrix", resGene: "dhps", resGroupBy: "arm" });
    expect(away.resSelection).toBeNull();
    const back = { ...away, ...tabSwitchPatch(away, "resistance") };
    expect(back).toMatchObject({ tab: "resistance", resView: "matrix", resGene: "dhps", expandedSample: null });
  });
});

describe("Samples & Calls sub-view URL state", () => {
  const run = (patch: Partial<AppUrlState["runView"]> = {}): AppUrlState => ({
    route: { kind: "run", runId: "run_meta" },
    runView: { ...DEFAULT_RUN_VIEW, tab: "samples", ...patch },
  });

  it("defaults to the calls view and leaves existing hashes unchanged", () => {
    expect(DEFAULT_RUN_VIEW.sampleMode).toBe("calls");
    expect(serializeAppHash(run())).toBe("#/run/run_meta?tab=samples");
    expect(parseAppLocation("#/run/run_meta?tab=samples", null).state.runView.sampleMode).toBe("calls");
  });

  it("round-trips sm=metadata", () => {
    const state = run({ sampleMode: "metadata" });
    const hash = serializeAppHash(state);
    expect(hash).toBe("#/run/run_meta?tab=samples&sm=metadata");
    const parsed = parseAppLocation(hash, null);
    expect(parsed.state.runView.sampleMode).toBe("metadata");
    expect(appStateEquals(parsed.state, state)).toBe(true);
  });

  it("treats differing sample modes as unequal and ignores invalid values", () => {
    expect(appStateEquals(run(), run({ sampleMode: "metadata" }))).toBe(false);
    expect(parseAppLocation("#/run/run_meta?sm=bogus", null).state.runView.sampleMode).toBe("calls");
    expect(parseAppLocation("#/run/run_meta?sm=calls", null).state.runView.sampleMode).toBe("calls");
  });
});
