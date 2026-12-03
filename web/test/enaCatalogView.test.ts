/**
 * ENA catalog view seam (pure): catalog runs in → filtered/sorted rows, selection, selection
 * summary and warnings out. Rows come from the recorded `filereport` fixtures via the catalog seam.
 */
import { describe, expect, it } from "vitest";
import { resolveEnaAccessions, type EnaRun } from "../src/lib/ena/catalog";
import {
  catalogFacets,
  catalogStudies,
  clearVisible,
  defaultSelection,
  pageOf,
  selectionWarnings,
  selectVisible,
  summariseSelection,
  toggleRun,
  viewCatalog,
  type CatalogFilter,
} from "../src/lib/ena/catalogView";
import prjna1252738 from "./fixtures/ena/filereport-PRJNA1252738.tsv?raw";
import srp128900 from "./fixtures/ena/filereport-SRP128900.tsv?raw";
import err499391SingleEnd from "./fixtures/ena/filereport-ERR499391.tsv?raw";
import err499386NoFastq from "./fixtures/ena/filereport-ERR499386.tsv?raw";

const MiB = 1024 * 1024;

async function catalog(): Promise<EnaRun[]> {
  const bodies: Record<string, string> = {
    PRJNA1252738: prjna1252738,
    SRP128900: srp128900,
    ERR499391: err499391SingleEnd,
    ERR499386: err499386NoFastq,
  };
  const fn: typeof fetch = async (input) =>
    new Response(bodies[new URL(String(input)).searchParams.get("accession")!]);
  const res = await resolveEnaAccessions("PRJNA1252738 SRP128900 ERR499391 ERR499386", { fetch: fn });
  expect(res.errors).toEqual([]);
  return res.runs;
}

const noFilter: CatalogFilter = { query: "", instruments: [], strategies: [] };
const byInput = { key: "input", dir: "asc" } as const;
const accs = (rows: readonly EnaRun[]) => rows.map((r) => r.runAccession);

describe("viewCatalog", () => {
  it("searches accessions, sample alias and titles case-insensitively", async () => {
    const runs = await catalog();
    expect(accs(viewCatalog(runs, { ...noFilter, query: "uganda" }, byInput))).toEqual(["SRR33216241"]);
    expect(accs(viewCatalog(runs, { ...noFilter, query: "srs6729676" }, byInput))).toEqual(["SRR11867614"]);
    expect(accs(viewCatalog(runs, { ...noFilter, query: "SRX8418045" }, byInput))).toEqual(["SRR11867614"]);
    expect(viewCatalog(runs, { ...noFilter, query: "resistance surveillance" }, byInput)).toHaveLength(3);
    expect(viewCatalog(runs, { ...noFilter, query: "SRP579777" }, byInput)).toHaveLength(6);
  });

  it("filters by instrument and library strategy", async () => {
    const runs = await catalog();
    const amplicon = viewCatalog(runs, { ...noFilter, strategies: ["AMPLICON"] }, byInput);
    expect(accs(amplicon)).toEqual([
      "SRR33216244", "SRR33216256", "SRR33216283", "SRR33216294", "SRR11867614", "SRR18550801", "SRR18550804",
    ]);
    const capture = viewCatalog(runs, { ...noFilter, instruments: ["Illumina MiSeq"], strategies: ["Targeted-Capture"] }, byInput);
    expect(accs(capture)).toEqual(["SRR33216233", "SRR33216241"]);
  });

  it("sorts by size and read count in either direction, unknown counts last", async () => {
    const runs = (await catalog()).filter((r) => r.studyAccession === "PRJNA1252738");
    expect(accs(viewCatalog(runs, noFilter, { key: "size", dir: "asc" }))).toEqual([
      "SRR33216241", "SRR33216256", "SRR33216294", "SRR33216233", "SRR33216283", "SRR33216244",
    ]);
    expect(accs(viewCatalog(runs, noFilter, { key: "size", dir: "desc" }))[0]).toBe("SRR33216244");
    const withUnknown = runs.map((r, i) => (i === 0 ? { ...r, readCount: null } : r));
    expect(accs(viewCatalog(withUnknown, noFilter, { key: "reads", dir: "asc" })).at(-1)).toBe("SRR33216244");
    expect(accs(viewCatalog(withUnknown, noFilter, { key: "reads", dir: "desc" })).at(-1)).toBe("SRR33216244");
  });

  it("sorts by sample name", async () => {
    const runs = (await catalog()).filter((r) => r.studyAccession === "PRJNA1252738");
    expect(viewCatalog(runs, noFilter, { key: "sample", dir: "asc" }).map((r) => r.sampleAlias)).toEqual([
      "AG-07-016", "AG-07-019", "AG-07-038", "AG-07-073", "AG-07-073-Uganda-UCSF-1", "AG-07-078-PRX-07-030-1",
    ]);
  });
});

