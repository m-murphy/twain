/**
 * Pure Sample × Marker matrix view-model (`rv=matrix`) plus the cross-tab seams built on it:
 * the SampleInspector resistance card summary and the LocusInspector target → codon index.
 */
import { getAllelesForMarker, getControlStrain, getMarkerMeta, RESISTANCE_CATALOG } from "../../panels/resistanceCatalog";
import type { ControlValidationRow, ResistanceCall, SampleProfileCall } from "../resistanceBundle";
import type { SampleMeta, SampleQcRow } from "../../types";
import { stratumValue } from "../sampleAttributes";
import { drugGroupRank, isGenotyped, markerKeyOf, UNASSIGNED_STRATUM, type ResistanceCohort } from "./aggregate";
import { genotypeOfCall, genotypeOfProfileState, type GenotypeGlyph, type GenotypeState } from "./genotype";

export interface MarkerColumn {
  kind: "marker";
  key: string;
  gene: string;
  aaPosition: number;
  sensitiveAa: string;
  drugGroup: string;
  keyMarker: boolean;
}

export interface ProfileColumn {
  kind: "profile";
  key: string;
  profileId: string;
  label: string;
  drugGroup: string;
}

export type MatrixColumn = MarkerColumn | ProfileColumn;

export interface MatrixColumnGroup {
  kind: "gene" | "composite";
  label: string;
  span: number;
}

export interface MatrixColumnOptions {
  calls: readonly ResistanceCall[];
  profiles: readonly SampleProfileCall[];
  keyMarkersOnly: boolean;
  showComposites: boolean;
  gene: string;
}

const PROFILE_ORDER = new Map(RESISTANCE_CATALOG.profiles.map((p, i) => [p.profile_id, i]));

export function profileColumnKey(profileId: string): string {
  return `profile:${profileId}`;
}

/**
 * Marker columns (key markers, or every codon in `calls`) ordered by drug class, gene, codon;
 * then composite profile columns in catalog order when `showComposites` is on.
 */
export function buildMatrixColumns(opts: MatrixColumnOptions): { columns: MatrixColumn[]; groups: MatrixColumnGroup[] } {
  const markers = new Map<string, MarkerColumn>();
  for (const c of opts.calls) {
    if (opts.gene !== "all" && c.gene !== opts.gene) continue;
    const key = markerKeyOf(c.gene, c.aa_position);
    if (markers.has(key)) continue;
    const meta = getMarkerMeta(c.gene, c.aa_position);
    const keyMarker = meta?.key_marker ?? false;
    if (opts.keyMarkersOnly && !keyMarker) continue;
    markers.set(key, {
      kind: "marker",
      key,
      gene: c.gene,
      aaPosition: c.aa_position,
      sensitiveAa: c.sensitive_aa,
      drugGroup: meta?.drug_group ?? c.group,
      keyMarker,
    });
  }
  // Rank genes by their best drug class so a gene's codons stay contiguous.
  const geneRank = new Map<string, number>();
  for (const m of markers.values()) geneRank.set(m.gene, Math.min(geneRank.get(m.gene) ?? Infinity, drugGroupRank(m.drugGroup)));
  const markerCols = [...markers.values()].sort(
    (a, b) => geneRank.get(a.gene)! - geneRank.get(b.gene)! || a.gene.localeCompare(b.gene) || a.aaPosition - b.aaPosition
  );

  const profileCols: ProfileColumn[] = [];
  if (opts.showComposites) {
    const seen = new Set<string>();
    for (const p of opts.profiles) {
      if (seen.has(p.profile_id)) continue;
      seen.add(p.profile_id);
      if (opts.gene !== "all") {
        const def = RESISTANCE_CATALOG.profiles.find((d) => d.profile_id === p.profile_id);
        if (!def?.components.some((c) => c.gene === opts.gene)) continue;
      }
      profileCols.push({ kind: "profile", key: profileColumnKey(p.profile_id), profileId: p.profile_id, label: p.label, drugGroup: p.drug_group });
    }
    profileCols.sort(
      (a, b) => (PROFILE_ORDER.get(a.profileId) ?? Infinity) - (PROFILE_ORDER.get(b.profileId) ?? Infinity) || a.profileId.localeCompare(b.profileId)
    );
  }

  const columns = [...markerCols, ...profileCols];
  return { columns, groups: groupMatrixColumns(columns) };
}

