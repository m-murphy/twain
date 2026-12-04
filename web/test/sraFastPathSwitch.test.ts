/**
 * The ENA tab's "Fast download via AWS Open Data" switch: whether fast downloads are available in
 * this deployment, the switch itself (hidden when no proxy is configured), and what New Run records
 * from it at submit time.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EnaFastPathSwitch } from "../src/components/EnaFastPathSwitch";
import { createFastPathSwitch, fastPathAtSubmit } from "../src/lib/sraFastPath";

const PROXY = "https://sra-proxy.example.workers.dev";
const render = (proxyBaseUrl: string | null, on = true) =>
  renderToStaticMarkup(createElement(EnaFastPathSwitch, { proxyBaseUrl, on, onChange: () => {} }));
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

describe("EnaFastPathSwitch", () => {
  it("says fast downloads aren't available and shows no switch when the deployment has no proxy", () => {
    const html = render(null);
    expect(html).not.toContain('type="checkbox"');
    expect(text(html)).toMatch(/Fast downloads from AWS Open Data aren't available in this deployment/);
  });

  it("offers the switch, on by default, when a proxy is configured", () => {
    const html = render(PROXY);
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*checked=""/);
    expect(text(html)).toContain("Fast download via AWS Open Data");
    expect(text(html)).toMatch(/available in this deployment/);
  });

  it("shows the switch off, and what that means, when the user turned it off", () => {
    const html = render(PROXY, false);
    expect(html).toMatch(/<input[^>]*type="checkbox"/);
    expect(html).not.toMatch(/checked=""/);
    expect(text(html)).toMatch(/one sample at a time/);
  });
});

describe("fast-path preference", () => {
  it("defaults on and remembers the user's choice for the session", () => {
    const sw = createFastPathSwitch();
    expect(sw.getSnapshot()).toBe(true);
    let changes = 0;
    const off = sw.subscribe(() => changes++);
    sw.set(false);
    expect(sw.getSnapshot()).toBe(false);
    expect(changes).toBe(1);
    off();
  });

  it("is recorded at submit only when the deployment has a proxy", () => {
    const sw = createFastPathSwitch();
    expect(fastPathAtSubmit(PROXY, sw)).toBe(true);
    sw.set(false);
    expect(fastPathAtSubmit(PROXY, sw)).toBe(false);
    expect(fastPathAtSubmit(null, sw)).toBeUndefined();
  });
});
