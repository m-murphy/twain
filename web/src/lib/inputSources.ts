/**
 * Input-source provenance: where each sample's FASTQs came from, recorded on the run and passed to
 * the WASM `provenance.json` builder. Records are secret-free by construction, and the redaction
 * guard here refuses anything that looks like a signed URL or a token.
 */
import { scrubUrls, type MateVerification } from "./remote/fetchPlan";
import { containsSecret } from "./secrets";
import type { InputSourceLink } from "./remote/resolver";
import type { ResolverRegistry } from "./remote/resolverRegistry";
import {
  isRemoteFastq,
  REMOTE_FASTQ_KINDS,
  type FastqInput,
  type InputProvider,
  type InputSourceContainer,
  type InputSourceMate,
  type InputSourceRecord,
  type SraBlobChecksum,
} from "../types";
import { isSraBlobChecksum } from "./demuxSummary";
import type { LocalFileFingerprint, ResumablePair } from "./runCheckpoint";
import {
  enaPairRunAccession,
  isOdpFailureReason,
  isSampleTransport,
  odpSraUrl,
  type OdpFailureReason,
  type SampleTransport,
  type SampleTransportResult,
} from "./sraTransport";

/** A worker's per-mate demux verification result. */
export type MateResult = MateVerification & { mate: 1 | 2 };

const INPUT_PROVIDERS: ReadonlySet<string> = new Set<InputProvider>(["local", ...REMOTE_FASTQ_KINDS]);

const isInputProvider = (x: string): x is InputProvider => INPUT_PROVIDERS.has(x);

/** What a credential-looking value is recorded as instead. */
export const REDACTED_VALUE = "[redacted]";

/**
 * A copy of `record` with nothing credential-looking left: a URI loses its query string (or is
 * dropped when that isn't enough), a file name or attribute value that still matches becomes
 * `REDACTED_VALUE`, and an attribute whose name matches is dropped. Recording provenance never fails
 * a run (an innocent file or folder name can look like a token); a secret is never recorded.
 */
export function sanitizeInputSource(record: InputSourceRecord): InputSourceRecord {
  const mates = record.mates.map((m): InputSourceMate => {
    const out: InputSourceMate = { ...m, name: containsSecret(m.name) ? REDACTED_VALUE : m.name };
    if (m.uri !== undefined) {
      const scrubbed = scrubUrls(m.uri);
      if (containsSecret(scrubbed)) delete out.uri;
      else out.uri = scrubbed;
    }
    return out;
  });
  const attributes: Record<string, string> = {};
  for (const [key, value] of Object.entries(record.attributes)) {
    if (containsSecret(key)) continue;
    attributes[key] = containsSecret(value) ? REDACTED_VALUE : value;
  }
  const out: InputSourceRecord = { ...record, mates, attributes };
  if (record.container) {
    const c: InputSourceContainer = {
      ...record.container,
      name: containsSecret(record.container.name) ? REDACTED_VALUE : record.container.name,
    };
    if (c.uri !== undefined) {
      const scrubbed = scrubUrls(c.uri);
      if (containsSecret(scrubbed)) delete c.uri;
      else c.uri = scrubbed;
    }
    out.container = c;
  }
  return out;
}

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
  check(record.container?.uri, "container uri");
  check(record.container?.name, "container name");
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
 * of the staging source's `inputSourceHints`. Anything credential-looking is sanitised (see
 * `sanitizeInputSource`), then the result passes the redaction guard.
 * Byte counts and MD5 come from the worker's verification results when present.
 */
export function buildInputSources(
  pairs: readonly ResumablePair[],
  verification: Readonly<Record<string, readonly MateResult[]>>,
  registry: Pick<ResolverRegistry, "toInputSource">,
  transports: Readonly<Record<string, SampleTransportResult>> = {}
): InputSourceRecord[] {
  return pairs.map((pair) => {
    const transport = transports[pair.sample];
    const acc = enaPairRunAccession(pair);
    if (transport?.transport === "aws-odp-sra" && transport.container && acc !== null) {
      return containerInputSource(pair, acc, transport.container, registry);
    }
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
    if (transport) attributes.transport = transport.transport;
    if (transport?.fallbackReason) attributes.fallback_reason = transport.fallbackReason;
    const record = sanitizeInputSource({ sample: pair.sample, provider: providerOf(pair.r1), mates, attributes });
    assertInputSourceSecretFree(record);
    return record;
  });
}

