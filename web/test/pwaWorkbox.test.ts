import { describe, expect, it } from "vitest";
import { workboxOptions } from "../build/pwaWorkbox";
import { REMOTE_ORIGINS } from "../src/lib/csp/registry";

type Matcher = string | RegExp | ((ctx: { url: URL; request: Request; sameOrigin: boolean }) => unknown);

function matches(pattern: Matcher, url: URL): boolean {
  if (typeof pattern === "string") return url.href.startsWith(pattern) || url.pathname === pattern;
  if (pattern instanceof RegExp) return pattern.test(url.href);
  return Boolean(pattern({ url, request: new Request(url), sameOrigin: false }));
}

/** Concrete URLs a registry source covers, e.g. `https://*.x.com` → `https://a.b.x.com/k`. */
function sampleUrls(source: string): URL[] {
  if (!source.startsWith("https://")) return [];
  const bases = source.includes("*.")
    ? [source.replace("*.", "bucket."), source.replace("*.", "a.b.")]
    : [source];
  return bases.map((base) => {
    const url = new URL(base);
    if (url.pathname === "/") url.pathname = "/bucket/run1/S1_R1.fastq.gz";
    url.search = "?X-Amz-Signature=x";
    return url;
  });
}

describe("service worker caching", () => {
  it("has no runtime caching rule that matches any registry origin", () => {
    const urls = REMOTE_ORIGINS.flatMap((entry) => sampleUrls(entry.source));
    expect(urls.length).toBeGreaterThanOrEqual(REMOTE_ORIGINS.length);
    for (const rule of workboxOptions.runtimeCaching ?? []) {
      for (const url of urls) {
        expect(matches(rule.urlPattern as Matcher, url), `${String(rule.urlPattern)} matches ${url.href}`).toBe(false);
      }
    }
  });
});
