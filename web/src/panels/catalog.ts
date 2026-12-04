import { EMBEDDED_CDS_TSV, EMBEDDED_MARKERS_TSV, EMBEDDED_POOLS } from "./embeddedData";
import type { CustomPanelRecord, PanelSelection } from "../types";

export interface PoolInfo {
  id: string;
  group: "MADHatTeR" | "PfPHAST" | "Other";
  name: string;
  description: string;
  targets: number;
}

export interface PanelPreset {
  id: string;
  label: string;
  shortLabel: string;
  description: string;
  pools: string[];
}

export const POOL_CATALOG: PoolInfo[] = [
  { id: "D1.1", group: "MADHatTeR", name: "D1.1 (Diversity)", description: "165 high-diversity targets + 5 Plasmodium species LDH loci", targets: 170 },
  { id: "R1.2", group: "MADHatTeR", name: "R1.2 (Resistance 1)", description: "47 drug/diagnostic resistance & species targets (reduced dimer)", targets: 47 },
  { id: "R2.1", group: "MADHatTeR", name: "R2.1 (Resistance 2)", description: "31 complementary resistance codons (mPCR 2)", targets: 31 },
  { id: "R1.1", group: "MADHatTeR", name: "R1.1 (Legacy Res 1)", description: "82 legacy resistance & immune targets", targets: 82 },
  { id: "M1.1", group: "PfPHAST", name: "M1.1", description: "41 minimal resistance, csp, species & TES targets", targets: 41 },
  { id: "M2.1", group: "PfPHAST", name: "M2.1", description: "15 complementary PfPHAST codons", targets: 15 },
  { id: "M1.addon", group: "PfPHAST", name: "M1.addon", description: "4 non-Pf mitochondrial cytb sensitivity targets", targets: 4 },
  { id: "v1", group: "Other", name: "MADHatTeR v1", description: "Version 1 MADHatTeR panel", targets: 100 },
  { id: "v2", group: "Other", name: "MADHatTeR v2", description: "Version 2 MADHatTeR panel", targets: 204 },
  { id: "AMPLseq", group: "Other", name: "AMPLseq", description: "129-locus diversity, resistance & P. vivax panel", targets: 129 },
  { id: "spotmalaria_grc1", group: "Other", name: "SpotMalaria GRC1", description: "SpotMalaria SNP barcode & resistance pool 1", targets: 68 },
  { id: "spotmalaria_grc2", group: "Other", name: "SpotMalaria GRC2", description: "SpotMalaria SNP barcode & resistance pool 2", targets: 66 },
  { id: "spotmalaria_spec", group: "Other", name: "SpotMalaria Spec", description: "SpotMalaria species identification targets", targets: 2 },
  { id: "4cast", group: "Other", name: "4CAST", description: "4 polymorphic antigenic loci (CSP, AMA1, SERA2, TRAP)", targets: 4 },
  { id: "ama1", group: "Other", name: "AMA1", description: "Single-target AMA1 diversity amplicon", targets: 1 },
];

export const PANEL_PRESETS: PanelPreset[] = [
  {
    id: "preset:d1.1+r1.2",
    label: "MADHatTeR D1.1 + R1.2",
    shortLabel: "D1.1 + R1.2",
    description: "Recommended mPCR 1 (diversity + resistance, 3 shared LDH deduplicated)",
    pools: ["D1.1", "R1.2"],
  },
  {
    id: "preset:d1.1+r1.2+r2.1",
    label: "MADHatTeR D1.1 + R1.2 + R2.1",
    shortLabel: "D1.1 + R1.2 + R2.1",
    description: "Full pooled MADHatTeR (mPCR 1 + mPCR 2)",
    pools: ["D1.1", "R1.2", "R2.1"],
  },
  {
    id: "preset:d1.1",
    label: "MADHatTeR D1.1",
    shortLabel: "D1.1",
    description: "Diversity pool only (165 diversity + 5 LDH)",
    pools: ["D1.1"],
  },
  {
    id: "preset:r2.1",
    label: "MADHatTeR R2.1",
    shortLabel: "R2.1",
    description: "Complementary resistance pool (mPCR 2)",
    pools: ["R2.1"],
  },
  {
    id: "preset:r1.2",
    label: "MADHatTeR R1.2",
    shortLabel: "R1.2",
    description: "Resistance pool 1 only",
    pools: ["R1.2"],
  },
  {
    id: "preset:m1.1+addon",
    label: "PfPHAST M1.1 + M1.addon",
    shortLabel: "PfPHAST M1.1 + addon",
    description: "Minimal TES & resistance + non-Pf cytb targets",
    pools: ["M1.1", "M1.addon"],
  },
  {
    id: "preset:m1.1+m2.1+addon",
    label: "PfPHAST Full (M1.1 + M2.1 + addon)",
    shortLabel: "PfPHAST Full",
    description: "All three PfPHAST pools combined",
    pools: ["M1.1", "M2.1", "M1.addon"],
  },
  {
    id: "preset:amplseq",
    label: "AMPLseq",
    shortLabel: "AMPLseq",
    description: "129-locus panel",
    pools: ["AMPLseq"],
  },
  {
    id: "preset:spotmalaria",
    label: "SpotMalaria (GRC1 + GRC2 + Spec)",
    shortLabel: "SpotMalaria",
    description: "All three SpotMalaria pools",
    pools: ["spotmalaria_grc1", "spotmalaria_grc2", "spotmalaria_spec"],
  },
];

