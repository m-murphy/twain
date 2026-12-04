import { describe, expect, it } from "vitest";
import allowedFactsRaw from "../usage-worker/src/allowed-facts.json?raw";
import {
  buildAllowedFacts,
  buildRunRecord,
  buildSessionRecord,
  buildVisitRecord,
} from "../src/analytics";
import { createPayloadFilter } from "../usage-worker/src/facts";

describe("analytics schema & worker allowlist", () => {
  it("keeps usage-worker/src/allowed-facts.json in sync with client vocabulary", () => {
    const generated = `${JSON.stringify(buildAllowedFacts(), null, 2)}\n`;
    expect(allowedFactsRaw).toBe(generated);
  });

  it("accepts every fact and total from realistic visit, run, and session records with zero drops", () => {
    const allowed = buildAllowedFacts();
    const filter = createPayloadFilter(allowed);

    const visit = buildVisitRecord({
      app: "0.1.0",
      engine: "0.2.0",
      displayMode: "standalone",
      online: true,
    });
    const visitResult = filter(visit, "UG");
    expect(visitResult).not.toBeNull();
    expect(visitResult!.dropped).toBe(0);
    expect(visitResult!.counts).toContainEqual(["geo.visit_country", "UG", 1]);

    const run = buildRunRecord({
      app: "0.1.0",
      engine: "0.2.0",
      runKind: "new-run",
      outcome: "complete",
      source: "basespace",
      panel: "preset:d1.1+r1.2",
      chemistry: "2colour",
      platform: "nextseq",
      verdict: "pass",
      samples: 96,
      samplesPassed: 91,
      clinicalTotal: 92,
      failedSamples: 0,
      readPairs: 8_420_000,
      mergedPairs: 7_900_000,
      loci: 214,
      calls: 24_500,
      elapsedSec: 185,
      usedPrior: true,
      usedSampleSheet: true,
      usedPlateMap: true,
      contamination: true,
      annotate: true,
      keepEvidence: true,
    });
    const runResult = filter(run, "MZ");
    expect(runResult).not.toBeNull();
    expect(runResult!.dropped).toBe(0);
    expect(runResult!.counts).toContainEqual(["geo.run_country", "MZ", 1]);
    expect(runResult!.totals).toContainEqual(["run.samples", 96, 1]);
    expect(runResult!.totals).toContainEqual(["run.readPairs", 8_420_000, 1]);

    const session = buildSessionRecord({
      app: "0.1.0",
      engine: "0.2.0",
      views: ["new-run", "run:qc", "run:resistance"],
      exports: ["zip", "profile:resistance-summary", "rerun-list"],
      exportDestinations: ["zip", "download"],
      actions: ["plate-map-attached", "prior-built-from-runs"],
      errors: [],
      durationSec: 420,
      exportCount: 3,
    });
    const sessionResult = filter(session, "GH");
    expect(sessionResult).not.toBeNull();
    expect(sessionResult!.dropped).toBe(0);
    expect(sessionResult!.totals).toContainEqual(["session.durationSec", 420, 1]);
    expect(sessionResult!.totals).toContainEqual(["session.exports", 3, 1]);
  });

  it("drops unknown facts, secret strings, and out-of-range totals without rejecting valid facts", () => {
    const allowed = buildAllowedFacts();
    const filter = createPayloadFilter(allowed);

    const poisoned = {
      ...buildVisitRecord({ app: "0.1.0", engine: "0.2.0", displayMode: "browser", online: true }),
      sampleName: "PF-SECRET-001",
      panel: "my-secret-panel",
      totals: {
        "run.samples": -5,
        "run.readPairs": 999_999_999_999,
        "evil.metric": 42,
      },
    };
    const res = filter(poisoned, "US");
    expect(res).not.toBeNull();
    expect(res!.dropped).toBe(5);
    expect(res!.totals).toEqual([]);
    const serialized = JSON.stringify(res!.counts);
    expect(serialized).not.toContain("PF-SECRET-001");
    expect(serialized).not.toContain("my-secret-panel");
    expect(serialized).not.toContain("evil.metric");
  });
});
