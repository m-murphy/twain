import { describe, expect, it } from "vitest";
import { createHandler, type UsageWorkerEnv } from "../src/index";
import { createPayloadFilter, normalizeCountry } from "../src/facts";
import allowed from "../src/allowed-facts.json";

interface BoundQuery {
  sql: string;
  args: unknown[];
}

function makeFakeDb() {
  const batches: BoundQuery[][] = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return { sql, args } as unknown as D1PreparedStatement;
        },
      };
    },
    async batch(stmts: D1PreparedStatement[]) {
      batches.push(stmts as unknown as BoundQuery[]);
      return [];
    },
  } as unknown as D1Database;
  return { db, batches };
}

function makeRequest(
  method: string,
  body?: string,
  country?: string,
): Request {
  const req = new Request("https://twain-usage.example.workers.dev/", {
    method,
    body: method === "POST" ? body : undefined,
    headers: { "Content-Type": "text/plain;charset=UTF-8" },
  });
  if (country !== undefined) {
    Object.defineProperty(req, "cf", { value: { country }, configurable: true });
  }
  return req;
}

describe("twain-usage worker", () => {
  const handler = createHandler(
    createPayloadFilter(allowed),
    () => new Date("2026-12-03T18:00:00.000Z"),
  );

  it("rejects non-POST methods with 405 and CORS header", async () => {
    const { db, batches } = makeFakeDb();
    const res = await handler.fetch(makeRequest("GET"), { DB: db } as UsageWorkerEnv);
    expect(res.status).toBe(405);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(batches).toHaveLength(0);
  });

  it("rejects invalid JSON and oversized payloads with 400", async () => {
    const { db } = makeFakeDb();
    const badJson = await handler.fetch(makeRequest("POST", "{not-json"), { DB: db } as UsageWorkerEnv);
    expect(badJson.status).toBe(400);

    const huge = await handler.fetch(makeRequest("POST", "x".repeat(40_000)), { DB: db } as UsageWorkerEnv);
    expect(huge.status).toBe(400);
  });

  it("stores single visit record with country from request.cf without reading headers", async () => {
    const { db, batches } = makeFakeDb();
    const body = JSON.stringify({
      v: 1,
      kind: "visit",
      app: "0.1.0",
      engine: "0.2.0",
      displayMode: "standalone",
      online: true,
    });
    const res = await handler.fetch(makeRequest("POST", body, "UG"), { DB: db } as UsageWorkerEnv);
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(batches).toHaveLength(1);
    const args = batches[0]!.map((q) => q.args);
    expect(args).toContainEqual(["2026-12-03", "kind", "visit", 1]);
    expect(args).toContainEqual(["2026-12-03", "displayMode", "standalone", 1]);
    expect(args).toContainEqual(["2026-12-03", "geo.visit_country", "UG", 1]);
  });

  it("aggregates batched offline records into minimal D1 upserts for both counts and totals", async () => {
    const { db, batches } = makeFakeDb();
    const runRecord = {
      v: 1,
      kind: "run",
      app: "0.1.0",
      engine: "0.2.0",
      runKind: "new-run",
      outcome: "complete",
      source: "local",
      panel: "preset:d1.1+r1.2",
      chemistry: "2colour",
      platform: "miseq",
      verdict: "pass",
      samplesBucket: "50-99",
      readPairsBucket: "1m-10m",
      durationBucket: "1-5m",
      passRateBucket: "95-100%",
      usedPrior: true,
      usedSampleSheet: true,
      usedPlateMap: true,
      contamination: true,
      annotate: true,
      keepEvidence: true,
      totals: {
        "run.samples": 96,
        "run.samplesPassed": 94,
        "run.failedSamples": 0,
        "run.readPairs": 5_000_000,
        "run.mergedPairs": 4_600_000,
        "run.loci": 214,
        "run.calls": 18_000,
        "run.elapsedSec": 120,
      },
    };
    const body = JSON.stringify({ v: 1, batch: [runRecord, runRecord] });
    const res = await handler.fetch(makeRequest("POST", body, "gh"), { DB: db } as UsageWorkerEnv);
    expect(res.status).toBe(204);
    expect(batches).toHaveLength(1);

    const countQueries = batches[0]!.filter((q) => q.sql.includes("INTO counts"));
    const totalQueries = batches[0]!.filter((q) => q.sql.includes("INTO totals"));

    expect(countQueries.map((q) => q.args)).toContainEqual(["2026-12-03", "kind", "run", 2]);
    expect(countQueries.map((q) => q.args)).toContainEqual(["2026-12-03", "panel", "preset:d1.1+r1.2", 2]);
    expect(countQueries.map((q) => q.args)).toContainEqual(["2026-12-03", "geo.run_country", "GH", 2]);

    // 2 runs x 96 samples = 192 total across n=2 observations
    expect(totalQueries.map((q) => q.args)).toContainEqual(["2026-12-03", "run.samples", 192, 2]);
    expect(totalQueries.map((q) => q.args)).toContainEqual(["2026-12-03", "run.readPairs", 10_000_000, 2]);
  });

  it("normalizes missing or special Cloudflare country codes to unknown", () => {
    expect(normalizeCountry(undefined)).toBe("unknown");
    expect(normalizeCountry("XX")).toBe("unknown");
    expect(normalizeCountry("T1")).toBe("unknown");
    expect(normalizeCountry("us")).toBe("US");
    expect(normalizeCountry("123")).toBe("unknown");
  });
});
