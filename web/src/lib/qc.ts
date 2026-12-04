import { detectRoleFromName } from "./fastqMatch";
import {
  DEFAULT_QC_THRESHOLDS,
  normalizeQcThresholds,
  type QcThresholds,
} from "./qcThresholds";
import type {
  CallSummary,
  ContamSummary,
  DemuxSummary,
  FunnelTotals,
  LocusQcRow,
  PoolCoverageEntry,
  PoolQcRow,
  QcVerdictReason,
  RerunAction,
  RunQcSummary,
  RunRecord,
  SampleMeta,
  SampleQcRow,
  SpeciesMarkerHit,
  SystemicPoolDropout,
} from "../types";

const SPECIES_MARKER_RE = /^(?:PvP01|PmUG01|PocGH01|Pow|PKNH|Pcy|Pmal|Pova|Pviv|Pkno)[_-]/i;

/**
 * Identifies non-P. falciparum species markers (Pv, Pm, Po, Pk) that are expected to have
 * 0% coverage in Pf-only clinical samples and should not trigger Pf locus dropout alarms.
 */
export function isSpeciesMarkerLocus(locus: string, pool?: string): boolean {
  if (SPECIES_MARKER_RE.test(locus)) return true;
  if (pool && /\bspec(?:ies)?\b/i.test(pool)) return true;
  return false;
}

/**
 * Returns true only when `genomes` carries meaningful signal (not the caller's low-read floor
 * on empty negatives or near-zero read samples).
 */
export function hasMeaningfulGenomes(s: SampleQcRow): boolean {
  return (
    s.role !== "neg" &&
    Number.isFinite(s.genomes) &&
    s.genomes > 0 &&
    s.lociCalled >= 5 &&
    s.mergedPairs >= 50
  );
}

export interface RerunClassification {
  action: RerunAction;
  label: string;
  detail: string;
}

/**
 * Categorizes a non-passing clinical sample by recommended wet-lab remediation action.
 */
export function classifyRerunAction(
  s: SampleQcRow,
  rawThresholds?: Partial<QcThresholds> | null
): RerunClassification | null {
  if (s.role !== "sample") return null;
  if (s.status !== "fail" && s.status !== "warn") return null;
  const t = normalizeQcThresholds(rawThresholds ?? DEFAULT_QC_THRESHOLDS);
  const lociFrac = s.lociTotal > 0 ? s.lociCalled / s.lociTotal : 0;
  const failLoci = lociFrac < t.sampleFailLociPct / 100;
  const failDepth = s.medianDepth < t.sampleMinDepth;

  if ((s.severeFlagCount ?? 0) > 0) {
    return {
      action: "re-extract",
      label: "Check contam",
      detail: `${s.severeFlagCount} plate-match contamination flag${s.severeFlagCount === 1 ? "" : "s"}`,
    };
  }
  if (s.status === "fail") {
    if (!failLoci && failDepth) {
      return {
        action: "re-pool",
        label: "Re-pool / more reads",
        detail: `${s.medianDepth}× depth (<${t.sampleMinDepth}×), loci present`,
      };
    }
    return {
      action: "re-prep",
      label: "Re-prep / PCR",
      detail: `${Math.floor(lociFrac * 100)}% loci, ${s.medianDepth}× depth`,
    };
  }
  if (s.poolDropouts && s.poolDropouts.length > 0) {
    return {
      action: "pool-repeat",
      label: `Repeat ${s.poolDropouts.join("+")}`,
      detail: `Pool ${s.poolDropouts.join(", ")} absent while other pool succeeded`,
    };
  }
  return {
    action: "partial",
    label: "Partial loci",
    detail: `${Math.floor(lociFrac * 100)}% loci (${s.lociCalled}/${s.lociTotal})`,
  };
}

export interface DepthSkewSummary {
  p10: number;
  p90: number;
  ratio: number;
  top10ReadSharePct: number;
  sampleCount: number;
}

/**
 * Quantifies library pooling / normalization skew across clinical samples with reads.
 */
export function computeDepthSkew(samples: readonly SampleQcRow[]): DepthSkewSummary | null {
  const clinical = samples.filter((s) => s.role === "sample" && s.medianDepth > 0);
  if (clinical.length < 10) return null;
  const depths = clinical.map((s) => s.medianDepth).sort((a, b) => a - b);
  const p10 = depths[Math.floor(depths.length * 0.1)] ?? 0;
  const p90 = depths[Math.min(depths.length - 1, Math.floor(depths.length * 0.9))] ?? 0;
  const ratio = p90 / Math.max(1, p10);

  const pairs = clinical.map((s) => s.mergedPairs).sort((a, b) => b - a);
  const totalPairs = pairs.reduce((a, b) => a + b, 0);
  const topN = Math.max(1, Math.ceil(pairs.length * 0.1));
  const topPairs = pairs.slice(0, topN).reduce((a, b) => a + b, 0);
  const top10ReadSharePct = totalPairs > 0 ? Math.round((topPairs / totalPairs) * 100) : 0;

  return { p10, p90, ratio, top10ReadSharePct, sampleCount: clinical.length };
}

export interface ContamSourceMatch {
  sample: string;
  sharedAlleles: number;
  targetAlleles: number;
  overlapPct: number;
  medianDepth: number;
}

/**
 * Finds the top non-negative samples sharing exact called `(locus, seq)` haplotypes
 * with a contaminated negative control (for rapid splash-over / sample-swap triage).
 */
export function findContamSourcesForSample(
  targetSample: string,
  callsBySample: Map<string, ParsedCallEntry[]>,
  samples: readonly SampleQcRow[],
  limit = 3
): ContamSourceMatch[] {
  const targetCalls = callsBySample.get(targetSample);
  if (!targetCalls || targetCalls.length === 0) return [];
  const targetKeys = new Set<string>();
  for (const c of targetCalls) {
    if (c.locus && c.seq) targetKeys.add(`${c.locus}\t${c.seq}`);
  }
  if (targetKeys.size === 0) return [];

  const matches: ContamSourceMatch[] = [];
  for (const s of samples) {
    if (s.sample === targetSample || s.role === "neg") continue;
    const sc = callsBySample.get(s.sample);
    if (!sc || sc.length === 0) continue;
    let shared = 0;
    const seen = new Set<string>();
    for (const c of sc) {
      const k = `${c.locus}\t${c.seq}`;
      if (targetKeys.has(k) && !seen.has(k)) {
        seen.add(k);
        shared += 1;
      }
    }
    if (shared > 0) {
      matches.push({
        sample: s.sample,
        sharedAlleles: shared,
        targetAlleles: targetKeys.size,
        overlapPct: Math.round((shared / targetKeys.size) * 100),
        medianDepth: s.medianDepth,
      });
    }
  }
  matches.sort((a, b) => b.sharedAlleles - a.sharedAlleles || b.medianDepth - a.medianDepth);
  return matches.slice(0, limit);
}

