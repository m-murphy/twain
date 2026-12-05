/**
 * Pure view models for the Resistance `Novel` (`rv=novel`) and `Controls` (`rv=controls`) sub-views.
 *
 * - Novel CDS variants: Rust already filters `bundle.novel_variants` through the active calling
 *   profile; this layer scopes them to the active categories and cohort, re-asserts the
 *   quantitative thresholds, applies the default signal filter and ranks k13 propeller first.
 * - Controls: positive controls against curated strain genotypes and negative-control leaks. Controls
 *   are reported here only and never enter the clinical cohort (`resolveCohort`).
 */
import { getControlStrain, getMarkerMeta, getWindowDef } from "../../panels/resistanceCatalog";
import type { GenotypeGlyph } from "./genotype";
import type { ControlValidationRow, NegativeControlLeak, NovelVariantCall, ResistanceCall } from "../resistanceBundle";
import type { MarkerCategory, MixedConvention } from "../resistanceProfiles";
import type { SampleDisplayMap } from "../sampleNames";
import type { RunViewState } from "../urlState";
import type { SampleMeta, SampleQcRow } from "../../types";
import { computeAlerts, computeAllelePrevalence, type AlertTone, type ResistanceAlert } from "./aggregate";

/** Effects (against the sensitive allele) that make a novel variant worth reviewing. */
export const NOVEL_SIGNAL_EFFECTS: ReadonlySet<string> = new Set(["nonsyn", "stop", "frameshift", "codon_indel"]);
/** A variant seen in fewer samples than this is low-support unless its max share reaches `NOVEL_MIN_MAX_SHARE`. */
export const NOVEL_MIN_SAMPLES = 2;
export const NOVEL_MIN_MAX_SHARE = 0.1;
export const K13_PROPELLER: readonly [number, number] = [440, 680];

export interface NovelCarrier {
  sample: string;
  share: number;
  reads: number;
  targets: string[];
  flags: string[];
}

export interface NovelVariantRow {
  key: string;
  gene: string;
  aaPosition: number;
  refAa: string;
  aa: string;
  change: string;
  effect: string;
  category: string;
  inK13Propeller: boolean;
  /** Also seen in a positive control (often a strain marker or an artefact). */
  inControls: boolean;
  carriers: NovelCarrier[];
  samples: number;
  maxShare: number;
  totalReads: number;
  flags: string[];
  lowSupport: boolean;
  /** In-frame codon deletion (single `p.K1526del` or a contiguous run `p.K1520_D1522del`). */
  isDeletion?: boolean;
  /** Every codon the row covers (`[aaPosition]`, or the whole deletion run). */
  positions?: number[];
  /** Last codon of a multi-codon deletion run (`aaPosition` is the first). */
  endPosition?: number;
}

export interface NovelRowOptions {
  /** Clinical cohort (`resolveCohort().samples`). Controls are never in it. */
  cohort: ReadonlySet<string>;
  positiveControls: ReadonlySet<string>;
  categories: readonly MarkerCategory[];
  minReads: number;
  minSharePct: number;
  showLowSupport: boolean;
  gene?: string;
  query?: string;
  /** Matches compact display labels as well as full sample IDs when searching. */
  displayMap?: SampleDisplayMap;
}

export const novelKey = (gene: string, aaPosition: number, aa: string) => `${gene}:${aaPosition}:${aa}`;

function effectOf(v: NovelVariantCall): string {
  return v.sensitive_effect || v.effect;
}

function isPropeller(v: NovelVariantCall): boolean {
  return v.in_k13_propeller || (v.gene.toLowerCase() === "k13" && v.aa_position >= K13_PROPELLER[0] && v.aa_position <= K13_PROPELLER[1]);
}

/** A codon deleted in frame (`aa === "-"`, `codon_indel`). */
export function isCodonDeletion(v: Pick<NovelVariantCall, "aa">): boolean {
  return v.aa === "-";
}

/**
 * `aa` of a grouped deletion row: `-` for one codon, `-<end>` for a contiguous run starting at
 * `aaPosition` (so `novel:gene:pos:aa` selections stay colon-free and distinct).
 */
export function deletionAa(start: number, end: number): string {
  return end === start ? "-" : `-${end}`;
}

/** Last codon of a deletion row's `aa` (`-` → `start`, `-1522` → 1522); `null` when not a deletion. */
export function deletionEnd(aa: string, start: number): number | null {
  if (aa === "-") return start;
  const m = /^-(\d+)$/.exec(aa);
  return m ? Number(m[1]) : null;
}

