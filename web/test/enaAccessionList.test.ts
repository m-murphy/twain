/**
 * Accession list seam: ENA runs (from the catalog or a finished run's input sources) in, the plain
 * text a methods section cites out.
 */
import { describe, expect, it } from "vitest";
import {
  enaAccessionList,
  enaAccessionListFromInputSources,
  enaAccessionListFromRuns,
} from "../src/lib/ena/accessionList";
import { resolveEnaAccessions } from "../src/lib/ena/catalog";
import type { InputSourceRecord } from "../src/types";
import srr11867614 from "./fixtures/ena/filereport-SRR11867614.tsv?raw";

function record(sample: string, attributes: Record<string, string>, provider: InputSourceRecord["provider"] = "ena") {
  const r: InputSourceRecord = { sample, provider, mates: [], attributes };
  return r;
}

describe("enaAccessionList", () => {
  it("lists runs under their study, with the secondary study accession, runs sorted", () => {
    expect(
      enaAccessionList([
        { study: "PRJNA428490", secondaryStudy: "SRP128900", run: "SRR11867614" },
        { study: "PRJEB6285", secondaryStudy: "ERP005801", run: "ERR499391" },
        { study: "PRJNA428490", secondaryStudy: "SRP128900", run: "SRR11867613" },
        { study: "PRJNA428490", secondaryStudy: "SRP128900", run: "SRR11867614" },
      ])
    ).toBe(
      [
        "PRJNA428490 (SRP128900): SRR11867613, SRR11867614",
        "PRJEB6285 (ERP005801): ERR499391",
      ].join("\n")
    );
  });

  it("lists runs with no recorded study on their own line", () => {
    expect(
      enaAccessionList([
        { run: "SRR2" },
        { study: "PRJNA1", run: "SRR1" },
        { run: "SRR10" },
      ])
    ).toBe(["PRJNA1: SRR1", "Runs: SRR2, SRR10"].join("\n"));
  });

  it("is empty for no runs", () => {
    expect(enaAccessionList([])).toBe("");
  });

  it("reads a finished run's ENA input sources and skips other providers", () => {
    expect(
      enaAccessionListFromInputSources([
        record("S1", { study_accession: "PRJNA428490", secondary_study_accession: "SRP128900", run_accession: "SRR11867614" }),
        record("local1", { run_accession: "not-ena" }, "local"),
        record("S2", { study_accession: "PRJNA428490", run_accession: "SRR11867613" }),
        record("S3", { study_accession: "PRJNA428490" }),
      ])
    ).toBe("PRJNA428490 (SRP128900): SRR11867613, SRR11867614");
  });

  it("reads catalog runs", async () => {
    const fn: typeof fetch = async () => new Response(srr11867614);
    const { runs } = await resolveEnaAccessions("SRR11867614", { fetch: fn });
    expect(enaAccessionListFromRuns(runs)).toBe("PRJNA428490 (SRP128900): SRR11867614");
  });
});
