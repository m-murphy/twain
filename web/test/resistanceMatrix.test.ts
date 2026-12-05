import { describe, expect, it } from "vitest";
import { resolveCohort } from "../src/lib/resistance/aggregate";
import { buildMatrixColumns, buildMatrixModel, groupMatrixColumns, buildTargetCodonIndex, codonRanges, parseTargetBreakdown, summarizeSampleResistance, type MatrixModelInput } from "../src/lib/resistance/matrix";
import type { SampleQcRow } from "../src/types";
import type { ControlValidationRow } from "../src/lib/resistanceBundle";
import { call, profCall } from "./resistanceFixtures";

const calls = [
  call("S1", "dhfr:108", "MUT", { N: 1 }, { group: "sp", sensitive_aa: "S" }),
  call("S1", "crt:220", "WT", { A: 1 }, { sensitive_aa: "A" }),
  call("S1", "crt:76", "WT", { K: 1 }),
  call("S1", "crt:72", "WT", { C: 1 }, { sensitive_aa: "C" }),
  call("S1", "k13:580", "WT", { C: 1 }, { group: "artemisinin", sensitive_aa: "C" }),
];
const profiles = [
  profCall("S1", "sp_quintuple", "CONFIRMED"),
  profCall("S1", "mdr1_nfd", "POSSIBLE"),
  profCall("S1", "dhfr_triple", "ABSENT"),
];

describe("buildMatrixColumns", () => {
  it("orders key-marker columns by drug class, gene and codon, grouped under gene headers", () => {
    const { columns, groups } = buildMatrixColumns({ calls, profiles, keyMarkersOnly: true, showComposites: false, gene: "all" });
    expect(columns.map((c) => c.key)).toEqual(["k13:580", "crt:72", "crt:76", "dhfr:108"]);
    expect(groups).toEqual([
      { kind: "gene", label: "k13", span: 1 },
      { kind: "gene", label: "crt", span: 2 },
      { kind: "gene", label: "dhfr", span: 1 },
    ]);
  });

  it("includes every codon in scope when key markers only is off, and honours the gene filter", () => {
    expect(buildMatrixColumns({ calls, profiles, keyMarkersOnly: false, showComposites: false, gene: "all" }).columns.map((c) => c.key)).toEqual([
      "k13:580",
      "crt:72",
      "crt:76",
      "crt:220",
      "dhfr:108",
    ]);
    expect(buildMatrixColumns({ calls, profiles, keyMarkersOnly: false, showComposites: false, gene: "crt" }).columns.map((c) => c.key)).toEqual([
      "crt:72",
      "crt:76",
      "crt:220",
    ]);
  });

  it("appends composite profile columns in catalog order after the markers", () => {
    const { columns, groups } = buildMatrixColumns({ calls, profiles, keyMarkersOnly: true, showComposites: true, gene: "all" });
    expect(columns.slice(4).map((c) => c.key)).toEqual(["profile:dhfr_triple", "profile:sp_quintuple", "profile:mdr1_nfd"]);
    expect(groups.at(-1)).toEqual({ kind: "composite", label: "Composite", span: 3 });
  });
});

type QcRow = { sample: string; role: "sample" | "pos" | "neg"; status: SampleQcRow["status"]; strain?: string };

const qc: QcRow[] = [
  { sample: "S10", role: "sample", status: "pass" },
  { sample: "S2", role: "sample", status: "pass" },
  { sample: "S3", role: "sample", status: "warn" },
  { sample: "F1", role: "sample", status: "fail" },
  { sample: "POS", role: "pos", status: "pos-ok", strain: "3D7" },
  { sample: "NTC", role: "neg", status: "neg-ok" },
];

const rowCalls = [
  // S10: all WT; S2: crt 76 T + dhfr 108 N (2 non-WT); S3: crt 76 mixed (1 non-WT).
  call("S10", "crt:76", "WT", { K: 1 }),
  call("S10", "dhfr:108", "WT", { S: 1 }, { sensitive_aa: "S" }),
  call("S2", "crt:76", "MUT", { T: 1 }),
  call("S2", "dhfr:108", "MUT", { N: 1 }, { sensitive_aa: "S" }),
  call("S3", "crt:76", "MIXED", { K: 0.6, T: 0.4 }),
  call("S3", "dhfr:108", "NO_CALL", {}, { sensitive_aa: "S" }),
  call("F1", "crt:76", "MUT", { T: 1 }),
  call("POS", "crt:76", "MUT", { T: 1 }),
  call("POS", "dhfr:108", "WT", { S: 1 }, { sensitive_aa: "S" }),
  call("NTC", "crt:76", "WT", { K: 1 }),
  call("NTC", "dhfr:108", "NO_CALL", {}, { sensitive_aa: "S" }),
];