describe("viewCatalog sorting by the remaining columns", () => {
  it("sorts by sample accession", async () => {
    const runs = (await catalog()).filter((r) => r.studyAccession === "PRJNA428490");
    expect(accs(viewCatalog(runs, noFilter, { key: "sampleAccession", dir: "asc" }))).toEqual([
      "SRR11867614", "SRR18550801", "SRR18550804",
    ]);
    expect(accs(viewCatalog(runs, noFilter, { key: "sampleAccession", dir: "desc" }))).toEqual([
      "SRR18550804", "SRR18550801", "SRR11867614",
    ]);
  });

  it("sorts by chemistry, runs without a hint last", async () => {
    const runs = (await catalog()).map((r) =>
      r.runAccession === "SRR18550804" ? { ...r, instrumentModel: "NextSeq 500", chemistryHint: "2colour" as const } : r
    );
    const asc = accs(viewCatalog(runs, noFilter, { key: "chemistry", dir: "asc" }));
    expect(asc[0]).toBe("SRR18550804");
    expect(asc.slice(-2)).toEqual(["ERR499391", "ERR499386"]);
    const desc = accs(viewCatalog(runs, noFilter, { key: "chemistry", dir: "desc" }));
    expect(desc.at(-3)).toBe("SRR18550804");
    expect(desc.slice(-2)).toEqual(["ERR499391", "ERR499386"]);
  });

  it("sorts by layout and by status", async () => {
    const runs = await catalog();
    expect(accs(viewCatalog(runs, noFilter, { key: "layout", dir: "desc" })).slice(0, 2)).toEqual(["ERR499391", "ERR499386"]);
    const byStatus = accs(viewCatalog(runs, noFilter, { key: "status", dir: "asc" }));
    // Stageable runs first, then the unavailable ones by reason.
    expect(byStatus.slice(-2)).toEqual(["ERR499386", "ERR499391"]);
    expect(accs(viewCatalog(runs, noFilter, { key: "status", dir: "desc" })).slice(0, 2)).toEqual(["ERR499391", "ERR499386"]);
  });
});

describe("catalogFacets and catalogStudies", () => {
  it("lists instruments and strategies with counts", async () => {
    const facets = catalogFacets(await catalog());
    expect(facets.strategies).toEqual([
      { value: "AMPLICON", count: 7 },
      { value: "Targeted-Capture", count: 2 },
      { value: "WGS", count: 2 },
    ]);
    expect(facets.instruments.map((f) => f.value)).toContain("Illumina MiSeq");
  });

  it("names each study with its title and run count", async () => {
    const studies = catalogStudies(await catalog());
    expect(studies.slice(0, 2)).toEqual([
      { accession: "PRJNA1252738", title: expect.stringMatching(/^Performance of Molecular Inversion Probe/), runCount: 6 },
      { accession: "PRJNA428490", title: "Malaria Resistance Surveillance (MaRS)", runCount: 3 },
    ]);
  });
});

describe("selection", () => {
  it("select-all and clear-all touch only the filtered, selectable rows", async () => {
    const runs = await catalog();
    const start = new Set(["SRR11867614"]);
    const wgs = viewCatalog(runs, { ...noFilter, strategies: ["WGS"] }, byInput);
    expect(wgs.every((r) => r.availability !== "ok")).toBe(true);
    expect(selectVisible(start, wgs)).toEqual(start);

    const capture = viewCatalog(runs, { ...noFilter, strategies: ["Targeted-Capture"] }, byInput);
    const selected = selectVisible(start, capture);
    expect([...selected].sort()).toEqual(["SRR11867614", "SRR33216233", "SRR33216241"]);
    expect([...clearVisible(selected, capture)]).toEqual(["SRR11867614"]);
  });

  it("toggles a selectable run and refuses an unselectable one", async () => {
    const runs = await catalog();
    const single = runs.find((r) => r.runAccession === "ERR499391")!;
    const paired = runs.find((r) => r.runAccession === "SRR11867614")!;
    expect(toggleRun(new Set(), single).size).toBe(0);
    expect([...toggleRun(new Set(), paired)]).toEqual(["SRR11867614"]);
    expect(toggleRun(new Set(["SRR11867614"]), paired).size).toBe(0);
  });

  it("selects every stageable run of a small catalog by default and none of a large one", async () => {
    const runs = await catalog();
    expect(defaultSelection(runs).size).toBe(9);
    const big: EnaRun[] = Array.from({ length: 500 }, (_, i) => ({ ...runs[0]!, runAccession: `SRR9${i}` }));
    expect(defaultSelection(big).size).toBe(0);
  });
});

describe("pageOf", () => {
  it("slices a page and clamps an out-of-range page", () => {
    const rows = Array.from({ length: 250 }, (_, i) => i);
    expect(pageOf(rows, 0, 100)).toMatchObject({ page: 0, pageCount: 3, start: 0 });
    expect(pageOf(rows, 2, 100).rows).toHaveLength(50);
    expect(pageOf(rows, 9, 100)).toMatchObject({ page: 2, start: 200 });
    expect(pageOf([], 3, 100)).toMatchObject({ page: 0, pageCount: 1, rows: [] });
  });
});

