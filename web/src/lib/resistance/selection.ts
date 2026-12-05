/**
 * Resistance inspector selection (`rsel` URL param):
 * `marker:gene:pos[:allele]`, `cell:SAMPLE|gene:pos`, `sample:SAMPLE`, `hap:<window or profile id>[|<focus>]`,
 * `control:SAMPLE`, `novel:gene:pos:aa`.
 *
 * A `hap` focus names a haplotype within the window (`hap:crt_72_76|CVIET`) or a sample within the
 * profile (`hap:k13_who_validated_any|AG-07-016`).
 */
export type ResSelection =
  | { kind: "marker"; gene: string; aaPosition: number; allele: string | null }
  | { kind: "cell"; sample: string; gene: string; aaPosition: number }
  | { kind: "sample"; sample: string }
  | { kind: "hap"; id: string; focus?: string | null }
  | { kind: "control"; sample: string }
  | { kind: "novel"; gene: string; aaPosition: number; aa: string };

function parseMarker(rest: string): { gene: string; aaPosition: number; allele: string | null } | null {
  const [gene, pos, allele, ...extra] = rest.split(":");
  if (!gene || !pos || extra.length > 0 || !/^\d+$/.test(pos)) return null;
  return { gene, aaPosition: Number(pos), allele: allele || null };
}

export function parseResSelection(raw: string | null | undefined): ResSelection | null {
  if (!raw) return null;
  const i = raw.indexOf(":");
  if (i < 0) return null;
  const kind = raw.slice(0, i);
  const rest = raw.slice(i + 1);
  if (!rest) return null;
  switch (kind) {
    case "marker": {
      const m = parseMarker(rest);
      return m ? { kind: "marker", ...m } : null;
    }
    case "cell": {
      const bar = rest.lastIndexOf("|");
      if (bar <= 0) return null;
      const m = parseMarker(rest.slice(bar + 1));
      return m && m.allele === null ? { kind: "cell", sample: rest.slice(0, bar), gene: m.gene, aaPosition: m.aaPosition } : null;
    }
    case "sample":
      return { kind: "sample", sample: rest };
    case "hap": {
      const bar = rest.indexOf("|");
      if (bar < 0) return { kind: "hap", id: rest };
      const id = rest.slice(0, bar);
      if (!id) return null;
      return { kind: "hap", id, focus: rest.slice(bar + 1) || null };
    }
    case "control":
      return { kind: "control", sample: rest };
    case "novel": {
      const m = parseMarker(rest);
      return m && m.allele ? { kind: "novel", gene: m.gene, aaPosition: m.aaPosition, aa: m.allele } : null;
    }
    default:
      return null;
  }
}

export function formatResSelection(sel: ResSelection): string {
  switch (sel.kind) {
    case "marker":
      return `marker:${sel.gene}:${sel.aaPosition}${sel.allele ? `:${sel.allele}` : ""}`;
    case "cell":
      return `cell:${sel.sample}|${sel.gene}:${sel.aaPosition}`;
    case "sample":
      return `sample:${sel.sample}`;
    case "hap":
      return `hap:${sel.id}${sel.focus ? `|${sel.focus}` : ""}`;
    case "control":
      return `control:${sel.sample}`;
    case "novel":
      return `novel:${sel.gene}:${sel.aaPosition}:${sel.aa}`;
  }
}

/**
 * Canonical identity of a selection for list matching: `marker:gene:pos` (allele dropped) and
 * `hap:id` (focus dropped). Other kinds (and unparseable strings) keep their exact form.
 */
function selectionBase(raw: string): string {
  const sel = parseResSelection(raw);
  if (sel?.kind === "marker") return `marker:${sel.gene}:${sel.aaPosition}`;
  if (sel?.kind === "hap") return `hap:${sel.id}`;
  return raw;
}

/**
 * `true` when two `rsel` strings point at the same row: an exact match, `marker:gene:pos` vs
 * `marker:gene:pos:allele` (either direction), or `hap:id` vs `hap:id|focus`. Two different alleles
 * (or two different focuses) at the same base do not match.
 */
export function resSelectionsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const ba = selectionBase(a);
  const bb = selectionBase(b);
  if (ba !== bb) return false;
  // Same base: matches only when one side is the bare base.
  return a === ba || b === bb;
}

/** Index of `sel` in `list` (exact match first, then `resSelectionsMatch`), or `-1`. */
export function findSelectionIndex(list: readonly string[], sel: string | null | undefined): number {
  if (!sel) return -1;
  const exact = list.indexOf(sel);
  if (exact >= 0) return exact;
  return list.findIndex((x) => resSelectionsMatch(x, sel));
}
