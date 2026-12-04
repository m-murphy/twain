import { describe, expect, it } from "vitest";
import { createHandler, resolveAllowedOrigin, type UsageWorkerEnv } from "../src/index";
import { createPayloadFilter, normalizeCountry } from "../src/facts";
import allowed from "../src/allowed-facts.json";

interface BoundQuery {
  sql: string;
  args: unknown[];
}

function makeFakeDb(options: { throwOnBatch?: boolean } = {}) {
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
      if (options.throwOnBatch) {
        throw new Error("D1 batch limit exceeded");
      }
      batches.push(stmts as unknown as BoundQuery[]);
      return [];
    },
  } as unknown as D1Database;
  return { db, batches };
}

function makeRequest(
  method: string,
  body?: string,
  options: { country?: string; origin?: string | null; contentLength?: string } = {},
): Request {
  const headers: Record<string, string> = {
    "Content-Type": "text/plain;charset=UTF-8",
  };
  if (options.origin !== null) {
    headers["Origin"] = options.origin ?? "https://twain.eppi.center";
  }
  if (options.contentLength !== undefined) {
    headers["Content-Length"] = options.contentLength;
  }
  const req = new Request("https://twain-usage.example.workers.dev/", {
    method,
    body: method === "POST" ? body : undefined,
    headers,
  });
  if (options.country !== undefined) {
    Object.defineProperty(req, "cf", { value: { country: options.country }, configurable: true });
  }
  return req;
}

const DEFAULT_ENV = {
  ALLOWED_ORIGINS: "https://twain.eppi.center",
  ALLOW_LOOPBACK: "true",
};

