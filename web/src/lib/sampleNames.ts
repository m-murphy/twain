/**
 * Computes compact, collision-free display names for a run's samples by stripping
 * shared leading batch/date/project metadata tokens (e.g. `SiteA_MH_07_Run1_2025-01-15_`)
 * while preserving the distinguishing sample identifier and pool/control suffix.
 */
export interface SampleDisplayMap {
  /** Maps full sample ID -> compact display name (guaranteed unique within the run). */
  byFull: Map<string, string>;
  /** Human-readable summary of stripped leading prefix(es), or null if no stripping occurred. */
  strippedSummary: string | null;
}

export function buildSampleDisplayMap(samples: readonly string[]): SampleDisplayMap {
  const byFull = new Map<string, string>();
  if (samples.length < 3) {
    for (const s of samples) byFull.set(s, s);
    return { byFull, strippedSummary: null };
  }

  // Pick dominant delimiter (`_` vs `-`)
  const underscoreHits = samples.filter((s) => s.includes("_")).length;
  const dashHits = samples.filter((s) => s.includes("-")).length;
  const delim = underscoreHits >= samples.length * 0.7 ? "_" : dashHits >= samples.length * 0.7 ? "-" : null;

  if (!delim) {
    for (const s of samples) byFull.set(s, s);
    return { byFull, strippedSummary: null };
  }

  const split = samples.map((s) => s.split(delim));
  const maxCard = Math.min(4, Math.max(1, Math.floor(samples.length * 0.15)));
  const minPresence = Math.ceil(samples.length * 0.8);

  let stripCount = 0;
  const prefixTokens: string[][] = [];

  for (let i = 0; i < 8; i++) {
    const present = split.filter((parts) => parts.length >= i + 2);
    if (present.length < minPresence) break;
    const distinct = new Set(present.map((parts) => parts[i]!));
    if (distinct.size <= maxCard) {
      stripCount = i + 1;
      prefixTokens.push([...distinct].sort());
    } else {
      break;
    }
  }

  // Only strip if it actually saves meaningful space (at least 6 chars on median sample)
  if (stripCount === 0) {
    for (const s of samples) byFull.set(s, s);
    return { byFull, strippedSummary: null };
  }

  const candidates = samples.map((full, idx) => {
    const parts = split[idx]!;
    if (parts.length <= stripCount) return full;
    const short = parts.slice(stripCount).join(delim);
    return short.length >= 2 ? short : full;
  });

  const savedChars = samples.map((full, idx) => full.length - candidates[idx]!.length);
  savedChars.sort((a, b) => a - b);
  const medianSaved = savedChars[Math.floor(savedChars.length / 2)] ?? 0;
  if (medianSaved < 6) {
    for (const s of samples) byFull.set(s, s);
    return { byFull, strippedSummary: null };
  }

  // Resolve any collisions by prepending the differing batch token(s) or falling back to full ID
  const counts = new Map<string, number[]>();
  candidates.forEach((short, idx) => {
    const list = counts.get(short);
    if (list) list.push(idx);
    else counts.set(short, [idx]);
  });

  const resolved = [...candidates];
  for (const [, indices] of counts) {
    if (indices.length <= 1) continue;
    // Find first varying stripped token index among the colliding group
    let diffToken = -1;
    for (let t = stripCount - 1; t >= 0; t--) {
      const vals = new Set(indices.map((i) => split[i]![t] ?? ""));
      if (vals.size === indices.length) {
        diffToken = t;
        break;
      }
    }
    for (const i of indices) {
      if (diffToken >= 0 && split[i]![diffToken]) {
        resolved[i] = `${split[i]![diffToken]}${delim}${candidates[i]}`;
      } else {
        resolved[i] = samples[i]!;
      }
    }
  }

  // Final uniqueness safety pass
  const seen = new Set<string>();
  for (let i = 0; i < samples.length; i++) {
    let val = resolved[i]!;
    if (seen.has(val)) val = samples[i]!;
    seen.add(val);
    byFull.set(samples[i]!, val);
  }

  const summary =
    prefixTokens
      .map((vals) => (vals.length === 1 ? vals[0]! : `{${vals.slice(0, 2).join("|")}${vals.length > 2 ? "|…" : ""}}`))
      .join(delim) + delim;

  return { byFull, strippedSummary: summary };
}

export function shortSampleName(map: SampleDisplayMap | undefined, full: string): string {
  return map?.byFull.get(full) ?? full;
}