/**
 * Filters raw `calls.tsv` to analysis-ready clinical calls (excluding controls,
 * non-passing samples, and artifact-flagged alleles).
 */
export function buildCleanCallsTsv(
  callsTsv: string,
  qc: RunQcSummary,
  opts?: { includeWarn?: boolean }
): {
  tsv: string;
  sampleCount: number;
  callCount: number;
  droppedFlaggedCalls: number;
} {
  const allowedSamples = new Set<string>();
  for (const s of qc.samples) {
    if (s.role !== "sample") continue;
    if (s.status === "pass" || (opts?.includeWarn && s.status === "warn")) {
      allowedSamples.add(s.sample);
    }
  }

  const lines = callsTsv.split(/\r?\n/);
  if (lines.length === 0) {
    return { tsv: "", sampleCount: 0, callCount: 0, droppedFlaggedCalls: 0 };
  }
  const header = lines[0]!;
  const idx = parseCallsHeader(header);
  const out: string[] = [header];
  const includedSamples = new Set<string>();
  let droppedFlaggedCalls = 0;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const c = line.split("\t");
    const sample = c[idx.iSample >= 0 ? idx.iSample : 0] ?? "";
    if (!allowedSamples.has(sample)) continue;
    const rawFlags = (idx.iFlags >= 0 ? c[idx.iFlags] : c[c.length - 1]) ?? "";
    const hasFlags = rawFlags
      .split(";")
      .some((f) => {
        const t = f.trim();
        return t.length > 0 && t !== "NA";
      });
    if (hasFlags) {
      droppedFlaggedCalls += 1;
      continue;
    }
    includedSamples.add(sample);
    out.push(line);
  }

  return {
    tsv: out.join("\n") + "\n",
    sampleCount: includedSamples.size,
    callCount: out.length - 1,
    droppedFlaggedCalls,
  };
}

export function median(nums: number[]): number {
  if (nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/** Natural alphanumeric compare so "Plate 2" sorts before "Plate 10". */
export function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

/**
 * Normalizes parameterized twain flag strings so categories group cleanly:
 * e.g. `cross_talk(expected 0.42 pairs)` -> `cross_talk`
 *      `matches_plate_sample(S1, 80% of loci)` -> `matches_plate_sample`
 */
export function normalizeFlagName(raw: string): string {
  const trimmed = raw.trim();
  const paren = trimmed.indexOf("(");
  return (paren >= 0 ? trimmed.slice(0, paren) : trimmed).trim();
}

/**
 * Severe contamination flags that warrant a run-level warning (as opposed to routine
 * minor-allele artifact flags like `chimera`, `stutter`, `cross_talk`, `low_confidence`).
 */
export function isSevereFlag(normalizedFlag: string): boolean {
  return normalizedFlag === "matches_plate_sample" || normalizedFlag === "neg_control";
}

export interface ParsedCallEntry {
  sample: string;
  locus: string;
  seq: string;
  reads: number;
  share: number;
  log10Tail: string;
  log10Odds: number;
  flags: string[];
  flagNames: string[];
}

function parseCallsHeader(line: string) {
  const hdr = line.split("\t");
  return {
    iSample: hdr.indexOf("sample"),
    iLocus: hdr.indexOf("locus"),
    iSeq: hdr.indexOf("seq"),
    iReads: hdr.indexOf("reads"),
    iShare: hdr.indexOf("share"),
    iTail: hdr.indexOf("log10_tail"),
    iOdds: hdr.indexOf("log10_odds"),
    iFlags: hdr.indexOf("flags"),
  };
}

/**
 * Parses `calls.tsv` once into a per-sample map so expanding samples in `SamplesTable` is instant.
 */
export function parseCallsBySample(callsTsv: string): Map<string, ParsedCallEntry[]> {
  const bySample = new Map<string, ParsedCallEntry[]>();
  const lines = callsTsv.split(/\r?\n/);
  if (lines.length < 2) return bySample;
  const idx = parseCallsHeader(lines[0]!);

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const c = line.split("\t");
    const sample = c[idx.iSample >= 0 ? idx.iSample : 0] ?? "";
    if (!sample) continue;
    const rawFlags = (idx.iFlags >= 0 ? c[idx.iFlags] : c[c.length - 1]) ?? "";
    const flags = rawFlags
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== "NA");
    const flagNames = flags.map(normalizeFlagName);
    const entry: ParsedCallEntry = {
      sample,
      locus: c[idx.iLocus >= 0 ? idx.iLocus : 1] ?? "",
      seq: c[idx.iSeq >= 0 ? idx.iSeq : 2] ?? "",
      reads: Number(c[idx.iReads >= 0 ? idx.iReads : 3] ?? 0),
      share: Number(c[idx.iShare >= 0 ? idx.iShare : 4] ?? 0),
      log10Tail: c[idx.iTail >= 0 ? idx.iTail : 5] ?? "",
      log10Odds: Number(c[idx.iOdds >= 0 ? idx.iOdds : 6] ?? 0),
      flags,
      flagNames,
    };
    let list = bySample.get(sample);
    if (!list) {
      list = [];
      bySample.set(sample, list);
    }
    list.push(entry);
  }
  return bySample;
}

/**
 * Extracts all calls for a single sample from `calls.tsv` text.
 */
