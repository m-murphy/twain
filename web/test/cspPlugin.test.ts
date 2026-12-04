import { describe, expect, it } from "vitest";
import type { IndexHtmlTransformContext } from "vite";
import { twainCspPlugin } from "../build/cspPlugin";

const html = `<!doctype html><html><head><meta charset="UTF-8" /><script type="module" src="/src/main.tsx"></script></head><body></body></html>`;

function transform(ctx: Partial<IndexHtmlTransformContext>): unknown {
  const hook = twainCspPlugin().transformIndexHtml;
  if (!hook || typeof hook === "function" || !("handler" in hook)) throw new Error("expected an object hook");
  return (hook.handler as (html: string, ctx: IndexHtmlTransformContext) => unknown)(
    html,
    { path: "/index.html", filename: "index.html", ...ctx } as IndexHtmlTransformContext,
  );
}

describe("twainCspPlugin", () => {
  it("adds the meta CSP to production index.html", () => {
    expect(String(transform({}))).toContain(`<meta http-equiv="Content-Security-Policy"`);
  });

  it("leaves the dev server's index.html without a meta CSP", () => {
    expect(transform({ server: {} as IndexHtmlTransformContext["server"] })).toBe(html);
  });

  it("fails on invalid VITE_EXTRA_CONNECT_ORIGINS", () => {
    expect(() => twainCspPlugin({ extraConnectOrigins: "http://minio.local" })).toThrow(/VITE_EXTRA_CONNECT_ORIGINS/);
  });

  it("adds VITE_ANALYTICS_URL origin to connect-src and rejects invalid URLs", () => {
    const hook = twainCspPlugin({
      analyticsUrl: "https://twain-usage.example.workers.dev/ingest",
    }).transformIndexHtml;
    if (!hook || typeof hook === "function" || !("handler" in hook)) throw new Error("expected an object hook");
    const out = String(
      (hook.handler as (h: string, c: IndexHtmlTransformContext) => unknown)(
        html,
        { path: "/index.html", filename: "index.html" } as IndexHtmlTransformContext,
      ),
    );
    expect(out).toContain("https://twain-usage.example.workers.dev");
    expect(() => twainCspPlugin({ analyticsUrl: "http://example.com" })).toThrow(/VITE_ANALYTICS_URL/);
  });
});