/** HGVS-style protein deletion: `p.K1526del` or `p.K1520_D1522del`. */
export function formatDeletionChange(startRef: string, start: number, endRef: string, end: number): string {
  return end === start ? `p.${startRef}${start}del` : `p.${startRef}${start}_${endRef}${end}del`;
}

interface DeletionRun {
  positions: number[];
  change: string;
}

/**
 * Collapses contiguous deleted codons of one sample / gene / target into a single synthetic call at
 * the run start (`aa = deletionAa(start, end)`, max reads / share over the run, flags unioned).
 * Non-deletion calls pass through unchanged.
 */
function groupDeletionRuns(variants: readonly NovelVariantCall[]): { calls: NovelVariantCall[]; runs: Map<string, DeletionRun> } {
  const calls: NovelVariantCall[] = [];
  const bySampleTarget = new Map<string, NovelVariantCall[]>();
  for (const v of variants) {
    if (!isCodonDeletion(v)) {
      calls.push(v);
      continue;
    }
    const k = `${v.sample}\u0000${v.gene}\u0000${v.target}`;
    const list = bySampleTarget.get(k);
    if (list) list.push(v);
    else bySampleTarget.set(k, [v]);
  }
  const runs = new Map<string, DeletionRun>();
  for (const list of bySampleTarget.values()) {
    // One call per codon (keep the best-supported), in codon order.
    const byPos = new Map<number, NovelVariantCall>();
    for (const v of list) {
      const prev = byPos.get(v.aa_position);
      if (!prev || v.reads > prev.reads) byPos.set(v.aa_position, v);
    }
    const sorted = [...byPos.values()].sort((a, b) => a.aa_position - b.aa_position);
    let run: NovelVariantCall[] = [];
    const flush = () => {
      if (run.length === 0) return;
      const first = run[0]!;
      const last = run[run.length - 1]!;
      const start = first.aa_position;
      const end = last.aa_position;
      const aa = deletionAa(start, end);
      const key = novelKey(first.gene, start, aa);
      if (!runs.has(key)) {
        runs.set(key, {
          positions: run.map((v) => v.aa_position),
          change: formatDeletionChange(first.sensitive_aa || first.ref_aa, start, last.sensitive_aa || last.ref_aa, end),
        });
      }
      calls.push({
        ...first,
        aa,
        reads: Math.max(...run.map((v) => v.reads)),
        share: Math.max(...run.map((v) => v.share)),
        in_k13_propeller: run.some((v) => v.in_k13_propeller),
        in_positive_control: run.some((v) => v.in_positive_control),
        flags: [...new Set(run.flatMap((v) => v.flags))],
      });
      run = [];
    };
    for (const v of sorted) {
      const prev = run[run.length - 1];
      if (prev && v.aa_position !== prev.aa_position + 1) flush();
      run.push(v);
    }
    flush();
  }
  return { calls, runs };
}

/**
 * One row per novel variant (`gene:pos:aa`) carried by ≥1 cohort sample. Contiguous in-frame codon
 * deletions in one sample / gene / target become one HGVS-style row (`p.K1520_D1522del`) keyed at
 * the run start with `aa = deletionAa(start, end)`.
 */