/** Header groups for ordered columns: one per contiguous gene run, then `Composite`. */
export function groupMatrixColumns(columns: readonly MatrixColumn[]): MatrixColumnGroup[] {
  const groups: MatrixColumnGroup[] = [];
  let composites = 0;
  for (const c of columns) {
    if (c.kind === "profile") {
      composites++;
      continue;
    }
    const last = groups.at(-1);
    if (last && last.label === c.gene) last.span++;
    else groups.push({ kind: "gene", label: c.gene, span: 1 });
  }
  if (composites > 0) groups.push({ kind: "composite", label: "Composite", span: composites });
  return groups;
}

export interface MatrixCell {
  column: MatrixColumn;
  glyph: GenotypeGlyph;
  call?: ResistanceCall;
  profile?: SampleProfileCall;
  /** Positive controls: expected genotype rendered as a 40% ghost beneath. */
  expected?: GenotypeGlyph;
  /** Positive-control mismatch or negative-control leak (red outline). */
  mismatch: boolean;
  /** Negative controls: no genotyped reads here, render an empty slot. */
  blank: boolean;
  /** Overlapping amplicons disagree on this call (`concordance === "discordant"`). */
  discordant?: boolean;
}

export interface MatrixRow {
  sample: string;
  role: SampleQcRow["role"];
  qcStatus: SampleQcRow["status"];
  excluded: boolean;
  cells: MatrixCell[];
  nonWt: number;
}

export interface MatrixSection {
  id: string;
  kind: "controls" | "cohort" | "group";
  label: string;
  rows: MatrixRow[];
}

export type MatrixSortKey = "name" | "qc" | "nonwt" | `col:${string}`;

export interface MatrixSort {
  key: MatrixSortKey;
  desc: boolean;
}

export type MatrixQcInput = Pick<SampleQcRow, "sample" | "role" | "status" | "strain">;

export interface MatrixModelInput {
  calls: readonly ResistanceCall[];
  profiles: readonly SampleProfileCall[];
  columns: readonly MatrixColumn[];
  qcSamples: readonly MatrixQcInput[];
  cohort: ResistanceCohort;
  showExcluded: boolean;
  /** Active sample brush; while non-empty, excluded samples show only when brushed. */
  brushed?: ReadonlySet<string>;
  groupBy: string | null;
  sampleMeta: Readonly<Record<string, SampleMeta | undefined>>;
  sort: MatrixSort;
  controlValidations: readonly ControlValidationRow[];
  query: string;
  labelOf?: (sample: string) => string;
  /**
   * `"samples"` (default): the query filters rows by sample name / display label only.
   * `"auto"`: a query that names no sample but names markers (`C469Y`, `k13`, `76`, `crt:76`,
   * `CVIET`, a composite) filters columns instead; read `model.columns` / `model.groups`.
   */
  queryMode?: "samples" | "auto";
  /** Keep only marker columns with ≥1 discordant call among the visible rows. */
  discordantOnly?: boolean;
}

/** What a non-empty query matched (`buildMatrixModel`, `queryMode: "auto"`). */
export type MatrixQueryMatch = "samples" | "markers" | "both" | "none";

export interface MatrixModel {
  sections: MatrixSection[];
  /** Columns after query / `discordantOnly` filtering (equal to the input columns otherwise). */
  columns: MatrixColumn[];
  groups: MatrixColumnGroup[];
  /** Set for a non-empty query: `"both"` filters rows to the matched samples and keeps all columns. */
  queryMatched?: MatrixQueryMatch;
}

const NON_WT: ReadonlySet<GenotypeState> = new Set<GenotypeState>(["mut", "mixed", "poly", "other"]);

/** Column-sort rank: most resistant first. */
const STATE_RANK: Record<GenotypeState, number> = {
  poly: 0,
  mut: 1,
  confirmed: 1,
  mixed: 2,
  possible: 2,
  other: 3,
  uncallable: 4,
  wt: 5,
  absent: 5,
  nocall: 6,
  incomplete: 6,
};

const QC_RANK: Record<SampleQcRow["status"], number> = {
  pass: 0,
  "pos-ok": 0,
  "neg-ok": 0,
  warn: 1,
  "pos-warn": 1,
  fail: 2,
  "neg-fail": 2,
};

const natural = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