export interface MergedPanelPayload {
  ampliconInfo: string;
  referenceFasta: string;
  /** Pre-computed TRF tandem-repeat mask FASTA (only loci with masked 'N' bases), if any. */
  trfMaskFasta?: string;
  /** Drug-resistance marker coordinates (`principal_resistance_marker_info_table.tsv`), if available. */
  markersTsv?: string;
  /** PlasmoDB 3D7 CDS exon coordinates (`cds.tsv`) for novel mutation scanning & exon-aware frameshifts. */
  cdsTsv?: string;
  targetCount: number;
  duplicateCount: number;
  locusToPool: Record<string, string>;
  selection: PanelSelection;
}

function parseFastaEntries(fasta: string): Array<{ id: string; header: string; seq: string }> {
  const entries: Array<{ id: string; header: string; seq: string }> = [];
  let curHeader = "";
  let curSeq: string[] = [];
  for (const raw of fasta.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith(">")) {
      if (curHeader) {
        const id = curHeader.slice(1).split(/\s+/)[0] ?? "";
        entries.push({ id, header: curHeader, seq: curSeq.join("") });
      }
      curHeader = line;
      curSeq = [];
    } else {
      curSeq.push(line);
    }
  }
  if (curHeader) {
    const id = curHeader.slice(1).split(/\s+/)[0] ?? "";
    entries.push({ id, header: curHeader, seq: curSeq.join("") });
  }
  return entries;
}

/**
 * Ensures an `amplicon_info.tsv` has a `pool` column (required by `twain`), and returns
 * the parsed locus->pool mapping and target count.
 */
export function normalizeCustomAmpliconInfo(
  ampliconInfo: string,
  defaultPool = "custom"
): { tsv: string; targetCount: number; locusToPool: Record<string, string> } {
  const lines = ampliconInfo.trim().split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    throw new Error("amplicon_info.tsv must have a header row and at least one amplicon row");
  }
  const headerCols = lines[0]!.split("\t").map((c) => c.trim());
  const targetIdx = headerCols.findIndex((c) => c === "target_name" || c === "amplicon" || c === "locus");
  const poolIdx = headerCols.findIndex((c) => c === "pool");
  const hasPool = poolIdx >= 0;

  const outLines: string[] = [hasPool ? lines[0]! : `${lines[0]!}\tpool`];
  const locusToPool: Record<string, string> = {};
  const seen = new Set<string>();

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i]!.split("\t");
    const locus = (cols[targetIdx >= 0 ? targetIdx : 0] ?? "").trim();
    if (!locus || seen.has(locus)) continue;
    seen.add(locus);
    const pool = hasPool ? (cols[poolIdx] ?? defaultPool).trim() || defaultPool : defaultPool;
    locusToPool[locus] = pool;
    outLines.push(hasPool ? lines[i]! : `${lines[i]!}\t${defaultPool}`);
  }
  return {
    tsv: outLines.join("\n") + "\n",
    targetCount: seen.size,
    locusToPool,
  };
}

/**
 * Merges one or more embedded pools into a single deduplicated `amplicon_info.tsv` + `reference.fasta`.
 * Shared targets (e.g., the 3 non-falciparum LDH loci present in both D1.1 and R1.2) are merged by
 * `target_name` so `twain` never emits duplicate primer sinks.
 */