export function extractCallsForSample(callsTsv: string, targetSample: string): ParsedCallEntry[] {
  const out: ParsedCallEntry[] = [];
  const lines = callsTsv.split(/\r?\n/);
  if (lines.length < 2) return out;
  const idx = parseCallsHeader(lines[0]!);

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.startsWith(targetSample + "\t")) continue;
    const c = line.split("\t");
    if ((c[idx.iSample >= 0 ? idx.iSample : 0] ?? "") !== targetSample) continue;
    const rawFlags = (idx.iFlags >= 0 ? c[idx.iFlags] : c[c.length - 1]) ?? "";
    const flags = rawFlags
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== "NA");
    out.push({
      sample: targetSample,
      locus: c[idx.iLocus >= 0 ? idx.iLocus : 1] ?? "",
      seq: c[idx.iSeq >= 0 ? idx.iSeq : 2] ?? "",
      reads: Number(c[idx.iReads >= 0 ? idx.iReads : 3] ?? 0),
      share: Number(c[idx.iShare >= 0 ? idx.iShare : 4] ?? 0),
      log10Tail: c[idx.iTail >= 0 ? idx.iTail : 5] ?? "",
      log10Odds: Number(c[idx.iOdds >= 0 ? idx.iOdds : 6] ?? 0),
      flags,
      flagNames: flags.map(normalizeFlagName),
    });
  }
  return out;
}

/**
 * Re-evaluates each run's QC under `thresholds`. A run whose stored record can't be evaluated
 * (corrupt or partial) is returned unchanged, so one bad record never takes down the app shell.
 */
export function reapplyRunsQc(runs: readonly RunRecord[], thresholds?: Partial<QcThresholds> | null): RunRecord[] {
  return runs.map((r) => {
    try {
      return { ...r, qc: reapplyQcThresholds(r.qc, thresholds, r.sampleMeta, r.options.negativePatterns) };
    } catch (err) {
      console.warn(`Couldn't re-evaluate QC for run ${r.id}; showing its stored QC.`, err);
      return r;
    }
  });
}

/**
 * Pure, <1ms re-evaluation of every QC status, label, reason, pool dropout, locus balance,
 * and run verdict against a given `QcThresholds` configuration.
 * Powers both initial `computeRunQc` and instant global profile switching without re-calling.
 */