function indexBySample<T extends { sample: string }>(rows: readonly T[], keyOf: (r: T) => string): Map<string, Map<string, T>> {
  const out = new Map<string, Map<string, T>>();
  for (const r of rows) {
    let m = out.get(r.sample);
    if (!m) out.set(r.sample, (m = new Map()));
    m.set(keyOf(r), r);
  }
  return out;
}

function buildRow(
  q: MatrixQcInput,
  columns: readonly MatrixColumn[],
  calls: Map<string, ResistanceCall> | undefined,
  profiles: Map<string, SampleProfileCall> | undefined
): MatrixRow {
  let nonWt = 0;
  const cells = columns.map((column): MatrixCell => {
    if (column.kind === "marker") {
      const call = calls?.get(column.key);
      const glyph = genotypeOfCall(call);
      if (NON_WT.has(glyph.state)) nonWt++;
      return { column, glyph, call, mismatch: false, blank: false, discordant: call?.concordance === "discordant" };
    }
    const profile = profiles?.get(column.profileId);
    return { column, glyph: genotypeOfProfileState(profile?.state ?? "INCOMPLETE"), profile, mismatch: false, blank: false };
  });
  return { sample: q.sample, role: q.role, qcStatus: q.status, excluded: false, cells, nonWt };
}

function rowComparator(sort: MatrixSort, columns: readonly MatrixColumn[], labelOf: (s: string) => string) {
  const byName = (a: MatrixRow, b: MatrixRow) => natural(labelOf(a.sample), labelOf(b.sample));
  const dir = sort.desc ? -1 : 1;
  let primary: (a: MatrixRow, b: MatrixRow) => number;
  if (sort.key === "qc") primary = (a, b) => QC_RANK[a.qcStatus] - QC_RANK[b.qcStatus];
  else if (sort.key === "nonwt") primary = (a, b) => a.nonWt - b.nonWt;
  else if (sort.key.startsWith("col:")) {
    const idx = columns.findIndex((c) => c.key === sort.key.slice(4));
    primary = idx < 0 ? () => 0 : (a, b) => STATE_RANK[a.cells[idx]!.glyph.state] - STATE_RANK[b.cells[idx]!.glyph.state];
  } else primary = byName;
  return (a: MatrixRow, b: MatrixRow) => dir * primary(a, b) || byName(a, b);
}

function expectedGlyph(aa: string, column: MarkerColumn): GenotypeGlyph {
  return aa === column.sensitiveAa ? { state: "wt", glyph: "·" } : { state: "mut", glyph: aa };
}

const MISMATCH_VERDICTS: ReadonlySet<string> = new Set(["mismatch", "mixed_unexpected"]);

/** Positive control: expected ghosts from validation rows (catalog strain as fallback) + mismatch outlines. */
function decoratePositive(row: MatrixRow, strain: string | undefined, validations: ReadonlyMap<string, ControlValidationRow> | undefined): MatrixRow {
  const strainDef = strain ? getControlStrain(strain) : undefined;
  const cells = row.cells.map((cell) => {
    if (cell.column.kind !== "marker") return cell;
    const v = validations?.get(cell.column.key);
    const aa = v?.expected ?? strainDef?.expected_markers[cell.column.key];
    return { ...cell, expected: aa ? expectedGlyph(aa, cell.column) : undefined, mismatch: v ? MISMATCH_VERDICTS.has(v.verdict) : false };
  });
  return { ...row, cells };
}

/** Negative control: genotyped cells are leaks; everything else is blank. */
function decorateNegative(row: MatrixRow): MatrixRow {
  const cells = row.cells.map((cell) => {
    if (cell.column.kind !== "marker") return { ...cell, blank: true };
    const leak = cell.call !== undefined && isGenotyped(cell.call.status);
    return { ...cell, mismatch: leak, blank: !leak };
  });
  return { ...row, cells };
}

const WINDOWS = RESISTANCE_CATALOG.windows;

function pushAlleleTokens(out: string[], gene: string, pos: number, sens: string | undefined, aa: string): void {
  out.push(`${gene}:${pos}:${aa}`, `${pos}${aa}`);
  if (sens) out.push(`${sens}${pos}${aa}`);
}

