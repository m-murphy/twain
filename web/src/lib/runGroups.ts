/**
 * Pre-flight split-by-run grouping of staged pairs from probed FASTQ metadata. Pairs group by the
 * canonical `<instrument>:<run>:<flowcell>` sequencing run from their headers; archive reads whose
 * headers were normalised away (`@SRR….1 1/1`) group by the archive's instrument model instead.
 */
import { isRemoteFastq, type ChemistryMode, type FastqMeta, type MatchedFastqPair } from "../types";
import { INSTRUMENT_MODEL_ATTRIBUTE } from "./ena/endpoints";

export type RunGroupKind = "run" | "instrument" | "unknown";

export interface RunGroup {
  key: string;
  kind: RunGroupKind;
  label: string;
  flowcell: string | null;
  pairs: MatchedFastqPair[];
  platforms: Set<string>;
  twoColourCount: number;
  fourColourCount: number;
}

const UNKNOWN_KEY = "__unknown__";

function archiveInstrumentModel(pair: MatchedFastqPair): string | null {
  if (!isRemoteFastq(pair.r1)) return null;
  const model = pair.r1.sourceAttributes?.[INSTRUMENT_MODEL_ATTRIBUTE]?.trim();
  return model ? model : null;
}

function groupIdentity(pair: MatchedFastqPair, m: FastqMeta | undefined): Pick<RunGroup, "key" | "kind" | "label"> {
  if (m?.sequencing_run) return { key: m.sequencing_run, kind: "run", label: m.sequencing_run };
  const model = archiveInstrumentModel(pair);
  if (model) return { key: `instrument:${model}`, kind: "instrument", label: model };
  return { key: UNKNOWN_KEY, kind: "unknown", label: "Unidentified run" };
}

/** Whether a pair will demux as 2-colour: an explicit run chemistry, else its archive hint, else its headers. */
function demuxesTwoColour(pair: MatchedFastqPair, m: FastqMeta | undefined, runChemistry: ChemistryMode): boolean {
  if (runChemistry !== "auto") return runChemistry === "2colour";
  return pair.chemistryHint ? pair.chemistryHint === "2colour" : Boolean(m?.nextseq_used);
}

/**
 * Groups pairs, largest group first. Pairs without probed metadata still group by instrument model.
 * `chemistry` is the run option; when it isn't `auto` it decides every pair's chemistry count.
 */
export function groupPairsByRun(
  pairs: readonly MatchedFastqPair[],
  probedMeta: Readonly<Record<string, FastqMeta | undefined>>,
  { chemistry = "auto" }: { chemistry?: ChemistryMode } = {}
): RunGroup[] {
  const byKey = new Map<string, RunGroup>();
  for (const pair of pairs) {
    const m = probedMeta[pair.sample];
    const id = groupIdentity(pair, m);
    let g = byKey.get(id.key);
    if (!g) {
      g = {
        ...id,
        flowcell: m?.flowcell_id ?? null,
        pairs: [],
        platforms: new Set(),
        twoColourCount: 0,
        fourColourCount: 0,
      };
      byKey.set(id.key, g);
    }
    g.pairs.push(pair);
    if (m?.platform) g.platforms.add(m.platform);
    if (demuxesTwoColour(pair, m, chemistry)) g.twoColourCount += 1;
    else g.fourColourCount += 1;
  }
  return [...byKey.values()].sort((a, b) => b.pairs.length - a.pairs.length);
}

/** Run name for one group of a split submission. `index` is the group's position in the split. */
export function splitRunName(group: RunGroup, index: number, baseRunName: string): string {
  const base = baseRunName.trim() || "RUN";
  switch (group.kind) {
    case "run":
      return group.key.replace(/:/g, "_");
    case "instrument":
      return `${base}_${group.label.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "")}`;
    case "unknown":
      return `${base}_other_${index + 1}`;
    default: {
      const _exhaustive: never = group.kind;
      return _exhaustive;
    }
  }
}
