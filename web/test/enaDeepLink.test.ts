/**
 * ENA deep-link seam: New Run hash params in → accessions, run subset and panel hint out, and the
 * current catalog selection in → the share link text out.
 */
import { describe, expect, it } from "vitest";
import { resolveEnaAccessions } from "../src/lib/ena/catalog";
import { enaDeepLinkFromCatalog, enaDeepLinkParams, enaShareUrl, parseEnaDeepLink } from "../src/lib/ena/deepLink";
import { parseAppLocation } from "../src/lib/urlState";
import prjna1252738 from "./fixtures/ena/filereport-PRJNA1252738.tsv?raw";

const fixtureFetch: typeof fetch = async () => new Response(prjna1252738, { status: 200 });
const BASE = "https://twain.example/app/";

function paramsOf(hash: string) {
  const route = parseAppLocation(hash, null).state.route;
  return route.kind === "new-run" ? route.params : undefined;
}

describe("ENA deep links", () => {
  it("reads accessions, a run subset and a panel hint from the New Run hash", () => {
    expect(
      parseEnaDeepLink(
        paramsOf("#/new?source=ena&acc=prjna1252738&runs=SRR33216244+SRR33216256&panel=preset%3Ad1.1%2Br1.2%2Br2.1")
      )
    ).toEqual({
      accessions: ["PRJNA1252738"],
      runs: ["SRR33216244", "SRR33216256"],
      panel: "preset:d1.1+r1.2+r2.1",
    });
    expect(parseEnaDeepLink(paramsOf("#/new?source=ena&acc=SRR33216244,SRR33216256"))).toEqual({
      accessions: ["SRR33216244", "SRR33216256"],
      runs: [],
    });
  });

  it("ignores links for other sources or without accessions", () => {
    expect(parseEnaDeepLink(paramsOf("#/new"))).toBeNull();
    expect(parseEnaDeepLink(paramsOf("#/new?source=basespace&acc=PRJNA1252738"))).toBeNull();
    expect(parseEnaDeepLink(paramsOf("#/new?source=ena&acc=GSE12345"))).toBeNull();
  });

  it("builds a share URL that parses back to the same link", () => {
    const link = { accessions: ["PRJNA1252738"], runs: ["SRR33216244", "SRR33216256"] };
    const url = enaShareUrl(link, BASE);
    expect(url).toBe(`${BASE}#/new?source=ena&acc=PRJNA1252738&runs=SRR33216244+SRR33216256`);
    expect(parseEnaDeepLink(paramsOf(new URL(url).hash))).toEqual(link);
    expect(enaDeepLinkParams({ accessions: ["SRR33216244"], runs: [] })).toEqual({
      source: "ena",
      acc: "SRR33216244",
    });
  });

  it("shares the resolved accessions, and the run subset only when it differs from the default selection", async () => {
    const catalog = await resolveEnaAccessions(" prjna1252738 ", { fetch: fixtureFetch });
    const all = new Set(catalog.runs.map((r) => r.runAccession));
    expect(enaDeepLinkFromCatalog(catalog, all)).toEqual({ accessions: ["PRJNA1252738"], runs: [] });
    expect(enaDeepLinkFromCatalog(catalog, new Set(["SRR33216256", "SRR33216244"]), "preset:d1.1")).toEqual({
      accessions: ["PRJNA1252738"],
      runs: ["SRR33216244", "SRR33216256"],
      panel: "preset:d1.1",
    });
  });
});
