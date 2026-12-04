import { describe, expect, it } from "vitest";
import type { IndexHtmlTransformContext } from "vite";
import readme from "../README.md?raw";
import { twainCspPlugin } from "../build/cspPlugin";
import { workboxOptions } from "../build/pwaWorkbox";
import { isOriginAllowed } from "../src/lib/csp/allowed";
import { REMOTE_ORIGINS } from "../src/lib/csp/registry";
import {
  buildPolicy,
  injectMetaCsp,
  parseAnalyticsOrigin,
  parseExtraConnectOrigins,
  parseSraProxyUrl,
  renderHeadersFile,
  renderPolicy,
} from "../src/lib/csp/policy";

function directives(csp: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const part of csp.split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) out.set(name, sources);
  }
  return out;
}

describe("CSP generation from the remote origin registry", () => {
  const policy = buildPolicy();
  const header = directives(renderPolicy(policy, "header"));
  const meta = directives(renderPolicy(policy, "meta"));

  it("lists every registry entry under its directive", () => {
    for (const entry of REMOTE_ORIGINS) {
      expect(header.get(entry.directive), `${entry.source} in ${entry.directive}`).toContain(entry.source);
      expect(meta.get(entry.directive), `${entry.source} in ${entry.directive}`).toContain(entry.source);
    }
  });

  it("keeps the existing base directives", () => {
    expect(header.get("default-src")).toEqual(["'self'"]);
    expect(header.get("script-src")?.slice(0, 2)).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expect(header.get("worker-src")).toEqual(["'self'", "blob:"]);
    expect(header.get("style-src")).toEqual(["'self'", "'unsafe-inline'"]);
    expect(header.get("img-src")?.slice(0, 3)).toEqual(["'self'", "data:", "blob:"]);
    expect(header.get("connect-src")?.[0]).toBe("'self'");
    expect(header.get("font-src")).toEqual(["'self'"]);
    expect(header.get("object-src")).toEqual(["'none'"]);
    expect(header.get("base-uri")).toEqual(["'self'"]);
    expect(header.get("frame-ancestors")).toEqual(["'none'"]);
  });

  it("has the spec's pre-registered origins and no https: wildcard", () => {
    const connect = header.get("connect-src") ?? [];
    for (const origin of [
      "https://twain-basespace-auth.cloudflare-35b.workers.dev",
      "https://*.basespace.illumina.com",
      "https://*.amazonaws.com",
      "https://*.r2.cloudflarestorage.com",
      "https://storage.googleapis.com",
      "https://*.storage.googleapis.com",
      "https://www.googleapis.com",
      "https://sheets.googleapis.com",
      "https://oauth2.googleapis.com",
      "https://accounts.google.com",
      "https://www.ebi.ac.uk",
      "https://ftp.sra.ebi.ac.uk",
    ]) {
      expect(connect).toContain(origin);
    }
    expect(header.get("script-src")).toEqual(
      expect.arrayContaining(["https://accounts.google.com/gsi/client", "https://apis.google.com"]),
    );
    expect(header.get("frame-src")).toEqual(
      expect.arrayContaining(["https://accounts.google.com", "https://docs.google.com", "https://drive.google.com"]),
    );
    expect(header.get("img-src")).toContain("https://*.googleusercontent.com");
    const all = [...header.values()].flat();
    expect(all).not.toContain("https:");
    expect(all).not.toContain("*");
    expect(all).not.toContain("https://*.ebi.ac.uk");
    expect(all.some((s) => s.startsWith("ftp:"))).toBe(false);
  });

  it("renders header and meta policies that agree apart from frame-ancestors", () => {
    expect(meta.has("frame-ancestors")).toBe(false);
    const headerWithoutFa = new Map(header);
    headerWithoutFa.delete("frame-ancestors");
    expect(meta).toEqual(headerWithoutFa);
  });

  it("writes a _headers file that keeps the non-CSP headers", () => {
    const file = renderHeadersFile(policy);
    const lines = file.trimEnd().split("\n");
    expect(lines[0]).toBe("/*");
    expect(lines).toContain(`  Content-Security-Policy: ${renderPolicy(policy, "header")}`);
    expect(lines).toContain("  X-Content-Type-Options: nosniff");
    expect(lines).toContain("  Referrer-Policy: strict-origin-when-cross-origin");
    expect(lines).toContain("  Permissions-Policy: camera=(), microphone=(), geolocation=()");
  });
});