describe("summariseSelection", () => {
  /** A stageable run with the given mate sizes in MiB. */
  async function sized(acc: string, r1MiB: number, r2MiB: number): Promise<EnaRun> {
    const base = (await catalog()).find((r) => r.runAccession === "SRR11867614")!;
    if (base.availability !== "ok") throw new Error("fixture run should be stageable");
    return {
      ...base,
      runAccession: acc,
      totalBytes: (r1MiB + r2MiB) * MiB,
      mates: [
        { ...base.mates[0], bytes: r1MiB * MiB },
        { ...base.mates[1], bytes: r2MiB * MiB },
      ],
    };
  }

  it("totals bytes and estimates download plus demux time across in-flight samples", async () => {
    const runs = [await sized("SRR1", 50, 50), await sized("SRR2", 50, 50)];
    const s = summariseSelection(runs, {
      concurrency: 2,
      downloadBytesPerSec: 10 * MiB,
      demuxBytesPerSec: 10 * MiB,
    });
    expect(s.runCount).toBe(2);
    expect(s.totalBytes).toBe(200 * MiB);
    // Each 100 MiB sample: 10 s download + 10 s demux; two run side by side.
    expect(s.etaSeconds).toBe(20);
  });

  it("puts peak temp usage at the largest samples that can be in flight together", async () => {
    const runs = [await sized("SRR1", 10, 10), await sized("SRR2", 300, 200), await sized("SRR3", 40, 60), await sized("SRR4", 5, 5)];
    const s = summariseSelection(runs, { concurrency: 2 });
    expect(s.peakTempBytes).toBe(600 * MiB);
    expect(s.quotaWarning).toBeNull();
  });

  it("warns when peak temp usage exceeds the free browser storage", async () => {
    const runs = [await sized("SRR1", 300, 200), await sized("SRR2", 40, 60)];
    const tight = summariseSelection(runs, { concurrency: 2, storage: { quota: 1000 * MiB, usage: 500 * MiB } });
    expect(tight.quotaWarning).toMatch(/600 MB.*500 MB/);
    const roomy = summariseSelection(runs, { concurrency: 2, storage: { quota: 2000 * MiB, usage: 500 * MiB } });
    expect(roomy.quotaWarning).toBeNull();
  });

  it("counts the Pass-1 evidence kept for every selected sample on top of the peak temp files", async () => {
    const runs = [await sized("SRR1", 300, 200), await sized("SRR2", 40, 60), await sized("SRR3", 1, 1)];
    const opts = { concurrency: 2, evidenceBytesPerSample: 4 * MiB };
    const s = summariseSelection(runs, opts);
    expect(s.peakTempBytes).toBe(600 * MiB);
    expect(s.evidenceBytes).toBe(12 * MiB);
    // 605 MiB free covers the temp files alone but not temp files plus evidence.
    const tight = summariseSelection(runs, { ...opts, storage: { quota: 1105 * MiB, usage: 500 * MiB } });
    expect(tight.quotaWarning).toMatch(/evidence/);
    const roomy = summariseSelection(runs, { ...opts, storage: { quota: 1112 * MiB, usage: 500 * MiB } });
    expect(roomy.quotaWarning).toBeNull();
  });

  it("is empty for no selection", () => {
    expect(summariseSelection([], {})).toMatchObject({ runCount: 0, totalBytes: 0, etaSeconds: 0, peakTempBytes: 0 });
  });
});

describe("selectionWarnings", () => {
  const kinds = (rows: readonly EnaRun[]) => selectionWarnings(rows).map((w) => w.kind);

  it("warns about a selection spanning studies", async () => {
    const runs = await catalog();
    const two = runs.filter((r) => r.runAccession === "SRR33216244" || r.runAccession === "SRR11867614");
    expect(kinds(two)).toEqual(["mixed-study"]);
    expect(selectionWarnings(two)[0]!.message).toMatch(/PRJNA1252738.*PRJNA428490/);
    expect(kinds(two.slice(0, 1))).toEqual([]);
  });

  it("flags non-AMPLICON library strategies", async () => {
    const runs = (await catalog()).filter((r) => r.studyAccession === "PRJNA1252738");
    const w = selectionWarnings(runs);
    expect(w.map((x) => x.kind)).toEqual(["non-amplicon"]);
    expect(w[0]!.message).toMatch(/2 runs.*Targeted-Capture/);
  });

  it("warns about mixed 2-colour and 4-colour chemistry", async () => {
    const runs = (await catalog()).filter((r) => r.studyAccession === "PRJNA428490");
    expect(kinds(runs)).toEqual([]);
    const mixed: EnaRun[] = [runs[0]!, { ...runs[1]!, instrumentModel: "NextSeq 550", chemistryHint: "2colour" }];
    expect(kinds(mixed)).toEqual(["mixed-chemistry"]);
    expect(selectionWarnings(mixed)[0]!.message).toMatch(/1 2-colour run and 1 4-colour run/);
    const unknown: EnaRun[] = [runs[0]!, { ...runs[1]!, instrumentModel: "454 GS 20", chemistryHint: undefined }];
    expect(kinds(unknown)).toEqual([]);
  });
});
