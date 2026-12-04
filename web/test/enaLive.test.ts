/**
 * Live ENA CORS smoke check. Skipped unless `ENA_LIVE=1`, so default test runs stay offline.
 *
 *   ENA_LIVE=1 pnpm --dir web exec vitest run test/enaLive.test.ts
 *
 * Run it before a release and when debugging user reports: EBI can change its CORS headers
 * without notice, and the browser path depends on them.
 */
import { describe, expect, it } from "vitest";
import { filereportUrl, resolveEnaAccessions } from "../src/lib/ena/catalog";

const LIVE = import.meta.env.ENA_LIVE === "1";
const ORIGIN = "https://twain.eppi.center";
const RUN = "SRR11867614";

/** Gunzips the start of a truncated gzip member (a Range probe) and returns the first text. */
async function firstGunzippedText(gzipPrefix: ArrayBuffer): Promise<string> {
  const reader = new Blob([gzipPrefix]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (text.length < 200) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel().catch(() => {});
  return text;
}

describe.skipIf(!LIVE)("ENA live CORS smoke check", () => {
  it("filereport allows any origin and resolves a known paired run", async () => {
    const res = await fetch(filereportUrl(RUN), { headers: { Origin: ORIGIN } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");

    const catalog = await resolveEnaAccessions(RUN);
    expect(catalog.errors).toEqual([]);
    expect(catalog.runs[0]).toMatchObject({ runAccession: RUN, availability: "ok" });
  }, 30_000);

  it("the FASTQ host serves a cross-origin Range probe that gunzips to a FASTQ record", async () => {
    const run = (await resolveEnaAccessions(RUN)).runs[0]!;
    if (run.availability !== "ok") throw new Error(`${RUN} is no longer stageable: ${run.reason}`);
    const url = run.mates[0].url;

    const preflight = await fetch(url, {
      method: "OPTIONS",
      headers: { Origin: ORIGIN, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "range" },
    });
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("range");

    const res = await fetch(url, { headers: { Origin: ORIGIN, Range: "bytes=0-262143" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("content-range")).toMatch(/^bytes 0-262143\/\d+$/);
    expect(await firstGunzippedText(await res.arrayBuffer())).toMatch(new RegExp(`^@${RUN}\\.1 `));
  }, 60_000);
});
