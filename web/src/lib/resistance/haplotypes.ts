/**
 * Pure presentation and aggregation helpers for the Resistance Haplotypes sub-view
 * (`Within-amplicon` curated physically phased windows and `Multi-locus profiles`) and
 * `HaplotypeInspector`.
 */

import {
  getGeneMeta,
  getMarkerMeta,
  getProfileDef,
  getWindowDef,
  RESISTANCE_CATALOG,
  type MultiLocusProfileDef,
} from "../../panels/resistanceCatalog";
import type { CallStatus, ConcordanceState, PhasedWindowCall, ProfileState, SampleProfileCall } from "../resistanceBundle";
import type { MarkerCategory, MixedConvention, ProfileDenominator } from "../resistanceProfiles";
import { drugGroupRank, isGenotyped, stratifyCohort, wilsonCi95 } from "./aggregate";
import { fmtPct } from "./format";
import type { SampleMeta } from "../../types";

export const DYNAMIC_K13_CIS_WINDOW_ID = "k13_cis_double";

const CATALOG_WINDOW_ORDER = new Map<string, number>(
  RESISTANCE_CATALOG.windows.map((w, i) => [w.window_id, i])
);
const CATALOG_PROFILE_ORDER = new Map<string, number>(
  RESISTANCE_CATALOG.profiles.map((p, i) => [p.profile_id, i])
);

/**
 * Only curated catalog windows and the dynamic `k13_cis_double` window are permitted in the
 * Within-amplicon view (never 53-codon `mdr2` or 14-codon `k13` concatenations).
 */
export function isCuratedPhasedWindowId(windowId: string): boolean {
  return windowId === DYNAMIC_K13_CIS_WINDOW_ID || getWindowDef(windowId) !== undefined;
}

export interface HaplotypeResidue {
  index: number;
  position: number | null;
  aa: string;
  sensitiveAa: string | null;
  isAlt: boolean;
}

export interface HaplotypeDiff {
  haplotype: string;
  sensitiveHaplotype: string;
  isSensitive: boolean;
  nonSensitiveCount: number;
  residues: HaplotypeResidue[];
}

function splitResidues(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  return trimmed.includes("/") ? trimmed.split("/").filter(Boolean) : [...trimmed];
}

/**
 * Splits a phased haplotype string into per-codon residues anchored to `sensitiveHaplotype`,
 * marking every residue that differs from the drug-sensitive baseline as `isAlt`.
 */
export function diffHaplotypeResidues(
  haplotype: string,
  sensitiveHaplotype: string,
  positions?: readonly number[]
): HaplotypeDiff {
  const hapTokens = splitResidues(haplotype);
  const sensTokens = splitResidues(sensitiveHaplotype);
  let nonSensitiveCount = 0;
  const residues: HaplotypeResidue[] = hapTokens.map((aa, index) => {
    const sensitiveAa = sensTokens[index] ?? null;
    const isAlt = sensitiveAa !== null && aa.toUpperCase() !== sensitiveAa.toUpperCase();
    if (isAlt) nonSensitiveCount++;
    return {
      index,
      position: positions?.[index] ?? null,
      aa,
      sensitiveAa,
      isAlt,
    };
  });
  const compactHap = hapTokens.join("");
  const compactSens = sensTokens.join("");
  const isSensitive =
    hapTokens.length > 0 && hapTokens.length === sensTokens.length && nonSensitiveCount === 0;
  return {
    haplotype: compactHap,
    sensitiveHaplotype: compactSens,
    isSensitive,
    nonSensitiveCount,
    residues,
  };
}

export interface PhasedHaplotypeRow {
  key: string;
  windowId: string;
  selectionId: string;
  windowLabel: string;
  gene: string;
  drugGroup: string;
  positions: number[];
  sensitiveHaplotype: string;
  haplotype: string;
  alias: string | null;
  diff: HaplotypeDiff;
  isSensitive: boolean;
  nEligible: number;
  nGenotyped: number;
  nSingle: number;
  carriersCount: number;
  soleCount: number;
  mixedCount: number;
  k: number;
  n: number;
  prevalence: number | null;
  ci: readonly [number, number] | null;
  maxWsaf: number | null;
  meanWsaf: number | null;
  targets: string[];
  carriers: string[];
  soleCarriers: string[];
}

export interface PhasedWindowGroup {
  /** Selection ID (`window_id`, or `k13_cis_double:<positions>` if multiple cis-double position sets exist). */
  id: string;
  windowId: string;
  label: string;
  gene: string;
  drugGroup: string;
  positions: number[];
  sensitiveHaplotype: string;
  isDynamic: boolean;
  nEligible: number;
  nGenotyped: number;
  nArtefact: number;
  nNoCall: number;
  discordant: number;
  targets: string[];
  concordance: Record<ConcordanceState, number>;
  rows: PhasedHaplotypeRow[];
}

export interface PhasedWindowOptions {
  cohort: ReadonlySet<string>;
  convention: MixedConvention;
  categories?: readonly MarkerCategory[];
  gene?: string;
  query?: string;
  discordantOnly?: boolean;
}

function windowConventionCounts(
  convention: MixedConvention,
  r: { sole: number; mixed: number; nGenotyped: number; nSingle: number }
): { k: number; n: number } {
  if (convention === "pure_only") return { k: r.sole, n: r.nGenotyped };
  if (convention === "exclude_mixed") return { k: r.sole, n: r.nSingle };
  return { k: r.sole + r.mixed, n: r.nGenotyped };
}