export function reapplyQcThresholds(
  qc: RunQcSummary,
  rawThresholds?: Partial<QcThresholds> | null,
  sampleMeta?: Record<string, SampleMeta>,
  negativePatterns?: string[]
): RunQcSummary {
  const t = normalizeQcThresholds(rawThresholds ?? DEFAULT_QC_THRESHOLDS);

  // Resolve effective sample roles (explicit sampleMeta override > stored role > improved auto-detection)
  const resolvedRoles = new Map<string, { role: SampleQcRow["role"]; strain?: string }>();
  for (const s of qc.samples) {
    const meta = sampleMeta?.[s.sample];
    if (meta?.role) {
      resolvedRoles.set(s.sample, { role: meta.role, strain: meta.strain ?? s.strain });
    } else if (s.role === "sample") {
      const det = detectRoleFromName(s.sample, negativePatterns);
      resolvedRoles.set(s.sample, {
        role: det.role,
        strain: det.strain ?? s.strain,
      });
    } else {
      resolvedRoles.set(s.sample, { role: s.role, strain: s.strain });
    }
  }

  const nonNegMergedPairs = qc.samples
    .filter((s) => (resolvedRoles.get(s.sample)?.role ?? s.role) !== "neg" && s.mergedPairs > 0)
    .map((s) => s.mergedPairs);
  const medianSampleMerged = median(nonNegMergedPairs);
  const negPairThreshold =
    medianSampleMerged > 0
      ? Math.max(
          t.negMaxPairsFloor,
          Math.min(t.negMaxPairsCap, Math.round(medianSampleMerged * (t.negMaxPairsPctOfMedian / 100)))
        )
      : t.negMaxPairsCap;

  let nonNegSamples = 0;
  let passedSamples = 0;
  let clinicalTotal = 0;
  let clinicalPassed = 0;
  let negTotal = 0;
  let negClean = 0;
  let posTotal = 0;
  let posOk = 0;

  const passingClinicalNames = new Set<string>();
  const allClinicalNames = new Set<string>();
  const contaminatedNegs: SampleQcRow[] = [];
  const lowPosControls: string[] = [];
  const poolDropoutCountsByPool = new Map<string, number>();
  const samplesWithPoolDropout: string[] = [];
  const samplesWithSevereFlags: string[] = [];

  const passLociFrac = t.samplePassLociPct / 100;
  const failLociFrac = t.sampleFailLociPct / 100;
  const posLociFrac = t.posMinLociPct / 100;
  const poolDropFrac = t.poolDropoutMaxPct / 100;
  const poolActiveFrac = t.poolActiveMinPct / 100;

  const evaluatedSamples: SampleQcRow[] = qc.samples.map((raw) => {
    const resolved = resolvedRoles.get(raw.sample);
    const s: SampleQcRow = resolved
      ? { ...raw, role: resolved.role, strain: resolved.strain }
      : raw;

    // Re-evaluate single-pool dropout from stored poolCoverage
    const poolDropouts: string[] = [];
    if (s.role !== "neg" && s.poolCoverage) {
      const entries = Object.entries(s.poolCoverage)
        .filter(([, cov]) => cov.total >= 5)
        .map(([pool, cov]) => ({ pool, frac: cov.total > 0 ? cov.called / cov.total : 0 }));
      if (entries.length >= 2) {
        const maxPoolFrac = Math.max(...entries.map((e) => e.frac));
        if (maxPoolFrac >= poolActiveFrac) {
          for (const e of entries) {
            if (e.frac < poolDropFrac) {
              poolDropouts.push(e.pool);
              poolDropoutCountsByPool.set(e.pool, (poolDropoutCountsByPool.get(e.pool) ?? 0) + 1);
            }
          }
        }
      }
    }
    if (poolDropouts.length > 0) {
      samplesWithPoolDropout.push(s.sample);
    }

    const locusFrac = s.lociTotal > 0 ? s.lociCalled / s.lociTotal : 0;
    // Floor below pass threshold so 79.9% (171/214) never displays as "Partial (80%)"
    const locusPct =
      locusFrac < passLociFrac
        ? Math.floor(locusFrac * 100)
        : Math.min(100, Math.round(locusFrac * 100));
    const severeCount =
      typeof s.severeFlagCount === "number"
        ? s.severeFlagCount
        : s.flagTypes.filter((f) => isSevereFlag(normalizeFlagName(f))).length;

    let status: SampleQcRow["status"] = "pass";
    let statusLabel = "Pass";
    let statusReason = `${locusPct}% loci (${s.lociCalled}/${s.lociTotal}), ${s.medianDepth}× median depth`;

    if (s.role === "neg") {
      negTotal += 1;
      if (s.lociCalled <= t.negMaxLoci && s.mergedPairs < negPairThreshold) {
        status = "neg-ok";
        statusLabel = "Neg OK";
        statusReason = `Clean negative (${s.lociCalled} loci ≤ ${t.negMaxLoci}, ${s.mergedPairs} merged pairs < ${negPairThreshold})`;
        negClean += 1;
      } else {
        status = "neg-fail";
        statusLabel = "Neg Contam";
        statusReason = `Contaminated negative (${s.lociCalled} loci, ${s.mergedPairs.toLocaleString()} merged pairs; limit ≤${t.negMaxLoci} loci & <${negPairThreshold} pairs)`;
        contaminatedNegs.push(s);
      }
    } else if (s.role === "pos") {
      posTotal += 1;
      nonNegSamples += 1;
      if (locusFrac >= posLociFrac && s.medianDepth >= t.posMinDepth && poolDropouts.length === 0) {
        status = "pos-ok";
        statusLabel = s.strain ? `${s.strain} OK` : "Pos OK";
        statusReason = `Positive control passed (${locusPct}% loci ≥${t.posMinLociPct}%, ${s.medianDepth}× ≥${t.posMinDepth}×)`;
        posOk += 1;
        passedSamples += 1;
      } else {
        status = "pos-warn";
        statusLabel = poolDropouts.length > 0 ? "Pos Pool Drop" : "Pos Low";
        const parts: string[] = [];
        if (locusFrac < posLociFrac) parts.push(`${locusPct}% loci (<${t.posMinLociPct}%)`);
        if (s.medianDepth < t.posMinDepth) parts.push(`${s.medianDepth}× depth (<${t.posMinDepth}×)`);
        if (poolDropouts.length > 0) parts.push(`missing ${poolDropouts.join(", ")}`);
        statusReason = `Positive control below target: ${parts.join(", ")}`;
        lowPosControls.push(s.sample);
      }
    } else {
      nonNegSamples += 1;
      clinicalTotal += 1;
      allClinicalNames.add(s.sample);

      const failLoci = locusFrac < failLociFrac;
      const failDepth = s.medianDepth < t.sampleMinDepth;

      if (failLoci || failDepth) {
        status = "fail";
        if (failLoci && failDepth) {
          statusLabel = "Low loci & depth";
          statusReason = `${locusPct}% loci (<${t.sampleFailLociPct}%) and ${s.medianDepth}× median depth (<${t.sampleMinDepth}×)`;
        } else if (failDepth) {
          statusLabel = "Low depth";
          statusReason = `${s.medianDepth}× median depth (<${t.sampleMinDepth}× threshold); ${locusPct}% loci`;
        } else {
          statusLabel = `Low loci (${locusPct}%)`;
          statusReason = `${locusPct}% loci (${s.lociCalled}/${s.lociTotal}, <${t.sampleFailLociPct}% threshold) at ${s.medianDepth}× median depth`;
        }
      } else if (poolDropouts.length > 0) {
        status = "warn";
        statusLabel = "Pool dropout";
        statusReason = `Pool ${poolDropouts.join(", ")} <${t.poolDropoutMaxPct}% covered while other pools succeeded (${locusPct}% total loci)`;
      } else if (severeCount > 0) {
        status = "warn";
        statusLabel = "Contam flag";
        statusReason = `${severeCount} plate-match contamination flag${severeCount === 1 ? "" : "s"} (${s.flagTypes.join(", ")})`;
        samplesWithSevereFlags.push(s.sample);
      } else if (locusFrac < passLociFrac) {
        status = "warn";
        statusLabel = `Partial (${locusPct}%)`;
        statusReason = `${locusPct}% loci (${s.lociCalled}/${s.lociTotal}, between ${t.sampleFailLociPct}% and ${t.samplePassLociPct}%)`;
      } else {
        status = "pass";
        statusLabel = "Pass";
        statusReason =
          s.flagCount > 0
            ? `${locusPct}% loci, ${s.medianDepth}× depth (${s.flagCount} minor artifact flag${s.flagCount === 1 ? "" : "s"})`
            : `${locusPct}% loci, ${s.medianDepth}× depth`;
        passedSamples += 1;
        clinicalPassed += 1;
        passingClinicalNames.add(s.sample);
      }
    }

    return {
      ...s,
      status,
      statusLabel,
      statusReason,
      poolDropouts: poolDropouts.length > 0 ? poolDropouts : undefined,
    };
  });

  // Detect run-wide systemic pool dropouts (>=50% of non-neg samples and >=5 samples)
  const systemicPoolDropouts: SystemicPoolDropout[] = [];
  if (nonNegSamples >= 5) {
    for (const [pool, count] of [...poolDropoutCountsByPool.entries()].sort((a, b) => b[1] - a[1])) {
      if (count >= 5 && count >= Math.ceil(nonNegSamples * 0.5)) {
        systemicPoolDropouts.push({ pool, count, total: nonNegSamples });
      }
    }
  }

  // Re-evaluate loci with ONE consistent denominator for both Coverage % and Dropouts.
  // Use passing clinical samples only when passing cohort is representative (>=25% of clinical,
  // or >=3 in small runs with <12 clinical samples); otherwise evaluate over all clinical samples.
  const passingTotal = passingClinicalNames.size;
  const usePassingScope =
    clinicalTotal > 0 &&
    (clinicalTotal < 12 ? passingTotal >= 3 : passingTotal >= Math.max(10, Math.round(clinicalTotal * 0.25)));

  const speciesHits: SpeciesMarkerHit[] = [];

  const evaluatedLoci: LocusQcRow[] = qc.loci.map((l) => {
    const speciesMarker = l.isSpeciesMarker ?? isSpeciesMarkerLocus(l.locus, l.pool);
    let passingCovered = l.passingCovered ?? l.samplesCovered;
    let passingDropoutPct = l.passingDropoutPct ?? l.dropoutPct;
    let effectivePassingTotal = l.passingTotal ?? 0;

    let effectiveCovered = l.samplesCovered;
    let effectiveTotal = Math.max(1, l.totalSamples);
    let effectiveDropouts = Math.max(0, effectiveTotal - effectiveCovered);
    let effectiveScope: "passing" | "clinical" = "clinical";

    if (Array.isArray(l.droppedSamples)) {
      const droppedSet = new Set(l.droppedSamples);
      effectivePassingTotal = passingTotal;

      // Clinical-only counts (consistent with role overrides)
      if (allClinicalNames.size > 0) {
        let clinCov = 0;
        let clinDrop = 0;
        for (const sName of allClinicalNames) {
          if (droppedSet.has(sName)) clinDrop += 1;
          else clinCov += 1;
        }
        effectiveCovered = clinCov;
        effectiveTotal = allClinicalNames.size;
        effectiveDropouts = clinDrop;
      }

      if (passingTotal > 0) {
        let cov = 0;
        for (const sName of passingClinicalNames) {
          if (!droppedSet.has(sName)) cov += 1;
        }
        passingCovered = cov;
        passingDropoutPct = Math.round(((passingTotal - cov) / passingTotal) * 100);
      } else {
        passingCovered = 0;
        passingDropoutPct = l.dropoutPct;
      }

      if (usePassingScope) {
        effectiveCovered = passingCovered;
        effectiveTotal = passingTotal;
        effectiveDropouts = Math.max(0, passingTotal - passingCovered);
        effectiveScope = "passing";
      }
    }

    const effDropout =
      effectiveTotal > 0 ? Math.round((effectiveDropouts / effectiveTotal) * 100) : l.dropoutPct;
    const med = l.medianDepth;

    if (speciesMarker) {
      if (l.samplesCovered > 0) {
        speciesHits.push({
          locus: l.locus,
          samplesCovered: l.samplesCovered,
          medianDepth: med,
        });
      }
      return {
        ...l,
        isSpeciesMarker: true,
        passingCovered,
        passingTotal: effectivePassingTotal,
        passingDropoutPct,
        effectiveCovered,
        effectiveTotal,
        effectiveDropouts,
        effectiveScope,
        status: "healthy",
        statusLabel: l.samplesCovered > 0 ? `Species (${l.samplesCovered})` : "Species",
        statusReason:
          l.samplesCovered > 0
            ? `Non-Pf species marker detected in ${l.samplesCovered} sample${l.samplesCovered === 1 ? "" : "s"} (${med}× med depth)`
            : "Non-Pf species marker (0% expected in Pf-only samples)",
      };
    }

    const highDrop = effDropout > t.locusLowDropoutPct;
    const veryLowDepth = med < t.locusLowDepth;
    const modDrop = effDropout > t.locusWarnDropoutPct;
    const lowDepth = med < t.locusWarnDepth;

    let status: LocusQcRow["status"] = "healthy";
    let statusLabel = "Healthy";
    let statusReason = `${100 - effDropout}% covered (${effectiveCovered}/${effectiveTotal}), ${med}× median called depth`;

    if (highDrop || veryLowDepth) {
      status = "low";
      if (highDrop && veryLowDepth) {
        statusLabel = "Low cov & depth";
        statusReason = `${effDropout}% dropout (>${t.locusLowDropoutPct}%) and ${med}× median depth (<${t.locusLowDepth}×)`;
      } else if (highDrop) {
        statusLabel = "Low coverage";
        statusReason = `${effDropout}% dropout (>${t.locusLowDropoutPct}% threshold) at ${med}× median depth`;
      } else {
        statusLabel = "Low depth";
        statusReason = `${med}× median depth (<${t.locusLowDepth}× threshold); ${100 - effDropout}% covered`;
      }
    } else if (modDrop || lowDepth) {
      status = "warn";
      if (modDrop && lowDepth) {
        statusLabel = "Low cov & depth";
        statusReason = `${effDropout}% dropout (>${t.locusWarnDropoutPct}%) and ${med}× median depth (<${t.locusWarnDepth}×)`;
      } else if (modDrop) {
        statusLabel = "Low coverage";
        statusReason = `${effDropout}% dropout (>${t.locusWarnDropoutPct}% threshold) at ${med}× median depth`;
      } else {
        statusLabel = "Low depth";
        statusReason = `${med}× median depth (<${t.locusWarnDepth}× threshold); ${100 - effDropout}% covered`;
      }
    }

    return {
      ...l,
      isSpeciesMarker: false,
      passingCovered,
      passingTotal: effectivePassingTotal,
      passingDropoutPct,
      effectiveCovered,
      effectiveTotal,
      effectiveDropouts,
      effectiveScope,
      status,
      statusLabel,
      statusReason,
    };
  });

  // Re-evaluate pool summaries (excluding pure species-marker-only pools from failure stats)
  const poolNameSet = new Set<string>(
    qc.pools && qc.pools.length > 0
      ? qc.pools.map((p) => p.pool)
      : evaluatedLoci.map((l) => l.pool).filter((p) => p && p !== "—")
  );
  const pools: PoolQcRow[] = [...poolNameSet].sort(naturalCompare).map((pool) => {
    const allPoolLoci = evaluatedLoci.filter((l) => l.pool === pool);
    const nonSpeciesLoci = allPoolLoci.filter((l) => !l.isSpeciesMarker);
    const statLoci = nonSpeciesLoci.length > 0 ? nonSpeciesLoci : allPoolLoci;
    return {
      pool,
      lociCount: allPoolLoci.length,
      medianDepth: Math.round(median(statLoci.map((l) => l.medianDepth))),
      medianDropoutPct: Math.round(
        median(
          statLoci.map((l) =>
            l.effectiveTotal && l.effectiveTotal > 0 && typeof l.effectiveDropouts === "number"
              ? Math.round((l.effectiveDropouts / l.effectiveTotal) * 100)
              : l.dropoutPct
          )
        )
      ),
      samplesWithDropout: poolDropoutCountsByPool.get(pool) ?? 0,
    };
  });

  const clinicalPassRate = clinicalTotal > 0 ? (clinicalPassed / clinicalTotal) * 100 : 100;
  const passRate =
    clinicalTotal > 0
      ? clinicalPassRate
      : nonNegSamples > 0
        ? (passedSamples / nonNegSamples) * 100
        : 100;

  // Build concise, causally ordered verdict reasons (no raw 45-char sample names in header chips)
  const reasons: QcVerdictReason[] = [];

  if (contaminatedNegs.length > 0) {
    const majorCount = contaminatedNegs.filter((s) => s.lociCalled >= 10 || s.mergedPairs >= 500).length;
    const traceCount = contaminatedNegs.length - majorCount;
    const detail =
      majorCount > 0 && traceCount > 0
        ? ` (${majorCount} major, ${traceCount} trace)`
        : majorCount > 0
          ? ` (${majorCount} major)`
          : traceCount > 0
            ? ` (trace spillover)`
            : "";
    reasons.push({
      severity: "fail",
      text: `${contaminatedNegs.length}/${negTotal} negative control${negTotal === 1 ? "" : "s"} contaminated${detail}`,
      target: { tab: "samples", filter: "controls" },
    });
  }

  if (samplesWithPoolDropout.length > 0) {
    const affectedPools = [...poolDropoutCountsByPool.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([p, n]) => `${p} (${n})`)
      .join(", ");
    reasons.push({
      severity: "warn",
      text: `Single-pool dropout in ${samplesWithPoolDropout.length} sample${samplesWithPoolDropout.length === 1 ? "" : "s"}: ${affectedPools}`,
      target: { tab: "samples", filter: "pool-dropout" },
    });
  }

  if (clinicalTotal > 0 && clinicalPassRate < t.runPassRateFailPct) {
    const causedByPool = systemicPoolDropouts.length > 0
      ? ` — driven by ${systemicPoolDropouts.map((d) => d.pool).join("+")} dropout`
      : "";
    reasons.push({
      severity: "fail",
      text: `Sample pass rate ${clinicalPassRate.toFixed(1)}% (${clinicalPassed}/${clinicalTotal} below ${t.runPassRateFailPct}% target)${causedByPool}`,
      target: { tab: "samples", filter: "review" },
    });
  } else if (clinicalTotal > 0 && clinicalPassRate < t.runPassRateWarnPct) {
    reasons.push({
      severity: "warn",
      text: `Sample pass rate ${clinicalPassRate.toFixed(1)}% (${clinicalPassed}/${clinicalTotal} below ${t.runPassRateWarnPct}% target)`,
      target: { tab: "samples", filter: "review" },
    });
  }

  if (lowPosControls.length > 0) {
    reasons.push({
      severity: "warn",
      text: `${lowPosControls.length}/${posTotal} positive control${posTotal === 1 ? "" : "s"} below target`,
      target: { tab: "samples", filter: "controls" },
    });
  }

  if (samplesWithSevereFlags.length > 0) {
    reasons.push({
      severity: "warn",
      text: `Plate-match contamination flagged in ${samplesWithSevereFlags.length} sample${samplesWithSevereFlags.length === 1 ? "" : "s"}`,
      target: { tab: "samples", filter: "flagged" },
    });
  }

  const dimerTotal = qc.funnel?.primerDimers ?? 0;
  const inputTotal = qc.funnel?.input ?? 0;
  if (inputTotal >= 1_000 && (dimerTotal / inputTotal) * 100 >= 25) {
    const pct = ((dimerTotal / inputTotal) * 100).toFixed(1);
    reasons.push({
      severity: "warn",
      text: `High primer-dimer rate (${pct}% of input pairs) — check bead cleanup ratio or low template input`,
      target: { tab: "samples", filter: "review" },
    });
  }

  if (qc.mixedChemistry) {
    reasons.push({
      severity: "warn",
      text: "Mixed 2-colour and 4-colour chemistries detected across samples",
      target: { tab: "samples", filter: "all" },
    });
  }

  if (qc.mixedSequencingRuns) {
    reasons.push({
      severity: "warn",
      text:
        qc.detectedRuns && qc.detectedRuns.length > 1
          ? `Multiple physical sequencing runs detected (${qc.detectedRuns.length} flowcells)`
          : "One or more FASTQ files combine multiple sequencing runs",
      target: { tab: "samples", filter: "all" },
    });
  }

  if (qc.panelMissing) {
    reasons.push({
      severity: "warn",
      text: "Panel definition missing pool mapping — locus denominators inferred from calls",
      target: { tab: "loci" },
    });
  }

  const severeTotal = qc.severeFlaggedCalls ?? 0;
  if (qc.flaggedCalls > 0 && severeTotal === 0) {
    reasons.push({
      severity: "info",
      text: `${qc.flaggedCalls.toLocaleString()} minor-allele artifact flag${qc.flaggedCalls === 1 ? "" : "s"} (informational)`,
      target: { tab: "samples", filter: "flagged" },
    });
  }

  const hasFail = reasons.some((r) => r.severity === "fail");
  const hasWarn = reasons.some((r) => r.severity === "warn");
  const verdict: RunQcSummary["verdict"] = hasFail ? "fail" : hasWarn ? "warn" : "pass";

  return {
    ...qc,
    passRate,
    passedSamples,
    nonNegSamples,
    clinicalPassRate,
    clinicalPassed,
    clinicalTotal,
    negPairThreshold,
    negTotal,
    negClean,
    posTotal,
    posOk,
    verdict,
    reasons,
    systemicPoolDropouts,
    speciesHits,
    pools,
    samples: evaluatedSamples,
    loci: evaluatedLoci,
  };
}