describe("VITE_EXTRA_CONNECT_ORIGINS", () => {
  it("parses comma- and whitespace-separated HTTPS origins", () => {
    expect(parseExtraConnectOrigins(" https://minio.lab.example.org:9000,https://*.s3.example.net\nhttps://x.example.com ")).toEqual([
      "https://minio.lab.example.org:9000",
      "https://*.s3.example.net",
      "https://x.example.com",
    ]);
    expect(parseExtraConnectOrigins(undefined)).toEqual([]);
    expect(parseExtraConnectOrigins("  ")).toEqual([]);
  });

  it("appends extras to connect-src only", () => {
    const policy = buildPolicy(["https://minio.lab.example.org:9000"]);
    const header = directives(renderPolicy(policy, "header"));
    expect(header.get("connect-src")?.at(-1)).toBe("https://minio.lab.example.org:9000");
    expect(header.get("frame-src")).not.toContain("https://minio.lab.example.org:9000");
  });

  it.each([
    ["http://minio.example.org", /HTTPS/],
    ["https://minio.example.org/bucket", /path/],
    ["https://minio.example.org/", /path/],
    ["https://", /malformed/],
    ["https://minio.example.org:99999", /port/],
    ["https:", /malformed/],
    ["https://*", /malformed/],
    ["https://a.*.example.org", /malformed/],
    ["minio.example.org", /HTTPS/],
    ["https://minio.example.org?x=1", /malformed/],
  ])("rejects %s with a clear message", (value, reason) => {
    expect(() => parseExtraConnectOrigins(value)).toThrow(/VITE_EXTRA_CONNECT_ORIGINS/);
    expect(() => parseExtraConnectOrigins(value)).toThrow(reason);
  });
});

describe("VITE_ANALYTICS_URL", () => {
  it("extracts origin from HTTPS and localhost URLs and allows unset", () => {
    expect(parseAnalyticsOrigin(undefined)).toBeNull();
    expect(parseAnalyticsOrigin("  ")).toBeNull();
    expect(parseAnalyticsOrigin("https://twain-usage.example.workers.dev/collect")).toBe(
      "https://twain-usage.example.workers.dev",
    );
    expect(parseAnalyticsOrigin("http://localhost:8787")).toBe("http://localhost:8787");
    expect(parseAnalyticsOrigin("http://127.0.0.1:8787/ingest")).toBe("http://127.0.0.1:8787");
  });

  it("rejects non-HTTPS non-localhost or credentialed URLs", () => {
    expect(() => parseAnalyticsOrigin("http://twain-usage.example.com")).toThrow(/VITE_ANALYTICS_URL/);
    expect(() => parseAnalyticsOrigin("https://user:pass@twain-usage.example.com")).toThrow(/credentials/);
    expect(() => parseAnalyticsOrigin("not-a-url")).toThrow(/valid URL/);
  });
});

describe("VITE_SRA_PROXY_URL", () => {
  it("returns the origin and a trailing-slash-free base URL, and null when unset", () => {
    expect(parseSraProxyUrl(undefined)).toBeNull();
    expect(parseSraProxyUrl("  ")).toBeNull();
    expect(parseSraProxyUrl("https://sra-proxy.example.workers.dev")).toEqual({
      origin: "https://sra-proxy.example.workers.dev",
      baseUrl: "https://sra-proxy.example.workers.dev",
    });
    expect(parseSraProxyUrl(" https://Proxy.Example.org/twain/ ")).toEqual({
      origin: "https://proxy.example.org",
      baseUrl: "https://proxy.example.org/twain",
    });
    expect(parseSraProxyUrl("http://localhost:8787/")).toEqual({
      origin: "http://localhost:8787",
      baseUrl: "http://localhost:8787",
    });
  });

  it.each([
    ["http://sra-proxy.example.com", /HTTPS/],
    ["https://user:pass@sra-proxy.example.com", /credentials/],
    ["https://sra-proxy.example.com/?x=1", /query string/],
    ["https://sra-proxy.example.com/#frag", /fragment/],
    ["ftp://sra-proxy.example.com", /HTTPS/],
    ["not a url", /valid URL/],
  ])("rejects %s", (value, reason) => {
    expect(() => parseSraProxyUrl(value)).toThrow(/VITE_SRA_PROXY_URL/);
    expect(() => parseSraProxyUrl(value)).toThrow(reason);
  });
});