function windowGroupKey(w: PhasedWindowCall): string {
  return w.window_id === DYNAMIC_K13_CIS_WINDOW_ID
    ? `${DYNAMIC_K13_CIS_WINDOW_ID}:${w.positions.join("/")}`
    : w.window_id;
}

function hapRowMatchesQuery(row: PhasedHaplotypeRow, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const residueTokens = row.diff.residues.flatMap((r) => {
    const out: string[] = [];
    if (r.position !== null) {
      out.push(String(r.position), `${r.position}${r.aa}`);
      if (r.sensitiveAa) out.push(`${r.sensitiveAa}${r.position}${r.aa}`);
    }
    return out;
  });
  const hay = [
    row.windowId,
    row.windowLabel,
    row.gene,
    row.haplotype,
    row.sensitiveHaplotype,
    row.alias ?? "",
    ...row.targets,
    ...residueTokens,
    ...row.carriers,
  ]
    .join(" ")
    .toLowerCase();
  return tokens.every((t) => hay.includes(t));
}

/**
 * Aggregates curated within-amplicon physically phased windows over `cohort`, deduplicating
 * overlapping targets and computing carrier prevalence + Wilson 95% CIs, sole carriers, and
 * max WSAF under the active `MixedConvention`.
 */
export function computePhasedWindowGroups(
  phasedWindows: readonly PhasedWindowCall[],
  opts: PhasedWindowOptions
): PhasedWindowGroup[] {
  const categorySet = opts.categories ? new Set<string>(opts.categories) : null;
  const geneFilter = opts.gene && opts.gene !== "all" ? opts.gene.toLowerCase() : null;
  const queryTokens = (opts.query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);

  // Count distinct dynamic k13_cis_double position signatures so single-signature uses plain `k13_cis_double`.
  const dynamicKeys = new Set<string>();
  for (const w of phasedWindows) {
    if (w.window_id === DYNAMIC_K13_CIS_WINDOW_ID) dynamicKeys.add(windowGroupKey(w));
  }

  // Group cohort calls by window bucket, deduplicating by sample defensively.
  const buckets = new Map<
    string,
    {
      selectionId: string;
      first: PhasedWindowCall;
      bySample: Map<string, PhasedWindowCall>;
    }
  >();

  for (const w of phasedWindows) {
    if (!isCuratedPhasedWindowId(w.window_id)) continue;
    const geneMeta = getGeneMeta(w.gene);
    const category = geneMeta?.default_category ?? "drug_resistance";
    if (categorySet && !categorySet.has(category)) continue;
    if (geneFilter && w.gene.toLowerCase() !== geneFilter) continue;

    const rawKey = windowGroupKey(w);
    const selectionId =
      w.window_id === DYNAMIC_K13_CIS_WINDOW_ID && dynamicKeys.size <= 1
        ? DYNAMIC_K13_CIS_WINDOW_ID
        : rawKey;

    let bucket = buckets.get(selectionId);
    if (!bucket) {
      bucket = { selectionId, first: w, bySample: new Map() };
      buckets.set(selectionId, bucket);
    }
    if (!opts.cohort.has(w.sample)) continue;
    const prev = bucket.bySample.get(w.sample);
    if (!prev || (!isGenotyped(prev.status) && isGenotyped(w.status))) {
      bucket.bySample.set(w.sample, w);
    }
  }

  const out: PhasedWindowGroup[] = [];
  const nEligible = opts.cohort.size;

  for (const bucket of buckets.values()) {
    const first = bucket.first;
    const catalogWin = getWindowDef(first.window_id);
    const geneMeta = getGeneMeta(first.gene);
    const drugGroup = geneMeta?.default_drug_group ?? "background";
    const sensitiveHap = catalogWin?.sensitive_haplotype ?? first.sensitive_haplotype;
    const positions = catalogWin?.positions ?? first.positions;
    const windowLabel = catalogWin?.label ?? first.label;

    const genotyped: PhasedWindowCall[] = [];
    let nArtefact = 0;
    let discordant = 0;
    const targets = new Set<string>();
    const concordance: Record<ConcordanceState, number> = {
      single_target: 0,
      concordant: 0,
      partial: 0,
      discordant: 0,
      na: 0,
    };
    const hapSet = new Set<string>();
    const aliasMap = new Map<string, string>();
    if (catalogWin) {
      for (const [h, lbl] of Object.entries(catalogWin.named_haplotypes)) aliasMap.set(h, lbl);
    }

    for (const w of bucket.bySample.values()) {
      concordance[w.concordance] = (concordance[w.concordance] ?? 0) + 1;
      if (w.concordance === "discordant") discordant++;
      for (const [h, lbl] of Object.entries(w.haplotype_labels)) {
        if (lbl && !aliasMap.has(h)) aliasMap.set(h, lbl);
      }
      if (isGenotyped(w.status)) {
        genotyped.push(w);
        for (const t of w.targets) targets.add(t);
        for (const h of Object.keys(w.haplotypes)) hapSet.add(h);
      } else if (w.status === "ARTEFACT") {
        nArtefact++;
      }
    }

    if (opts.discordantOnly && discordant === 0) continue;

    const nGenotyped = genotyped.length;
    const nNoCall = Math.max(0, nEligible - nGenotyped - nArtefact);
    const nSingle = genotyped.filter((w) => Object.keys(w.haplotypes).length === 1).length;
    const sortedTargets = [...targets].sort();

    const rows: PhasedHaplotypeRow[] = [];
    for (const hap of hapSet) {
      let sole = 0;
      let mixed = 0;
      let maxWsaf = -1;
      let wsafSum = 0;
      const carriers: string[] = [];
      const soleCarriers: string[] = [];

      for (const w of genotyped) {
        const f = w.haplotypes[hap] ?? 0;
        wsafSum += f;
        if (f > 0) {
          carriers.push(w.sample);
          if (f > maxWsaf) maxWsaf = f;
          if (Object.keys(w.haplotypes).length === 1) {
            sole++;
            soleCarriers.push(w.sample);
          } else {
            mixed++;
          }
        }
      }
      carriers.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      soleCarriers.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

      const diff = diffHaplotypeResidues(hap, sensitiveHap, positions);
      const { k, n } = windowConventionCounts(opts.convention, { sole, mixed, nGenotyped, nSingle });

      const row: PhasedHaplotypeRow = {
        key: `${bucket.selectionId}:${hap}`,
        windowId: first.window_id,
        selectionId: bucket.selectionId,
        windowLabel,
        gene: first.gene,
        drugGroup,
        positions: [...positions],
        sensitiveHaplotype: sensitiveHap,
        haplotype: hap,
        alias: aliasMap.get(hap) ?? null,
        diff,
        isSensitive: diff.isSensitive,
        nEligible,
        nGenotyped,
        nSingle,
        carriersCount: sole + mixed,
        soleCount: sole,
        mixedCount: mixed,
        k,
        n,
        prevalence: n > 0 ? k / n : null,
        ci: wilsonCi95(k, n),
        maxWsaf: maxWsaf >= 0 ? maxWsaf : null,
        meanWsaf: nGenotyped > 0 ? wsafSum / nGenotyped : null,
        targets: sortedTargets,
        carriers,
        soleCarriers,
      };
      if (hapRowMatchesQuery(row, queryTokens)) rows.push(row);
    }

    if (rows.length === 0) continue;

    rows.sort(
      (a, b) =>
        b.carriersCount - a.carriersCount ||
        b.soleCount - a.soleCount ||
        (a.isSensitive ? 1 : 0) - (b.isSensitive ? 1 : 0) ||
        a.haplotype.localeCompare(b.haplotype)
    );

    out.push({
      id: bucket.selectionId,
      windowId: first.window_id,
      label: windowLabel,
      gene: first.gene,
      drugGroup,
      positions: [...positions],
      sensitiveHaplotype: sensitiveHap,
      isDynamic: first.window_id === DYNAMIC_K13_CIS_WINDOW_ID,
      nEligible,
      nGenotyped,
      nArtefact,
      nNoCall,
      discordant,
      targets: sortedTargets,
      concordance,
      rows,
    });
  }

  return out.sort((a, b) => {
    const dg = drugGroupRank(a.drugGroup) - drugGroupRank(b.drugGroup);
    if (dg !== 0) return dg;
    const ia = CATALOG_WINDOW_ORDER.get(a.windowId) ?? (a.isDynamic ? -1 : 999);
    const ib = CATALOG_WINDOW_ORDER.get(b.windowId) ?? (b.isDynamic ? -1 : 999);
    return ia - ib || a.label.localeCompare(b.label);
  });
}

