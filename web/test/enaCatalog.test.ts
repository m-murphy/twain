/**
 * ENA catalog seam: accession text in, run catalog (or per-accession errors) out.
 *
 * Network calls go through an injected `fetch` that serves recorded ENA Portal `filereport`
 * responses from `test/fixtures/ena/`, so these tests are offline and deterministic. Other remote
 * integrations can copy the `fixtureFetch` pattern: route by URL, record the requests, and return
 * `Response` objects built from captured bodies.
 */
import { describe, expect, it } from "vitest";
import { resolveEnaAccessions } from "../src/lib/ena/catalog";
import srr11867614 from "./fixtures/ena/filereport-SRR11867614.tsv?raw";
import srr11867613 from "./fixtures/ena/filereport-SRR11867613.tsv?raw";
import srr000001ThreeFiles from "./fixtures/ena/filereport-SRR000001.tsv?raw";
import err499391SingleEnd from "./fixtures/ena/filereport-ERR499391.tsv?raw";
import err499386NoFastq from "./fixtures/ena/filereport-ERR499386.tsv?raw";
import headerOnly from "./fixtures/ena/filereport-header-only.tsv?raw";
import invalid400 from "./fixtures/ena/filereport-400.txt?raw";
import { classifyAccessions } from "../src/lib/ena/accessions";

type Route = string | { status: number; body: string } | "network";

/** A fake `fetch` keyed by the `accession` query parameter of a `filereport` request. */
function fixtureFetch(routes: Record<string, Route>) {
  const urls: string[] = [];
  const fn: typeof fetch = async (input) => {
    const url = new URL(String(input));
    urls.push(url.toString());
    const route = routes[url.searchParams.get("accession") ?? ""];
    if (route === undefined) throw new Error(`no fixture for ${url}`);
    if (route === "network") throw new TypeError("Failed to fetch");
    if (typeof route === "string") return new Response(route, { status: 200 });
    return new Response(route.body, { status: route.status });
  };
  return { fn, urls };
}