const cols = buildMatrixColumns({ calls: rowCalls, profiles: [], keyMarkersOnly: true, showComposites: false, gene: "all" }).columns;
const cohort = resolveCohort({ samples: qc, scope: "pass_warn_clinical" });

function model(over: Partial<MatrixModelInput> = {}) {
  return buildMatrixModel({
    calls: rowCalls,
    profiles: [],
    columns: cols,
    qcSamples: qc,
    cohort,
    showExcluded: false,
    groupBy: null,
    sampleMeta: {},
    sort: { key: "name", desc: false },
    controlValidations: [],
    query: "",
    ...over,
  });
}
const cohortRows = (m: ReturnType<typeof model>) => m.sections.filter((s) => s.kind !== "controls").flatMap((s) => s.rows.map((r) => r.sample));

describe("buildMatrixModel", () => {
  it("maps each call to its genotype cell and natural-sorts cohort rows by name", () => {
    const m = model();
    expect(cohortRows(m)).toEqual(["S2", "S3", "S10"]);
    const s3 = m.sections.find((s) => s.kind === "cohort")!.rows.find((r) => r.sample === "S3")!;
    expect(s3.cells.map((c) => [c.column.key, c.glyph.state, c.glyph.glyph])).toEqual([
      ["crt:76", "mixed", "K/T"],
      ["dhfr:108", "nocall", ""],
    ]);
    expect(s3.nonWt).toBe(1);
  });

  it("sorts by non-WT key-marker count (desc), QC status, and a chosen marker column", () => {
    expect(cohortRows(model({ sort: { key: "nonwt", desc: true } }))).toEqual(["S2", "S3", "S10"]);
    expect(cohortRows(model({ sort: { key: "qc", desc: false } }))).toEqual(["S2", "S10", "S3"]);
    // crt:76 ascending: pure mutant, then mixed, then WT.
    expect(cohortRows(model({ sort: { key: "col:crt:76", desc: false } }))).toEqual(["S2", "S3", "S10"]);
    expect(cohortRows(model({ sort: { key: "col:crt:76", desc: true } }))).toEqual(["S10", "S3", "S2"]);
  });
});

describe("buildMatrixModel filtering and sections", () => {
  it("hides QC-excluded clinical samples unless asked, then marks them excluded", () => {
    expect(cohortRows(model())).not.toContain("F1");
    const m = model({ showExcluded: true });
    expect(cohortRows(m)).toEqual(["F1", "S2", "S3", "S10"]);
    const flags = Object.fromEntries(m.sections.flatMap((s) => s.rows).map((r) => [r.sample, r.excluded]));
    expect(flags).toMatchObject({ F1: true, S2: false });
  });

  it("keeps excluded samples out while a brush is active unless they are brushed", () => {
    const brush = new Set(["S2", "F1"]);
    const brushed = resolveCohort({ samples: qc, scope: "pass_warn_clinical", brushed: brush });
    expect(cohortRows(model({ cohort: brushed, brushed: brush, showExcluded: true }))).toEqual(["F1", "S2"]);
  });

  it("filters rows by search over id and display label", () => {
    expect(cohortRows(model({ query: "s1" }))).toEqual(["S10"]);
    expect(cohortRows(model({ query: "kisumu", labelOf: (s) => (s === "S3" ? "Kisumu-03" : s) }))).toEqual(["S3"]);
  });

  it("splits the cohort into Group by sections with Unassigned last", () => {
    const sampleMeta = { S10: { sample: "S10", plate: "P2" }, S2: { sample: "S2", plate: "P1" } };
    const m = model({ groupBy: "plate", sampleMeta });
    expect(m.sections.filter((s) => s.kind === "group").map((s) => [s.label, s.rows.map((r) => r.sample)])).toEqual([
      ["P1", ["S2"]],
      ["P2", ["S10"]],
      ["Unassigned", ["S3"]],
    ]);
  });
});

function validation(sample: string, targetKey: string, expected: string, observed: string, verdict: string): ControlValidationRow {
  return { sample, strain: "3D7", kind: "marker", target_key: targetKey, expected, observed, status: "", verdict, total_reads: 100 };
}