export function formatProfileDefinition(def: MultiLocusProfileDef): string {
  const byGene = new Map<string, string[]>();
  for (const c of def.components) {
    const list = byGene.get(c.gene) ?? [];
    list.push(`${c.aa_position}${c.aa}`);
    byGene.set(c.gene, list);
  }
  if (def.kind === "any") {
    const entries = [...byGene.entries()];
    if (entries.length === 1) {
      const [gene, alleles] = entries[0]!;
      if (alleles.length <= 6) return `Any of ${gene} ${alleles.join(" / ")}`;
      return `Any of ${alleles.length} ${gene} alleles (${alleles.slice(0, 4).join(", ")}, …)`;
    }
    return `Any of ${entries.map(([g, a]) => `${g} ${a.join("/")}`).join(" · ")}`;
  }
  return [...byGene.entries()].map(([gene, alleles]) => `${gene} ${alleles.join(" ")}`).join(" + ");
}

/** Formats a bounded `[Confirmed %, (Confirmed + Possible) %]` range without losing exactness. */
export function formatPrevalenceRange(lower: number | null, upper: number | null): string {
  if (lower === null || upper === null) return "—";
  if (Math.abs(upper - lower) < 1e-12) return fmtPct(lower);
  return `${fmtPct(lower)}–${fmtPct(upper)}`;
}

export interface MultiLocusProfileRow {
  profileId: string;
  label: string;
  definition: string;
  drugGroup: string;
  kind: "and" | "any";
  genes: string[];
  nEligible: number;
  confirmed: number;
  /** OR rollups (`kind === "any"`): confirmed carriers with >=1 missing unit, excluded from `complete_only`. */
  confirmedPartial: number;
  /** Polyclonal phase-ambiguous samples (never given fabricated phased strings). */
  possible: number;
  absent: number;
  /** Partially genotyped absent samples (excluded from `complete_only`, included in `all_resolved`). */
  absentPartial: number;
  absentTotal: number;
  incomplete: number;
  n: number;
  denominatorRule: ProfileDenominator;
  lower: number | null;
  upper: number | null;
  lowerCi: readonly [number, number] | null;
  upperCi: readonly [number, number] | null;
  rangeText: string;
  /** Samples counted in `confirmed` (under `complete_only`, complete CONFIRMED carriers only). */
  confirmedSamples: string[];
  /** CONFIRMED samples not counted in `confirmed` (partial carriers outside the active denominator). */
  confirmedPartialSamples: string[];
  possibleSamples: string[];
  /** `confirmedSamples` ∪ `possibleSamples`: consistent with `confirmed + possible`. */
  carriers: string[];
}