export function buildNovelVariantRows(variants: readonly NovelVariantCall[], opts: NovelRowOptions): NovelVariantRow[] {
  const categories = new Set<string>(opts.categories);
  const minShare = opts.minSharePct / 100;
  const geneFilter = opts.gene && opts.gene !== "all" ? opts.gene : null;

  interface Acc {
    first: NovelVariantCall;
    carriers: Map<string, NovelCarrier>;
    inControls: boolean;
  }
  const passing = variants.filter(
    (v) =>
      categories.has(v.category) &&
      NOVEL_SIGNAL_EFFECTS.has(effectOf(v)) &&
      v.reads >= opts.minReads &&
      v.share >= minShare &&
      (!geneFilter || v.gene === geneFilter)
  );
  const { calls: grouped, runs } = groupDeletionRuns(passing);
  const acc = new Map<string, Acc>();
  for (const v of grouped) {
    const key = novelKey(v.gene, v.aa_position, v.aa);
    let a = acc.get(key);
    if (!a) {
      a = { first: v, carriers: new Map(), inControls: false };
      acc.set(key, a);
    }
    if (v.in_positive_control || opts.positiveControls.has(v.sample)) a.inControls = true;
    if (!opts.cohort.has(v.sample)) continue;
    const c = a.carriers.get(v.sample);
    if (c) {
      c.share = Math.max(c.share, v.share);
      c.reads += v.reads;
      if (!c.targets.includes(v.target)) c.targets.push(v.target);
      for (const f of v.flags) if (!c.flags.includes(f)) c.flags.push(f);
    } else {
      a.carriers.set(v.sample, { sample: v.sample, share: v.share, reads: v.reads, targets: [v.target], flags: [...v.flags] });
    }
  }

  const q = opts.query?.trim().toLowerCase() ?? "";
  const labelOf = (sample: string) => opts.displayMap?.byFull.get(sample) ?? sample;
  const rows: NovelVariantRow[] = [];
  for (const [key, a] of acc) {
    if (a.carriers.size === 0) continue;
    const v = a.first;
    const carriers = [...a.carriers.values()].sort((x, y) => y.share - x.share || y.reads - x.reads || x.sample.localeCompare(y.sample));
    const maxShare = Math.max(...carriers.map((c) => c.share));
    const lowSupport = carriers.length < NOVEL_MIN_SAMPLES && maxShare < NOVEL_MIN_MAX_SHARE;
    if (lowSupport && !opts.showLowSupport) continue;
    const ref = v.sensitive_aa || v.ref_aa;
    const run = runs.get(key);
    const positions = run?.positions ?? [v.aa_position];
    const endPosition = positions[positions.length - 1]!;
    const row: NovelVariantRow = {
      key,
      gene: v.gene,
      aaPosition: v.aa_position,
      refAa: ref,
      aa: v.aa,
      change: run?.change ?? `p.${ref}${v.aa_position}${v.aa}`,
      effect: effectOf(v),
      category: v.category,
      inK13Propeller: isPropeller(v),
      inControls: a.inControls,
      carriers,
      samples: carriers.length,
      maxShare,
      totalReads: carriers.reduce((s, c) => s + c.reads, 0),
      flags: [...new Set(carriers.flatMap((c) => c.flags))].sort(),
      lowSupport,
      positions,
      ...(run ? { isDeletion: true, ...(endPosition !== v.aa_position ? { endPosition } : {}) } : {}),
    };
    if (q && !novelRowHaystack(row, labelOf).includes(q)) continue;
    rows.push(row);
  }
  return rows.sort(
    (x, y) =>
      Number(y.inK13Propeller) - Number(x.inK13Propeller) ||
      y.samples - x.samples ||
      x.gene.localeCompare(y.gene) ||
      x.aaPosition - y.aaPosition ||
      x.aa.localeCompare(y.aa)
  );
}

/** Lower-case search text: gene, change, codons (`k13 580`, `k13:580`, `C580Y`), carriers and labels. */
function novelRowHaystack(row: NovelVariantRow, labelOf: (sample: string) => string): string {
  const positions = row.positions ?? [row.aaPosition];
  const parts = [row.gene, row.change, row.change.replace(/^p\./, ""), row.effect];
  for (const pos of positions) parts.push(`${row.gene} ${pos}`, `${row.gene}:${pos}`, `${row.gene}${pos}`);
  for (const c of row.carriers) {
    parts.push(c.sample);
    const label = labelOf(c.sample);
    if (label !== c.sample) parts.push(label);
  }
  return parts.join(" ").toLowerCase();
}

/** Key-marker columns in the Controls table (every expected marker still drives the verdict). */
export const CONTROL_KEY_COLUMNS: readonly string[] = [
  "crt_72_76",
  "crt:76",
  "mdr1:86",
  "mdr1:184",
  "mdr1:1246",
  "dhfr:51",
  "dhfr:59",
  "dhfr:108",
  "dhfr:164",
  "dhps:436",
  "dhps:437",
  "dhps:540",
  "dhps:581",
  "k13:580",
];

/** Per-target verdict. `observed` = no expected genotype (unknown strain). */
export type ControlCheckVerdict = "match" | "mismatch" | "unexpected_mixed" | "no_call" | "observed";
export type PositiveControlVerdict = "match" | "mismatch" | "unexpected_mixed" | "no_call" | "unknown_strain";

export interface ControlCheck {
  targetKey: string;
  kind: "marker" | "window";
  expected: string | null;
  observed: string;
  status: string;
  verdict: ControlCheckVerdict;
  totalReads: number;
}