export function buildEmbeddedPanel(
  poolIds: string[],
  id: string,
  label: string
): MergedPanelPayload {
  if (poolIds.length === 0) {
    throw new Error("Select at least one panel pool");
  }

  let canonicalHeader: string[] | null = null;
  let targetIdx = 0;
  const rowsByTarget = new Map<string, { cols: string[]; pools: string[] }>();
  const fastaByTarget = new Map<string, { header: string; seq: string }>();
  const trfByTarget = new Map<string, { header: string; seq: string }>();
  let duplicateCount = 0;

  for (const poolId of poolIds) {
    const raw = EMBEDDED_POOLS[poolId];
    if (!raw) throw new Error(`Unknown embedded pool: ${poolId}`);

    const lines = raw.ampliconInfo.trim().split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) continue;
    const hdr = lines[0]!.split("\t").map((c) => c.trim());
    const poolColIdx = hdr.indexOf("pool");
    const cleanHdr = poolColIdx >= 0 ? hdr.filter((_, i) => i !== poolColIdx) : hdr;
    if (!canonicalHeader) {
      canonicalHeader = cleanHdr;
      targetIdx = Math.max(0, cleanHdr.indexOf("target_name"));
    }

    for (let i = 1; i < lines.length; i++) {
      const rawCols = lines[i]!.split("\t");
      const cols = poolColIdx >= 0 ? rawCols.filter((_, idx) => idx !== poolColIdx) : rawCols;
      const target = (cols[targetIdx] ?? "").trim();
      if (!target) continue;
      const existing = rowsByTarget.get(target);
      if (existing) {
        duplicateCount += 1;
        if (!existing.pools.includes(poolId)) existing.pools.push(poolId);
      } else {
        rowsByTarget.set(target, { cols, pools: [poolId] });
      }
    }

    for (const entry of parseFastaEntries(raw.referenceFasta)) {
      if (entry.id && !fastaByTarget.has(entry.id)) {
        fastaByTarget.set(entry.id, { header: entry.header, seq: entry.seq });
      }
    }

    if (raw.trfMaskFasta) {
      for (const entry of parseFastaEntries(raw.trfMaskFasta)) {
        if (entry.id && !trfByTarget.has(entry.id)) {
          trfByTarget.set(entry.id, { header: entry.header, seq: entry.seq });
        }
      }
    }
  }

  const outHeader = [...(canonicalHeader ?? ["target_name", "fwd_primer", "rev_primer"]), "pool"];
  const ampLines = [outHeader.join("\t")];
  const locusToPool: Record<string, string> = {};

  for (const [target, row] of rowsByTarget) {
    const poolTag = row.pools.join("+");
    locusToPool[target] = poolTag;
    ampLines.push([...row.cols, poolTag].join("\t"));
  }

  const fastaLines: string[] = [];
  for (const entry of fastaByTarget.values()) {
    fastaLines.push(entry.header, entry.seq);
  }

  const trfLines: string[] = [];
  for (const entry of trfByTarget.values()) {
    trfLines.push(entry.header, entry.seq);
  }

  return {
    ampliconInfo: ampLines.join("\n") + "\n",
    referenceFasta: fastaLines.join("\n") + "\n",
    trfMaskFasta: trfLines.length > 0 ? trfLines.join("\n") + "\n" : undefined,
    markersTsv: EMBEDDED_MARKERS_TSV || undefined,
    cdsTsv: EMBEDDED_CDS_TSV || undefined,
    targetCount: rowsByTarget.size,
    duplicateCount,
    locusToPool,
    selection: {
      id,
      label,
      pools: [...poolIds],
      targetCount: rowsByTarget.size,
      isCustom: false,
    },
  };
}

export function resolvePresetPanel(presetId: string): MergedPanelPayload {
  const preset = PANEL_PRESETS.find((p) => p.id === presetId) ?? PANEL_PRESETS[0]!;
  return buildEmbeddedPanel(preset.pools, preset.id, preset.label);
}

export function buildCustomPanelPayload(panel: CustomPanelRecord): MergedPanelPayload {
  const norm = normalizeCustomAmpliconInfo(panel.ampliconInfo, panel.name);
  return {
    ampliconInfo: norm.tsv,
    referenceFasta: panel.referenceFasta,
    targetCount: norm.targetCount,
    duplicateCount: 0,
    locusToPool: norm.locusToPool,
    selection: {
      id: panel.id,
      label: panel.name,
      pools: [panel.name],
      targetCount: norm.targetCount,
      isCustom: true,
    },
  };
}