export interface MultiLocusProfileOptions {
  cohort: ReadonlySet<string>;
  denominator: ProfileDenominator;
  categories?: readonly MarkerCategory[];
  gene?: string;
  query?: string;
}

function profileGenes(profileId: string, calls: readonly SampleProfileCall[]): string[] {
  const def = getProfileDef(profileId);
  const seen = new Set<string>();
  if (def) {
    for (const c of def.components) seen.add(c.gene);
  } else {
    for (const call of calls) {
      for (const k of Object.keys(call.component_wsafs)) {
        const g = k.split(":")[0];
        if (g) seen.add(g);
      }
    }
  }
  return [...seen];
}

/** `gene:pos:aa` component keys of a profile: catalog components ∪ keys seen in its sample calls. */
function profileComponentKeys(profileId: string, calls: readonly SampleProfileCall[]): string[] {
  const keys = new Set<string>();
  const def = getProfileDef(profileId);
  if (def) for (const c of def.components) keys.add(`${c.gene}:${c.aa_position}:${c.aa}`);
  for (const call of calls) for (const k of Object.keys(call.component_wsafs)) keys.add(k);
  return [...keys];
}

/**
 * Search tokens for each component allele (all of them, not the truncated definition string):
 * `dhfr:51:I`, `dhfr:51`, `dhfr 51`, `51I`, and the canonical `N51I` form when the sensitive amino
 * acid is curated.
 */
function componentSearchTokens(keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const [gene, posStr, aa] = key.split(":");
    if (!gene || !posStr) continue;
    out.push(key, `${gene}:${posStr}`, `${gene} ${posStr}`);
    if (!aa) continue;
    out.push(`${posStr}${aa}`, `${gene} ${posStr}${aa}`);
    const pos = Number(posStr);
    const sens = Number.isFinite(pos) ? getMarkerMeta(gene, pos)?.sensitive_aa : undefined;
    if (sens) out.push(`${sens}${posStr}${aa}`, `${gene} ${sens}${posStr}${aa}`);
  }
  return out;
}

function profileRowMatchesQuery(row: MultiLocusProfileRow, tokens: readonly string[], componentTokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const hay = [
    row.profileId,
    row.label,
    row.definition,
    row.drugGroup,
    ...row.genes,
    ...componentTokens,
    ...row.carriers,
    ...row.confirmedPartialSamples,
  ]
    .join(" ")
    .toLowerCase();
  return tokens.every((t) => hay.includes(t));
}

/**
 * Aggregates cross-amplicon multi-locus profiles and OR rollups over `cohort`, matching Rust
 * `compute_haplotype_prevalence` denominator semantics (`complete_only` default vs `all_resolved`).
 */