export interface PositiveControlRow {
  sample: string;
  strain: string | null;
  strainKnown: boolean;
  /** Polyclonal mixture / dilution-series control (e.g. `DS2-DC1-10`): no clonal strain genotype applies. */
  isMixture?: boolean;
  /** Why no expected genotype applies (mixture controls), shown instead of "Strain unknown". */
  strainNote?: string;
  verdict: PositiveControlVerdict;
  verdictText: string;
  checks: ControlCheck[];
  mismatches: ControlCheck[];
  noCalls: number;
}

export interface NegativeControlRow {
  sample: string;
  verdict: "clean" | "leak";
  verdictText: string;
  leaks: NegativeControlLeak[];
  codons: number;
  maxReads: number;
}

export interface ControlsView {
  positives: PositiveControlRow[];
  negatives: NegativeControlRow[];
  summary: {
    posOk: number;
    posChecked: number;
    posObserved: number;
    posFailed: number;
    posTotal: number;
    negOk: number;
    negTotal: number;
  };
}

export interface ControlsInput {
  qcSamples: readonly (Pick<SampleQcRow, "sample" | "role"> & { strain?: string })[];
  sampleMeta: Readonly<Record<string, SampleMeta | undefined>>;
  validations: readonly ControlValidationRow[];
  leaks: readonly NegativeControlLeak[];
  /** Projected calls (any category), for observed alleles at unknown-strain controls. */
  calls: readonly ResistanceCall[];
}

/** `crt:76` → `crt 76`; window ids use their curated label (e.g. `crt 72–76`). */
export function controlTargetLabel(targetKey: string): string {
  if (targetKey.includes(":")) return targetKey.replace(":", " ");
  return getWindowDef(targetKey)?.label ?? targetKey.replace(/_/g, " ");
}

function checkVerdict(raw: string): ControlCheckVerdict {
  switch (raw) {
    case "match":
    case "mismatch":
    case "no_call":
      return raw;
    case "mixed_unexpected":
    case "unexpected_mixed":
      return "unexpected_mixed";
    default:
      return "no_call";
  }
}