describe("buildMatrixModel controls", () => {
  const controlsOf = (m: ReturnType<typeof model>) => m.sections.find((s) => s.kind === "controls")!;

  it("pins positive then negative controls above the cohort", () => {
    const m = model();
    expect(m.sections[0]!.kind).toBe("controls");
    expect(controlsOf(m).rows.map((r) => [r.sample, r.role])).toEqual([
      ["POS", "pos"],
      ["NTC", "neg"],
    ]);
  });

  it("pairs positive-control cells with expected-genotype ghosts and flags mismatches", () => {
    const m = model({
      controlValidations: [validation("POS", "crt:76", "K", "T", "mismatch"), validation("POS", "dhfr:108", "S", "S", "match")],
    });
    const pos = controlsOf(m).rows[0]!;
    expect(pos.cells.map((c) => [c.column.key, c.expected?.state, c.expected?.glyph, c.mismatch])).toEqual([
      ["crt:76", "wt", "·", true],
      ["dhfr:108", "wt", "·", false],
    ]);
  });

  it("falls back to the catalog strain genotype for ghosts when no validation row exists", () => {
    const pos = controlsOf(model()).rows[0]!;
    expect(pos.cells[0]!.expected).toEqual({ state: "wt", glyph: "·" });
    expect(pos.cells[0]!.mismatch).toBe(false);
  });

  it("shows negative-control cells only where reads exist, outlined as leaks", () => {
    const ntc = controlsOf(model()).rows[1]!;
    expect(ntc.cells.map((c) => [c.column.key, c.blank, c.mismatch])).toEqual([
      ["crt:76", false, true],
      ["dhfr:108", true, false],
    ]);
  });

  it("maps composite profile states to confirmed / possible / absent / incomplete cells", () => {
    const profCols = buildMatrixColumns({
      calls: rowCalls,
      profiles: [profCall("S2", "sp_quintuple", "CONFIRMED"), profCall("S3", "sp_quintuple", "POSSIBLE"), profCall("S10", "sp_quintuple", "ABSENT")],
      keyMarkersOnly: true,
      showComposites: true,
      gene: "all",
    }).columns;
    const m = model({
      columns: profCols,
      profiles: [profCall("S2", "sp_quintuple", "CONFIRMED"), profCall("S3", "sp_quintuple", "POSSIBLE"), profCall("S10", "sp_quintuple", "ABSENT")],
    });
    const states = m.sections.find((s) => s.kind === "cohort")!.rows.map((r) => [r.sample, r.cells.at(-1)!.glyph.state]);
    expect(states).toEqual([
      ["S2", "confirmed"],
      ["S3", "possible"],
      ["S10", "absent"],
    ]);
    expect(controlsOf(m).rows[0]!.cells.at(-1)!.glyph.state).toBe("incomplete");
  });
});

describe("summarizeSampleResistance", () => {
  it("groups the sample's key-marker cells by gene and lists confirmed / possible composites", () => {
    const s = summarizeSampleResistance({
      calls: [
        ...rowCalls,
        call("S3", "crt:220", "MUT", { S: 1 }, { sensitive_aa: "A" }),
        call("S3", "crt:72", "WT", { C: 1 }, { sensitive_aa: "C", concordance: "discordant" }),
      ],
      profiles: [profCall("S3", "sp_quintuple", "POSSIBLE"), profCall("S3", "dhfr_triple", "ABSENT"), profCall("S2", "mdr1_nfd", "CONFIRMED")],
      sample: "S3",
    })!;
    expect(s.nKeyMarkers).toBe(3);
    expect(s.genes.map((g) => [g.gene, g.cells.map((c) => `${c.aaPosition}${c.glyph.glyph}`)])).toEqual([
      ["crt", ["72·", "76K/T"]],
      ["dhfr", ["108"]],
    ]);
    expect(s.composites.map((c) => [c.profileId, c.glyph.state])).toEqual([["sp_quintuple", "possible"]]);
    expect(s.noCall).toBe(1);
    expect(s.discordant).toBe(1);
  });

  it("returns null when the sample has no key-marker calls", () => {
    expect(summarizeSampleResistance({ calls: rowCalls, profiles: [], sample: "NOPE" })).toBeNull();
  });
});

describe("resistance codons by target", () => {
  const targetCalls = [
    ...[72, 73, 74, 75, 76, 97].map((pos) => call("S1", `crt:${pos}`, "WT", { K: 1 }, { targets: ["crt-1"] })),
    call("S2", "crt:76", "WT", { K: 1 }, { targets: ["crt-1", "crt-2"] }),
    call("S1", "mdr1:86", "WT", { N: 1 }, { targets: ["mdr1-1"] }),
    call("S1", "mdr1:184", "NO_CALL", {}, { targets: [] }),
  ];

  it("indexes codons under every target that called them, from the bundle's targets column", () => {
    const idx = buildTargetCodonIndex(targetCalls);
    expect(idx.get("crt-1")!.map((c) => c.key)).toEqual(["crt:72", "crt:73", "crt:74", "crt:75", "crt:76", "crt:97"]);
    expect(idx.get("crt-2")!.map((c) => c.key)).toEqual(["crt:76"]);
    expect(idx.get("mdr1-1")!.map((c) => c.key)).toEqual(["mdr1:86"]);
    expect(idx.size).toBe(3);
  });

  it("collapses consecutive codons into ranges per gene", () => {
    const groups = codonRanges(buildTargetCodonIndex(targetCalls).get("crt-1")!);
    expect(groups).toEqual([
      {
        gene: "crt",
        ranges: [
          { start: 72, end: 76, label: "72–76" },
          { start: 97, end: 97, label: "97" },
        ],
      },
    ]);
  });
});