export function computeMultiLocusProfiles(
  sampleProfiles: readonly SampleProfileCall[],
  opts: MultiLocusProfileOptions
): MultiLocusProfileRow[] {
  const categorySet = opts.categories ? new Set<string>(opts.categories) : null;
  const geneFilter = opts.gene && opts.gene !== "all" ? opts.gene.toLowerCase() : null;
  const queryTokens = (opts.query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);

  const byId = new Map<string, { first: SampleProfileCall; bySample: Map<string, SampleProfileCall>; all: SampleProfileCall[] }>();
  for (const p of sampleProfiles) {
    let bucket = byId.get(p.profile_id);
    if (!bucket) {
      bucket = { first: p, bySample: new Map(), all: [] };
      byId.set(p.profile_id, bucket);
    }
    bucket.all.push(p);
    if (opts.cohort.has(p.sample)) bucket.bySample.set(p.sample, p);
  }

  const natural = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
  const nEligible = opts.cohort.size;
  const out: MultiLocusProfileRow[] = [];

  for (const [profileId, bucket] of byId) {
    const def = getProfileDef(profileId);
    const genes = profileGenes(profileId, bucket.all);
    if (categorySet) {
      const inCat = genes.length === 0 || genes.some((g) => categorySet.has(getGeneMeta(g)?.default_category ?? "drug_resistance"));
      if (!inCat) continue;
    }
    if (geneFilter && !genes.some((g) => g.toLowerCase() === geneFilter)) continue;

    const kind: "and" | "any" = (def?.kind ?? bucket.first.kind) === "any" ? "any" : "and";
    const label = def?.label ?? bucket.first.label;
    const drugGroup = def?.drug_group ?? bucket.first.drug_group;
    const definition = def ? formatProfileDefinition(def) : "";

    let confirmedComplete = 0;
    let confirmedPartial = 0;
    let possible = 0;
    let absentComplete = 0;
    let absentPartial = 0;
    let incomplete = 0;
    const confirmedSamples: string[] = [];
    const confirmedPartialSamples: string[] = [];
    const possibleSamples: string[] = [];
    // Partial CONFIRMED carriers count only for OR rollups under `all_resolved` (Rust parity).
    const partialCounts = kind === "any" && opts.denominator === "all_resolved";

    for (const s of opts.cohort) {
      const p = bucket.bySample.get(s);
      if (!p) {
        incomplete++;
        continue;
      }
      if (p.state === "CONFIRMED") {
        if (p.is_complete) {
          confirmedComplete++;
          confirmedSamples.push(s);
        } else {
          confirmedPartial++;
          if (partialCounts) confirmedSamples.push(s);
          else confirmedPartialSamples.push(s);
        }
      } else if (p.state === "POSSIBLE") {
        possible++;
        possibleSamples.push(s);
      } else if (p.state === "ABSENT") {
        if (p.is_complete) absentComplete++;
        else absentPartial++;
      } else {
        incomplete++;
      }
    }

    confirmedSamples.sort(natural);
    confirmedPartialSamples.sort(natural);
    possibleSamples.sort(natural);

    let n: number;
    let kConf: number;
    if (kind === "and") {
      n =
        opts.denominator === "complete_only"
          ? confirmedComplete + possible + absentComplete
          : confirmedComplete + possible + absentComplete + absentPartial;
      kConf = confirmedComplete;
    } else {
      n =
        opts.denominator === "complete_only"
          ? confirmedComplete + absentComplete
          : confirmedComplete + confirmedPartial + absentComplete;
      kConf = opts.denominator === "complete_only" ? confirmedComplete : confirmedComplete + confirmedPartial;
    }

    const kUpper = kConf + possible;
    const lower = n > 0 ? kConf / n : null;
    const upper = n > 0 ? kUpper / n : null;
    const lowerCi = wilsonCi95(kConf, n);
    const upperCi = wilsonCi95(kUpper, n);

    const row: MultiLocusProfileRow = {
      profileId,
      label,
      definition,
      drugGroup,
      kind,
      genes,
      nEligible,
      confirmed: kConf,
      confirmedPartial,
      possible,
      absent: absentComplete,
      absentPartial,
      absentTotal: absentComplete + absentPartial,
      incomplete,
      n,
      denominatorRule: opts.denominator,
      lower,
      upper,
      lowerCi,
      upperCi,
      rangeText: formatPrevalenceRange(lower, upper),
      confirmedSamples,
      confirmedPartialSamples,
      possibleSamples,
      carriers: [...confirmedSamples, ...possibleSamples].sort(natural),
    };
    const componentTokens = queryTokens.length > 0 ? componentSearchTokens(profileComponentKeys(profileId, bucket.all)) : [];
    if (profileRowMatchesQuery(row, queryTokens, componentTokens)) out.push(row);
  }

  return out.sort((a, b) => {
    const kindCmp = (a.kind === "and" ? 0 : 1) - (b.kind === "and" ? 0 : 1);
    if (kindCmp !== 0) return kindCmp;
    const ia = CATALOG_PROFILE_ORDER.get(a.profileId) ?? 999;
    const ib = CATALOG_PROFILE_ORDER.get(b.profileId) ?? 999;
    return ia - ib || drugGroupRank(a.drugGroup) - drugGroupRank(b.drugGroup) || a.label.localeCompare(b.label);
  });
}

export interface PhasedWindowStratum {
  value: string;
  n: number;
  byKey: ReadonlyMap<string, PhasedHaplotypeRow>;
  /** Genotyped count per window `id` in this stratum (so 0%-carrier cells still show `n`). */
  genotypedByWindow: ReadonlyMap<string, number>;
}

export interface GroupedPhasedWindows {
  overall: PhasedWindowGroup[];
  groups: PhasedWindowStratum[];
}

export function computeGroupedPhasedWindows(
  phasedWindows: readonly PhasedWindowCall[],
  opts: PhasedWindowOptions & {
    groupBy: string | null;
    sampleMeta: Readonly<Record<string, SampleMeta | undefined>>;
  }
): GroupedPhasedWindows {
  const overall = computePhasedWindowGroups(phasedWindows, opts);
  if (!opts.groupBy) return { overall, groups: [] };
  const groups = stratifyCohort(opts.cohort, opts.sampleMeta, opts.groupBy).map((st) => {
    const stratumGroups = computePhasedWindowGroups(phasedWindows, {
      ...opts,
      query: undefined,
      cohort: new Set(st.samples),
    });
    const byKey = new Map<string, PhasedHaplotypeRow>();
    const genotypedByWindow = new Map<string, number>();
    for (const wg of stratumGroups) {
      genotypedByWindow.set(wg.id, wg.nGenotyped);
      for (const r of wg.rows) byKey.set(r.key, r);
    }
    return { value: st.value, n: st.samples.length, byKey, genotypedByWindow };
  });
  return { overall, groups };
}

export interface MultiLocusProfileStratum {
  value: string;
  n: number;
  byId: ReadonlyMap<string, MultiLocusProfileRow>;
}

export interface GroupedMultiLocusProfiles {
  overall: MultiLocusProfileRow[];
  groups: MultiLocusProfileStratum[];
}

