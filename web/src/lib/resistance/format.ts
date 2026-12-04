/** Display helpers shared by the Resistance views. */

/** `0.412 → "41.2%"`, `null → "—"`. Whole numbers drop the decimal. */
export function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const p = v * 100;
  return `${Number.isInteger(Math.round(p * 10) / 10) ? Math.round(p) : p.toFixed(1)}%`;
}

/** Wilson interval as `[33.4–49.5]` (percent, no sign). */
export function fmtCi(ci: readonly [number, number] | null | undefined): string {
  if (!ci) return "";
  const f = (x: number) => {
    const p = x * 100;
    return Number.isInteger(Math.round(p * 10) / 10) ? String(Math.round(p)) : p.toFixed(1);
  };
  return `[${f(ci[0])}–${f(ci[1])}]`;
}

export function fmtWsaf(v: number | null | undefined): string {
  return v === null || v === undefined || !Number.isFinite(v) ? "—" : v.toFixed(2);
}

export const NAIVE_FREQ_NOTE = "Naive. Not adjusted for COI or parasite density. Not a modelled population allele frequency.";
