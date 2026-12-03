import {
  fastqInputSize,
  isRemoteFastq,
  type ChemistryHint,
  type FastqInput,
  type MatchedFastqPair,
  type RemoteFastqFile,
  type SampleRole,
} from "../types";

const FASTQ_EXT = /\.(fastq|fq)(\.gz)?$/i;
const POSITIVE_PATTERNS: Array<{ re: RegExp; strain: string }> = [
  { re: /(^|[^a-z0-9])3d7([^a-z0-9]|$)/i, strain: "3D7" },
  { re: /(^|[^a-z0-9])dd2([^a-z0-9]|$)/i, strain: "Dd2" },
  { re: /(^|[^a-z0-9])hb3([^a-z0-9]|$)/i, strain: "HB3" },
  { re: /(^|[^a-z0-9])nf54([^a-z0-9]|$)/i, strain: "NF54" },
  { re: /(^|[^a-z0-9])w2([^a-z0-9]|$)/i, strain: "W2" },
  { re: /(^|[^a-z0-9])(?:\d+[km]?)?pos(?:ctrl|_?control)?([^a-z0-9]|$)/i, strain: "Positive" },
];

const NEG_TYPO_RE = /ne[ag]{2,3}tiv/i;

export function detectRoleFromName(
  sample: string,
  negativePatterns: string[] = ["neg", "blank", "water", "ntc"]
): { role: SampleRole; strain?: string } {
  const lower = sample.toLowerCase();
  if (
    negativePatterns.some((p) => p && lower.includes(p.toLowerCase())) ||
    (negativePatterns.some((p) => p.toLowerCase() === "neg") && NEG_TYPO_RE.test(lower))
  ) {
    return { role: "neg" };
  }
  for (const p of POSITIVE_PATTERNS) {
    if (p.re.test(sample)) {
      return { role: "pos", strain: p.strain };
    }
  }
  return { role: "sample" };
}

/**
 * Extracts `(sampleId, mate)` from an Illumina or generic paired-end FASTQ filename.
 * Matches patterns like:
 * - `SampleA_S1_L001_R1_001.fastq.gz` -> `SampleA_S1_L001`, 1
 * - `Zanz_1016151583_1A_R2.fastq.gz`  -> `Zanz_1016151583_1A`, 2
 * - `sample_1.fq.gz` / `sample_2.fq.gz`
 */
export function parseFastqName(fileName: string): { sample: string; mate: 1 | 2 } | null {
  if (!FASTQ_EXT.test(fileName)) return null;
  const stem = fileName.replace(FASTQ_EXT, "");

  // Standard Illumina `_R1_001` or `_R1` / `.R1`
  const rMatch = stem.match(/^(.+?)[._-]R([12])(?:[._-]001)?$/i);
  if (rMatch) {
    return { sample: rMatch[1]!, mate: rMatch[2] === "1" ? 1 : 2 };
  }
  // Fallback `_1` / `_2`
  const nMatch = stem.match(/^(.+?)[._-]([12])$/);
  if (nMatch) {
    return { sample: nMatch[1]!, mate: nMatch[2] === "1" ? 1 : 2 };
  }
  return null;
}

/** A remote descriptor's provider-supplied chemistry hint (local files have none). */
function chemistryHintOf(input: FastqInput): ChemistryHint | undefined {
  return isRemoteFastq(input) ? input.chemistryHint : undefined;
}

export interface FastqMatchResult {
  pairs: MatchedFastqPair[];
  orphans: string[];
  ignored: string[];
  totalBytes: number;
  negCount: number;
  posCount: number;
}

export function matchFastqInputs(
  files: readonly FastqInput[],
  negativePatterns: string[] = ["neg", "blank", "water", "ntc"]
): FastqMatchResult {
  const bySample = new Map<string, { r1?: FastqInput; r2?: FastqInput }>();
  const ignored: string[] = [];

  for (const file of files) {
    const parsed = parseFastqName(file.name);
    if (!parsed) {
      if (FASTQ_EXT.test(file.name)) {
        ignored.push(file.name);
      }
      continue;
    }
    const slot = bySample.get(parsed.sample) ?? {};
    if (parsed.mate === 1) slot.r1 = file;
    else slot.r2 = file;
    bySample.set(parsed.sample, slot);
  }

  const pairs: MatchedFastqPair[] = [];
  const orphans: string[] = [];
  let totalBytes = 0;
  let negCount = 0;
  let posCount = 0;

  for (const [sample, slot] of [...bySample.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (slot.r1 && slot.r2) {
      const det = detectRoleFromName(sample, negativePatterns);
      if (det.role === "neg") negCount += 1;
      if (det.role === "pos") posCount += 1;
      const bytes = fastqInputSize(slot.r1) + fastqInputSize(slot.r2);
      totalBytes += bytes;
      const pair: MatchedFastqPair = {
        sample,
        r1: slot.r1,
        r2: slot.r2,
        totalBytes: bytes,
        detectedRole: det.role,
        detectedStrain: det.strain,
      };
      const chemistryHint = chemistryHintOf(slot.r1) ?? chemistryHintOf(slot.r2);
      if (chemistryHint) pair.chemistryHint = chemistryHint;
      pairs.push(pair);
    } else {
      orphans.push((slot.r1 ?? slot.r2)!.name);
    }
  }

  return { pairs, orphans, ignored, totalBytes, negCount, posCount };
}

export function matchFastqFiles(
  files: File[],
  negativePatterns: string[] = ["neg", "blank", "water", "ntc"]
): FastqMatchResult {
  return matchFastqInputs(files, negativePatterns);
}

/** Pairs remote FASTQ descriptors of any provider kind by file name. */
export function matchRemoteFastqFiles(
  files: RemoteFastqFile[],
  negativePatterns: string[] = ["neg", "blank", "water", "ntc"]
): FastqMatchResult {
  return matchFastqInputs(files, negativePatterns);
}