export function computeGroupedMultiLocusProfiles(
  sampleProfiles: readonly SampleProfileCall[],
  opts: MultiLocusProfileOptions & {
    groupBy: string | null;
    sampleMeta: Readonly<Record<string, SampleMeta | undefined>>;
  }
): GroupedMultiLocusProfiles {
  const overall = computeMultiLocusProfiles(sampleProfiles, opts);
  if (!opts.groupBy) return { overall, groups: [] };
  const groups = stratifyCohort(opts.cohort, opts.sampleMeta, opts.groupBy).map((st) => {
    const rows = computeMultiLocusProfiles(sampleProfiles, {
      ...opts,
      query: undefined,
      cohort: new Set(st.samples),
    });
    return { value: st.value, n: st.samples.length, byId: new Map(rows.map((r) => [r.profileId, r])) };
  });
  return { overall, groups };
}

function formatComponentKey(key: string): string {
  const [gene, pos, aa] = key.split(":");
  if (gene && pos && aa) return `${gene} ${pos}${aa}`;
  if (gene && pos) return `${gene} ${pos}`;
  return key;
}

function formatThreshold(tau: number): string {
  return Number(tau.toFixed(3)).toString();
}

/**
 * Plain-English phasing rationale for a single sample's multi-locus profile evaluation
 * (e.g. `2 mixed units, w_min_cis 0.12 < 0.5`).
 */
export function formatPhasingReason(call: SampleProfileCall, pigeonholeMinCis: number | null): string {
  const unitWord = (n: number) => (n === 1 ? "unit" : "units");
  switch (call.phasing_basis) {
    case "monoclonal":
      return `All ${call.n_units} ${unitWord(call.n_units)} fixed (0 mixed)`;
    case "single_mixed_unit": {
      const fixed = Math.max(0, call.n_units - 1);
      return `1 mixed unit (${fixed} fixed) — cis phase proven`;
    }
    case "pigeonhole": {
      const wMin = call.w_min_cis !== null ? call.w_min_cis.toFixed(2) : "?";
      const tau = pigeonholeMinCis !== null ? formatThreshold(pigeonholeMinCis) : "0";
      return `${call.n_mixed_units} mixed ${unitWord(call.n_mixed_units)}, min cis share ${wMin} ≥ ${tau} (pigeonhole)`;
    }
    case "ambiguous": {
      const wMin = call.w_min_cis !== null ? call.w_min_cis.toFixed(2) : "0.00";
      if (pigeonholeMinCis === null) {
        return `${call.n_mixed_units} mixed ${unitWord(call.n_mixed_units)} (pigeonhole disabled, min cis share ${wMin})`;
      }
      return `${call.n_mixed_units} mixed ${unitWord(call.n_mixed_units)}, min cis share ${wMin} < ${formatThreshold(pigeonholeMinCis)}`;
    }
    case "absent": {
      const zeros = Object.entries(call.component_wsafs)
        .filter(([, w]) => w !== null && w <= 1e-12)
        .map(([k]) => formatComponentKey(k));
      const base = zeros.length > 0 ? `Required allele absent (${zeros.slice(0, 3).join(", ")}${zeros.length > 3 ? ", …" : ""})` : "Required allele absent";
      return call.is_complete ? base : `${base}; partial (${call.missing_units.length} missing)`;
    }
    case "incomplete": {
      const miss = call.missing_units.length > 0 ? ` (${call.missing_units.slice(0, 4).join(", ")}${call.missing_units.length > 4 ? ", …" : ""})` : "";
      return `Missing ${call.missing_units.length} of ${call.n_units} ${unitWord(call.n_units)}${miss}`;
    }
    case "or_carrier": {
      const detected = Object.entries(call.component_wsafs)
        .filter(([, w]) => w !== null && w > 1e-12)
        .map(([k]) => formatComponentKey(k));
      const list = detected.length > 0 ? detected.slice(0, 3).join(", ") : "listed allele";
      return call.is_complete
        ? `Carries ${list}`
        : `Carries ${list} (${call.missing_units.length} ungenotyped)`;
    }
    case "or_non_carrier":
      return `All ${call.n_units} evaluated loci negative`;
    default:
      return call.phasing_basis || call.state;
  }
}

export interface ProfileComponentWsaf {
  key: string;
  gene: string;
  aaPosition: number | null;
  allele: string | null;
  label: string;
  wsaf: number | null;
}

export interface ProfileSampleEntry {
  sample: string;
  state: ProfileState;
  phasingBasis: string;
  reason: string;
  isComplete: boolean;
  wMinCis: number | null;
  wMaxCis: number | null;
  nUnits: number;
  nMixedUnits: number;
  missingUnits: string[];
  componentWsafs: ProfileComponentWsaf[];
  /** Always null for cross-amplicon profiles — never fabricate a phased string for POSSIBLE samples. */
  phasedHaplotype: null;
  flags: string[];
  /** Cohort sample with no profile call at all (no reads at any unit); listed last as `INCOMPLETE`. */
  uncovered?: boolean;
  /** Focused non-cohort sample (control or QC-excluded) shown for inspection without entering cohort counts. */
  notInCohort?: boolean;
}

export interface ProfileInspectorModel {
  kind: "profile";
  profile: MultiLocusProfileRow;
  pigeonholeMinCis: number | null;
  samples: ProfileSampleEntry[];
}

const PROFILE_STATE_ORDER: Record<ProfileState, number> = {
  CONFIRMED: 0,
  POSSIBLE: 1,
  INCOMPLETE: 2,
  ABSENT: 3,
};

