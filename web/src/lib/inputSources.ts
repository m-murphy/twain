/**
 * Input-source provenance: where each sample's FASTQs came from, recorded on the run and passed to
 * the WASM `provenance.json` builder. Records are secret-free by construction, and the redaction
 * guard here refuses anything that looks like a signed URL or a token.
 */
import type { MateVerification } from "./remote/fetchPlan";
import { containsSecret } from "./secrets";
import type { InputSourceLink } from "./remote/resolver";
import type { ResolverRegistry } from "./remote/resolverRegistry";
import {
  isRemoteFastq,
  REMOTE_FASTQ_KINDS,
  type FastqInput,
  type InputProvider,
  type InputSourceMate,
  type InputSourceRecord,
} from "../types";
import type { LocalFileFingerprint, ResumablePair } from "./runCheckpoint";

/** A worker's per-mate demux verification result. */
export type MateResult = MateVerification & { mate: 1 | 2 };

const INPUT_PROVIDERS: ReadonlySet<string> = new Set<InputProvider>(["local", ...REMOTE_FASTQ_KINDS]);

/** Throws if a record's `uri`, names or attribute values carry a credential or signed URL. */
export function assertInputSourceSecretFree(record: InputSourceRecord): void {
  const check = (value: string | undefined, where: string) => {
    if (value !== undefined && containsSecret(value)) {
      throw new Error(`Input source for ${record.sample}: refusing to record a credential or signed URL in ${where}.`);
    }
  };
  for (const m of record.mates) {
    check(m.uri, `R${m.mate} uri`);
    check(m.name, `R${m.mate} name`);
  }
  for (const [key, value] of Object.entries(record.attributes)) {
    check(key, `attribute name ${key}`);
    check(value, `attribute ${key}`);
  }
}

function providerOf(input: FastqInput | LocalFileFingerprint): InputProvider {
  return isRemoteFastq(input) ? input.kind : "local";
}

/**
 * Builds one record per staged pair. Local files contribute name and size; remote descriptors
 * contribute their resolver's `uri` and attributes plus the descriptor's `sourceAttributes`, on top
 * of the staging source's `inputSourceHints`. Everything passes the redaction guard.
 * Byte counts and MD5 come from the worker's verification results when present.
 */
export function buildInputSources(
  pairs: readonly ResumablePair[],
  verification: Readonly<Record<string, readonly MateResult[]>>,
  registry: Pick<ResolverRegistry, "toInputSource">
): InputSourceRecord[] {
  return pairs.map((pair) => {
    // Source-tab hints first, so a descriptor's own attributes win on a shared key.
    const attributes: Record<string, string> = { ...pair.inputSourceHints };
    const mates = ([pair.r1, pair.r2] as const).map((input, i): InputSourceMate => {
      const mate = (i + 1) as 1 | 2;
      const entry: InputSourceMate = {
        mate,
        name: input.name,
        bytes: input.size ?? null,
        bytesVerified: false,
        md5Verified: false,
      };
      if (isRemoteFastq(input)) {
        const fields = registry.toInputSource(input);
        if (fields.uri) entry.uri = fields.uri;
        Object.assign(attributes, fields.attributes, input.sourceAttributes ?? {});
      }
      const v = verification[pair.sample]?.find((r) => r.mate === mate);
      if (v) {
        entry.bytes = v.bytes;
        if (v.md5) entry.md5 = v.md5;
        entry.bytesVerified = v.bytesVerified;
        entry.md5Verified = v.md5Verified;
      }
      return entry;
    });
    const record: InputSourceRecord = { sample: pair.sample, provider: providerOf(pair.r1), mates, attributes };
    assertInputSourceSecretFree(record);
    return record;
  });
}

