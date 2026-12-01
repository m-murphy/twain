import type {
  AnnotateOptions,
  CallOptions,
  ContamOptions,
  DemuxOptions,
} from "./types.js";

export function serializeDemuxOptions(opts?: DemuxOptions): string | undefined {
  if (!opts) return undefined;
  return JSON.stringify({
    min_len: opts.minLen,
    quality: opts.quality,
    nextseq: opts.nextseq,
    errors: opts.errors,
    trim_left: opts.trimLeft,
    trunc_q: opts.truncQ,
    filter_min_len: opts.filterMinLen,
    max_ee: opts.maxEe,
    keep_phix: opts.keepPhix,
  });
}

export function serializeCallOptions(opts?: CallOptions): string | undefined {
  if (!opts) return undefined;
  return JSON.stringify({
    log10p: opts.log10p,
    min_share: opts.minShare,
    min_reads: opts.minReads,
    min_parent: opts.minParent,
    pseudo: opts.pseudo,
    phi: opts.phi,
    db_weight: opts.dbWeight,
    kappa: opts.kappa,
    eta: opts.eta,
    cycles: opts.cycles,
    alpha: opts.alpha,
    cmax: opts.cmax,
    max_depth_ratio: opts.maxDepthRatio,
    min_depth_ratio: opts.minDepthRatio,
    sigma_n: opts.sigmaN,
    no_site_rates: opts.noSiteRates,
    no_double_jackpots: opts.noDoubleJackpots,
    leave_one_out: opts.leaveOneOut,
  });
}

export function serializeContamOptions(opts?: ContamOptions): string | undefined {
  if (!opts) return undefined;
  return JSON.stringify({
    negative_patterns: opts.negativePatterns,
    default_rate: opts.defaultRate,
    match_fraction: opts.matchFraction,
    rate_quantile: opts.rateQuantile,
    max_negative_fraction: opts.maxNegativeFraction,
    plate_match: opts.plateMatch,
  });
}

export function serializeAnnotateOptions(opts?: AnnotateOptions): string | undefined {
  if (!opts) return undefined;
  return JSON.stringify({
    homopolymer_threshold: opts.homopolymerThreshold,
    masking: opts.masking,
    alignment_threshold: opts.alignmentThreshold,
    collapse: opts.collapse,
  });
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Twain operation aborted");
  }
}

export function normalizeDensities(
  densities?: ReadonlyMap<string, number> | Record<string, number>
): Map<string, number> {
  const map = new Map<string, number>();
  if (!densities) return map;
  if (densities instanceof Map) {
    for (const [k, v] of densities) {
      if (Number.isFinite(v) && v > 0) map.set(k, v);
    }
    return map;
  }
  for (const [k, v] of Object.entries(densities)) {
    if (Number.isFinite(v) && v > 0) map.set(k, v);
  }
  return map;
}

/** Deterministic canonical string for hashing per-sample densities (sorted by sample name). */
export function canonicalizeDensities(densities: ReadonlyMap<string, number>): string | undefined {
  if (densities.size === 0) return undefined;
  const entries = [...densities.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return entries.map(([sample, d]) => `${sample}\t${d}\n`).join("");
}