function buildComponentWsafList(profileId: string, wsafs: Readonly<Record<string, number | null>>): ProfileComponentWsaf[] {
  const def = getProfileDef(profileId);
  const seen = new Set<string>();
  const out: ProfileComponentWsaf[] = [];

  if (def) {
    for (const c of def.components) {
      const key = `${c.gene}:${c.aa_position}:${c.aa}`;
      seen.add(key);
      if (def.kind === "any" && !(key in wsafs)) continue;
      out.push({
        key,
        gene: c.gene,
        aaPosition: c.aa_position,
        allele: c.aa,
        label: `${c.gene} ${c.aa_position}${c.aa}`,
        wsaf: key in wsafs ? wsafs[key]! : null,
      });
    }
  }
  for (const [key, wsaf] of Object.entries(wsafs)) {
    if (seen.has(key)) continue;
    const [gene = "", posStr, aa] = key.split(":");
    const pos = posStr && /^\d+$/.test(posStr) ? Number(posStr) : null;
    out.push({
      key,
      gene,
      aaPosition: pos,
      allele: aa ?? null,
      label: formatComponentKey(key),
      wsaf,
    });
  }
  return out;
}

/**
 * Builds the `HaplotypeInspector` model for a cross-amplicon multi-locus profile or OR rollup. Every
 * cohort sample is listed: those without any profile call come last as `INCOMPLETE` with
 * `uncovered: true`.
 */
export function buildProfileInspectorModel(
  profileId: string,
  sampleProfiles: readonly SampleProfileCall[],
  opts: {
    cohort: ReadonlySet<string>;
    denominator: ProfileDenominator;
    pigeonholeMinCis: number | null;
    focusSample?: string | null;
  }
): ProfileInspectorModel | null {
  const rows = computeMultiLocusProfiles(sampleProfiles, {
    cohort: opts.cohort,
    denominator: opts.denominator,
  });
  const profile = rows.find((r) => r.profileId === profileId);
  if (!profile) return null;

  const bySample = new Map<string, SampleProfileCall>();
  for (const p of sampleProfiles) {
    if (p.profile_id === profileId && opts.cohort.has(p.sample)) bySample.set(p.sample, p);
  }

  const def = getProfileDef(profileId);
  const uncovered: ProfileSampleEntry[] = [...opts.cohort]
    .filter((s) => !bySample.has(s))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((sample) => ({
      sample,
      state: "INCOMPLETE",
      phasingBasis: "incomplete",
      reason: "No profile call (no reads at any unit)",
      isComplete: false,
      wMinCis: null,
      wMaxCis: null,
      nUnits: def?.components.length ?? 0,
      nMixedUnits: 0,
      missingUnits: [],
      componentWsafs: def?.kind === "any" ? [] : buildComponentWsafList(profileId, {}),
      phasedHaplotype: null,
      flags: [],
      uncovered: true,
    }));

  const called: ProfileSampleEntry[] = [...bySample.values()]
    .map((call): ProfileSampleEntry => ({
      sample: call.sample,
      state: call.state,
      phasingBasis: call.phasing_basis,
      reason: formatPhasingReason(call, opts.pigeonholeMinCis),
      isComplete: call.is_complete,
      wMinCis: call.w_min_cis,
      wMaxCis: call.w_max_cis,
      nUnits: call.n_units,
      nMixedUnits: call.n_mixed_units,
      missingUnits: [...call.missing_units],
      componentWsafs: buildComponentWsafList(profileId, call.component_wsafs),
      phasedHaplotype: null,
      flags: [...call.flags],
    }))
    .sort(
      (a, b) =>
        PROFILE_STATE_ORDER[a.state] - PROFILE_STATE_ORDER[b.state] ||
        (b.wMinCis ?? -1) - (a.wMinCis ?? -1) ||
        (b.wMaxCis ?? -1) - (a.wMaxCis ?? -1) ||
        a.sample.localeCompare(b.sample, undefined, { numeric: true })
    );

  const extraFocused: ProfileSampleEntry[] = [];
  if (opts.focusSample && !opts.cohort.has(opts.focusSample)) {
    const focusCall = sampleProfiles.find((p) => p.profile_id === profileId && p.sample === opts.focusSample);
    if (focusCall) {
      extraFocused.push({
        sample: focusCall.sample,
        state: focusCall.state,
        phasingBasis: focusCall.phasing_basis,
        reason: formatPhasingReason(focusCall, opts.pigeonholeMinCis),
        isComplete: focusCall.is_complete,
        wMinCis: focusCall.w_min_cis,
        wMaxCis: focusCall.w_max_cis,
        nUnits: focusCall.n_units,
        nMixedUnits: focusCall.n_mixed_units,
        missingUnits: [...focusCall.missing_units],
        componentWsafs: buildComponentWsafList(profileId, focusCall.component_wsafs),
        phasedHaplotype: null,
        flags: [...focusCall.flags],
        notInCohort: true,
      });
    }
  }

  return {
    kind: "profile",
    profile,
    pigeonholeMinCis: opts.pigeonholeMinCis,
    samples: [...extraFocused, ...called, ...uncovered],
  };
}

export interface WindowTargetEvidence {
  target: string;
  samples: number;
  reads: Record<string, number>;
  totalReads: number;
}

export interface WindowSampleHaplotype {
  haplotype: string;
  alias: string | null;
  diff: HaplotypeDiff;
  wsaf: number;
  reads: number;
}