describe("injectMetaCsp", () => {
  const meta = `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src 'self' data:">`;

  it("puts the meta CSP first in <head>, before any script", () => {
    const html = `<!doctype html>\n<html><head>\n<title>t</title>\n<script type="module" src="/a.js"></script></head><body></body></html>`;
    const out = injectMetaCsp(html, "default-src 'self'; img-src 'self' data:");
    const headBody = out.slice(out.indexOf("<head>") + "<head>".length).trimStart();
    expect(headBody.startsWith(meta)).toBe(true);
  });

  it("keeps <meta charset> ahead of it so the charset stays in the first 1024 bytes", () => {
    const html = `<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <script type="module" src="/a.js"></script>\n  </head><body></body></html>`;
    const out = injectMetaCsp(html, "default-src 'self'; img-src 'self' data:");
    expect(out.indexOf("charset")).toBeLessThan(out.indexOf("Content-Security-Policy"));
    expect(out.indexOf("Content-Security-Policy")).toBeLessThan(out.indexOf("<script"));
    const between = out.slice(out.indexOf("<head>") + 6, out.indexOf("Content-Security-Policy"));
    expect(between.replace(/<meta charset="UTF-8" \/>/, "").replace(/<meta http-equiv="$/, "").trim()).toBe("");
  });

  it("fails loudly when there is no <head>", () => {
    expect(() => injectMetaCsp("<html><body></body></html>", "default-src 'self'")).toThrow(/<head>/);
  });
});

describe("README origin list", () => {
  it("documents every registry origin", () => {
    for (const entry of REMOTE_ORIGINS) {
      expect(readme, entry.source).toContain(`| \`${entry.directive}\` | \`${entry.source}\` |`);
    }
  });
});

const indexHtml = `<!doctype html><html><head><meta charset="UTF-8" /><script type="module" src="/src/main.tsx"></script></head><body></body></html>`;

function transform(
  ctx: Partial<IndexHtmlTransformContext>,
  options?: Parameters<typeof twainCspPlugin>[0],
): unknown {
  const hook = twainCspPlugin(options).transformIndexHtml;
  if (!hook || typeof hook === "function" || !("handler" in hook)) throw new Error("expected an object hook");
  return (hook.handler as (html: string, ctx: IndexHtmlTransformContext) => unknown)(
    indexHtml,
    { path: "/index.html", filename: "index.html", ...ctx } as IndexHtmlTransformContext,
  );
}

describe("twainCspPlugin", () => {
  it("adds the meta CSP to production index.html", () => {
    expect(String(transform({}))).toContain(`<meta http-equiv="Content-Security-Policy"`);
  });

  it("leaves the dev server's index.html without a meta CSP", () => {
    expect(transform({ server: {} as IndexHtmlTransformContext["server"] })).toBe(indexHtml);
  });

  it("fails on invalid VITE_EXTRA_CONNECT_ORIGINS", () => {
    expect(() => twainCspPlugin({ extraConnectOrigins: "http://minio.local" })).toThrow(/VITE_EXTRA_CONNECT_ORIGINS/);
  });

  it("adds VITE_ANALYTICS_URL origin to connect-src and rejects invalid URLs", () => {
    const out = String(transform({}, { analyticsUrl: "https://twain-usage.example.workers.dev/ingest" }));
    expect(out).toContain("https://twain-usage.example.workers.dev");
    expect(() => twainCspPlugin({ analyticsUrl: "http://example.com" })).toThrow(/VITE_ANALYTICS_URL/);
  });

  it("adds exactly the VITE_SRA_PROXY_URL origin to connect-src everywhere it is deployed", () => {
    const sraProxyUrl = "https://sra-proxy.example.workers.dev/";
    const plain = twainCspPlugin();
    const withProxy = twainCspPlugin({ sraProxyUrl });
    const metaConnect = (opts?: Parameters<typeof twainCspPlugin>[0]) => {
      const html = String(transform({}, opts));
      const content = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)![1]!;
      return directives(content).get("connect-src")!;
    };
    expect(metaConnect({ sraProxyUrl })).toEqual([...metaConnect(), "https://sra-proxy.example.workers.dev"]);

    const headersFor = (plugin: ReturnType<typeof twainCspPlugin>) => {
      let source = "";
      const emit = (plugin.generateBundle as unknown as (this: unknown) => void).bind({
        emitFile: (file: { source: string }) => {
          source = file.source;
        },
      });
      emit();
      return directives(/Content-Security-Policy: (.*)/.exec(source)![1]!).get("connect-src")!;
    };
    expect(headersFor(withProxy)).toEqual([...headersFor(plain), "https://sra-proxy.example.workers.dev"]);

    const virtualConnect = (plugin: ReturnType<typeof twainCspPlugin>) => {
      const load = plugin.load as (id: string) => string;
      const code = load("\0virtual:twain-csp");
      return JSON.parse(/Object\.freeze\((.*)\);/.exec(code)![1]!) as string[];
    };
    const connectSrc = virtualConnect(withProxy);
    expect(connectSrc).toEqual([...virtualConnect(plain), "https://sra-proxy.example.workers.dev"]);
    expect(isOriginAllowed("https://sra-proxy.example.workers.dev/sra/SRR11867614", connectSrc)).toBe(true);
    expect(isOriginAllowed("https://other.example.workers.dev/sra/SRR11867614", connectSrc)).toBe(false);
  });

  it("leaves the policy unchanged when VITE_SRA_PROXY_URL is unset and fails the build when invalid", () => {
    expect(String(transform({}, { sraProxyUrl: "" }))).toBe(String(transform({})));
    expect(() => twainCspPlugin({ sraProxyUrl: "http://sra-proxy.example.com" })).toThrow(/VITE_SRA_PROXY_URL/);
    expect(() => twainCspPlugin({ sraProxyUrl: "https://u:p@sra-proxy.example.com" })).toThrow(/credentials/);
    expect(() => twainCspPlugin({ sraProxyUrl: "garbage" })).toThrow(/VITE_SRA_PROXY_URL/);
  });
});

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

describe("isOriginAllowed against the deployed connect-src", () => {
  it("allows registry hosts, including path-style URLs with query strings", () => {
    expect(isOriginAllowed("https://www.ebi.ac.uk/ena/portal/api/filereport?accession=PRJEB1")).toBe(true);
    expect(isOriginAllowed("https://s3.us-west-2.amazonaws.com/my-bucket/run1/S1_R1.fastq.gz?X-Amz-Signature=abc")).toBe(true);
    expect(isOriginAllowed("https://storage.googleapis.com/bucket/key.fastq.gz")).toBe(true);
  });

  it("wildcards match any subdomain depth but not the apex", () => {
    expect(isOriginAllowed("https://bucket.s3.amazonaws.com/key")).toBe(true);
    expect(isOriginAllowed("https://a.b.c.s3.eu-central-1.amazonaws.com/key")).toBe(true);
    expect(isOriginAllowed("https://amazonaws.com/key")).toBe(false);
    expect(isOriginAllowed("https://evilamazonaws.com/key")).toBe(false);
  });

  it("rejects hosts that are not listed", () => {
    expect(isOriginAllowed("https://ebi.ac.uk/x")).toBe(false);
    expect(isOriginAllowed("https://ftp.ebi.ac.uk/x")).toBe(false);
    expect(isOriginAllowed("https://example.org/")).toBe(false);
  });

  it("rejects http: and other schemes, and malformed URLs", () => {
    expect(isOriginAllowed("http://www.ebi.ac.uk/ena")).toBe(false);
    expect(isOriginAllowed("ftp://ftp.sra.ebi.ac.uk/vol1/x.fastq.gz")).toBe(false);
    expect(isOriginAllowed("not a url")).toBe(false);
  });

  it("requires a non-default port to be listed explicitly", () => {
    expect(isOriginAllowed("https://www.ebi.ac.uk:8443/ena")).toBe(false);
    expect(isOriginAllowed("https://www.ebi.ac.uk:443/ena")).toBe(true);
  });
});

describe("isOriginAllowed with explicit sources", () => {
  const sources = ["'self'", "https://minio.lab.example.org:9000", "https://*.s3.example.net"];

  it("matches a listed port and only that port", () => {
    expect(isOriginAllowed("https://minio.lab.example.org:9000/bucket/k", sources)).toBe(true);
    expect(isOriginAllowed("https://minio.lab.example.org/bucket/k", sources)).toBe(false);
    expect(isOriginAllowed("https://minio.lab.example.org:9001/bucket/k", sources)).toBe(false);
  });

  it("matches wildcard extras at any depth, not the apex", () => {
    expect(isOriginAllowed("https://a.b.s3.example.net/k", sources)).toBe(true);
    expect(isOriginAllowed("https://s3.example.net/k", sources)).toBe(false);
  });

  it("treats 'self' as the page origin", () => {
    expect(isOriginAllowed("https://twain.eppi.center/version.json", sources, "https://twain.eppi.center")).toBe(true);
    expect(isOriginAllowed("https://other.eppi.center/x", sources, "https://twain.eppi.center")).toBe(false);
  });

  it("is case-insensitive for hosts", () => {
    expect(isOriginAllowed("https://MINIO.lab.example.org:9000/k", sources)).toBe(true);
  });
});
