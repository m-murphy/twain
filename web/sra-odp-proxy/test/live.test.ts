/**
 * Live smoke check of a deployed SRA proxy against the real AWS Open Data bucket.
 * Skipped unless `SRA_PROXY_LIVE_URL` is set, so default test runs stay offline.
 *
 *   SRA_PROXY_LIVE_URL=https://twain-sra-odp-proxy.<account>.workers.dev pnpm --dir web/sra-odp-proxy smoke
 *
 * `SRA_PROXY_LIVE_ORIGIN` overrides the `Origin` sent (default `https://twain.eppi.center`); it
 * must be in the proxy's `ALLOWED_ORIGINS`. Against `wrangler dev`, use `http://localhost:8787`
 * with `ALLOW_LOOPBACK = "true"`. Run it after deploying and when AWS or NCBI may have changed
 * something: the web fast path depends on these headers.
 */
import { describe, expect, it } from "vitest";

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const BASE = (env.SRA_PROXY_LIVE_URL ?? "").replace(/\/+$/, "");
const ORIGIN = env.SRA_PROXY_LIVE_ORIGIN ?? "https://twain.eppi.center";
/** A small (33 MB) paired MAD4HatTeR run that is in the ODP bucket. */
const RUN = "SRR11867614";
const MISSING_RUN = "SRR999999999999";

describe.skipIf(!BASE)("SRA proxy live smoke check", () => {
  it("HEAD returns the run length with CORS headers", async () => {
    const res = await fetch(`${BASE}/sra/${RUN}`, { method: "HEAD", headers: { Origin: ORIGIN } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(res.headers.get("access-control-expose-headers")).toMatch(/Content-Length/i);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(Number(res.headers.get("content-length"))).toBeGreaterThan(1_000_000);
  }, 30_000);

  it("a Range GET returns 206 and the KAR magic", async () => {
    const res = await fetch(`${BASE}/sra/${RUN}`, { headers: { Origin: ORIGIN, Range: "bytes=0-7" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(res.headers.get("content-range")).toMatch(/^bytes 0-7\/\d+$/);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(new TextDecoder().decode(await res.arrayBuffer())).toBe("NCBI.sra");
  }, 30_000);

  it("preflight allows the Range header", async () => {
    const res = await fetch(`${BASE}/sra/${RUN}`, {
      method: "OPTIONS",
      headers: { Origin: ORIGIN, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "range" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-headers")).toMatch(/range/i);
  }, 30_000);

  it("a nonexistent run returns 404", async () => {
    const res = await fetch(`${BASE}/sra/${MISSING_RUN}`, { method: "HEAD", headers: { Origin: ORIGIN } });
    expect(res.status).toBe(404);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
  }, 30_000);
});
