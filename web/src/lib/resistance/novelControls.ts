/**
 * Pure view models for the Resistance `Novel & Controls` sub-view (`rv=novel`).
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
import type { RunViewState } from "../urlState";
import type { SampleMeta, SampleQcRow } from "../../types";
import { computeAlerts, computeAllelePrevalence, type AlertTone, type ResistanceAlert } from "./aggregate";

// ---------------------------------------------------------------------------
// Novel CDS variants
// ---------------------------------------------------------------------------

/** Effects (against the sensitive allele) that make a novel variant worth reviewing. */
export const NOVEL_SIGNAL_EFFECTS: ReadonlySet<string> = new Set(["nonsyn", "stop", "frameshift", "codon_indel"]);
/** A variant seen in fewer samples than this is low-support unless its max share reaches `NOVEL_MIN_MAX_SHARE`. */
export const NOVEL_MIN_SAMPLES = 2;
export const NOVEL_MIN_MAX_SHARE = 0.1;
export const K13_PROPELLER: readonly [number, number] = [440, 680];

export interface NovelCarrier {
  sample: string;
  /** Highest within-sample share across targets. */
  share: number;
  /** Reads summed across targets. */
  reads: number;
  targets: string[];
  flags: string[];
}

export interface NovelVariantRow {
  /** `gene:pos:aa`, also the `novel:` selection id. */
  key: string;
  gene: string;
  aaPosition: number;
  refAa: string;
  aa: string;
  /** `p.K189T`. */
  change: string;
  effect: string;
  category: string;
  inK13Propeller: boolean;
  /** Also seen in a positive control (often a strain marker or an artefact). */
  inControls: boolean;
  /** Cohort carriers, highest share first. */
  carriers: NovelCarrier[];
  samples: number;
  maxShare: number;
  totalReads: number;
  /** Surviving caller flags across carriers, sorted. */
  flags: string[];
  /** `< NOVEL_MIN_SAMPLES` samples and max share `< NOVEL_MIN_MAX_SHARE`. */
  lowSupport: boolean;
}

export interface NovelRowOptions {
  /** Clinical cohort (`resolveCohort().samples`). Controls are never in it. */
  cohort: ReadonlySet<string>;
  /** Positive-control samples, for the `In controls` flag. */
  positiveControls: ReadonlySet<string>;
  categories: readonly MarkerCategory[];
  minReads: number;
  minSharePct: number;
  showLowSupport: boolean;
  /** Gene chip (`"all"` or empty for every gene). */
  gene?: string;
  query?: string;
}

export const novelKey = (gene: string, aaPosition: number, aa: string) => `${gene}:${aaPosition}:${aa}`;

function effectOf(v: NovelVariantCall): string {
  return v.sensitive_effect || v.effect;
}

function isPropeller(v: NovelVariantCall): boolean {
  return v.in_k13_propeller || (v.gene.toLowerCase() === "k13" && v.aa_position >= K13_PROPELLER[0] && v.aa_position <= K13_PROPELLER[1]);
}

/** One row per novel variant (`gene:pos:aa`) carried by ≥1 cohort sample. */
export function buildNovelVariantRows(variants: readonly NovelVariantCall[], opts: NovelRowOptions): NovelVariantRow[] {
  const categories = new Set<string>(opts.categories);
  const minShare = opts.minSharePct / 100;
  const geneFilter = opts.gene && opts.gene !== "all" ? opts.gene : null;

  interface Acc {
    first: NovelVariantCall;
    carriers: Map<string, NovelCarrier>;
    inControls: boolean;
  }
  const acc = new Map<string, Acc>();
  for (const v of variants) {
    if (!categories.has(v.category) || !NOVEL_SIGNAL_EFFECTS.has(effectOf(v))) continue;
    if (v.reads < opts.minReads || v.share < minShare) continue;
    if (geneFilter && v.gene !== geneFilter) continue;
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
  const rows: NovelVariantRow[] = [];
  for (const [key, a] of acc) {
    if (a.carriers.size === 0) continue;
    const v = a.first;
    const carriers = [...a.carriers.values()].sort((x, y) => y.share - x.share || y.reads - x.reads || x.sample.localeCompare(y.sample));
    const maxShare = Math.max(...carriers.map((c) => c.share));
    const lowSupport = carriers.length < NOVEL_MIN_SAMPLES && maxShare < NOVEL_MIN_MAX_SHARE;
    if (lowSupport && !opts.showLowSupport) continue;
    const ref = v.sensitive_aa || v.ref_aa;
    const row: NovelVariantRow = {
      key,
      gene: v.gene,
      aaPosition: v.aa_position,
      refAa: ref,
      aa: v.aa,
      change: `p.${ref}${v.aa_position}${v.aa}`,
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
    };
    if (q && !`${row.gene} ${row.change} ${row.gene} ${row.aaPosition} ${carriers.map((c) => c.sample).join(" ")}`.toLowerCase().includes(q)) continue;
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

// ---------------------------------------------------------------------------
// Controls validation
// ---------------------------------------------------------------------------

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
  /** `gene:pos` for markers, window id (e.g. `crt_72_76`) for phased windows. */
  targetKey: string;
  kind: "marker" | "window";
  /** Expected allele / haplotype (`null` for an unknown strain). */
  expected: string | null;
  observed: string;
  status: string;
  verdict: ControlCheckVerdict;
  totalReads: number;
}

export interface PositiveControlRow {
  sample: string;
  /** Canonical catalog strain, the raw sheet value when not curated, or `null`. */
  strain: string | null;
  strainKnown: boolean;
  verdict: PositiveControlVerdict;
  verdictText: string;
  /** Every expected marker then window, in catalog order. */
  checks: ControlCheck[];
  mismatches: ControlCheck[];
  noCalls: number;
}

export interface NegativeControlRow {
  sample: string;
  verdict: "clean" | "leak";
  verdictText: string;
  leaks: NegativeControlLeak[];
  /** Distinct codons with reads. */
  codons: number;
  maxReads: number;
}

export interface ControlsView {
  positives: PositiveControlRow[];
  negatives: NegativeControlRow[];
  summary: { posOk: number; posTotal: number; negOk: number; negTotal: number };
}

export interface ControlsInput {
  qcSamples: readonly (Pick<SampleQcRow, "sample" | "role"> & { strain?: string })[];
  sampleMeta: Readonly<Record<string, SampleMeta | undefined>>;
  validations: readonly ControlValidationRow[];
  leaks: readonly NegativeControlLeak[];
  /** Projected calls (any category), for observed alleles at unknown-strain controls. */
  calls: readonly ResistanceCall[];
}

/** `crt:76` → `crt 76`; window ids keep their own form. */
export function controlTargetLabel(targetKey: string): string {
  return targetKey.includes(":") ? targetKey.replace(":", " ") : targetKey;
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
    return {
      sample,
      strain: rawStrain?.trim() || null,
      strainKnown: false,
      verdict: "unknown_strain",
      verdictText: "Strain unknown — set in sample sheet",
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
  return {
    positives,
    negatives,
    summary: {
      posOk: positives.filter((p) => p.verdict === "match").length,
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

// ---------------------------------------------------------------------------
// Overview & QC: critical resistance findings
// ---------------------------------------------------------------------------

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
export const CONTROLS_DEEP_LINK: Partial<RunViewState> = { tab: "resistance", resView: "novel", resNovelMode: "controls", resSelection: null };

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