/**
 * Computes comprehensive plate, pool, sample, locus, control, and read-loss QA/QC metrics
 * directly from `twain`'s demux summaries, call summaries, and final `calls.tsv`.
 */
export function computeRunQc(args: {
  demuxSummaries: DemuxSummary[];
  callSummaries: CallSummary[];
  contamSummary: ContamSummary | null;
  contamEnabled?: boolean;
  callsTsv: string;
  locusToPool: Record<string, string>;
  sampleMeta: Record<string, SampleMeta>;
  negativePatterns: string[];
  thresholds?: Partial<QcThresholds>;
}): RunQcSummary {
  const {
    demuxSummaries,
    callSummaries,
    contamSummary,
    contamEnabled,
    callsTsv,
    locusToPool,
    sampleMeta,
    negativePatterns,
    thresholds,
  } = args;

  const demuxBySample = new Map(demuxSummaries.map((d) => [d.sample, d]));
  const callBySample = new Map(callSummaries.map((c) => [c.sample, c]));

  // Group panel loci by pool
  const poolToLoci = new Map<string, string[]>();
  const panelLoci = Object.keys(locusToPool);
  const panelMissing = panelLoci.length === 0;
  for (const [locus, pool] of Object.entries(locusToPool)) {
    const list = poolToLoci.get(pool) ?? [];
    list.push(locus);
    poolToLoci.set(pool, list);
  }
  const poolNames = [...poolToLoci.keys()].sort(naturalCompare);

  // Aggregate per-sample & per-locus stats in one streaming pass over calls.tsv
  const sampleLocusDepths = new Map<string, Map<string, number>>();
  const sampleLocusCleanAlleles = new Map<string, Map<string, number>>();
  const sampleFlags = new Map<string, { count: number; severeCount: number; types: Set<string> }>();
  const locusAlleles = new Map<string, Set<string>>();
  const flagBreakdown: Record<string, number> = {};
  let flaggedCalls = 0;
  let severeFlaggedCalls = 0;

  const lines = callsTsv.split(/\r?\n/);
  if (lines.length > 1) {
    const hdr = lines[0]!.split("\t");
    const iSample = Math.max(0, hdr.indexOf("sample"));
    const iLocus = Math.max(1, hdr.indexOf("locus"));
    const iSeq = Math.max(2, hdr.indexOf("seq"));
    const iReads = Math.max(3, hdr.indexOf("reads"));
    const iFlags = hdr.indexOf("flags");

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      const c = line.split("\t");
      const sample = c[iSample];
      const locus = c[iLocus];
      const seq = c[iSeq];
      const reads = Number(c[iReads] ?? 0);
      if (!sample || !locus) continue;

      let sLoci = sampleLocusDepths.get(sample);
      if (!sLoci) {
        sLoci = new Map();
        sampleLocusDepths.set(sample, sLoci);
      }
      sLoci.set(locus, (sLoci.get(locus) ?? 0) + reads);

      const rawFlags = (iFlags >= 0 ? c[iFlags] : c[c.length - 1]) ?? "";
      const rawFlagList = rawFlags
        .split(";")
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && s !== "NA");
      const normalizedFlags = rawFlagList.map(normalizeFlagName).filter(Boolean);

      // Count clean (unflagged) alleles for MOI so artifact flags don't inflate MOI
      if (normalizedFlags.length === 0) {
        let sClean = sampleLocusCleanAlleles.get(sample);
        if (!sClean) {
          sClean = new Map();
          sampleLocusCleanAlleles.set(sample, sClean);
        }
        sClean.set(locus, (sClean.get(locus) ?? 0) + 1);
      }

      if (seq && normalizedFlags.length === 0) {
        let la = locusAlleles.get(locus);
        if (!la) {
          la = new Set();
          locusAlleles.set(locus, la);
        }
        la.add(seq);
      }

      if (normalizedFlags.length > 0) {
        flaggedCalls += 1;
        let sf = sampleFlags.get(sample);
        if (!sf) {
          sf = { count: 0, severeCount: 0, types: new Set() };
          sampleFlags.set(sample, sf);
        }
        sf.count += 1;
        let rowHasSevere = false;
        for (const f of normalizedFlags) {
          sf.types.add(f);
          flagBreakdown[f] = (flagBreakdown[f] ?? 0) + 1;
          if (isSevereFlag(f)) rowHasSevere = true;
        }
        if (rowHasSevere) {
          sf.severeCount += 1;
          severeFlaggedCalls += 1;
        }
      }
    }
  }

  const allSampleNames = [
    ...new Set([...demuxSummaries.map((d) => d.sample), ...callSummaries.map((c) => c.sample)]),
  ];
  const lociTotal = panelMissing ? Math.max(1, locusAlleles.size) : panelLoci.length;

  // Funnel totals
  const funnel: FunnelTotals = {
    input: 0,
    kept: 0,
    noPrimer: 0,
    primerDimers: 0,
    primerMismatch: 0,
    shortOrPhix: 0,
    lowQuality: 0,
    unmerged: 0,
  };

  for (const d of demuxSummaries) {
    funnel.input += d.input_pairs;
    funnel.kept += d.pairs_merged + d.pairs_joined;
    funnel.noPrimer += d.dropped_no_fwd_primer + d.dropped_no_rev_primer;
    funnel.primerDimers += d.dropped_primer_dimer ?? 0;
    funnel.primerMismatch += d.dropped_mismatched_primers + d.dropped_ambiguous_primer;
    funnel.shortOrPhix += d.dropped_short + d.dropped_phix;
    funnel.lowQuality += d.pairs_dropped_ee + d.pairs_dropped_n;
    funnel.unmerged += d.pairs_dropped_short + d.pairs_dropped_overlap;
  }

  const samples: SampleQcRow[] = [];
  const nonNegMedDepths: number[] = [];
  const nonNegLociCounts: number[] = [];
  const nonNegClinicalNames: string[] = [];
  const locusDepths = new Map<string, number[]>();
  const locusCoveredSamples = new Map<string, Set<string>>();

  for (const sample of allSampleNames) {
    const d = demuxBySample.get(sample);
    const c = callBySample.get(sample);
    const meta = sampleMeta[sample];
    const autoDet = detectRoleFromName(sample, negativePatterns);
    const role = meta?.role ?? autoDet.role;
    const strain = meta?.strain ?? autoDet.strain;

    const sDepthMap = sampleLocusDepths.get(sample);
    const depthVals = sDepthMap ? [...sDepthMap.values()] : [];
    const medDepth = Math.round(median(depthVals));

    const poolCoverage: Record<string, PoolCoverageEntry> = {};
    for (const pool of poolNames) {
      const pLoci = poolToLoci.get(pool) ?? [];
      const pDepths: number[] = [];
      for (const loc of pLoci) {
        const dep = sDepthMap?.get(loc);
        if (dep && dep > 0) pDepths.push(dep);
      }
      poolCoverage[pool] = { called: pDepths.length, total: pLoci.length, depth: Math.round(median(pDepths)) };
    }

    let moi = 0;
    if (role !== "neg") {
      const cleanCounts = sampleLocusCleanAlleles.get(sample);
      if (cleanCounts && cleanCounts.size > 0) {
        const sorted = [...cleanCounts.values()].sort((a, b) => b - a);
        moi = sorted.length >= 2 ? sorted[1]! : sorted[0]!;
      }
    }

    const lociCalled = c?.loci_called ?? (sDepthMap?.size ?? 0);
    const sf = sampleFlags.get(sample);
    const flagCount = sf?.count ?? 0;
    const severeFlagCount = sf?.severeCount ?? 0;
    const flagTypes = sf ? [...sf.types].sort() : [];
    const inputPairs = d?.input_pairs ?? 0;
    const mergedPairs = d ? d.pairs_merged + d.pairs_joined : (c?.pairs ?? 0);
    const mergeRate = inputPairs > 0 ? mergedPairs / inputPairs : 0;
    const primerDimerPairs = d ? (d.dropped_primer_dimer ?? 0) : undefined;
    const primerDimerRate =
      typeof primerDimerPairs === "number" && inputPairs > 0 ? primerDimerPairs / inputPairs : undefined;

    if (role !== "neg") {
      nonNegMedDepths.push(medDepth);
      nonNegLociCounts.push(lociCalled);
      if (role === "sample") nonNegClinicalNames.push(sample);
      if (sDepthMap) {
        for (const [locus, dep] of sDepthMap) {
          let arr = locusDepths.get(locus);
          if (!arr) {
            arr = [];
            locusDepths.set(locus, arr);
          }
          arr.push(dep);
          let covSet = locusCoveredSamples.get(locus);
          if (!covSet) {
            covSet = new Set();
            locusCoveredSamples.set(locus, covSet);
          }
          covSet.add(sample);
        }
      }
    }

    samples.push({
      sample,
      role,
      strain,
      plate: meta?.plate,
      well: meta?.well,
      density: meta?.density,
      inputPairs,
      mergedPairs,
      mergeRate,
      ...(typeof primerDimerPairs === "number" ? { primerDimerPairs } : {}),
      ...(typeof primerDimerRate === "number" ? { primerDimerRate } : {}),
      lociCalled,
      lociTotal,
      totalCalls: c?.total_calls ?? 0,
      minorCalls: c?.minor_calls ?? 0,
      medianDepth: medDepth,
      genomes: c?.genomes ?? 0,
      damage: c?.damage ?? 0,
      moi,
      flagCount,
      severeFlagCount,
      flagTypes,
      status: "pass",
      poolCoverage: poolNames.length > 0 ? poolCoverage : undefined,
      sequencingRun: d?.sequencing_run ?? null,
      chemistry:
        typeof d?.nextseq_used === "boolean"
          ? d.nextseq_used
            ? "2-colour"
            : "4-colour"
          : null,
    });
  }

  // Raw locus rows (threshold evaluation runs in reapplyQcThresholds)
  const allLoci = new Set([...Object.keys(locusToPool), ...locusDepths.keys()]);
  const denomAll = Math.max(1, nonNegMedDepths.length);
  const rawLoci: LocusQcRow[] = [...allLoci].sort(naturalCompare).map((locus) => {
    const deps = locusDepths.get(locus) ?? [];
    const covered = deps.length;
    const dropoutPct = Math.round(((denomAll - covered) / denomAll) * 100);
    const med = Math.round(median(deps));
    const uniq = locusAlleles.get(locus)?.size ?? 0;
    const covSet = locusCoveredSamples.get(locus);
    const droppedSamples = nonNegClinicalNames.filter((s) => !covSet?.has(s));

    return {
      locus,
      pool: locusToPool[locus] ?? "—",
      samplesCovered: covered,
      totalSamples: denomAll,
      dropoutPct,
      medianDepth: med,
      uniqueAlleles: uniq,
      status: "healthy",
      droppedSamples,
    };
  });

  const isContamEnabled = contamEnabled ?? Boolean(contamSummary);
  const crosstalkStatus: RunQcSummary["crosstalkStatus"] =
    !isContamEnabled || !contamSummary
      ? "not_run"
      : contamSummary.negatives > 0
        ? "measured"
        : "assumed";

  const detectedRunSet = new Set<string>();
  const detectedPlatformSet = new Set<string>();
  const chemSeen = new Set<boolean>();
  let anyMultiRunFile = false;
  for (const d of demuxSummaries) {
    if (d.sequencing_run) detectedRunSet.add(d.sequencing_run);
    if (d.platform) detectedPlatformSet.add(d.platform);
    if (typeof d.nextseq_used === "boolean") chemSeen.add(d.nextseq_used);
    if (d.multiple_runs_in_file) anyMultiRunFile = true;
  }
  const detectedRuns = [...detectedRunSet].sort(naturalCompare);
  const detectedPlatforms = [...detectedPlatformSet].sort(naturalCompare);
  const mixedChemistry = chemSeen.size > 1;
  const mixedSequencingRuns = detectedRuns.length > 1 || anyMultiRunFile;

  const baseSummary: RunQcSummary = {
    passRate: 100,
    passedSamples: 0,
    nonNegSamples: nonNegMedDepths.length,
    medianDepth: Math.round(median(nonNegMedDepths)),
    medianLociCovered: Math.round(median(nonNegLociCounts)),
    crosstalkRate: contamSummary?.rate ?? 0,
    crosstalkStatus,
    crosstalkNegativesUsed: contamSummary?.negatives ?? 0,
    negTotal: 0,
    negClean: 0,
    posTotal: 0,
    posOk: 0,
    flaggedCalls,
    severeFlaggedCalls,
    flagBreakdown,
    verdict: "pass",
    panelMissing,
    detectedRuns,
    detectedPlatforms,
    mixedChemistry,
    mixedSequencingRuns,
    pools: poolNames.map((pool) => ({
      pool,
      lociCount: poolToLoci.get(pool)?.length ?? 0,
      medianDepth: 0,
      medianDropoutPct: 0,
      samplesWithDropout: 0,
    })),
    funnel,
    samples,
    loci: rawLoci,
  };

  return reapplyQcThresholds(baseSummary, thresholds, sampleMeta, negativePatterns);
}