describe("resolveEnaAccessions", () => {
  it("lists pasted run accessions with sample alias, instrument, layout and size", async () => {
    const f = fixtureFetch({ SRR11867614: srr11867614, SRR11867613: srr11867613 });
    const res = await resolveEnaAccessions("SRR11867614 SRR11867613", { fetch: f.fn });
    expect(res.errors).toEqual([]);
    expect(res.runs.map((r) => [r.runAccession, r.sampleAlias, r.instrumentModel, r.libraryLayout, r.totalBytes])).toEqual([
      ["SRR11867614", "19CIxx00x0215PfB1191", "Illumina MiSeq", "PAIRED", 15812449 + 18074777],
      ["SRR11867613", "19xxxx00x0023PfB1191", "Illumina MiSeq", "PAIRED", 37086946 + 37727521],
    ]);
  });

  it("normalises case, version suffixes and separators, de-duplicates, and flags invalid tokens inline", async () => {
    const f = fixtureFetch({ SRR11867614: srr11867614, SRR11867613: srr11867613 });
    const res = await resolveEnaAccessions("srr11867614.1, SRR11867613\nnot-an-accession SRR11867614 ERA000001 9606", {
      fetch: f.fn,
    });
    expect(res.runs.map((r) => r.runAccession)).toEqual(["SRR11867614", "SRR11867613"]);
    expect(res.invalid).toEqual(["not-an-accession", "ERA000001", "9606"]);
    expect(f.urls).toHaveLength(2);
  });

  it("asks filereport for read_run TSV with the catalog field list and no custom headers", async () => {
    let init: RequestInit | undefined;
    const fn: typeof fetch = async (input, i) => {
      init = i;
      expect(String(input)).toBe(
        "https://www.ebi.ac.uk/ena/portal/api/filereport?accession=SRR11867614&result=read_run&format=tsv&fields=" +
          "run_accession%2Cstudy_accession%2Csecondary_study_accession%2Csample_accession%2Csecondary_sample_accession%2C" +
          "experiment_accession%2Csample_alias%2Csample_title%2Cstudy_title%2Cinstrument_platform%2Cinstrument_model%2C" +
          "library_layout%2Clibrary_strategy%2Clibrary_source%2Cread_count%2Cbase_count%2Cfastq_ftp%2Cfastq_bytes%2C" +
          "fastq_md5%2Cfirst_public"
      );
      return new Response(srr11867614);
    };
    await resolveEnaAccessions("SRR11867614", { fetch: fn });
    expect(init?.headers).toBeUndefined();
  });

  it("rewrites paired mates to HTTPS on ftp.sra.ebi.ac.uk with their sizes and MD5s", async () => {
    const res = await resolveEnaAccessions("SRR11867614", { fetch: fixtureFetch({ SRR11867614: srr11867614 }).fn });
    const run = res.runs[0]!;
    expect(run.availability).toBe("ok");
    if (run.availability !== "ok") return;
    expect(run.mates).toEqual([
      {
        url: "https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR118/014/SRR11867614/SRR11867614_1.fastq.gz",
        bytes: 15812449,
        md5: "052bbcdb980600ff9d7a8d42c72cc942",
      },
      {
        url: "https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR118/014/SRR11867614/SRR11867614_2.fastq.gz",
        bytes: 18074777,
        md5: "336ea6de88945c1fa733aac1bcd124bf",
      },
    ]);
    expect(run).toMatchObject({
      studyAccession: "PRJNA428490",
      secondaryStudyAccession: "SRP128900",
      sampleAccession: "SAMN15037156",
      experimentAccession: "SRX8418045",
      readCount: 167608,
    });
  });

  it("stages the _1/_2 mates of a three-file run and ignores the unsuffixed orphan", async () => {
    const res = await resolveEnaAccessions("SRR000001", { fetch: fixtureFetch({ SRR000001: srr000001ThreeFiles }).fn });
    const run = res.runs[0]!;
    expect(run.availability).toBe("ok");
    if (run.availability !== "ok") return;
    expect(run.mates.map((m) => m.url.split("/").pop())).toEqual(["SRR000001_1.fastq.gz", "SRR000001_2.fastq.gz"]);
    expect(run.mates.map((m) => m.bytes)).toEqual([23319983, 27237256]);
  });

  it("shows single-end and no-public-FASTQ runs with a reason", async () => {
    const f = fixtureFetch({ ERR499391: err499391SingleEnd, ERR499386: err499386NoFastq });
    const res = await resolveEnaAccessions("ERR499391 ERR499386", { fetch: f.fn });
    expect(res.runs.map((r) => [r.runAccession, r.availability])).toEqual([
      ["ERR499391", "single-end"],
      ["ERR499386", "no-public-fastq"],
    ]);
    for (const r of res.runs) expect(r.availability !== "ok" && r.reason).toBeTruthy();
  });

  it("marks runs with unexpected files or a non-ENA host as unexpected-files", async () => {
    const rewrite = (tsv: string, from: string, to: string) => tsv.split(from).join(to);
    const twoR1 = rewrite(srr11867614, "SRR11867614_2.fastq.gz", "SRR11867614_1b_1.fastq.gz");
    const otherHost = rewrite(srr11867614, "ftp.sra.ebi.ac.uk/vol1/fastq/SRR118/014/SRR11867614/SRR11867614_2", "evil.example.com/SRR11867614_2");
    const a = await resolveEnaAccessions("SRR11867614", { fetch: fixtureFetch({ SRR11867614: twoR1 }).fn });
    const b = await resolveEnaAccessions("SRR11867614", { fetch: fixtureFetch({ SRR11867614: otherHost }).fn });
    expect(a.runs[0]).toMatchObject({ availability: "unexpected-files", reason: expect.stringMatching(/_1 and one _2/) });
    expect(b.runs[0]).toMatchObject({ availability: "unexpected-files", reason: expect.stringMatching(/ftp\.sra\.ebi\.ac\.uk/) });
  });

  it("maps HTTP 400, a header-only body and network failures to readable per-accession errors", async () => {
    const f = fixtureFetch({
      SRR11867614: srr11867614,
      SRR10000001: { status: 400, body: invalid400 },
      SRR10000002: headerOnly,
      SRR10000003: "network",
      SRR10000004: { status: 503, body: "" },
    });
    const res = await resolveEnaAccessions("SRR10000001 SRR10000002 SRR10000003 SRR10000004 SRR11867614", { fetch: f.fn });
    expect(res.runs.map((r) => r.runAccession)).toEqual(["SRR11867614"]);
    expect(res.errors.map((e) => [e.accession, e.reason])).toEqual([
      ["SRR10000001", "invalid-accession"],
      ["SRR10000002", "no-public-reads"],
      ["SRR10000003", "network"],
      ["SRR10000004", "http"],
    ]);
    expect(res.errors[0]!.message).toBe(
      "SRR10000001: ENA rejected this accession. Accession(s) SRR1 not valid for search requests on read_run data."
    );
    expect(res.errors[1]!.message).toMatch(/no public reads/);
    expect(res.errors[2]!.message).toMatch(/browser blocked the request or the network is unavailable/);
  });

  it("recognises study, sample and experiment accessions but resolves only runs by default", async () => {
    const res = await resolveEnaAccessions("PRJNA428490 SAMN15037156 SRX8418045", { fetch: fixtureFetch({}).fn });
    expect(res.runs).toEqual([]);
    expect(res.errors.map((e) => [e.accession, e.reason])).toEqual([
      ["PRJNA428490", "unsupported-kind"],
      ["SAMN15037156", "unsupported-kind"],
      ["SRX8418045", "unsupported-kind"],
    ]);
  });

  it("de-duplicates runs returned by more than one accession", async () => {
    const both = srr11867614 + srr11867613.split("\n").slice(1).join("\n");
    const f = fixtureFetch({ SRR11867614: both, SRR11867613: srr11867613 });
    const res = await resolveEnaAccessions("SRR11867614 SRR11867613", { fetch: f.fn });
    expect(res.runs.map((r) => r.runAccession)).toEqual(["SRR11867614", "SRR11867613"]);
  });

  it("stamps each run with the UTC time its filereport answered", async () => {
    const f = fixtureFetch({ SRR11867614: srr11867614, SRR11867613: srr11867613 });
    const times = ["2026-12-03T10:00:00.000Z", "2026-12-03T10:00:02.500Z"];
    let call = 0;
    const res = await resolveEnaAccessions("SRR11867614 SRR11867613", {
      fetch: f.fn,
      now: () => new Date(times[call++]!),
    });
    expect(res.runs.map((r) => r.queriedAt)).toEqual(times);
  });
});

describe("classifyAccessions", () => {
  it("classifies every ENA accession family", () => {
    const res = classifyAccessions(
      "PRJNA428490 PRJEB6285 SRP128900 ERP000001 DRP000001 SRX8418045 SAMN15037156 SAMEA749883 SAMD00000001 SRS6729676 SRR11867614 ERR000001 DRR000001"
    );
    expect(res.invalid).toEqual([]);
    expect(res.accessions.map((a) => a.kind)).toEqual([
      "study", "study", "study", "study", "study",
      "experiment",
      "sample", "sample", "sample", "sample",
      "run", "run", "run",
    ]);
  });
});
