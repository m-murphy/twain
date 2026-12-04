import { describe, expect, it } from "vitest";
import readme from "../README.md?raw";
import { REMOTE_ORIGINS } from "../src/lib/csp/registry";
import {
  buildPolicy,
  injectMetaCsp,
  parseAnalyticsOrigin,
  parseExtraConnectOrigins,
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