export interface WindowSampleEntry {
  sample: string;
  status: CallStatus;
  mutantWsaf: number | null;
  totalReads: number;
  artefactReads: number;
  noCallReads: number;
  concordance: ConcordanceState;
  wsafDivergent: boolean;
  noCallReason: string;
  flags: string[];
  haplotypes: WindowSampleHaplotype[];
  /** Cohort sample with no call for this window at all (`NO_CALL`, `no reads`); listed last. */
  uncovered?: boolean;
}

export interface WindowInspectorModel {
  kind: "window";
  window: PhasedWindowGroup;
  targets: WindowTargetEvidence[];
  samples: WindowSampleEntry[];
  /** Cohort samples carrying any non-sensitive haplotype in this window (for brushing). */
  nonSensitiveCarriers: string[];
}

/** Parses `target_breakdown` (`T1=CVIET:60,CVMNK:40;T2=CVIET:50`) across phased window calls. */
function summarizeWindowTargets(calls: readonly PhasedWindowCall[]): WindowTargetEvidence[] {
  const byTarget = new Map<string, WindowTargetEvidence>();
  for (const c of calls) {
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
        const colon = tok.lastIndexOf(":");
        if (colon <= 0) continue;
        const hap = tok.slice(0, colon);
        const reads = Number(tok.slice(colon + 1));
        if (!hap || !Number.isFinite(reads)) continue;
        ev.reads[hap] = (ev.reads[hap] ?? 0) + reads;
        ev.totalReads += reads;
      }
    }
  }
  return [...byTarget.values()].sort((a, b) => a.target.localeCompare(b.target));
}

/**
 * Builds the `HaplotypeInspector` model for a curated physically phased within-amplicon window.
 * Every cohort sample is listed: those without any call for the window come last as `NO_CALL`
 * (`noCallReason: "no reads"`, `uncovered: true`).
 */
export function buildWindowInspectorModel(
  selectionId: string,
  phasedWindows: readonly PhasedWindowCall[],
  opts: {
    cohort: ReadonlySet<string>;
    convention: MixedConvention;
  }
): WindowInspectorModel | null {
  const groups = computePhasedWindowGroups(phasedWindows, {
    cohort: opts.cohort,
    convention: opts.convention,
  });
  const win = groups.find((g) => g.id === selectionId || g.windowId === selectionId);
  if (!win) return null;

  const catalogWin = getWindowDef(win.windowId);
  const bySample = new Map<string, PhasedWindowCall>();
  for (const w of phasedWindows) {
    if (!opts.cohort.has(w.sample)) continue;
    const matches =
      w.window_id === win.windowId &&
      (win.windowId !== DYNAMIC_K13_CIS_WINDOW_ID ||
        win.id === DYNAMIC_K13_CIS_WINDOW_ID ||
        windowGroupKey(w) === win.id);
    if (!matches) continue;
    const prev = bySample.get(w.sample);
    if (!prev || (!isGenotyped(prev.status) && isGenotyped(w.status))) {
      bySample.set(w.sample, w);
    }
  }

  const cohortCalls = [...bySample.values()];
  const targets = summarizeWindowTargets(cohortCalls);

  const samples: WindowSampleEntry[] = cohortCalls
    .map((c): WindowSampleEntry => {
      const haplotypes: WindowSampleHaplotype[] = Object.entries(c.haplotypes)
        .map(([hap, wsaf]) => ({
          haplotype: hap,
          alias: c.haplotype_labels[hap] ?? catalogWin?.named_haplotypes[hap] ?? null,
          diff: diffHaplotypeResidues(hap, win.sensitiveHaplotype, win.positions),
          wsaf,
          reads: c.haplotype_reads[hap] ?? 0,
        }))
        .sort((a, b) => b.wsaf - a.wsaf || b.reads - a.reads || a.haplotype.localeCompare(b.haplotype));
      return {
        sample: c.sample,
        status: c.status,
        mutantWsaf: c.mutant_wsaf,
        totalReads: c.total_reads,
        artefactReads: c.artefact_reads,
        noCallReads: c.no_call_reads,
        concordance: c.concordance,
        wsafDivergent: c.wsaf_divergent,
        noCallReason: c.no_call_reason,
        flags: [...c.flags],
        haplotypes,
      };
    })
    .sort((a, b) => {
      const ga = isGenotyped(a.status) ? 0 : 1;
      const gb = isGenotyped(b.status) ? 0 : 1;
      if (ga !== gb) return ga - gb;
      return (
        (b.mutantWsaf ?? -1) - (a.mutantWsaf ?? -1) ||
        b.totalReads - a.totalReads ||
        a.sample.localeCompare(b.sample, undefined, { numeric: true })
      );
    });

  const nonSensitiveCarriers = samples
    .filter((s) => s.haplotypes.some((h) => !h.diff.isSensitive))
    .map((s) => s.sample);

  const uncovered: WindowSampleEntry[] = [...opts.cohort]
    .filter((s) => !bySample.has(s))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((sample) => ({
      sample,
      status: "NO_CALL",
      mutantWsaf: null,
      totalReads: 0,
      artefactReads: 0,
      noCallReads: 0,
      concordance: "na",
      wsafDivergent: false,
      noCallReason: "no reads",
      flags: [],
      haplotypes: [],
      uncovered: true,
    }));

  return {
    kind: "window",
    window: win,
    targets,
    samples: [...samples, ...uncovered],
    nonSensitiveCarriers,
  };
}