/** Observed allele(s) for one call: `T`, `K/T`, or `.` when not genotyped. */
function observedOfCall(c: ResistanceCall | undefined): string {
  if (!c || c.status === "NO_CALL" || c.status === "ARTEFACT") return ".";
  const alleles = Object.entries(c.allele_freqs)
    .sort(([a, fa], [b, fb]) => fb - fa || a.localeCompare(b))
    .map(([a]) => a);
  return alleles.length > 0 ? alleles.join("/") : c.genotype || ".";
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const MIXTURE_SERIES_RE = /(?:^|[^a-z0-9])(ds\d+-dc\d+)(?=$|[^a-z0-9])/i;
const MIXTURE_WORD_RE = /mix(?:ture)?|polyclonal/i;

/**
 * Polyclonal mixture control detection from the sample name or strain: a dilution-series token
 * (`DS2-DC1`, as in `DS2-DC1-10k`) or `mix` / `mixture` / `polyclonal`. Returns the series label
 * (upper-cased `DS2-DC1`, or `null` when only a mixture word matched), or `undefined` when not a mixture.
 */
export function mixtureControlSeries(sample: string, strain?: string | null): string | null | undefined {
  for (const text of [sample, strain ?? ""]) {
    const m = MIXTURE_SERIES_RE.exec(text);
    if (m) return m[1]!.toUpperCase();
  }
  return MIXTURE_WORD_RE.test(sample) || MIXTURE_WORD_RE.test(strain ?? "") ? null : undefined;
}

export function mixtureStrainNote(series: string | null): string {
  return `Polyclonal mixture control${series ? ` (${series})` : ""} — expected multi-allele ratios not in clonal strain catalog`;
}

function positiveRow(
  sample: string,
  rawStrain: string | undefined,
  validations: readonly ControlValidationRow[],
  callsBySample: Map<string, Map<string, ResistanceCall>>
): PositiveControlRow {
  const def = rawStrain ? getControlStrain(rawStrain) : undefined;
  if (!def) {
    const calls = callsBySample.get(sample);
    const checks: ControlCheck[] = CONTROL_KEY_COLUMNS.filter((k) => k.includes(":")).map((k) => {
      const c = calls?.get(k);
      return {
        targetKey: k,
        kind: "marker",
        expected: null,
        observed: observedOfCall(c),
        status: c?.status ?? "NO_CALL",
        verdict: "observed",
        totalReads: c?.total_reads ?? 0,
      };
    });
    const series = mixtureControlSeries(sample, rawStrain);
    const isMixture = series !== undefined;
    const strainNote = isMixture ? mixtureStrainNote(series) : undefined;
    return {
      sample,
      strain: rawStrain?.trim() || null,
      strainKnown: false,
      ...(isMixture ? { isMixture, strainNote } : {}),
      verdict: "unknown_strain",
      verdictText: strainNote ?? "Strain unknown — set in sample sheet",
      checks,
      mismatches: [],
      noCalls: 0,
    };
  }

  const byKey = new Map(validations.map((v) => [v.target_key, v]));
  const expected: Array<[string, string, ControlCheck["kind"]]> = [
    ...Object.entries(def.expected_markers).map(([k, e]): [string, string, ControlCheck["kind"]] => [k, e, "marker"]),
    ...Object.entries(def.expected_windows).map(([k, e]): [string, string, ControlCheck["kind"]] => [k, e, "window"]),
  ];
  const checks: ControlCheck[] = expected.map(([k, exp, kind]) => {
    const v = byKey.get(k);
    return v
      ? { targetKey: k, kind, expected: exp, observed: v.observed, status: v.status, verdict: checkVerdict(v.verdict), totalReads: v.total_reads }
      : { targetKey: k, kind, expected: exp, observed: ".", status: "NO_CALL", verdict: "no_call", totalReads: 0 };
  });
  const mismatches = checks.filter((c) => c.verdict === "mismatch");
  const mixed = checks.filter((c) => c.verdict === "unexpected_mixed");
  const noCalls = checks.filter((c) => c.verdict === "no_call").length;
  const where = (list: ControlCheck[]) =>
    list
      .slice(0, 4)
      .map((c) => controlTargetLabel(c.targetKey))
      .join(", ") + (list.length > 4 ? ", …" : "");

  let verdict: PositiveControlVerdict;
  let verdictText: string;
  if (mismatches.length > 0) {
    verdict = "mismatch";
    verdictText = `✗ ${plural(mismatches.length, "mismatch", "mismatches")} (${where(mismatches)})`;
  } else if (mixed.length > 0) {
    verdict = "unexpected_mixed";
    verdictText = `✗ unexpected mixed at ${where(mixed)}`;
  } else if (noCalls === checks.length) {
    verdict = "no_call";
    verdictText = "No-call at every expected marker";
  } else {
    verdict = "match";
    verdictText = `✓ matches ${def.strain}${noCalls > 0 ? ` · ${noCalls} no-call` : ""}`;
  }
  return { sample, strain: def.strain, strainKnown: true, verdict, verdictText, checks, mismatches, noCalls };
}

/**
 * Controls validation: one row per positive / negative control from the QC rows. Clinical samples
 * are ignored, and nothing here touches the prevalence cohort.
 */
export function buildControlsView(input: ControlsInput): ControlsView {
  const valBySample = new Map<string, ControlValidationRow[]>();
  for (const v of input.validations) {
    const list = valBySample.get(v.sample);
    if (list) list.push(v);
    else valBySample.set(v.sample, [v]);
  }
  const leaksBySample = new Map<string, NegativeControlLeak[]>();
  for (const l of input.leaks) {
    const list = leaksBySample.get(l.sample);
    if (list) list.push(l);
    else leaksBySample.set(l.sample, [l]);
  }
  const posSamples = new Set(input.qcSamples.filter((s) => s.role === "pos").map((s) => s.sample));
  const callsBySample = new Map<string, Map<string, ResistanceCall>>();
  for (const c of input.calls) {
    if (!posSamples.has(c.sample)) continue;
    let m = callsBySample.get(c.sample);
    if (!m) callsBySample.set(c.sample, (m = new Map()));
    m.set(`${c.gene}:${c.aa_position}`, c);
  }

  const positives: PositiveControlRow[] = [];
  const negatives: NegativeControlRow[] = [];
  for (const s of input.qcSamples) {
    if (s.role === "pos") {
      const strain = s.strain || input.sampleMeta[s.sample]?.strain;
      positives.push(positiveRow(s.sample, strain, valBySample.get(s.sample) ?? [], callsBySample));
    } else if (s.role === "neg") {
      const leaks = [...(leaksBySample.get(s.sample) ?? [])].sort((a, b) => b.total_reads - a.total_reads);
      const codons = new Set(leaks.map((l) => `${l.gene}:${l.aa_position}`)).size;
      const maxReads = leaks.reduce((m, l) => Math.max(m, l.total_reads), 0);
      negatives.push({
        sample: s.sample,
        verdict: leaks.length > 0 ? "leak" : "clean",
        verdictText: leaks.length > 0 ? `✗ Leak: reads at ${plural(codons, "codon")}, max ${maxReads} reads` : "✓ no resistance reads",
        leaks,
        codons,
        maxReads,
      });
    }
  }
  const posObserved = positives.filter((p) => p.verdict === "unknown_strain").length;
  const posFailed = positives.filter((p) => p.verdict === "mismatch" || p.verdict === "unexpected_mixed").length;
  return {
    positives,
    negatives,
    summary: {
      posOk: positives.filter((p) => p.verdict === "match").length,
      posChecked: positives.length - posObserved,
      posObserved,
      posFailed,
      posTotal: positives.length,
      negOk: negatives.filter((n) => n.verdict === "clean").length,
      negTotal: negatives.length,
    },
  };
}

/** Sensitive allele (marker) or haplotype (window) for a control target, when curated. */
function sensitiveOf(targetKey: string): string | null {
  if (!targetKey.includes(":")) return getWindowDef(targetKey)?.sensitive_haplotype ?? null;
  const [gene, pos] = targetKey.split(":");
  return getMarkerMeta(gene!, Number(pos))?.sensitive_aa ?? null;
}

function glyphOf(value: string, sensitive: string | null): GenotypeGlyph {
  if (!value || value === ".") return { state: "nocall", glyph: "" };
  if (value.includes("/")) return { state: "mixed", glyph: value };
  return { state: sensitive !== null && value === sensitive ? "wt" : "mut", glyph: value };
}

/**
 * Glyph cells for one control check: observed call, expected-genotype ghost (`null` for an unknown
 * strain) and whether the observed cell gets the QC mismatch outline. Letters always show, so a
 * control reads against its expected strain without decoding `·`.
 */
export function controlCheckCells(check: ControlCheck): { observed: GenotypeGlyph; expected: GenotypeGlyph | null; mismatch: boolean } {
  const sensitive = sensitiveOf(check.targetKey);
  return {
    observed: glyphOf(check.observed, sensitive),
    expected: check.expected === null ? null : glyphOf(check.expected, sensitive),
    mismatch: check.verdict === "mismatch" || check.verdict === "unexpected_mixed",
  };
}

export interface ResistanceLabFinding {
  id: "pos-control-mismatch" | "neg-control-leak" | "k13-validated";
  tone: AlertTone;
  message: string;
  /** `View in Resistance ›` deep link (patch for `RunViewState`). */
  link: Partial<RunViewState>;
}

export interface LabFindingsInput {
  calls: readonly ResistanceCall[];
  cohort: ReadonlySet<string>;
  controlValidations: readonly ControlValidationRow[];
  negativeLeaks: readonly NegativeControlLeak[];
  categories: readonly MarkerCategory[];
  convention: MixedConvention;
}

const CRITICAL = new Set<ResistanceAlert["id"]>(["pos-control-mismatch", "neg-control-leak", "k13-validated"]);
export const CONTROLS_DEEP_LINK: Partial<RunViewState> = { tab: "resistance", resView: "controls", resSelection: null };

/**
 * Critical resistance signals for the Overview & QC Actionable Lab Findings card: a control that
 * failed validation, a leaking negative control, or a WHO-validated k13 allele in the cohort.
 */
export function resistanceLabFindings(input: LabFindingsInput): ResistanceLabFinding[] {
  const prevalence = computeAllelePrevalence(input.calls, { cohort: input.cohort, convention: input.convention, categories: input.categories });
  // computeAlerts short-circuits on an empty cohort; feed it a sentinel so control alerts still fire.
  const cohort = input.cohort.size > 0 ? input.cohort : new Set([" "]);
  return computeAlerts({ calls: input.calls, prevalence, cohort, controlValidations: input.controlValidations, negativeLeaks: input.negativeLeaks })
    .filter((a) => CRITICAL.has(a.id))
    .map((a) => ({
      id: a.id as ResistanceLabFinding["id"],
      tone: a.tone,
      message: a.message,
      link: a.id === "k13-validated" ? { tab: "resistance", resView: "overview", resGene: "k13", resSelection: null } : CONTROLS_DEEP_LINK,
    }));
}