describe("twain-usage worker", () => {
  const handler = createHandler(
    createPayloadFilter(allowed),
    () => new Date("2026-12-03T18:00:00.000Z"),
  );

  it("enforces ALLOWED_ORIGINS and ALLOW_LOOPBACK", () => {
    expect(resolveAllowedOrigin("https://twain.eppi.center", DEFAULT_ENV)).toEqual({
      allowed: true,
      corsOrigin: "https://twain.eppi.center",
    });
    expect(resolveAllowedOrigin("http://localhost:5173", DEFAULT_ENV)).toEqual({
      allowed: true,
      corsOrigin: "http://localhost:5173",
    });
    expect(resolveAllowedOrigin("https://evil.example", DEFAULT_ENV)).toEqual({
      allowed: false,
      corsOrigin: null,
    });
    expect(resolveAllowedOrigin(null, DEFAULT_ENV)).toEqual({
      allowed: false,
      corsOrigin: null,
    });
  });

  it("rejects non-POST methods with 405 and disallowed origins with 403", async () => {
    const { db, batches } = makeFakeDb();
    const res405 = await handler.fetch(makeRequest("GET"), { ...DEFAULT_ENV, DB: db } as UsageWorkerEnv);
    expect(res405.status).toBe(405);
    expect(res405.headers.get("Access-Control-Allow-Origin")).toBe("https://twain.eppi.center");
    expect(res405.headers.get("Vary")).toBe("Origin");

    const res403 = await handler.fetch(
      makeRequest("POST", "{}", { origin: "https://evil.example" }),
      { ...DEFAULT_ENV, DB: db } as UsageWorkerEnv,
    );
    expect(res403.status).toBe(403);
    expect(res403.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(batches).toHaveLength(0);
  });

  it("rejects invalid JSON with 400 and oversized payloads with 413", async () => {
    const { db } = makeFakeDb();
    const badJson = await handler.fetch(
      makeRequest("POST", "{not-json"),
      { ...DEFAULT_ENV, DB: db } as UsageWorkerEnv,
    );
    expect(badJson.status).toBe(400);

    const declaredHuge = await handler.fetch(
      makeRequest("POST", "{}", { contentLength: "50000" }),
      { ...DEFAULT_ENV, DB: db } as UsageWorkerEnv,
    );
    expect(declaredHuge.status).toBe(413);

    // Multi-byte UTF-8 > 32 KiB even when UTF-16 length < 32768
    const multibyteHuge = await handler.fetch(
      makeRequest("POST", "🧬".repeat(10_000)),
      { ...DEFAULT_ENV, DB: db } as UsageWorkerEnv,
    );
    expect(multibyteHuge.status).toBe(413);
  });

  it("stores single visit record with country from request.cf and matched CORS origin", async () => {
    const { db, batches } = makeFakeDb();
    const body = JSON.stringify({
      v: 1,
      kind: "visit",
      app: "0.1.0",
      engine: "0.2.0",
      displayMode: "standalone",
      online: true,
    });
    const res = await handler.fetch(
      makeRequest("POST", body, { country: "UG" }),
      { ...DEFAULT_ENV, DB: db } as UsageWorkerEnv,
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://twain.eppi.center");
    expect(batches).toHaveLength(1);
    const args = batches[0]!.map((q) => q.args);
    expect(args).toContainEqual(["2026-12-03", "kind", "visit", 1]);
    expect(args).toContainEqual(["2026-12-03", "displayMode", "standalone", 1]);
    expect(args).toContainEqual(["2026-12-03", "geo.visit_country", "UG", 1]);
  });

  it("aggregates batched completed new-runs and ignores throughput totals / geo.run_country on recalls", async () => {
    const { db, batches } = makeFakeDb();
    const newRun = {
      v: 1,
      kind: "run",
      app: "0.1.0",
      engine: "0.2.0",
      runKind: "new-run",
      outcome: "complete",
      source: "local",
      panel: "preset:d1.1+r1.2",
      chemistry: "2colour",
      platform: "miniseq",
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
    const forgedRecall = {
      ...newRun,
      runKind: "recall",
      totals: {
        "run.samples": 96, // must be dropped!
        "recall.elapsedSec": 8,
      },
    };
    const body = JSON.stringify({ v: 1, batch: [newRun, forgedRecall] });
    const res = await handler.fetch(
      makeRequest("POST", body, { country: "gh" }),
      { ...DEFAULT_ENV, DB: db } as UsageWorkerEnv,
    );
    expect(res.status).toBe(204);
    expect(batches).toHaveLength(1);

    const countQueries = batches[0]!.filter((q) => q.sql.includes("INTO counts"));
    const totalQueries = batches[0]!.filter((q) => q.sql.includes("INTO totals"));

    expect(countQueries.map((q) => q.args)).toContainEqual(["2026-12-03", "geo.run_country", "GH", 1]);
    expect(totalQueries.map((q) => q.args)).toContainEqual(["2026-12-03", "run.samples", 96, 1]);
    expect(totalQueries.map((q) => q.args)).toContainEqual(["2026-12-03", "recall.elapsedSec", 8, 1]);
  });

  it("handles D1 batch failures with 503 + CORS headers and safely rejects deeply nested payloads", async () => {
    const { db } = makeFakeDb({ throwOnBatch: true });
    const visitBody = JSON.stringify({
      v: 1,
      kind: "visit",
      app: "0.1.0",
      engine: "0.2.0",
      displayMode: "browser",
      online: true,
    });
    const res503 = await handler.fetch(
      makeRequest("POST", visitBody, { country: "US" }),
      { ...DEFAULT_ENV, DB: db } as UsageWorkerEnv,
    );
    expect(res503.status).toBe(503);
    expect(res503.headers.get("Access-Control-Allow-Origin")).toBe("https://twain.eppi.center");

    // Deeply nested array in views should never crash or stack-overflow
    const { db: okDb } = makeFakeDb();
    let nested: unknown = "library";
    for (let i = 0; i < 60; i++) nested = [nested];
    const nestedSession = JSON.stringify({
      v: 1,
      kind: "session",
      app: "0.1.0",
      engine: "0.2.0",
      views: nested,
      durationBucket: "0-1m",
    });
    const resNested = await handler.fetch(
      makeRequest("POST", nestedSession, { country: "US" }),
      { ...DEFAULT_ENV, DB: okDb } as UsageWorkerEnv,
    );
    expect(resNested.status).toBe(204);
  });

  it("normalizes missing or special Cloudflare country codes to unknown", () => {
    expect(normalizeCountry(undefined)).toBe("unknown");
    expect(normalizeCountry("XX")).toBe("unknown");
    expect(normalizeCountry("T1")).toBe("unknown");
    expect(normalizeCountry("us")).toBe("US");
    expect(normalizeCountry("123")).toBe("unknown");
  });
});