/** An ODP sample: its `.sra` is the container (canonical bucket URL), with the ENA run's attributes. */
function containerInputSource(
  pair: ResumablePair,
  acc: string,
  v: NonNullable<SampleTransportResult["container"]>,
  registry: Pick<ResolverRegistry, "toInputSource">
): InputSourceRecord {
  const sraUrl = odpSraUrl(acc);
  const attributes: Record<string, string> = { ...pair.inputSourceHints };
  for (const input of [pair.r1, pair.r2]) {
    if (isRemoteFastq(input)) Object.assign(attributes, registry.toInputSource(input).attributes, input.sourceAttributes ?? {});
  }
  Object.assign(attributes, {
    transport: "aws-odp-sra",
    sra_url: sraUrl,
    sra_spots: String(v.spots),
    sra_schema: v.schema,
    sra_quality_column: v.qualityColumn,
    sra_blob_checksum: v.blobChecksum,
  });
  const container: InputSourceContainer = {
    name: `${acc}.sra`,
    bytes: v.bytes,
    uri: sraUrl,
    bytesVerified: v.bytesVerified,
    md5Verified: v.md5Verified,
    crcVerified: v.crcVerified,
    format: "sra",
  };
  if (v.md5) container.md5 = v.md5;
  const record = sanitizeInputSource({ sample: pair.sample, provider: providerOf(pair.r1), mates: [], container, attributes });
  assertInputSourceSecretFree(record);
  return record;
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
      ...(r.container
        ? {
            container: {
              name: r.container.name,
              bytes: r.container.bytes,
              ...(r.container.uri !== undefined ? { uri: r.container.uri } : {}),
              ...(r.container.md5 !== undefined ? { md5: r.container.md5 } : {}),
              bytes_verified: r.container.bytesVerified,
              md5_verified: r.container.md5Verified,
              crc_verified: r.container.crcVerified,
              format: r.container.format,
            },
          }
        : {}),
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
    for (const m of r.container ? [...r.mates, r.container] : r.mates) {
      s.mates += 1;
      if (m.bytes === null) s.unknownBytes += 1;
      else s.bytes += m.bytes;
      if (m.bytesVerified) s.bytesVerified += 1;
      if (m.md5Verified) s.md5Verified += 1;
    }
  }
  return [...byProvider.values()];
}

/** How many of a run's samples arrived by one transport. */
export interface TransportSummary {
  transport: SampleTransport;
  samples: number;
}

/** One sample's transport, for the Sources card's per-sample list. */
export interface SampleTransportRow {
  sample: string;
  transport: SampleTransport;
  fallbackReason?: OdpFailureReason;
  container?: InputSourceContainer;
  /** The `.sra`'s blob checksum kind (`sra_blob_checksum`), when recorded. */
  blobChecksum?: SraBlobChecksum;
}

export interface RunTransports {
  byTransport: TransportSummary[];
  /** Fallback reasons, most common first. */
  fallbacks: Array<{ reason: OdpFailureReason; samples: number }>;
  samples: SampleTransportRow[];
}

/** How a run's samples arrived, from their `transport` attributes; `null` when none has one (older and non-ENA runs). */
export function summarizeTransports(records: readonly InputSourceRecord[]): RunTransports | null {
  const samples: SampleTransportRow[] = [];
  for (const r of records) {
    const transport = r.attributes.transport;
    if (!isSampleTransport(transport)) continue;
    const reason = r.attributes.fallback_reason;
    samples.push({
      sample: r.sample,
      transport,
      ...(transport === "ena-fastq" && isOdpFailureReason(reason) ? { fallbackReason: reason } : {}),
      ...(r.container ? { container: r.container } : {}),
      ...(isSraBlobChecksum(r.attributes.sra_blob_checksum) ? { blobChecksum: r.attributes.sra_blob_checksum } : {}),
    });
  }
  if (samples.length === 0) return null;
  const count = <K extends string>(keys: K[]) => {
    const m = new Map<K, number>();
    for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
    return m;
  };
  const byTransport = [...count(samples.map((s) => s.transport))].map(([transport, n]) => ({ transport, samples: n }));
  const fallbacks = [...count(samples.flatMap((s) => (s.fallbackReason ? [s.fallbackReason] : [])))]
    .map(([reason, n]) => ({ reason, samples: n }))
    .sort((a, b) => b.samples - a.samples);
  return { byTransport, fallbacks, samples };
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

/** A stored container entry, or `null` when malformed. */
function normalizeContainer(raw: unknown): InputSourceContainer | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.name !== "string" || c.format !== "sra") return null;
  const container: InputSourceContainer = {
    name: c.name,
    bytes: typeof c.bytes === "number" && Number.isFinite(c.bytes) ? c.bytes : null,
    bytesVerified: c.bytesVerified === true,
    md5Verified: c.md5Verified === true,
    crcVerified: c.crcVerified === true,
    format: "sra",
  };
  if (typeof c.uri === "string") container.uri = c.uri;
  if (typeof c.md5 === "string") container.md5 = c.md5;
  return container;
}

function normalizeRecord(raw: unknown): InputSourceRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.sample !== "string" || typeof r.provider !== "string" || !isInputProvider(r.provider)) return null;
  if (!Array.isArray(r.mates)) return null;
  const mates = r.mates.map(normalizeMate).filter((m): m is InputSourceMate => m !== null);
  if (mates.length !== r.mates.length) return null;
  const attributes: Record<string, string> = {};
  if (r.attributes && typeof r.attributes === "object") {
    for (const [k, v] of Object.entries(r.attributes)) if (typeof v === "string") attributes[k] = v;
  }
  const record: InputSourceRecord = {
    sample: r.sample,
    provider: r.provider,
    mates,
    attributes,
  };
  if (r.container !== undefined) {
    const container = normalizeContainer(r.container);
    if (!container) return null;
    record.container = container;
  }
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
