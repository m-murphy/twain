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

  it("accepts every fact and total from realistic visit, new-run, recall, and session records with zero drops", () => {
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
      chemistry: "2-colour",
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

    // Recall must NOT count geo.run_country or run.samples/readPairs
    const recall = buildRunRecord({
      app: "0.1.0",
      engine: "0.2.0",
      runKind: "recall",
      outcome: "complete",
      source: "local",
      panel: "preset:d1.1+r1.2",
      samples: 96,
      readPairs: 8_420_000,
      elapsedSec: 12,
    });
    const recallResult = filter(recall, "MZ");
    expect(recallResult).not.toBeNull();
    expect(recallResult!.dropped).toBe(0);
    expect(recallResult!.counts.some(([m]) => m === "geo.run_country")).toBe(false);
    expect(recallResult!.totals).toEqual([["recall.elapsedSec", 12, 1]]);

    const session = buildSessionRecord({
      app: "0.1.0",
      engine: "0.2.0",
      views: ["new-run", "run:qc", "run:resistance"],
      exports: ["zip", "profile:resistance-summary", "resistance-output", "rerun-list"],
      exportDestinations: ["zip", "download"],
      actions: ["plate-map-attached", "prior-built-from-runs"],
      errors: [],
      durationSec: 420,
      exportCount: 4,
    });
    const sessionResult = filter(session, "GH");
    expect(sessionResult).not.toBeNull();
    expect(sessionResult!.dropped).toBe(0);
    expect(sessionResult!.totals).toContainEqual(["session.durationSec", 420, 1]);
    expect(sessionResult!.totals).toContainEqual(["session.exports", 4, 1]);
  });

  it("drops unknown facts, duplicate array items, cross-kind injections, oversized versions, and invalid totals", () => {
    const allowed = buildAllowedFacts();
    const filter = createPayloadFilter(allowed);

    const poisonedVisit = {
      ...buildVisitRecord({ app: "0.1.0", engine: "0.2.0", displayMode: "browser", online: true }),
      app: "999999.0.0", // exceeds 1-3 digit bound
      sampleName: "PF-SECRET-001",
      panel: ["preset:d1.1+r1.2", "preset:d1.1+r1.2"], // wrong kind + array
      totals: {
        "run.samples": 96, // cross-kind injection on visit!
        "run.readPairs": 999_999_999_999,
        "evil.metric": 42,
      },
    };
    const res = filter(poisonedVisit, "US");
    expect(res).not.toBeNull();
    expect(res!.totals).toEqual([]);
    expect(res!.dropped).toBeGreaterThanOrEqual(6);
    const serialized = JSON.stringify(res!.counts);
    expect(serialized).not.toContain("PF-SECRET-001");
    expect(serialized).not.toContain("999999.0.0");

    // Duplicate views in one session record must only count once
    const dupSession = {
      v: 1,
      kind: "session",
      app: "0.1.0",
      engine: "0.2.0",
      views: ["library", "library", "library", "run:qc"],
      exports: [],
      exportDestinations: [],
      actions: [],
      errors: [],
      durationBucket: "0-1m",
      totals: { "session.durationSec": 10, "session.exports": 0 },
    };
    const dupRes = filter(dupSession, "US");
    expect(dupRes).not.toBeNull();
    expect(dupRes!.counts).toContainEqual(["views", "library", 1]);
    expect(dupRes!.counts).toContainEqual(["views", "run:qc", 1]);
  });
});
