/**
 * Pure Resistance-tab analytics over projected `ResistanceBundle` rows.
 *
 * Aggregation settings (`cohortScope`, `mixedConvention`, `categories`), QC verdicts, the sample
 * brush and `Group by` recompute here in memory; only calling settings re-project in the worker.
 */

import {
  getAlleleMeta,
  getAllelesForMarker,
  getMarkerMeta,
  type ClinicalTier,
  type SelectiveDirection,
} from "../../panels/resistanceCatalog";
import type {
  CallStatus,
  ConcordanceState,
  ControlValidationRow,
  NegativeControlLeak,
  PhasedWindowCall,
  ResistanceCall,
  SampleProfileCall,
} from "../resistanceBundle";
import type { CohortScope, MarkerCategory, MixedConvention, ProfileDenominator } from "../resistanceProfiles";
import { stratumValue } from "../sampleAttributes";
import type { SampleMeta, SampleQcRow } from "../../types";

export const WILSON_Z_95 = 1.959963984540054;

/** Exact Wilson score 95% interval for `k / n` (`null` when `n === 0`). Mirrors Rust `wilson_ci_95`. */
export function wilsonCi95(k: number, n: number): readonly [number, number] | null {
  if (n <= 0) return null;
  const p = k / n;
  const z2 = WILSON_Z_95 * WILSON_Z_95;
  const d = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / d;
  const half = (WILSON_Z_95 * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / d;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

export type CohortSampleInput = Pick<SampleQcRow, "sample" | "role" | "status">;

export interface ResistanceCohort {
  scope: CohortScope;
  /** Clinical samples in scope, intersected with the brush when active. */
  samples: ReadonlySet<string>;
  scoped: ReadonlySet<string>;
  clinicalTotal: number;
  excluded: { warn: number; fail: number };
  brushSize: number;
}

function inScope(status: SampleQcRow["status"], scope: CohortScope): boolean {
  if (scope === "all_clinical") return true;
  if (scope === "pass_warn_clinical") return status === "pass" || status === "warn";
  return status === "pass";
}

/**
 * The prevalence cohort: clinical samples under the active QC verdicts and `cohortScope`,
 * intersected with `brushed` when non-empty. Controls never enter it.
 */
export function resolveCohort(input: {
  samples: readonly CohortSampleInput[];
  scope: CohortScope;
  brushed?: ReadonlySet<string> | null;
}): ResistanceCohort {
  const scoped = new Set<string>();
  const excluded = { warn: 0, fail: 0 };
  let clinicalTotal = 0;
  for (const s of input.samples) {
    if (s.role !== "sample") continue;
    clinicalTotal++;
    if (inScope(s.status, input.scope)) scoped.add(s.sample);
    else if (s.status === "warn") excluded.warn++;
    else excluded.fail++;
  }
  const brushSize = input.brushed?.size ?? 0;
  const samples = brushSize > 0 ? new Set([...scoped].filter((s) => input.brushed!.has(s))) : scoped;
  return { scope: input.scope, samples, scoped, clinicalTotal, excluded, brushSize };
}

const GENOTYPED: ReadonlySet<CallStatus> = new Set<CallStatus>(["WT", "SYN", "MUT", "POLY_MUT", "MIXED"]);

/** `WT`, `SYN`, `MUT`, `POLY_MUT` and `MIXED` count as genotyped; `ARTEFACT` and `NO_CALL` do not. */
export function isGenotyped(status: CallStatus): boolean {
  return GENOTYPED.has(status);
}

export const DRUG_GROUP_ORDER = [
  "artemisinin",
  "cq_aq",
  "lumefantrine",
  "piperaquine",
  "sp",
  "atovaquone",
  "vaccine_csp",
  "background",
] as const;

export const DRUG_GROUP_LABELS: Record<string, string> = {
  artemisinin: "Artemisinin partial resistance",
  cq_aq: "Chloroquine / amodiaquine",
  lumefantrine: "Lumefantrine (selection)",
  piperaquine: "Piperaquine",
  sp: "Sulfadoxine–pyrimethamine",
  atovaquone: "Atovaquone",
  vaccine_csp: "Vaccine antigen (csp)",
  background: "Background markers",
};

export function drugGroupRank(group: string): number {
  const i = (DRUG_GROUP_ORDER as readonly string[]).indexOf(group);
  return i >= 0 ? i : DRUG_GROUP_ORDER.length;
}

export function markerKeyOf(gene: string, aaPosition: number): string {
  return `${gene}:${aaPosition}`;
}

export function alleleKeyOf(gene: string, aaPosition: number, allele: string): string {
  return `${gene}:${aaPosition}:${allele}`;
}

export type AlleleRole = "sensitive" | "listed" | "unlisted";

export interface AllelePrevalence {
  key: string;
  markerKey: string;
  gene: string;
  geneId: string;
  aaPosition: number;
  allele: string;
  refAa: string;
  sensitiveAa: string;
  alleleRole: AlleleRole;
  category: string;
  drugGroup: string;
  tier: ClinicalTier | null;
  direction: SelectiveDirection | null;
  keyMarker: boolean;
  nEligible: number;
  nGenotyped: number;
  nArtefact: number;
  nNoCall: number;
  /** Pure + Mixed + Other + WT = nGenotyped. */
  pure: number;
  mixed: number;
  other: number;
  wt: number;
  nSingle: number;
  pureSingle: number;
  k: number;
  n: number;
  prevalence: number | null;
  ci: readonly [number, number] | null;
  /** Naive unweighted mean within-sample share over genotyped samples (not COI-adjusted). */
  meanWsaf: number | null;
  nMono: number;
  /** Naive frequency among monoclonal samples (not COI-adjusted). */
  monoclonalFreq: number | null;
  monoclonalRule: "panel_proxy";
  medianDepth: number | null;
  discordant: number;
  targets: string[];
  carriers: string[];
  positionAllWt: boolean;
}

export interface PrevalenceOptions {
  cohort: ReadonlySet<string>;
  convention: MixedConvention;
  categories: readonly MarkerCategory[];
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function conventionCounts(
  convention: MixedConvention,
  r: { pure: number; mixed: number; nGenotyped: number; pureSingle: number; nSingle: number }
): { k: number; n: number } {
  if (convention === "pure_only") return { k: r.pure, n: r.nGenotyped };
  if (convention === "exclude_mixed") return { k: r.pureSingle, n: r.nSingle };
  return { k: r.pure + r.mixed, n: r.nGenotyped };
}

/**
 * Per-allele prevalence over `cohort`, one row per allele at every codon in `categories`.
 * Alleles = curated catalog alleles ∪ alleles observed in genotyped cohort calls (the sensitive
 * allele included), mirroring Rust `compute_allele_prevalence`.
 */
export function computeAllelePrevalence(calls: readonly ResistanceCall[], opts: PrevalenceOptions): AllelePrevalence[] {
  const categories = new Set<string>(opts.categories);
  const polyclonal = new Set<string>();
  const byMarker = new Map<string, ResistanceCall[]>();
  for (const c of calls) {
    if (c.status === "MIXED" || c.status === "POLY_MUT") polyclonal.add(c.sample);
    if (!categories.has(c.category)) continue;
    const mk = markerKeyOf(c.gene, c.aa_position);
    const list = byMarker.get(mk);
    if (list) list.push(c);
    else byMarker.set(mk, [c]);
  }

  const out: AllelePrevalence[] = [];
  for (const [markerKey, markerCalls] of byMarker) {
    const first = markerCalls[0]!;
    const sens = first.sensitive_aa;
    const nEligible = opts.cohort.size;
    const genotyped: ResistanceCall[] = [];
    let nArtefact = 0;
    let discordant = 0;
    const depths: number[] = [];
    const targets = new Set<string>();
    const alleles = new Set<string>(getAllelesForMarker(first.gene, first.aa_position).map((a) => a.aa));
    for (const c of markerCalls) {
      if (!opts.cohort.has(c.sample)) continue;
      if (isGenotyped(c.status)) {
        genotyped.push(c);
        depths.push(c.total_reads);
        if (c.concordance === "discordant") discordant++;
        for (const t of c.targets) targets.add(t);
        for (const a of Object.keys(c.allele_freqs)) alleles.add(a);
      } else if (c.status === "ARTEFACT") nArtefact++;
    }
    if (alleles.size === 0) alleles.add(sens);
    const nGenotyped = genotyped.length;
    const nNoCall = nEligible - nGenotyped - nArtefact;
    const nSingle = genotyped.filter((c) => Object.keys(c.allele_freqs).length === 1).length;
    const mono = genotyped.filter((c) => !polyclonal.has(c.sample));
    const positionAllWt = nGenotyped > 0 && genotyped.every((c) => c.status === "WT" || c.status === "SYN");
    const markerMeta = getMarkerMeta(first.gene, first.aa_position);
    const medianDepth = median(depths);

    for (const allele of alleles) {
      const isSens = allele === sens;
      const meta = getAlleleMeta(first.gene, first.aa_position, allele);
      let pure = 0;
      let mixed = 0;
      let other = 0;
      let wt = 0;
      let pureSingle = 0;
      let wsafSum = 0;
      const carriers: string[] = [];
      for (const c of genotyped) {
        const fa = c.allele_freqs[allele] ?? 0;
        const fs = c.allele_freqs[sens] ?? 0;
        wsafSum += fa;
        if (fa > 0 && Object.keys(c.allele_freqs).length === 1) pureSingle++;
        const wtOnly = c.status === "WT" || c.status === "SYN";
        if (isSens) {
          if (wtOnly) pure++;
          else if (fs > 0) mixed++;
          else other++;
          if (fa > 0) carriers.push(c.sample);
        } else if (fa > 0 && fs <= 0) {
          pure++;
          carriers.push(c.sample);
        } else if (fa > 0) {
          mixed++;
          carriers.push(c.sample);
        } else if (wtOnly) wt++;
        else other++;
      }
      const counts = { pure, mixed, nGenotyped, pureSingle, nSingle };
      const { k, n } = conventionCounts(opts.convention, counts);
      const kMono = mono.filter((c) => Object.keys(c.allele_freqs).length === 1 && (c.allele_freqs[allele] ?? 0) > 0).length;
      out.push({
        key: alleleKeyOf(first.gene, first.aa_position, allele),
        markerKey,
        gene: first.gene,
        geneId: first.gene_id,
        aaPosition: first.aa_position,
        allele,
        refAa: first.ref_aa,
        sensitiveAa: sens,
        alleleRole: isSens ? "sensitive" : meta ? "listed" : "unlisted",
        category: first.category,
        drugGroup: markerMeta?.drug_group ?? first.group,
        tier: meta?.tier ?? null,
        direction: meta?.direction ?? null,
        keyMarker: markerMeta?.key_marker ?? false,
        nEligible,
        nGenotyped,
        nArtefact,
        nNoCall: Math.max(0, nNoCall),
        pure,
        mixed,
        other,
        wt,
        nSingle,
        pureSingle,
        k,
        n,
        prevalence: n > 0 ? k / n : null,
        ci: wilsonCi95(k, n),
        meanWsaf: nGenotyped > 0 ? wsafSum / nGenotyped : null,
        nMono: mono.length,
        monoclonalFreq: mono.length > 0 ? kMono / mono.length : null,
        monoclonalRule: "panel_proxy",
        medianDepth,
        discordant,
        targets: [...targets].sort(),
        carriers,
        positionAllWt,
      });
    }
  }
  return out.sort(comparePrevalenceRows);
}

const ROLE_RANK: Record<AlleleRole, number> = { listed: 0, unlisted: 1, sensitive: 2 };

/** Drug class, gene, codon, then listed → unlisted → sensitive alleles, then letter. */
export function comparePrevalenceRows(a: AllelePrevalence, b: AllelePrevalence): number {
  return (
    drugGroupRank(a.drugGroup) - drugGroupRank(b.drugGroup) ||
    a.gene.localeCompare(b.gene) ||
    a.aaPosition - b.aaPosition ||
    ROLE_RANK[a.alleleRole] - ROLE_RANK[b.alleleRole] ||
    a.allele.localeCompare(b.allele)
  );
}

export const UNASSIGNED_STRATUM = "Unassigned";

export interface CohortStratum {
  value: string;
  samples: string[];
}

/** Buckets cohort samples by `fieldId` (natural sort), with `Unassigned` last when non-empty. */
export function stratifyCohort(
  cohort: Iterable<string>,
  sampleMeta: Readonly<Record<string, SampleMeta | undefined>>,
  fieldId: string
): CohortStratum[] {
  const groups = new Map<string, string[]>();
  const unassigned: string[] = [];
  for (const s of cohort) {
    const v = stratumValue(sampleMeta[s], fieldId)?.trim();
    if (!v) unassigned.push(s);
    else {
      const list = groups.get(v);
      if (list) list.push(s);
      else groups.set(v, [s]);
    }
  }
  const natural = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
  const out = [...groups.entries()]
    .sort(([a], [b]) => natural(a, b))
    .map(([value, samples]) => ({ value, samples: samples.sort(natural) }));
  if (unassigned.length > 0) out.push({ value: UNASSIGNED_STRATUM, samples: unassigned.sort(natural) });
  return out;
}

export interface PrevalenceGroup {
  value: string;
  n: number;
  byKey: ReadonlyMap<string, AllelePrevalence>;
}

export interface GroupedPrevalence {
  overall: AllelePrevalence[];
  groups: PrevalenceGroup[];
}

export function computeGroupedPrevalence(
  calls: readonly ResistanceCall[],
  opts: PrevalenceOptions & {
    groupBy: string | null;
    sampleMeta: Readonly<Record<string, SampleMeta | undefined>>;
  }
): GroupedPrevalence {
  const overall = computeAllelePrevalence(calls, opts);
  if (!opts.groupBy) return { overall, groups: [] };
  const groups = stratifyCohort(opts.cohort, opts.sampleMeta, opts.groupBy).map((st) => {
    const rows = computeAllelePrevalence(calls, { ...opts, cohort: new Set(st.samples) });
    return { value: st.value, n: st.samples.length, byKey: new Map(rows.map((r) => [r.key, r])) };
  });
  return { overall, groups };
}

/** QC tones use ok/warn/err tokens; `bio` tones use the genotype palette (findings, not failures). */
export type AlertTone = "qc-err" | "qc-warn" | "bio" | "bio-outline";

export type AlertAction =
  | { kind: "view-controls" }
  | { kind: "view-gene"; gene: string }
  | { kind: "show-discordant" }
  | { kind: "view-marker"; key: string }
  | { kind: "widen-cohort" }
  | { kind: "assign-controls"; samples: string[] };

export interface ResistanceAlert {
  id:
    | "pos-control-mismatch"
    | "neg-control-leak"
    | "suspected-controls"
    | "k13-validated"
    | "k13-candidate"
    | "discordant"
    | "low-call-rate"
    | "empty-cohort";
  tone: AlertTone;
  message: string;
  actionLabel: string;
  action: AlertAction;
}

export interface AlertInput {
  calls: readonly ResistanceCall[];
  prevalence: readonly AllelePrevalence[];
  cohort: ReadonlySet<string>;
  controlValidations: readonly ControlValidationRow[];
  negativeLeaks: readonly NegativeControlLeak[];
  /** Cohort samples whose names look like lab controls (`detectSuspectedControls`). */
  suspectedControls?: readonly string[];
}

/**
 * Lab-control-like name tokens: dilution-series / mixture controls (`DS2-DC1-10`, `DC3`), `pos`,
 * `neg`, `ntc`, `ctrl`, `control`, `mix`, `mixture`, `dilution`, `std`. Tokens are delimited by
 * anything that is not a letter or digit (so `_` separates too, unlike `\b`).
 */
const CONTROL_NAME_RE =
  /(?:^|[^a-z0-9])(?:ds\d+-dc\d+|dc\d+|pos(?:ctrl)?|neg(?:ctrl)?|ntc|ctrl|control|mix(?:ture)?|dilution|std)(?=$|[^a-z0-9])/i;

/** `true` when a sample name looks like a lab control (positive, negative, mixture or dilution). */
export function looksLikeControlName(sample: string): boolean {
  return CONTROL_NAME_RE.test(sample);
}

/**
 * Clinical (`role === "sample"`) cohort samples whose names look like lab controls, in natural
 * order. These would otherwise silently enter clinical prevalence.
 */
export function detectSuspectedControls(samples: readonly SampleQcRow[], cohortSamples: ReadonlySet<string>): string[] {
  return samples
    .filter((s) => s.role === "sample" && cohortSamples.has(s.sample) && looksLikeControlName(s.sample))
    .map((s) => s.sample)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function alleleLabel(r: Pick<AllelePrevalence, "sensitiveAa" | "aaPosition" | "allele">): string {
  return `${r.sensitiveAa}${r.aaPosition}${r.allele}`;
}

function k13Alert(
  prevalence: readonly AllelePrevalence[],
  tier: ClinicalTier,
  id: "k13-validated" | "k13-candidate",
  tone: AlertTone,
  noun: string
): ResistanceAlert | null {
  const hits = prevalence.filter((r) => r.gene.toLowerCase() === "k13" && r.tier === tier && r.pure + r.mixed > 0);
  if (hits.length === 0) return null;
  const samples = new Set(hits.flatMap((r) => r.carriers));
  const names = hits.map((r) => `${alleleLabel(r)} (${r.pure + r.mixed})`).join(", ");
  return {
    id,
    tone,
    message: `${noun} k13 ${hits.length === 1 ? "allele" : "alleles"} detected in ${plural(samples.size, "cohort sample")}: ${names}.`,
    actionLabel: "View k13",
    action: { kind: "view-gene", gene: "k13" },
  };
}

/**
 * Actionable alerts in severity order: QC errors, suspected lab controls in the cohort, k13
 * findings, then other QC warnings.
 */
export function computeAlerts(input: AlertInput): ResistanceAlert[] {
  if (input.cohort.size === 0) {
    return [
      {
        id: "empty-cohort",
        tone: "qc-warn",
        message: "No clinical samples are in the cohort under the current scope.",
        actionLabel: "Widen to All clinical",
        action: { kind: "widen-cohort" },
      },
    ];
  }
  const out: ResistanceAlert[] = [];
  const mismatched = input.controlValidations.filter((v) => v.verdict === "mismatch" || v.verdict === "mixed_unexpected");
  if (mismatched.length > 0) {
    const controls = new Set(mismatched.map((v) => v.sample));
    const where = [...new Set(mismatched.map((v) => v.target_key))].slice(0, 4).join(", ");
    out.push({
      id: "pos-control-mismatch",
      tone: "qc-err",
      message: `${plural(controls.size, "positive control")} ${controls.size === 1 ? "differs" : "differ"} from the expected strain genotype (${where}).`,
      actionLabel: "View controls",
      action: { kind: "view-controls" },
    });
  }
  if (input.negativeLeaks.length > 0) {
    const negs = new Set(input.negativeLeaks.map((l) => l.sample));
    const maxReads = Math.max(...input.negativeLeaks.map((l) => l.total_reads));
    out.push({
      id: "neg-control-leak",
      tone: "qc-err",
      message: `${plural(negs.size, "negative control")} ${negs.size === 1 ? "has" : "have"} reads at ${plural(input.negativeLeaks.length, "resistance codon")} (max ${maxReads} reads).`,
      actionLabel: "View controls",
      action: { kind: "view-controls" },
    });
  }
  const suspected = (input.suspectedControls ?? []).filter((s) => input.cohort.has(s));
  if (suspected.length > 0) {
    const shown = suspected.slice(0, 2).join(", ") + (suspected.length > 2 ? ", …" : "");
    const n = suspected.length;
    out.push({
      id: "suspected-controls",
      tone: "qc-warn",
      message: `${plural(n, "cohort sample")} ${n === 1 ? "looks" : "look"} like ${n === 1 ? "a lab control" : "lab controls"} (${shown}) and ${n === 1 ? "is" : "are"} included in clinical prevalence.`,
      actionLabel: "Mark as controls",
      action: { kind: "assign-controls", samples: [...suspected] },
    });
  }
  const validated = k13Alert(input.prevalence, "who_validated", "k13-validated", "bio", "WHO-validated");
  if (validated) out.push(validated);
  const candidate = k13Alert(input.prevalence, "who_candidate", "k13-candidate", "bio-outline", "WHO candidate");
  if (candidate) out.push(candidate);

  const discordant = input.calls.filter((c) => input.cohort.has(c.sample) && c.concordance === "discordant").length;
  if (discordant > 0) {
    out.push({
      id: "discordant",
      tone: "qc-warn",
      message: `${plural(discordant, "call")} disagree between overlapping amplicons.`,
      actionLabel: "Show discordant",
      action: { kind: "show-discordant" },
    });
  }
  const seen = new Set<string>();
  const low: AllelePrevalence[] = [];
  for (const r of input.prevalence) {
    if (!r.keyMarker || seen.has(r.markerKey) || r.nEligible === 0) continue;
    seen.add(r.markerKey);
    if (r.nGenotyped / r.nEligible < 0.5) low.push(r);
  }
  if (low.length > 0) {
    const worst = [...low].sort((a, b) => a.nGenotyped / a.nEligible - b.nGenotyped / b.nEligible)[0]!;
    out.push({
      id: "low-call-rate",
      tone: "qc-warn",
      message: `${plural(low.length, "key marker")} genotyped in under 50% of the cohort (lowest: ${worst.gene} ${worst.aaPosition}, ${worst.nGenotyped}/${worst.nEligible}).`,
      actionLabel: "View marker",
      action: { kind: "view-marker", key: worst.markerKey },
    });
  }
  return out;
}

export const RESISTANCE_POOLS: ReadonlySet<string> = new Set([
  "R1.2",
  "R2.1",
  "R1.1",
  "M1.1",
  "M2.1",
  "v1",
  "v2",
  "AMPLseq",
  "spotmalaria_grc1",
  "spotmalaria_grc2",
]);

/** Custom panels may carry markers, so they count as capable. */
export function panelHasResistanceMarkers(panel: { pools: readonly string[]; isCustom: boolean }): boolean {
  return panel.isCustom || panel.pools.some((p) => RESISTANCE_POOLS.has(p));
}

/** Runs annotated before the curated v2 marker table (or with no recorded version) should re-annotate. */
export function needsMarkerRefresh(markersSchemaVersion: number | null): boolean {
  return markersSchemaVersion === null || markersSchemaVersion < 2;
}

export type ResistanceEmptyState =
  | { state: 1; kind: "no_markers" }
  | { state: 2; kind: "no_aa_outputs" }
  | { state: 3; kind: "no_marker_rows" }
  | { state: 4; kind: "empty_cohort"; clinicalTotal: number }
  | { state: 5; kind: "empty_brush"; brushSize: number }
  | { state: 6; kind: "no_matches" }
  | { state: 7; kind: "error"; message: string };

export interface EmptyStateInput {
  hasAaCalls: boolean;
  panelHasMarkers: boolean;
  status: "idle" | "loading" | "ready" | "error";
  error?: string | null;
  /** Projected calls in the bundle (0 = header-only `aa_calls.tsv`). */
  nCalls: number;
  clinicalTotal: number;
  /** Cohort size before the brush. */
  nScoped: number;
  brushSize: number;
  /** Cohort size after the brush. */
  nCohort: number;
  /** Rows left in the active view after gene / search / category filters. */
  nVisible: number;
}

/**
 * Deterministic empty-state cascade. States 1–3 replace the data region; 4–7 keep the toolbar so the
 * user can fix the cause. Returns `null` when there is data to show (or it is still loading).
 */
export function classifyEmptyState(i: EmptyStateInput): ResistanceEmptyState | null {
  if (!i.hasAaCalls) return i.panelHasMarkers ? { state: 2, kind: "no_aa_outputs" } : { state: 1, kind: "no_markers" };
  if (i.status === "error") return { state: 7, kind: "error", message: i.error ?? "Resistance projection failed" };
  if (i.status !== "ready") return null;
  if (i.nCalls === 0) return i.panelHasMarkers ? { state: 3, kind: "no_marker_rows" } : { state: 1, kind: "no_markers" };
  if (i.nScoped === 0) return { state: 4, kind: "empty_cohort", clinicalTotal: i.clinicalTotal };
  if (i.brushSize > 0 && i.nCohort === 0) return { state: 5, kind: "empty_brush", brushSize: i.brushSize };
  if (i.nVisible === 0) return { state: 6, kind: "no_matches" };
  return null;
}

export interface ProfilePrevalence {
  profileId: string;
  label: string;
  drugGroup: string;
  kind: string;
  confirmed: number;
  possible: number;
  absent: number;
  incomplete: number;
  /** CONFIRMED samples with ≥1 ungenotyped unit (OR rollups); in `confirmed` only under `all_resolved`. */
  confirmedPartial: number;
  n: number;
  /** Confirmed / n. */
  lower: number | null;
  /** (Confirmed + Possible) / n. */
  upper: number | null;
  lowerCi: readonly [number, number] | null;
  upperCi: readonly [number, number] | null;
  carriers: string[];
}

/**
 * Per-profile prevalence range over the cohort for Overview drug-class cards, with the same
 * denominator rules as `computeMultiLocusProfiles` and Rust `compute_haplotype_prevalence`:
 *
 * - AND profiles: `n` = complete CONFIRMED + POSSIBLE + complete ABSENT, plus partial ABSENT under
 *   `all_resolved`.
 * - OR rollups (`kind === "any"`): `n` = complete CONFIRMED + complete ABSENT, plus partial
 *   CONFIRMED under `all_resolved`. Under `complete_only` a partial CONFIRMED carrier enters neither
 *   `confirmed` nor `n` (nor `carriers`); it is counted in `confirmedPartial`.
 */
export function computeProfilePrevalence(
  profiles: readonly SampleProfileCall[],
  cohort: ReadonlySet<string>,
  denominator: ProfileDenominator
): ProfilePrevalence[] {
  const byId = new Map<string, ProfilePrevalence>();
  for (const p of profiles) {
    if (!cohort.has(p.sample)) continue;
    let row = byId.get(p.profile_id);
    if (!row) {
      row = {
        profileId: p.profile_id,
        label: p.label,
        drugGroup: p.drug_group,
        kind: p.kind,
        confirmed: 0,
        possible: 0,
        absent: 0,
        incomplete: 0,
        confirmedPartial: 0,
        n: 0,
        lower: null,
        upper: null,
        lowerCi: null,
        upperCi: null,
        carriers: [],
      };
      byId.set(p.profile_id, row);
    }
    const isAny = p.kind === "any";
    if (p.state === "CONFIRMED") {
      if (p.is_complete || (isAny && denominator === "all_resolved")) {
        row.confirmed++;
        row.n++;
        row.carriers.push(p.sample);
      } else row.confirmedPartial++;
    } else if (p.state === "POSSIBLE") {
      row.possible++;
      if (!isAny) row.n++;
      row.carriers.push(p.sample);
    } else if (p.state === "ABSENT") {
      row.absent++;
      if (p.is_complete || (!isAny && denominator === "all_resolved")) row.n++;
    } else row.incomplete++;
  }
  const out = [...byId.values()];
  for (const r of out) {
    if (r.n === 0) continue;
    r.lower = r.confirmed / r.n;
    r.upper = (r.confirmed + r.possible) / r.n;
    r.lowerCi = wilsonCi95(r.confirmed, r.n);
    r.upperCi = wilsonCi95(r.confirmed + r.possible, r.n);
  }
  return out.sort(
    (a, b) => drugGroupRank(a.drugGroup) - drugGroupRank(b.drugGroup) || (a.kind === "any" ? 0 : 1) - (b.kind === "any" ? 0 : 1)
  );
}

export interface DrugClassCardLine {
  kind: "allele" | "profile" | "window";
  key: string;
  label: string;
  /** Point prevalence (profiles: Confirmed %). */
  value: number | null;
  ci: readonly [number, number] | null;
  /** Profiles only: (Confirmed + Possible) %, upper end of phasing range. */
  upper?: number | null;
  n: number;
}

export interface DrugClassCardOptions {
  phasedWindows?: readonly PhasedWindowCall[];
  cohort?: ReadonlySet<string>;
  convention?: MixedConvention;
}

export interface DrugClassCard {
  group: string;
  label: string;
  lines: DrugClassCardLine[];
  footnote?: string;
}

const TIER_RANK: Record<ClinicalTier, number> = {
  who_validated: 0,
  who_candidate: 1,
  associated: 2,
  exploratory: 3,
  benign: 4,
};

const CARD_FOOTNOTES: Record<string, string> = {
  piperaquine: "plasmepsin 2/3 CNV not assayed",
  lumefantrine: "mdr1 copy number not assayed",
};

/** Row label such as `crt K76T`, or `mdr1 N86` for a curated sensitive allele. */
export function prevalenceRowLabel(r: AllelePrevalence): string {
  return r.alleleRole === "sensitive" ? `${r.gene} ${r.sensitiveAa}${r.aaPosition}` : `${r.gene} ${alleleLabel(r)}`;
}

type CuratedHeadlineSpec =
  | { kind: "profile"; id: string }
  | { kind: "allele"; key: string }
  | { kind: "window"; windowId: string; haplotype: string; label: string }
  | { kind: "top_k13_validated" };

const CURATED_DRUG_CLASS_HEADLINES: Readonly<Record<string, readonly CuratedHeadlineSpec[]>> = {
  sp: [
    { kind: "profile", id: "sp_quintuple" },
    { kind: "profile", id: "dhfr_triple" },
    { kind: "profile", id: "dhps_double" },
    { kind: "allele", key: "dhps:581:G" },
  ],
  cq_aq: [
    { kind: "allele", key: "crt:76:T" },
    { kind: "window", windowId: "crt_72_76", haplotype: "CVIET", label: "crt CVIET" },
    { kind: "allele", key: "mdr1:86:Y" },
  ],
  artemisinin: [
    { kind: "profile", id: "k13_who_validated_any" },
    { kind: "profile", id: "k13_who_candidate_any" },
    { kind: "top_k13_validated" },
  ],
  lumefantrine: [
    { kind: "allele", key: "mdr1:86:N" },
    { kind: "profile", id: "mdr1_nfd" },
  ],
  piperaquine: [
    { kind: "profile", id: "crt_ppq_any" },
    { kind: "allele", key: "exo:415:G" },
  ],
};

function profileCardLine(p: ProfilePrevalence): DrugClassCardLine {
  return { kind: "profile", key: p.profileId, label: p.label, value: p.lower, ci: p.lowerCi, upper: p.upper, n: p.n };
}

function alleleCardLine(r: AllelePrevalence): DrugClassCardLine {
  return { kind: "allele", key: r.key, label: prevalenceRowLabel(r), value: r.prevalence, ci: r.ci, n: r.n };
}

function windowHaplotypeCardLine(
  windowId: string,
  haplotype: string,
  label: string,
  opts?: DrugClassCardOptions
): DrugClassCardLine | null {
  const windows = opts?.phasedWindows;
  if (!windows || windows.length === 0) return null;
  const genotyped = windows.filter(
    (w) => w.window_id === windowId && isGenotyped(w.status) && (!opts?.cohort || opts.cohort.has(w.sample))
  );
  if (genotyped.length === 0) return null;
  const convention = opts?.convention ?? "carrier";
  let k = 0;
  let n = genotyped.length;
  if (convention === "exclude_mixed") {
    const single = genotyped.filter((w) => Object.keys(w.haplotypes).length === 1);
    n = single.length;
    k = single.filter((w) => (w.haplotypes[haplotype] ?? 0) > 0).length;
  } else if (convention === "pure_only") {
    k = genotyped.filter((w) => Object.keys(w.haplotypes).length === 1 && (w.haplotypes[haplotype] ?? 0) > 0).length;
  } else {
    k = genotyped.filter((w) => (w.haplotypes[haplotype] ?? 0) > 0).length;
  }
  if (n === 0) return null;
  return { kind: "window", key: windowId, label, value: k / n, ci: wilsonCi95(k, n), n };
}

/**
 * One card per drug class with genotyped data, in `DRUG_GROUP_ORDER`. Uses an explicit curated
 * headline priority order per major drug class (falling back to group profiles and curated
 * key-marker alleles by tier and prevalence); at most 3 lines per card.
 */
export function buildDrugClassCards(
  prevalence: readonly AllelePrevalence[],
  profiles: readonly ProfilePrevalence[],
  opts?: DrugClassCardOptions
): DrugClassCard[] {
  const groups = new Set<string>();
  for (const r of prevalence) if (r.nGenotyped > 0) groups.add(r.drugGroup);

  const alleleByKey = new Map<string, AllelePrevalence>();
  for (const r of prevalence) if (r.n > 0) alleleByKey.set(r.key, r);
  const profileById = new Map<string, ProfilePrevalence>();
  for (const p of profiles) if (p.n > 0) profileById.set(p.profileId, p);

  return [...groups]
    .sort((a, b) => drugGroupRank(a) - drugGroupRank(b))
    .map((group) => {
      const specs = CURATED_DRUG_CLASS_HEADLINES[group];
      const curated: DrugClassCardLine[] = [];
      if (specs) {
        for (const spec of specs) {
          if (curated.length >= 3) break;
          if (spec.kind === "profile") {
            const p = profileById.get(spec.id);
            if (p) curated.push(profileCardLine(p));
          } else if (spec.kind === "allele") {
            const r = alleleByKey.get(spec.key);
            if (r) curated.push(alleleCardLine(r));
          } else if (spec.kind === "window") {
            const w = windowHaplotypeCardLine(spec.windowId, spec.haplotype, spec.label, opts);
            if (w) curated.push(w);
          } else if (spec.kind === "top_k13_validated") {
            const top = prevalence
              .filter((r) => r.gene.toLowerCase() === "k13" && r.tier === "who_validated" && r.n > 0)
              .sort((a, b) => (b.prevalence ?? 0) - (a.prevalence ?? 0) || comparePrevalenceRows(a, b))[0];
            if (top) curated.push(alleleCardLine(top));
          }
        }
      }

      if (curated.length > 0) {
        return {
          group,
          label: DRUG_GROUP_LABELS[group] ?? group,
          lines: curated.slice(0, 3),
          footnote: CARD_FOOTNOTES[group],
        };
      }

      const profileLines: DrugClassCardLine[] = profiles
        .filter((p) => p.drugGroup === group && p.n > 0)
        .map(profileCardLine);
      const alleleLines: DrugClassCardLine[] = prevalence
        .filter((r) => r.drugGroup === group && r.keyMarker && r.tier !== null && r.tier !== "benign" && r.n > 0)
        .sort(
          (a, b) =>
            TIER_RANK[a.tier!] - TIER_RANK[b.tier!] ||
            (b.prevalence ?? 0) - (a.prevalence ?? 0) ||
            comparePrevalenceRows(a, b)
        )
        .map(alleleCardLine);
      return {
        group,
        label: DRUG_GROUP_LABELS[group] ?? group,
        lines: [...profileLines, ...alleleLines].slice(0, 3),
        footnote: CARD_FOOTNOTES[group],
      };
    });
}

export type PrevalenceTableItem =
  | { type: "gene"; gene: string; drugGroup: string; codons: number }
  | { type: "allele"; row: AllelePrevalence }
  | {
      type: "wt-summary";
      gene: string;
      codons: number;
      /** Largest genotyped count across the collapsed codons (= `maxGenotyped`). */
      n: number;
      minGenotyped: number;
      maxGenotyped: number;
      markerKeys: string[];
    };

export interface PrevalenceTableOptions {
  gene: string;
  query: string;
  expandWt: boolean;
  discordantOnly?: boolean;
}

function rowHaystack(r: AllelePrevalence): string {
  const parts = [
    r.gene,
    String(r.aaPosition),
    `${r.gene}${r.aaPosition}`,
    `${r.gene}:${r.aaPosition}`,
    `${r.gene}:${r.aaPosition}:${r.allele}`,
    `${r.aaPosition}${r.allele}`,
    alleleLabel(r),
    prevalenceRowLabel(r),
    r.drugGroup,
    DRUG_GROUP_LABELS[r.drugGroup] ?? "",
  ];
  if (r.tier) parts.push(r.tier, r.tier.replace(/_/g, " "));
  if (r.alleleRole !== "sensitive") parts.push(...r.carriers);
  return parts.join(" ").toLowerCase();
}

/** Lower-cased search tokens; `crt:76` stays one token (matched against `gene:pos`). */
export function prevalenceQueryTokens(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

function matchesQuery(r: AllelePrevalence, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const hay = rowHaystack(r);
  return tokens.every((t) => hay.includes(t));
}

/**
 * Rows grouped by gene (input order, i.e. `comparePrevalenceRows`). At polymorphic codons the
 * uncurated sensitive allele is hidden (its count is the WT column) and, unless `expandWt`,
 * zero-carrier alleles too. All-WT codons collapse into one summary row per gene unless `expandWt`
 * or a search is active: a search never hides a matching codon in a summary row. At an all-WT codon
 * the search shows the allele rows it names (`C580Y`), or one row for the codon when it matches
 * every allele there (`k13`, `crt:76`).
 */
export function buildPrevalenceTable(rows: readonly AllelePrevalence[], opts: PrevalenceTableOptions): PrevalenceTableItem[] {
  const tokens = prevalenceQueryTokens(opts.query);
  const geneFilter = opts.gene === "all" ? null : opts.gene.toLowerCase();

  // gene -> markerKey -> rows (insertion order preserved)
  const genes = new Map<string, { drugGroup: string; markers: Map<string, AllelePrevalence[]> }>();
  for (const r of rows) {
    if (geneFilter && r.gene.toLowerCase() !== geneFilter) continue;
    if (opts.discordantOnly && r.discordant === 0) continue;
    let g = genes.get(r.gene);
    if (!g) {
      g = { drugGroup: r.drugGroup, markers: new Map() };
      genes.set(r.gene, g);
    }
    const list = g.markers.get(r.markerKey);
    if (list) list.push(r);
    else g.markers.set(r.markerKey, [r]);
  }

  const out: PrevalenceTableItem[] = [];
  for (const [gene, g] of genes) {
    const visible: AllelePrevalence[] = [];
    const collapsed: AllelePrevalence[] = [];
    for (const markerRows of g.markers.values()) {
      const allWt = markerRows[0]!.positionAllWt;
      const shown = allWt
        ? markerRows
        : markerRows.filter(
            (r) =>
              !(r.alleleRole === "sensitive" && r.tier === null) &&
              (opts.expandWt || r.alleleRole === "sensitive" || r.pure + r.mixed > 0)
          );
      const matched = shown.filter((r) => matchesQuery(r, tokens));
      if (matched.length === 0) continue;
      if (allWt && !opts.expandWt) {
        if (tokens.length === 0) collapsed.push(matched[0]!);
        else if (matched.length < shown.length) visible.push(...matched);
        else visible.push(matched.find((r) => r.alleleRole === "sensitive") ?? matched[0]!);
      } else visible.push(...matched);
    }
    if (visible.length === 0 && collapsed.length === 0) continue;
    out.push({ type: "gene", gene, drugGroup: g.drugGroup, codons: g.markers.size });
    for (const r of visible) out.push({ type: "allele", row: r });
    if (collapsed.length > 0) {
      const counts = collapsed.map((r) => r.nGenotyped);
      const maxGenotyped = Math.max(...counts);
      out.push({
        type: "wt-summary",
        gene,
        codons: collapsed.length,
        n: maxGenotyped,
        minGenotyped: Math.min(...counts),
        maxGenotyped,
        markerKeys: collapsed.map((r) => r.markerKey),
      });
    }
  }
  return out;
}

export interface TargetEvidence {
  target: string;
  samples: number;
  reads: Record<string, number>;
  totalReads: number;
}

export interface MarkerTargetSummary {
  targets: TargetEvidence[];
  concordance: Record<ConcordanceState, number>;
}

/** Parses `target_breakdown` (`T1=K:60,T:40;T2=K:50`) across calls at one codon. */
export function summarizeMarkerTargets(calls: readonly ResistanceCall[]): MarkerTargetSummary {
  const byTarget = new Map<string, TargetEvidence>();
  const concordance: Record<ConcordanceState, number> = { single_target: 0, concordant: 0, partial: 0, discordant: 0, na: 0 };
  for (const c of calls) {
    concordance[c.concordance] = (concordance[c.concordance] ?? 0) + 1;
    for (const part of c.target_breakdown.split(";")) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      const target = part.slice(0, eq);
      let ev = byTarget.get(target);
      if (!ev) {
        ev = { target, samples: 0, reads: {}, totalReads: 0 };
        byTarget.set(target, ev);
      }
      ev.samples++;
      for (const tok of part.slice(eq + 1).split(",")) {
        const [aa, n] = tok.split(":");
        const reads = Number(n);
        if (!aa || !Number.isFinite(reads)) continue;
        ev.reads[aa] = (ev.reads[aa] ?? 0) + reads;
        ev.totalReads += reads;
      }
    }
  }
  return { targets: [...byTarget.values()].sort((a, b) => a.target.localeCompare(b.target)), concordance };
}