/** The snake_case `input_sources_json` argument for `build_plate_provenance_json`, or `null`. */
export function inputSourcesProvenanceJson(records: readonly InputSourceRecord[] | undefined): string | null {
  if (!records || records.length === 0) return null;
  return JSON.stringify(
    records.map((r) => ({
      sample: r.sample,
      provider: r.provider,
      mates: r.mates.map((m) => ({
        mate: m.mate,
        name: m.name,
        bytes: m.bytes,
        ...(m.uri !== undefined ? { uri: m.uri } : {}),
        ...(m.md5 !== undefined ? { md5: m.md5 } : {}),
        bytes_verified: m.bytesVerified,
        md5_verified: m.md5Verified,
      })),
      attributes: Object.fromEntries(Object.entries(r.attributes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    }))
  );
}

export interface InputSourceSummary {
  provider: InputProvider;
  samples: number;
  mates: number;
  /** Sum of known mate sizes. */
  bytes: number;
  /** Mates whose size is unknown. */
  unknownBytes: number;
  bytesVerified: number;
  md5Verified: number;
}

/** Per-provider totals for the Run Detail "Sources" card, in first-seen order. */
export function summarizeInputSources(records: readonly InputSourceRecord[]): InputSourceSummary[] {
  const byProvider = new Map<InputProvider, InputSourceSummary>();
  for (const r of records) {
    let s = byProvider.get(r.provider);
    if (!s) {
      s = { provider: r.provider, samples: 0, mates: 0, bytes: 0, unknownBytes: 0, bytesVerified: 0, md5Verified: 0 };
      byProvider.set(r.provider, s);
    }
    s.samples += 1;
    for (const m of r.mates) {
      s.mates += 1;
      if (m.bytes === null) s.unknownBytes += 1;
      else s.bytes += m.bytes;
      if (m.bytesVerified) s.bytesVerified += 1;
      if (m.md5Verified) s.md5Verified += 1;
    }
  }
  return [...byProvider.values()];
}

/** Human label for a provider in the Sources card and inspector. */
export const INPUT_PROVIDER_LABELS: Record<InputProvider, string> = {
  local: "Local files",
  basespace: "BaseSpace",
  presigned: "Presigned links",
  s3: "S3",
  gdrive: "Google Drive",
  ena: "ENA",
};

/** Every provider link for a run's records, deduplicated by `href`, in first-seen order. */
export function inputSourceLinks(
  records: readonly InputSourceRecord[],
  registry: Pick<ResolverRegistry, "presentInputSource">
): InputSourceLink[] {
  const seen = new Map<string, InputSourceLink>();
  for (const r of records) {
    for (const link of registry.presentInputSource(r)) if (!seen.has(link.href)) seen.set(link.href, link);
  }
  return [...seen.values()];
}

function normalizeMate(raw: unknown): InputSourceMate | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  if ((m.mate !== 1 && m.mate !== 2) || typeof m.name !== "string") return null;
  const mate: InputSourceMate = {
    mate: m.mate,
    name: m.name,
    bytes: typeof m.bytes === "number" && Number.isFinite(m.bytes) ? m.bytes : null,
    bytesVerified: m.bytesVerified === true,
    md5Verified: m.md5Verified === true,
  };
  if (typeof m.uri === "string") mate.uri = m.uri;
  if (typeof m.md5 === "string") mate.md5 = m.md5;
  return mate;
}

function normalizeRecord(raw: unknown): InputSourceRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.sample !== "string" || typeof r.provider !== "string" || !INPUT_PROVIDERS.has(r.provider)) return null;
  if (!Array.isArray(r.mates)) return null;
  const mates = r.mates.map(normalizeMate);
  if (mates.some((m) => m === null)) return null;
  const attributes: Record<string, string> = {};
  if (r.attributes && typeof r.attributes === "object") {
    for (const [k, v] of Object.entries(r.attributes)) if (typeof v === "string") attributes[k] = v;
  }
  const record: InputSourceRecord = {
    sample: r.sample,
    provider: r.provider as InputProvider,
    mates: mates as InputSourceMate[],
    attributes,
  };
  try {
    assertInputSourceSecretFree(record);
  } catch {
    return null;
  }
  return record;
}

/** Reads `RunRecord.inputSources` from storage: absent on older records, unsafe entries dropped. */
export function normalizeInputSources(raw: unknown): InputSourceRecord[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map(normalizeRecord).filter((r): r is InputSourceRecord => r !== null);
}
