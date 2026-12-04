/** ENA catalog: accession text in, run catalog (or per-accession errors) out, over recorded `filereport` fixtures. */
import { describe, expect, it } from "vitest";
import { resolveEnaAccessions } from "../src/lib/ena/catalog";
import { CURATED_EXAMPLES } from "../src/lib/ena/curatedExamples";
import { enaUnreachableMessage, parseEnaTsv } from "../src/lib/ena/portalApi";
import { PANEL_PRESETS } from "../src/panels/catalog";
import srr11867614 from "./fixtures/ena/filereport-SRR11867614.tsv?raw";
import srr11867613 from "./fixtures/ena/filereport-SRR11867613.tsv?raw";
import srr000001ThreeFiles from "./fixtures/ena/filereport-SRR000001.tsv?raw";
import err499391SingleEnd from "./fixtures/ena/filereport-ERR499391.tsv?raw";
import err499386NoFastq from "./fixtures/ena/filereport-ERR499386.tsv?raw";
import headerOnly from "./fixtures/ena/filereport-header-only.tsv?raw";
import invalid400 from "./fixtures/ena/filereport-400.txt?raw";
import prjna1252738 from "./fixtures/ena/filereport-PRJNA1252738.tsv?raw";
import srp128900 from "./fixtures/ena/filereport-SRP128900.tsv?raw";
import srx8418045 from "./fixtures/ena/filereport-SRX8418045.tsv?raw";
import samn15037156 from "./fixtures/ena/filereport-SAMN15037156.tsv?raw";
import { classifyAccession, classifyAccessions, unsupportedAccessionHint } from "../src/lib/ena/accessions";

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
    let url: URL | undefined;
    let init: RequestInit | undefined;
    const fn: typeof fetch = async (input, i) => {
      url = new URL(String(input));
      init = i;
      return new Response(srr11867614);
    };
    await resolveEnaAccessions("SRR11867614", { fetch: fn });
    expect(`${url!.origin}${url!.pathname}`).toBe("https://www.ebi.ac.uk/ena/portal/api/filereport");
    expect(Object.fromEntries(url!.searchParams)).toMatchObject({ accession: "SRR11867614", result: "read_run", format: "tsv" });
    expect(url!.searchParams.get("fields")!.split(",")).toEqual(
      expect.arrayContaining(["run_accession", "sample_alias", "study_title", "library_strategy", "fastq_ftp", "fastq_bytes", "fastq_md5"])
    );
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
    });
    const res = await resolveEnaAccessions("SRR10000001 SRR10000002 SRR10000003 SRR11867614", { fetch: f.fn });
    expect(res.runs.map((r) => r.runAccession)).toEqual(["SRR11867614"]);
    expect(res.errors.map((e) => [e.accession, e.reason])).toEqual([
      ["SRR10000001", "invalid-accession"],
      ["SRR10000002", "no-public-reads"],
      ["SRR10000003", "network"],
    ]);
    expect(res.errors[0]!.message).toBe(
      "SRR10000001: ENA rejected this accession. Accession(s) SRR1 not valid for search requests on read_run data."
    );
    expect(res.errors[1]!.message).toMatch(/no public reads/);
    expect(res.errors[2]!.message).toMatch(/SRR10000003: The browser blocked access to ENA/);
  });

  it("merges a study, one of its experiments, a sample and a run into one de-duplicated catalog", async () => {
    const f = fixtureFetch({
      SRP128900: srp128900,
      SRX8418045: srx8418045,
      SAMN15037156: samn15037156,
      SRR11867613: srr11867613,
      PRJNA1252738: prjna1252738,
    });
    const res = await resolveEnaAccessions("SRX8418045 SRP128900 SAMN15037156 SRR11867613 PRJNA1252738", { fetch: f.fn });
    expect(res.errors).toEqual([]);
    expect(res.runs.map((r) => r.runAccession)).toEqual([
      "SRR11867614",
      "SRR18550801", "SRR18550804",
      "SRR11867613",
      "SRR33216244", "SRR33216256", "SRR33216283", "SRR33216294", "SRR33216233", "SRR33216241",
    ]);
    expect(res.resolved).toEqual([
      { accession: "SRX8418045", kind: "experiment", runCount: 1 },
      { accession: "SRP128900", kind: "study", runCount: 3 },
      { accession: "SAMN15037156", kind: "sample", runCount: 1 },
      { accession: "SRR11867613", kind: "run", runCount: 1 },
      { accession: "PRJNA1252738", kind: "study", runCount: 6 },
    ]);
    const studyRuns = res.runs.filter((r) => r.studyAccession === "PRJNA1252738");
    expect(studyRuns[0]).toMatchObject({
      studyTitle: expect.stringMatching(/^Performance of Molecular Inversion Probe DR23K/),
      libraryStrategy: "AMPLICON",
    });
    expect(studyRuns[4]!.libraryStrategy).toBe("Targeted-Capture");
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

/** One `filereport` body per synthetic run accession, built from a real row. */
function syntheticRun(acc: string): string {
  const [header, row] = srr11867614.split("\n");
  return `${header}\n${row!.split("SRR11867614").join(acc)}\n`;
}

describe("resolveEnaAccessions over many accessions", () => {
  it("keeps at most 4 filereport requests in flight and returns runs in input order", async () => {
    const accs = ["SRR20000001", "SRR20000002", "SRR20000003", "SRR20000004", "SRR20000005", "SRR20000006", "SRR20000007"];
    let inFlight = 0;
    let maxInFlight = 0;
    const waiting: Array<() => void> = [];
    const fn: typeof fetch = async (input) => {
      const acc = new URL(String(input)).searchParams.get("accession")!;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((release) => waiting.push(release));
      inFlight--;
      return new Response(syntheticRun(acc));
    };
    const pending = resolveEnaAccessions(accs.join(" "), { fetch: fn });
    // Release the newest request first so completion order differs from input order.
    while (waiting.length > 0 || inFlight > 0) {
      await new Promise((r) => setTimeout(r, 0));
      waiting.pop()?.();
    }
    const res = await pending;
    expect(maxInFlight).toBe(4);
    expect(res.runs.map((r) => r.runAccession)).toEqual(accs);
  });

  it("reports progress as each accession settles", async () => {
    const f = fixtureFetch({ SRR11867614: srr11867614, SRR11867613: srr11867613, SRR10000003: "network" });
    const seen: Array<[number, number]> = [];
    await resolveEnaAccessions("SRR11867614 SRR11867613 SRR10000003", {
      fetch: f.fn,
      onProgress: (done, total) => seen.push([done, total]),
    });
    expect(seen.at(-1)).toEqual([3, 3]);
    expect(seen.map(([d]) => d)).toEqual([1, 2, 3]);
  });
});

describe("resolveEnaAccessions back-off", () => {
  /** Serves each accession's responses in order; the last one repeats. */
  function sequenceFetch(steps: Record<string, Response[]>) {
    const calls: string[] = [];
    const fn: typeof fetch = async (input) => {
      const acc = new URL(String(input)).searchParams.get("accession")!;
      calls.push(acc);
      const queue = steps[acc]!;
      return (queue.length > 1 ? queue.shift() : queue[0])!.clone();
    };
    return { fn, calls };
  }

  /** A fetch that never settles until its signal aborts. */
  const hang: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));

  it("waits and retries after HTTP 429, honouring Retry-After", async () => {
    const f = sequenceFetch({
      SRR11867614: [new Response("", { status: 429, headers: { "Retry-After": "3" } }), new Response(srr11867614)],
    });
    const sleeps: number[] = [];
    const res = await resolveEnaAccessions("SRR11867614", { fetch: f.fn, sleep: async (ms) => void sleeps.push(ms) });
    expect(res.errors).toEqual([]);
    expect(res.runs.map((r) => r.runAccession)).toEqual(["SRR11867614"]);
    expect(sleeps).toEqual([3000]);
  });

  it("backs off exponentially on 5xx and reports the accession after 3 attempts", async () => {
    const f = sequenceFetch({ SRR11867614: [new Response("", { status: 503 })], SRR11867613: [new Response(srr11867613)] });
    const sleeps: number[] = [];
    const res = await resolveEnaAccessions("SRR11867614 SRR11867613", {
      fetch: f.fn,
      sleep: async (ms) => void sleeps.push(ms),
    });
    expect(f.calls.filter((c) => c === "SRR11867614")).toHaveLength(3);
    expect(sleeps).toEqual([1000, 2000]);
    expect(res.runs.map((r) => r.runAccession)).toEqual(["SRR11867613"]);
    expect(res.errors).toEqual([
      { accession: "SRR11867614", reason: "http", message: expect.stringMatching(/^SRR11867614: ENA returned HTTP 503/) },
    ]);
  });

  it("does not retry a rejected accession (HTTP 400)", async () => {
    const f = sequenceFetch({ SRR10000001: [new Response(invalid400, { status: 400 })] });
    const res = await resolveEnaAccessions("SRR10000001", { fetch: f.fn, sleep: async () => {} });
    expect(f.calls).toHaveLength(1);
    expect(res.errors[0]!.reason).toBe("invalid-accession");
  });

  it("gives up on a request that exceeds the timeout and reports it as a network error", async () => {
    const res = await resolveEnaAccessions("SRR11867614", { fetch: hang, timeoutMs: 5 });
    expect(res.errors).toEqual([
      { accession: "SRR11867614", reason: "network", message: expect.stringMatching(/timed out/) },
    ]);
  });

  it("rejects with an AbortError when the caller aborts", async () => {
    const ctrl = new AbortController();
    const pending = resolveEnaAccessions("SRR11867614", { fetch: hang, signal: ctrl.signal });
    ctrl.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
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

  it("rejects GEO-only IDs and says which linked accession to paste instead", () => {
    const res = classifyAccessions("GSE123456 gsm7654321 GDS1234 PRJNA428490");
    expect(res.invalid).toEqual(["GSE123456", "gsm7654321", "GDS1234"]);
    expect(res.accessions.map((a) => a.accession)).toEqual(["PRJNA428490"]);
    expect(unsupportedAccessionHint("GSE123456")).toMatch(/GEO series.*BioProject \(PRJNA…\) or SRA study \(SRP…\)/);
    expect(unsupportedAccessionHint("gsm7654321")).toMatch(/GEO sample.*SRX…|SRR…|SAMN…/);
    expect(unsupportedAccessionHint("GDS1234")).toMatch(/GEO/);
    expect(unsupportedAccessionHint("PRJNA428490")).toBeNull();
    expect(unsupportedAccessionHint("hello")).toBeNull();
  });
});

describe("parseEnaTsv", () => {
  it("keys each row by the header, trimming cells and reading missing cells as empty", () => {
    expect(parseEnaTsv("run_accession\tfastq_md5\r\nSRR1 \tabc\nSRR2\n")).toEqual([
      { run_accession: "SRR1", fastq_md5: "abc" },
      { run_accession: "SRR2", fastq_md5: "" },
    ]);
    expect(parseEnaTsv("")).toEqual([]);
  });
});

describe("enaUnreachableMessage", () => {
  const url = "https://www.ebi.ac.uk/ena/portal/api/filereport?accession=SRR1";

  it("says the browser blocked access to ENA and suggests checking the connection and blockers", () => {
    const message = enaUnreachableMessage(url);
    expect(message).toMatch(/browser blocked access to ENA/);
    expect(message).toMatch(/connection/);
    expect(message).toMatch(/content blocker/);
    expect(message).toContain("https://www.ebi.ac.uk");
    // The deployed policy allows ENA, so there's no self-hosting hint.
    expect(message).not.toMatch(/VITE_EXTRA_CONNECT_ORIGINS/);
  });

  it("adds a self-hosting hint when the Content Security Policy doesn't allow the origin", () => {
    const message = enaUnreachableMessage(url, ["'self'"]);
    expect(message).toMatch(/Content Security Policy doesn't allow https:\/\/www\.ebi\.ac\.uk/);
    expect(message).toMatch(/VITE_EXTRA_CONNECT_ORIGINS/);
  });
});

describe("curated ENA examples", () => {
  it("lists only valid run accessions, consistent counts and embedded panel presets", () => {
    const presets = new Set(PANEL_PRESETS.map((p) => p.id));
    for (const ex of CURATED_EXAMPLES) {
      for (const r of ex.runs) expect(classifyAccession(r.run)?.kind).toBe("run");
      expect(new Set(ex.runs.map((r) => r.run)).size).toBe(ex.runs.length);
      if (ex.panelHint) expect(presets.has(ex.panelHint)).toBe(true);
      for (const acc of ex.full?.accessions ?? []) expect(classifyAccession(acc)).not.toBeNull();
    }
    expect(new Set(CURATED_EXAMPLES.map((e) => e.id)).size).toBe(CURATED_EXAMPLES.length);
  });
});