/** Whole search words (lower-case) and codon positions for one matrix column. */
function columnSearchIndex(column: MatrixColumn, observed: ReadonlyMap<string, ReadonlySet<string>>): { words: Set<string>; positions: Set<number> } {
  const parts: string[] = [];
  const positions = new Set<number>();
  if (column.kind === "marker") {
    const { gene, aaPosition: pos, sensitiveAa: sens } = column;
    positions.add(pos);
    parts.push(gene, `${gene}:${pos}`, `${gene}${pos}`, `${sens}${pos}`, column.drugGroup);
    const alleles = new Set<string>(getAllelesForMarker(gene, pos).map((a) => a.aa));
    for (const aa of observed.get(column.key) ?? []) alleles.add(aa);
    for (const aa of alleles) pushAlleleTokens(parts, gene, pos, sens, aa);
    for (const w of WINDOWS) {
      if (w.gene !== gene || !w.positions.includes(pos)) continue;
      parts.push(w.window_id, w.label, w.sensitive_haplotype, ...Object.keys(w.named_haplotypes), ...Object.values(w.named_haplotypes));
    }
  } else {
    parts.push(column.profileId, column.label, column.drugGroup);
    const def = RESISTANCE_CATALOG.profiles.find((d) => d.profile_id === column.profileId);
    for (const c of def?.components ?? []) {
      positions.add(c.aa_position);
      parts.push(c.gene, `${c.gene}:${c.aa_position}`, `${c.gene}${c.aa_position}`);
      pushAlleleTokens(parts, c.gene, c.aa_position, getMarkerMeta(c.gene, c.aa_position)?.sensitive_aa, c.aa);
    }
  }
  const words = new Set<string>();
  for (const part of parts) {
    const lower = part.toLowerCase();
    words.add(lower);
    for (const w of lower.split(/[\s()+/,]+/)) if (w) words.add(w);
  }
  return { words, positions };
}

/**
 * Every token must name the column as a whole word (`k13`, `crt:76`, `K76T`, `CVIET`), so a sample
 * fragment like `s1` never hits `S108N`; a bare number names a codon exactly (`76` ≠ `276`).
 */
function columnMatchesTokens(idx: { words: ReadonlySet<string>; positions: ReadonlySet<number> }, tokens: readonly string[]): boolean {
  return tokens.every((t) => (/^\d+$/.test(t) ? idx.positions.has(Number(t)) : idx.words.has(t)));
}

