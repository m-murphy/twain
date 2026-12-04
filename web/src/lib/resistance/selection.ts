/**
 * Resistance inspector selection (`rsel` URL param):
 * `marker:gene:pos[:allele]`, `cell:SAMPLE|gene:pos`, `sample:SAMPLE`, `hap:<window or profile id>`,
 * `control:SAMPLE`, `novel:gene:pos:aa`.
 */
export type ResSelection =
  | { kind: "marker"; gene: string; aaPosition: number; allele: string | null }
  | { kind: "cell"; sample: string; gene: string; aaPosition: number }
  | { kind: "sample"; sample: string }
  | { kind: "hap"; id: string }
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
    case "hap":
      return { kind: "hap", id: rest };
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
      return `hap:${sel.id}`;
    case "control":
      return `control:${sel.sample}`;
    case "novel":
      return `novel:${sel.gene}:${sel.aaPosition}:${sel.aa}`;
  }
}
