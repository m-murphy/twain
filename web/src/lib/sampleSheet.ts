import type { SampleMeta, SampleRole } from "../types";

export function normalizeWell(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const m = raw.trim().toUpperCase().match(/^([A-H])0?([1-9]|1[0-2])$/);
  if (!m) return undefined;
  return `${m[1]}${Number(m[2])}`;
}

function parseRole(raw: string | undefined): { role?: SampleRole; strain?: string } {
  if (!raw) return {};
  const v = raw.trim();
  const low = v.toLowerCase();
  if (!low || low === "sample" || low === "clinical" || low === "field") {
    return { role: "sample" };
  }
  if (["neg", "negative", "ntc", "blank", "water", "neg_ctrl"].includes(low)) {
    return { role: "neg" };
  }
  if (["pos", "positive", "pos_ctrl", "control"].includes(low)) {
    return { role: "pos" };
  }
  if (/(3d7|dd2|hb3|nf54|w2)/i.test(v)) {
    return { role: "pos", strain: v };
  }
  return {};
}

function splitRow(line: string, delim: string): string[] {
  if (delim === "\t") return line.split("\t").map((s) => s.trim());
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === delim && !inQuotes) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

export interface ParsedSampleSheet {
  metaBySample: Record<string, SampleMeta>;
  matchedCount: number;
  hasWells: boolean;
  hasDensities: boolean;
  plates: string[];
}

/**
 * Forgiving sample-sheet / plate-map / density TSV or CSV parser.
 * Accepts:
 * - Multi-column TSV/CSV with `sample` + optional `well`, `plate`, `role`/`control`, `density`
 * - `twain`'s existing headerless or headed 2-column `sample\tdensity` TSV
 */
export function parseSampleSheet(
  text: string,
  knownSamples?: string[]
): ParsedSampleSheet {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));

  if (lines.length === 0) {
    return { metaBySample: {}, matchedCount: 0, hasWells: false, hasDensities: false, plates: [] };
  }

  const delim = lines[0]!.includes("\t") ? "\t" : ",";
  const firstCols = splitRow(lines[0]!, delim).map((c) => c.toLowerCase().replace(/[^a-z0-9_]/g, ""));

  const sampleNames = new Set(["sample", "sampleid", "sample_id", "name", "id"]);
  const wellNames = new Set(["well", "wellid", "well_id", "position", "pos"]);
  const plateNames = new Set(["plate", "plateid", "plate_id"]);
  const roleNames = new Set(["role", "control", "type", "sampletype", "sample_type", "strain"]);
  const densityNames = new Set(["density", "parasitemia", "qpcr", "copies", "genomes"]);

  let hasHeader = firstCols.some(
    (c) => sampleNames.has(c) || wellNames.has(c) || densityNames.has(c) || roleNames.has(c)
  );

  let iSample = firstCols.findIndex((c) => sampleNames.has(c));
  let iWell = firstCols.findIndex((c) => wellNames.has(c));
  let iPlate = firstCols.findIndex((c) => plateNames.has(c));
  let iRole = firstCols.findIndex((c) => roleNames.has(c));
  let iDensity = firstCols.findIndex((c) => densityNames.has(c));

  if (!hasHeader) {
    // Check if headerless 2-column `sample\tdensity`
    iSample = 0;
    const secondNum = Number(splitRow(lines[0]!, delim)[1]);
    if (Number.isFinite(secondNum)) {
      iDensity = 1;
    } else if (normalizeWell(splitRow(lines[0]!, delim)[1])) {
      iWell = 1;
    }
  } else if (iSample < 0) {
    iSample = 0;
  }

  // Build fuzzy matcher from known FASTQ sample IDs
  const exactMap = new Map<string, string>();
  const prefixList: Array<{ norm: string; canonical: string }> = [];
  if (knownSamples) {
    for (const s of knownSamples) {
      exactMap.set(s, s);
      exactMap.set(s.toLowerCase(), s);
      const stripped = s.replace(/_S\d+(_L\d+)?$/i, "").toLowerCase();
      prefixList.push({ norm: stripped, canonical: s });
    }
  }

  const resolveSample = (raw: string): string => {
    if (!knownSamples || knownSamples.length === 0) return raw;
    const hit = exactMap.get(raw) ?? exactMap.get(raw.toLowerCase());
    if (hit) return hit;
    const clean = raw.replace(/\.(fastq|fq)(\.gz)?$/i, "").replace(/_R[12](_001)?$/i, "").toLowerCase();
    const hit2 = exactMap.get(clean);
    if (hit2) return hit2;
    const pref = prefixList.find((p) => p.norm === clean || p.canonical.toLowerCase().startsWith(clean + "_"));
    return pref ? pref.canonical : raw;
  };

  const metaBySample: Record<string, SampleMeta> = {};
  const plateSet = new Set<string>();
  let hasWells = false;
  let hasDensities = false;
  let matchedCount = 0;
  const knownSet = knownSamples ? new Set(knownSamples) : null;

  for (let i = hasHeader ? 1 : 0; i < lines.length; i++) {
    const cols = splitRow(lines[i]!, delim);
    const rawSample = cols[iSample]?.trim();
    if (!rawSample) continue;
    const canonical = resolveSample(rawSample);

    const well = iWell >= 0 ? normalizeWell(cols[iWell]) : undefined;
    const plateRaw = iPlate >= 0 ? cols[iPlate]?.trim() : undefined;
    const plate = well ? plateRaw || "Plate 1" : plateRaw || undefined;
    const parsedRole = iRole >= 0 ? parseRole(cols[iRole]) : {};
    const dRaw = iDensity >= 0 ? Number(cols[iDensity]) : NaN;
    const density = Number.isFinite(dRaw) && dRaw > 0 ? dRaw : undefined;

    if (well) {
      hasWells = true;
      if (plate) plateSet.add(plate);
    }
    if (density !== undefined) hasDensities = true;
    if (!knownSet || knownSet.has(canonical)) matchedCount += 1;

    metaBySample[canonical] = {
      sample: canonical,
      well,
      plate,
      role: parsedRole.role,
      strain: parsedRole.strain,
      density,
    };
  }

  return {
    metaBySample,
    matchedCount,
    hasWells,
    hasDensities,
    plates: [...plateSet],
  };
}

/**
 * Generates a pre-filled TSV template populated with the matched FASTQ sample IDs
 * so users can paste wells, control roles, or qPCR densities in Excel and drop it right back.
 */
export function buildSampleSheetTemplate(
  samples: Array<{ sample: string; detectedRole?: SampleRole; detectedStrain?: string }>
): string {
  const rows = ["sample\tplate\twell\trole\tdensity"];
  for (const s of samples) {
    const role = s.detectedStrain || (s.detectedRole && s.detectedRole !== "sample" ? s.detectedRole : "");
    rows.push(`${s.sample}\tPlate 1\t\t${role}\t`);
  }
  return rows.join("\n") + "\n";
}