/** Matrix rows in sections: pinned controls, then the cohort (or one section per `Group by` value). */
export function buildMatrixModel(input: MatrixModelInput): MatrixModel {
  const labelOf = input.labelOf ?? ((s: string) => s);
  const callIdx = indexBySample(input.calls, (c) => markerKeyOf(c.gene, c.aa_position));
  const profileIdx = indexBySample(input.profiles, (p) => p.profile_id);
  const { cohort } = input;

  const query = input.query.trim().toLowerCase();
  const nameMatches = (sample: string) => sample.toLowerCase().includes(query) || labelOf(sample).toLowerCase().includes(query);

  // Resolve what the query names: samples (rows), markers (columns), both or neither.
  let filterRows = query.length > 0;
  let columns: MatrixColumn[] = [...input.columns];
  let queryMatched: MatrixQueryMatch | undefined;
  if (query && input.queryMode === "auto") {
    const sampleHit = input.qcSamples.some((q) => (q.role === "sample" || q.role === "pos" || q.role === "neg") && nameMatches(q.sample));
    const observed = new Map<string, Set<string>>();
    for (const c of input.calls) {
      if (!isGenotyped(c.status)) continue;
      const key = markerKeyOf(c.gene, c.aa_position);
      let set = observed.get(key);
      if (!set) observed.set(key, (set = new Set()));
      for (const aa of Object.keys(c.allele_freqs)) set.add(aa);
    }
    const tokens = query.split(/\s+/).filter(Boolean);
    const markerCols = input.columns.filter((col) => columnMatchesTokens(columnSearchIndex(col, observed), tokens));
    queryMatched = sampleHit ? (markerCols.length > 0 ? "both" : "samples") : markerCols.length > 0 ? "markers" : "none";
    if (queryMatched === "markers") {
      filterRows = false;
      columns = markerCols;
    }
  } else if (query) {
    queryMatched = input.qcSamples.some((q) => nameMatches(q.sample)) ? "samples" : "none";
  }
  const matches = (sample: string) => !filterRows || nameMatches(sample);

  // Rows shown (before building cells), so `discordantOnly` sees only visible samples.
  const cohortQc: Array<{ q: MatrixQcInput; excluded: boolean }> = [];
  for (const q of input.qcSamples) {
    if (q.role !== "sample" || !matches(q.sample)) continue;
    if (cohort.samples.has(q.sample)) cohortQc.push({ q, excluded: false });
    else if (input.showExcluded && !cohort.scoped.has(q.sample) && (cohort.brushSize === 0 || input.brushed?.has(q.sample))) {
      cohortQc.push({ q, excluded: true });
    }
  }
  const controlQc = input.qcSamples.filter((q) => (q.role === "pos" || q.role === "neg") && matches(q.sample));

  if (input.discordantOnly) {
    const discordantKeys = new Set<string>();
    for (const q of [...cohortQc.map((x) => x.q), ...controlQc]) {
      for (const [key, c] of callIdx.get(q.sample) ?? []) if (c.concordance === "discordant") discordantKeys.add(key);
    }
    columns = columns.filter((c) => c.kind === "marker" && discordantKeys.has(c.key));
  }

  const row = (q: MatrixQcInput) => buildRow(q, columns, callIdx.get(q.sample), profileIdx.get(q.sample));
  const cmp = rowComparator(input.sort, columns, labelOf);

  const cohortRows: MatrixRow[] = cohortQc.map(({ q, excluded }) => (excluded ? { ...row(q), excluded: true } : row(q)));
  cohortRows.sort(cmp);

  const validationIdx = indexBySample(
    input.controlValidations.filter((v) => v.kind === "marker"),
    (v) => v.target_key
  );
  const controlRows: MatrixRow[] = [];
  for (const role of ["pos", "neg"] as const) {
    const rows = controlQc
      .filter((q) => q.role === role)
      .map((q) => (role === "pos" ? decoratePositive(row(q), q.strain, validationIdx.get(q.sample)) : decorateNegative(row(q))));
    controlRows.push(...rows.sort((a, b) => natural(labelOf(a.sample), labelOf(b.sample))));
  }

  const sections: MatrixSection[] = [];
  if (controlRows.length > 0) sections.push({ id: "controls", kind: "controls", label: "Controls", rows: controlRows });
  if (!input.groupBy) sections.push({ id: "cohort", kind: "cohort", label: "Samples", rows: cohortRows });
  else {
    const groups = new Map<string, MatrixRow[]>();
    for (const r of cohortRows) {
      const v = stratumValue(input.sampleMeta[r.sample], input.groupBy)?.trim() || UNASSIGNED_STRATUM;
      const list = groups.get(v);
      if (list) list.push(r);
      else groups.set(v, [r]);
    }
    const values = [...groups.keys()].sort((a, b) =>
      a === UNASSIGNED_STRATUM ? 1 : b === UNASSIGNED_STRATUM ? -1 : natural(a, b)
    );
    for (const v of values) sections.push({ id: `group:${v}`, kind: "group", label: v, rows: groups.get(v)! });
  }
  return { sections, columns, groups: groupMatrixColumns(columns), ...(queryMatched ? { queryMatched } : {}) };
}

export interface SampleResistanceCell {
  key: string;
  gene: string;
  aaPosition: number;
  glyph: GenotypeGlyph;
  call?: ResistanceCall;
}

export interface SampleResistanceSummary {
  sample: string;
  nKeyMarkers: number;
  genes: Array<{ gene: string; cells: SampleResistanceCell[] }>;
  composites: Array<{ profileId: string; label: string; glyph: GenotypeGlyph }>;
  noCall: number;
  discordant: number;
}