describe("parseTargetBreakdown", () => {
  it("splits one call's breakdown into per-target reads or no-call reasons", () => {
    expect(parseTargetBreakdown("crt-1=K:60,T:40;crt-2=NO_CALL:low_depth")).toEqual([
      { target: "crt-1", reads: { K: 60, T: 40 }, totalReads: 100, noCallReason: null },
      { target: "crt-2", reads: {}, totalReads: 0, noCallReason: "low_depth" },
    ]);
    expect(parseTargetBreakdown(".")).toEqual([]);
    expect(parseTargetBreakdown("")).toEqual([]);
  });
});

describe("buildMatrixModel query routing (queryMode: auto) and discordantOnly", () => {
  const allCols = buildMatrixColumns({ calls: rowCalls, profiles: [profCall("S2", "sp_quintuple", "ABSENT")], keyMarkersOnly: false, showComposites: true, gene: "all" }).columns;
  const auto = (query: string, over: Partial<MatrixModelInput> = {}) => model({ columns: allCols, query, queryMode: "auto", ...over });
  const colKeys = (m: ReturnType<typeof model>) => m.columns.map((c) => c.key);

  it("keeps legacy row-only filtering by default and reports what matched", () => {
    const m = model({ query: "C469Y" });
    expect(cohortRows(m)).toEqual([]);
    expect(m.columns).toEqual(cols);
    expect(m.queryMatched).toBe("none");
    expect(model({ query: "s1" }).queryMatched).toBe("samples");
    expect(model().queryMatched).toBeUndefined();
  });

  it("filters rows when the query names samples", () => {
    const m = auto("s1");
    expect(m.queryMatched).toBe("samples");
    expect(cohortRows(m)).toEqual(["S10"]);
    expect(colKeys(m)).toEqual(allCols.map((c) => c.key));
  });

  it("filters columns when the query names markers, codons, alleles or composites", () => {
    for (const q of ["crt:76", "K76T", "crt 76", "76", "CVIET"]) {
      const m = auto(q);
      expect(m.queryMatched, q).toBe("markers");
      expect(colKeys(m), q).toEqual(["crt:76"]);
      expect(cohortRows(m), q).toEqual(["S2", "S3", "S10"]);
      expect(m.sections.flatMap((s) => s.rows).every((r) => r.cells.length === 1), q).toBe(true);
    }
    expect(colKeys(auto("dhfr"))).toEqual(["dhfr:108", "profile:sp_quintuple"]);
    expect(colKeys(auto("N51I"))).toEqual(["profile:sp_quintuple"]);
    expect(auto("dhfr").groups).toEqual([
      { kind: "gene", label: "dhfr", span: 1 },
      { kind: "composite", label: "Composite", span: 1 },
    ]);
  });

  it("reports both / none, filtering rows only for both", () => {
    const both = auto("crt", { labelOf: (s) => (s === "S3" ? "crt-site-3" : s) });
    expect(both.queryMatched).toBe("both");
    expect(cohortRows(both)).toEqual(["S3"]);
    expect(colKeys(both)).toEqual(allCols.map((c) => c.key));
    const none = auto("zzz");
    expect(none.queryMatched).toBe("none");
    expect(cohortRows(none)).toEqual([]);
  });

  it("keeps only marker columns with a discordant call among visible rows, and marks those cells", () => {
    const discCalls = rowCalls.map((c) => (c.sample === "S3" && c.gene === "crt" ? { ...c, concordance: "discordant" as const } : c));
    const m = model({ calls: discCalls, columns: allCols, discordantOnly: true });
    expect(colKeys(m)).toEqual(["crt:76"]);
    const s3 = m.sections.flatMap((s) => s.rows).find((r) => r.sample === "S3")!;
    expect(s3.cells[0]!.discordant).toBe(true);
    // The discordant sample filtered out by the search: no discordant columns remain.
    expect(colKeys(model({ calls: discCalls, columns: allCols, discordantOnly: true, query: "S2" }))).toEqual([]);
  });

  it("groups arbitrary column subsets by gene", () => {
    expect(groupMatrixColumns(cols)).toEqual(buildMatrixColumns({ calls: rowCalls, profiles: [], keyMarkersOnly: true, showComposites: false, gene: "all" }).groups);
  });
});