/** Compact per-sample resistance status (key markers + carried composites); `null` without key-marker calls. */
export function summarizeSampleResistance(input: {
  calls: readonly ResistanceCall[];
  profiles: readonly SampleProfileCall[];
  sample: string;
}): SampleResistanceSummary | null {
  const calls = input.calls.filter((c) => c.sample === input.sample);
  const profiles = input.profiles.filter((p) => p.sample === input.sample);
  const { columns } = buildMatrixColumns({ calls, profiles, keyMarkersOnly: true, showComposites: true, gene: "all" });
  const markerCols = columns.filter((c): c is MarkerColumn => c.kind === "marker");
  if (markerCols.length === 0) return null;
  const byKey = new Map(calls.map((c) => [markerKeyOf(c.gene, c.aa_position), c]));

  const genes: SampleResistanceSummary["genes"] = [];
  let noCall = 0;
  let discordant = 0;
  for (const col of markerCols) {
    const call = byKey.get(col.key);
    if (!call || !isGenotyped(call.status)) noCall++;
    if (call?.concordance === "discordant") discordant++;
    const cell: SampleResistanceCell = { key: col.key, gene: col.gene, aaPosition: col.aaPosition, glyph: genotypeOfCall(call), call };
    const last = genes.at(-1);
    if (last?.gene === col.gene) last.cells.push(cell);
    else genes.push({ gene: col.gene, cells: [cell] });
  }

  const profileById = new Map(profiles.map((p) => [p.profile_id, p]));
  const composites: SampleResistanceSummary["composites"] = [];
  for (const col of columns) {
    if (col.kind !== "profile") continue;
    const p = profileById.get(col.profileId);
    if (p && (p.state === "CONFIRMED" || p.state === "POSSIBLE")) {
      composites.push({ profileId: p.profile_id, label: p.label, glyph: genotypeOfProfileState(p.state) });
    }
  }
  return { sample: input.sample, nKeyMarkers: markerCols.length, genes, composites, noCall, discordant };
}

export interface TargetCodon {
  key: string;
  gene: string;
  aaPosition: number;
  drugGroup: string;
}

/** Resistance codons per amplicon target, from each call's `targets` column (not target-name parsing). */
export function buildTargetCodonIndex(calls: readonly ResistanceCall[]): Map<string, TargetCodon[]> {
  const byTarget = new Map<string, Map<string, TargetCodon>>();
  for (const c of calls) {
    for (const t of c.targets) {
      let codons = byTarget.get(t);
      if (!codons) byTarget.set(t, (codons = new Map()));
      const key = markerKeyOf(c.gene, c.aa_position);
      if (!codons.has(key)) codons.set(key, { key, gene: c.gene, aaPosition: c.aa_position, drugGroup: getMarkerMeta(c.gene, c.aa_position)?.drug_group ?? c.group });
    }
  }
  const out = new Map<string, TargetCodon[]>();
  for (const [t, codons] of byTarget) {
    out.set(
      t,
      [...codons.values()].sort(
        (a, b) => drugGroupRank(a.drugGroup) - drugGroupRank(b.drugGroup) || a.gene.localeCompare(b.gene) || a.aaPosition - b.aaPosition
      )
    );
  }
  return out;
}

export interface CodonRangeGroup {
  gene: string;
  ranges: Array<{ start: number; end: number; label: string }>;
}

/** `crt 72, 73, 74, 75, 76, 97` → `crt 72–76, 97`, keeping the input's gene order. */
export function codonRanges(codons: readonly TargetCodon[]): CodonRangeGroup[] {
  const groups: CodonRangeGroup[] = [];
  for (const c of codons) {
    let g = groups.find((x) => x.gene === c.gene);
    if (!g) groups.push((g = { gene: c.gene, ranges: [] }));
    const last = g.ranges.at(-1);
    if (last && c.aaPosition === last.end + 1) last.end = c.aaPosition;
    else if (!last || c.aaPosition > last.end) g.ranges.push({ start: c.aaPosition, end: c.aaPosition, label: "" });
  }
  for (const g of groups) for (const r of g.ranges) r.label = r.start === r.end ? String(r.start) : `${r.start}–${r.end}`;
  return groups;
}

export interface CallTargetEvidence {
  target: string;
  reads: Record<string, number>;
  totalReads: number;
  noCallReason: string | null;
}

/** Parses one call's `target_breakdown` (`T1=K:60,T:40;T2=NO_CALL:low_depth`). */
export function parseTargetBreakdown(breakdown: string): CallTargetEvidence[] {
  const out: CallTargetEvidence[] = [];
  for (const part of breakdown.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const target = part.slice(0, eq);
    const body = part.slice(eq + 1);
    if (body.startsWith("NO_CALL:")) {
      out.push({ target, reads: {}, totalReads: 0, noCallReason: body.slice("NO_CALL:".length) || "no_coverage" });
      continue;
    }
    const reads: Record<string, number> = {};
    let totalReads = 0;
    for (const tok of body.split(",")) {
      const [aa, n] = tok.split(":");
      const r = Number(n);
      if (!aa || !Number.isFinite(r)) continue;
      reads[aa] = (reads[aa] ?? 0) + r;
      totalReads += r;
    }
    out.push({ target, reads, totalReads, noCallReason: null });
  }
  return out;
}
